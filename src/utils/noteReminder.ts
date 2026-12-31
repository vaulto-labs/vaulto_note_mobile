/**
 * "Remind me tomorrow" under the first notes' text: what the button offers and
 * what the notification says. Pure (no React Native), so it is tested without a
 * phone: tests/noteReminder.test.cjs.
 */
import { findPlainTasks } from './plainTasks';
import { readTaskLine } from './reminderWhen';
import { localDateString } from './taskExtraction';
import { reminderDateFor } from './taskReminders';

/** Local calendar day (YYYY-MM-DD) and time (HH:MM). */
export type NoteMoment = { date: string; time: string };

/** Tomorrow at this time when the text names no day and time of its own. */
export const NOTE_REMINDER_TIME = '10:00';
/** Until this hour "tomorrow" may well mean after a night's sleep: ask which day. */
const LATE_NIGHT_UNTIL_HOUR = 4;
/** A notification's title is one line. */
const REMINDER_TITLE_CHARS = 60;
/** Only the beginning of a long text is looked at, and this many of its moments are offered. */
const READ_CHARS = 1500;
const MAX_MOMENTS = 3;
/** A moment closer than this is not worth a reminder. */
const MIN_LEAD_MS = 10 * 60_000;

/** One moment is on the button and set by a tap; several are asked about first. */
export type NoteReminderPlan = {
    moments: NoteMoment[];
    /** The text itself names them (not the usual tomorrow at 10:00). */
    spoken: boolean;
    /** Every moment is tomorrow: the button may say so. */
    tomorrow: boolean;
};

const dayAfter = (now: Date, days: number): string =>
    localDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));

/** The app wrote a time into a line of this text: that reminder is set already (by voice). */
export const hasLineReminder = (text: string): boolean => text.split('\n').some((line) => readTaskLine(line).written);

/** What "Find tasks" without a model would remind of: a day and a time, soonest first. */
const namedMoments = (text: string, now: Date): NoteMoment[] => {
    const found = new Map<number, NoteMoment>();
    for (const { date, time } of findPlainTasks(text.slice(0, READ_CHARS), now)) {
        const at = date && time ? reminderDateFor(date, time) : null;
        if (date && time && at && at.getTime() >= now.getTime() + MIN_LEAD_MS) found.set(at.getTime(), { date, time });
    }
    return [...found].sort(([a], [b]) => a - b).slice(0, MAX_MOMENTS).map(([, moment]) => moment);
};

export const noteReminderPlan = (text: string, { now, createdAt }: {
    now: Date;
    /** When the note was made (ISO): "tomorrow" said on another day is another tomorrow. */
    createdAt?: string | null;
}): NoteReminderPlan => {
    const today = dayAfter(now, 0);
    const tomorrow = dayAfter(now, 1);
    const usual: NoteMoment = { date: tomorrow, time: NOTE_REMINDER_TIME };
    const made = createdAt ? new Date(createdAt) : now;
    const spoken = localDateString(made) === today ? namedMoments(text, now) : [];
    let moments = [usual];
    if (spoken.length === 1) moments = spoken;
    else if (spoken.length > 1) {
        const named = spoken.some(({ date, time }) => date === usual.date && time === usual.time);
        moments = named ? spoken : [...spoken, usual];
    } else if (now.getHours() < LATE_NIGHT_UNTIL_HOUR) moments = [{ date: today, time: NOTE_REMINDER_TIME }, usual];
    return { moments, spoken: spoken.length > 0, tomorrow: moments.every(({ date }) => date === tomorrow) };
};

/** The first line with words, without list marks, cut between words. */
export const noteReminderTitle = (text: string): string => {
    const line = text.split('\n')
        .map((part) => part.replace(/^\s*(?:[-*+•#>]+\s+)?(?:\[[ xX]?\]\s*)?/, '').replace(/\s+/g, ' ').trim())
        .find(Boolean) ?? '';
    const letters = Array.from(line);
    if (letters.length <= REMINDER_TITLE_CHARS) return line;
    const cut = letters.slice(0, REMINDER_TITLE_CHARS - 1).join('');
    const space = cut.lastIndexOf(' ');
    return `${(space > REMINDER_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/, '')}…`;
};
