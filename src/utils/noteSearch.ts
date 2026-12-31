/**
 * On-device retrieval for "Ask your notes". Notes are end-to-end encrypted, so the
 * server cannot index them; ranking happens here and only the few best matches are
 * sent to the model as context. Deliberately dependency-free and language-agnostic:
 * a crude prefix stem copes with Russian/European inflection well enough.
 */
import { crossLanguageForms, matchesForm, TermForm } from './crossLanguageTerms';

export interface SearchableNote {
    id: string;
    title: string;
    text: string;
    updatedAt?: string;
}

export interface RankedNote {
    id: string;
    score: number;
    /** The share of the question's words found in the note, 0..1. */
    coverage: number;
}

export interface NoteSource {
    index: number;
    id: string;
    title: string;
    excerpt: string;
    /** False for a note added only because it is recent: no word of the question is in it. */
    matched: boolean;
    /** The share of the question's words found in the note, 0..1. */
    coverage: number;
}

// Letters and digits of the scripts the app ships in (no \p{…}: Hermes support is not assumed).
const WORD_REGEX = /[0-9A-Za-zÀ-ɏͰ-ϿЀ-ӿ֐-׿؀-ۿऀ-ॿ぀-ヿ㐀-䶿一-鿿가-힯]+/g;

const STOPWORDS = new Set([
    'the', 'and', 'for', 'what', 'when', 'where', 'who', 'how', 'did', 'does', 'was', 'were', 'are', 'about',
    'with', 'from', 'that', 'this', 'have', 'has', 'had', 'you', 'your', 'my', 'me', 'can', 'will', 'which', 'any', 'all',
    'should', 'would', 'could', 'there', 'they', 'them', 'their', 'then', 'than', 'into', 'its', 'our', 'been', 'some',
    'что', 'как', 'где', 'когда', 'кто', 'это', 'для', 'про', 'или', 'мне', 'меня', 'мой', 'мои', 'моих', 'был', 'была',
    'были', 'есть', 'все', 'всё', 'какие', 'какой', 'какая', 'там', 'уже', 'еще', 'ещё', 'надо', 'нужно', 'мы', 'вы',
    'этот', 'эта', 'эти', 'этой', 'этом', 'этого', 'этих', 'чтобы', 'если', 'будет', 'быть', 'тоже', 'также', 'моя',
    'мою', 'моей', 'мое', 'моё', 'она', 'они', 'оно', 'него', 'нее', 'неё', 'них', 'нас', 'вас', 'чем', 'тут',
    'why', 'whom', 'whose', 'кого', 'кому', 'чего', 'чему', 'какую', 'какое', 'каких', 'каким', 'каком', 'почему', 'зачем',
    // What a question is made of, not what it is about: "What do I need to buy?" found an
    // essay with "need" in it. Left out where the word means something in another
    // language here: "war", "hat", "sin", "son", "pour", "comment".
    'need', 'want', 'wants', 'show', 'find', 'tell', 'give', 'please', 'know', 'note', 'notes', 'got', 'get', 'let',
    'just', 'also', 'must', 'still', 'say', 'said', 'says', 'write', 'wrote', 'written', 'mention', 'mentioned', 'many', 'much', 'she', 'his', 'her',
    'нужен', 'нужна', 'нужны', 'необходимо', 'хочу', 'хотел', 'хотела', 'хотим', 'покажи', 'показать', 'найди', 'найти', 'скажи', 'расскажи',
    'подскажи', 'дай', 'пожалуйста', 'можно', 'могу', 'должен', 'должна', 'должны', 'заметка', 'заметки', 'заметках', 'заметке', 'заметок',
    'писал', 'писала', 'написал', 'написала', 'записал', 'записала', 'написано', 'записано', 'знаю', 'сколько', 'который', 'которые', 'которая',
    'куда', 'откуда', 'мной', 'себе', 'себя', 'при', 'так', 'вот', 'его', 'том', 'тот',
    'wann', 'wer', 'wie', 'welche', 'welcher', 'welches', 'welchen', 'ich', 'wir', 'habe', 'hast', 'haben', 'ist', 'sind', 'mein', 'meine', 'meinen',
    'meiner', 'meinem', 'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einer', 'und', 'oder', 'für', 'mit', 'von', 'vom', 'über',
    'auf', 'aus', 'bei', 'zum', 'zur', 'noch', 'nicht', 'muss', 'müssen', 'soll', 'sollte', 'brauche', 'brauchen', 'möchte', 'zeig', 'zeige', 'finde',
    'sag', 'gib', 'gibt', 'bitte', 'notiz', 'notizen', 'geschrieben', 'warum', 'wieviel', 'viel', 'viele', 'tun', 'machen',
    'qué', 'que', 'cuál', 'cuáles', 'cuándo', 'cuando', 'dónde', 'donde', 'quién', 'quien', 'cómo', 'como', 'cuánto', 'cuánta', 'cuántos', 'cuántas',
    'por', 'para', 'con', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'del', 'mis', 'sobre', 'tengo', 'tiene', 'hay', 'está', 'están', 'estoy', 'necesito',
    'quiero', 'debo', 'muestra', 'muéstrame', 'dime', 'busca', 'encuentra', 'favor', 'nota', 'notas', 'escribí', 'hacer', 'esta', 'este', 'esto', 'eso', 'más', 'muy',
    'quoi', 'quel', 'quelle', 'quels', 'quelles', 'quand', 'qui', 'pourquoi', 'combien', 'est', 'sont', 'sur', 'dans', 'avec', 'les', 'des', 'une', 'mes', 'mon',
    'dois', 'faut', 'besoin', 'veux', 'voudrais', 'montre', 'trouve', 'dis', 'donne', 'moi', 'nous', 'vous', 'elle', 'ils', 'cette', 'ces', 'écrit', 'faire', 'tout', 'tous',
    'quais', 'qual', 'quando', 'onde', 'quem', 'quanto', 'quantos', 'com', 'sem', 'uma', 'dos', 'das', 'nos', 'nas', 'meu', 'minha', 'meus', 'minhas', 'tenho', 'preciso',
    'quero', 'devo', 'mostre', 'encontre', 'diga', 'estão', 'são', 'não', 'isso', 'esse', 'essa', 'anotações', 'fazer', 'escrevi',
    'ماذا', 'متى', 'أين', 'هل', 'كيف', 'كم', 'لماذا', 'أنا', 'على', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'التي', 'الذي', 'أريد', 'أحتاج', 'يجب', 'علي', 'كان', 'هناك', 'أرني', 'ملاحظاتي',
    'क्या', 'कब', 'कहाँ', 'कहां', 'कैसे', 'कितना', 'कितने', 'क्यों', 'मैं', 'मुझे', 'मेरा', 'मेरी', 'मेरे', 'हैं', 'है', 'था', 'थी', 'थे', 'का', 'की', 'के', 'को', 'में', 'और', 'चाहिए', 'करना', 'दिखाओ', 'बताओ', 'नोट', 'नोट्स', 'लिए',
]);

// Two-letter words that carry no meaning in a question. Other two-letter words
// are kept: abbreviations such as "ИИ", "PR", "UI" or "ДР" are often the whole point.
const SHORT_STOPWORDS = new Set([
    'на', 'по', 'не', 'ни', 'за', 'до', 'из', 'от', 'ну', 'же', 'ли', 'бы', 'то', 'он', 'мы', 'вы', 'ты', 'во', 'со',
    'ко', 'об', 'их', 'им', 'ей', 'ее', 'уж', 'да', 'но', 'ок',
    'is', 'in', 'on', 'at', 'to', 'of', 'do', 'it', 'be', 'an', 'or', 'if', 'so', 'up', 'by', 'me', 'my', 'we', 'us',
    'am', 'as', 'no', 'he', 'go', 'oh', 'ok',
    'el', 'la', 'en', 'de', 'un', 'es', 'le', 'se', 'lo', 'yo', 'tu', 'mi', 'du', 'et', 'je', 'ce', 'ne', 'au', 'da', 'em', 'um', 'ou', 'où', 'qu', 'zu', 'wo',
    'من', 'في', 'ما', 'لي', 'أن', 'لم',
]);

const STEM_LENGTH = 5;

const stem = (word: string): string => (word.length > STEM_LENGTH + 1 ? word.slice(0, STEM_LENGTH) : word);

// Endings a short word may change ("Маша"/"Маше", "банк"/"банке", "Грузия"/"Грузии",
// "plan"/"plans"). Words longer than STEM_LENGTH + 1 are cut by `stem` instead.
const SHORT_WORD_ENDINGS = new Set([
    'ами', 'ями', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими',
    'ий', 'ый', 'ой', 'ей', 'ом', 'ем', 'ам', 'ям', 'ах', 'ях', 'ую', 'юю', 'ая', 'яя', 'ое', 'ые', 'ие',
    'ов', 'ев', 'ии', 'ия', 'ию',
    'а', 'я', 'ы', 'и', 'у', 'ю', 'е', 'о', 'ь', 'й',
]);

const wordBase = (word: string): string => {
    if (word.length < 3 || /\d/.test(word)) return word;
    // English: only a plural "s" ("plans" -> "plan"). Cutting "es" made "notes"
    // match "not" and "times" match "Tim"; "bus", "gas", "class" stay whole.
    if (/[a-z]$/.test(word)) return word.length >= 4 && /[^s]s$/.test(word) ? word.slice(0, -1) : word;
    for (let size = 3; size >= 1; size -= 1) {
        if (word.length - size >= 2 && SHORT_WORD_ENDINGS.has(word.slice(-size))) return word.slice(0, -size);
    }
    return word;
};

export const tokenize = (text: string): string[] =>
    // Arabic punctuation sits inside the Arabic letter range: "السفر؟" is the word "السفر".
    ((text || '').toLowerCase().replace(/ё/g, 'е').replace(/[،؛؟۔]/g, ' ').match(WORD_REGEX) || []);

interface QueryTerm {
    term: string;
    // Numbers and two-letter words match whole words only: "3" is not "30", "PR" not "project".
    exact: boolean;
    // A short word also matches its other endings (null for words cut by `stem`).
    base: string | null;
    // A Cyrillic word spelled in Latin letters: "Кате" finds "Kate", "менторы" finds
    // "mentor" in a note written in English (null when there is none).
    latin: string | null;
    // The same concept in other words and languages: "стоматолога" also finds
    // "dentist", "appointment" finds "приём" (see crossLanguageTerms).
    forms: TermForm[];
}

const CYRILLIC_TO_LATIN: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm',
    н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
    щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

// Short words are left alone: "кот" spelled "kot" would only find noise, and
// "день" spelled "den" found "dentist" (a birthday question got the dentist note).
const latinSpelling = (term: string): string | null => {
    if (term.length < 4 || !/^[а-я]+$/.test(term)) return null;
    const latin = term.split('').map((letter) => CYRILLIC_TO_LATIN[letter] ?? '').join('');
    return latin.length >= 4 ? latin : null;
};

const parseQuery = (question: string): QueryTerm[] => {
    const terms = new Map<string, QueryTerm>();
    for (const word of tokenize(question)) {
        const hasDigit = /\d/.test(word);
        if (!hasDigit && (word.length < 2 || STOPWORDS.has(word) || SHORT_STOPWORDS.has(word))) continue;
        const term = stem(word);
        if (terms.has(term)) continue;
        const exact = hasDigit || word.length <= 2;
        terms.set(term, {
            term,
            exact,
            base: exact || term !== word ? null : wordBase(word),
            latin: exact ? null : latinSpelling(term),
            forms: exact ? [] : crossLanguageForms(word, wordBase),
        });
    }
    return Array.from(terms.values());
};

export const queryTerms = (question: string): string[] => parseQuery(question).map((entry) => entry.term);

const tokenMatches = (token: string, term: QueryTerm): boolean => {
    if (term.exact) return token === term.term;
    if (token.startsWith(term.term)) return true;
    if (term.latin !== null && token.startsWith(term.latin)) return true;
    // The cheap prefix check first: most words of a note share nothing with the question.
    if (term.base !== null && token.startsWith(term.base) && wordBase(token) === term.base) return true;
    for (let index = 0; index < term.forms.length; index += 1) {
        if (matchesForm(token, term.forms[index], wordBase)) return true;
    }
    return false;
};

const NO_MATCH: number[] = [];

/** Indexes of the query terms a word matches. */
const termMatcher = (terms: QueryTerm[]): ((token: string) => number[]) => (token) => {
    let matched = NO_MATCH;
    for (let index = 0; index < terms.length; index += 1) {
        if (tokenMatches(token, terms[index])) matched = matched === NO_MATCH ? [index] : [...matched, index];
    }
    return matched;
};

/**
 * Notes ordered by relevance to the question, then the most recent others up to
 * `limit`, so broad questions ("what did I do this week?") still get context.
 */
export const rankNotesForQuestion = (notes: SearchableNote[], question: string, limit = 6): RankedNote[] => {
    const terms = parseQuery(question);
    const byRecency = [...notes].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    if (terms.length === 0) {
        return byRecency.slice(0, limit).map((note) => ({ id: note.id, score: 0, coverage: 0 }));
    }
    const recencyRank = new Map(byRecency.map((note, index) => [note.id, index]));
    const matches = termMatcher(terms);
    const scored = notes.map((note) => {
        const inTitle = new Array<boolean>(terms.length).fill(false);
        const bodyHitCounts = new Array<number>(terms.length).fill(0);
        for (const token of tokenize(note.title)) {
            const found = matches(token);
            for (let i = 0; i < found.length; i += 1) inTitle[found[i]] = true;
        }
        for (const token of tokenize(note.text)) {
            const found = matches(token);
            for (let i = 0; i < found.length; i += 1) bodyHitCounts[found[i]] += 1;
        }
        let score = 0;
        let matchedTerms = 0;
        for (let index = 0; index < terms.length; index += 1) {
            const bodyHits = Math.min(bodyHitCounts[index], 4);
            if (!inTitle[index] && bodyHits === 0) continue;
            matchedTerms += 1;
            // Repeats add little: a long note that says one word forty times must
            // not outrank a short one that answers the whole question.
            score += (inTitle[index] ? 3 : 0) + (bodyHits > 0 ? 1 + (bodyHits - 1) / 3 : 0);
        }
        // Covering more of the question matters more than repeating one word,
        // even in the title: "Budget log" with "budget" on every line must not
        // beat a short note with the Lisbon trip budget.
        const coverage = matchedTerms / terms.length;
        score *= (1 + coverage) ** 2;
        return { id: note.id, score, coverage };
    });
    const matched = scored
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || (recencyRank.get(a.id) ?? 0) - (recencyRank.get(b.id) ?? 0));
    // Word matching misses notes that answer without sharing a word (a grocery list
    // for "what should I buy?"), so free slots go to the most recent other notes.
    const matchedIds = new Set(matched.map((entry) => entry.id));
    const fill = byRecency
        .filter((note) => !matchedIds.has(note.id))
        .map((note) => ({ id: note.id, score: 0, coverage: 0 }));
    return [...matched, ...fill].slice(0, limit);
};

/**
 * The part of a note that covers most of the question, so long notes still
 * contribute the relevant bit (a meeting log mentions "budget" in every item,
 * the decision is in the summary at the end).
 */
export const excerptForQuestion = (text: string, question: string, maxChars = 1500): string => {
    const clean = (text || '').replace(/\s+\n/g, '\n').trim();
    if (clean.length <= maxChars) return clean;
    const lower = clean.toLowerCase().replace(/ё/g, 'е');
    const terms = parseQuery(question);
    const hits: { at: number; term: number }[] = [];
    if (lower.length === clean.length && terms.length > 0) {
        const matches = termMatcher(terms);
        const words = new RegExp(WORD_REGEX.source, 'g');
        let found: RegExpExecArray | null;
        while ((found = words.exec(lower)) && hits.length < 2000) {
            for (const term of matches(found[0])) hits.push({ at: found.index, term });
        }
    }
    const lead = Math.floor(maxChars / 4);
    let start = 0;
    let best = -1;
    // Windows start a little before each match; the one covering the most
    // different words wins (the earliest on a tie). Hits are in text order, so
    // both window edges only move forward.
    const inWindow = new Array<number>(terms.length).fill(0);
    let covered = 0;
    let head = 0;
    let tail = 0;
    for (const anchor of hits) {
        const from = Math.max(0, anchor.at - lead);
        const to = from + maxChars - 20;
        for (; head < hits.length && hits[head].at < to; head += 1) {
            if (inWindow[hits[head].term]++ === 0) covered += 1;
        }
        for (; tail < head && hits[tail].at < from; tail += 1) {
            if (--inWindow[hits[tail].term] === 0) covered -= 1;
        }
        if (covered > best) {
            best = covered;
            start = from;
        }
    }
    const slice = clean.slice(start, start + maxChars);
    return `${start > 0 ? '… ' : ''}${slice}${start + maxChars < clean.length ? ' …' : ''}`;
};

/** Numbered sources within a total character budget (the model's context). */
export const buildNoteSources = (
    notes: SearchableNote[],
    question: string,
    { limit = 6, perNoteChars = 1500, totalChars = 7000 }: { limit?: number; perNoteChars?: number; totalChars?: number } = {},
): NoteSource[] => {
    const byId = new Map(notes.map((note) => [note.id, note]));
    const sources: NoteSource[] = [];
    const seen = new Set<string>();
    let used = 0;
    for (const ranked of rankNotesForQuestion(notes, question, limit)) {
        const note = byId.get(ranked.id);
        if (!note) continue;
        const budget = Math.min(perNoteChars, totalChars - used);
        if (budget < 200) break;
        const excerpt = excerptForQuestion(note.text, question, budget);
        // A note may be just a title ("Call the bank about the card").
        if (!excerpt && !note.title.trim()) continue;
        // Copies of one note (a sync conflict, a note pasted twice) would only take up room.
        const key = `${note.title.trim().toLowerCase()}\n${excerpt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sources.push({ index: sources.length + 1, id: note.id, title: note.title, excerpt, matched: ranked.score > 0, coverage: ranked.coverage });
        used += excerpt.length;
    }
    return sources;
};

export const formatSourcesForModel = (sources: NoteSource[]): string =>
    sources.map((source) => `[${source.index}] ${source.title || 'Untitled'}\n${source.excerpt}`).join('\n\n---\n\n');

const SUPERSCRIPT_DIGITS = ['⁰', '¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'];
const toSuperscript = (value: number): string =>
    String(value).split('').map((digit) => SUPERSCRIPT_DIGITS[Number(digit)] ?? digit).join('');

// "[1]", "[1, 2]", "[1-3]", "[^1]", "[Note 2]", "【1】" - but not a Markdown link "[1](…)".
const CITATION_REGEX = /[ \t]*[\[【［]\s*(?:\^|(?:note|source|excerpt|заметка|источник)\s*)?(\d{1,3}(?:\s*[,;–-]\s*\d{1,3})*)\s*[\]】］](?!\()/gi;
// What a line left with only citation numbers may still hold: a "Sources:" label.
const CITATION_LABEL_ONLY = /^[ \t]*(?:[-*>][ \t]+)?(?:\*{0,2}(?:sources?|notes?|refs?|references?|источники?|заметки|fuentes?|quellen?|fontes?)\*{0,2}[ \t]*:?)?[ \t]*$/i;
const SUPERSCRIPT_RUN = /[⁰¹²³⁴⁵⁶⁷⁸⁹,.;\s]+/g;

const citedNumbers = (group: string): number[] => {
    const numbers: number[] = [];
    for (const part of group.split(/\s*[,;]\s*/)) {
        const range = part.match(/^(\d+)\s*[–-]\s*(\d+)$/);
        if (range) {
            const from = Number(range[1]);
            const to = Number(range[2]);
            for (let n = from; n <= to && n - from < 20; n += 1) numbers.push(n);
        } else if (/^\d+$/.test(part)) {
            numbers.push(Number(part));
        }
    }
    return numbers;
};

/**
 * The model cites excerpts as "[1]"; printed as is (and on-device models also
 * write "[Note 1]", "【1】" or numbers that match no excerpt) they read as stray
 * brackets. Valid citations become superscript numbers matching the source
 * chips under the answer, the rest are dropped. `cited` lists the excerpts the
 * answer refers to, in order of first use.
 */
export const renderAnswerCitations = (answer: string, sourceCount: number): { text: string; cited: number[] } => {
    const cited: number[] = [];
    const lines: string[] = [];
    for (const line of (answer || '').split('\n')) {
        let hadCitation = false;
        // "[1][2]" must not read as "¹²" (twelve).
        let lastEnd = -1;
        let lastRendered = '';
        const rendered = line.replace(CITATION_REGEX, (match: string, group: string, offset: number) => {
            hadCitation = true;
            const valid = Array.from(new Set(citedNumbers(group).filter((n) => n >= 1 && n <= sourceCount)));
            valid.forEach((n) => { if (!cited.includes(n)) cited.push(n); });
            const out = valid.map(toSuperscript).join(',');
            if (lastEnd !== offset) lastRendered = '';
            const joined = out && lastRendered ? `,${out}` : out;
            if (out) lastRendered = out;
            lastEnd = offset + match.length;
            return joined;
        });
        // "Sources: [1], [2]" on its own line repeats the chips below the answer.
        if (hadCitation && CITATION_LABEL_ONLY.test(rendered.replace(SUPERSCRIPT_RUN, ' '))) continue;
        lines.push(rendered);
    }
    const text = lines.join('\n')
        // "milk¹ ." -> "milk¹."
        .replace(/([⁰¹²³⁴⁵⁶⁷⁸⁹])[ \t]+([.,;:!?)])/g, '$1$2')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return { text, cited };
};

const normalizeForMatch = (text: string): string => (text || '').toLowerCase().replace(/ё/g, 'е');

// Inflectional endings a list-search word may lose, longest first. Only a real
// ending is cut: cutting any two letters made "annazz" find "Anna" (P3-13).
const LIST_SEARCH_ENDINGS = [
    // Russian (nouns, adjectives, verbs)
    'ями', 'ами', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ость', 'ться', 'тся',
    'ах', 'ях', 'ам', 'ям', 'ом', 'ем', 'ой', 'ей', 'ий', 'ый', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ую', 'юю', 'ов', 'ев',
    'ть', 'ет', 'ит', 'ют', 'ут', 'ат', 'ят',
    'а', 'я', 'ы', 'и', 'у', 'ю', 'е', 'о', 'ь',
    // English and other Latin-script plurals and verb forms
    'ings', 'ing', 'ies', 'es', 'ed', 's',
];
const MIN_LIST_STEM = 4;

const listSearchStem = (word: string): string => {
    if (word.length < 6) return word;
    for (const ending of LIST_SEARCH_ENDINGS) {
        if (word.endsWith(ending) && word.length - ending.length >= MIN_LIST_STEM) {
            return word.slice(0, -ending.length);
        }
    }
    return word;
};

/**
 * Query words the list search looks for. A long word loses an inflectional
 * ending so other forms still match ("запуска" finds "запуск", "meetings"
 * finds "meeting"); a word without one is looked for whole.
 */
export const listSearchTerms = (query: string): string[] =>
    Array.from(new Set(tokenize(query).map(listSearchStem)));

/**
 * Text cut into plain and matching pieces, for highlighting the search words in
 * results. Case and ё/е do not matter; the pieces join back to the text.
 */
export const splitSearchHighlights = (text: string, terms: string[]): { text: string; match: boolean }[] => {
    const source = text || '';
    const wanted = terms.filter((term) => term.length > 0);
    if (!source || wanted.length === 0) return [{ text: source, match: false }];
    const lower = normalizeForMatch(source);
    // Lower-casing can change a string's length (rare scripts): no highlight then.
    if (lower.length !== source.length) return [{ text: source, match: false }];
    const marks = new Array<boolean>(source.length).fill(false);
    for (const term of wanted) {
        let from = 0;
        for (;;) {
            const at = lower.indexOf(term, from);
            if (at < 0) break;
            for (let index = at; index < at + term.length; index += 1) marks[index] = true;
            from = at + term.length;
        }
    }
    const pieces: { text: string; match: boolean }[] = [];
    for (let index = 0; index < source.length; index += 1) {
        const last = pieces[pieces.length - 1];
        if (last && last.match === marks[index]) last.text += source[index];
        else pieces.push({ text: source[index], match: marks[index] });
    }
    return pieces;
};

/**
 * The list search: every query word must occur somewhere in the note (title, text,
 * versions), in any order. Runs over decrypted plain text, never markup.
 */
export const matchesListQuery = (haystack: string, terms: string[]): boolean => {
    if (terms.length === 0) return true;
    const text = normalizeForMatch(haystack);
    return terms.every((term) => text.includes(term));
};

/**
 * The line a search word was found on, cut around the first match, for a note
 * card whose visible lines do not show it ("…ask Anna about the invoice…").
 * Null when nothing matches or the visible text already shows a match.
 */
export const searchSnippet = (
    text: string,
    terms: string[],
    visibleText: string,
    { before = 28, maxChars = 110 }: { before?: number; maxChars?: number } = {},
): string | null => {
    const wanted = terms.filter((term) => term.length > 0);
    if (!text || wanted.length === 0) return null;
    const visible = normalizeForMatch(visibleText);
    if (wanted.some((term) => visible.includes(term))) return null;
    const lower = normalizeForMatch(text);
    if (lower.length !== text.length) return null;
    let at = -1;
    for (const term of wanted) {
        const index = lower.indexOf(term);
        if (index >= 0 && (at < 0 || index < at)) at = index;
    }
    if (at < 0) return null;
    const lineStart = text.lastIndexOf('\n', at) + 1;
    const nextBreak = text.indexOf('\n', at);
    const lineEnd = nextBreak < 0 ? text.length : nextBreak;
    let start = Math.max(lineStart, at - before);
    if (start > lineStart) {
        // Start on a word, not in the middle of one.
        const space = text.indexOf(' ', start);
        if (space >= 0 && space < at) start = space + 1;
    }
    let end = Math.min(lineEnd, start + maxChars);
    if (end < lineEnd) {
        const space = text.lastIndexOf(' ', end);
        if (space > at) end = space;
    }
    const body = text.slice(start, end).trim();
    if (!body) return null;
    return `${start > lineStart ? '…' : ''}${body}${end < lineEnd ? '…' : ''}`;
};
