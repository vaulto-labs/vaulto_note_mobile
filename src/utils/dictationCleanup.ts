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

/** "мм" alone is millimetres, so a hum needs three letters. "um" is a word outside English (below). */
const HESITATION_REGEX = new RegExp(
    `(^|${NOT_WORD})(?:э+(?:-э+)*|эм+|м{3,}|хм{2,}|a{3,}|а{3,}|u+h+m*|u{2,}m+|u+m{2,}|e+r+m+|e+r{2,}|h+m{2,}|ä+h+m*|ö+h+m*|ehm+|e+u+h+|ã+h+m*)(?=$|[^\\p{L}\\p{N}-])`,
    'giu',
);

/** "Comprei um livro", "um neun Uhr": only an English "um" is a hesitation; so is "er" ("Er, nicht sie"). */
const ENGLISH_UM_REGEX = new RegExp(`(^|${NOT_WORD})um(?=$|[^\\p{L}\\p{N}-])`, 'giu');
const ENGLISH_WORD_REGEX = /(?<![\p{L}\p{N}'’-])(?:the|and|of|is|it|i|i['’]\p{L}+|we|you|my|this|that|with|have|are|think|they|should|but|what|he|she|need|call|buy|just|let['’]s|don['’]t|at|on|to|okay|yes|yeah)(?![\p{L}\p{N}'’-])/iu;
const OTHER_LANGUAGE_REGEX = /[ãõçñäöüßáéíóúâêôàèìòùœæ\u0400-\u04ff]|(?<![\p{L}\p{N}'’-])(?:und|der|das|den|dem|ich|wir|uns|ihr|sie|ein|eine|einen|mit|nicht|ist|uhr|zu|auf|von|bis|geht|nur|noch|que|uma|umas|de|da|dos|com|para|tem|ele|ela|foi|eu|por|mais|como|meu|minha|mas|el|la|los|una|je|le|les|et)(?![\p{L}\p{N}'’-])/iu;
const ENGLISH_ER_REGEX = /(?<=(?:^|[.!?…,])\s*)er(?=\s*,)/giu;
const isEnglish = (text: string): boolean => ENGLISH_WORD_REGEX.test(text) && !OTHER_LANGUAGE_REGEX.test(text);

// ─── Fillers ────────────────────────────────────────────────────────────────

/** Filler said as an aside, between commas ("Он, типа, устал"). */
/** Where a hesitation was: then treated like any other aside filler, commas included. */
const HESITATION_MARK = '\u0001';

const ASIDE_FILLERS = [
    HESITATION_MARK, 'типа', 'как бы', 'короче', 'это самое', 'так сказать', 'в общем-то', 'знаешь', 'понимаешь',
    'скажем так', 'ну', 'ну это', 'как его', 'значит', 'вот', 'блин', 'в общем', 'короче говоря', 'как бы это сказать', 'скажем',
    'like', 'you know', 'basically', 'sort of',
    // German, Spanish, French, Portuguese: only what means nothing between two commas in any
    // language. Not "tipo", "este" (east), "genre", "ben": they are items of a list or a name.
    'sozusagen', 'weißt du', 'na ja', 'naja', 'o sea', 'eh', 'digamos', 'sabes', 'tipo assim', 'né', 'sabe', 'tu vois', 'tu sais',
];

/** Filler opening a clause, followed by a comma ("Ну, я пошёл", "Короче, завтра"). */
const OPENING_FILLERS = [
    HESITATION_MARK, 'ну вот', 'вот', 'ну', 'типа', 'короче', 'короче говоря', 'как бы', 'в общем', 'в общем-то', 'это самое', 'так сказать', 'слушай',
    'знаешь', 'знаете', 'понимаешь', 'ну значит', 'как бы это сказать', 'как бы сказать', 'блин',
    'like', 'so like', 'you know', 'basically', 'so basically', 'i mean', 'well',
    'na ja', 'naja', 'tja', 'sozusagen', 'pues', 'bueno', 'o sea', 'eh', 'bah', 'bon ben', 'tipo assim',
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
const OPENING_NU_REGEX = /(^|[.!?…]\s+)ну[\s\u0001]+(?!и\s+ну)(?=\p{L})/giu;
/**
 * "Короче список продуктов…", "Короче я тут подумал", "Короче купил молоко". Without its comma
 * only before what it cannot describe: "Короче дорога через лес" and "Короче платье" compare.
 */
const OPENING_SHORT_REGEX = new RegExp(
    `(^|[.!?…]\\s+)короче[\\s\u0001]+(?=(?:${[
        'я', 'ты', 'он', 'она', 'мы', 'вы', 'они', 'мне', 'нам', 'там', 'тут', 'так', 'вот', 'надо', 'нужно', 'давай', 'если',
        'сегодня', 'завтра', 'послезавтра', 'вчера', 'список', 'напомни', 'добавь', 'убери', 'запиши',
        // A verb: done, or to be done. Not "короче был", "короче стало".
        '(?!был|стал|оказал|станет|каз)\\p{L}{3,}(?:л|ла|ли|ть|ти)(?:ся|сь)?',
    ].join('|')})(?!\\p{L}))`,
    'giu',
);
/** "И мы ну должны", "поехали ну в июле": "ну" in the middle without its commas. Not "да ну", "ну и ну", "а ну-ка". */
const BARE_NU_REGEX = /(?<=\p{Ll}{2}|(?<!\p{L})[иямвск])(?<!(?:^|[^\p{L}])(?:да|а|ай|ой|же|нет))\s+ну\s+(?=\p{Ll})(?!(?:и|да|нет|как|что|его|её|ее|их|вот|уж|очень|просто|никак|ни)(?!\p{L}))/gu;
/** "Э-э, значит, проект…": after a hum "значит" only fills. Alone it is a conclusion ("Значит, он не придёт"). */
const HUM_ZNACHIT_REGEX = /\u0001[\s,]*значит\s*,\s*/giu;
/** Two fillers in a row carry no meaning, commas or not ("как бы типа важный"). */
const DOUBLE_FILLER_REGEX = /(?<!\p{L})(?:как\s+бы\s+типа|типа\s+как\s+бы|ну\s+типа|ну\s+как\s+бы|like\s+you\s+know)\s+(?=\p{Ll})/giu;
/** "…и всё, вот." The trailing "вот" of a sentence. */
const TRAILING_VOT_REGEX = /[\s,]+вот(?=\s*(?:[.!?…]|$))/giu;

// ─── Stutters ───────────────────────────────────────────────────────────────

/**
 * Only little words are stuttered ("я я", "в в", "the the"). A name, a code or a
 * password said twice is meant ("кот кот", "АА АА", "два два").
 */
const STUTTERED = new Set([
    'я', 'ты', 'он', 'мы', 'вы', 'и', 'а', 'но', 'в', 'во', 'на', 'с', 'со', 'к', 'ко', 'у', 'о', 'об', 'от', 'до', 'из', 'за', 'по', 'для', 'при',
    'про', 'под', 'над', 'без', 'что', 'это', 'как', 'мне', 'нам', 'его', 'её', 'ее', 'их', 'то', 'бы', 'же', 'ли', 'если', 'или', 'уже', 'ещё', 'еще', 'там', 'тут', 'где', 'кто',
    'i', 'we', 'he', 'she', 'it', 'the', 'a', 'an', 'and', 'but', 'to', 'of', 'in', 'on', 'at', 'for', 'my', 'you', 'if', 'or', 'was', 'are', 'can',
]);
const STUTTER_REGEX = /(^|[^\p{L}\p{N}])(\p{L}{1,3})((?:,?\s+\2)+)(?=$|[^\p{L}\p{N}-])/giu;

// ─── Self-corrections ───────────────────────────────────────────────────────

/** Markers after which the next words replace the same number of words before. */
const CORRECTION_MARKERS = [
    'нет', 'ой', 'ой нет', 'ой, нет', 'нет, точнее', 'нет, вернее', 'ой, точнее', 'ой, вернее', 'точнее', 'вернее', 'то есть нет',
    'no', 'no wait', 'no, wait', 'wait', 'i mean', 'sorry', 'oops', 'or rather',
];
/** Markers that mean "the word I meant is", so a single word may be replaced too. */
const SINGLE_WORD_MARKERS = new Set(['точнее', 'вернее', 'нет, точнее', 'нет, вернее', 'ой, точнее', 'ой, вернее', 'i mean', 'or rather']);
const DAY_WORDS = [
    'понедельник\\p{L}*', 'вторник\\p{L}*', 'сред[уыеа]', 'четверг\\p{L}*', 'пятниц\\p{L}*', 'суббот\\p{L}*', 'воскресень\\p{L}*',
    'январ\\p{L}*', 'феврал\\p{L}*', 'март\\p{L}*', 'апрел\\p{L}*', 'ма[яей]', 'июн\\p{L}*', 'июл\\p{L}*',
    'август\\p{L}*', 'сентябр\\p{L}*', 'октябр\\p{L}*', 'ноябр\\p{L}*', 'декабр\\p{L}*',
    '(?:mon|tues|wednes|thurs|fri|satur|sun)day',
    'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
];
const HOUR_WORDS = [
    'час', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять', 'одиннадцать', 'двенадцать', 'полдень', 'полночь',
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'noon', 'midnight',
];
const DAY_REGEX = new RegExp(`^(?:${DAY_WORDS.join('|')})$`, 'iu');
const HOUR_REGEX = new RegExp(`^(?:\\d.*|${HOUR_WORDS.join('|')})$`, 'iu');
/** A day and a day, an hour and an hour: what people correct with a bare "нет" or "wait". */
const timeKind = (word: string | undefined): 'day' | 'hour' | null =>
    (!word ? null : DAY_REGEX.test(word) ? 'day' : HOUR_REGEX.test(word) ? 'hour' : null);
/** Any other word of an amount: "сто", "двадцать", "тысяч", "fifty". */
const AMOUNT_REGEX = new RegExp(
    '^(?:\\d.*|од(?:ин|на|но)|полтор[аы]|(?:два|три)дцать|сорок|(?:пять|шесть|семь|восемь)десят|девяносто|(?:две|три|четыр|пят|шест|сем|восем|девят)\\p{L}*(?:сти|ста|сот|надцать)'
    + '|(?:три|четыр|пят|шест|сем|восем|девят)надцать|сто|двести|тысяч\\p{L}*|тыс|миллион\\p{L}*|млн|миллиард\\p{L}*'
    + '|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|hundred|thousand|million|billion)$', 'iu',
);
const isNumberWord = (word: string | undefined): boolean => timeKind(word) === 'hour' || (!!word && AMOUNT_REGEX.test(word));
/** What may stand right after the day or the hour and still belong to it: "в шесть утра", "on Monday evening". */
const TIME_TAIL_REGEX = new RegExp(
    "^(?:час(?:а|ов)?|минут\\p{L}*|утра|вечера|дня|ночи|утром|дн[её]м|вечером|ночью|ровно|завтра|сегодня|послезавтра|am|pm|o['’]clock|sharp"
    + '|morning|afternoon|evening|night|today|tomorrow|tonight)$', 'iu',
);
/** Nothing is lost with these: the hour is named again. */
const HOUR_UNIT_REGEX = /^(?:час(?:а|ов)?|o['’]clock)$/iu;
/** "Напомни в десять, нет, в одиннадцать позвонить в банк": the task follows the time. */
const REMINDER_WORD_REGEX = /(?<!\p{L})(?:напомни(?:те)?|remind)(?!\p{L})/iu;
/** A clause of its own: "нет, в четверг его не было", "no, at six there is another one". */
const OWN_CLAUSE_REGEX = new RegExp(
    `^(?:${[
        'я', 'ты', 'он', 'она', 'оно', 'мы', 'вы', 'они', 'мне', 'меня', 'тебе', 'тебя', 'его', 'ему', 'её', 'ее', 'ей', 'нам', 'нас', 'вам', 'вас', 'их', 'им',
        'не', 'нет', 'нельзя', 'никто', 'никого', 'ничего', 'есть', 'это', 'всё', 'все', 'тоже', 'надо', 'нужно', 'можно', 'будет', 'будут', 'уже',
        'i', "i['’]\\p{L}+", 'you', 'he', 'she', 'it', "it['’]s", 'we', "we['’]\\p{L}+", 'they', "they['’]\\p{L}+", 'there', "there['’]s",
        'is', 'are', 'was', 'were', 'will', 'has', 'have', 'had', 'can', 'could', 'would', 'should', 'did', 'does', 'not', 'nobody', 'nothing',
        '\\p{L}{2,}(?:л|ла|ло|ли)(?:ся|сь)?', '\\p{L}{2,}(?:ет|ёт|ит|ут|ют|ат|ят)(?:ся)?',
    ].join('|')})$`, 'iu',
);
/** Prepositions that go on with the same phrase: "в субботу в кафе", "at six in the office". Not "у": "в шесть у меня встреча". */
const GOES_ON_REGEX = /^(?:в|во|на|с|со|к|ко|по|in|at|on|with)$/iu;
/** "Он на работе, нет, в принципе…", "at home, no, at least…": a turn of speech, not a place. */
const TURN_OF_SPEECH_REGEX = /^(?:общем|итоге|принципе|целом|конце|смысле|самом|общем-то|всякий|всяком|крайней|fact|least|general|reflection|second|end|case|course|all|once)$/iu;

const RU_ADJECTIVE_REGEX = /^[а-яё]{2,}(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ую|юю|ых|их|ыми|ими|ым|им)$/iu;
const RU_VERB_REGEX = /^[а-яё]{2,}(?:л|ла|ло|ли|ть|ти|чь|ет|ёт|ит|ут|ют|ат|ят)(?:ся|сь)?$/iu;
/** "мой", "этот", "другой": nothing to replace with a description. */
const DETERMINER_REGEX = /^(?:мо|тво|сво|наш|ваш|эт|так|как|сам|друг|котор|никак|люб|весь|вся|всё|все)\p{L}*$/iu;
const shapeOf = (word: string): 'verb' | 'adjective' | 'other' => (
    RU_ADJECTIVE_REGEX.test(word) ? 'adjective' : RU_VERB_REGEX.test(word) ? 'verb' : 'other');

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

/** "в среду, нет, в четверг": how many words back the same preposition opens what is replaced; 0 when it is no plain correction. */
const anchoredCut = (before: string[], after: string[], marker: string, pausedAfterMarker: boolean, tail: string, isReminder: boolean): number => {
    const at = before.slice(-MAX_CORRECTION_WORDS).map((word) => word.toLowerCase()).lastIndexOf(after[0].toLowerCase());
    if (at < 0) return 0;
    const replaced = before.slice(-MAX_CORRECTION_WORDS).slice(at);
    const kind = timeKind(after[1]);
    if (kind && timeKind(replaced[1]) === kind) {
        const extras = replaced.slice(2);
        let own = 2;
        while (own < after.length && (TIME_TAIL_REGEX.test(after[own]) || timeKind(after[own]))) own += 1;
        // "в среду вечером, нет, в четверг": the evening would be gone.
        if (!extras.every((word) => HOUR_UNIT_REGEX.test(word)
            || (extras.length <= own - 2 && (TIME_TAIL_REGEX.test(word) || !!timeKind(word))))) return 0;
        const rest = after.slice(own);
        if (rest.some((word) => OWN_CLAUSE_REGEX.test(word))) return 0;
        return rest.length === 0 || isReminder || GOES_ON_REGEX.test(rest[0]) ? replaced.length : 0;
    }
    // Two other words: only as short as what they replace, or said with "точнее".
    if (kind || replaced.length !== 2 || TURN_OF_SPEECH_REGEX.test(after[1])) return 0;
    // "Поедем на море, нет, на дачу": set off by its own pause, and nothing after it to belong to.
    if (after.length === 2 && ((pausedAfterMarker && !/^,/.test(tail)) || SINGLE_WORD_MARKERS.has(marker))) return 2;
    return SINGLE_WORD_MARKERS.has(marker) && marker !== 'i mean' && !after.slice(2).some((word) => OWN_CLAUSE_REGEX.test(word)) ? 2 : 0;
};

const isName = (word: string | undefined): boolean => !!word && /^\p{Lu}\p{Ll}/u.test(word);

/** "молоко, точнее кефир": one or two words for as many of the same kind; 0 when it may be anything else. */
const wordCut = (before: string[], after: string[], marker: string): number => {
    const [previous, last] = [before[before.length - 2], before[before.length - 1]];
    if (!last) return 0;
    const word = after[after.length - 1];
    if (after.length === 1) {
        if (timeKind(word) === 'day' || timeKind(last) === 'day') return timeKind(word) === timeKind(last) ? 1 : 0;
        if (isNumberWord(word) || isNumberWord(last)) {
            // "в пять, точнее шесть". Not "сто рублей, точнее двести", "двести тысяч, точнее триста": what of the
            // amount is corrected is not told by the words, and a wrong sum is worse than a slip.
            return timeKind(word) === 'hour' && timeKind(last) === 'hour' && CORRECTION_ANCHORS.has((previous ?? '').toLowerCase()) ? 1 : 0;
        }
        // "She is nice, I mean nice": "I mean" stresses as often as it corrects.
        if (marker === 'i mean') return isName(word) && isName(last) ? 1 : 0;
        // "Он уехал вчера, точнее сбежал", "нужна плитка, точнее белая".
        return shapeOf(word) === shapeOf(last) ? 1 : 0;
    }
    if (!previous) return 0;
    if (isName(previous) && isName(last) && after.every(isName)) return 2;
    if (last.toLowerCase() === word.toLowerCase()) {
        // "500 рублей, точнее 600 рублей". Not "сто двадцать рублей, точнее тридцать рублей".
        if (isNumberWord(after[0])) return isNumberWord(previous) && !isNumberWord(before[before.length - 3]) ? 2 : 0;
        // "в новом доме, точнее старом доме". Not "мой друг, точнее бывший друг", "is nice, I mean really nice".
        return marker !== 'i mean' && [previous, after[0]].every((item) => shapeOf(item) === 'adjective' && !DETERMINER_REGEX.test(item)) ? 2 : 0;
    }
    // "Позвони Ане, точнее её маме". Not "она ушла, точнее её уволили".
    return marker !== 'i mean' && /^(?:его|её|ее|их|мо(?:ей|ему|его|ю|й)|her|his|their|my)$/iu.test(after[0])
        && shapeOf(last) === 'other' && shapeOf(word) === 'other' && !isNumberWord(last) && !isNumberWord(word) ? 1 : 0;
};

/**
 * "Встреча в среду, нет, в четверг, в офисе" → "Встреча в четверг, в офисе".
 * Only when the words themselves show what is replaced and that nothing else is said:
 * "в среду, нет, в четверг его не было" stays as it is. A slip left in costs nothing,
 * a changed meaning or sum goes unnoticed.
 */
const resolveCorrections = (sentence: string): string => {
    let text = sentence;
    for (let guard = 0; guard < 5; guard += 1) {
        const match = CORRECTION_REGEX.exec(text);
        if (!match) break;
        const marker = match[1].toLowerCase().replace(/,\s*/g, ', ').replace(/\s+/g, ' ');
        const before = text.slice(0, match.index);
        const rest = text.slice(match.index + match[0].length);
        const end = rest.search(/[,;:.!?…]/);
        const replacement = (end === -1 ? rest : rest.slice(0, end)).trim();
        const tail = end === -1 ? '' : rest.slice(end);
        const after = wordsIn(replacement);
        const paused = /,\s*$/.test(match[0]);
        let cutCount = 0;
        if (after.length >= 2 && CORRECTION_ANCHORS.has(after[0].toLowerCase())) {
            cutCount = anchoredCut(wordsIn(before), after, marker, paused, tail, REMINDER_WORD_REGEX.test(before));
        } else if (after.length >= 1 && after.length <= 2 && SINGLE_WORD_MARKERS.has(marker) && !paused) {
            // "хорошо, точнее, лучше" is an aside; "молоко, точнее кефир" replaces.
            cutCount = wordCut(wordsIn(before), after, marker);
        }
        if (cutCount === 0) break;
        // Cut the replaced words off the end of `before`, keeping its spacing.
        let cut = before.trimEnd();
        for (let i = 0; i < cutCount; i += 1) cut = cut.replace(/[\p{L}\p{N}'’-]+[^\p{L}\p{N}]*$/u, '');
        text = `${cut}${cut && !/\s$/.test(cut) ? ' ' : ''}${replacement}${tail}`;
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

const cleanLine = (input: string, english: boolean): string => {
    let line = input;
    if (english) line = line.replace(ENGLISH_UM_REGEX, `$1${HESITATION_MARK}`).replace(ENGLISH_ER_REGEX, HESITATION_MARK);
    // "Батарейки AAA": capitals are a name, not a drawl.
    line = line.replace(HESITATION_REGEX, (whole: string, lead: string) =>
        (/^[AА]{3,4}$/u.test(whole.slice(lead.length)) && !/^\s*$/.test(lead + input.slice(0, input.indexOf(whole))) ? whole : `${lead}${HESITATION_MARK}`));
    line = tidyPunctuation(line);
    line = line.replace(STUTTER_REGEX, (whole, lead: string, word: string) =>
        (STUTTERED.has(word.toLowerCase()) ? `${lead}${word}` : whole));
    // Before the fillers: "ой" and "короче" may stand inside a correction.
    line = line.split(/(?<=[.!?…])\s+/u).map(resolveCorrections).join(' ');
    line = line.replace(HUM_ZNACHIT_REGEX, HESITATION_MARK + ' ').replace(DOUBLE_FILLER_REGEX, '').replace(BARE_NU_REGEX, ' ');
    // Openings first ("Ну вот, короче, завтра…" peels off one by one), then asides.
    for (let pass = 0; pass < 3; pass += 1) {
        line = line.replace(OPENING_NU_REGEX, '$1').replace(OPENING_SHORT_REGEX, '$1');
        line = line.replace(OPENING_REGEX, '$1');
        line = line.replace(ASIDE_REGEX, (_whole, next: string | undefined) =>
            next && CONJUNCTIONS.has(next.toLowerCase()) ? ', ' : ' ');
        line = tidyPunctuation(line);
    }
    line = tidyPunctuation(line.split(HESITATION_MARK).join(' '));
    line = line.replace(TRAILING_VOT_REGEX, '');
    // "Думал про, ну, про отпуск": the repeat shows once the filler between is gone.
    line = line.replace(STUTTER_REGEX, (whole, lead: string, word: string) => (STUTTERED.has(word.toLowerCase()) ? `${lead}${word}` : whole));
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
    const english = isEnglish(text);
    const cleaned = text
        .split('\n')
        .map((line) => (line.trim() ? cleanLine(line, english) : ''))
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
    /** What was said after the last item ("…В общем, решили остаться"): a paragraph under the list. */
    after?: string;
};

/** A lead-in that makes the items things to do or buy. */
const TODO_LEAD_WORDS = [
    /^покуп/, /^купи(?:ть)?$/, /^докупить$/, /^магазин/, /^продукт/, /^задач/, /^дела$/, /^дел$/, /^сделать$/,
    /^забыть$/, /^нужно$/, /^надо$/, /^чек-?лист/, /^todos?$/, /^to-?do$/, /^shopping$/, /^grocer/, /^buy$/,
    /^tasks?$/, /^errands?$/, /^checklist$/, /^pack(?:ing)?$/, /^собрать$/, /^взять$/,
];
const isTodoLead = (lead: string): boolean =>
    /\bto[\s-]?dos?\b/iu.test(lead) || wordsIn(lead.toLowerCase()).some((word) => TODO_LEAD_WORDS.some((stem) => stem.test(word)));
/** A lead-in that announces a list of any kind. */
const LIST_LEAD_REGEX = /(список|перечень|пункт|идеи|варианты|list|ideas|options)/iu;
/** A lead-in that names itself a list ("Shopping list", "Список дел", "Чек-лист"). */
const EXPLICIT_LIST_LEAD_REGEX = /(список|перечень|чек-?лист|\blist\b|checklist|to-?do)/iu;
/**
 * Words that mark a clause of a sentence rather than an item after a comma
 * lead-in: a subject pronoun, a linking verb, a relative word or an aside
 * ("Список дел, конечно, растёт", "Checklist, honestly, I never use it").
 */
export const PROSE_AFTER_LEAD_REGEX = new RegExp(
    `(?<![\\p{L}\\p{N}'’-])(?:${[
        'i', 'you', 'he', 'she', 'we', 'they', 'я', 'ты', 'он', 'она', 'оно', 'мы', 'вы', 'они',
        'is', 'are', 'was', 'were', 'been', "isn't", "wasn't", "it's", "i'm", "that's",
        'был', 'была', 'было', 'были', 'будет', 'будут', 'является', 'это',
        'котор\\p{L}*', 'что', 'где', 'that', 'which', 'who',
        'конечно', 'увы', 'кстати', 'наверное', 'впрочем', 'однако', 'видимо', 'кажется', 'честно',
        'опять', 'снова', 'обычно', 'как всегда', 'как обычно', 'к сожалению', 'на самом деле', 'в общем',
        'говор\\p{L}*', 'сказал\\p{L}*', 'прос(?:ил|ит|ят)\\p{L}*', 'said', 'says', 'спасибо', 'thanks', 'thank you',
        "they're", "we're", "you're", "he's", "she's",
        'honestly', 'actually', 'unfortunately', 'sadly', 'apparently', 'obviously', 'again', 'usually',
        'however', 'anyway', 'of course', 'by the way', 'as usual', 'as always',
    ].join('|')})(?![\\p{L}\\p{N}'’-])`,
    'iu',
);

/** "Купить молоко, хлеб, яйца": a buying verb, then the items. */
const BUY_LEAD_REGEX = /^(?:(сегодня|завтра|послезавтра|вечером|утром|на выходных|today|tomorrow|tonight)\s*,?\s+|(?:потом)\s+)?((?:в|на)\s+(?:аптек|магазин|рынк|супермаркет|строительн)\p{L}*\s+)?(?:(?:мне|нам)\s+)?(?:(?:нужно|надо)(?:\s+будет)?\s+|не\s+забыть\s+)?(купить|купи|докупить|взять(?:\s+с\s+собой)?|с\s+собой(?:\s+взять)?|собрать(?=\s+(?:в|на)\s+(?:поездк|дорог|отпуск|дач|поход))|не\s+забыть|(?:(?:i|we)\s+)?(?:need|have)\s+to\s+(?:buy|get)|buy|pick up|get(?!\s+(?:up|out|in|on|off|over|back|ready|dressed|home|there|to|together|better|well|some\s+(?:rest|sleep))\b)|(?:i|we)\s+need(?!\s+(?:to|you|help)\b)|pack|bring)\s+((?:в|на)\s+(?:аптек|магазин|рынк|супермаркет|строительн|поездк|дорог|дач|отпуск|поход)\p{L}*\s+)?/iu;
/**
 * A buying phrase that is not a list: something is refused ("а яйца не надо"),
 * judged ("купить дом сложно, дорого и долго") or goes on as a sentence. The
 * words stay text whole: an item is never dropped.
 */
const NOT_ITEMS_REGEX = /(?<![\p{L}\p{N}'’-])(?:не|нет|нельзя|но|если|чтобы|потому|сложно|трудно|дорого|дёшево|дешево|долго|легко|можно|хочу|мечта\p{L}*|not|no|don['’]?t|but|if|because|expensive|hard|easy|have|go|went|low|high|local|fresh air|read|relax)(?![\p{L}\p{N}'’-])/iu;

/** "Адрес: …", "Он сказал: …", "Итог: …": what follows is not a list of things. */
const NOT_A_LIST_LEAD_REGEX = /(?<![\p{L}])(?:адрес\p{L}*|address|телефон\p{L}*|phone|итог\p{L}*|вывод\p{L}*|новост\p{L}*|погода|причин\p{L}*|результат\p{L}*|статус|проблем\p{L}*|задача|цель|смысл|факт|диагноз|сказал\p{L}*|говор\p{L}*|ответил\p{L}*|спросил\p{L}*|написал\p{L}*|дума\p{L}*|понял\p{L}*|понять|решил\p{L}*|conclusion|result|summary|news|weather|reason|status|problem|task|goal|point|said|says|told|asked|replied|wrote|think|thought)(?![\p{L}])/iu;
/** With a full stop after it only the bare name of a list opens one: "Магазин закрыт. Пошёл домой" does not. */
const FULL_STOP_LEAD_REGEX = /^(?:(?:(?:мне|нам)\s+)?(?:нужно|надо)\s+(?:купить|сделать|взять)|что\s+(?:купить|взять|сделать)|(?:в\s+)?магазин|покупки|продукты|купить|задачи|дела|идеи|варианты|(?:shopping|groceries|to buy|to pack|errands|tasks|ideas|options))(?:\s+(?:на|for)\s+(?:завтра|сегодня|неделю|выходные|вечер|утро|today|tomorrow))?$/iu;

/** Ordinal openers, in order; a list needs the first two. */
const ORDINALS_RU = ['во-первых', 'во-вторых', 'в-третьих', 'в-четвертых', 'в-четвёртых', 'в-пятых', 'в-шестых'];
const ORDINALS_EN = ['firstly', 'secondly', 'thirdly', 'fourthly', 'fifthly'];
const ORDINAL_REGEX = new RegExp(`(^|[\\s,.;:!?])(${alternation([...ORDINALS_RU, ...ORDINALS_EN])})\\s*,?\\s*`, 'giu');

const MAX_ITEM_WORDS = 6;
const MAX_ITEM_CHARS = 60;
const MAX_ITEMS = 30;

const cleanItem = (item: string): string => item
    .replace(/^\s*(?:(?:и|ну|а также|плюс|ещё|еще|and|also|plus)(?:\s+|$))+/iu, '')
    .replace(/^[\s,;:.\-–—]+|[\s,;:.!?…\-–—]+$/gu, '')
    .trim();

/** "хлеб и яйца" at the end are two items; inside an item "и" may belong to it. */
export const splitLastItem = (parts: string[]): string[] => {
    const last = parts[parts.length - 1];
    if (!last || /^(?:mac(?:aroni)?\s+and\s+cheese|fish\s+and\s+chips)$/iu.test(last)) return parts;
    const joined = last.split(/\s+(?:и|and|а также|плюс|plus)\s+/iu).map(cleanItem).filter(Boolean);
    return joined.length > 1 ? [...parts.slice(0, -1), ...joined] : parts;
};

/** Splits "молоко, хлеб и яйца" / "Молоко. Хлеб. Яйца." into items. */
const splitItems = (text: string): string[] => {
    const parts = text
        .replace(/[.!…]+$/u, '')
        .split(/\s*;\s*|,\s+|\.\s+/u)
        .map(cleanItem)
        .filter(Boolean);
    return splitLastItem(parts);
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
/** Asks to rework text. */
const AGENT_REQUEST_REGEX = /^(?:(?:пожалуйста|please)[\s,]+)?(?:перевед|перепиш|сократи|исправь|объясни|расскажи|найди|translate|rewrite|shorten|summari[sz]e|fix|explain|find)/iu;
/** "Добавь в список: …" says where the items go; it is never their heading. */
const ADD_REQUEST_REGEX = /^(?:(?:пожалуйста|please)[\s,]+)?(?:добавь(?:те)?|допиши|впиши|add)\s+(?:.*\s)?(?:список|чек-?\s?лист|(?:check)?list)$/iu;
/**
 * "Einkaufsliste: Milch, Brot und Eier", "Haz una lista de la compra: leche, pan", "Liste de
 * courses, lait, pain": the name of a list in German, Spanish, French or Portuguese, an
 * optional request before it, a pause after it.
 */
const FOREIGN_LIST_REGEX = new RegExp(
    '^(?:(?:mach(?:e)?|erstelle?)\\s+(?:mir\\s+|uns\\s+)?(?:eine?\\s+)?|(?:haz(?:me)?|crea)\\s+una\\s+|(?:fais(?:-moi)?|crée)\\s+une\\s+|(?:faz|faça|cria|crie)\\s+uma\\s+)?'
    + '((?:einkaufs|pack|to-?\\s?do-?)liste|einkaufszettel|lista\\s+de\\s+(?:la\\s+compra|compras|tareas|tarefas)|liste\\s+(?:de|des)\\s+(?:courses|tâches))'
    + '(?:\\s+(?:für|para|pour)\\s+(?:morgen|heute|mañana|hoy|demain|amanhã|hoje))?\\s*[:.,]\\s+(.+)$',
    'isu',
);
/** A clause goes on, not a list: "Lista de la compra, que es muy larga, …". */
const FOREIGN_PROSE_REGEX = /(?<![\p{L}])(?:ist|sind|war|wird|ich|wir|er|sie|nicht|aber|dass|weil|es|está|están|son|era|que|yo|pero|porque|no|est|sont|était|je|nous|il|elle|qui|mais|pas|é|são|foi|eu|nós|ele|ela|não|já|ya)(?![\p{L}])/iu;
const fromForeignListName = (text: string): DictatedList | null => {
    const match = text.match(FOREIGN_LIST_REGEX);
    if (!match || /[.!?]\s/u.test(match[2])) return null;
    const items = splitItems(match[2]).flatMap((item, index, all) => (index === all.length - 1 ? item.split(/\s+(?:und|y|e|et)\s+/iu) : [item])).map(cleanItem).filter(Boolean);
    if (items.length < 2 || items.length > MAX_ITEMS || !itemsLookShort(items, 5) || items.some((item) => FOREIGN_PROSE_REGEX.test(item))) return null;
    return { kind: 'todo', heading: tidyHeading(match[1]), items };
};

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
    let after = '';
    const closing = items[items.length - 1].match(/[.!?…]\s+(?=(?:в\s+общем|в\s+итоге|короче|итак|поэтому|so|overall|in\s+short|anyway)(?!\p{L}))/iu);
    if (closing) {
        after = items[items.length - 1].slice((closing.index ?? 0) + closing[0].length);
        items[items.length - 1] = cleanItem(items[items.length - 1].slice(0, closing.index));
    }
    if (items.some((item) => !item || wordsIn(item).length > 25)) return null;
    const lead = text.slice(0, markers[0].index ?? 0);
    return {
        kind: 'list',
        heading: wordsIn(lead).length > 0 && wordsIn(lead).length <= 12 ? tidyHeading(lead) : null,
        items: items.map((item) => item.charAt(0).toLocaleUpperCase() + item.slice(1)),
        ...(after ? { after: `${after}.` } : {}),
    };
};

// ─── Lists said without punctuation ─────────────────────────────────────────

/**
 * Stems of what people put on a shopping list. A run of bare words becomes a
 * list only when at least half of its items are here, so an ordinary sentence
 * ("купить билеты маме вечером") never falls apart into words.
 */
const GROCERY_REGEX = new RegExp(`^(?:${[
    'молок', 'хлеб', 'батон', 'булк', 'булоч', 'творо', 'творож', 'кефир', 'йогурт', 'сметан', 'сливк', 'сливоч',
    'мяс', 'куриц', 'курин', 'говяд', 'свинин', 'фарш', 'колбас', 'сосиск', 'ветчин', 'лосос', 'кревет', 'тунец', 'тунц',
    'картош', 'картоф', 'морков', 'капуст', 'чеснок', 'помидор', 'томат', 'огурц', 'огурец', 'перец', 'перц', 'свекл', 'свёкл',
    'кабач', 'баклажан', 'зелен', 'укроп', 'петрушк', 'салат', 'гриб', 'яблок', 'банан', 'апельсин', 'мандарин', 'лимон', 'груш', 'виноград',
    'ягод', 'клубник', 'арбуз', 'авокадо', 'фрукт', 'овощ', 'греч', 'макарон', 'спагетти', 'сахар', 'овсян',
    'печень', 'конфет', 'шоколад', 'торт', 'морожен', 'орех', 
    'кетчуп', 'майонез', 'соус', 'специ', 'шампун', 'порош', 'бумаг', 'салфет', 'корм', 'батарей', 'лампоч', 'пакет',
    'bread', 'chees', 'butter', 'yogurt', 'yoghurt', 'cream', 'beef', 'pork', 'chicken', 'sausag', 'bacon', 
    'salmon', 'shrimp', 'potato', 'carrot', 'cabbage', 'onion', 'garlic', 'tomato', 'cucumber', 'pepper', 'lettuce', 'salad', 'mushroom',
    'apple', 'banana', 'orange', 'lemon', 'grape', 'strawberr', 'avocado', 'fruit', 'vegetabl', 'pasta', 'spaghetti',
    'flour', 'sugar', 'cereal', 'coffee', 'juice', 'water', 'cooki', 'candy', 'chocolat', 
    'honey', 'ketchup', 'mayo', 'sauce', 'shampoo', 'detergent', 'paper', 'napkin', 'toothpaste', 'batter',
].join('|')})\\p{L}{0,4}$|^(?:${[
    'лук', 'рис', 'мук', 'сол', 'чай', 'чая', 'чаю', 'коф', 'сок', 'вод', 'пив', 'вин', 'мед', 'мёд', 'сыр', 'рыб', 'мыл', 'масл', 'круп', 'яйц', 'яиц',
    'паст', 'egg', 'ham', 'nuts', 'tea', 'oil', 'oat', 'rice', 'salt', 'beer', 'wine', 'soap', 'berr', 'cake', 'pear', 'tuna', 'fish', 'milk', 'meat',
].join('|')})\\p{L}{0,2}$`, 'iu');

/** Words that only occur in a sentence: with one of them bare words are not split. */
const SENTENCE_WORD_REGEX = /^(?:в|во|на|с|со|к|ко|у|о|об|от|до|из|за|под|над|при|про|без|для|не|ни|бы|же|ли|уже|ещё|еще|очень|если|чтобы|когда|потом|завтра|сегодня|вчера|вечером|утром|днём|днем|срочно|tonight|now|soon|badly|really|today|to|in|on|at|of|for|from|with|by|not|no|the|a|an|my|our|it|if|then|when|because|already|very|tomorrow|today|yesterday)$/iu;
/** "два", "литра", "пачку": belongs to an item, never one by itself. */
const QUANTITY_REGEX = /^(?:\d+(?:[.,]\d+)?|од(?:ин|на|но|ну)|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|десят(?:ок|ка)|пол(?:кило|литра)?|пару|пара|литр\p{L}*|кило(?:грамм\p{L}*)?|кг|грамм\p{L}*|г|мл|л|пач\p{L}*|пакет\p{L}*|бутыл\p{L}*|банк[аиуе]|банок|упаков\p{L}*|штук\p{L}*|шт|one|two|three|four|five|six|seven|eight|nine|ten|dozen|half|couple|liters?|litres?|kilos?|kg|grams?|g|ml|l|packs?|bottles?|cans?|bags?|boxe?s?|loaf|loaves|pounds?|lbs?)$/iu;
/** "зелёный чай", "туалетная бумага": the adjective goes with the word after it. */
const MODIFIER_REGEX = /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ую|юю|ого|его|ых|их)$|^(?:olive|peanut|orange(?=$)|ice|toilet|almond|oat|soy|coconut|sour|cottage|cream|tomato|green|red|black|white|brown|dish|ground|frozen|fresh|whole|sweet|paper|cooking|sparkling|mineral)$/iu;
/** Adjective-looking nouns: things by themselves. */
const NOUN_LIKE_MODIFIER_REGEX = /^(?:морожен|жарк|пирожн|сладк)\p{L}*$/iu;
/** "chicken breast", "apple juice", "birthday cake": the word belongs to the one before it. */
const COMPOUND_TAIL_REGEX = /^(?:breasts?|thighs?|wings?|juice|sauce|paste|beans?|powder|cakes?|soup|broth|chips|towels?|foil|food|pie|seeds?|flakes|bars?|spray|fillets?|mince|филе|грудк\p{L}*|фарш\p{L}*)$/iu;
/** "some cheese", "немного сыра" */
const ARTICLE_REGEX = /^(?:some|any|немного|чуть-чуть)$/iu;
/** What an English modifier may be followed by; without it "orange" and "tomato" are items. */
const COMPOUND_HEAD_REGEX = /^(?:juice|butter|oil|cheese|sauce|paste|paper|water|beans?|bread|cream|powder|meat|beef|pork|milk|tea|coffee|rice|sugar|onions?|peppers?|potato(?:es)?|soap|towels?|wine|flour|chicken|vegetables|berries|fruit|chocolate)$/iu;

/**
 * "молоко хлеб два литра кефира" → items, or null when it may be a sentence.
 * Speech recognition on the phone often writes a quickly said list like this.
 */
const splitBareWords = (text: string): string[] | null => {
    const words = text.replace(/[.!…]+$/u, '').split(/\s+/).filter((word) => word && !ARTICLE_REGEX.test(word));
    if (words.length < 2 || words.length > 24 || words.some((word) => !/^[\p{L}\p{N}'’-]+$/u.test(word))) return null;
    const items: string[][] = [];
    let open = false; // The last item still waits for its main word.
    const quantityFirst = QUANTITY_REGEX.test(words[0]);
    for (let index = 0; index < words.length; index += 1) {
        const word = words[index];
        const next = words[index + 1];
        if (/^(?:и|and|плюс|plus)$/iu.test(word)) {
            if (open || !next) return null;
            continue;
        }
        if (SENTENCE_WORD_REGEX.test(word)) return null;
        const quantity = QUANTITY_REGEX.test(word);
        const latin = /^[a-z]/iu.test(word);
        if (!open && latin && items.length > 0 && COMPOUND_TAIL_REGEX.test(word)) {
            const previous = items[items.length - 1];
            if (!COMPOUND_TAIL_REGEX.test(previous[previous.length - 1])) {
                previous.push(word);
                continue;
            }
        }
        const modifier = !quantity && !latin && !NOUN_LIKE_MODIFIER_REGEX.test(word) && MODIFIER_REGEX.test(word)
            || latin && MODIFIER_REGEX.test(word) && !!next && COMPOUND_HEAD_REGEX.test(next);
        if (open) items[items.length - 1].push(word);
        else if (quantity && !quantityFirst && items.length > 0) {
            items[items.length - 1].push(word);
            continue;
        } else items.push([word]);
        open = quantity || modifier;
    }
    if (open || items.length < 2) return null;
    const known = items.filter((item) => item.some((word) => GROCERY_REGEX.test(word))).length;
    // Two things must both be known ("корм коту" is one); among more, one in three may be new.
    return known >= (items.length === 2 ? 2 : Math.ceil((items.length * 2) / 3)) ? items.map((item) => item.join(' ')) : null;
};

/** One thing to do goes on in the next verb: "попросить маму купить хлеб", "сходить в банк снять деньги". */
const LEADS_TO_VERB_REGEX = /^(?:не|забыть|помочь|попросить|научить|научиться|успеть|начать|закончить|решить|попробовать|постараться|продолжить|сходить|съездить|пойти|поехать|заехать|зайти|идти|ехать|дать|напомнить|велеть|разрешить|предложить|хотеть|мочь|help|ask|remind|let|make|go|tell|try|remember|start|stop)$/iu;
const CLAUSE_WORD_REGEX = /^(?:что|чтобы|если|когда|потому|который|которая|которые|как|но|перед|прежде|to|that|if|when|because|before|after|but|which|who)$/iu;
/** Verbs that open a new task in the middle of the words; "order", "water" and the like may be things. */
const BARE_TASK_VERB_EN = /^(?:call|email|pay|buy|pick|wash|clean|send|write|finish|fix|return|schedule|cancel|renew|submit|prepare|visit|feed|collect|bring|cook|pack|tidy|take|get)$/iu;
const BELONGS_BEFORE_NOUN_REGEX = /^(?:the|a|an|my|our|his|her|their|your|this|that|for|with|of|from|in|on|at)$/iu;

/**
 * "помыть машину купить билеты и позвонить в банк" → three tasks: each begins with its
 * verb. Only after the name of a list; null when a verb may belong to the task before it.
 */
const splitBareTasks = (text: string): string[] | null => {
    const words = text.replace(/[.!…]+$/u, '').split(/\s+/).filter(Boolean);
    if (words.length > 60 || words.some((word) => !/^[\p{L}\p{N}'’-]+$/u.test(word) || CLAUSE_WORD_REGEX.test(word))) return null;
    const items: string[][] = [];
    for (let index = 0; index < words.length; index += 1) {
        const word = words[index];
        const isVerb = (TASK_VERB_RU.test(`${word} x`) && !NOT_A_TASK_REGEX.test(word) && !/^\p{L}{3,}(?:ость|зость)$/iu.test(word))
            || (BARE_TASK_VERB_EN.test(word) && !(index > 0 && BELONGS_BEFORE_NOUN_REGEX.test(words[index - 1])));
        if (isVerb) {
            const previous = items[items.length - 1];
            if (previous) {
                if (LEADS_TO_VERB_REGEX.test(previous[0])) return null;
                if (/^(?:и|ещё|еще|потом|затем|and|then)$/iu.test(previous[previous.length - 1])) previous.pop();
            }
            items.push([word]);
        } else if (items.length === 0) return null;
        else items[items.length - 1].push(word);
    }
    const tasks = items.map((item) => item.join(' '));
    return tasks.length >= 2 && tasks.length <= MAX_ITEMS && tasks.every(isTaskPhrase) ? tasks : null;
};

/** The name of a list at the start of the words: "Список продуктов", "Чек-лист на завтра", "Shopping list". */
const LIST_NAME_REGEX = new RegExp(
    '^(?:(?:новый|new|my|мой)\\s+)?(?:'
    + '(?:список|перечень|чек-?\\s?лист)(?:\\s+(?:покупок|продуктов|дел|задач|вещей|подарков))?'
    + '|(?:shopping|grocery|to-?\\s?do|packing|check)[\\s-]?list|list|продукты|покупки'
    + ')(?:\\s+(?:на|в|для|for)\\s+(?:завтра|сегодня|неделю|выходные|вечер|утро|день|дачу|дорогу|поездку|магазин|дом|дома|today|tomorrow|the\\s+week|the\\s+weekend|the\\s+trip|the\\s+store))?'
    + '(?![\\p{L}-])',
    'iu',
);

/** "Список продуктов молоко, хлеб" / "Сделай список покупок молоко хлеб яйца": no pause after the name. */
const fromListName = (text: string): DictatedList | null => {
    const request = text.match(LIST_REQUEST_REGEX)?.[0] ?? '';
    const name = text.slice(request.length).match(LIST_NAME_REGEX)?.[0];
    if (!name) return null;
    // "Make me a grocery list with milk, eggs"
    const rest = text.slice(request.length + name.length).replace(/^\s+(?:with|of|из)(?=\s)/iu, '');
    // A pause after the name is read by the rules with a lead-in below.
    if (!/^\s+\S/u.test(rest)) return null;
    // "Продукты дорожают. Молоко 90, хлеб 60": a sentence of its own comes first.
    if (/^\s+\p{L}+\.\s[^.]*,/u.test(rest)) return null;
    const heading = tidyHeading(request + name);
    if (!/[,;]/u.test(rest)) {
        const items = splitBareWords(rest.trim()) ?? splitBareTasks(rest.trim());
        return items ? { kind: 'todo', heading, items } : null;
    }
    const items = splitItems(rest.trim()).flatMap((item) => splitBareWords(item) ?? [item]);
    if (items.length < 2 || items.length > MAX_ITEMS || !itemsLookShort(items, 4)) return null;
    if (items.some((item) => PROSE_AFTER_LEAD_REGEX.test(item))) return null;
    // Without a pause "Список дел растёт, задачи копятся" looks the same: the items must be
    // things to buy or things to do.
    const fits = items.filter((item) => isTaskPhrase(item) || wordsIn(item).some((word) => GROCERY_REGEX.test(word))).length;
    return fits * 2 >= items.length ? { kind: 'todo', heading, items } : null;
};

// ─── Things to do, said one after another ───────────────────────────────────

const TASK_VERB_EN = /^(?:call|text|email|message|pay|buy|pick up|drop off|take out|put away|mow|vacuum|mop|iron|fold|replace|charge|change|send|book|clean|wash|write|finish|fix|return|order|schedule|cancel|renew|print|submit|prepare|check|visit|water|walk|feed|collect|get|take|bring|make|order|update|reply|sign|cook|pack|tidy)\s+\S/iu;
const TASK_VERB_RU = /^(?:не\s+забыть\s+)?\p{L}{2,}(?:ать|ять|еть|ить|оть|уть|ыть|сть|зть|ти|чь)(?:ся|сь)?\s+\S/iu;
/** Infinitive-looking nouns that open a sentence rather than a task. */
const NOT_A_TASK_REGEX = /^(?:часть|есть|опять|пять|шесть|девять|десять|мать|пусть|власть|область|новость|радость|дочь|ночь|помощь|речь|быть|хоть|почти|лети|кости|новости|дети|гости|сети|пути|чуть|путь)(?![\p{L}])/iu;
export const isTaskPhrase = (item: string): boolean => {
    const words = wordsIn(item).length;
    return words >= 2 && words <= 7 && !NOT_A_TASK_REGEX.test(item) && !/^\p{L}{3,}(?:ость|зость)(?!\p{L})/iu.test(item) && (TASK_VERB_RU.test(item) || TASK_VERB_EN.test(item));
};
const TASKS_LEAD_REGEX = /^(?:(сегодня|завтра|послезавтра|на выходных|today|tomorrow|this weekend)\s*,?\s+)?(?:(?:мне|нам)\s+)?(?:(?:нужно|надо|i need to|i have to|we need to|need to)\s+)?/iu;

/** "Завтра позвонить маме, оплатить интернет и забрать посылку" → three tasks. */
const fromTasks = (text: string): DictatedList | null => {
    const lead = text.match(TASKS_LEAD_REGEX);
    const when = lead?.[1];
    const items = splitItems(text.slice(lead?.[0].length ?? 0));
    if (items.length < 3 || items.length > MAX_ITEMS || !items.every(isTaskPhrase)) return null;
    return { kind: 'todo', heading: when ? tidyHeading(when) : null, items };
};

/** "Нам нужно молоко, хлеб и яйца". */
const NEED_LEAD_REGEX = /^(?:(?:мне|нам|ещё|еще)\s+)*(?:нужн[оаы]|нужен|надо)\s+/iu;
/** Nothing but a thing from a shop, with its amount and kind: "два литра молока", "сливочное масло". */
export const isGroceryItem = (item: string): boolean => {
    const words = wordsIn(item);
    return words.some((word) => GROCERY_REGEX.test(word))
        && words.every((word) => GROCERY_REGEX.test(word) || QUANTITY_REGEX.test(word) || MODIFIER_REGEX.test(word) || COMPOUND_TAIL_REGEX.test(word));
};
export const isGroceryWord = (word: string): boolean => GROCERY_REGEX.test(word);

/** "Молоко, хлеб, яйца" on its own: at least three things, every one of them sold in a shop. */
const fromGroceries = (text: string): DictatedList | null => {
    if (!text.includes(',') || NOT_ITEMS_REGEX.test(text)) return null;
    const items = splitItems(text.replace(NEED_LEAD_REGEX, ''));
    if (items.length < 3 || items.length > MAX_ITEMS || !itemsLookShort(items, 4)) return null;
    // "Нужны гвозди, доска, уголки": several things are needed, sold in whatever shop.
    if (/^(?:(?:мне|нам|ещё|еще)\s+)*нужны\s/iu.test(text) && itemsLookShort(items, 2) && !items.some((item) => PROSE_AFTER_LEAD_REGEX.test(item))) {
        return { kind: 'todo', heading: null, items };
    }
    // "Купил молоко, хлеб, яйца", "На завтрак яйца, хлеб и кофе": any other word makes it a sentence.
    return items.every(isGroceryItem) ? { kind: 'todo', heading: null, items } : null;
};

/** The items of "сыр, хлеб и два литра молока", "сыр хлеб", or a single thing. */
export const splitSpokenItems = (text: string): string[] => splitItems(text)
    .flatMap((item) => splitBareWords(item) ?? [item]);

/**
 * The list a transcript plainly dictates, or null for prose. Precision over
 * recall: "обсудить крышу, забор и бюджет" in a sentence stays a sentence.
 */
export const detectDictatedList = (transcript: string): DictatedList | null => {
    const list = readDictatedList(transcript);
    if (list) return list;
    // "В общем, надо купить хлеб, сыр и чай", "Okay so I need to buy…"
    const opening = (transcript || '').match(LIST_OPENING_REGEX);
    return opening ? readDictatedList((transcript || '').slice(opening[0].length)) : null;
};

const LIST_OPENING_REGEX = /^\s*(?:(?:в\s+общем|так|итак|ладно|значит|ок|окей|okay|ok|so|alright|well|right|и|а|oh)[\s,]+)+/iu;

const readDictatedList = (transcript: string): DictatedList | null => {
    const text = (transcript || '').trim().replace(/^(?:запиши|запомни|write\s+down|note\s+down)(?::\s*|,\s*|\s+(?=(?:список|чек-?лист|покупки|продукты)))/iu, '');
    if (!text || text.includes('\n') || wordsIn(text).length > 120) return null;

    const ordinals = fromOrdinals(text);
    if (ordinals) return ordinals;
    const foreign = fromForeignListName(text);
    if (foreign) return foreign;

    // "Список покупок: молоко, хлеб, яйца" / "Shopping list. Milk, bread, eggs."
    const colon = text.match(/^([^:.!?]{1,60})[:.]\s+(.+)$/su);
    if (colon) {
        const lead = colon[1];
        // "Переведи на английский: молоко, хлеб" is work for the agent, not a heading.
        if (AGENT_REQUEST_REGEX.test(lead)) return null;
        const leadWords = wordsIn(lead).length;
        const isColon = text.charAt(colon[1].length) === ':';
        const todoLead = isTodoLead(lead);
        const listLead = todoLead || LIST_LEAD_REGEX.test(lead);
        // "Семья у нас большая: мама, папа, брат" is a sentence; a list's name is short.
        if (leadWords >= 1 && leadWords <= (listLead ? 6 : 3) && (isColon || (listLead && leadWords <= 4))) {
            const items = (listLead && !/[,;]/u.test(colon[2]) && splitBareTasks(colon[2])) || splitItems(colon[2]);
            const named = isColon
                ? listLead && EXPLICIT_LIST_LEAD_REGEX.test(lead) || !NOT_A_LIST_LEAD_REGEX.test(lead)
                : FULL_STOP_LEAD_REGEX.test(lead) || (EXPLICIT_LIST_LEAD_REGEX.test(lead) && !/(?<![\p{L}])(?:to do|готов\p{L}*|done|ready)$/iu.test(lead)) || /^to[\s-]?do(?:\s+list)?$/iu.test(lead);
            // Without a list's name the things are things: no numbers of a flat, no clauses.
            const clauses = (!isColon && /(?<!\p{L})(?:но|but)(?!\p{L})/iu.test(colon[2])) || items.some((item) => PROSE_AFTER_LEAD_REGEX.test(item)) || (!listLead && items.some((item) => /\d/.test(item)));
            const enough = listLead ? items.length >= 2 : items.length >= 3 && itemsLookShort(items, 3);
            if (named && !clauses && enough && items.length <= MAX_ITEMS && itemsLookShort(items)) {
                return { kind: todoLead ? 'todo' : 'list', heading: tidyHeading(lead), items };
            }
        }
    }

    const named = fromListName(text);
    if (named) return named;

    // "Shopping list, milk, bread and eggs." / "Список покупок, молоко, хлеб":
    // speech recognition often writes a comma where the speaker paused after
    // the lead-in. Only a lead that says "list" outright, so prose stays prose.
    const comma = text.match(/^([^,:.!?]{1,40}),\s+(.+)$/su);
    if (comma && EXPLICIT_LIST_LEAD_REGEX.test(comma[1]) && !/(?<![\p{L}])(?:готов\p{L}*|done|ready)$/iu.test(comma[1]) && wordsIn(comma[1]).length <= 4) {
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
        // The day stays: "Завтра купить молоко, хлеб" is tomorrow's list.
        // "В аптеке купить аспирин, бинт": the place stays above the items.
        const when = tidyHeading([buy[1], buy[2] ?? (/^взять/iu.test(buy[3]) && buy[4] ? `${buy[3]} ${buy[4]}` : buy[4])].filter(Boolean).join(' ').trim());
        const clause = NOT_ITEMS_REGEX.test(text.slice(buy[0].length))
            || items.some((item) => PROSE_AFTER_LEAD_REGEX.test(item));
        // "Купить молоко, позвонить маме и оплатить интернет" is things to do, not to buy.
        const mixed = items.slice(1).some(isTaskPhrase);
        // "Купить хлеб, молоко и позвонить маме": the shopping, then the rest.
        if (!clause && mixed && items.length >= 3 && items.length <= MAX_ITEMS && items.every((item) => isTaskPhrase(item) || isGroceryItem(item))) {
            return { kind: 'todo', heading: when, items: [`${buy[3]} ${items[0]}`, ...items.slice(1)] };
        }
        if (!clause && !mixed && items.length >= 3 && items.length <= MAX_ITEMS && itemsLookShort(items, 4)) {
            // "We need patience, time and money": needing is not shopping until something is sold in a shop.
            const needs = /^(?:i|we)\s+need$/iu.test(buy[3]);
            if (!needs || items.filter(isGroceryItem).length * 2 >= items.length) return { kind: 'todo', heading: when, items };
        }
        // "Купить молоко и хлеб", "купить молоко хлеб яйца": only things a shop sells.
        const bare = clause || /[,;:?]/u.test(text) ? null : splitBareWords(text.slice(buy[0].length));
        if (bare) return { kind: 'todo', heading: when, items: bare };
    }
    return fromTasks(text) ?? fromGroceries(text);
};

/** Every item starts alike ("Молоко", "Хлеб"); a name written its own way ("iPhone") stays. */
export const capitalizeItem = (item: string): string =>
    (/^\p{Ll}\p{Lu}/u.test(item) ? item : item.charAt(0).toLocaleUpperCase() + item.slice(1));

/** The list as note markdown: the heading line, then "- [ ] item" or "- item". */
export const dictatedListToMarkdown = (list: DictatedList): string => {
    const lines = list.items.map(capitalizeItem).map((item) => (list.kind === 'todo' ? `- [ ] ${item}` : `- ${item}`));
    const body = list.after ? [...lines, '', list.after] : lines;
    return list.heading ? `${list.heading}:\n${body.join('\n')}` : body.join('\n');
};
