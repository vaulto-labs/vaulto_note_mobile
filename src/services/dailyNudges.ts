import { useEffect } from 'react';
import { AppState, Platform, ToastAndroid } from 'react-native';
import * as Notifications from 'expo-notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import {
    DAILY_NUDGE_CHANNEL,
    DAY_RECAP_CHANNEL,
    ensureNotificationPermission,
    prepareNotificationChannels,
    type NotificationPermission,
} from './notifications';
import { onNoteWritten } from './noteActivity';
import { getEffectiveAIProvider, isLocalLLMReady } from './effectiveProvider';
import { storage } from '../utils/storage';
import { afterFirstScreen } from '../utils/firstScreen';
import { appAlert } from '../components/AppAlert';
import {
    NUDGE_EVENING,
    NUDGE_MORNING,
    canWriteDaySummary,
    roundToQuarter,
    dayKey,
    isClockTime,
    isMeaningfulNoteText,
    nudgeRefreshStep,
    nudgeVariant,
    planNudgeTimes,
    recapStep,
    samePlan,
    type ClockTime,
} from '../utils/dailyNudges';

/**
 * The daily reminder ("what's on your mind today?", opens the recorder) and the
 * summary of the day (20:30 on days with notes, opens the notes chat with the
 * day's question). Both are local notifications, turned on together by the
 * card after the first note (NotesListScreen) or one by one in Settings.
 * Timing rules: utils/dailyNudges.ts. Nothing here is sent anywhere.
 */
const NUDGE_KEY = 'vaulto_daily_nudge_v1';
const RECAP_KEY = 'vaulto_day_recap_v1';

type NudgeState = {
    enabled: boolean;
    time: ClockTime | null;
    /** Paused itself after the reminders set at one visit all went unopened. */
    paused: boolean;
    scheduled: { id: string; at: string }[];
    /** Local day of the latest real note: that day needs no reminder. */
    lastNoteDay: string | null;
};
type RecapState = {
    enabled: boolean;
    scheduled: { id: string; day: string; at: string } | null;
};

const EMPTY_NUDGE: NudgeState = { enabled: false, time: null, paused: false, scheduled: [], lastNoteDay: null };
const EMPTY_RECAP: RecapState = { enabled: false, scheduled: null };

const readJson = async <T extends object>(key: string, empty: T): Promise<T> => {
    try {
        const value = JSON.parse((await AsyncStorage.getItem(key)) || 'null');
        return value && typeof value === 'object' ? { ...empty, ...value } : empty;
    } catch {
        return empty;
    }
};

const readNudge = async (): Promise<NudgeState> => {
    const state = await readJson(NUDGE_KEY, EMPTY_NUDGE);
    return {
        enabled: state.enabled === true,
        time: isClockTime(state.time) ? state.time : null,
        paused: state.paused === true,
        scheduled: Array.isArray(state.scheduled)
            ? state.scheduled.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.at === 'string')
            : [],
        lastNoteDay: typeof state.lastNoteDay === 'string' ? state.lastNoteDay : null,
    };
};

const readRecap = async (): Promise<RecapState> => {
    const state = await readJson(RECAP_KEY, EMPTY_RECAP);
    const scheduled = state.scheduled;
    return {
        enabled: state.enabled === true,
        scheduled: scheduled && typeof scheduled.id === 'string' && typeof scheduled.day === 'string' && typeof scheduled.at === 'string'
            ? scheduled
            : null,
    };
};

const write = (key: string, value: object) => AsyncStorage.setItem(key, JSON.stringify(value)).catch(() => undefined);

// One change at a time: a note saved while the app comes to the foreground
// must not set the reminders twice.
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
};

const cancel = async (ids: string[]) => {
    for (const id of ids) await Notifications.cancelScheduledNotificationAsync(id).catch(() => undefined);
};

export const formatClockTime = (time: ClockTime): string =>
    new Date(2000, 0, 1, time.hour, time.minute).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });

const nudgeText = (date: Date): string => {
    switch (nudgeVariant(date)) {
        case 1: return i18n.t('dailyNudge.notify2', 'Got a thought? Say it — Vaulto writes it down.');
        case 2: return i18n.t('dailyNudge.notify3', '30 seconds: what matters today?');
        default: return i18n.t('dailyNudge.notify1', 'What’s on your mind today?');
    }
};

/** Sets the next few reminders again (the plan changed), or pauses them. Inside `serial`. */
const refreshNudgesNow = async (options: { openedFromNudge?: boolean; noteNow?: boolean } = {}): Promise<NudgeState> => {
    let state = await readNudge();
    const now = new Date();
    if (options.noteNow && state.lastNoteDay !== dayKey(now)) {
        // Kept even while the reminder is off: turned on right after this note, it starts tomorrow.
        state = { ...state, lastNoteDay: dayKey(now) };
        await write(NUDGE_KEY, state);
    }
    if (!state.enabled || state.paused || !state.time) return state;
    const step = nudgeRefreshStep({
        scheduled: state.scheduled.map((entry) => entry.at),
        now: now.getTime(),
        openedFromNudge: !!options.openedFromNudge,
    });
    if (step === 'pause') {
        const paused = { ...state, paused: true, scheduled: [] };
        await write(NUDGE_KEY, paused);
        if (Platform.OS === 'android') {
            ToastAndroid.show(i18n.t('dailyNudge.pausedToast', 'Daily reminder paused: the last 3 went unopened. You can turn it back on in Settings.'), ToastAndroid.LONG);
        }
        return paused;
    }
    const planned = planNudgeTimes(state.time, now, state.lastNoteDay);
    if (samePlan(state.scheduled.map((entry) => entry.at), planned)) return state;
    await cancel(state.scheduled.map((entry) => entry.id));
    await prepareNotificationChannels();
    const scheduled: NudgeState['scheduled'] = [];
    for (const date of planned) {
        try {
            const id = await Notifications.scheduleNotificationAsync({
                content: {
                    title: nudgeText(date),
                    body: i18n.t('dailyNudge.notifyBody', 'Tap to record a voice note.'),
                    data: { url: 'vaultonote://record' },
                },
                trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date, channelId: DAILY_NUDGE_CHANNEL },
            });
            scheduled.push({ id, at: date.toISOString() });
        } catch {
            // Not allowed any more (notifications turned off): the next visit tries again.
        }
    }
    const next = { ...state, scheduled };
    await write(NUDGE_KEY, next);
    return next;
};

/** Signed in with an account (not a guest): accounts always have a refresh token. */
const hasAccountSession = async (): Promise<boolean> => {
    try {
        if (!(await storage.getRefreshToken())) return false;
        const profile = await storage.getUserProfile();
        return !!profile && profile.provider !== 'anonymous';
    } catch {
        return false;
    }
};

/** Vaulto AI with an account, or AI on this device, can write tonight's summary. */
export const isDaySummaryAvailable = async (): Promise<boolean> => {
    try {
        const provider = await getEffectiveAIProvider();
        const onDevice = provider === 'local' || provider === 'local_llm' || provider === 'local_whisper';
        return canWriteDaySummary({
            provider,
            onDeviceReady: onDevice ? await isLocalLLMReady() : false,
            hasAccount: onDevice ? false : await hasAccountSession(),
        });
    } catch {
        return false;
    }
};

/** A note today: one summary of the day, at its time. Inside `serial`. */
const scheduleRecapNow = async () => {
    const state = await readRecap();
    if (!state.enabled) return;
    // A guest without AI on the phone: no promise the tap cannot keep (it would
    // open a sign-in wall). The setting stays on for after the sign-in.
    if (!(await isDaySummaryAvailable())) {
        if (state.scheduled) {
            await cancel([state.scheduled.id]);
            await write(RECAP_KEY, { ...state, scheduled: null });
        }
        return;
    }
    const now = new Date();
    const step = recapStep(now, state.scheduled ? { day: state.scheduled.day, at: state.scheduled.at } : null);
    if (step.action !== 'schedule') return;
    if (state.scheduled) await cancel([state.scheduled.id]);
    await prepareNotificationChannels();
    try {
        const id = await Notifications.scheduleNotificationAsync({
            content: {
                title: i18n.t('dayRecap.title', 'Your day in notes'),
                body: i18n.t('dayRecap.body', 'Main points and open tasks from today.'),
                data: { url: 'vaultonote://digest?period=day' },
            },
            trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: step.at, channelId: DAY_RECAP_CHANNEL },
        });
        await write(RECAP_KEY, { ...state, scheduled: { id, day: dayKey(now), at: step.at.toISOString() } });
    } catch {
        await write(RECAP_KEY, { ...state, scheduled: null });
    }
};

/** Inside `serial`: a note was already made today (the card follows one). */
const scheduleRecapForToday = async () => {
    if ((await readNudge()).lastNoteDay === dayKey(new Date())) await scheduleRecapNow();
};

// Autosave writes the note every few seconds: the work is done once a day for
// the reminder, and for the summary only while its time can still move.
let handledNoteDay: string | null = null;
let lastRecapCheck = 0;
onNoteWritten((text) => {
    if (!isMeaningfulNoteText(text)) return;
    const now = Date.now();
    const today = dayKey(new Date(now));
    const firstToday = handledNoteDay !== today;
    if (!firstToday && now - lastRecapCheck < 5 * 60 * 1000) return;
    handledNoteDay = today;
    lastRecapCheck = now;
    void serial(async () => {
        if (firstToday) await refreshNudgesNow({ noteNow: true });
        await scheduleRecapNow();
    }).catch(() => undefined);
});

export type DailyNudgeSettings = {
    nudgeEnabled: boolean;
    nudgePaused: boolean;
    time: ClockTime | null;
    recapEnabled: boolean;
    /** It can be written here (an account, or AI on this device): Settings says what it needs otherwise. */
    recapAvailable: boolean;
};

export const getDailyNudgeSettings = async (): Promise<DailyNudgeSettings> => {
    const [nudge, recap, recapAvailable] = await Promise.all([readNudge(), readRecap(), isDaySummaryAvailable()]);
    return { nudgeEnabled: nudge.enabled, nudgePaused: nudge.enabled && nudge.paused, time: nudge.time, recapEnabled: recap.enabled, recapAvailable };
};

/** The daily reminder is on and not paused: the card after the first note has nothing to offer. */
export const isDailyNudgeOn = async (): Promise<boolean> => {
    const nudge = await readNudge();
    return nudge.enabled && !nudge.paused;
};

/**
 * Turns the daily reminder on at this time (or moves it, or resumes it after a
 * pause), with the summary of the day too when asked. Asks for notifications
 * first, with the reason; nothing is turned on without them.
 */
export const enableDailyNudge = async (time: ClockTime, options: { withRecap?: boolean } = {}): Promise<NotificationPermission> => {
    const permission = await ensureNotificationPermission('daily');
    if (permission !== 'granted') return permission;
    await serial(async () => {
        const state = await readNudge();
        // A new time or a resume: set everything again, from scratch.
        await cancel(state.scheduled.map((entry) => entry.id));
        await write(NUDGE_KEY, { ...state, enabled: true, paused: false, time, scheduled: [] });
        await refreshNudgesNow();
        if (options.withRecap) {
            const recap = await readRecap();
            await write(RECAP_KEY, { ...recap, enabled: true });
            await scheduleRecapForToday();
        }
    });
    return 'granted';
};

export const disableDailyNudge = (): Promise<void> =>
    serial(async () => {
        const state = await readNudge();
        await cancel(state.scheduled.map((entry) => entry.id));
        await write(NUDGE_KEY, { ...state, enabled: false, paused: false, scheduled: [] });
    });

/**
 * The summary of the day on or off. It is set when a note is made; turned on
 * after a note today, it comes tonight too.
 */
export const setDayRecapEnabled = async (enabled: boolean): Promise<NotificationPermission> => {
    if (enabled) {
        const permission = await ensureNotificationPermission('recap');
        if (permission !== 'granted') return permission;
    }
    await serial(async () => {
        const state = await readRecap();
        if (!enabled && state.scheduled) await cancel([state.scheduled.id]);
        await write(RECAP_KEY, { enabled, scheduled: enabled ? state.scheduled : null });
        if (enabled) await scheduleRecapForToday();
    });
    return 'granted';
};

const tell = (message: string) => {
    if (Platform.OS === 'android') ToastAndroid.show(message, ToastAndroid.LONG);
    else appAlert(message);
};

/**
 * "Want a nudge tomorrow?" after the first real note: morning, evening, or the
 * time of this note. Notifications are asked for only after a choice, with the
 * reason. The summary of the day comes with it (the card says so).
 */
/**
 * "Want a nudge tomorrow?". onAnswered runs for "No, thanks" or a time, not when
 * the card is closed by system back or a tap outside: that only puts it off.
 */
export const offerDailyNudge = (onAnswered: () => void, now: Date = new Date()) => {
    const choose = (time: ClockTime) => {
        onAnswered();
        void enableDailyNudge(time, { withRecap: true }).then((permission) => {
            if (permission === 'granted') {
                tell(i18n.t('dailyNudge.set', 'Done: tomorrow at {{time}}. You can change it in Settings.', { time: formatClockTime(time) }));
            } else if (permission === 'denied') {
                tell(i18n.t('digest.permissionDenied', 'Allow notifications in Settings'));
            }
        }).catch(() => undefined);
    };
    const sameTime = roundToQuarter(now);
    // A guest without AI on the phone gets no evening summary (scheduleRecapNow):
    // the card does not promise one. It comes after a sign-in, as the setting is on.
    void isDaySummaryAvailable().then((withSummary) => appAlert(
        i18n.t('dailyNudge.title', 'Want a nudge tomorrow?'),
        withSummary
            ? i18n.t('dailyNudge.body', 'A short reminder to say what’s on your mind: 30 seconds of voice is enough. On days with notes, a summary of the day comes in the evening.')
            : i18n.t('dailyNudge.bodyNoSummary', 'A short reminder to say what’s on your mind: 30 seconds of voice is enough.'),
        [
            { text: i18n.t('dailyNudge.notNow', 'No, thanks'), style: 'cancel', onPress: onAnswered },
            { text: i18n.t('dailyNudge.sameTime', 'At this time · {{time}}', { time: formatClockTime(sameTime) }), onPress: () => choose(sameTime) },
            { text: i18n.t('dailyNudge.evening', 'Evening · {{time}}', { time: formatClockTime(NUDGE_EVENING) }), onPress: () => choose(NUDGE_EVENING) },
            { text: i18n.t('dailyNudge.morning', 'Morning · {{time}}', { time: formatClockTime(NUDGE_MORNING) }), onPress: () => choose(NUDGE_MORNING) },
        ],
        // Back / a tap outside: closed without an answer (AppAlertHost calls
        // onDismiss rather than the "No, thanks" button when it is given).
        { cancelable: true, onDismiss: () => undefined },
    ));
};

/** Settings: the time of the daily reminder, from the same three choices. */
export const pickDailyNudgeTime = (onPicked: (time: ClockTime) => void, now: Date = new Date()) => {
    const sameTime = roundToQuarter(now);
    appAlert(
        i18n.t('dailyNudge.settingTitle', 'Daily reminder'),
        undefined,
        [
            { text: i18n.t('common.cancel', 'Cancel'), style: 'cancel' },
            { text: i18n.t('dailyNudge.sameTime', 'At this time · {{time}}', { time: formatClockTime(sameTime) }), onPress: () => onPicked(sameTime) },
            { text: i18n.t('dailyNudge.evening', 'Evening · {{time}}', { time: formatClockTime(NUDGE_EVENING) }), onPress: () => onPicked(NUDGE_EVENING) },
            { text: i18n.t('dailyNudge.morning', 'Morning · {{time}}', { time: formatClockTime(NUDGE_MORNING) }), onPress: () => onPicked(NUDGE_MORNING) },
        ],
        { cancelable: true },
    );
};

const openedFromNudge = async (ids: Set<string>): Promise<boolean> => {
    try {
        const response = await Notifications.getLastNotificationResponseAsync();
        return !!response && ids.has(response.notification.request.identifier);
    } catch {
        return false;
    }
};

/**
 * Each time the app comes to the foreground the next reminders are set again:
 * using the app keeps them going; three ignored in a row pause them.
 */
export const useDailyNudgeUpkeep = (accountKey: string | null = null) => {
    // Signed in or out (a guest who signs in, an account that leaves): the
    // summary of the day is set, or taken back, for a note already made today.
    // At launch once the list is on screen: it asks the keystore and the AI settings.
    useEffect(() => afterFirstScreen(() => {
        void serial(scheduleRecapForToday).catch(() => undefined);
    }), [accountKey]);
    useEffect(() => {
        const refresh = () => {
            void serial(async () => {
                const state = await readNudge();
                if (!state.enabled || state.paused) return;
                await refreshNudgesNow({ openedFromNudge: await openedFromNudge(new Set(state.scheduled.map((entry) => entry.id))) });
            }).catch(() => undefined);
        };
        refresh();
        const subscription = AppState.addEventListener('change', (next) => {
            if (next === 'active') refresh();
        });
        return () => subscription.remove();
    }, []);
};
