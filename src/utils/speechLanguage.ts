/**
 * Which language the phone's live recognizer should listen in, and when its
 * words can be trusted as the request without waiting for Whisper.
 *
 * The phone's recognizer needs the language up front; Whisper finds it by ear.
 * So the app remembers what Whisper confirmed the person actually speaks:
 * live text starts in that language, and once the same language was confirmed
 * a few times in a row, the live words are sent at once. Someone who switches
 * between languages keeps getting Whisper's text, which is never in the wrong
 * language. On Android 14+ the recognizer itself detects and switches the
 * language, and its confident detection is trusted too.
 */

/** Confirmed languages remembered, most recent last. */
export const HEARD_HISTORY_SIZE = 5;
/** This many confirmations in a row of the same language make the live words trusted. */
export const TRUSTED_STREAK = 3;
/** Android's "confident" level (0.8) or above. */
const CONFIDENT_DETECTION = 0.8;
/** Stands for "Whisper heard something else, language unknown": breaks the streak. */
export const OTHER_LANGUAGE = '?';

// Whisper names languages in English when it does not give the code.
const WHISPER_NAMES: Record<string, string> = {
    english: 'en', russian: 'ru', ukrainian: 'uk', german: 'de', french: 'fr', spanish: 'es',
    portuguese: 'pt', italian: 'it', japanese: 'ja', chinese: 'zh', arabic: 'ar', hindi: 'hi',
    korean: 'ko', turkish: 'tr', polish: 'pl', dutch: 'nl', hebrew: 'he', belarusian: 'be',
    kazakh: 'kk', georgian: 'ka', armenian: 'hy', uzbek: 'uz', serbian: 'sr', czech: 'cs',
};
const ALIASES: Record<string, string> = { cmn: 'zh', iw: 'he', in: 'id', nb: 'no', nn: 'no', fil: 'tl' };

/** A language as a bare lower-case code: 'ru-RU', 'ru_RU', 'Russian' and 'ru' are all 'ru'. */
export const languageCode = (value: string | null | undefined): string => {
    const raw = (value || '').trim().toLowerCase();
    if (!raw) return '';
    if (WHISPER_NAMES[raw]) return WHISPER_NAMES[raw];
    const base = raw.split(/[-_]/)[0];
    return ALIASES[base] ?? base;
};

/** The person's candidate languages: the phone's languages, in order, without duplicates. */
export const speakerLanguages = (phoneLocales: string[]): string[] => {
    const out: string[] = [];
    for (const tag of phoneLocales) {
        const code = languageCode(tag);
        if (code && !out.includes(code)) out.push(code);
    }
    return out;
};

export const rememberHeard = (history: string[], language: string): string[] =>
    [...history, languageCode(language) || OTHER_LANGUAGE].slice(-HEARD_HISTORY_SIZE);

/**
 * The language the live recognizer starts in: the one chosen in settings,
 * else the one last confirmed by ear, else the phone's first language.
 */
export const pickLiveLanguage = (setting: string, phoneLocales: string[], history: string[]): string => {
    if (setting && setting !== 'auto') return setting;
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i] !== OTHER_LANGUAGE) return history[i];
    }
    return speakerLanguages(phoneLocales)[0] ?? 'auto';
};

export type LiveTrustInput = {
    /** The app setting: 'auto' or a language the person chose. */
    setting: string;
    /** The language the live text was recognized in (a code). */
    liveLanguage: string;
    history: string[];
    /** What the recognizer itself detected (Android 14+), if anything. */
    detected?: { language: string; confidence: number } | null;
};

/** Whether the live words are in the right language and can be sent as they are. */
export const canTrustLiveText = ({ setting, liveLanguage, history, detected }: LiveTrustInput): boolean => {
    const live = languageCode(liveLanguage);
    if (!live || live === 'auto') return false;
    // The person told the app which language they speak.
    if (setting && setting !== 'auto') return true;
    // The recognizer heard it and is sure (it already switched to that language).
    if (detected && detected.confidence >= CONFIDENT_DETECTION && languageCode(detected.language) === live) return true;
    // Whisper confirmed this language the last few times in a row.
    if (history.length < TRUSTED_STREAK) return false;
    return history.slice(-TRUSTED_STREAK).every((code) => code === live);
};

// Languages by script, most common first: the first one the person has wins.
const CYRILLIC = ['ru', 'uk', 'be', 'kk', 'bg', 'sr', 'mk'];
const LATIN = ['en', 'de', 'fr', 'es', 'pt', 'it', 'pl', 'nl', 'tr', 'cs', 'uz', 'tl', 'id', 'no', 'sv', 'fi', 'da', 'ro'];

/**
 * The language a transcript is written in, judged by its script and the
 * person's languages (Whisper does not always say which language it heard).
 * Empty when the text gives no clue.
 */
export const languageFromText = (text: string, candidates: string[]): string => {
    const counts = { cyrillic: 0, latin: 0, arabic: 0, devanagari: 0, kana: 0, han: 0, hangul: 0 };
    for (const ch of text) {
        if (/\p{Script=Cyrillic}/u.test(ch)) counts.cyrillic++;
        else if (/\p{Script=Latin}/u.test(ch)) counts.latin++;
        else if (/\p{Script=Arabic}/u.test(ch)) counts.arabic++;
        else if (/\p{Script=Devanagari}/u.test(ch)) counts.devanagari++;
        else if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) counts.kana++;
        else if (/\p{Script=Han}/u.test(ch)) counts.han++;
        else if (/\p{Script=Hangul}/u.test(ch)) counts.hangul++;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (total < 3) return '';
    const [script, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    // Mixed text ("скинь deadline"): the main script must clearly lead.
    if (count / total < 0.6) return '';
    const known = candidates.map(languageCode);
    const pick = (family: string[], fallback: string) => known.find((code) => family.includes(code)) ?? fallback;
    switch (script) {
        case 'cyrillic': return pick(CYRILLIC, 'ru');
        case 'latin': return pick(LATIN, 'en');
        case 'arabic': return 'ar';
        case 'devanagari': return 'hi';
        case 'kana': return 'ja';
        case 'han': return known.includes('ja') && !known.includes('zh') ? 'ja' : 'zh';
        case 'hangul': return 'ko';
        default: return '';
    }
};

/** What a finished transcript says about the spoken language: Whisper's own word first, else the script. */
export const heardLanguageOf = (text: string, reported: string | null | undefined, candidates: string[]): string =>
    languageCode(reported) || languageFromText(text, candidates);

// Letters only some Latin- or Cyrillic-script languages use.
const MARKS: Array<[RegExp, string[]]> = [
    [/[ąęłńśźż]/i, ['pl']],
    [/[ěřů]/i, ['cs']],
    [/[čšž]/i, ['cs', 'sk', 'sl', 'hr', 'bs', 'sr', 'lt', 'lv']],
    [/[ľĺŕ]/i, ['sk']],
    [/[äöüß]/i, ['de', 'sv', 'fi', 'tr', 'et', 'hu']],
    [/[çèêëîïôûœ]/i, ['fr', 'pt', 'ca', 'tr']],
    [/[ñ¿¡]/i, ['es']],
    [/[ãõ]/i, ['pt']],
    [/[ğış]/i, ['tr']],
    [/[ăâșțţş]/i, ['ro']],
    [/[åæø]/i, ['da', 'no', 'sv']],
    [/[őű]/i, ['hu']],
    [/[іїєґ]/i, ['uk']],
    [/[ў]/i, ['be']],
];
/**
 * The least share of a text's letters that telltale letters take when the text
 * really is in their language (German umlauts ~2%, Polish and Czech marks more).
 * A count alone is not enough: a five-minute French recording that names
 * "Müller" twice is still French, and asking for it again costs a whole upload.
 */
const MARKS_MIN_SHARE = 0.005;
const SLAVIC = new Set([...CYRILLIC, 'pl', 'cs', 'sk', 'sl', 'hr', 'bs']);

const mainScript = (text: string): 'cyrillic' | 'latin' | 'other' | '' => {
    let cyrillic = 0, latin = 0, other = 0;
    for (const ch of text) {
        if (/\p{Script=Cyrillic}/u.test(ch)) cyrillic++;
        else if (/\p{Script=Latin}/u.test(ch)) latin++;
        else if (/\p{L}/u.test(ch)) other++;
    }
    const total = cyrillic + latin + other;
    if (total < 6) return '';
    if (cyrillic / total >= 0.6) return 'cyrillic';
    if (latin / total >= 0.6) return 'latin';
    return other / total >= 0.6 ? 'other' : '';
};

/**
 * A transcript in a language this person does not speak: auto-detection
 * misheard (Russian came back as Polish or Czech). Judged by the script and
 * the letters only certain languages use. False when unsure.
 */
export const misheardLanguage = (text: string, known: string[]): string => {
    const codes = new Set(known.map(languageCode).filter((code) => code && code !== OTHER_LANGUAGE));
    if (!codes.size) return '';
    const script = mainScript(text);
    if (!script) return '';
    if (script === 'other') {
        const language = languageFromText(text, []);
        return language && !codes.has(language) ? language : '';
    }
    // A borrowed word ("naïve", "café") is not a language: the telltale letters
    // must come up at least twice, and more often the longer the text is.
    const letterCount = text.match(/\p{L}/gu)?.length ?? 0;
    const needed = Math.max(2, Math.ceil(letterCount * MARKS_MIN_SHARE));
    for (const [letters, languages] of MARKS) {
        const count = text.match(new RegExp(letters.source, 'gi'))?.length ?? 0;
        if (count >= needed && !languages.some((code) => codes.has(code))) return languages[0];
    }
    return '';
};

/** The person's language to ask for after a mishearing: a Slavic one for Slavic-sounding text, else the latest heard. */
export const retryLanguage = (misheard: string, known: string[], history: string[]): string => {
    const codes = known.map(languageCode).filter((code) => code && code !== OTHER_LANGUAGE);
    if (SLAVIC.has(misheard)) {
        const slavic = [...history].reverse().concat(codes).find((code) => SLAVIC.has(code) && code !== misheard);
        if (slavic) return slavic;
    }
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i] !== OTHER_LANGUAGE && history[i] !== misheard) return history[i];
    }
    return codes.find((code) => code !== misheard) ?? '';
};

/**
 * The languages this person speaks: the phone's, plus any heard at least twice
 * (one stray mishearing does not make Czech one of them).
 */
export const knownLanguages = (phoneLocales: string[], history: string[]): string[] => {
    const counts = new Map<string, number>();
    history.forEach((code) => counts.set(code, (counts.get(code) ?? 0) + 1));
    const heard = [...counts].filter(([code, count]) => code !== OTHER_LANGUAGE && count >= 2).map(([code]) => code);
    return [...new Set([...speakerLanguages(phoneLocales), ...heard])];
};
