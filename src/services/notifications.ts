import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import { handleDeepLink } from '../navigation/deepLinks';
import { appAlert } from '../components/AppAlert';
import { notificationAskStep } from '../utils/notificationAsk';
import { exactAlarmStep, remindersToReschedule } from '../utils/exactAlarm';
import { canScheduleExactAlarms, openExactAlarmSettings } from '../../modules/exact-alarm';
import {
    isSameTask,
    reconcileTaskReminders,
    reminderDateFor,
    REMINDER_MIN_LEAD_MS,
    type ReminderNoteState,
    type TaskReminderEntry,
} from '../utils/taskReminders';

const REMINDER_CHANNEL = 'reminders';
const DIGEST_CHANNEL = 'digest';
/** The daily reminder and the summary of the day (services/dailyNudges.ts). */
export const DAILY_NUDGE_CHANNEL = 'daily';
export const DAY_RECAP_CHANNEL = 'recap';
const DIGEST_ID_KEY = 'vaulto_digest_notification_id';
const DIGEST_ENABLED_KEY = 'vaulto_weekly_digest_enabled';
/** Scheduled task reminders with their note and task, so they can be cancelled. */
const TASK_REMINDERS_KEY = 'vaulto_task_reminders';
/** When the user was last offered exact reminder times (Android 12+). */
const EXACT_ALARM_ASKED_KEY = 'vaulto_exact_alarm_asked_at';
/** Some reminders were set while exact alarms were off (they may ring late). */
const LATE_REMINDERS_KEY = 'vaulto_reminders_set_late';

Notifications.setNotificationHandler({
    handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
    }),
});

let channelsReady = false;
const ensureChannels = async () => {
    if (channelsReady || Platform.OS !== 'android') return;
    await Notifications.setNotificationChannelAsync(REMINDER_CHANNEL, {
        name: i18n.t('notify.remindersChannel', 'Task reminders'),
        importance: Notifications.AndroidImportance.HIGH,
    });
    await Notifications.setNotificationChannelAsync(DIGEST_CHANNEL, {
        name: i18n.t('notify.digestChannel', 'Weekly summary'),
        importance: Notifications.AndroidImportance.DEFAULT,
    });
    await Notifications.setNotificationChannelAsync(DAILY_NUDGE_CHANNEL, {
        name: i18n.t('notify.dailyChannel', 'Daily reminder'),
        importance: Notifications.AndroidImportance.DEFAULT,
    });
    await Notifications.setNotificationChannelAsync(DAY_RECAP_CHANNEL, {
        name: i18n.t('notify.recapChannel', 'Summary of the day'),
        importance: Notifications.AndroidImportance.DEFAULT,
    });
    channelsReady = true;
};

export type NotificationReason = 'reminder' | 'digest' | 'daily' | 'recap';
/** granted; denied (only Settings can turn them on now); declined: "Not now" to our explanation. */
export type NotificationPermission = 'granted' | 'denied' | 'declined';

/** Why Vaulto is about to ask, before the system dialog; resolves to "go on". */
const explainNotifications = (reason: NotificationReason): Promise<boolean> =>
    new Promise((resolve) => {
        appAlert(
            i18n.t('notify.askTitle', 'Allow notifications?'),
            reason === 'reminder'
                ? i18n.t('notify.askReminder', 'So the reminder can ring at the task’s time. Vaulto notifies you only about what you turn on: task reminders, the daily reminder and summaries.')
                : reason === 'daily'
                    ? i18n.t('notify.askDaily', 'So the daily reminder can arrive at the time you chose. Vaulto notifies you only about what you turn on: this reminder, task reminders and summaries.')
                    : reason === 'recap'
                        ? i18n.t('notify.askRecap', 'So the summary of the day can arrive in the evening on days with notes. Vaulto notifies you only about what you turn on: summaries, task reminders and the daily reminder.')
                        : i18n.t('notify.askDigest', 'So the weekly summary can arrive on Sunday evening. Vaulto notifies you only about what you turn on: summaries, task reminders and the daily reminder.'),
            [
                { text: i18n.t('common.notNow', 'Not now'), style: 'cancel', onPress: () => resolve(false) },
                { text: i18n.t('notify.askContinue', 'Continue'), onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
        );
    });

/**
 * Asks only when the user turns something on that needs notifications (never
 * when recording: see utils/backgroundRecording.ts), and says why first.
 */
export const ensureNotificationPermission = async (reason: NotificationReason): Promise<NotificationPermission> => {
    await ensureChannels();
    const step = notificationAskStep(await Notifications.getPermissionsAsync());
    if (step === 'granted') return 'granted';
    if (step === 'blocked') return 'denied';
    if (!(await explainNotifications(reason))) return 'declined';
    const requested = await Notifications.requestPermissionsAsync();
    return requested.granted ? 'granted' : 'denied';
};

/** Only Android/iOS Settings can turn notifications on now: offering anything that needs them is pointless. */
export const notificationsBlocked = async (): Promise<boolean> => {
    try {
        return notificationAskStep(await Notifications.getPermissionsAsync()) === 'blocked';
    } catch {
        return true;
    }
};

/** Channels exist before anything is set on them (Android drops a notification on an unknown channel). */
export const prepareNotificationChannels = (): Promise<void> => ensureChannels();

export type ReminderResult = { id: string; at: Date } | { error: 'permission' | 'declined' | 'past' | 'invalid' };

const readReminders = async (): Promise<TaskReminderEntry[]> => {
    try {
        const parsed = JSON.parse((await AsyncStorage.getItem(TASK_REMINDERS_KEY)) || '[]');
        return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.id === 'string') : [];
    } catch {
        return [];
    }
};

// Registry writes run one after another: a reconcile must not overwrite a
// reminder scheduled while it was reading.
let registryQueue: Promise<unknown> = Promise.resolve();
const withRegistry = <T>(work: (entries: TaskReminderEntry[]) => Promise<{ entries: TaskReminderEntry[] | null; result: T }>): Promise<T> => {
    const run = registryQueue.then(async () => {
        const { entries, result } = await work(await readReminders());
        if (entries) await AsyncStorage.setItem(TASK_REMINDERS_KEY, JSON.stringify(entries)).catch(() => undefined);
        return result;
    });
    registryQueue = run.catch(() => undefined);
    return run;
};

const cancelNotifications = async (ids: string[]) => {
    for (const id of ids) {
        await Notifications.cancelScheduledNotificationAsync(id).catch(() => undefined);
    }
};

export const scheduleTaskReminder = async (task: {
    /** Shown in the notification (a protected note hides the task's words). */
    title: string;
    /** The task's own title, used to find it in the note's checklist. */
    taskTitle: string;
    date: string;
    time?: string | null;
    noteId?: string | null;
    userId?: string | null;
}): Promise<ReminderResult> => {
    const now = Date.now();
    const at = reminderDateFor(task.date, task.time, now);
    if (!at) return { error: 'invalid' };
    if (at.getTime() <= now + REMINDER_MIN_LEAD_MS) return { error: 'past' };
    const permission = await ensureNotificationPermission('reminder');
    if (permission !== 'granted') return { error: permission === 'declined' ? 'declined' : 'permission' };
    const { noteId, userId } = task;
    return withRegistry(async (entries) => {
        // Reminding the same task again moves its reminder instead of adding a second one.
        const previous = noteId ? entries.filter((entry) => isSameTask(entry, noteId, task.taskTitle)) : [];
        await cancelNotifications(previous.map((entry) => entry.id));
        const id = await Notifications.scheduleNotificationAsync({
            content: {
                title: task.title,
                body: i18n.t('notify.reminderBody', 'Reminder from your note'),
                data: { url: noteId ? `vaultonote://note/${encodeURIComponent(noteId)}` : 'vaultonote://home' },
            },
            trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at, channelId: REMINDER_CHANNEL },
        });
        const kept = entries.filter((entry) => !previous.includes(entry));
        const next = noteId && userId
            ? [...kept, { id, userId, noteId, title: task.taskTitle, at: at.toISOString() }]
            : kept;
        return { entries: next, result: { id, at } };
    }).then((result) => {
        void offerExactReminderTime(result.at).catch(() => undefined);
        return result;
    });
};

/**
 * Android 12+ without exact alarms allowed: the reminder is set, but Android
 * may deliver it up to about an hour late. Offers the "Alarms & reminders"
 * setting right after a reminder is set, at most once a month; never at start.
 */
const offerExactReminderTime = async (at: Date) => {
    if (Platform.OS !== 'android') return;
    const canScheduleExact = canScheduleExactAlarms();
    if (canScheduleExact === false) await AsyncStorage.setItem(LATE_REMINDERS_KEY, 'true').catch(() => undefined);
    const askedAt = Number(await AsyncStorage.getItem(EXACT_ALARM_ASKED_KEY).catch(() => null)) || null;
    const step = exactAlarmStep({
        platform: Platform.OS,
        apiLevel: typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version),
        canScheduleExact,
        askedAt,
        now: Date.now(),
    });
    if (step !== 'ask') return;
    await AsyncStorage.setItem(EXACT_ALARM_ASKED_KEY, String(Date.now())).catch(() => undefined);
    const time = at.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
    appAlert(
        i18n.t('notify.exactTitle', 'Ring exactly on time?'),
        i18n.t('notify.exactText', 'Android may deliver this reminder up to an hour after {{time}}. To have it ring right on time, allow Vaulto in “Alarms & reminders”. You can change this later in Android settings → Apps → Vaulto.', { time }),
        [
            { text: i18n.t('common.notNow', 'Not now'), style: 'cancel' },
            { text: i18n.t('notify.exactAllow', 'Open settings'), onPress: () => { openExactAlarmSettings(); } },
        ],
        { cancelable: true },
    );
};

/**
 * Once exact alarms are allowed, reminders set while they were off are set
 * again, so they ring on time too (Android keeps a late alarm late).
 */
const rescheduleLateReminders = async () => {
    if (Platform.OS !== 'android') return;
    if ((await AsyncStorage.getItem(LATE_REMINDERS_KEY).catch(() => null)) !== 'true') return;
    if (canScheduleExactAlarms() !== true) return;
    await withRegistry(async (entries) => {
        const scheduled = await Notifications.getAllScheduledNotificationsAsync();
        const byId = new Map(scheduled.map((request) => [request.identifier, request]));
        for (const entry of remindersToReschedule(entries, new Set(byId.keys()), Date.now())) {
            const content = byId.get(entry.id)?.content;
            await Notifications.scheduleNotificationAsync({
                identifier: entry.id,
                content: {
                    title: content?.title ?? entry.title,
                    body: content?.body ?? i18n.t('notify.reminderBody', 'Reminder from your note'),
                    data: content?.data ?? { url: `vaultonote://note/${encodeURIComponent(entry.noteId)}` },
                },
                trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(entry.at), channelId: REMINDER_CHANNEL },
            }).catch(() => undefined);
        }
        return { entries: null, result: undefined };
    });
    await AsyncStorage.removeItem(LATE_REMINDERS_KEY).catch(() => undefined);
};

/** Task titles of this note that have a reminder waiting. */
export const getNoteReminderTitles = async (noteId: string): Promise<string[]> => {
    const now = Date.now();
    return (await readReminders())
        .filter((entry) => entry.noteId === noteId && new Date(entry.at).getTime() > now)
        .map((entry) => entry.title);
};

/** Cancels the reminder of one task of a note. */
export const cancelTaskReminder = (noteId: string, taskTitle: string): Promise<boolean> =>
    withRegistry(async (entries) => {
        const matching = entries.filter((entry) => isSameTask(entry, noteId, taskTitle));
        if (matching.length === 0) return { entries: null, result: false };
        await cancelNotifications(matching.map((entry) => entry.id));
        return { entries: entries.filter((entry) => !matching.includes(entry)), result: true };
    });

/**
 * Cancels reminders whose task is gone: the note was deleted, the task's
 * checkbox was ticked, or the task was taken out of the checklist. Notes this
 * phone cannot read right now are left alone.
 */
export const reconcileReminders = (userId: string, noteState: (noteId: string) => ReminderNoteState): Promise<void> =>
    withRegistry(async (entries) => {
        if (entries.length === 0) return { entries: null, result: undefined };
        const result = reconcileTaskReminders(entries, userId, noteState);
        await cancelNotifications(result.cancel);
        return { entries: result.changed ? result.entries : null, result: undefined };
    });

export const isWeeklyDigestEnabled = async (): Promise<boolean> =>
    (await AsyncStorage.getItem(DIGEST_ENABLED_KEY).catch(() => null)) === 'true';

/**
 * Weekly summary: Sunday 18:00 a notification opens the notes chat with the
 * "what happened this week" question. Returns false if notifications are off
 * (only Settings can turn them on), 'declined' after "Not now" to our explanation.
 */
export const setWeeklyDigestEnabled = async (enabled: boolean): Promise<boolean | 'declined'> => {
    const previous = await AsyncStorage.getItem(DIGEST_ID_KEY).catch(() => null);
    if (previous) {
        await Notifications.cancelScheduledNotificationAsync(previous).catch(() => undefined);
        await AsyncStorage.removeItem(DIGEST_ID_KEY).catch(() => undefined);
    }
    if (!enabled) {
        await AsyncStorage.setItem(DIGEST_ENABLED_KEY, 'false').catch(() => undefined);
        return true;
    }
    const permission = await ensureNotificationPermission('digest');
    if (permission !== 'granted') {
        await AsyncStorage.setItem(DIGEST_ENABLED_KEY, 'false').catch(() => undefined);
        return permission === 'declined' ? 'declined' : false;
    }
    const id = await Notifications.scheduleNotificationAsync({
        content: {
            title: i18n.t('digest.title', 'Your week in notes'),
            body: i18n.t('digest.body', 'A short summary of what you noted and what is still open.'),
            data: { url: 'vaultonote://digest' },
        },
        trigger: {
            type: Notifications.SchedulableTriggerInputTypes.WEEKLY,
            weekday: 1, // Sunday
            hour: 18,
            minute: 0,
            channelId: DIGEST_CHANNEL,
        },
    });
    await AsyncStorage.multiSet([[DIGEST_ID_KEY, id], [DIGEST_ENABLED_KEY, 'true']]).catch(() => undefined);
    return true;
};

let lastHandledResponseId: string | null = null;
const routeResponse = (response: Notifications.NotificationResponse | null) => {
    if (!response) return;
    const id = response.notification.request.identifier + response.notification.date;
    if (id === lastHandledResponseId) return;
    lastHandledResponseId = id;
    const url = response.notification.request.content.data?.url;
    if (typeof url === 'string') handleDeepLink(url);
};

/** Opens the right screen when a reminder or the digest is tapped. */
export const useNotificationRouting = () => {
    useEffect(() => {
        void Notifications.getLastNotificationResponseAsync().then(routeResponse).catch(() => undefined);
        const subscription = Notifications.addNotificationResponseReceivedListener(routeResponse);
        // Back from "Alarms & reminders" (or any time later): late reminders become exact.
        void rescheduleLateReminders().catch(() => undefined);
        const appState = AppState.addEventListener('change', (state) => {
            if (state === 'active') void rescheduleLateReminders().catch(() => undefined);
        });
        return () => {
            subscription.remove();
            appState.remove();
        };
    }, []);
};
