/**
 * The time the app writes into a task's line, "Позвонить врачу — чт, 31 дек., 09:00",
 * and that text read back after a person changed it: the reminder rings when the line says.
 * Any of the app's languages is read: the line may come from a phone set to another one.
 * Pure (no React Native), so tests can load it.
 */

/** "чт, 31 дек., 09:00", or without the time when only a day was said. */
export const reminderWhen = (date: string, time?: string | null, language?: string): string => {
    const [year, month, day] = date.split('-').map(Number);
    let label = date;
    try {
        label = new Date(year, month - 1, day).toLocaleDateString(language, { weekday: 'short', month: 'short', day: 'numeric' });
    } catch {
        // Intl without this locale: keep the ISO date
    }
    return time ? `${label}, ${time}` : label;
};

export interface WrittenWhen {
    /** 0–11 with `day`; both null when only a time is left ("— 10:30"). */
    month: number | null;
    day: number | null;
    /** HH:MM; null when the line names only a day. */
    time: string | null;
}

export interface TaskLine {
    /** The task without its time. */
    title: string;
    when: WrittenWhen | null;
    /** The same text, comparable between saves; '' without a time. */
    key: string;
    /** After the app's own long dash, with a day: not "Рейс - 12:40". */
    written: boolean;
    /** Something with digits stands after the dash, but it is no time the app can read (half typed). */
    unclear: boolean;
}

const LANGUAGES = ['en', 'ru', 'de', 'es', 'fr', 'pt', 'hi', 'ja', 'zh', 'ar'];

const fold = (text: string): string => text
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u0966-\u096f]/g, (digit) => String(digit.charCodeAt(0) - 0x0966))
    .replace(/[\u200e\u200f\u061c]/g, '')
    .toLowerCase()
    .replace(/[\s\u00a0\u202f.,،、()\u0970]+/g, ' ')
    .trim();

type Names = { months: Map<string, number>; weekday: RegExp };
const namesByLanguage = new Map<string, Names | null>();

/** Digits too: 月 is a Monday in "(月)" and the month in "12月31日". */
const LETTER = '[\\p{L}\\p{M}\\p{N}]';

const namesOf = (language: string): Names | null => {
    const known = namesByLanguage.get(language);
    if (known !== undefined) return known;
    let names: Names | null = null;
    try {
        const weekdays = new Set<string>();
        for (const weekday of ['short', 'long'] as const) {
            const format = new Intl.DateTimeFormat(language, { weekday });
            for (let day = 1; day <= 7; day += 1) weekdays.add(fold(format.format(new Date(2026, 0, day))));
        }
        const any = [...weekdays].filter(Boolean).sort((a, b) => b.length - a.length).join('|');
        // Chinese writes the weekday right after the date, without a space.
        const weekday = new RegExp(language === 'zh' ? `(?:${any})` : `(?<!${LETTER})(?:${any})(?!${LETTER})`, 'u');
        const months = new Map<string, number>();
        const formats: Intl.DateTimeFormatOptions[] = [
            { weekday: 'short', month: 'short', day: 'numeric' },
            { month: 'short', day: 'numeric' },
            { month: 'long', day: 'numeric' },
        ];
        for (const options of formats) {
            const format = new Intl.DateTimeFormat(language, options);
            for (let month = 0; month < 12; month += 1) {
                const label = fold(format.format(new Date(2026, month, 25)));
                // Only the weekday itself: "mar, 25 mar" is a Tuesday in March.
                months.set((options.weekday ? fold(label.replace(weekday, ' ')) : label).replace('25', '#'), month);
            }
        }
        names = { months, weekday };
    } catch {
        // Intl without this locale
    }
    namesByLanguage.set(language, names);
    return names;
};

/** The language read last comes first: a phone's notes are mostly in one. */
let languages = LANGUAGES;

const readDay = (text: string): { month: number; day: number } | null => {
    const said = fold(text);
    // A sentence after the dash is no date: not looked for in ten languages.
    if (!/\d/.test(said) || said.length > 40) return null;
    const iso = said.match(/^\d{4}-(\d{2})-(\d{2})$/);
    if (iso) return { month: Number(iso[1]) - 1, day: Number(iso[2]) };
    for (const language of languages) {
        const names = namesOf(language);
        if (!names) continue;
        for (const bare of [fold(said.replace(names.weekday, ' ')), said]) {
            for (const number of bare.matchAll(/\d{1,2}/g)) {
                const at = number.index ?? 0;
                const month = names.months.get(`${bare.slice(0, at)}#${bare.slice(at + number[0].length)}`);
                const day = Number(number[0]);
                if (month === undefined || day < 1 || day > new Date(2028, month + 1, 0).getDate()) continue;
                if (languages[0] !== language) languages = [language, ...LANGUAGES.filter((other) => other !== language)];
                return { month, day };
            }
        }
    }
    return null;
};

const TIME_AT_END = /(?:^|[\s,،]+)(\d{1,2})[:.]([0-5]\d)(?:\s*([ap])\.?\s?m\.?)?\s*$/iu;

const readWhen = (text: string): WrittenWhen | null => {
    const clock = text.match(TIME_AT_END);
    let time: string | null = null;
    let rest = text;
    if (clock) {
        let hour = Number(clock[1]);
        if (clock[3] && hour >= 1 && hour <= 12) hour = (hour % 12) + (clock[3].toLowerCase() === 'p' ? 12 : 0);
        if (hour < 24) {
            time = `${String(hour).padStart(2, '0')}:${clock[2]}`;
            rest = text.slice(0, clock.index);
        }
    }
    if (time && !fold(rest)) return { month: null, day: null, time };
    const day = readDay(rest);
    return day ? { ...day, time } : null;
};

/** A checklist item's text taken apart: "Позвонить врачу" and its time. */
export const readTaskLine = (text: string): TaskLine => {
    // Bold, italic and underline marks are not the task's words.
    const line = (text || '').replace(/<\/?u>/g, '').replace(/(?<=^|\s)[*_~`=]{1,3}(?=\S)|(?<=\S)[*_~`=]{1,3}(?=\s|$)/g, '').trim();
    const dash = [...line.matchAll(/(?:^|\s)[—–-](?=\s|$)/g)].pop();
    if (!dash) return { title: line, when: null, key: '', written: false, unclear: false };
    const tail = line.slice((dash.index ?? 0) + dash[0].length);
    const when = readWhen(tail);
    if (!when) return { title: line, when: null, key: '', written: false, unclear: /\d/.test(tail) };
    return { title: line.slice(0, dash.index).trim(), when, key: fold(tail), written: dash[0].includes('—') && when.day !== null, unclear: false };
};

/** The key a line written by `reminderWhen` will have. */
export const whenKey = (when: string): string => fold(when);

const pad = (value: number): string => String(value).padStart(2, '0');

/** The calendar day and time a line names. It has no year: the one closest to `near` is meant. */
export const whenDate = (when: WrittenWhen, near: Date): { date: string; time: string | null } => {
    const { time } = when;
    let day = near;
    if (when.month !== null && when.day !== null) {
        const wanted = when.month;
        const number = when.day;
        day = [-1, 0, 1]
            .map((years) => new Date(near.getFullYear() + years, wanted, number, 12))
            .filter((at) => at.getMonth() === wanted)
            .sort((a, b) => Math.abs(a.getTime() - near.getTime()) - Math.abs(b.getTime() - near.getTime()))[0] ?? near;
    }
    return { date: `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`, time };
};
