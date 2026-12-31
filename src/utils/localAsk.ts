/**
 * "Ask your notes" answered by the on-device model. Small models (Qwen3.5 0.8B-4B on
 * a phone CPU) need a short prompt of their own, a plain marker instead of a polite
 * "not found" sentence, fewer and only relevant excerpts, and a way to skip the
 * model when the notes plainly do not hold the answer. Pure logic, no React Native.
 */
import { namesShopping } from './listNames';
import {
    buildNoteSources,
    excerptForQuestion,
    NoteSource,
    queryTerms,
    rankNotesForQuestion,
    SearchableNote,
    tokenize,
} from './noteSearch';

/** What the model replies when the excerpts do not answer the question. */
/**
 * Whether a note may be in a cloud answer to "Ask your notes", as on the note's
 * own screen: every note but a protected one (those never reach a cloud AI).
 * Cloud AI being off in Settings is checked by the request itself
 * (services/cloudAIConsent), and nothing is asked first. Notes kept on this
 * phone only ('local_only') are not protected: they take part too.
 */
export const mayAskCloudAbout = (note: { is_protected?: boolean | null }): boolean => !note.is_protected;

export const NOT_FOUND_MARKER = 'NOT_FOUND';

/** Answers are a sentence or a short list; a cap also cuts a looping small model early. */
export const LOCAL_ASK_MAX_TOKENS = 256;

/** The context budget for on-device Ask: 4 excerpts, ~1000 tokens in all. */
export const LOCAL_ASK_SOURCES = { limit: 4, perNoteChars: 900, totalChars: 3200 };

/**
 * Replaces the "writing assistant" prompt used for Improve: that one says "write in
 * the language of the note", which made the model answer a Russian question about
 * an English note in English, or in a mix of both.
 */
export const LOCAL_ASK_SYSTEM_PROMPT = [
    "You answer questions about the user's private notes, using only the numbered note excerpts you are given.",
    'Answer in the language of the question, even when the notes are in another language: translate what you take from them.',
    'Cite the excerpts you use as [1], [2]. Be brief: one or two sentences, or a short list.',
    'Unchecked checklist items ("- [ ]") are open tasks; checked ones ("- [x]") are done.',
    `If the excerpts do not contain the answer, reply with exactly ${NOT_FOUND_MARKER} and nothing else.`,
    'Never invent facts, numbers, dates, names or passwords that are not in the excerpts.',
    'Example. Question: "When is the dentist?" Answer: "On 23 December at 14:30 [2]."',
].join('\n');

/** The user turn: excerpts first, the question last, where a small model attends best. */
export const buildLocalAskPrompt = (question: string, sourcesText: string): string =>
    `Notes:\n${sourcesText}\n\nQuestion: ${question.trim()}`;

const MARKER_REGEX = /[`*_"'«»]*\s*NOT[_ ]FOUND\s*[`*_"'«».!]*/gi;

// Labels a small model echoes from the prompt ("Question: … Answer: …") or starts
// a next section with: "…нет информации о дате рождения тёщи. Ответ:" ended an answer.
const PROMPT_LABELS = 'answer|question|notes?|sources?|excerpts?|ответ|вопрос|заметки|источники|antwort|frage|respuesta|pregunta|réponse|resposta|pergunta';
const QUESTION_LINE = /^[\s*_#>]*(?:question|вопрос|frage|pregunta|pergunta)[\s*_]*[:：]/i;
const LEADING_LABEL = new RegExp(`^[\\s*_#>]*(?:${PROMPT_LABELS})[\\s*_]*[:：][\\s*_]*`, 'i');
// A label with its colon at the very end, after a sentence or on a line of its own.
const TRAILING_LABEL = new RegExp(`(^|[\\s.!?;,)»"])[\\s*_#>-]*(?:${PROMPT_LABELS})[\\s*_]*[:：][\\s*_]*$`, 'i');
// A label alone on the last line, without a colon.
const LABEL_LINE = new RegExp(`\\n[\\s*_#>-]*(?:${PROMPT_LABELS})[\\s*_]*$`, 'i');

/** The answer without prompt labels echoed around it ("Question: …", "Answer:", a trailing "Ответ:"). */
export const stripPromptLabels = (text: string): string => {
    let out = (text || '').split('\n').filter((line) => !QUESTION_LINE.test(line)).join('\n').trim();
    out = out.replace(LEADING_LABEL, '');
    for (let pass = 0; pass < 3; pass += 1) {
        const before = out;
        out = out.replace(TRAILING_LABEL, '$1').replace(LABEL_LINE, '').trim();
        if (out === before) break;
    }
    return out;
};

// How a small model says "not found" in words instead of the marker. Only an answer
// that cites nothing counts: "The notes do not say the price, but the hotel is X [1]"
// is an answer.
const NOT_FOUND_PHRASES = [
    /\bno (?:information|mention|details)\b/i,
    /\bnot any information\b/i,
    /\b(?:notes?|excerpts?|sources?) (?:do|does|did)(?: not|n't) (?:contain|mention|say|include|specify)\b/i,
    /нет (?:никакой |никаких )?(?:информации|сведений|упоминани)/i,
    /(?:заметк|фрагмент|отрывк|источник)[а-яё]*\s+(?:[а-яё]+\s+){0,3}не\s+(?:содерж|упомина|говор|сказано|указ)/i,
    /ничего не (?:сказано|говорится|известно)/i,
    /keine (?:informationen|angaben)|nicht erwähnt/i,
    /no hay información|ninguna información|no se menciona/i,
    /aucune information|ne mentionne(?:nt)? pas/i,
    /nenhuma informação|não há informação|não menciona/i,
];

/** A reply that only says, in words, that the notes do not answer. */
export const isWordyNotFound = (text: string): boolean => {
    const clean = (text || '').trim();
    if (!clean || clean.length > 240) return false;
    // A citation or a number means it does answer something ("on Friday [1], the time is not given").
    if (/\d|[¹²³⁴⁵⁶⁷⁸⁹]/.test(clean)) return false;
    return NOT_FOUND_PHRASES.some((phrase) => phrase.test(clean));
};

/**
 * The model's reply as shown: `notFound` when it used the marker (alone or in front
 * of an excuse), otherwise the text with any stray marker removed.
 */
export const parseLocalAskAnswer = (
    raw: string,
    { final = true }: { final?: boolean } = {},
): { notFound: boolean; text: string } => {
    const text = stripPromptLabels(raw);
    if (/^[`*_"'«»\s]*NOT[_ ]FOUND/i.test(text)) return { notFound: true, text: '' };
    const cleaned = stripPromptLabels(text.replace(MARKER_REGEX, ' ').replace(/[ \t]{2,}/g, ' '));
    // "NOT_FOUND [1]" or the marker after an empty preamble.
    if (!cleaned.replace(/[\s.,;:!?\-–—[\]\d]+/g, '')) return { notFound: !!(raw || '').trim(), text: '' };
    // Only a finished reply: a streamed "нет информации о…" may still go on to the answer.
    if (final && isWordyNotFound(cleaned)) return { notFound: true, text: '' };
    return { notFound: false, text: cleaned };
};

/** A note that shares at least this share of the question's words is worth showing uncited. */
export const RELEVANT_COVERAGE = 0.5;

/**
 * The source cards under an answer: the notes it cites; with no citation, only notes
 * that share most of the question's words (a note matched by one word of three is
 * noise next to the answer); for an answer that drew on no such note (a summary of
 * recent notes), all it read. "Not found" shows only the relevant ones, often none.
 */
export const sourcesToShow = (sources: NoteSource[], cited: number[], notFound: boolean): NoteSource[] => {
    if (!notFound && cited.length > 0) {
        const shown = cited
            .map((index) => sources.find((source) => source.index === index))
            .filter((source): source is NoteSource => !!source);
        if (shown.length > 0) return shown.sort((a, b) => a.index - b.index);
    }
    const relevant = sources.filter((source) => source.matched && source.coverage >= RELEVANT_COVERAGE);
    if (notFound || relevant.length > 0) return relevant;
    return sources.some((source) => source.matched) ? [] : sources;
};

/** Text streamed so far, without the start of a marker that is still being written. */
export const streamingAnswerPreview = (partial: string): string => {
    const text = (partial || '').replace(/^[`*_"'«»\s]+/, '');
    const head = text.toUpperCase().replace(' ', '_');
    if (!text || NOT_FOUND_MARKER.startsWith(head) || head.startsWith(NOT_FOUND_MARKER)) return '';
    return parseLocalAskAnswer(partial, { final: false }).text;
};

// Word starts of questions about a period, a summary, tasks or shopping: their answer
// may be in notes that share no word with the question, so recent notes are read.
const BROAD_PREFIXES = [
    // English
    'week', 'today', 'yesterday', 'tomorrow', 'month', 'recent', 'lately', 'latest', 'summar', 'overview', 'task',
    'todo', 'pending', 'unfinished', 'open', 'planned', 'agenda', 'buy', 'shop', 'grocer',
    // Russian
    'недел', 'сегодн', 'вчера', 'завтр', 'месяц', 'недавн', 'последн', 'итог', 'кратк', 'сводк', 'резюм', 'обзор',
    'задач', 'дела', 'заплан', 'открыт', 'несдел', 'незакр', 'куп', 'покуп', 'магазин',
    // German, Spanish, French, Portuguese
    'woche', 'heute', 'gestern', 'monat', 'zusammen', 'fasse', 'aufgabe', 'offen', 'geplant', 'einkauf', 'kaufen',
    'semana', 'hoy', 'ayer', 'resum', 'tarea', 'pendiente', 'planeé', 'compra',
    'semaine', 'aujourd', 'hier', 'mois', 'résum', 'tâche', 'prévu', 'acheter', 'courses',
    'hoje', 'ontem', 'tarefa', 'aberta', 'planejei',
    // Hindi, Arabic
    'हफ़्त', 'हफ्त', 'सप्ताह', 'सारांश', 'योजना', 'बाकी', 'काम',
    'الأسبوع', 'أسبوع', 'لخص', 'لخّص', 'ملخص', 'المهام', 'مهام', 'خطط',
];

/** A question about a period, a summary, open tasks or shopping rather than a fact. */
export const isBroadQuestion = (question: string): boolean =>
    tokenize(question).some((word) => BROAD_PREFIXES.some((prefix) => word.startsWith(prefix)));

// Scripts written without spaces: a whole clause is one "word", so the search cannot
// tell "no match" from "not split".
const UNSPACED_SCRIPT = /[぀-ヿ㐀-䶿一-鿿가-힯]/;

/** Whether "no word of the question is in any note" can be told reliably. */
export const canTellNoMatch = (question: string): boolean => {
    const terms = queryTerms(question);
    return terms.length > 0 && !terms.some((term) => UNSPACED_SCRIPT.test(term));
};

export type LocalAskPlan =
    | { kind: 'no-notes'; sources: NoteSource[] }
    // No word of the question is in any note: answer "not found" without the model.
    | { kind: 'not-found'; sources: NoteSource[] }
    | { kind: 'answer'; sources: NoteSource[] }
    // Open tasks listed from the notes, without the model.
    | { kind: 'tasks'; sources: NoteSource[]; tasks: OpenTask[] };

/**
 * The excerpts for the on-device model, or no model run at all. A narrow question
 * gets only notes that share a word with it (recent filler makes a small model answer
 * "from what there is"); a broad one, a period summary, or a question the search
 * cannot judge also gets recent notes.
 */
export const planLocalAsk = (
    notes: SearchableNote[],
    question: string,
    { recentOnly = false }: { recentOnly?: boolean } = {},
): LocalAskPlan => {
    const sources = buildNoteSources(notes, question, LOCAL_ASK_SOURCES);
    if (sources.length === 0) return { kind: 'no-notes', sources: [] };
    const openTasks = recentOnly ? null : planOpenTasks(notes, question);
    if (openTasks) return { kind: 'tasks', ...openTasks };
    const broad = recentOnly || isBroadQuestion(question);
    const matched = sources.filter((source) => source.matched);
    if (matched.length > 0) {
        // Matched notes come first, so their numbers stay 1..n.
        return { kind: 'answer', sources: broad ? sources : matched };
    }
    if (broad || !canTellNoMatch(question)) return { kind: 'answer', sources };
    return { kind: 'not-found', sources: [] };
};

/** The smallest model writes unreliable answers: it shows the found passages instead. */
export const usesFragmentsOnly = (modelKey: string | null | undefined): boolean => modelKey === 'qwen3.5-0.8b';

/** Short passages around the question's words, for the "found in your notes" view. */
export const askFragments = (
    sources: NoteSource[],
    question: string,
    maxChars = 280,
): { source: NoteSource; text: string }[] =>
    sources.map((source) => ({
        source,
        text: excerptForQuestion(source.excerpt.replace(/^… /, '').replace(/ …$/, ''), question, maxChars),
    }));

// ---------------------------------------------------------------------------
// The language of the question. A 2B model reading Russian notes under an English
// system prompt answered a Russian question in English; it follows an explicit
// "answer in Russian", best when said in Russian, at the end of the prompt.

export type AskLanguage = 'en' | 'ru' | 'de' | 'es' | 'fr' | 'pt' | 'ar' | 'hi' | 'ja' | 'zh' | 'ko';

export const LANGUAGE_NAMES: Record<AskLanguage, string> = {
    en: 'English', ru: 'Russian', de: 'German', es: 'Spanish', fr: 'French', pt: 'Portuguese',
    ar: 'Arabic', hi: 'Hindi', ja: 'Japanese', zh: 'Chinese', ko: 'Korean',
};

/** "Answer in X", in X: the last line of the prompt. */
const LANGUAGE_REMINDERS: Record<AskLanguage, string> = {
    en: 'Answer in English.',
    ru: 'Ответь на русском языке.',
    de: 'Antworte auf Deutsch.',
    es: 'Responde en español.',
    fr: 'Réponds en français.',
    pt: 'Responda em português.',
    ar: 'أجب باللغة العربية.',
    hi: 'हिंदी में जवाब दो।',
    ja: '日本語で答えてください。',
    zh: '请用中文回答。',
    ko: '한국어로 답하세요.',
};

// Frequent words that tell Latin-script languages apart in a short question.
const LATIN_MARKERS: [AskLanguage, RegExp, Set<string>][] = [
    ['de', /[äöüß]/, new Set(['ich', 'und', 'ist', 'sind', 'was', 'wann', 'wo', 'wer', 'wie', 'welche', 'welcher', 'welches', 'habe', 'hat', 'nicht', 'noch', 'meine', 'mein', 'der', 'die', 'das', 'den', 'dem', 'zu', 'mit', 'für', 'auf', 'ein', 'eine'])],
    ['es', /[ñ¿¡]/, new Set(['qué', 'que', 'cuál', 'cuáles', 'cuándo', 'dónde', 'quién', 'cómo', 'tengo', 'mis', 'los', 'las', 'del', 'está', 'están', 'siguen', 'para', 'por', 'una', 'el', 'en', 'es', 'y', 'mi'])],
    ['fr', /[çœ]|[àèù](?![a-z])/, new Set(['quel', 'quelle', 'quels', 'quelles', 'quand', 'où', 'qui', 'comment', 'je', 'mes', 'mon', 'ma', 'les', 'des', 'est', 'sont', 'restent', 'faire', 'pour', 'dans', 'avec', 'une', 'le', 'la', 'du', 'et', 'à'])],
    ['pt', /[ãõ]/, new Set(['quais', 'qual', 'quando', 'onde', 'quem', 'como', 'ainda', 'estão', 'está', 'minhas', 'meus', 'minha', 'meu', 'não', 'você', 'para', 'com', 'uma', 'os', 'as', 'do', 'da', 'em', 'e'])],
];

const ENGLISH_FREQUENT = new Set(['the', 'is', 'are', 'what', 'which', 'when', 'where', 'who', 'how', 'my', 'did', 'do', 'does', 'i', 'still', 'open', 'of', 'to', 'in', 'for']);

/** The language a question is written in, by its script and a few frequent words. */
export const questionLanguage = (question: string): AskLanguage => {
    const text = (question || '').toLowerCase();
    const count = (regex: RegExp) => (text.match(regex) || []).length;
    const counts: [AskLanguage, number][] = [
        ['ru', count(/[а-яё]/g)],
        ['ar', count(/[؀-ۿ]/g)],
        ['hi', count(/[ऀ-ॿ]/g)],
        ['ja', count(/[぀-ヿ]/g) * 3],
        ['zh', count(/[㐀-䶿一-鿿]/g)],
        ['ko', count(/[가-힯]/g)],
        ['en', count(/[a-zà-ÿ]/g)],
    ];
    // Kana means Japanese even when most characters are kanji.
    const [top, topCount] = counts.reduce((best, entry) => (entry[1] > best[1] ? entry : best));
    if (topCount === 0) return 'en';
    if (top !== 'en') return top === 'zh' && count(/[぀-ヿ]/g) > 0 ? 'ja' : top;
    const words = text.match(/[a-zà-ÿ]+/g) || [];
    let best: AskLanguage = 'en';
    let bestScore = 0;
    for (const [language, letters, frequent] of LATIN_MARKERS) {
        const score = words.filter((word) => frequent.has(word)).length + (letters.test(text) ? 2 : 0);
        if (score > bestScore) {
            best = language;
            bestScore = score;
        }
    }
    // English words such as "the", "is", "my" outvote a stray "es" or "do".
    const english = words.filter((word) => ENGLISH_FREQUENT.has(word)).length;
    return bestScore > english ? best : 'en';
};


/** The system prompt for a question in `language`. */
export const buildLocalAskSystemPrompt = (language: AskLanguage): string =>
    `${LOCAL_ASK_SYSTEM_PROMPT}\nThe question is in ${LANGUAGE_NAMES[language]}: write the whole answer in ${LANGUAGE_NAMES[language]}.`;

/** The user turn with the reply language spelled out in that language, last. */
export const buildLocalAskPromptFor = (question: string, sourcesText: string, language: AskLanguage): string =>
    `${buildLocalAskPrompt(question, sourcesText)}\n\n${LANGUAGE_REMINDERS[language]}`;

// ---------------------------------------------------------------------------
// Open tasks. "Which tasks are still open?" read by a 2B model came back in
// English with one task of two and no citations. Unchecked checklist items and
// notes that are a single task ("Call the bank by Friday") are read here, the
// answer is a list with a citation per item and needs no model.

// Word starts of a question about tasks ("unchecked" is not a task question).
const TASK_PREFIXES = [
    'task', 'todo', 'to-do', 'pending', 'unfinished', 'undone', 'outstanding',
    'задач', 'несдел', 'невыполн', 'незаверш', 'незакрыт', 'туду',
    'aufgabe', 'erledig', 'tarea', 'pendiente', 'tâche', 'tache', 'tarefa', 'pendente',
    'المهام', 'مهام', 'बाकी',
];
// Whole words: "дела" (to-dos), "сделать" (what is there to do).
const TASK_WORDS = new Set(['дела', 'дел', 'делам', 'сделать', 'доделать']);
const TASK_SUBSTRINGS = ['タスク', 'やること', '任务', '待办', '할 일'];

/** "What do I need to do today?" asks for them without the word, in the languages of the app. */
const WHAT_TO_DO = new RegExp([
    "\\bwhat(?:'s| is| do| should| must| have)?\\b[^?]*\\b(?:i|we)\\b[^?]*\\bto do\\b", '\\bwhat (?:should|must) (?:i|we) do\\b',
    '\\bwas (?:muss|soll|habe) ich\\b[^?]*(?:tun|machen)\\b', 'qué (?:tengo|debo|necesito)(?: que)? hacer',
    'que dois-je faire', 'je dois faire', '(?:tenho|preciso)(?: (?:que|de))? fazer',
    'क्या करना है', 'علي أن أفعل', 'يجب أن أفعل', 'しなければ|すべきこと', '要做什[么麼]|需要做什[么麼]',
].join('|'), 'i');

/** A question about open tasks or to-dos. */
export const isTaskQuestion = (question: string): boolean => {
    if (TASK_SUBSTRINGS.some((part) => (question || '').includes(part))) return true;
    if (/\bto-?dos?\b/i.test(question || '') || WHAT_TO_DO.test(question || '')) return true;
    return tokenize(question).some((word) => TASK_WORDS.has(word) || TASK_PREFIXES.some((prefix) => word.startsWith(prefix)));
};

// Words of a task question that say nothing about which tasks: "Which tasks are
// still open?" lists all of them, "Which launch tasks are open?" only the launch ones.
const TASK_FILLER_PREFIXES = [
    ...TASK_PREFIXES, ...BROAD_PREFIXES,
    'still', 'left', 'remain', 'done', 'finish', 'complet', 'need', 'yet', 'not', 'have', 'list', 'show', 'note',
    'сдела', 'остал', 'выполн', 'закрыт', 'открыт', 'сейчас', 'покажи', 'список', 'перечисл', 'мои', 'моих', 'надо', 'замет',
    'welche', 'sind', 'noch', 'habe', 'meine', 'qué', 'que', 'siguen', 'tengo', 'mis', 'están',
    'quelles', 'quels', 'restent', 'faire', 'sont', 'mes', 'quais', 'ainda', 'estão', 'abertas', 'minhas',
];

// The same, as whole words: these are too short to stand for every word they begin.
const TASK_FILLER_WORDS = new Set(['कौन', 'से', 'काम', 'अभी', 'हैं', 'मेरे', 'ما', 'التي', 'لم', 'تنجز', 'تُنجز', 'بعد']);

const topicWords = (question: string): string[] => tokenize(question).filter((word) => (
    queryTerms(word).length > 0
    && !TASK_WORDS.has(word)
    && !TASK_FILLER_WORDS.has(word)
    && !TASK_FILLER_PREFIXES.some((prefix) => word.startsWith(prefix))
));

const CHECKLIST_LINE = /^\s*(?:[-*+•]\s*)?(?:\[([ xX])\]|([☐□])|([☑☒✓✔]))\s+(.+?)\s*$/;
const TODO_LINE = /^\s*(?:[-*+•]\s*)?(?:todo|to do|to-do|туду)\s*[:—-]\s*(.+?)\s*$/i;

// The first word of a note that is a task in itself: an infinitive ("Позвонить",
// "Купить", "Не забыть") or an English imperative.
const RU_INFINITIVE = /^[а-яё]{3,}(?:ть|ти|чь)(?:ся|сь)?$/;
const EN_TASK_VERBS = new Set([
    'call', 'buy', 'pay', 'book', 'send', 'email', 'write', 'fix', 'finish', 'check', 'pick', 'order', 'renew',
    'schedule', 'return', 'clean', 'prepare', 'submit', 'cancel', 'reply', 'ask', 'get', 'take', 'bring', 'make',
    'update', 'review', 'remember', 'visit', 'print', 'sign', 'register', 'text', 'message', 'contact', 'install',
    'repair', 'replace', 'move', 'plan', 'read', 'watch', 'pack', 'file', 'collect', 'drop', 'organize',
]);

const isSingleTask = (line: string): boolean => {
    if (line.length > 140 || /[.!?].+[.!?]/.test(line)) return false;
    const words = tokenize(line);
    let first = words[0] || '';
    if ((first === 'не' || first === 'don') && words[1]) first = words[first === 'не' ? 1 : 2] || '';
    // "Новости", "Радость" end like infinitives.
    return (RU_INFINITIVE.test(first) && !/ост[ьи]$/.test(first)) || EN_TASK_VERBS.has(first);
};

/** Open tasks of a note: unchecked checklist items, "TODO:" lines, or the note itself when it is one task. */
export const openTasksOf = (note: SearchableNote): string[] => {
    const lines = (note.text || '').split('\n').map((line) => line.trim()).filter(Boolean);
    const open: string[] = [];
    let checklist = false;
    for (const line of lines) {
        const item = line.match(CHECKLIST_LINE);
        if (item) {
            checklist = true;
            if (item[1] === ' ' || item[2]) open.push(item[4]);
            continue;
        }
        const todo = line.match(TODO_LINE);
        if (todo) open.push(todo[1]);
    }
    if (checklist || open.length > 0) return open;
    // A one-line note ("Позвонить в банк до пятницы"; its title is the same line).
    const body = lines.length > 0 ? lines : [note.title.trim()].filter(Boolean);
    const single = body.length === 1 ? body[0].replace(/^[-*+•]\s+/, '') : '';
    return single && isSingleTask(single) ? [single] : [];
};

export interface OpenTask {
    text: string;
    /** The number of the source note. */
    source: number;
}

export const TASKS_LIMIT = { notes: 8, tasks: 20 };

/**
 * Open tasks for a task question, most recent notes first; with a topic ("launch
 * tasks") only from notes that mention it. Null when there are none to list: the
 * model then reads the notes as for any question.
 */
export const planOpenTasks = (
    notes: SearchableNote[],
    question: string,
): { sources: NoteSource[]; tasks: OpenTask[] } | null => {
    if (!isTaskQuestion(question)) return null;
    let withTasks = [...notes]
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
        .map((note) => ({ note, tasks: openTasksOf(note) }))
        .filter((entry) => entry.tasks.length > 0);
    if (withTasks.length === 0) return null;
    const topic = canTellNoMatch(question) ? topicWords(question) : [];
    if (topic.length > 0) {
        const ranked = rankNotesForQuestion(withTasks.map((entry) => entry.note), topic.join(' '), withTasks.length);
        const order = new Map(ranked.filter((entry) => entry.score > 0).map((entry, index) => [entry.id, index]));
        if (order.size === 0) return null;
        withTasks = withTasks
            .filter((entry) => order.has(entry.note.id))
            .sort((a, b) => (order.get(a.note.id) ?? 0) - (order.get(b.note.id) ?? 0));
    }
    const sources: NoteSource[] = [];
    const tasks: OpenTask[] = [];
    const seen = new Set<string>();
    for (const { note, tasks: open } of withTasks) {
        if (sources.length >= TASKS_LIMIT.notes || tasks.length >= TASKS_LIMIT.tasks) break;
        const index = sources.length + 1;
        let added = 0;
        for (const text of open) {
            const key = text.toLowerCase();
            if (seen.has(key) || tasks.length >= TASKS_LIMIT.tasks) continue;
            seen.add(key);
            tasks.push({ text, source: index });
            added += 1;
        }
        if (added === 0) continue;
        sources.push({ index, id: note.id, title: note.title, excerpt: open.join('\n'), matched: true, coverage: 1 });
    }
    return tasks.length > 0 ? { sources, tasks } : null;
};

/** The list answer: an intro line, then one task per line with its citation. */
export const formatOpenTasksAnswer = (intro: string, tasks: OpenTask[]): string =>
    [intro, '', ...tasks.map((task) => `- ${task.text} [${task.source}]`)].join('\n');

// ---------------------------------------------------------------------------
// Without AI (no model on the phone yet, a guest, a failed request): a plain search
// of the notes answers, so a question never ends in an error.

/** Word starts of a question about shopping; "bought", "купил" ask about the past. */
const SHOPPING_PREFIXES = [
    'shopping', 'grocer', 'покупк', 'покупок', 'закуп', 'einkauf', 'einkäuf', 'compra', 'achat', 'achet', 'शॉपिंग', 'खरीद', 'ख़रीद', 'تسوق', 'التسوق', 'مشتريات', 'المشتريات',
];
const BUY_WORDS = new Set(['buy', 'купить', 'докупить', 'покупать', 'kaufen', 'besorgen']);
/** Words that go with them and name no other subject. */
const SHOPPING_WORDS = new Set([...BUY_WORDS, 'courses', 'أشتري', 'اشتري', 'نشتري', 'شراء', 'store', 'магазин', 'магазине', 'supermarkt', 'list', 'список', 'liste', 'lista', 'today', 'сегодня', 'heute', 'hoy', 'hoje']);
const SHOPPING_ASKED = /(?:買|买)(?!った|っ|了|過|过)|購入|购物/;

/**
 * "What do I need to buy?" with nothing else in it. "…for the birthday" names a
 * subject: the words are searched for as usual.
 */
const isShoppingQuestion = (question: string): boolean => {
    if (SHOPPING_ASKED.test(question)) return true;
    if (/\bdid\b/i.test(question) || !namesShopping(question)
        && !tokenize(question).some((word) => SHOPPING_PREFIXES.some((prefix) => word.startsWith(prefix)) || BUY_WORDS.has(word) || /شتري/.test(word))) return false;
    return tokenize(question).every((word) => queryTerms(word).length === 0
        || SHOPPING_WORDS.has(word) || SHOPPING_PREFIXES.some((prefix) => word.startsWith(prefix)));
};

/** Notes with things to buy: open lists first, then notes named so, then those that say "buy this"; done lists last. */
const shoppingSources = (notes: SearchableNote[], question: string): NoteSource[] => {
    const rank = (note: SearchableNote): number => {
        const lines = (note.text || '').split('\n').map((line) => line.trim()).filter(Boolean);
        // The name of the note, or of a list in it: "Shopping list: milk, bread".
        const named = [note.title, ...lines.filter((line) => /^#{1,6}\s|[:：]/.test(line)).map((line) => line.split(/[:：]/)[0]), lines[0] ?? '']
            .some((name) => name.length <= 60 && !/[.!?]/.test(name) && namesShopping(name));
        const items = lines.map((line) => line.match(CHECKLIST_LINE)).filter((item) => !!item);
        const open = items.some((item) => item?.[1] === ' ' || item?.[2]);
        if (named) return items.length > 0 && !open ? 1 : open ? 4 : 3;
        // "Buy a cake", "надо купить подарок"; not an essay with "buy" somewhere in a sentence.
        return lines.some((line) => !/^[^\p{L}]*\[[xX]\]/u.test(line)
            && line.split(/[.!?]\s/).some((sentence) => namesShopping(sentence.trim().split(/\s+/).slice(0, 5).join(' ')))) ? 2 : 0;
    };
    return notes
        .map((note) => ({ note, rank: rank(note) }))
        .filter((entry) => entry.rank > 0)
        .sort((a, b) => b.rank - a.rank || (b.note.updatedAt || '').localeCompare(a.note.updatedAt || ''))
        .slice(0, PLAIN_SOURCES.limit)
        .map(({ note }, index) => ({
            index: index + 1,
            id: note.id,
            title: note.title,
            excerpt: excerptForQuestion(note.text, question, PLAIN_SOURCES.perNoteChars),
            matched: true,
            coverage: 1,
        }));
};

export type PlainAnswer =
    | { kind: 'no-notes'; sources: NoteSource[] }
    | { kind: 'not-found'; sources: NoteSource[] }
    | { kind: 'tasks'; sources: NoteSource[]; tasks: OpenTask[] }
    /** Notes that mention the question's words. */
    | { kind: 'matches'; sources: NoteSource[] }
    /** A question about a period, or one the search cannot judge: the latest notes, called that. */
    | { kind: 'recent'; sources: NoteSource[] };

const PLAIN_SOURCES = { limit: 8, perNoteChars: 900, totalChars: 7200 };

export const planPlainAnswer = (
    notes: SearchableNote[],
    question: string,
    { recentOnly = false }: { recentOnly?: boolean } = {},
): PlainAnswer => {
    // No question words: the notes come most recent first, from their beginning.
    const recent = (limit: number): PlainAnswer => {
        const sources = buildNoteSources(notes, '', { ...PLAIN_SOURCES, limit });
        return { kind: sources.length > 0 ? 'recent' : 'no-notes', sources };
    };
    if (recentOnly) return recent(PLAIN_SOURCES.limit);
    const openTasks = planOpenTasks(notes, question);
    if (openTasks) return { kind: 'tasks', ...openTasks };
    const asksShopping = isShoppingQuestion(question);
    const shopping = asksShopping ? shoppingSources(notes, question) : [];
    if (shopping.length > 0) return { kind: 'matches', sources: shopping };
    const sources = buildNoteSources(notes, question, PLAIN_SOURCES);
    if (sources.length === 0) return { kind: 'no-notes', sources };
    const matched = sources.filter((source) => source.matched);
    if (matched.length > 0) {
        // One word of three is noise next to notes that share most of the question.
        const close = matched.filter((source) => source.coverage >= RELEVANT_COVERAGE);
        return { kind: 'matches', sources: close.length > 0 ? close : matched };
    }
    if (!asksShopping && (isBroadQuestion(question) || !canTellNoMatch(question))) return recent(4);
    return { kind: 'not-found', sources: [] };
};

/** A found passage as people read it: no Markdown marks, and not the title said twice. */
export const readableFragment = (text: string, title = ''): string => {
    const clean = (text || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^[ \t]*(?:[-*+][ \t]+)?\[ \][ \t]*/gm, '☐ ')
        .replace(/^[ \t]*(?:[-*+][ \t]+)?\[[xX]\][ \t]*/gm, '☑ ')
        .replace(/^[ \t]*[-*+][ \t]+/gm, '• ')
        .replace(/^[ \t]*(?:#{1,6}|>)[ \t]+/gm, '')
        .replace(/\*\*|__|~~|`/g, '')
        .replace(/\n\s*\n+/g, '\n')
        .trim();
    const heading = title.trim();
    return heading && clean.startsWith(heading) ? clean.slice(heading.length).replace(/^[\s.:,]+/, '') : clean;
};
