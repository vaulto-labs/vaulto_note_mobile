/**
 * "Напомни завтра в девять позвонить стоматологу" / "Remind me at 9 pm to call mom":
 * the task and the moment it names, worked out on the phone. "Напомни купить молоко"
 * names no moment: the task alone. Null when there is no clear task, or the moment
 * has passed: the words then stay in the note as text.
 */
import { cleanDictation, isTaskPhrase } from './dictationCleanup';
import { reminderWhen } from './reminderWhen';

export type SpokenReminder = {
    /** What to do, without the date words. */
    task: string;
    /** Local calendar date, YYYY-MM-DD; null when no day or time was said: a task without a reminder. */
    date: string | null;
    /** Local time, HH:MM; null when only a day was said. */
    time: string | null;
    /** The time the task's line had before (utils/reminderWhen `key`), when a reminder is moved. */
    movedFrom?: string;
};

const END = '(?![\\p{L}\\p{N}])';
const START = '(?<![\\p{L}\\p{N}])';
const rx = (source: string): RegExp => new RegExp(START + source + END, 'iu');

// ─── The request ────────────────────────────────────────────────────────────

const OPENERS = '(?:(?:ну|а|и|так|вот|слушай|привет|эй|пожалуйста|короче|vaulto|please|hey|hi|ok|okay|окей)[\\s,]+)*';
const VERB_REQUEST_REGEX = new RegExp(`${START}${OPENERS}(?:напомни(?:те)?|не\\s+дай(?:те)?\\s+(?:мне\\s+)?забыть|(?:ты\\s+)?(?:можешь|можете|мог(?:ла)?\\s+бы)\\s+(?:ты\\s+)?(?:мне\\s+)?напомнить|(?:(?:can|could|would|will)\\s+you\\s+)?(?:please\\s+)?remind\\s+(?:me|us)|do(?:n['’]t|\\s+not)\\s+let\\s+me\\s+forget)(?:[\\s,]+(?:мне|нам|пожалуйста|please))*${END}[\\s,:]*`, 'iu');
/** "Поставь напоминание на девять": here "на" and "for" open the time. */
const NOUN_REQUEST_REGEX = new RegExp(`${START}${OPENERS}(?:(?:поставь|создай|сделай|добавь)(?:те)?(?:\\s+(?:мне|нам|пожалуйста))*\\s+(?:напоминани[ея]|напоминалку)|set\\s+(?:me\\s+)?(?:up\\s+)?(?:a\\s+)?reminder)(?:[\\s,]+(?:мне|пожалуйста|please))*${END}[\\s,:]*`, 'iu');
/** "Не забыть в пятницу в три часа к зубному": a request only at the start and only with its moment. */
const FORGET_REQUEST_REGEX = new RegExp(`^\\s*${OPENERS}(?:(?:мне|нам|надо|нужно|главное)\\s+)*(?:не\\s+забыть|do(?:n['’]t|\\s+not)\\s+forget)(?:\\s+(?:бы|ещё|еще))?${END}[\\s,:]*`, 'iu');
/** Repeating reminders are not something the app can set: the words stay text. */
const REPEATING_REGEX = rx('(?:кажд\\p{L}+|ежедневно|еженедельно|ежемесячно|по\\s+(?:утрам|вечерам|понедельникам|вторникам|средам|четвергам|пятницам|субботам|воскресеньям|будням|выходным)|every|each|daily|weekly|monthly|(?:mon|tues|wednes|thurs|fri|satur|sun)days)');

// ─── Numbers ────────────────────────────────────────────────────────────────

const HOUR_FORMS: [string, number][] = [
    ['час[ау]?|one', 1], ['дв(?:а|е|ум|ух)|two', 2], ['тр(?:и|ём|ем|ёх|ех)|three', 3], ['четыр(?:е|ём|ем|ёх|ех)|four', 4],
    ['пят[ьи]|five', 5], ['шест[ьи]|six', 6], ['сем[ьи]|seven', 7], ['вос(?:емь|ьми)|eight', 8], ['девят[ьи]|nine', 9], ['десят[ьи]|ten', 10],
    ['одиннадцат[ьи]|eleven', 11], ['двенадцат[ьи]|twelve', 12],
];
const TEEN_FORMS: [string, number][] = [
    ['тринадцат[ьи]|thirteen', 13], ['четырнадцат[ьи]|fourteen', 14], ['пятнадцат[ьи]|fifteen', 15], ['шестнадцат[ьи]|sixteen', 16],
    ['семнадцат[ьи]|seventeen', 17], ['восемнадцат[ьи]|eighteen', 18], ['девятнадцат[ьи]|nineteen', 19],
];
const TENS_FORMS: [string, number][] = [['двадцат[ьи]|twenty', 20], ['тридцат[ьи]|thirty', 30], ['сорока?|forty', 40], ['пятьдесят|пятидесяти|fifty', 50]];
const UNIT_FORMS: [string, number][] = [['од(?:ин|на|ну|ного|ной)|one', 1], ...HOUR_FORMS.slice(1, 9)];
const any = (forms: [string, number][]): string => forms.map(([form]) => form).join('|');
const look = (forms: [string, number][], word: string): number | null =>
    forms.find(([form]) => new RegExp(`^(?:${form})$`, 'iu').test(word))?.[1] ?? null;
const TENS_UNIT = `(?:${any(TENS_FORMS)})(?:[\\s-]+(?:${any(UNIT_FORMS)}))?`;
const NUMBER = `(?:\\d{1,3}|${TENS_UNIT}|${any(TEEN_FORMS)}|${any(UNIT_FORMS)}|${any(HOUR_FORMS.slice(9))}|an?)`;
const numberOf = (said: string): number => {
    const text = said.trim().toLowerCase();
    if (/^\d+$/.test(text)) return Number(text);
    if (/^an?$/.test(text)) return 1;
    return text.split(/[\s-]+/).reduce((sum, word) =>
        sum + (look(TENS_FORMS, word) ?? look(TEEN_FORMS, word) ?? look(UNIT_FORMS, word) ?? look(HOUR_FORMS, word) ?? 0), 0);
};
/** "в половине девятого": the hour that is under way. */
const ORDINAL_HOURS = ['перв', 'втор', 'треть', 'четв[её]рт', 'пят', 'шест', 'седьм', 'восьм', 'девят', 'десят', 'одиннадцат', 'двенадцат'];
const ORDINAL_HOUR = `(?:${ORDINAL_HOURS.join('|')})(?:ого|его)`;
const ordinalHour = (word: string): number => ORDINAL_HOURS.findIndex((stem) => new RegExp(`^${stem}(?:ого|его)$`, 'iu').test(word)) + 1;
/** "пятого января", "the fifth", "двадцать пятого". */
const DAY_ORDINALS: [string, number][] = [
    ['перв(?:ого|ое)|first', 1], ['втор(?:ого|ое)|second', 2], ['треть(?:его|е)|third', 3], ['четв[её]рт(?:ого|ое)|fourth', 4], ['пят(?:ого|ое)|fifth', 5],
    ['шест(?:ого|ое)|sixth', 6], ['седьм(?:ого|ое)|seventh', 7], ['восьм(?:ого|ое)|eighth', 8], ['девят(?:ого|ое)|ninth', 9], ['десят(?:ого|ое)|tenth', 10],
    ['одиннадцат(?:ого|ое)|eleventh', 11], ['двенадцат(?:ого|ое)|twelfth', 12], ['тринадцат(?:ого|ое)|thirteenth', 13], ['четырнадцат(?:ого|ое)|fourteenth', 14],
    ['пятнадцат(?:ого|ое)|fifteenth', 15], ['шестнадцат(?:ого|ое)|sixteenth', 16], ['семнадцат(?:ого|ое)|seventeenth', 17], ['восемнадцат(?:ого|ое)|eighteenth', 18],
    ['девятнадцат(?:ого|ое)|nineteenth', 19], ['двадцат(?:ого|ое)|twentieth', 20], ['тридцат(?:ого|ое)|thirtieth', 30],
];
const DAY_NUMBER = `(?:\\d{1,2}(?:-?(?:го|е|st|nd|rd|th))?|(?:(?:двадцать|тридцать|twenty|thirty)[\\s-]+)?(?:${any(DAY_ORDINALS)}))`;
const dayNumberOf = (said: string): number => {
    const digits = said.match(/^\d{1,2}/)?.[0];
    if (digits) return Number(digits);
    return said.trim().toLowerCase().split(/[\s-]+/).reduce((sum, word) => sum + (look(TENS_FORMS, word) ?? look(DAY_ORDINALS, word) ?? 0), 0);
};

// ─── Days ───────────────────────────────────────────────────────────────────

/** Said with a day: "tomorrow morning", "завтра вечером" is read apart. */
const EN_PART = '(?:\\s+(morning|afternoon|evening|night))?';
const DAY_WORDS: [RegExp, number][] = [
    [rx(`(?:послезавтра|(?:the\\s+)?day\\s+after\\s+tomorrow)${EN_PART}`), 2],
    [rx(`(?:завтра|tomorrow(?!['’]))${EN_PART}`), 1],
    [rx('(?:сегодня|today)'), 0],
];
const WEEKDAYS = ['воскресенье|sunday', 'понедельник|monday', 'вторник|tuesday', 'среду|wednesday', 'четверг|thursday', 'пятницу|friday', 'субботу|saturday']
    .map((names) => rx(`((?:(?:в|во|on|this|next|эт(?:у|от|о)|ближайш(?:ую|ий|ее)|следующ(?:ую|ий|ее))\\s+)*)(?:${names})(?!['’])${EN_PART}`));
const MONTHS = ['январ[яь]|january|jan', 'феврал[яь]|february|feb', 'марта?|march|mar', 'апрел[яь]|april|apr', 'ма[яй]|may', 'июн[яь]|june|jun', 'июл[яь]|july|jul',
    'августа?|august|aug', 'сентябр[яь]|september|sept|sep', 'октябр[яь]|october|oct', 'ноябр[яь]|november|nov', 'декабр[яь]|december|dec'];
/** "Купить билеты на завтра", "pack for tomorrow", "отчёт к пятнице": the day belongs to the task. */
const TASK_DAY_REGEX = /(?<![\p{L}])(?:на|к|ко|до|за|про|о|об|с|после|for|about|by|until|till|before|after|from|since|of|(?:for|by|from|before|after)\s+(?:the|this|next))\s+$/iu;

// ─── Hours ──────────────────────────────────────────────────────────────────

const PART = '(утра|дня|вечера|ночи|am|pm|a\\.m\\.?|p\\.m\\.?|(?:in\\s+the\\s+|this\\s+)?(?:morning|afternoon|evening)|tonight)';
const ABOUT = '(?:(?:где-?\\s?то|примерно|ровно|часов|часиков|around|about|exactly)\\s+)*';
const HOUR = `(\\d{1,2}|${any(HOUR_FORMS)})`;
const MINUTES = `(\\d{2}|ноль\\s+ноль|(?:ноль|oh|o)\\s+(?:${any(UNIT_FORMS)})|${TENS_UNIT}|${any(TEEN_FORMS)}|десять|ten)`;
const RELATIVE_UNIT = '(минут(?:ок|очек|ы|у)?|мин|minutes?|mins?|час(?:а|ов|ик|иков)?|hours?|дн(?:я|ей)|день|days?|недел[юиь]|weeks?|месяц(?:а|ев)?|months?)';
const RELATIVE_REGEXES: RegExp[] = [
    // "через полчаса", "через полтора часа", "in half an hour", "in an hour and a half", "через час"
    rx('(?:через|in)\\s+(?:(полчас(?:а|ика)|half\\s+an\\s+hour)|(полтора\\s+часа|час\\s+с\\s+половиной|an?\\s+hour\\s+and\\s+a\\s+half|one\\s+and\\s+a\\s+half\\s+hours))'),
    rx(`(?:через|in)\\s+(?:(${NUMBER}|пару|a\\s+couple\\s+of)\\s+)?${RELATIVE_UNIT}(?:\\s+(?:(с\\s+половиной|and\\s+a\\s+half)|(?:и\\s+|and\\s+)?(${NUMBER})\\s+(?:минут[уы]?|minutes?)))?`),
    // "минут через десять", "часа через два"
    rx(`(минут|часа|часов|дня|дней)\\s+через\\s+(${NUMBER})`),
];
/** Something done on waking: "встать в 6" is the morning. */
const WAKING_REGEX = rx('(?:встать|вставать|проснуться|подъ[её]м|разбудить|разбуди|будильник|get\\s+up|wake(?:\\s+up)?|alarm)');
/** "Сходить в 2 магазина", "отнести в 12 квартиру", "look at 3 apartments": a number of things. */
const COUNTED_BEFORE_REGEX = /(?<![\p{L}])(?:сходить|зайти|заехать|съездить|пойти|поехать|отнести|отвезти|доставить|занести|look|looking)\s+$/iu;
const PLACE_AFTER_REGEX = new RegExp(`^\\s+(?:${MONTHS.join('|')}|числа|квартир|магазин|аптек|этаж|кабинет|комнат|подъезд|школ|номер|корпус|дом(?:а|е|у)?(?!\\p{L})|apartment|floor|stores?(?!\\p{L})|places?(?!\\p{L})|shops?(?!\\p{L}))`, 'iu');
const COUNTED_AFTER_REGEX = /^\s+(?!(?:в|во|на|к|с|и|за|из|от|to|at|on|in|and)\s)(?!\p{L}+(?:ть|ти|чь|ться)(?!\p{L}))\p{L}{3,}/iu;

const PARTS: [RegExp, string][] = [
    [rx('(?:в\\s+полдень|к\\s+обеду|at\\s+noon|by\\s+noon)'), '12:00'],
    [rx('(?:рано\\s+)?(?:утром|утречком|с\\s+утра|(?:early\\s+)?in\\s+the\\s+morning|this\\s+morning)'), '09:00'],
    // "С днём рождения" is no time of day.
    [rx('(?:(?<!с\\s)дн[её]м|в\\s+обед|после\\s+обеда|(?:in\\s+the|this)\\s+afternoon)'), '14:00'],
    [rx('(?:вечером|вечерком|tonight|(?:in\\s+the|this)\\s+evening)'), '19:00'],
];
const PART_OF_WORD: Record<string, string> = { morning: '09:00', afternoon: '14:00', evening: '19:00', night: '19:00' };

const pad = (value: number): string => String(value).padStart(2, '0');
const dateOf = (at: Date): string => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
const timeOf = (at: Date): string => `${pad(at.getHours())}:${pad(at.getMinutes())}`;

const tidyTask = (rest: string): string => {
    const task = rest
        .replace(/[\s,]*(?<!\p{L})(?:пожалуйста|please)(?!\p{L})[\s,]*/giu, ' ')
        .replace(/[\s,]+(?:хорошо|ладно|ок|ok|okay)\?*\s*$/iu, '')
        .replace(/\s+/gu, ' ')
        .replace(/^[\s,.:;–—-]+|[\s,.:;!?…–—-]+$/gu, '')
        .replace(/^(?:(?:мне|это|о\s+том,?\s+что(?:бы)?|что(?:бы)?(?:\s+(?:надо|нужно))?|to|that|about(?=\s+(?:the|my|our)\s)|надо|нужно)[\s,]+)+/iu, '')
        .replace(/^(?:i\s+(?:need|have)\s+to)\s+/iu, '')
        .replace(/\s+([,.])/gu, '$1')
        .trim();
    return task.charAt(0).toLocaleUpperCase() + task.slice(1);
};

/** The task's line in the note: "Позвонить маме — чт, 31 дек., 09:00", in the app's language. */
export const spokenReminderLine = (reminder: SpokenReminder, language?: string): string => {
    if (!reminder.date) return reminder.task;
    return `${reminder.task} — ${reminderWhen(reminder.date, reminder.time, language)}`;
};

type Clock = { hour: number; minute: number; part: 'none' | 'said' };

const clockWithPart = (hour: number, minute: number, said?: string): Clock => {
    const part = said?.toLowerCase().replace(/\./g, '').replace(/^(?:in the|this)\s+/, '');
    if (!part) return { hour, minute, part: 'none' };
    if (/^(?:дня|вечера|pm|afternoon|evening|tonight)$/.test(part) && hour < 12) return { hour: hour + 12, minute, part: 'said' };
    if (/^(?:ночи|am|morning)$/.test(part) && hour === 12) return { hour: 0, minute, part: 'said' };
    return { hour, minute, part: 'said' };
};

/** The words left while the moment is taken out of them, the earliest mention first. */
class Words {
    /** `nounRequest`: right after "напоминание" / "reminder", "на" and "for" open the time. */
    constructor(public rest: string, private readonly nounRequest: boolean) {}

    cut(match: RegExpMatchArray): void {
        const at = match.index ?? 0;
        this.rest = `${this.rest.slice(0, at)} ${this.rest.slice(at + match[0].length)}`;
    }

    /** What stands before a day or time says it belongs to the task ("билеты на 5 января"). */
    belongsToTask(match: RegExpMatchArray): boolean {
        const before = this.rest.slice(0, match.index ?? 0);
        if (!TASK_DAY_REGEX.test(before)) return false;
        // "Напомни на завтра", "a reminder for tomorrow": nothing before it but the preposition.
        return /\p{L}/u.test(before.replace(TASK_DAY_REGEX, ''));
    }

    takeDay<T>(options: { regex: RegExp; value: T }[]): { match: RegExpMatchArray; value: T } | null {
        const found = options
            .map(({ regex, value }) => ({ match: this.rest.match(regex), value }))
            .filter((item): item is { match: RegExpMatchArray; value: T } => !!item.match && !this.belongsToTask(item.match))
            .sort((a, b) => (a.match.index ?? 0) - (b.match.index ?? 0) || b.match[0].length - a.match[0].length)[0];
        if (!found) return null;
        this.cut(found.match);
        this.rest = this.rest.replace(/^\s*(?:на|for)\s+(?=\s)/iu, ' ');
        return found;
    }

    takeClock(): Clock | null {
        const prep = `(?:в|во|к|ко|около|at|by|around${this.nounRequest ? '|на|for' : ''})`;
        const before = `${ABOUT}${prep}\\s+${ABOUT}`;
        const readers: [RegExp, (m: RegExpMatchArray) => Clock][] = [
            // "без пятнадцати девять", "quarter to nine", "ten to nine"
            [rx(`(?:без|${prep}\\s+(?=a?\\s*(?:quarter|ten|five|twenty)))\\s*(четверти|(?:a\\s+)?quarter|${NUMBER})\\s+(?:минут\\s+|minutes\\s+)?(?:to\\s+)?${HOUR}(?:\\s*${PART})?`), (m) => {
                const less = /четверт|quarter/iu.test(m[1]) ? 15 : numberOf(m[1]);
                const clock = clockWithPart(numberOf(m[2]), 0, m[3]);
                return { ...clock, hour: (clock.hour + 23) % 24, minute: 60 - less };
            }],
            // "half past nine", "quarter past nine"
            [rx(`(?:${prep}\\s+)?(?:a\\s+)?(half|quarter|ten|twenty)\\s+past\\s+${HOUR}(?:\\s*${PART})?`), (m) =>
                clockWithPart(numberOf(m[2]), { half: 30, quarter: 15, ten: 10, twenty: 20 }[m[1].toLowerCase()] ?? 0, m[3])],
            // "в половине девятого", "в полдевятого"
            [rx(`(?:${prep}\\s+)?(?:половин[аеу]\\s+|пол-?\\s?)(${ORDINAL_HOUR})(?:\\s*${PART})?`), (m) => {
                const clock = clockWithPart(ordinalHour(m[1]) - 1 || 12, 30, m[2]);
                return clock;
            }],
            // "в 9:30", "at 9.30 pm", "в 18 30", "9:30"
            [rx(`(?:${before}(\\d{1,2})[:.\\s](\\d{2})|(\\d{1,2}):(\\d{2}))(?:\\s*${PART})?`), (m) =>
                clockWithPart(Number(m[1] ?? m[3]), Number(m[2] ?? m[4]), m[5])],
            // "в девять тридцать", "в 9 часов 30 минут"
            [rx(`${before}${HOUR}(?:\\s+(?:часов|часа|час))?\\s+${MINUTES}(?:\\s+(?:минут[уы]?|minutes?))?(?:\\s*${PART})?`), (m) =>
                clockWithPart(numberOf(m[1]), numberOf(m[2].replace(/^(?:ноль|oh|o)\s+/iu, '')), m[3])],
            // "в девять (часов) вечера", "at nine pm"
            [rx(`${before}${HOUR}(?:\\s+(?:часов|часа|час|o'?clock))?(?:\\s*${PART})?`), (m) => clockWithPart(numberOf(m[1]), 0, m[2])],
            // "9 am tomorrow", "девять утра"
            [rx(`${HOUR}(?:\\s+(?:часов|часа|час))?\\s*(утра|вечера|ночи|am|pm|a\\.m\\.?|p\\.m\\.?)`), (m) => clockWithPart(numberOf(m[1]), 0, m[2])],
        ];
        let best: { match: RegExpMatchArray; clock: Clock } | null = null;
        for (const [regex, read] of readers) {
            const match = this.rest.match(regex);
            if (!match) continue;
            const at = match.index ?? 0;
            if (best && at >= (best.match.index ?? 0)) continue;
            const clock = read(match);
            if (clock.hour > 23 || clock.minute > 59) continue;
            const counted = clock.part === 'none' && !/час|o'?clock|:/iu.test(match[0])
                && (PLACE_AFTER_REGEX.test(this.rest.slice(at + match[0].length))
                    || (COUNTED_BEFORE_REGEX.test(this.rest.slice(0, at)) && COUNTED_AFTER_REGEX.test(this.rest.slice(at + match[0].length))));
            if (!counted) best = { match, clock };
        }
        if (!best) return null;
        this.cut(best.match);
        return best.clock;
    }

    take(regex: RegExp): RegExpMatchArray | null {
        const match = this.rest.match(regex);
        if (match) this.cut(match);
        return match;
    }
}

/** "в три" tomorrow is three in the afternoon, "в девять" is nine in the morning. */
const guessHour = (hour: number, waking = false): number => (!waking && hour >= 1 && hour <= 6 ? hour + 12 : hour);

const requestOf = (text: string): RegExpMatchArray | null => text.match(VERB_REQUEST_REGEX) ?? text.match(NOUN_REQUEST_REGEX);

/** The words after (or around) the request, or null when nothing is asked for. */
const wordsOfRequest = (text: string): Words | null => {
    const verb = text.match(VERB_REQUEST_REGEX);
    const noun = verb ? null : text.match(NOUN_REQUEST_REGEX);
    const request = verb ?? noun ?? text.match(FORGET_REQUEST_REGEX);
    if (!request) return null;
    const at = request.index ?? 0;
    const before = text.slice(0, at).replace(/[\s,.–—-]+$/u, '');
    const after = text.slice(at + request[0].length);
    if (!/\p{L}|\d/u.test(before)) return new Words(` ${after} `, !!noun);
    // "Завтра в девять напомни позвонить": only the moment stands before the request.
    // "Надо позвонить маме, напомни завтра в девять": only the moment stands after it.
    const onlyMoment = (part: string): boolean => {
        const read = readMoment(new Words(` ${part} `, false), new Date(2026, 0, 5, 0, 1));
        return !!read && !/[\p{L}\d]/u.test(read.rest);
    };
    if (onlyMoment(before)) return new Words(` ${before} ${after} `, false);
    const todo = before.replace(/^(?:(?:мне|нам)\s+)?(?:(?:надо|нужно)\s+(?:будет\s+)?|(?:i|we)\s+(?:need|have)\s+to\s+)/iu, '');
    return (todo !== before || isTaskPhrase(todo)) && !/[.!?]\s/u.test(todo) && onlyMoment(after) ? new Words(` ${todo} ${after} `, false) : null;
};

/** "…и вечером", "… и в среду", "… or Friday" left at the end of the task. */
const SECOND_MOMENT_REGEX = new RegExp(`(?:и|или|and|or)(?:\\s+(?:утром|вечером|дн[её]м|ночью|завтра|послезавтра|(?:(?:в|во|on|at|in\\s+the)\\s+)?(?:${['понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу', 'воскресенье', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'morning', 'evening', 'tomorrow', 'tonight', any(HOUR_FORMS), '\\d{1,2}'].join('|')})))?$`, 'iu');

type Moment = {
    date: string | null;
    time: string | null;
    rest: string;
    /** A day (or "через час") was said, not only a time. */
    dayNamed: boolean;
    /** "в девять": the hour alone, morning or evening was not said. */
    openHour: boolean;
};

/** The moment the words name and the words without it; null when that moment has passed or makes no sense. */
const readMoment = (words: Words, now: Date): Moment | null => {
    let dayNamed = true;
    let openHour = false;
    const finish = (at: Date | null, time: string | null): Moment => ({ date: at ? dateOf(at) : null, time, rest: words.rest, dayNamed, openHour });
    const waking = WAKING_REGEX.test(words.rest);

    const half = words.take(RELATIVE_REGEXES[0]);
    if (half) {
        const at = new Date(now.getTime() + (half[1] ? 30 : 90) * 60000);
        return finish(at, timeOf(at));
    }
    const turned = words.take(RELATIVE_REGEXES[2]);
    const relative = turned ? null : words.take(RELATIVE_REGEXES[1]);
    if (turned || relative) {
        const unit = (turned?.[1] ?? relative?.[2] ?? '').toLowerCase();
        const said = (turned?.[2] ?? relative?.[1] ?? '1').toLowerCase();
        const amount = /^(?:пару|a\s+couple)/u.test(said) ? 2 : numberOf(said);
        const at = new Date(now.getTime());
        if (/^(?:мин|min)/u.test(unit)) {
            at.setMinutes(at.getMinutes() + amount);
            return finish(at, timeOf(at));
        }
        if (/^(?:час|hour)/u.test(unit)) {
            at.setMinutes(at.getMinutes() + amount * 60 + (relative?.[3] ? 30 : relative?.[4] ? numberOf(relative[4]) : 0));
            return finish(at, timeOf(at));
        }
        if (/^(?:мес|month)/u.test(unit)) at.setMonth(at.getMonth() + amount);
        else at.setDate(at.getDate() + amount * (/^(?:нед|week)/u.test(unit) ? 7 : 1));
        const clock = words.takeClock();
        const part = PARTS.find(([regex]) => words.take(regex))?.[1] ?? null;
        return finish(at, clock ? `${pad(clock.part === 'none' ? (part ? partHour(clock.hour, part) : guessHour(clock.hour, waking)) : clock.hour)}:${pad(clock.minute)}` : part);
    }

    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    dayNamed = false;
    let weekday = false;
    let calendar = false;
    let part: string | null = null;
    type Day = { kind: 'word' | 'weekday' | 'weekend' | 'week'; value: number };
    const named = words.takeDay<Day>([
        ...DAY_WORDS.map(([regex, value]) => ({ regex, value: { kind: 'word' as const, value } })),
        ...WEEKDAYS.map((regex, value) => ({ regex, value: { kind: 'weekday' as const, value } })),
        { regex: rx('(?:на|в)\\s+(?:эти(?:х)?\\s+)?выходны[хе]|(?:on|at|over)?\\s*(?:the|this)\\s+weekend'), value: { kind: 'weekend' as const, value: 6 } },
        { regex: rx('на\\s+(?:следующей|той)\\s+неделе|next\\s+week'), value: { kind: 'week' as const, value: 1 } },
    ]);
    if (named) {
        dayNamed = true;
        weekday = named.value.kind === 'weekday';
        const said = named.match[weekday ? 2 : 1];
        if (said) part = PART_OF_WORD[said.toLowerCase()] ?? null;
        if (named.value.kind === 'weekend') day.setDate(day.getDate() + (day.getDay() === 6 ? 1 : 6 - day.getDay()));
        else if (named.value.kind === 'week') day.setDate(day.getDate() + ((8 - day.getDay()) % 7 || 7));
        else if (!weekday) day.setDate(day.getDate() + named.value.value);
        else {
            let ahead = (named.value.value - day.getDay() + 7) % 7;
            if (/следующ|next/iu.test(named.match[1])) {
                // The day in the week after this one (weeks start on Monday).
                const toMonday = (8 - (day.getDay() || 7)) % 7 || 7;
                ahead = toMonday + ((named.value.value + 6) % 7);
                if (ahead > 7 && day.getDay() === 0) ahead = named.value.value === 0 ? 7 : ahead;
            }
            day.setDate(day.getDate() + ahead);
        }
    } else {
        const month = words.takeDay(MONTHS.flatMap((names, value) => [
            { regex: rx(`(?:on\\s+)?(?:the\\s+)?(${DAY_NUMBER})\\s+(?:of\\s+)?(?:${names})`), value },
            { regex: rx(`(?:on\\s+)?(?:${names})\\s+(?:the\\s+)?(${DAY_NUMBER})`), value },
        ]));
        const numeric = month ? null : words.takeDay([{ regex: /(?<![\d:.])(?<!(?:в|во|к|at|by)\s)(\d{2})\.(\d{2})(?:\.\d{2,4})?(?![\d:])/iu, value: 0 }]);
        const number = month || numeric ? null : words.takeDay([
            { regex: rx(`(${DAY_NUMBER})\\s+числа`), value: 0 },
            { regex: rx(`on\\s+the\\s+(\\d{1,2}(?:st|nd|rd|th)|(?:(?:twenty|thirty)[\\s-]+)?(?:${any(DAY_ORDINALS)}))(?!\\s+(?:floor|day|page|line|try|attempt|week))`), value: 0 },
            // "Напомни десятого в три…", "двадцать пятого заплатить": a day of the month on its own.
            { regex: new RegExp(`^\\s*(?:(?:утром|вечером|дн[её]м)\\s+)?((?:(?:двадцать|тридцать)\\s+)?(?:${any(DAY_ORDINALS)})|\\d{1,2}-?го)(?=\\s+(?:(?:в|во|к|утром|вечером|дн[её]м)\\s|\\p{L}+(?:ть|ти|чь)(?:ся)?(?!\\p{L})))`, 'iu'), value: 0 },
        ]);
        if (month || numeric) {
            const wantedMonth = month ? month.value : Number(numeric?.match[2]) - 1;
            const wanted = month ? dayNumberOf(month.match[1]) : Number(numeric?.match[1]);
            const at = new Date(now.getFullYear(), wantedMonth, wanted);
            if (!wanted || at.getMonth() !== wantedMonth) return null;
            if (at.getTime() < day.getTime()) at.setFullYear(at.getFullYear() + 1);
            day.setTime(at.getTime());
            dayNamed = true;
            calendar = true;
        } else if (number) {
            const wanted = dayNumberOf(number.match[1]);
            const at = new Date(now.getFullYear(), now.getMonth() + (wanted < now.getDate() ? 1 : 0), wanted);
            if (!wanted || at.getDate() !== wanted) return null;
            day.setTime(at.getTime());
            dayNamed = true;
            calendar = true;
        }
    }

    if (words.take(rx('(?:в\\s+полночь|at\\s+midnight)'))) {
        // The midnight that ends the day named (or today).
        day.setDate(day.getDate() + (calendar || (dayNamed && !weekday && dateOf(day) !== dateOf(now)) ? 0 : 1));
        return finish(day, '00:00');
    }
    let tonight = false;
    if (!part) {
        tonight = (dayNamed && dateOf(day) === dateOf(now)) || /(?<![\p{L}])tonight/iu.test(words.rest);
        // "завтра утром в девять", "tomorrow evening at 8": the part of the day settles the hour.
        part = PARTS.find(([regex]) => words.take(regex))?.[1] ?? null;
    }
    const beforeClock = words.rest;
    let clock = words.takeClock();
    // "Завтра утром подтвердить встречу в три": that hour is not in the morning, it is the task's.
    if (clock && part === '09:00' && clock.part === 'none' && (clock.hour < 5 || clock.hour > 12)) {
        words.rest = beforeClock;
        clock = null;
    }
    if (!dayNamed && !clock && !part) return finish(null, null);
    if (!clock) {
        const passed = (time: string): boolean =>
            new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(time.slice(0, 2)), 0).getTime() <= now.getTime();
        // A weekday named on that same day is the next one.
        if (weekday && dateOf(day) === dateOf(now)) day.setDate(day.getDate() + 7);
        if (!part) return finish(day, null);
        if (passed(part)) {
            // "Tonight" said at half past eight is still this evening.
            if (tonight && part === '19:00' && now.getHours() < 21) return finish(day, '22:00');
            if (dayNamed) return null;
            day.setDate(day.getDate() + 1);
        }
        return finish(day, part);
    }

    const settled = clock.part !== 'none' || clock.hour > 12 || clock.hour === 0 || part !== null;
    openHour = !settled;
    const hour = clock.part === 'none' ? partHour(clock.hour, part) : clock.hour;
    const { minute } = clock;
    const moment = (days: number, hours: number): Date => new Date(day.getFullYear(), day.getMonth(), day.getDate() + days, hours, minute);
    const today = dateOf(day) === dateOf(now);
    // "в 12 ночи" today is the midnight that ends it.
    if (today && clock.hour === 0 && clock.part === 'said') return finish(moment(1, 0), timeOf(moment(1, 0)));
    let at = moment(0, settled || today ? hour : guessHour(hour, waking));
    if (today && !settled && (at.getTime() <= now.getTime() || (now.getHours() < 5 && !waking && hour <= 6)) && hour < 12) {
        // "в семь" said at three in the afternoon is this evening; getting up at six is tomorrow.
        const evening = moment(0, hour + 12);
        at = !waking && evening.getTime() > now.getTime() ? evening : moment(0, hour);
    }
    if (at.getTime() <= now.getTime()) {
        if (dayNamed && !weekday) return null;
        at = moment(weekday ? 7 : 1, settled ? hour : guessHour(hour, waking));
    }
    return finish(at, timeOf(at));
};

/** The hour with the part of the day that was said: "вечером в 8" is 20:00, "днём в 11" stays 11:00. */
const partHour = (hour: number, part: string | null): number => {
    if (part === '19:00') return hour >= 4 && hour < 12 ? hour + 12 : hour;
    if (part === '14:00') return hour >= 1 && hour <= 6 ? hour + 12 : hour;
    return hour;
};

/** The words of a request, fillers out and corrections settled ("в десять, нет, в одиннадцать"); '' for a long text. */
const settledWords = (transcript: string): string => {
    const said = (transcript || '').trim();
    return said.length > 0 && said.length <= 240 ? cleanDictation(said) : '';
};

/**
 * Words that are nothing but a moment, "на завтра на одиннадцать", "to 3 pm"; null for anything more.
 * `now`: the moment the words are counted from.
 */
export const readSpokenMoment = (text: string, now: Date): Omit<Moment, 'rest'> | null => {
    const said = text.trim()
        .replace(/(?<!\p{L})на\s+(вечер|утро|день)(?!\p{L})/giu, (_all, part: string) => ({ вечер: 'вечером', утро: 'утром', день: 'днём' }[part.toLowerCase()] ?? part))
        .replace(/(?<!\p{L})на\s+(?=(?:обед|полдень|полночь)(?!\p{L}))/giu, 'в ')
        .replace(/^to\s+(?=the\s+(?:morning|afternoon|evening)(?!\p{L}))/iu, 'in ')
        .replace(new RegExp(`^to\\s+(?=\\d|(?:noon|midnight|half|quarter|a\\s+quarter|${any(HOUR_FORMS)})(?!\\p{L}))`, 'iu'), 'at ')
        .replace(/^(?:to|till|until)\s+/iu, '');
    const moment = readMoment(new Words(` ${said} `, true), now);
    return moment?.date && !/[\p{L}\d]/u.test(moment.rest) ? moment : null;
};

/** `now`: when the words were said, not when they were transcribed. */
export const parseSpokenReminder = (transcript: string, now: Date = new Date()): SpokenReminder | null => {
    const text = settledWords(transcript);
    const words = text ? wordsOfRequest(text) : null;
    if (!words || REPEATING_REGEX.test(text)) return null;
    const moment = readMoment(words, now);
    if (!moment) return null;
    const task = tidyTask(moment.rest);
    // Several sentences, or nothing left to be reminded of.
    if (!/\p{L}{2}/u.test(task) || /[.!?]\s/u.test(task) || task.length > 160) return null;
    if (!moment.date && (!isTaskPhrase(task) || !requestOf(text))) return null;
    // "Утром и вечером принять таблетки", "tomorrow or Friday": two moments. One of them would be
    // lost, so the words stay as they were said.
    if (/^(?:и|или|and|or)\s/iu.test(task) || /\s(?:и|или|and|or)(?:\s+(?:(?:в|во|on|at|in\s+the)\s+)?\p{L}+)?$/iu.test(task) && SECOND_MOMENT_REGEX.test(task)) return null;
    return { task, date: moment.date, time: moment.time };
};

// ─── A reminder said together with another task ─────────────────────────────

const AND = '(?:[\\s,]+(?:а\\s+)?(?:и|а|and|then|also)(?:\\s+(?:ещё|еще|также|then|also))*\\s+)';
/** "…и спросить про рецепт", "… and tell him": goes on about the same task, not one of its own. */
const SAME_TASK_REGEX = /^(?:спросить|узнать|сказать|попросить|уточнить|обсудить|передать|рассказать|сообщить|предупредить|договориться|поблагодарить|поздравить|проверить|check|bring|take|update|reply|sign|get)(?!\p{L})|(?<!\p{L})(?:его|е[её]|их|ему|ей|им|него|неё|нее|них|там|туда|оттуда|it|him|her|them|there)(?!\p{L})/iu;
/** "Позвонить Ивану и напомни ему": somebody else is to be reminded. */
const SOMEBODY_ELSE_REGEX = /^(?:ему|ей|им|маме|папе|him|her|them)(?!\p{L})/iu;

/** One task or several, every one whole: "Купить подгузники", "Купить хлеб, позвонить маме"; null for prose. */
const plainTasks = (text: string): string[] | null => {
    const said = text.replace(/^(?:(?:мне|нам)\s+)?(?:(?:надо|нужно)\s+(?:будет\s+)?|(?:i|we)\s+(?:need|have)\s+to\s+)/iu, '').replace(/[\s,.!;–—-]+$/u, '').trim();
    if (!said || /[.!?:]\s|\?$/u.test(said)) return null;
    const parts = said.split(/\s*,\s*/u);
    if (parts.length > 1 && parts.every(isTaskPhrase)) return parts;
    return isTaskPhrase(said) ? [said] : null;
};

const plain = (task: string): SpokenReminder => ({ task: tidyTask(task), date: null, time: null });

/** "Купить подгузники и напомни завтра в шесть вечера забрать Петю": the tasks before the request, then the reminder. */
const tasksThenReminder = (text: string, now: Date): SpokenReminder[] | null => {
    const request = requestOf(text);
    if (!request?.index) return null;
    const before = text.slice(0, request.index).replace(new RegExp(`${AND}$|[\\s,]+(?:и|а|and)$`, 'iu'), '');
    const after = text.slice(request.index + request[0].length);
    if (SOMEBODY_ELSE_REGEX.test(after)) return null;
    const tasks = plainTasks(before);
    // Nothing but the moment after the request: it is that task's (parseSpokenReminder).
    const reminder = tasks && parseSpokenReminder(text.slice(request.index), now);
    return tasks && reminder ? [...tasks.map(plain), reminder] : null;
};

/** "Напомни забрать Петю завтра в шесть вечера и купить подгузники": the moment ends the first task, the second is its own. */
const reminderThenTask = (text: string, now: Date): SpokenReminder[] | null => {
    const request = requestOf(text) ?? text.match(FORGET_REQUEST_REGEX);
    if (!request || /[\p{L}\d]/u.test(text.slice(0, request.index))) return null;
    const from = (request.index ?? 0) + request[0].length;
    for (const and of text.slice(from).matchAll(new RegExp(AND, 'giu'))) {
        const at = from + (and.index ?? 0);
        const next = text.slice(at + and[0].length).replace(/[\s,.!;]+$/u, '');
        const first = text.slice(from, at);
        if (!isTaskPhrase(next) || SAME_TASK_REGEX.test(next) || /[.!?]\s/u.test(next)) continue;
        // A moment of its own: two reminders, which of them was meant is not guessed.
        const own = readMoment(new Words(` ${next} `, false), now);
        if (!own || own.date) continue;
        const momentEnds = [...first.matchAll(/\s+/gu)].some((space) => {
            const head = first.slice(0, space.index);
            const tail = readMoment(new Words(` ${first.slice(space.index)} `, false), now);
            return /\p{L}{2}/u.test(head) && !readMoment(new Words(` ${head} `, false), now)?.date
                && !!tail?.date && !/[\p{L}\d]/u.test(tail.rest);
        });
        const reminder = momentEnds ? parseSpokenReminder(text.slice(0, at), now) : null;
        if (reminder?.date) return [reminder, plain(next)];
    }
    return null;
};

/** The tasks a spoken request names, at most one of them with a moment; null when it is no such request. */
export const parseSpokenTasks = (transcript: string, now: Date = new Date()): SpokenReminder[] | null => {
    const text = settledWords(transcript);
    if (!text || REPEATING_REGEX.test(text)) return null;
    const several = tasksThenReminder(text, now) ?? reminderThenTask(text, now);
    if (several) return several;
    const reminder = parseSpokenReminder(transcript, now);
    return reminder ? [reminder] : null;
};
