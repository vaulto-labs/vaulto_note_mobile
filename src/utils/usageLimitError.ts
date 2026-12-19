/**
 * Whether a failed transcription or AI request was refused for a usage limit,
 * so the limit sheet (LimitModal, opened by onLimitReached) answers it and the
 * screen shows no error dialog of its own.
 *
 * A bare "403" in the text is not enough: the gateway answers 403 for other
 * reasons too (a guest asking for something that needs an account, a missing
 * consent), and a custom AI server answers 403 for a wrong key. Those are
 * ordinary errors with their own words. Kept free of app imports so tests can
 * load it.
 */

/** The gateway's 403 reasons (`meta.reason`) that mean a used-up allowance. */
export const USAGE_LIMIT_REASONS = [
    'transcription_exhausted',
    'llm_tokens_exhausted',
    'guest_budget_exhausted',
    'guest_unverified',
] as const;

/**
 * Texts that only ever stand for a limit refusal: the app's own error for a 403
 * of a limit ("Usage limit reached", see TranscriptionService and
 * aiLimitState.UsageLimitError) and the gateway's messages for those reasons.
 */
const USAGE_LIMIT_TEXTS = [
    'usage limit reached',
    'token limit exceeded',
    'trial limit exceeded',
    'not enough transcription minutes',
    'trial prompt usage limit',
    'free transcription without an account is paused',
];

const messageOf = (error: unknown): string => {
    if (typeof error === 'string') return error;
    const message = (error as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? message : '';
};

export const isUsageLimitError = (error: unknown): boolean => {
    if ((error as { name?: unknown } | null)?.name === 'UsageLimitError') return true;
    const reason = (error as { reason?: unknown } | null)?.reason;
    if (typeof reason === 'string' && (USAGE_LIMIT_REASONS as readonly string[]).includes(reason)) return true;
    const raw = messageOf(error).toLowerCase();
    if (!raw) return false;
    return USAGE_LIMIT_REASONS.some((code) => raw.includes(code))
        || USAGE_LIMIT_TEXTS.some((text) => raw.includes(text));
};
