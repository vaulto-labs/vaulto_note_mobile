export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

export const normalizeOpenAIBaseUrl = (value?: string | null): string => {
    const trimmed = (value || '').trim();
    if (!trimmed) return DEFAULT_OPENAI_BASE_URL;
    return trimmed.replace(/\/+$/, '');
};

export const buildOpenAICompatibleUrl = (baseUrl: string, path: string): string => {
    const normalizedBase = normalizeOpenAIBaseUrl(baseUrl);
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${normalizedBase}${normalizedPath}`;
};

/**
 * Form fields naming the speech model of a custom provider.
 *
 * OpenAI shuts whisper-1 down on 2027-02-26; its successor takes a list of
 * expected languages instead of the single `language`, as ISO 639-1 codes, and
 * refuses the whole request over a code it does not know (Hawaiian). Every
 * other server keeps the name the Whisper API is known by.
 */
export const speechModelFields = (baseUrl: string, language?: string | null): Array<[string, string]> => {
    const isOpenAI = /^https?:\/\/api\.openai\.com(?=[/:]|$)/i.test(normalizeOpenAIBaseUrl(baseUrl));
    if (!isOpenAI) {
        return [['model', 'whisper-1'], ...(language ? [['language', language] as [string, string]] : [])];
    }
    const code = language === 'jw' ? 'jv' : language || '';
    return [['model', 'gpt-transcribe'], ...(code.length === 2 ? [['languages[]', code] as [string, string]] : [])];
};

/** Kept in sync with the model the backend uses for the same job. */
export const DEFAULT_OPENAI_CHAT_MODEL = 'gpt-5.4-mini';

/**
 * Reasoning models reject an explicit temperature with a 400.
 * Matched by family prefix so a newer model does not silently start failing.
 */
export const modelSupportsTemperature = (model?: string | null): boolean => {
    const normalized = (model || '').trim().toLowerCase();
    if (!normalized) return true;
    return !(
        normalized.startsWith('gpt-5') ||
        normalized.startsWith('o1') ||
        normalized.startsWith('o3') ||
        normalized.startsWith('o4')
    );
};

