/**
 * Task reminders are local notifications; the phone fires them with no server.
 * Each one is remembered here with the note and the task it belongs to, so a
 * reminder follows its task: it rings when the task's line says, and is taken
 * back when the note is deleted, the task's checkbox is ticked, or the task (or
 * its time) is removed from the note's checklist. A reminder taken back this
 * way waits (`off`) and is set again when its task comes back: the note is
 * restored, the box unticked. Pure (no React Native), so tests can load it.
 */
import { checklistTitlesFromMarkdown, isTaskInNote } from './taskExtraction';
import { readTaskLine, whenDate, type TaskLine } from './reminderWhen';

export interface TaskReminderEntry {
    /** The scheduled notification's identifier. */
    id: string;
    /** Whose notes this reminder belongs to (a phone may switch accounts). */
    userId: string;
    noteId: string;
    /** The task's own title, even when the notification hides it. */
    title: string;
    /** ISO time the notification fires. */
    at: string;
    /** The task has been seen as a checklist item of the note. */
    seenInNote?: boolean;
    /** The time as the task's line has it (utils/reminderWhen `key`), once the app or the note wrote one. */
    when?: string;
    /** Times this task had before: another version of the note may still show them. */
    before?: string[];
    /** Other open lines with the same time, so that a reworded line is told from its neighbour. */
    twins?: number;
    /** The notification hides the task's words. */
    hidden?: boolean;
    /** No notification is set: the task is ticked, gone or past. */
    off?: boolean;
    /** When the note was found deleted (ISO). */
    deletedAt?: string;
    /** About the note itself, not a line of it: this moment on the phone's clock, wherever the phone is. */
    wholeNote?: { date: string; time: string };
}

/** What the reminder's note looks like now. */
export type ReminderNoteState =
    | { kind: 'deleted' }
    /** Not readable on this phone (locked, not yet decrypted): nothing can be judged. */
    | { kind: 'unknown' }
    /** Every text of the note (all versions), as Markdown. `hidden`: its words must not show in a notification. */
    | { kind: 'readable'; texts: string[]; hidden?: boolean };

export interface ReconcileResult {
    /** Notifications to cancel. */
    cancel: string[];
    /** Entries to set (again) under their own id, at their time and with their title. */
    arm: TaskReminderEntry[];
    /** The registry after reconciling. */
    entries: TaskReminderEntry[];
    changed: boolean;
}

/** A reminder for a task with a date but no time rings at 9:00 local time that day. */
export const DEFAULT_REMINDER_HOUR = 9;
/** A date-only task due today, set after 9:00: remind this much later instead. */
const LATE_SAME_DAY_DELAY_MS = 60 * 60_000;
/** ...rounded up to a whole number of these, so it reads as 15:05, not 15:03. */
const LATE_SAME_DAY_ROUND_MS = 5 * 60_000;
/** Reminders closer than this to now count as already passed. */
export const REMINDER_MIN_LEAD_MS = 30_000;

const REMINDER_DATE = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/;
const REMINDER_TIME = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/;

/**
 * When a task reminder fires, in the phone's local time zone.
 *
 * - "YYYY-MM-DD" + "HH:MM" (24 h, as task extraction stores it): that moment.
 * - Date only (time empty, missing or not "HH:MM"): 9:00 that day. An empty
 *   time used to become 00:00 (`Number('')` is 0), so date-only reminders
 *   rang at midnight.
 * - Date only, due today, and 9:00 has passed: an hour from now (rounded up to
 *   5 minutes) while that is still today — the user asked for a reminder of
 *   something due today, a morning in the past would be refused. Later than
 *   that the result stays 9:00 and the caller reports it as passed.
 *
 * Local Date fields keep DST right: 9:00 is 9:00 on the day clocks change. A
 * time inside the spring-forward gap (02:30 where 02:00 jumps to 03:00)
 * becomes the first moment after it, as the JS Date constructor does.
 * Returns null for a date that is not a real calendar day.
 */
export const reminderDateFor = (date: string, time?: string | null, now: number = Date.now()): Date | null => {
    const dateMatch = (date || '').match(REMINDER_DATE);
    if (!dateMatch) return null;
    const [year, month, day] = [Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3])];
    const dayStart = new Date(year, month - 1, day);
    if (dayStart.getFullYear() !== year || dayStart.getMonth() !== month - 1 || dayStart.getDate() !== day) return null;

    const timeMatch = (time || '').match(REMINDER_TIME);
    if (timeMatch) return new Date(year, month - 1, day, Number(timeMatch[1]), Number(timeMatch[2]), 0, 0);

    const morning = new Date(year, month - 1, day, DEFAULT_REMINDER_HOUR, 0, 0, 0);
    if (morning.getTime() > now + REMINDER_MIN_LEAD_MS) return morning;
    const later = new Date(Math.ceil((now + LATE_SAME_DAY_DELAY_MS) / LATE_SAME_DAY_ROUND_MS) * LATE_SAME_DAY_ROUND_MS);
    const sameDay = later.getFullYear() === year && later.getMonth() === month - 1 && later.getDate() === day;
    return sameDay ? later : morning;
};

/** Fired a minute ago or earlier: the system already showed it. */
const EXPIRED_GRACE_MS = 60_000;
/** A reminder that rang still follows its line for a while: the person may give it a new time. */
const KEEP_AFTER_MS = 7 * 24 * 3600_000;
/** As long as a deleted note can be restored, and a day more. */
const KEEP_DELETED_MS = 31 * 24 * 3600_000;

/** Checklist lines that are this task, with their ticked state. */
export const taskChecklistStates = (title: string, markdown: string): boolean[] => {
    const states: boolean[] = [];
    for (const line of (markdown || '').split('\n')) {
        const match = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+/);
        if (!match) continue;
        if (isTaskInNote({ title }, checklistTitlesFromMarkdown(line))) {
            states.push(match[1] !== ' ');
        }
    }
    return states;
};

/** Same note and the same task (null: the note itself): a second reminder replaces the first. */
export const isSameTask = (entry: TaskReminderEntry, noteId: string, title: string | null): boolean =>
    entry.noteId === noteId && !!entry.wholeNote === (title === null)
    && (title === null || entry.title.trim().toLowerCase() === title.trim().toLowerCase());

type Line = TaskLine & { raw: string; checked: boolean; name: string; text: number };

const nameOf = (title: string): string => checklistTitlesFromMarkdown(`- [ ] ${title}`)[0] ?? '';

const checklistLines = (texts: string[]): Line[] => texts.flatMap((markdown, text) => (markdown || '').split('\n').flatMap((raw) => {
    const match = raw.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (!match) return [];
    const line = readTaskLine(match[2]);
    return [{ ...line, raw, checked: match[1] !== ' ', name: nameOf(line.title), text }];
}));

/** `name`s of the note's other reminders: their lines are not this one's. */
const linesOfTask = (entry: TaskReminderEntry, lines: Line[], others: Set<string>): Line[] => {
    const own = nameOf(entry.title);
    const same = lines.filter((line) => line.name === own);
    if (same.length > 0) return same;
    const free = lines.filter((line) => !others.has(line.name));
    const covering = free.filter((line) => isTaskInNote({ title: entry.title }, checklistTitlesFromMarkdown(line.raw)));
    if (covering.length > 0) return covering;
    // The words were edited, the time was not: still the same line, unless it may be a neighbour's.
    if (!entry.seenInNote || !entry.when) return [];
    const sameTime = free.filter((line) => line.key === entry.when);
    return new Set(sameTime.map((line) => line.name)).size === 1 && !entry.twins ? sameTime : [];
};

/** The time the person gave the task instead of the one it had; undefined when it was not changed, null when removed. */
const changedTime = (entry: TaskReminderEntry, open: Line[]): Line | null | undefined => {
    const timed = open.filter((line) => line.when);
    const current = timed.filter((line) => line.key === entry.when);
    const old = entry.before ?? [];
    const fresh = timed.filter((line) => line.key !== entry.when && !old.includes(line.key));
    // Still there in one version of the note, changed in another. Both in one text are two tasks of one name.
    if (current.length > 0) return fresh.find((line) => !current.some((other) => other.text === line.text));
    if (timed.length > 0) return fresh[0] ?? timed[0];
    // "31 дек., 10:3": still being typed.
    return open.some((line) => line.unclear) ? undefined : null;
};

/** A reminder about the note itself: its lines do not matter, and 10:00 is 10:00 after a flight too. */
const followClock = (entry: TaskReminderEntry, moment: { date: string; time: string }, now: number): TaskReminderEntry => {
    const at = reminderDateFor(moment.date, moment.time, now);
    // Already past here: better at the moment it had than not at all.
    const moved = !!at && at.getTime() > now + REMINDER_MIN_LEAD_MS;
    return { ...entry, off: undefined, ...(moved ? { at: at.toISOString() } : {}) };
};

/** The entry as its note says it should be: `off` when nothing should ring. */
const followLine = (entry: TaskReminderEntry, lines: Line[], others: Set<string>, now: number): TaskReminderEntry => {
    const mine = linesOfTask(entry, lines, others);
    // Reminded straight from "Find tasks" without adding it to the note: only deleting the note ends it.
    if (mine.length === 0) return entry.seenInNote ? { ...entry, off: true } : { ...entry, off: undefined };
    const next: TaskReminderEntry = { ...entry, seenInNote: true };
    const open = mine.filter((line) => !line.checked);
    // Ticked off: done, nothing to remind about.
    if (open.length === 0) return { ...next, off: true };
    delete next.off;

    let line = open.find((item) => item.key && item.key === entry.when) ?? open[0];
    if (!entry.when) {
        // The line's own time, once it is the reminder's: from then on the line decides.
        const at = new Date(entry.at);
        const written = open.find((item) => {
            if (!item.when) return false;
            const { date, time } = whenDate(item.when, at);
            const said = reminderDateFor(date, time, now);
            return !!said && (time ? said.getTime() === at.getTime() : said.toDateString() === at.toDateString());
        });
        if (written) {
            next.when = written.key;
            line = written;
        }
    } else {
        const changed = changedTime(entry, open);
        if (changed === null) return { ...next, off: true };
        const said = changed?.when ? whenDate(changed.when, new Date(entry.at)) : null;
        const at = said && reminderDateFor(said.date, said.time, now);
        if (changed && at) {
            next.at = at.toISOString();
            next.when = changed.key;
            next.before = [...(entry.before ?? []), entry.when].filter((key) => key !== changed.key).slice(-5);
            line = changed;
        }
    }
    if (next.when && line.key === next.when) {
        // The notification says what the line says now.
        if (line.title && line.name !== nameOf(entry.title)) next.title = line.title;
        const twins = new Set(lines.filter((other) => other.key === next.when && other.name !== line.name && !others.has(other.name)).map((other) => other.name)).size;
        if (twins) next.twins = twins;
        else delete next.twins;
    }
    return next;
};

/** The notes moved to another owner on this phone (a guest signed in): their reminders are that owner's now. */
export const moveRemindersToOwner = (entries: TaskReminderEntry[], fromUserId: string, toUserId: string): TaskReminderEntry[] =>
    entries.map((entry) => (entry.userId === fromUserId ? { ...entry, userId: toUserId } : entry));

/** The same reminder under the note's new id (a note restored from the trash is a new note). */
export const moveReminders = (entries: TaskReminderEntry[], userId: string, fromNoteId: string, toNoteId: string): TaskReminderEntry[] =>
    entries.map((entry) => (entry.userId === userId && entry.noteId === fromNoteId ? { ...entry, noteId: toNoteId } : entry));

export const reconcileTaskReminders = (
    stored: TaskReminderEntry[],
    userId: string,
    noteState: (noteId: string) => ReminderNoteState,
    now: number = Date.now(),
    /** False for a guest whose notes have just moved away: a late look with its old list takes nothing back. */
    mayTakeOver = true,
): ReconcileResult => {
    const cancel: string[] = [];
    const arm: TaskReminderEntry[] = [];
    const kept: TaskReminderEntry[] = [];
    const read = new Map<string, { state: ReminderNoteState; lines: Line[] }>();
    const noteOf = (noteId: string) => {
        const known = read.get(noteId);
        if (known) return known;
        const state = noteState(noteId);
        const note = { state, lines: state.kind === 'readable' ? checklistLines(state.texts) : [] };
        read.set(noteId, note);
        return note;
    };
    // Set before the sign-in, by a version that left them with the guest: the
    // note is this account's now, and only it can say what becomes of them.
    const entries = stored.map((entry) => (
        mayTakeOver && entry.userId !== userId && noteOf(entry.noteId).state.kind === 'readable' ? { ...entry, userId } : entry));
    let changed = entries.some((entry, index) => entry !== stored[index]);
    const drop = (entry: TaskReminderEntry, rang: boolean) => {
        if (!entry.off && !rang) cancel.push(entry.id);
        changed = true;
    };
    for (const entry of entries) {
        const at = new Date(entry.at).getTime();
        const rang = !Number.isFinite(at) || at < now - EXPIRED_GRACE_MS;
        if (rang && (entry.userId !== userId || !entry.when || !(at > now - KEEP_AFTER_MS))) {
            drop(entry, true);
            continue;
        }
        if (entry.userId !== userId) {
            kept.push(entry);
            continue;
        }
        const { state, lines } = noteOf(entry.noteId);
        let next = entry;
        if (state.kind === 'deleted') {
            const deletedAt = entry.deletedAt ?? new Date(now).toISOString();
            if (rang || now - new Date(deletedAt).getTime() > KEEP_DELETED_MS) {
                drop(entry, rang);
                continue;
            }
            next = { ...entry, off: true, deletedAt };
        } else if (state.kind === 'readable') {
            const others = new Set(entries
                .filter((other) => other !== entry && !other.wholeNote && other.userId === userId && other.noteId === entry.noteId)
                .map((other) => nameOf(other.title)));
            next = entry.wholeNote ? followClock(entry, entry.wholeNote, now) : followLine(entry, lines, others, now);
            delete next.deletedAt;
            if (state.hidden && !next.hidden) next = { ...next, hidden: true };
        }
        // Rang, or its time has passed: nothing to set, yet a new time in its line would set it again.
        const lead = entry.off || next.at !== entry.at ? REMINDER_MIN_LEAD_MS : -EXPIRED_GRACE_MS;
        if (new Date(next.at).getTime() <= now + lead) next = { ...next, off: true };
        if (next.off) {
            if (!entry.off && !rang) cancel.push(entry.id);
        } else if (entry.off || next.at !== entry.at || next.title !== entry.title || !!next.hidden !== !!entry.hidden) {
            arm.push(next);
        }
        const same = JSON.stringify(next) === JSON.stringify(entry);
        if (!same) changed = true;
        kept.push(same ? entry : next);
    }
    return { cancel, arm, entries: kept, changed };
};
