/**
 * "Перенеси на десять утра", "move it to Friday", "напомни на час позже",
 * "отмени напоминание": the time in the task's line changes, and the reminder
 * with it. Only when it is plain which one is meant: the note has a single
 * reminder, or the phrase names its task. Otherwise the words stay as text.
 */
import { findMentionedChecklistItems, normalizeChecklistCommandText } from './checklistVoiceCommand';
import { cleanDictation } from './dictationCleanup';
import { readTaskLine, whenDate } from './reminderWhen';
import { isRichHtmlContent, richContentToAgentMarkdown } from './richContent';
import { readSpokenMoment, spokenReminderLine, type SpokenReminder } from './spokenReminder';
import { REMINDER_MIN_LEAD_MS, reminderDateFor } from './taskReminders';

export type ReminderChange = { edit: 'move' | 'cancel'; content: string; reminder?: SpokenReminder };

// ─── The reminders of a note ────────────────────────────────────────────────

/** One checklist item without those nested under it (as in checklistVoiceCommand). */
const RICH_ITEM_REGEX = /<li\b(?=[^>]*data-type=(["'])taskItem\1)[^>]*>(?:(?!<(?:ul|ol|li)\b)[\s\S])*?(?:<\/li>|(?=<(?:ul|ol)\b))/gi;
const ITEM_REGEX = /^(\s*[-*]\s*)\[([ xX]?)\](\s*)(.*)$/;

type ReminderLine = { index: number; title: string; key: string; at: Date; date: string; time: string | null };

/** The items' texts with their ticks, one per line of Markdown or item of the editor's HTML. */
const itemsOf = (content: string): (RegExpMatchArray | null)[] => (isRichHtmlContent(content)
    ? [...content.matchAll(RICH_ITEM_REGEX)].map(([block]) => richContentToAgentMarkdown(block.endsWith('</li>') ? block : `${block}</li>`).trim().split('\n')[0].match(ITEM_REGEX))
    : content.split('\n').map((line) => line.match(ITEM_REGEX)));

const remindersIn = (content: string, now: Date): ReminderLine[] => itemsOf(content).flatMap((item, index) => {
    if (!item || /x/i.test(item[2])) return [];
    const { title, when, key, written } = readTaskLine(item[4]);
    if (!title || !when || !written) return [];
    const { date, time } = whenDate(when, now);
    const at = reminderDateFor(date, time, now.getTime());
    return at ? [{ index, title, key, at, date, time }] : [];
});

/** The line with another time after its dash (' — пт, 1 янв., 10:00'), or with none. */
const withTime = (content: string, index: number, tail: string): string | null => {
    const cut = (text: string): string | null => {
        const dash = Math.max(text.lastIndexOf('—'), text.lastIndexOf('&mdash;'));
        if (dash < 0) return null;
        const tags = text.slice(dash).match(/<[^>]+>/g)?.join('') ?? '';
        return text.slice(0, dash).replace(/(?:\s|&nbsp;)+$/u, '') + tail + tags;
    };
    let done = false;
    const change = (text: string): string => {
        const next = cut(text);
        done = next !== null;
        return next ?? text;
    };
    let next: string;
    if (isRichHtmlContent(content)) {
        let at = -1;
        next = content.replace(RICH_ITEM_REGEX, (block) => {
            at += 1;
            return at === index ? block.replace(/(<p\b[^>]*>)([\s\S]*?)(?=<\/p>)/i, (_all, open: string, inner: string) => open + change(inner)) : block;
        });
    } else {
        next = content.split('\n').map((line, at) => (at === index ? change(line) : line)).join('\n');
    }
    return done && next !== content ? next : null;
};

// ─── Which one ──────────────────────────────────────────────────────────────

/** Words that point at the reminder without naming its task. */
const POINTING = new Set([
    'мне', 'нам', 'это', 'этот', 'эту', 'его', 'её', 'ее', 'напоминание', 'напоминания', 'напоминалку', 'время', 'срок', 'задачу', 'дело',
    'о', 'об', 'про', 'на', 'с', 'и', 'том', 'что', 'чтобы',
    'it', 'this', 'that', 'the', 'my', 'reminder', 'task', 'time', 'of', 'for', 'about', 'to', 'me',
]);

/** One that rang a moment ago may be the one meant, an old one still in the list is not. */
const JUST_RANG_MS = 24 * 3600_000;

const reminderMeant = (lines: ReminderLine[], named: string, now: Date, upcomingOnly: boolean): ReminderLine | null => {
    const words = named.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.some((word) => !POINTING.has(word))) {
        const { items, residualWords } = findMentionedChecklistItems(lines.map((line) => `- [ ] ${line.title}`).join('\n'), named);
        // "Перенеси позвонить врачу на завтра": the task's own words, its verb too.
        const own = new Set(items[0]?.text.match(/[\p{L}\p{N}]+/gu) ?? []);
        if (items.length !== 1 || residualWords.some((word) => !POINTING.has(word) && !own.has(word))) return null;
        const same = lines.filter((line) => normalizeChecklistCommandText(line.title) === items[0].text);
        return same.length === 1 ? same[0] : null;
    }
    const ahead = lines.filter((line) => line.at.getTime() > now.getTime() - (upcomingOnly ? 0 : JUST_RANG_MS));
    const meant = ahead.length > 0 || upcomingOnly ? ahead : lines;
    return meant.length === 1 ? meant[0] : null;
};

// ─── To what time ───────────────────────────────────────────────────────────

const OPENING = '^(?:(?:ну|а|и|так|вот|ой|слушай|пожалуйста|нет|vaulto|please|ok|okay|окей|oh|hey|and|so|no|(?:can|could|would)\\s+you|можешь|давай)[\\s,]+)*';
/** "Отложи на час", "snooze for an hour": later by that much. */
const PUT_OFF_REGEX = new RegExp(`${OPENING}(?:отложи(?:те)?|postpone|snooze|delay|push(?=\\s+(?:it|this|the\\s+reminder)?\\s*back))(?!\\p{L})`, 'iu');
const MOVE_REGEX = new RegExp(`${OPENING}(?:перенеси(?:те)?|передвинь(?:те)?|сдвинь(?:те)?|переставь(?:те)?|переназначь(?:те)?|поменяй(?:те)?|измени(?:те)?|смени(?:те)?|move|change|reschedule|shift|push)(?!\\p{L})`, 'iu');
/** "Make it 3 pm", "set the reminder to 3 pm": ordinary verbs, so only with "it" or "the reminder". */
const MAKE_REGEX = new RegExp(`${OPENING}(?:make|set)(?=\\s+(?:it|this|(?:the|my)\\s+reminder)\\s)`, 'iu');
/** "Напомни на час позже": asked again about the reminder there is. */
const AGAIN_REGEX = new RegExp(`${OPENING}(?:напомни(?:те)?|remind\\s+me)(?!\\p{L})`, 'iu');
const CANCEL_REGEX = new RegExp(`${OPENING}(?:отмени(?:те)?|удали(?:те)?|убери(?:те)?|сними(?:те)?|сбрось(?:те)?|cancel|delete|remove|clear|turn\\s+off)\\s+(?=(?:(?:это|мо[её]|the|my|this|that)\\s+)?(?:напоминани[ея]|напоминалку|reminder)(?!\\p{L}))`, 'iu');

const COUNTS: [RegExp, number][] = [
    [/^(?:одну|один|одно|an?|one)$/iu, 1], [/^(?:дв[ае]|пару|two|a\s+couple\s+of)$/iu, 2], [/^(?:три|three)$/iu, 3], [/^(?:четыре|four)$/iu, 4], [/^(?:пять|five)$/iu, 5],
    [/^(?:десять|ten)$/iu, 10], [/^(?:пятнадцать|fifteen)$/iu, 15], [/^(?:двадцать|twenty)$/iu, 20], [/^(?:тридцать|thirty)$/iu, 30], [/^(?:сорок|forty)$/iu, 40],
];
const COUNT = '(\\d{1,3}|одну|один|одно|два|две|пару|три|четыре|пять|десять|пятнадцать|двадцать|тридцать|сорок|a\\s+couple\\s+of|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty)';
const UNIT = '(минут(?:ок|ы|у)?|minutes?|mins?|час(?:а|ов|ик|ок)?|hours?|день|дня|дней|days?|недел[юиь]|weeks?)';
const AMOUNT = `(?:(полчас(?:а|ика)|half\\s+an\\s+hour)|(полтора\\s+часа|an?\\s+hour\\s+and\\s+a\\s+half)|(?:${COUNT}\\s+)?${UNIT})`;
const LATER = '(?:позже|попозже|позднее|вперёд|вперед|later)';
const EARLIER = '(?:раньше|пораньше|earlier)';

type Shift = { minutes: number; days: number; bare: boolean };

/** "На час позже", "by 30 minutes", "раньше на полчаса"; `bare` when it does not say which way. */
const readShift = (text: string): Shift | null => {
    const match = text.match(new RegExp(`^(?:back\\s+)?(?:(${LATER}|${EARLIER})\\s+)?(?:(?:на|by|for)\\s+)?${AMOUNT}(?:\\s+(${LATER}|${EARLIER}))?$`, 'iu'));
    if (!match || (match[1] && match[6])) return null;
    const way = match[1] ?? match[6];
    const sign = way && new RegExp(`^${EARLIER}$`, 'iu').test(way) ? -1 : 1;
    const count = match[4] ? Number(match[4]) || (COUNTS.find(([form]) => form.test(match[4]))?.[1] ?? 0) : 1;
    const unit = (match[5] ?? '').toLowerCase();
    if (match[2] || match[3]) return { minutes: sign * (match[2] ? 30 : 90), days: 0, bare: !way };
    if (!count) return null;
    if (/^(?:мин|min)/u.test(unit)) return { minutes: sign * count, days: 0, bare: !way };
    if (/^(?:час|hour)/u.test(unit)) return { minutes: sign * count * 60, days: 0, bare: !way };
    // "Перенеси на неделю", "на два дня": only later is meant.
    return { minutes: 0, days: sign * count * (/^(?:нед|week)/u.test(unit) ? 7 : 1), bare: false };
};

const pad = (value: number): string => String(value).padStart(2, '0');
const dateOf = (at: Date): string => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
const timeOf = (at: Date): string => `${pad(at.getHours())}:${pad(at.getMinutes())}`;

type NewTime = { date: string; time: string | null };

const shifted = (line: ReminderLine, { minutes, days }: Shift, now: Date): NewTime => {
    // One that already rang is put off from now.
    const at = new Date(line.at);
    if (at.getTime() <= now.getTime()) {
        if (minutes) at.setTime(now.getTime());
        else at.setFullYear(now.getFullYear(), now.getMonth(), now.getDate());
    }
    at.setDate(at.getDate() + days);
    at.setMinutes(at.getMinutes() + minutes);
    return { date: dateOf(at), time: minutes ? timeOf(at) : line.time };
};

const movedTo = (line: ReminderLine, words: string, now: Date): NewTime | null => {
    const read = readSpokenMoment(words, now);
    if (!read?.date) return null;
    let { date, time } = read;
    if (read.dayNamed) {
        // "Перенеси на пятницу" keeps its hour.
        time ??= line.time;
    } else if (line.date > dateOf(now)) {
        // Only an hour was said: the day stays.
        const [year, month, day] = line.date.split('-').map(Number);
        const there = readSpokenMoment(words, new Date(year, month - 1, day));
        if (!there?.date) return null;
        ({ date, time } = there);
    }
    if (read.openHour && time && line.time) {
        // "На девять" of a reminder at 19:00 is nine in the evening.
        const hour = Number(time.slice(0, 2));
        const had = Number(line.time.slice(0, 2));
        if (hour >= 7 && hour < 12 && Math.abs(hour + 12 - had) < Math.abs(hour - had)) time = `${hour + 12}${time.slice(2)}`;
    }
    return { date, time };
};

/** The words after the verb: what names the reminder and the time it goes to. */
const resolveMove = (rest: string, lines: ReminderLine[], now: Date, kind: 'move' | 'putOff' | 'again'): { line: ReminderLine; to: NewTime } | null => {
    const starts = [0, ...[...rest.matchAll(/\s+/gu)].map((space) => (space.index ?? 0) + space[0].length)];
    for (const start of starts) {
        const words = rest.slice(start);
        const shift = readShift(words);
        const isTime = !shift && kind !== 'again' && !!readSpokenMoment(words, now);
        if (!shift && !isTime) continue;
        const line = reminderMeant(lines, rest.slice(0, start), now, false);
        if (!line) return null;
        if (shift) {
            // "Перенеси на два часа" may be two o'clock as well as two hours later.
            if (shift.bare && kind !== 'putOff') return null;
            return { line, to: shifted(line, shift, now) };
        }
        // "Отложи на десять": minutes or ten o'clock.
        if (kind === 'putOff' && readSpokenMoment(words, now)?.openHour && !readSpokenMoment(words, now)?.dayNamed) return null;
        const to = movedTo(line, words, now);
        return to && { line, to };
    }
    return null;
};

/** The note after a request that moves or cancels one of its reminders; null when it is not such a request. */
export const resolveReminderChange = (
    content: string,
    transcript: string,
    options: { saidAt?: Date; formatReminder?: (reminder: SpokenReminder) => string } = {},
): ReminderChange | null => {
    const raw = (transcript || '').trim();
    if (!content?.includes('—') && !content?.includes('&mdash;') || !raw || raw.length > 160) return null;
    const said = cleanDictation(raw)
        .replace(/[\s,]*(?<!\p{L})(?:пожалуйста|please)(?!\p{L}),?/giu, ' ').replace(/\s+([,.!?])/gu, '$1').replace(/[\s.!…]+$/u, '').trim();
    if (!said || /[.!?]\s|\?$/u.test(said)) return null;
    const verbs: [RegExp, 'cancel' | 'move' | 'putOff' | 'again'][] = [
        [CANCEL_REGEX, 'cancel'], [PUT_OFF_REGEX, 'putOff'], [MOVE_REGEX, 'move'], [MAKE_REGEX, 'move'], [AGAIN_REGEX, 'again'],
    ];
    const asked = verbs.map(([regex, kind]) => ({ match: said.match(regex), kind })).find(({ match }) => match);
    if (!asked?.match) return null;
    const now = options.saidAt ?? new Date();
    const lines = remindersIn(content, now);
    if (lines.length === 0) return null;
    const rest = said.slice(asked.match[0].length).replace(/^[\s,:]+/u, '');
    if (asked.kind === 'cancel') {
        const line = reminderMeant(lines, rest, now, true);
        const next = line && withTime(content, line.index, '');
        return next ? { edit: 'cancel', content: next } : null;
    }
    const move = resolveMove(rest, lines, now, asked.kind);
    if (!move) return null;
    const { line, to } = move;
    const at = reminderDateFor(to.date, to.time, now.getTime());
    if (!at || at.getTime() <= now.getTime() + REMINDER_MIN_LEAD_MS) return null;
    const reminder: SpokenReminder = { task: line.title, date: to.date, time: to.time, movedFrom: line.key };
    const written = options.formatReminder?.(reminder) ?? spokenReminderLine(reminder);
    const next = withTime(content, line.index, written.slice(line.title.length));
    return next ? { edit: 'move', content: next, reminder } : null;
};
