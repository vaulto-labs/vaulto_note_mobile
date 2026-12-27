/**
 * The daily reminder ("say what's on your mind") and the evening summary of the
 * day: when each one rings. Local notifications only; nothing leaves the phone.
 * Pure (no React Native), so the timing is tested without a phone:
 * tests/dailyNudges.test.cjs.
 *
 * The daily reminder is not one repeating notification but the next few days
 * set one by one, and set again whenever the app comes to the foreground. A
 * person who stops opening Vaulto gets at most NUDGE_DAYS_AHEAD of them, then
 * nothing: the reminder pauses itself instead of nagging every day.
 */

export type ClockTime = { hour: number; minute: number };

/** Daily reminders set ahead. Also the number ignored in a row that pauses them. */
export const NUDGE_DAYS_AHEAD = 3;
export const NUDGE_MORNING: ClockTime = { hour: 9, minute: 0 };
export const NUDGE_EVENING: ClockTime = { hour: 20, minute: 0 };
/** A reminder this close to now is not set for today: it would ring at once. */
export const NUDGE_MIN_LEAD_MS = 60 * 1000;
/** Reminder texts take turns, so two days in a row never say the same thing. */
export const NUDGE_VARIANTS = 3;

/** The summary of the day comes at this time… */
export const RECAP_AT: ClockTime = { hour: 20, minute: 30 };
/** …or, for notes made after this time, this long after the latest note… */
export const RECAP_LATE_AFTER: ClockTime = { hour: 18, minute: 30 };
export const RECAP_DELAY_MS = 2 * 3600_000;
/** …but never later than this; after it, no summary that day. */
export const RECAP_LATEST: ClockTime = { hour: 22, minute: 0 };
export const RECAP_MIN_LEAD_MS = 5 * 60 * 1000;
/** A later note moves the summary only by more than this (autosave runs every few seconds). */
export const RECAP_MOVE_MIN_MS = 10 * 60 * 1000;

/** Shorter text is a microphone check or a stray word, not a note (as in returnPrompts). */
export const NUDGE_MEANINGFUL_CHARS = 20;

export const isMeaningfulNoteText = (text: string | null | undefined): boolean =>
    (text ?? '').replace(/\s+/g, ' ').trim().length >= NUDGE_MEANINGFUL_CHARS;

const pad = (value: number) => String(value).padStart(2, '0');
export const dayKey = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

const at = (base: Date, time: ClockTime, addDays = 0): Date =>
    new Date(base.getFullYear(), base.getMonth(), base.getDate() + addDays, time.hour, time.minute, 0, 0);

export const isClockTime = (value: unknown): value is ClockTime =>
    !!value && typeof value === 'object'
    && Number.isInteger((value as ClockTime).hour) && (value as ClockTime).hour >= 0 && (value as ClockTime).hour <= 23
    && Number.isInteger((value as ClockTime).minute) && (value as ClockTime).minute >= 0 && (value as ClockTime).minute <= 59;

/** "At this time": now, to the nearest quarter of an hour (23:55 -> 23:45, not tomorrow's 0:00). */
export const roundToQuarter = (now: Date): ClockTime => {
    const minutes = Math.min(now.getHours() * 60 + Math.round(now.getMinutes() / 15) * 15, 23 * 60 + 45);
    return { hour: Math.floor(minutes / 60), minute: minutes % 60 };
};

/**
 * The next NUDGE_DAYS_AHEAD reminder times. Today is skipped when its time has
 * passed or a note was already made today: the reminder has done its job.
 */
export const planNudgeTimes = (time: ClockTime, now: Date, lastNoteDay: string | null): Date[] => {
    const today = at(now, time);
    const skipToday = today.getTime() - now.getTime() < NUDGE_MIN_LEAD_MS || lastNoteDay === dayKey(now);
    const times: Date[] = [];
    for (let day = skipToday ? 1 : 0; times.length < NUDGE_DAYS_AHEAD; day += 1) times.push(at(now, time, day));
    return times;
};

/** The text of the reminder on this day: 0..NUDGE_VARIANTS-1, never the same two days running. */
export const nudgeVariant = (date: Date): number => {
    const days = Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
    return ((days % NUDGE_VARIANTS) + NUDGE_VARIANTS) % NUDGE_VARIANTS;
};

export type NudgeRefresh = 'reschedule' | 'pause';

/**
 * The app came to the foreground. The reminders set at the last visit that have
 * already rung all went unopened (every visit sets them again), unless the one
 * the app was just opened from is among them. All NUDGE_DAYS_AHEAD of them
 * ignored: pause, and say so once.
 */
export const nudgeRefreshStep = (input: {
    /** ISO times of the reminders set at the last visit. */
    scheduled: string[];
    now: number;
    /** The app was opened by tapping one of them. */
    openedFromNudge: boolean;
}): NudgeRefresh => {
    if (input.openedFromNudge) return 'reschedule';
    const rung = input.scheduled.filter((iso) => {
        const time = Date.parse(iso);
        return Number.isFinite(time) && time <= input.now;
    }).length;
    return rung >= NUDGE_DAYS_AHEAD ? 'pause' : 'reschedule';
};

/** Two plans are the same: nothing to cancel and set again. */
export const samePlan = (scheduled: string[], planned: Date[]): boolean =>
    scheduled.length === planned.length && planned.every((date, index) => scheduled[index] === date.toISOString());

export type RecapStored = { day: string; at: string } | null;
export type RecapStep = { action: 'keep' } | { action: 'none' } | { action: 'schedule'; at: Date };

/**
 * A note was made now. One summary per day with notes: at 20:30, or for an
 * evening note two hours after it (not after 22:00). A summary that already
 * rang today is not repeated; a waiting one moves only by more than 10 minutes.
 */
export const recapStep = (now: Date, stored: RecapStored): RecapStep => {
    const today = dayKey(now);
    const storedAt = stored && stored.day === today ? Date.parse(stored.at) : NaN;
    if (Number.isFinite(storedAt) && storedAt <= now.getTime()) return { action: 'none' };
    let target = at(now, RECAP_AT).getTime();
    if (now.getTime() >= at(now, RECAP_LATE_AFTER).getTime()) target = Math.max(target, now.getTime() + RECAP_DELAY_MS);
    target = Math.min(target, at(now, RECAP_LATEST).getTime());
    if (target - now.getTime() < RECAP_MIN_LEAD_MS) return Number.isFinite(storedAt) ? { action: 'keep' } : { action: 'none' };
    if (Number.isFinite(storedAt) && Math.abs(target - storedAt) <= RECAP_MOVE_MIN_MS) return { action: 'keep' };
    return { action: 'schedule', at: new Date(target) };
};

/**
 * Whether the summary of the day can be written for this person tonight. Vaulto
 * AI writes it only with an account (the server refuses guests); AI on this
 * device needs its model. Without either, the 20:30 notification would promise
 * a summary and open a sign-in wall, so it is not set: the reminder to record
 * still is. The setting stays on, and once the person signs in (or downloads
 * the model) the summary comes as for anyone else.
 */
export const canWriteDaySummary = (input: {
    provider: string | null | undefined;
    onDeviceReady: boolean;
    hasAccount: boolean;
}): boolean => {
    const provider = input.provider || 'vaulto_ai';
    if (provider === 'local' || provider === 'local_llm' || provider === 'local_whisper') return input.onDeviceReady;
    if (provider === 'vaulto_ai') return input.hasAccount;
    // An own AI key (OpenAI-compatible) answers without our account.
    return true;
};
