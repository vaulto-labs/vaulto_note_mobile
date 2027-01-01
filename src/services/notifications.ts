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
import { reminderWhen, whenKey } from '../utils/reminderWhen';
import type { SpokenReminder } from '../utils/spokenReminder';
import { currentLocalOwner } from '../utils/localOwner';
import { checklistTitlesFromMarkdown, isTaskInNote } from '../utils/taskExtraction';
import {
    isSameTask,
    moveReminders,
    moveRemindersToOwner,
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
/** Reminders taken back with their task (ticked, deleted note), set again if it returns. Apart: widgets show the others. */
const WAITING_REMINDERS_KEY = 'vaulto_task_reminders_waiting';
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

const readEntries = async (key: string): Promise<TaskReminderEntry[]> => {
    try {
        const parsed = JSON.parse((await AsyncStorage.getItem(key)) || '[]');
        return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.id === 'string') : [];
    } catch {
        return [];
    }
};

const readReminders = (): Promise<TaskReminderEntry[]> => readEntries(TASK_REMINDERS_KEY);

// Registry writes run one after another: a reconcile must not overwrite a
// reminder scheduled while it was reading.
let registryQueue: Promise<unknown> = Promise.resolve();
const withRegistry = <T>(work: (entries: TaskReminderEntry[]) => Promise<{ entries: TaskReminderEntry[] | null; result: T }>): Promise<T> => {
    const run = registryQueue.then(async () => {
        const waiting = (await readEntries(WAITING_REMINDERS_KEY)).map((entry) => ({ ...entry, off: true }));
        const { entries, result } = await work([...await readReminders(), ...waiting]);
        if (entries) {
            await AsyncStorage.multiSet([
                [TASK_REMINDERS_KEY, JSON.stringify(entries.filter((entry) => !entry.off))],
                [WAITING_REMINDERS_KEY, JSON.stringify(entries.filter((entry) => entry.off))],
            ]).catch(() => undefined);
        }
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

/** One task's notification; under the id it had, it replaces the one waiting. */
const setNotification = (title: string, noteId: string | null | undefined, at: Date, identifier?: string): Promise<string> =>
    Notifications.scheduleNotificationAsync({
        ...(identifier ? { identifier } : {}),
        content: {
            title,
            body: i18n.t('notify.reminderBody', 'Reminder from your note'),
            data: { url: noteId ? `vaultonote://note/${encodeURIComponent(noteId)}` : 'vaultonote://home' },
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at, channelId: REMINDER_CHANNEL },
    });

export const scheduleTaskReminder = async (task: {
    /** Shown in the notification (a protected note hides the task's words). */
    title: string;
    /** The task's own title, used to find it in the note's checklist. */
    taskTitle: string;
    date: string;
    time?: string | null;
    noteId?: string | null;
    userId?: string | null;
    /** The time as the app wrote it into the task's line: the reminder follows it from the start. */
    written?: string;
    /** The line's time before this one: the reminder that had it is this one. */
    movedFrom?: string;
    /** About the note itself, not a line of it: one per note, set by one tap under its text. */
    wholeNote?: boolean;
}): Promise<ReminderResult> => {
    const now = Date.now();
    const at = reminderDateFor(task.date, task.time, now);
    if (!at) return { error: 'invalid' };
    if (at.getTime() <= now + REMINDER_MIN_LEAD_MS) return { error: 'past' };
    const asksNow = !!task.wholeNote && notificationAskStep(await Notifications.getPermissionsAsync()) === 'explain';
    const permission = await ensureNotificationPermission('reminder');
    // Refused a second ago in the system's own dialog: no window about Settings after it.
    if (permission !== 'granted') return { error: permission === 'declined' || asksNow ? 'declined' : 'permission' };
    const { noteId } = task;
    return withRegistry(async (entries) => {
        // The notes may have moved to the guest's id while the question was on screen.
        const userId = task.userId ? currentLocalOwner(task.userId) : task.userId;
        // Reminding the same task again moves its reminder instead of adding a second one.
        const previous = noteId ? entries.filter((entry) => isSameTask(entry, noteId, task.wholeNote ? null : task.taskTitle)
            || (!!task.movedFrom && entry.noteId === noteId && entry.when === task.movedFrom
                && isTaskInNote({ title: entry.title }, checklistTitlesFromMarkdown(`- [ ] ${task.taskTitle}`)))) : [];
        await cancelNotifications(previous.map((entry) => entry.id));
        const id = await setNotification(task.title, noteId, at);
        const kept = entries.filter((entry) => !previous.includes(entry));
        const next = noteId && userId
            ? [...kept, {
                id, userId, noteId, title: task.taskTitle, at: at.toISOString(),
                ...(task.written ? { when: whenKey(task.written) } : {}),
                ...(task.movedFrom ? { before: [task.movedFrom] } : {}),
                ...(task.title !== task.taskTitle ? { hidden: true } : {}),
                ...(task.wholeNote && task.time ? { wholeNote: { date: task.date, time: task.time } } : {}),
            }]
            : kept;
        return { entries: next, result: { id, at } };
    }).then((result) => {
        void offerExactReminderTime(result.at, asksNow).catch(() => undefined);
        return result;
    });
};

/** A reminder asked for by voice (utils/spokenReminder), whatever screen or background pass heard it. */
export const scheduleSpokenReminder = (
    reminder: SpokenReminder,
    note: { noteId: string; userId?: string | null; protectedNote?: boolean },
): Promise<ReminderResult> => (reminder.date
    ? scheduleTaskReminder({
        // A protected note's text must not appear on the lock screen.
        title: note.protectedNote ? i18n.t('notify.protectedReminder', 'Reminder from a protected note') : reminder.task,
        taskTitle: reminder.task,
        date: reminder.date,
        time: reminder.time,
        noteId: note.noteId,
        userId: note.userId,
        written: reminderWhen(reminder.date, reminder.time, i18n.language),
        movedFrom: reminder.movedFrom,
    }).catch((): ReminderResult => ({ error: 'invalid' }))
    : Promise.resolve({ error: 'invalid' }));

/**
 * Android 12+ without exact alarms allowed: the reminder is set, but Android
 * may deliver it up to about an hour late. Offers the "Alarms & reminders"
 * setting right after a reminder is set, at most once a month; never at start.
 * `quiet`: another window has just been answered, the next reminder will ask.
 */
const offerExactReminderTime = async (at: Date, quiet = false) => {
    if (Platform.OS !== 'android') return;
    const canScheduleExact = canScheduleExactAlarms();
    if (canScheduleExact === false) await AsyncStorage.setItem(LATE_REMINDERS_KEY, 'true').catch(() => undefined);
    if (quiet) return;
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
        for (const entry of remindersToReschedule(entries.filter((entry) => !entry.off), new Set(byId.keys()), Date.now())) {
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
        .filter((entry) => entry.noteId === noteId && !entry.wholeNote && new Date(entry.at).getTime() > now)
        .map((entry) => entry.title);
};

/** When the reminder about the note itself will ring; null without one. */
export const getNoteReminderAt = async (noteId: string): Promise<Date | null> => {
    const at = (await readReminders()).filter((entry) => isSameTask(entry, noteId, null)).map((entry) => new Date(entry.at)).pop();
    return at && at.getTime() > Date.now() ? at : null;
};

/** Cancels the reminder of one task of a note; null: the one about the note itself. */
export const cancelTaskReminder = (noteId: string, taskTitle: string | null): Promise<boolean> =>
    withRegistry(async (entries) => {
        const matching = entries.filter((entry) => isSameTask(entry, noteId, taskTitle));
        if (matching.length === 0) return { entries: null, result: false };
        await cancelNotifications(matching.filter((entry) => !entry.off).map((entry) => entry.id));
        return { entries: entries.filter((entry) => !matching.includes(entry)), result: matching.some((entry) => !entry.off) };
    });

/** Owners whose notes moved to another one since the app started. */
const movedAway = new Set<string>();

const applyReconcile = async (entries: TaskReminderEntry[], userId: string, noteState: (noteId: string) => ReminderNoteState) => {
    const result = reconcileTaskReminders(entries, userId, noteState, Date.now(), !movedAway.has(userId));
    await cancelNotifications(result.cancel);
    if (result.arm.length === 0) return { entries: result.changed ? result.entries : null, result: undefined };
    await ensureChannels();
    const failed = new Set<string>();
    for (const entry of result.arm) {
        // A protected note's text must not appear on the lock screen.
        const title = entry.hidden ? i18n.t('notify.protectedReminder', 'Reminder from a protected note') : entry.title;
        await setNotification(title, entry.noteId, new Date(entry.at), entry.id).catch(() => failed.add(entry.id));
    }
    if (Platform.OS === 'android' && canScheduleExactAlarms() === false) await AsyncStorage.setItem(LATE_REMINDERS_KEY, 'true').catch(() => undefined);
    // Not set this time: the next look at the notes tries again.
    return { entries: result.entries.map((entry) => (failed.has(entry.id) ? { ...entry, off: true } : entry)), result: undefined };
};

/**
 * Makes the reminders what the notes say: taken back when the task is gone (the
 * note was deleted, the box ticked, the task or its time removed), moved when the
 * time in its line was changed, set again when the task is back. Only reminders
 * set on this phone; notes it cannot read right now are left alone.
 */
export const reconcileReminders = (userId: string, noteState: (noteId: string) => ReminderNoteState): Promise<void> =>
    withRegistry(async (entries) => (entries.length === 0
        ? { entries: null, result: undefined }
        : applyReconcile(entries, userId, noteState)));

/** The guest's notes are the account's now: so are the reminders set on them. */
export const moveRemindersToAccount = (fromUserId: string, toUserId: string): Promise<void> =>
    withRegistry(async (entries) => {
        movedAway.add(fromUserId);
        movedAway.delete(toUserId);
        return {
            entries: entries.some((entry) => entry.userId === fromUserId) ? moveRemindersToOwner(entries, fromUserId, toUserId) : null,
            result: undefined,
        };
    });

/** A note restored from the trash comes back under a new id: its reminders go with it, and ring again. */
export const restoreNoteReminders = (userId: string, fromNoteId: string, toNoteId: string, state: ReminderNoteState): Promise<void> =>
    withRegistry(async (entries) => {
        if (!entries.some((entry) => entry.userId === userId && entry.noteId === fromNoteId)) return { entries: null, result: undefined };
        const moved = moveReminders(entries, userId, fromNoteId, toNoteId);
        const done = await applyReconcile(moved, userId, (noteId) => (noteId === toNoteId ? state : { kind: 'unknown' }));
        return { entries: done.entries ?? moved, result: undefined };
    });

/** Notes deleted from the trash (all of it without `noteIds`): their reminders have nothing to come back with. */
export const forgetNoteReminders = (userId: string, noteIds?: string[]): Promise<void> =>
    withRegistry(async (entries) => {
        const gone = entries.filter((entry) => !!entry.deletedAt && entry.userId === userId && (!noteIds || noteIds.includes(entry.noteId)));
        return { entries: gone.length > 0 ? entries.filter((entry) => !gone.includes(entry)) : null, result: undefined };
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
