/**
 * Instant clean-up of a dictated transcript before it goes into the note: no
 * model, no network, so it runs on every route (cloud, phone, guest, protected
 * note, offline) in well under a millisecond.
 *
 * - hesitation sounds ("э-э", "эм", "um") and stuttered short words ("я я");
 * - filler words only where they are plainly filler: wrapped in commas
 *   (", типа,", ", как бы,") or opening a clause ("Ну, …", "Короче, …").
 *   "какого типа" or "как бы не опоздать" stay;
 * - self-corrections with an explicit marker: "в среду, нет, в четверг" →
 *   "в четверг", "в 5, ой, точнее в 6" → "в 6";
 * - spacing, doubled punctuation and capital letters at sentence starts.
 *
 * It errs towards leaving words alone: the cloud agent (when there is one)
 * catches the rest. The raw transcript stays with the recording.
 *
 * `detectDictatedList` turns an obviously dictated list ("Список покупок:
 * молоко, хлеб, яйца", "во-первых …, во-вторых …") into checklist or bullet
 * items, so the note gets the structure without the user asking for it.
 *
 * Pure (no app imports), so tests can load it.
 */

const NOT_WORD = '[^\\p{L}\\p{N}]';

// ─── Hesitations ────────────────────────────────────────────────────────────

/** "мм" alone is millimetres, so a hum needs three letters. */
const HESITATION_REGEX = new RegExp(
    `(^|${NOT_WORD})(?:э+(?:-э+)*|эм+|м{3,}|хм{2,}|a{3,}|а{3,}|u+h+m*|u+m+|e+r+m+|e+r{2,}|h+m{2,})(?=$|[^\\p{L}\\p{N}-])`,
    'giu',
);

// ─── Fillers ────────────────────────────────────────────────────────────────

/** Filler said as an aside, between commas ("Он, типа, устал"). */
/** Where a hesitation was: then treated like any other aside filler, commas included. */
const HESITATION_MARK = '\u0001';

const ASIDE_FILLERS = [
    HESITATION_MARK, 'типа', 'как бы', 'короче', 'это самое', 'так сказать', 'в общем-то', 'знаешь', 'понимаешь',
    'скажем так', 'ну', 'как его', 'like', 'you know', 'basically',
];

/** Filler opening a clause, followed by a comma ("Ну, я пошёл", "Короче, завтра"). */
const OPENING_FILLERS = [
    HESITATION_MARK, 'ну вот', 'вот', 'ну', 'типа', 'короче', 'как бы', 'в общем-то', 'это самое', 'так сказать', 'слушай',
    'like', 'so like', 'you know', 'basically', 'well',
];

/** After an aside, one comma stays when the clause goes on with a conjunction. */
const CONJUNCTIONS = new Set([
    'а', 'но', 'и', 'что', 'чтобы', 'когда', 'потому', 'если', 'где', 'который', 'которая', 'которое',
    'которые', 'как', 'хотя', 'или', 'зато', 'поэтому',
    'and', 'but', 'so', 'because', 'that', 'when', 'which', 'who', 'if', 'or', 'although', 'while',
]);

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = (words: string[]) =>
    words.slice().sort((a, b) => b.length - a.length).map((w) => escapeRegex(w).replace(/ /g, '\\s+')).join('|');

const ASIDE_REGEX = new RegExp(`\\s*,\\s*(?:${alternation(ASIDE_FILLERS)})\\s*,\\s*(?=(\\p{L}+)?)`, 'giu');
const OPENING_REGEX = new RegExp(`(^|[.!?…]\\s+)(?:${alternation(OPENING_FILLERS)})\\s*,\\s*`, 'giu');
/** "Ну я пошёл": "ну" opens the sentence without a comma. Not "ну и ну". */
const OPENING_NU_REGEX = /(^|[.!?…]\s+)ну\s+(?!и\s+ну)(?=\p{L})/giu;
/** "…и всё, вот." The trailing "вот" of a sentence. */
const TRAILING_VOT_REGEX = /[\s,]+вот(?=\s*(?:[.!?…]|$))/giu;

// ─── Stutters ───────────────────────────────────────────────────────────────

/** Short words said twice on purpose ("да да", "так так", "нет нет"). */
const MEANT_TWICE = new Set([
    'да', 'нет', 'ну', 'ой', 'ха', 'хе', 'так', 'ага', 'угу', 'ах', 'ох', 'эх', 'ок', 'не',
    'no', 'yes', 'ha', 'oh', 'ok', 'bye', 'so', 'go', 'now',
]);
const STUTTER_REGEX = /(^|[^\p{L}\p{N}])(\p{L}{1,3})((?:,?\s+\2)+)(?=$|[^\p{L}\p{N}])/giu;

// ─── Self-corrections ───────────────────────────────────────────────────────

/** Markers after which the next words replace the same number of words before. */
const CORRECTION_MARKERS = [
    'нет', 'ой', 'ой нет', 'ой, нет', 'нет, точнее', 'нет, вернее', 'точнее', 'вернее', 'то есть нет',
    'no', 'no wait', 'no, wait', 'wait', 'i mean', 'sorry', 'oops', 'or rather', 'rather',
];
/** Markers that mean "the word I meant is", so a single word may be replaced too. */
const SINGLE_WORD_MARKERS = new Set(['точнее', 'вернее', 'нет, точнее', 'нет, вернее', 'i mean', 'or rather', 'rather']);
const CORRECTION_REGEX = new RegExp(
    `,\\s*(${alternation(CORRECTION_MARKERS).replace(/,/g, ',\\s*')})\\s*,?\\s+`,
    'iu',
);
const MAX_CORRECTION_WORDS = 4;
/** Words a corrected phrase opens with, so the replaced one is found by them. */
const CORRECTION_ANCHORS = new Set([
    'в', 'во', 'на', 'к', 'ко', 'до', 'по', 'с', 'со', 'от', 'за', 'из', 'у', 'после', 'перед', 'через', 'около',
    'at', 'on', 'in', 'to', 'by', 'from', 'for', 'after', 'before', 'until', 'till', 'with',
]);

const wordsIn = (text: string): string[] => text.match(/[\p{L}\p{N}'’-]+/gu) ?? [];

/**
 * "Встреча в среду, нет, в четверг, в офисе" → "Встреча в четверг, в офисе".
 * The replacement must repeat the shape of what it replaces: several words
 * opening with the same word ("в среду" / "в четверг"), or one word after
 * "точнее"/"I mean". Anything else is left as said.
 */
const resolveCorrections = (sentence: string): string => {
    let text = sentence;
    for (let guard = 0; guard < 5; guard += 1) {
        const match = CORRECTION_REGEX.exec(text);
        if (!match) break;
        const marker = match[1].toLowerCase().replace(/,\s*/g, ', ').replace(/\s+/g, ' ');
        const before = text.slice(0, match.index);
        const afterStart = match.index + match[0].length;
        const rest = text.slice(afterStart);
        const end = rest.search(/[,;:.!?…]/);
        const replacement = (end === -1 ? rest : rest.slice(0, end)).trim();
        const tail = end === -1 ? '' : rest.slice(end);
        const replacementWords = wordsIn(replacement);
        const beforeWords = wordsIn(before);
        const n = replacementWords.length;
        let cutCount = 0;
        if (n >= 2 && CORRECTION_ANCHORS.has(replacementWords[0].toLowerCase())) {
            // "в среду, нет, в четверг": the replaced words start at the same preposition.
            const recent = beforeWords.slice(-MAX_CORRECTION_WORDS).map((w) => w.toLowerCase());
            const at = recent.lastIndexOf(replacementWords[0].toLowerCase());
            if (at >= 0) cutCount = recent.length - at;
        } else if (
            n >= 1 && n <= 2 && SINGLE_WORD_MARKERS.has(marker) && beforeWords.length >= 1
            // "хорошо, точнее, лучше" is an aside; "молоко, точнее кефир" replaces.
            && !/,\s*$/.test(match[0])
        ) {
            cutCount = 1;
        }
        let replaced: string | null = null;
        if (cutCount > 0) {
            // Cut the replaced words off the end of `before`, keeping its spacing.
            let cut = before.trimEnd();
            for (let i = 0; i < cutCount; i += 1) {
                cut = cut.replace(/[\p{L}\p{N}'’-]+[^\p{L}\p{N}]*$/u, '');
            }
            const glue = cut && !/\s$/.test(cut) ? ' ' : '';
            replaced = `${cut}${glue}${replacement}${tail}`;
        }
        if (replaced === null) break;
        text = replaced;
    }
    return text;
};

// ─── Punctuation ────────────────────────────────────────────────────────────

/** Words before a period that are abbreviations, not a sentence end ("т.д.", "etc."). */
const ABBREVIATIONS = new Set(['etc', 'др', 'пр', 'см', 'ул', 'им', 'vs', 'mr', 'mrs', 'ms', 'dr', 'st', 'т', 'д', 'е', 'г']);

const capitalizeSentences = (text: string): string => {
    const chars = Array.from(text);
    let atStart = true;
    let out = '';
    for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i];
        if (atStart && /\p{L}/u.test(ch)) {
            // Only a plain lowercase word: "iPhone" and "eBay" stay as they are.
            let j = i + 1;
            while (j < chars.length && /\p{Ll}/u.test(chars[j])) j += 1;
            const wordEnds = j >= chars.length || !/\p{L}/u.test(chars[j]);
            out += /\p{Ll}/u.test(ch) && wordEnds ? ch.toLocaleUpperCase() : ch;
            atStart = false;
            continue;
        }
        out += ch;
        if (/[!?]/.test(ch)) {
            atStart = true;
        } else if (ch === '.') {
            const previous = chars[i - 1] ?? '';
            const next = chars[i + 1] ?? '';
            const wordBefore = (out.slice(0, -1).match(/[\p{L}]+$/u)?.[0] ?? '').toLowerCase();
            const ellipsis = previous === '.' || next === '.';
            const abbreviation = ABBREVIATIONS.has(wordBefore) || (wordBefore.length > 0 && wordBefore.length <= 1);
            atStart = !ellipsis && !abbreviation && /\s/.test(next);
        } else if (!/\s/.test(ch)) {
            atStart = false;
        }
    }
    return out;
};

const tidyPunctuation = (line: string): string => line
    .replace(/[ \t ]+/g, ' ')
    .replace(/\s+([,.!?;:…])/g, '$1')
    .replace(/,(?:\s*,)+/g, ',')
    .replace(/[,;:]\s*([.!?…])/g, '$1')
    .replace(/([.!?…])\s*,/g, '$1')
    .replace(/(^|[^.])\.\.(?!\.)/g, '$1.')
    .replace(/([,;])(?=\p{L})/gu, '$1 ')
    .replace(/([!?])(?=\p{L})/gu, '$1 ')
    .replace(/([.])(?=\p{Lu}\p{Ll})/gu, '$1 ')
    .replace(/^[\s,;:.]+/, '')
    .replace(/[\s,;:]+$/, '')
    .trim();

// ─── Public API ─────────────────────────────────────────────────────────────

const cleanLine = (input: string): string => {
    let line = input;
    line = line.replace(HESITATION_REGEX, `$1${HESITATION_MARK}`);
    line = tidyPunctuation(line);
    line = line.replace(STUTTER_REGEX, (whole, lead: string, word: string) =>
        MEANT_TWICE.has(word.toLowerCase()) ? whole : `${lead}${word}`);
    // Openings first ("Ну вот, короче, завтра…" peels off one by one), then asides.
    for (let pass = 0; pass < 3; pass += 1) {
        line = line.replace(OPENING_NU_REGEX, '$1');
        line = line.replace(OPENING_REGEX, '$1');
        line = line.replace(ASIDE_REGEX, (_whole, next: string | undefined) =>
            next && CONJUNCTIONS.has(next.toLowerCase()) ? ', ' : ' ');
        line = tidyPunctuation(line);
    }
    line = tidyPunctuation(line.split(HESITATION_MARK).join(' '));
    line = line.replace(TRAILING_VOT_REGEX, '');
    line = line
        .replace(/([.!?…])\s+/gu, '$1\u0000')
        .split('\u0000')
        .map(resolveCorrections)
        .join(' ');
    return capitalizeSentences(tidyPunctuation(line));
};

/**
 * The transcript as it should go into the note. Lines are cleaned one by one;
 * the words themselves are never changed, only dropped (fillers, a corrected
 * phrase) or re-cased at a sentence start.
 */
export const cleanDictation = (transcript: string): string => {
    const text = (transcript || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return '';
    const cleaned = text
        .split('\n')
        .map((line) => (line.trim() ? cleanLine(line) : ''))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    // Everything was filler ("э-э… ну…"): keep what was said rather than nothing.
    return cleaned || text;
};

// ─── Dictated lists ─────────────────────────────────────────────────────────

export type DictatedList = {
    /** A checklist (things to do or buy) or plain bullets. */
    kind: 'todo' | 'list';
    /** The lead-in ("Список покупок"), shown above the items; null without one. */
    heading: string | null;
    items: string[];
};

/** A lead-in that makes the items things to do or buy. */
const TODO_LEAD_WORDS = [
    /^покуп/, /^купи(?:ть)?$/, /^докупить$/, /^магазин/, /^продукт/, /^задач/, /^дела$/, /^дел$/, /^сделать$/,
    /^забыть$/, /^нужно$/, /^надо$/, /^чек-?лист/, /^todos?$/, /^to-?do$/, /^shopping$/, /^grocer/, /^buy$/,
    /^tasks?$/, /^errands?$/, /^checklist$/, /^pack(?:ing)?$/, /^собрать$/, /^взять$/,
];
const isTodoLead = (lead: string): boolean =>
    wordsIn(lead.toLowerCase()).some((word) => TODO_LEAD_WORDS.some((stem) => stem.test(word)));
/** A lead-in that announces a list of any kind. */
const LIST_LEAD_REGEX = /(список|перечень|пункт|идеи|варианты|list|ideas|options)/iu;
/** A lead-in that names itself a list ("Shopping list", "Список дел", "Чек-лист"). */
const EXPLICIT_LIST_LEAD_REGEX = /(список|перечень|чек-?лист|\blist\b|checklist|to-?do)/iu;
/**
 * Words that mark a clause of a sentence rather than an item after a comma
 * lead-in: a subject pronoun, a linking verb, a relative word or an aside
 * ("Список дел, конечно, растёт", "Checklist, honestly, I never use it").
 */
const PROSE_AFTER_LEAD_REGEX = new RegExp(
    `(?<![\\p{L}\\p{N}'’-])(?:${[
        'i', 'you', 'he', 'she', 'we', 'they', 'я', 'ты', 'он', 'она', 'оно', 'мы', 'вы', 'они',
        'is', 'are', 'was', 'were', 'been', "isn't", "wasn't", "it's", "i'm", "that's",
        'был', 'была', 'было', 'были', 'будет', 'будут', 'является', 'это',
        'котор\\p{L}*', 'что', 'где', 'that', 'which', 'who',
        'конечно', 'увы', 'кстати', 'наверное', 'впрочем', 'однако', 'видимо', 'кажется', 'честно',
        'опять', 'снова', 'обычно', 'как всегда', 'как обычно', 'к сожалению', 'на самом деле', 'в общем',
        'honestly', 'actually', 'unfortunately', 'sadly', 'apparently', 'obviously', 'again', 'usually',
        'however', 'anyway', 'of course', 'by the way', 'as usual', 'as always',
    ].join('|')})(?![\\p{L}\\p{N}'’-])`,
    'iu',
);

/** "Купить молоко, хлеб, яйца": a buying verb, then the items. */
const BUY_LEAD_REGEX = /^(?:(?:мне|нам)\s+)?(?:(?:нужно|надо|не забыть)\s+)?(купить|купи|докупить|i need to buy|need to buy|we need to buy|buy|pick up|get)\s+/iu;

/** Ordinal openers, in order; a list needs the first two. */
const ORDINALS_RU = ['во-первых', 'во-вторых', 'в-третьих', 'в-четвертых', 'в-четвёртых', 'в-пятых', 'в-шестых'];
const ORDINALS_EN = ['firstly', 'secondly', 'thirdly', 'fourthly', 'fifthly'];
const ORDINAL_REGEX = new RegExp(`(^|[\\s,.;:!?])(${alternation([...ORDINALS_RU, ...ORDINALS_EN])})\\s*,?\\s*`, 'giu');

const MAX_ITEM_WORDS = 6;
const MAX_ITEM_CHARS = 60;
const MAX_ITEMS = 30;

const cleanItem = (item: string): string => item
    .replace(/^\s*(?:и|а также|плюс|ещё|еще|and|also|plus)\s+/iu, '')
    .replace(/^[\s,;:.\-–—]+|[\s,;:.!?…\-–—]+$/gu, '')
    .trim();

/** Splits "молоко, хлеб и яйца" / "Молоко. Хлеб. Яйца." into items. */
const splitItems = (text: string): string[] => {
    const parts = text
        .replace(/[.!…]+$/u, '')
        .split(/\s*;\s*|,\s+|\.\s+/u)
        .map(cleanItem)
        .filter(Boolean);
    if (parts.length === 0) return [];
    // "хлеб и яйца" at the end are two items; inside an item "и" may belong to it.
    const last = parts[parts.length - 1];
    const joined = last.split(/\s+(?:и|and|а также|плюс|plus)\s+/iu).map(cleanItem).filter(Boolean);
    return joined.length > 1 ? [...parts.slice(0, -1), ...joined] : parts;
};

const itemsLookShort = (items: string[], maxWords = MAX_ITEM_WORDS): boolean => items.every((item) => {
    const count = wordsIn(item).length;
    return count >= 1 && count <= maxWords && item.length <= MAX_ITEM_CHARS && !/[?]/.test(item);
});

/** A request to the app before the list's name ("Сделай список покупок", "Please make a checklist"). */
const LIST_REQUEST_REGEX = new RegExp(
    '^(?:(?:пожалуйста|please|давай|теперь|now|а|ну|и|and|vaulto|ok|okay|окей)[\\s,]+)*'
    + '(?:сделай(?:те)?|создай(?:те)?|составь(?:те)?|make|create|start)(?:[\\s,]+(?:пожалуйста|please|мне|нам|me|us))*'
    + '\\s+(?:(?:новый|a|an|the|new)\\s+)*(?=(?:[\\p{L}-]+\\s+){0,2}(?:список|перечень|чек-?\\s?лист|checklist|(?:check|to-?do|shopping|grocery|packing)?[\\s-]?list)(?![\\p{L}]))',
    'iu',
);
/** "Добавь в список: …" says where the items go; it is never their heading. */
const ADD_REQUEST_REGEX = /^(?:(?:пожалуйста|please)[\s,]+)?(?:добавь(?:те)?|допиши|впиши|add)\s+(?:.*\s)?(?:список|чек-?\s?лист|(?:check)?list)$/iu;
/** The bare word for a list names nothing once the request before it is gone. */
const NAMELESS_LIST_REGEX = /^(?:список|перечень|чек-?\s?лист|(?:check[\s-]?)?list)$/iu;

const tidyHeading = (lead: string): string | null => {
    const said = cleanItem(lead);
    if (ADD_REQUEST_REGEX.test(said)) return null;
    const heading = said.replace(LIST_REQUEST_REGEX, '');
    if (!heading || (heading !== said && NAMELESS_LIST_REGEX.test(heading))) return null;
    return heading.charAt(0).toLocaleUpperCase() + heading.slice(1);
};

const fromOrdinals = (text: string): DictatedList | null => {
    const markers = Array.from(text.matchAll(ORDINAL_REGEX));
    if (markers.length < 2) return null;
    const names = markers.map((m) => m[2].toLowerCase().replace('ё', 'е'));
    const order = names[0].startsWith('во-') || names[0].startsWith('в-') ? ORDINALS_RU.filter((o) => !o.includes('ё')) : ORDINALS_EN;
    if (names.some((name, index) => name !== order[index])) return null;
    const items: string[] = [];
    markers.forEach((marker, index) => {
        const start = (marker.index ?? 0) + marker[0].length;
        const end = index + 1 < markers.length ? (markers[index + 1].index ?? text.length) + markers[index + 1][1].length : text.length;
        items.push(cleanItem(text.slice(start, end)));
    });
    if (items.some((item) => !item || wordsIn(item).length > 25)) return null;
    const lead = text.slice(0, markers[0].index ?? 0);
    return {
        kind: 'list',
        heading: wordsIn(lead).length > 0 && wordsIn(lead).length <= 12 ? tidyHeading(lead) : null,
        items: items.map((item) => item.charAt(0).toLocaleUpperCase() + item.slice(1)),
    };
};

/**
 * The list a transcript plainly dictates, or null for prose. Precision over
 * recall: "обсудить крышу, забор и бюджет" in a sentence stays a sentence.
 */
export const detectDictatedList = (transcript: string): DictatedList | null => {
    const text = (transcript || '').trim();
    if (!text || text.includes('\n') || wordsIn(text).length > 120) return null;

    const ordinals = fromOrdinals(text);
    if (ordinals) return ordinals;

    // "Список покупок: молоко, хлеб, яйца" / "Shopping list. Milk, bread, eggs."
    const colon = text.match(/^([^:.!?]{1,60})[:.]\s+(.+)$/su);
    if (colon) {
        const lead = colon[1];
        const leadWords = wordsIn(lead).length;
        const isColon = text.charAt(colon[1].length) === ':';
        const todoLead = isTodoLead(lead);
        const listLead = todoLead || LIST_LEAD_REGEX.test(lead);
        if (leadWords >= 1 && leadWords <= 6 && (isColon || (listLead && leadWords <= 4))) {
            const items = splitItems(colon[2]);
            const enough = listLead ? items.length >= 2 : items.length >= 3 && itemsLookShort(items, 3);
            if (enough && items.length <= MAX_ITEMS && itemsLookShort(items)) {
                return { kind: todoLead ? 'todo' : 'list', heading: tidyHeading(lead), items };
            }
        }
    }

    // "Shopping list, milk, bread and eggs." / "Список покупок, молоко, хлеб":
    // speech recognition often writes a comma where the speaker paused after
    // the lead-in. Only a lead that says "list" outright, so prose stays prose.
    const comma = text.match(/^([^,:.!?]{1,40}),\s+(.+)$/su);
    if (comma && EXPLICIT_LIST_LEAD_REGEX.test(comma[1]) && wordsIn(comma[1]).length <= 4) {
        const items = splitItems(comma[2]);
        const todo = isTodoLead(comma[1]);
        // "Список, который ты прислал, …", "Список дел, конечно, растёт": any item
        // that reads as a clause or an aside means the sentence goes on about the list.
        const prose = items.some((item) => PROSE_AFTER_LEAD_REGEX.test(item));
        if (!prose && items.length >= (todo ? 2 : 3) && items.length <= MAX_ITEMS && itemsLookShort(items, 4)) {
            return { kind: todo ? 'todo' : 'list', heading: tidyHeading(comma[1]), items };
        }
    }

    // "Купить молоко, хлеб, яйца и сыр."
    const buy = text.match(BUY_LEAD_REGEX);
    if (buy) {
        const items = splitItems(text.slice(buy[0].length));
        if (items.length >= 3 && items.length <= MAX_ITEMS && itemsLookShort(items, 4)) {
            return { kind: 'todo', heading: null, items };
        }
    }
    return null;
};

/** The list as note markdown: the heading line, then "- [ ] item" or "- item". */
export const dictatedListToMarkdown = (list: DictatedList): string => {
    const lines = list.items.map((item) => (list.kind === 'todo' ? `- [ ] ${item}` : `- ${item}`));
    return list.heading ? `${list.heading}:\n${lines.join('\n')}` : lines.join('\n');
};
