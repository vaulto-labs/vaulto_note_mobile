/**
 * Local fallback for a spoken "tick this item" when the voice agent treated the
 * recording as dictation: if the phrase names an unchecked checklist item and
 * clearly says it is done ("купил молоко", "отметь молоко", "mark milk done"),
 * that item is checked. Anything else (a negation, a question, a plain
 * mention of the item, or a story that happens to name it: "мама сказала, что
 * купила хлеб", "check the milk in the fridge") leaves the list alone and the
 * phrase is dictated.
 *
 * Pure, so it can be unit tested (tests/checklistVoiceCommand.test.cjs).
 */
import { isGroceryWord } from './dictationCleanup';
import { readTaskLine } from './reminderWhen';
import { isRichHtmlContent, richContentToAgentMarkdown } from './richContent';

const CHECKLIST_MUTABLE_LINE_REGEX = /^(\s*[-*]\s*)\[(?:([ xX]))?\](\s*)(.*)$/;
/** One item without the items nested under it: up to its own end or the start of an inner list. */
const RICH_TASK_ITEM_BLOCK_REGEX = /<li\b(?=[^>]*data-type=(["'])taskItem\1)[^>]*>(?:(?!<(?:ul|ol|li)\b)[\s\S])*?(?:<\/li>|(?=<(?:ul|ol)\b))/gi;
const RICH_CHECKBOX_INPUT_TAG_REGEX = /<input\b(?=[^>]*type=(["'])checkbox\1)[^>]*>/i;
const RICH_DATA_CHECKED_ATTR_REGEX = /data-checked=(["'])(true|false)\1/i;
const RICH_BOOLEAN_CHECKED_ATTR_REGEX = /\schecked(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?/i;

export const normalizeChecklistCommandText = (value: string): string =>
    (value || '')
        .toLocaleLowerCase()
        .replace(/ /g, ' ')
        .replace(/[‘’ʼ]/g, "'")
        .replace(/\s+/g, ' ')
        .trim();

export type ParsedChecklistItem = {
    checked: boolean;
    /** The whole line: which item it is. */
    text: string;
    /** What it is called aloud: without the reminder's "— чт, 31 дек., 09:00". */
    name: string;
};

export const parseChecklistLineForCommandFallback = (line: string): ParsedChecklistItem | null => {
    const match = line.match(CHECKLIST_MUTABLE_LINE_REGEX);
    if (!match) return null;

    const text = normalizeChecklistCommandText(match[4] || '');
    if (!text) return null;

    return {
        checked: typeof match[2] === 'string' && match[2].toLowerCase() === 'x',
        text,
        name: normalizeChecklistCommandText(readTaskLine(match[4] || '').title) || text,
    };
};

const richItemMarkdown = (block: string): string =>
    richContentToAgentMarkdown(/<\/li>$/i.test(block) ? block : `${block}</li>`).trim();

export const parseChecklistItemsForCommandFallback = (content: string): ParsedChecklistItem[] => {
    if (!content) return [];

    if (!isRichHtmlContent(content)) {
        return (content || '')
            .split(/\r?\n/)
            .map(parseChecklistLineForCommandFallback)
            .filter((item): item is ParsedChecklistItem => !!item);
    }

    return Array.from(content.matchAll(RICH_TASK_ITEM_BLOCK_REGEX))
        .map((match) => parseChecklistLineForCommandFallback(richItemMarkdown(match[0])))
        .filter((item): item is ParsedChecklistItem => !!item);
};

const updateMarkdownChecklistItemsCheckedPreservingFormat = (
    content: string,
    itemTextsToCheck: Set<string>,
): string | null => {
    if (!content || itemTextsToCheck.size === 0) return null;

    let changed = false;
    const nextContent = content.replace(/^(\s*[-*]\s*)\[(?:([ xX]))?\](\s*)(.*)$/gm, (line, prefix, marker, spacing, text) => {
        const normalizedItemText = normalizeChecklistCommandText(text || '');
        const isChecked = typeof marker === 'string' && marker.toLowerCase() === 'x';
        if (!normalizedItemText || isChecked || !itemTextsToCheck.has(normalizedItemText)) {
            return line;
        }

        changed = true;
        return `${prefix}[x]${spacing}${text}`;
    });

    return changed ? nextContent : null;
};

const setRichTaskItemCheckedState = (block: string, checked: boolean): string => {
    let nextBlock = block;

    if (RICH_DATA_CHECKED_ATTR_REGEX.test(nextBlock)) {
        nextBlock = nextBlock.replace(
            RICH_DATA_CHECKED_ATTR_REGEX,
            (_match, quote: string) => `data-checked=${quote}${checked ? 'true' : 'false'}${quote}`
        );
    } else {
        nextBlock = nextBlock.replace(/^<li\b/i, `<li data-checked="${checked ? 'true' : 'false'}"`);
    }

    nextBlock = nextBlock.replace(RICH_CHECKBOX_INPUT_TAG_REGEX, (inputTag) => {
        const hasCheckedAttr = RICH_BOOLEAN_CHECKED_ATTR_REGEX.test(inputTag);
        if (checked) {
            if (hasCheckedAttr) return inputTag;
            return inputTag.replace(/\/?>$/, (closing) => ` checked${closing}`);
        }

        return inputTag.replace(RICH_BOOLEAN_CHECKED_ATTR_REGEX, '');
    });

    return nextBlock;
};

const updateRichChecklistItemsCheckedPreservingFormat = (
    content: string,
    itemTextsToCheck: Set<string>,
): string | null => {
    if (!content || itemTextsToCheck.size === 0) return null;

    let changed = false;
    const nextContent = content.replace(RICH_TASK_ITEM_BLOCK_REGEX, (block) => {
        const parsedItem = parseChecklistLineForCommandFallback(richContentToAgentMarkdown(block));
        if (!parsedItem || parsedItem.checked || !itemTextsToCheck.has(parsedItem.text)) {
            return block;
        }

        const updatedBlock = setRichTaskItemCheckedState(block, true);
        changed = changed || updatedBlock !== block;
        return updatedBlock;
    });

    return changed ? nextContent : null;
};

// ---- Intent of the words around the item name --------------------------------

const WORD_REGEX = /[\p{L}\p{N}']+/gu;

/** "не купил", "ещё не", "пока не", "нет", "not", "don't", "haven't", "no". */
const NEGATION_WORDS = new Set([
    'не', 'нет', 'ни', 'нельзя', 'никогда',
    'not', 'no', 'never', 'nope', 'cannot', 'dont', 'didnt', 'havent', 'hasnt',
    'isnt', 'arent', 'wasnt', 'werent', 'wont', 'cant', 'doesnt', 'shouldnt', 'couldnt', 'wouldnt',
]);

/** Asking to take a tick away is not a reason to set one. */
const UNCHECK_WORD_REGEX = /^(?:un(?:check|mark|tick)\w*|сним\w*|снят\w*|снима\w*)$/;

const RU_QUESTION_WORDS = new Set([
    'ли', 'разве', 'неужели', 'что', 'когда', 'где', 'зачем', 'почему', 'как', 'кто',
    'сколько', 'какой', 'какая', 'какое', 'какие', 'куда', 'чей',
]);
const EN_QUESTION_OPENERS = new Set([
    'did', 'do', 'does', 'have', 'has', 'is', 'are', 'was', 'were', 'should', 'can',
    'could', 'would', 'will', 'what', 'when', 'where', 'why', 'how', 'who', 'which', 'whether',
]);

/** Words that say the item is done or ask to tick it. */
const RU_DONE_STEM_REGEX = /^(?:отмет|отмеч|помет|помеч|выполн|сделал|сделан|готов(?![иляю])|купил|куплен|взял|забрал|закрыл|закрыт|закончил(?![аои]?с[ья])|вычеркн|зачеркн|галочк|галк|оплатил|заплатил|оплачен|отправил|отправлен|позвонил|сдал|завершил|заверш)/;
const EN_DONE_WORDS = new Set([
    'mark', 'marked', 'check', 'checked', 'tick', 'ticked', 'done', 'bought', 'completed',
    'complete', 'finished', 'finish', 'got', 'cross', 'crossed', 'picked', 'purchased',
    'paid', 'sent', 'called', 'did', 'ready', 'packed',
]);

const wordsOf = (text: string): string[] =>
    (text.match(WORD_REGEX) || []).map((word) => word.replace(/'/g, ''));

/** A done word in any form: allowed in a tick phrase ("отметь как выполненное"). */
const isDoneWordForm = (word: string): boolean => RU_DONE_STEM_REGEX.test(word) || EN_DONE_WORDS.has(word);

/**
 * Full adjective/participle endings: "купленный хлеб", "готовое", "выполненное"
 * describe a thing, they do not report that the speaker did it.
 */
const RU_ADJECTIVE_ENDING_REGEX = /(?:ый|ий|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ым|им|ых|их|ую|юю|ой|ей|ыми|ими)$/;

/**
 * A word that by itself says something is done or asks to tick it: a past
 * verb ("купил", "купила", "позвонили"), a short participle ("куплено",
 * "готово") or a request ("отметь", "mark"). Not "купленный" or "готовить".
 */
const isDoneSignalWord = (word: string): boolean =>
    EN_DONE_WORDS.has(word) || (RU_DONE_STEM_REGEX.test(word) && !RU_ADJECTIVE_ENDING_REGEX.test(word));

const isNegationWord = (word: string): boolean => NEGATION_WORDS.has(word);

/**
 * Whether the words spoken around a checklist item ask to tick it.
 * `transcript` is the whole normalized phrase, `residual` the same phrase with
 * the item names taken out.
 */
export const isChecklistCheckIntent = (transcript: string, residual: string): boolean => {
    const normalized = normalizeChecklistCommandText(transcript);
    if (!normalized || normalized.includes('?') || normalized.includes('¿')) return false;

    const allWords = wordsOf(normalized);
    if (allWords.some((word) => isNegationWord(word) || UNCHECK_WORD_REGEX.test(word))) return false;
    if (allWords.some((word) => word === 'ли' || word === 'разве' || word === 'неужели')) return false;
    const first = allWords[0] || '';
    if (RU_QUESTION_WORDS.has(first) || EN_QUESTION_OPENERS.has(first)) return false;

    const residualWords = wordsOf(normalizeChecklistCommandText(residual));
    return residualWords.some(isDoneSignalWord);
};

// ---- Which done word fits which item ----------------------------------------

type DoneKind = 'buy' | 'call' | 'pay' | 'send';

/** What a done word reports; null for a word that fits any item ("отметь", "сделал", "done"). */
const doneWordKind = (word: string): DoneKind | null => {
    if (/^(?:купил|куплен|взял|забрал|приобр)/.test(word) || ['bought', 'got', 'purchased', 'picked', 'grabbed'].includes(word)) return 'buy';
    if (/^(?:позвонил|созвонил|дозвонил)/.test(word) || ['called', 'phoned', 'rang'].includes(word)) return 'call';
    if (/^(?:оплатил|оплачен|заплатил)/.test(word) || word === 'paid') return 'pay';
    if (/^(?:отправил|отправлен|отослал)/.test(word) || ['sent', 'emailed', 'texted'].includes(word)) return 'send';
    return null;
};

/** What an item asks to do, from its opening verb ("Позвонить маме" → call). */
const itemLeadKind = (itemText: string): DoneKind | null => {
    const first = wordsOf(itemText)[0] || '';
    if (/^(?:купить|взять|забрать|приобрести)$/.test(first) || ['buy', 'get', 'pick', 'grab'].includes(first)) return 'buy';
    if (/^(?:позвонить|созвониться|дозвониться)$/.test(first) || first === 'call') return 'call';
    if (/^(?:оплатить|заплатить)$/.test(first) || first === 'pay') return 'pay';
    if (/^(?:отправить|отослать|послать)$/.test(first) || ['send', 'email', 'text'].includes(first)) return 'send';
    return null;
};

/**
 * Whether the phrase's done words can report this item: "купила" does not
 * report "Позвонить маме" ("Мама купила хлеб" names mom, but nobody called).
 */
const EN_PAST: Record<string, string> = {
    buy: 'bought', get: 'got', pay: 'paid', send: 'sent', make: 'made', take: 'took', write: 'wrote', bring: 'brought', do: 'did', find: 'found', feed: 'fed',
};
/** "Заказал" for "Заказать плитку", "packed" for "Pack the passport": the item's own verb in the past. */
const isPastOfItemVerb = (word: string, item: ParsedChecklistItem): boolean => {
    const verb = wordsOf(item.name)[0] || '';
    if (wordsOf(item.name).length < 2) return false;
    const stem = /^[а-яё]{3,}ть(?:ся)?$/.test(verb) ? verb.replace(/ть(?:ся)?$/, '') : '';
    if (stem) return new RegExp(`^${stem}(?:л|ла|ли|ло|н|на|но|ны)(?:ся|сь)?$`).test(word);
    if (!/^[a-z]+$/.test(verb) || !ITEM_LEAD_VERBS_EN.has(verb)) return false;
    return word === EN_PAST[verb] || word === `${verb}ed` || word === `${verb}d` || word === `${verb}${verb.slice(-1)}ed`;
};

/**
 * "Мама позвонила" does not tick "Позвонить маме", nor "Электрик всё сделал" "Вызвать
 * электрика": the one named did it. Said before the verb and in another form than in the item.
 */
const somebodyElseDidIt = (transcript: string, item: ParsedChecklistItem): boolean => {
    const words = wordsOf(transcript);
    const verbAt = words.findIndex((word) => isDoneSignalWord(word) || isPastOfItemVerb(word, item));
    if (verbAt < 0 || words.some((word) => /^(?:я|мы|i|ive|we|weve)$/.test(word)) || wordsOf(item.name).some(isGroceryWord)) return false;
    const own = wordsOf(item.name);
    // "Позвонила мама": the doer stands right after the verb, in the plain form.
    const after = words[verbAt + 1] ?? '';
    if (/^[а-яё]+(?:ла|л)$/.test(words[verbAt]) && /^(?:мама|папа|бабушка|жена|сестра|дедушка|муж|брат|сын|дочь|врач|электрик|сантехник|мастер)$/.test(after) && !own.includes(after)) return true;
    if (/^(?:called|phoned|texted|emailed)$/.test(words[verbAt])) return words.slice(0, verbAt).some((word) => own.includes(word.replace(/s$/, '')) || own.includes(word));
    if (!/^[а-яё]+(?:л|ла|ли|готов)$/.test(words[verbAt]) && !/^готов/.test(words[verbAt])) return false;
    return words.slice(0, verbAt).some((word) => word.length > 2 && !own.includes(word) && !PURE_TICK_WORDS.has(word) && own.some((key) => sameWordStem(word, key)));
};

const doneWordsFitItem = (item: ParsedChecklistItem, residualWords: string[]): boolean => {
    if (residualWords.some((word) => isPastOfItemVerb(word, item))) return true;
    // "We finished the milk": it has run out, nobody bought it.
    if (wordsOf(item.name).some(isGroceryWord)
        && residualWords.filter(isDoneSignalWord).every((word) => /^(?:finish|finished|закончил[аи]?)$/.test(word))) return false;
    const wanted = itemLeadKind(item.name);
    if (!wanted) return true;
    return residualWords.some((word) => {
        if (!isDoneSignalWord(word)) return false;
        const kind = doneWordKind(word);
        return kind === null || kind === wanted;
    });
};

// ---- Which items a phrase names ---------------------------------------------

/** Words that do not name the thing in an item ("2 кг помидоров", "buy the milk"). */
const ITEM_STOP_WORDS = new Set([
    'и', 'в', 'во', 'на', 'с', 'со', 'для', 'к', 'по', 'за', 'из', 'у', 'о', 'об', 'а', 'или', 'ещё', 'еще', 'немного',
    'the', 'a', 'an', 'to', 'of', 'for', 'and', 'or', 'some', 'more', 'up',
]);
const ITEM_UNIT_REGEX = /^(?:\d+(?:[.,]\d+)?|кг|г|гр|л|мл|шт|штук[аи]?|кило|килограмм\p{L}*|грамм\p{L}*|литр\p{L}*|пачк\p{L}*|бутылк\p{L}*|упаковк\p{L}*|банк[аи]|kg|g|lbs?|l|ml|pcs|packs?|bottles?|x\d*)$/u;
/** Amounts said as words: Whisper writes "два кило" as often as "2 кг". */
const ITEM_NUMBER_WORDS = new Set([
    'один', 'одна', 'одно', 'одну', 'два', 'две', 'двух', 'три', 'трёх', 'трех', 'четыре', 'четырёх', 'четырех',
    'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять', 'десяток', 'дюжину', 'полкило', 'полтора', 'полторы',
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'dozen', 'half',
]);
const isQuantityWord = (word: string): boolean => ITEM_UNIT_REGEX.test(word) || ITEM_NUMBER_WORDS.has(word);
/**
 * "Пол" is half only before a unit ("пол кило сыра"); on its own it is the
 * floor ("помыл пол") or a word Whisper misheard, and must not pass for an amount.
 */
const HALF_WORD = 'пол';
const quantityFlags = (words: string[]): boolean[] =>
    words.map((word, i) => isQuantityWord(word)
        || (word === HALF_WORD && i + 1 < words.length && ITEM_UNIT_REGEX.test(words[i + 1])));
/** An item that opens with what to do with the thing ("Купить помидоры", "Buy milk"). */
const ITEM_LEAD_VERBS_EN = new Set([
    'buy', 'get', 'call', 'pay', 'send', 'pick', 'do', 'make', 'finish', 'order', 'book', 'take', 'grab',
    'write', 'email', 'text', 'return', 'fix', 'clean', 'wash', 'cook', 'bring',
]);
const isRussianInfinitive = (word: string): boolean => word.length > 3 && /(?:ть|ти|чь|ться|тись)$/.test(word);

/** The words of an item that name its thing: "Купить 2 кг помидоров" → ["помидоров"]. */
const itemKeyWords = (itemText: string): string[] => {
    const words = wordsOf(itemText);
    const rest = words.length > 1 && (isRussianInfinitive(words[0]) || ITEM_LEAD_VERBS_EN.has(words[0]))
        ? words.slice(1)
        : words;
    const quantity = quantityFlags(rest);
    const keys = rest.filter((word, i) => !ITEM_STOP_WORDS.has(word) && !quantity[i]);
    return keys.length > 0 ? keys : words;
};

const sharedPrefixLength = (a: string, b: string): number => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    return i;
};

const RU_ENDING_REGEX = /^(?:[аяыиуюоеёьй]|[оеё]м|[оеё][йюв]|[оеё][гм][оу]|[ая]м|[ая]ми|[ая]х|ью|[ыи][йехм]|[ыи]ми|ая|яя|[оеё]е|ую|юю|л|ла|ло|ли|ть|ти)?$/;
/** The rest of the word after "к"/"ц" where a vowel drops out: "огурец"/"огурцы", "сосиска"/"сосисок". */
const RU_FLEETING_REGEX = /^([оеёи]?)([кцн])([аяыиуюоеёй]|[оеё]м|[оеё][йюв]|[ая]м|[ая]ми|[ая]х)?$/;
/** Whether what is left after the shared start are two endings of one word: not "сливы"/"сливки", "сыр"/"сырок". */
const sameWordEndings = (left: string, right: string, stem: string): boolean => {
    // "Печень" is not "печенье".
    const softNoun = (rest: string): boolean => /^ь[еяю]$/.test(rest) || (/^[еяю]$/.test(rest) && stem.endsWith('ь'));
    const softStem = (rest: string): boolean => /^[ьи]$/.test(rest) || (rest === '' && stem.endsWith('ь'));
    if (softNoun(left) !== softNoun(right)) return !(softStem(left) || softStem(right)) && RU_ENDING_REGEX.test(left.replace(/^ь(?=[еяю])/, '')) && RU_ENDING_REGEX.test(right.replace(/^ь(?=[еяю])/, ''));
    if (softNoun(left) && softNoun(right)) return true;
    if (RU_ENDING_REGEX.test(left) && RU_ENDING_REGEX.test(right)) return true;
    const a = left.match(RU_FLEETING_REGEX);
    const b = right.match(RU_FLEETING_REGEX);
    return !!a && !!b && a[2] === b[2] && !!a[1] !== !!b[1];
};

/**
 * Two forms of one word: "помидоры"/"помидоров", "молоко"/"молока",
 * "tomato"/"tomatoes". Not "кот"/"котлеты" or "молоко"/"молодой".
 */
export const sameWordStem = (left: string, right: string): boolean => {
    const a = left.replace(/ё/g, 'е');
    const b = right.replace(/ё/g, 'е');
    if (a === b) return true;
    const shorter = Math.min(a.length, b.length);
    const longer = Math.max(a.length, b.length);
    const shared = sharedPrefixLength(a, b);
    if (/^[а-я]+$/.test(a) && /^[а-я]+$/.test(b) && !sameWordEndings(a.slice(shared), b.slice(shared), a.slice(0, shared))) return false;
    if (/^[a-z']+$/.test(a) && /^[a-z']+$/.test(b)) {
        const [short, long] = a.length <= b.length ? [a, b] : [b, a];
        return (long.startsWith(short) && /^(?:e?s|'s|ing|ed)$/.test(long.slice(short.length)))
            || (short.endsWith('y') && long === `${short.slice(0, -1)}ies`);
    }
    if (shorter <= 3) return shared === shorter && longer - shorter <= 2;
    // One changed ending letter; two in long words ("ребёнок"/"ребёнка").
    return shared >= 3 && shared >= shorter - (shorter >= 7 ? 2 : 1) && shared >= longer - 3;
};

type ChecklistMentions = {
    /** Unchecked items the phrase names. */
    items: ParsedChecklistItem[];
    /** The phrase's words that are not part of an item name. */
    residualWords: string[];
};

/**
 * The unchecked items a phrase names, matched by word forms: "я купил
 * помидоры" names "Купить помидоры" and "2 кг помидоров".
 */
export const findMentionedChecklistItems = (
    content: string,
    transcript: string,
    /** A removal may name an item already done. */
    options: { includeChecked?: boolean } = {},
): ChecklistMentions => {
    const normalizedTranscript = normalizeChecklistCommandText(transcript);
    const transcriptWords = wordsOf(normalizedTranscript);
    const transcriptQuantity = quantityFlags(transcriptWords);
    const exactForm = (word: string): string => word.replace(/ё/g, 'е');
    const candidates = parseChecklistItemsForCommandFallback(content)
        .filter((item) => (options.includeChecked || !item.checked) && item.text.length >= 2)
        .map((item, order) => {
            const keys = itemKeyWords(item.name);
            const exact = keys.filter((key) => transcriptWords.some((word) => exactForm(word) === exactForm(key))).length;
            return { item, keys, exact, order };
        })
        // One spoken word names one item: the fuller name ("молоко миндальное"
        // over "молоко") and the exact form ("сырки" over "сыр") claim it first.
        .sort((a, b) => b.keys.length - a.keys.length || b.exact - a.exact || a.order - b.order);
    const consumed = new Set<number>();
    const items: ParsedChecklistItem[] = [];
    for (const { item, keys } of candidates) {
        const used: number[] = [];
        const free = (i: number): boolean => !used.includes(i) && !consumed.has(i);
        for (const key of keys) {
            // An amount ("пол кило") does not name a thing ("Помыть пол").
            const fits = (i: number): boolean => free(i) && (!transcriptQuantity[i] || isQuantityWord(key));
            let index = transcriptWords.findIndex((word, i) => fits(i) && exactForm(word) === exactForm(key));
            if (index < 0) index = transcriptWords.findIndex((word, i) => fits(i) && sameWordStem(word, key));
            if (index >= 0) used.push(index);
        }
        const required = keys.length <= 2 ? keys.length : keys.length - Math.floor(keys.length / 3);
        if (keys.length > 0 && used.length >= required) {
            items.push(item);
            used.forEach((index) => consumed.add(index));
        }
    }
    return {
        items,
        residualWords: transcriptWords.filter((_word, index) => !consumed.has(index)),
    };
};

/** Whether the phrase names any unchecked checklist item of the note. */
export const transcriptMentionsChecklistItem = (content: string, transcript: string): boolean =>
    findMentionedChecklistItems(content, transcript).items.length > 0;

const tickItems = (content: string, items: ParsedChecklistItem[]): string | null => {
    const itemTextsToCheck = new Set(items.map((item) => item.text));
    return isRichHtmlContent(content)
        ? updateRichChecklistItemsCheckedPreservingFormat(content, itemTextsToCheck)
        : updateMarkdownChecklistItemsCheckedPreservingFormat(content, itemTextsToCheck);
};

// ---- Instant tick, before any AI ----------------------------------------------

/** Words a plain "I bought the tomatoes" may have besides the items and the done word. */
const PURE_TICK_WORDS = new Set([
    'я', 'мы', 'уже', 'всё', 'все', 'вот', 'только', 'тоже', 'и', 'а', 'ну', 'сегодня', 'сейчас', 'наконец',
    'у', 'же', 'это', 'их', 'его', 'её', 'ее', 'пункт', 'пункты', 'как', 'что',
    'на', 'за', 'поставь', 'короче', 'типа', 'is', 'are', 'was', 'were', 'been', 'up', 'for', 'on', 'my', 'all',
    'i', 'ive', 'we', 'weve', 'have', 'has', 'already', 'just', 'and', 'also', 'today', 'now', 'finally',
    'the', 'a', 'some', 'it', 'them', 'as', 'item', 'items', 'off',
    // Hesitations Whisper keeps ("Э-э, купил молоко", "Uh, got the milk").
    'э', 'ээ', 'эээ', 'эм', 'м', 'мм', 'хм', 'uh', 'um', 'umm', 'uhm', 'er', 'erm', 'hmm', 'mm',
]);
const MAX_PURE_TICK_WORDS = 15;
/** "Первый пункт готов", "The last item is done". */
const PLACE_DONE_REGEX = /^(?:отметь\s+)?(первый|второй|третий|четв[её]ртый|пятый|последний)\s+пункт(?:\s+(?:уже\s+)?(?:готов|сделан|выполнен|куплен))?$|^(?:the\s+)?(first|second|third|fourth|fifth|last)\s+item\s+(?:is\s+)?done$/u;
const ALL_DONE_REGEX = /^(?:(?:я|мы|ну|так|уже|наконец)\s+)*(?:вс[её]\s+(?:уже\s+)?(?:купил[аи]?|взял[аи]?|сделал[аи]?|готово|сделано|куплено|выполнено)|(?:купил[аи]?|взял[аи]?|сделал[аи]?|отметь(?:те)?)\s+вс[её])$|^(?:(?:i|we|ive|i've|we've|ok|okay)\s+)*(?:(?:got|bought|did|finished|done|check|tick|mark)\s+(?:off\s+)?(?:everything|it\s+all|all(?:\s+done)?)(?:\s+(?:off|done))?|(?:everything|all)(?:'s|\s+is)?\s+(?:done|bought|ready))$/iu;

/**
 * "Я купил помидоры", "Позвонил маме", "Bought milk and bread": a short phrase
 * that only says named items are done. Ticked at once, before the voice agent,
 * on every route (no model, no network). Anything more ("купил молоко, добавь
 * сыр") is left to the agent; null then.
 */
export const resolvePureChecklistTick = (content: string, transcript: string): string | null => {
    const normalizedTranscript = normalizeChecklistCommandText(transcript)
        .replace(/[\s,]*(?<!\p{L})(?:пожалуйста|please)(?!\p{L}),?/gu, ' ').trim();
    if (!normalizedTranscript || wordsOf(normalizedTranscript).length > MAX_PURE_TICK_WORDS) return null;
    // "Купил молоко и хлеб" with the bread already ticked still ticks the milk.
    const { items: named, residualWords } = findMentionedChecklistItems(content, normalizedTranscript, { includeChecked: true });
    const items = named.filter((item) => !item.checked);
    if (items.length === 0) {
        // "Всё купил", "Got everything", "All done": every item still waiting.
        const place = normalizedTranscript.replace(/[.!…]+$/u, '').match(PLACE_DONE_REGEX);
        if (place) {
            const all = parseChecklistItemsForCommandFallback(content);
            const said = (place[1] ?? place[2]).slice(0, 4);
            const at = ['перв', 'втор', 'трет', 'четв', 'пяты'].indexOf(said) + ['firs', 'seco', 'thir', 'four', 'fift'].indexOf(said) + 1;
            const item = /^(?:посл|last)/.test(said) ? all[all.length - 1] : all[at];
            return item && !item.checked && all.filter((other) => other.text === item.text).length === 1 ? tickItems(content, [item]) : null;
        }
        if (!ALL_DONE_REGEX.test(normalizedTranscript.replace(/[.!…]+$/u, ''))) return null;
        const said = wordsOf(normalizedTranscript);
        const waiting = parseChecklistItemsForCommandFallback(content).filter((item) => !item.checked && doneWordsFitItem(item, said));
        return waiting.length > 0 ? tickItems(content, waiting) : null;
    }
    if (residualWords.length === 0) return null;
    const own = (word: string): boolean => items.some((item) => isPastOfItemVerb(word, item));
    if (!isChecklistCheckIntent(normalizedTranscript, residualWords.map((word) => (own(word) ? 'готово' : word)).join(' '))) return null;
    if (items.some((item) => somebodyElseDidIt(normalizedTranscript, item))) return null;
    // An amount said with the item ("купил 2 кг помидоров") is part of naming it.
    const quantity = quantityFlags(residualWords);
    const onlyDoneWords = residualWords.every((word, i) =>
        PURE_TICK_WORDS.has(word) || quantity[i] || isDoneWordForm(word) || own(word));
    if (!onlyDoneWords) return null;
    // Every named item must be one the done words can report, else the phrase
    // is about something else ("Мама купила хлеб" and "Позвонить маме").
    if (!items.every((item) => doneWordsFitItem(item, residualWords))) return null;
    return tickItems(content, items);
};

/**
 * The content with the unchecked items the phrase names ticked, or null when
 * the phrase is not a tick command (then it is dictated as usual). Runs when
 * the voice agent took the recording for dictation, so it is no looser than
 * the instant tick: the phrase must be a short report made only of the items,
 * done words and filler. Any other word ("сказала", "вчера", "about", "in the
 * fridge") makes it a story that mentions an item, and a wrong tick is worse
 * than a missed one (the user ticks it by hand; a wrong one goes unnoticed).
 */
export const resolveDirectChecklistCheckFallback = (content: string, transcript: string): string | null =>
    resolvePureChecklistTick(content, transcript);

// ---- The agent only ticked items -------------------------------------------------

const comparableChecklistText = (markdown: string): string => markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^(\s*[-*]\s*)\[(?:[ xX])?\]/, '$1[ ]').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

/**
 * When the voice agent's new note text differs from the note only by items it
 * ticked ("купил молоко, и хлеб тоже"), the same items ticked in the note as it
 * is (rich formatting kept), so the tick lands in place and not in a new
 * version. Null for any other change (an item added, removed, unticked, text).
 */
export const applyAgentTicksInPlace = (before: string, after: string): string | null => {
    const beforeMarkdown = isRichHtmlContent(before) ? richContentToAgentMarkdown(before) : before;
    const afterMarkdown = isRichHtmlContent(after) ? richContentToAgentMarkdown(after) : after;
    if (comparableChecklistText(beforeMarkdown) !== comparableChecklistText(afterMarkdown)) return null;
    const beforeItems = parseChecklistItemsForCommandFallback(beforeMarkdown);
    const afterItems = parseChecklistItemsForCommandFallback(afterMarkdown);
    if (beforeItems.length === 0 || beforeItems.length !== afterItems.length) return null;
    const ticked: ParsedChecklistItem[] = [];
    for (let i = 0; i < beforeItems.length; i += 1) {
        if (beforeItems[i].checked && !afterItems[i].checked) return null;
        if (!beforeItems[i].checked && afterItems[i].checked) ticked.push(beforeItems[i]);
    }
    return ticked.length > 0 ? tickItems(before, ticked) : null;
};

/**
 * Ticks one checklist item, found by its text, keeping the note's format
 * (Markdown or the rich editor's HTML). For a home-screen widget's tick,
 * applied by the app; null when the item is not there or already done.
 */
export const checkChecklistItemByText = (content: string, itemText: string): string | null => {
    const wanted = normalizeChecklistCommandText(itemText);
    if (!content || !wanted) return null;
    const items = new Set([wanted]);
    return isRichHtmlContent(content)
        ? updateRichChecklistItemsCheckedPreservingFormat(content, items)
        : updateMarkdownChecklistItemsCheckedPreservingFormat(content, items);
};
