/**
 * Whisper was trained on subtitled video, so on silence or noise it tends to
 * "hear" the credits and sign-offs of those subtitles. These lines are dropped
 * from transcripts (on-device and cloud); real speech that only contains them is rare.
 */
const HALLUCINATION_PATTERNS: RegExp[] = [
    /продолжение следует\.*/gi,
    /субтитр\S*\s+(?:сделал|создавал|делал|подготовил)\S*\s+\S+/gi,
    // By the name only: "Добавил субтитры к видео" is real speech.
    /(?:\S+\s+субтитры\s+)?dima\s?torzok[.!]*/gi,
    /редактор субтитров[^.!?]*[.!?]?/gi,
    /корректор\s+[А-ЯЁA-Z]\.\s*\S+/g,
    /спасибо за (?:просмотр|внимание)[.!]*/gi,
    /подписывайтесь на (?:канал|наш канал)[^.!?]*[.!?]?/gi,
    /thanks? (?:you )?for watching[.!]*/gi,
    /subtitles? by [^.!?]*[.!?]?/gi,
    /(?:please )?subscribe to (?:my|our|the) channel[.!]*/gi,
    /\[(?:music|музыка|silence|тишина|blank_audio)\]/gi,
    // Sound captions Whisper adds on non-speech: "[Birds chirping]", "[Смех]", "(звук двигателя)".
    /^\s*[[(][^\])\n]{1,40}[\])]\s*$/gm,
    /\((?:music|музыка)\)/gi,
];

/** A phrase of 2+ words said 3+ times in a row, or one word 4+ times. */
const MIN_PHRASE_REPEATS = 3;
const MIN_WORD_REPEATS = 4;
const MAX_PHRASE_WORDS = 12;

const wordKey = (token: string) => token.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}']/gu, '');

/**
 * Whisper sometimes gets stuck in a decoding loop and writes the same phrase
 * over and over ("и потом мы пошли. и потом мы пошли. и потом мы пошли. ...")
 * until the window ends. People do repeat themselves, but not a whole phrase
 * three times running, so such a run keeps only its first copy.
 */
export const collapseRepeatedPhrases = (text: string): string => {
    const tokens = (text || '').split(/\s+/).filter(Boolean);
    if (tokens.length < MIN_WORD_REPEATS) return text || '';
    const keys = tokens.map(wordKey);
    const out: string[] = [];
    let collapsed = false;
    let i = 0;
    while (i < tokens.length) {
        let skipped = false;
        // Shortest unit first: "и и и и" is one word four times, not "и и" twice.
        for (let size = 1; size <= Math.min(MAX_PHRASE_WORDS, Math.floor((tokens.length - i) / 2)); size++) {
            const unit = keys.slice(i, i + size);
            if (unit.some((key) => !key)) continue;
            let repeats = 1;
            while (i + (repeats + 1) * size <= tokens.length
                && unit.every((key, k) => keys[i + repeats * size + k] === key)) {
                repeats++;
            }
            if (repeats >= (size === 1 ? MIN_WORD_REPEATS : MIN_PHRASE_REPEATS)) {
                out.push(...tokens.slice(i, i + size));
                i += repeats * size;
                skipped = collapsed = true;
                break;
            }
        }
        if (!skipped) {
            out.push(tokens[i]);
            i++;
        }
    }
    // Untouched text keeps its own spacing and line breaks.
    return collapsed ? out.join(' ') : text;
};

export const stripWhisperHallucinations = (text: string): string => {
    let result = text || '';
    for (const pattern of HALLUCINATION_PATTERNS) {
        result = result.replace(pattern, ' ');
    }
    result = collapseRepeatedPhrases(result);
    return result.replace(/\s{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').trim();
};

// Device locale codes that Whisper names differently.
const WHISPER_LANGUAGE_ALIASES: Record<string, string> = { nb: 'no', nn: 'no', iw: 'he', fil: 'tl' };

/** Whisper language codes for the user's device languages, in order, without duplicates. */
export const toWhisperLanguages = (codes: (string | null | undefined)[]): string[] => {
    const out: string[] = [];
    for (const code of codes) {
        const base = (code || '').toLowerCase().split(/[-_]/)[0];
        const whisper = WHISPER_LANGUAGE_ALIASES[base] || base;
        if (whisper && !out.includes(whisper)) out.push(whisper);
    }
    return out;
};

/**
 * With "auto", Whisper guesses the language from the first seconds. Small models
 * guess wrong on short or mixed phrases (Russian with English product names came
 * out as Ukrainian: "з клієнтом"). When the guess is none of the user's languages
 * or English, the clip is worth one more pass in their main language. Forcing a
 * language up front is worse: English speech decoded as Russian turns to mush.
 * Returns the language for that second pass, or null to keep the result.
 */
export const pickRetryLanguage = (detected: string | null | undefined, userLanguages: string[]): string | null => {
    if (!detected || !userLanguages.length) return null;
    const expected = new Set([...userLanguages, 'en']);
    if (expected.has(detected)) return null;
    return userLanguages.find((code) => code !== 'en') ?? null;
};

/**
 * "My words": names and terms the user wants spelled right ("Vaulto, Кубернетес,
 * Анна Ковальчук"). They go to Whisper as its initial prompt, which biases the
 * decoder towards those spellings. Whisper reads at most ~224 prompt tokens and
 * keeps the end, so the list is capped well below that.
 */
export const VOCABULARY_MAX_CHARS = 400;
const VOCABULARY_MAX_TERM_CHARS = 60;

const termKey = (term: string) => term.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

export interface VocabularyCheck {
    /** What is kept: fits in VOCABULARY_MAX_CHARS. */
    terms: string[];
    /** Terms past the limit, in the order typed: they are not saved. */
    dropped: string[];
    /** Length of the whole list joined with ", ", dropped terms included (the counter in Settings). */
    length: number;
}

/**
 * Terms from what the user typed: split on commas, semicolons and new lines, trimmed,
 * without duplicates or empties. The list is kept in order up to the first term that
 * does not fit; that term and every one after it are `dropped`, so Settings can name
 * them before saving instead of losing them silently.
 */
export const checkVocabulary = (raw: string | null | undefined): VocabularyCheck => {
    const terms: string[] = [];
    const dropped: string[] = [];
    const seen = new Set<string>();
    let length = 0;
    for (const part of (raw || '').split(/[,;\n\r，、；]+/)) {
        const term = part
            .replace(/\s+/g, ' ')
            .trim()
            // "Анна Ковальчук." or "- Vaulto": list punctuation is not part of the word.
            .replace(/^[\s\-–—•*.]+|[\s.!?:]+$/g, '')
            .slice(0, VOCABULARY_MAX_TERM_CHARS)
            .trim();
        const key = termKey(term);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        // Joined with ", ": each term after the first costs two more characters.
        length += term.length + (seen.size > 1 ? 2 : 0);
        if (!dropped.length && length <= VOCABULARY_MAX_CHARS) terms.push(term);
        else dropped.push(term);
    }
    return { terms, dropped, length };
};

/** The terms that fit (see `checkVocabulary`). */
export const normalizeVocabulary = (raw: string | null | undefined): string[] => checkVocabulary(raw).terms;

/** The text stored and shown in Settings. */
export const formatVocabulary = (terms: string[]): string => terms.join(', ');

/** The initial prompt for Whisper ("Vaulto, Кубернетес, Анна Ковальчук."), or '' when there are no words. */
export const vocabularyPrompt = (terms: string[]): string => (terms.length ? `${terms.join(', ')}.` : '');

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termPattern = (term: string) => term
    .split(' ')
    .map((word) => escapeRegExp(word).replace(/[её]/gi, '[её]'))
    .join('\\s+');
const SEPARATOR = '[\\s,;.:!?\\-–—]*';

/**
 * On silence or noise, Whisper given a prompt tends to read the prompt back:
 * the note comes out as "Vaulto, Кубернетес, Анна Ковальчук." with nothing said.
 * A transcript equal to the prompt is empty; the whole list read back in order
 * is dropped wherever it appears; a transcript that is nothing but two or more
 * of the words is empty too. One word on its own stays when the list is longer:
 * "Анна Ковальчук" can be a real note.
 */
export const stripPromptEcho = (text: string, terms: string[]): string => {
    const source = text || '';
    if (!terms.length || !source.trim()) return source;
    const bare = (value: string) => termKey(value.replace(/[^\p{L}\p{N}]+/gu, ' '));
    if (bare(source) === bare(terms.join(' '))) return '';
    if (terms.length < 2) return source;
    const edge = (body: string) => `(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`;
    const whole = new RegExp(`${edge(terms.map(termPattern).join(SEPARATOR))}[.!?]?`, 'giu');
    const result = source.replace(whole, ' ');
    // Longest first, so "Анна Ковальчук" is not taken as "Анна" alone.
    const any = new RegExp(edge([...terms].sort((a, b) => b.length - a.length).map(termPattern).join('|')), 'giu');
    const hits = result.match(any)?.length ?? 0;
    if (hits >= 2 && !/[\p{L}\p{N}]/u.test(result.replace(any, ' '))) return '';
    if (result === source) return source;
    return result.replace(/\s{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').replace(/^[\s.,;:!?]+/, '').trim();
};
