/**
 * The "Sign in to use AI" prompt: when it is due, and how often it was shown.
 * Pure (no React Native imports), so tests can load it.
 *
 * The counts stay on the phone (services/aiSignInPromptCounts): no network, no
 * note text, no account data — only how many times the prompt came up, by the
 * place that raised it, to tell later which AI moments meet the sign-in wall.
 */

/** Where the prompt came from. */
export type SignInPromptSource = 'improve' | 'tasks' | 'ask' | 'meeting' | 'daily-summary';

export const SIGN_IN_PROMPT_SOURCES: readonly SignInPromptSource[] = ['improve', 'tasks', 'ask', 'meeting', 'daily-summary'];

const ON_DEVICE_PROVIDERS = new Set(['local', 'local_llm', 'local_whisper']);

export const isOnDeviceProvider = (provider: string | null | undefined): boolean =>
    !!provider && ON_DEVICE_PROVIDERS.has(provider);

/**
 * Whether an AI action must stop at the sign-in prompt instead of sending a
 * request the server can only refuse. A guest session needs one; so does no
 * session at all once the stored one has been read (the first seconds after
 * install, before the guest session exists): the request would fail with a
 * bare "Sign in to use Vaulto AI." and no way to sign in. While the stored
 * session is still being read, an account must not be stopped: the request
 * itself then finds out (api/sessionFetch offers the sign-in too).
 * A guest with an own AI key is stopped as before (unchanged behaviour).
 * `guestMayTry`: the guest still has tries without an account for this very
 * action (services/guestAiTrial).
 */
export const needsSignInForAI = (input: {
    provider: string | null | undefined;
    isGuest: boolean;
    isAuthenticated: boolean;
    authLoading: boolean;
    guestMayTry?: boolean;
}): boolean => {
    if (isOnDeviceProvider(input.provider)) return false;
    if (input.isGuest) return !(input.guestMayTry && input.provider === 'vaulto_ai');
    // An own AI key (OpenAI-compatible) needs no session of ours.
    if (input.provider && input.provider !== 'vaulto_ai') return false;
    return !input.authLoading && !input.isAuthenticated;
};

export type SignInPromptCounts = {
    /** Shows by source. */
    bySource: Partial<Record<SignInPromptSource, number>>;
    /** Local day (YYYY-MM-DD) of the first and the latest show. */
    firstDay: string | null;
    lastDay: string | null;
};

export const EMPTY_SIGN_IN_PROMPT_COUNTS: SignInPromptCounts = { bySource: {}, firstDay: null, lastDay: null };

const isSource = (value: string): value is SignInPromptSource =>
    (SIGN_IN_PROMPT_SOURCES as readonly string[]).includes(value);

const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

/** Whatever was stored (or nothing, or garbage) read back as counts. */
export const parseSignInPromptCounts = (raw: string | null | undefined): SignInPromptCounts => {
    let value: any;
    try {
        value = JSON.parse(raw || 'null');
    } catch {
        return EMPTY_SIGN_IN_PROMPT_COUNTS;
    }
    if (!value || typeof value !== 'object') return EMPTY_SIGN_IN_PROMPT_COUNTS;
    const bySource: SignInPromptCounts['bySource'] = {};
    if (value.bySource && typeof value.bySource === 'object') {
        for (const [key, count] of Object.entries(value.bySource)) {
            if (isSource(key) && typeof count === 'number' && Number.isFinite(count) && count > 0) {
                bySource[key] = Math.floor(count);
            }
        }
    }
    return {
        bySource,
        firstDay: isDay(value.firstDay) ? value.firstDay : null,
        lastDay: isDay(value.lastDay) ? value.lastDay : null,
    };
};

const pad = (value: number) => String(value).padStart(2, '0');
const localDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** One more show from this source. */
export const countSignInPrompt = (counts: SignInPromptCounts, source: SignInPromptSource, now: Date): SignInPromptCounts => {
    const day = localDay(now);
    return {
        bySource: { ...counts.bySource, [source]: (counts.bySource[source] || 0) + 1 },
        firstDay: counts.firstDay || day,
        lastDay: day,
    };
};

export const totalSignInPrompts = (counts: SignInPromptCounts): number =>
    Object.values(counts.bySource).reduce((sum, count) => sum + (count || 0), 0);
