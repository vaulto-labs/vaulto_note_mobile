/**
 * "Find tasks" without a model: what a note says plainly is found by the phone's own
 * rules, those that already read spoken lists and reminders. Open checklist items,
 * "Shopping list: milk, bread", "Call mom tomorrow at 10:00", "I need to pay the rent".
 * Precision over recall: a sentence that only might be a task is left to the AI.
 */
import { capitalizeItem, detectDictatedList, isGroceryItem, isTaskPhrase } from './dictationCleanup';
import { namesShopping, namesTodo } from './listNames';
import { readTaskLine, whenDate } from './reminderWhen';
import { parseSpokenTasks, readSpokenMoment } from './spokenReminder';
import { isNegatedInSource, type ExtractedTask } from './taskExtraction';
import { withoutEmbeds } from './smallModelText';

const MAX_TASKS = 15;
const CHECKBOX = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/;
const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const HEADING = /^\s*#{1,6}\s+/;

/** "I need to", "надо", "TODO:", "не забыть": what follows is to be done. */
const LEAD = new RegExp(`^(?:(?:so|and|also|then|ok|okay|и|а|ещё|еще|так|потом|также)[\\s,]+)*(?:${[
    'to[\\s-]?do\\s*:', 'task\\s*:', '(?:i|we)\\s+(?:still\\s+|also\\s+|really\\s+)*(?:need|have|must|should|got)(?:\\s+to)?', '(?:i|we)[\'’]ve\\s+got\\s+to', 'need\\s+to', 'must',
    'do(?:n[\'’]t|\\s+not)\\s+forget(?:\\s+to)?', 'remember\\s+to', 'make\\s+sure\\s+to',
    'задача\\s*:', '(?:(?:мне|нам)\\s+)?(?:ещё\\s+|еще\\s+|обязательно\\s+)*(?:надо|нужно|необходимо)(?:\\s+(?:будет|ещё|еще|обязательно|бы|срочно))*(?:\\s+(?:мне|нам))?', '(?:я\\s+)?(?:должен|должна)|(?:мы\\s+)?должны', 'не\\s+забыть', 'не\\s+забудь(?:те)?',
].join('|')})(?![\\p{L}\\p{N}])[\\s,:–—-]*`, 'iu');
/** It was, it may be, or it is somebody else's story. */
const NOT_OPEN = /(?<![\p{L}\p{N}])(?:вчера|позавчера|yesterday|last\s+(?:week|month|year|night)|уже|already|если|if|бы|would|не\s+(?:надо|нужно)|don[’']?t\s+(?:need|have)|used\s+to)(?![\p{L}\p{N}])/iu;
/** What stands in a calendar without a verb: "Dentist on Friday at 3 pm". */
const APPOINTMENT = /(?<![\p{L}\p{N}])(?:meeting|appointment|dentist|doctor|call\s+with|interview|deadline|exam|flight|train|встреча|созвон|при[её]м|запись|стоматолог|врач|собеседование|дедлайн|экзамен|рейс|поезд|самол[её]т|родительское\s+собрание)(?![\p{L}\p{N}])/iu;
/** Said of the past: "встреча прошла", "the meeting was long". */
const PAST = /(?<![\p{L}\p{N}])(?:was|were|went|had|did|\p{L}{2,}(?:ал|ала|али|ил|ила|или|ел|ела|ели|шёл|шла|шли|лся|лась|лись))(?![\p{L}\p{N}])/iu;

const plainLine = (line: string): string => line
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?<=^|\s)[*_~`=]{1,3}(?=\S)|(?<=\S)[*_~`=]{1,3}(?=[\s.,:;!?]|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** The items of a named list ("milk, bread"), or null when they read like sentences. */
const shortItems = (text: string): string[] | null => {
    const items = text.replace(/[.;,\s]+$/u, '').split(/\s*[,;、，،]\s*|\s+(?:and|и|und|y|e|et)\s+/iu).map((item) => item.trim()).filter(Boolean);
    return items.length > 0 && items.length <= 30 && items.every((item) => item.split(/\s+/).length <= 5 && !/[.!?。]/u.test(item)) ? items : null;
};

type Found = { title: string; date?: string | null; time?: string | null; quote: string };

/** One sentence or list item that says what to do. `item`: it stands in a list of its own, so no lead is needed. */
const fromSentence = (sentence: string, now: Date, item: boolean): Found[] => {
    const said = sentence.replace(/[\s.!;,]+$/u, '');
    if (!said || said.length > 200 || /\?$/u.test(said) || NOT_OPEN.test(said) || isNegatedInSource(said, said)) return [];
    const list = detectDictatedList(said);
    if (list?.kind === 'todo') {
        // "Завтра купить молоко, хлеб, сыр": the day belongs to every item.
        const day = list.heading ? readSpokenMoment(list.heading.split(/\s+/)[0], now) : null;
        return list.items.map((title) => ({ title, date: day?.date ?? null, time: null, quote: sentence }));
    }
    const spoken = parseSpokenTasks(said, now);
    if (spoken) return spoken.map(({ task, date, time }) => ({ title: task, date, time, quote: sentence }));
    const lead = said.match(LEAD);
    const words = lead ? said.slice(lead[0].length) : said;
    const [dated] = parseSpokenTasks(`${/[а-яё]/iu.test(words) ? 'Напомни' : 'Remind me to'} ${words}`, now) ?? [];
    if (dated && (isTaskPhrase(dated.task) || (dated.date && (lead || APPOINTMENT.test(dated.task) && !PAST.test(dated.task))))) {
        return [{ title: dated.task, date: dated.date, time: dated.time, quote: sentence }];
    }
    // "TODO: rewrite the intro": named a task outright, whatever its verb.
    if (lead?.[0].includes(':') && words) return [{ title: words, quote: sentence }];
    if (isTaskPhrase(words) && (lead || item)) return [{ title: words, quote: sentence }];
    // "I need milk", "нужно молоко"
    return lead && words.split(/[,\s]+/).length <= 6 && (shortItems(words) ?? []).every(isGroceryItem)
        ? (shortItems(words) ?? []).map((title) => ({ title, quote: sentence }))
        : [];
};

/** The tasks a note names in so many words, in its order; at most fifteen, as the AI gives. */
export const findPlainTasks = (markdown: string, now: Date = new Date()): ExtractedTask[] => {
    const lines = withoutEmbeds(markdown || '').split('\n');
    const single = lines.filter((line) => line.trim()).length === 1;
    const found: Found[] = [];
    /** Under "Shopping list:" every short line is an item. */
    let inNamedList = false;
    let listStarted = false;
    let gap = false;
    let code = false;
    for (const raw of lines) {
        if (/^\s*```/.test(raw)) code = !code;
        if (code) continue;
        if (!raw.trim()) {
            gap = true;
            continue;
        }
        // The items may stand apart from the name, but after them a gap ends the list.
        if (gap && listStarted && !BULLET.test(raw)) inNamedList = false;
        gap = false;
        const box = raw.match(CHECKBOX);
        if (box) {
            if (box[1] !== ' ') continue;
            const { title, when } = readTaskLine(plainLine(box[2]));
            const due = when ? whenDate(when, now) : null;
            if (title) found.push({ title, date: due?.date, time: due?.time, quote: plainLine(box[2]) });
            continue;
        }
        const bullet = BULLET.test(raw);
        const line = plainLine(raw.replace(HEADING, '').replace(BULLET, ''));
        const names = namesShopping(line) || namesTodo(line);
        if (HEADING.test(raw) || (names && /^[^:：]{2,40}[:：]$/u.test(line)) || (names && !bullet && line.split(/\s+/).length <= 3 && !isTaskPhrase(line) && !/[.!?,:：]/u.test(line))) {
            inNamedList = names;
            listStarted = false;
            continue;
        }
        const colon = line.match(/^([^:：.!?]{2,40})[:：]\s*(\S.*)$/u);
        const listed = colon && (namesShopping(colon[1]) || namesTodo(colon[1])) && !NOT_OPEN.test(colon[1]) ? shortItems(colon[2]) : null;
        if (listed) {
            found.push(...listed.map((title) => ({ title, quote: line })));
            continue;
        }
        if (inNamedList && line.split(/\s+/).length <= 6 && !/[.!?:]$/u.test(line) && !NOT_OPEN.test(line)) {
            listStarted = true;
            const own = fromSentence(line, now, true);
            found.push(...(own.length ? own : [{ title: line, quote: line }]));
            continue;
        }
        inNamedList = false;
        const sentences = line.match(/[^.!?。！？]+(?:[.!?。！？]+(?=\s|$)|[.!?。！？]+(?=\S)[^\s]*|$)+/gu) ?? [line];
        for (const sentence of sentences) found.push(...fromSentence(sentence.trim(), now, bullet || single || sentences.length === 1));
    }
    const seen = new Set<string>();
    return found.flatMap(({ title, date, time, quote }) => {
        const clean = capitalizeItem(title.replace(/^[\s,:–—-]+|[\s,.;:–—-]+$/gu, ''));
        const key = clean.toLowerCase();
        if (!/[\p{L}\p{N}]/u.test(clean) || seen.has(key) || seen.size >= MAX_TASKS) return [];
        seen.add(key);
        return [{ id: `task-${seen.size}`, title: clean, date: date ?? null, time: date ? time ?? null : null, quote: quote || null }];
    });
};
