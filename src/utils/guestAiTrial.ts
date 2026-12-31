/**
 * Cloud AI without an account: a few "Find tasks" / "Improve" answers before the
 * sign-in. The server counts them (GUEST_AI_CALLS of the gateway) and says how many
 * are left; the phone only remembers its last word, to know when to ask for the
 * sign-in and what to say. Pure (no React Native imports), so tests can load it.
 */
import { AccountRequiredError } from './sessionErrors';

/** What a guest may try; everything else in the cloud needs an account. */
export type GuestAiFeature = 'tasks' | 'improve';

export const isGuestAiFeature = (source: string): source is GuestAiFeature => source === 'tasks' || source === 'improve';

export type GuestAiTrial = {
    /** The guest it is about: another guest has its own tries. */
    userId: string;
    /** Tries left; null: this server does not offer them (an older one, or switched off). */
    left: number | null;
    /** The longest text for them. */
    maxChars: number | null;
};

/** `account`: no tries here (the sign-in as it always was); the others are the server's reasons. */
export type GuestAiRefusal = 'account' | 'exhausted' | 'paused' | 'text_too_long';

const countOf = (value: unknown): number | null =>
    (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

/** From the answer of /auth/anonymous. An older server names no tries. */
export const guestAiTrialOf = (profile: { user_id: string; guest_ai_calls_left?: unknown; guest_ai_max_chars?: unknown }): GuestAiTrial => ({
    userId: profile.user_id,
    left: countOf(profile.guest_ai_calls_left),
    maxChars: countOf(profile.guest_ai_max_chars) || null,
});

/** Whatever was stored (or nothing, or garbage). */
export const parseGuestAiTrial = (raw: string | null | undefined): GuestAiTrial | null => {
    try {
        const value = JSON.parse(raw || 'null');
        if (!value || typeof value !== 'object' || typeof value.userId !== 'string' || !value.userId) return null;
        return { userId: value.userId, left: countOf(value.left), maxChars: countOf(value.maxChars) || null };
    } catch {
        return null;
    }
};

/** Why the server refused a guest, by the body of its 401. */
export const guestAiRefusalOf = (body: unknown): GuestAiRefusal => {
    const code = (body as { code?: unknown } | null)?.code;
    if (code === 'guest_ai_exhausted') return 'exhausted';
    if (code === 'guest_ai_paused') return 'paused';
    if (code === 'guest_ai_text_too_long') return 'text_too_long';
    return 'account';
};

/** What is known after an answer (its header with the tries left; null: not sent). */
export const afterGuestAiAnswer = (trial: GuestAiTrial, header: string | null | undefined): GuestAiTrial => {
    const said = header && /^\d+$/.test(header.trim()) ? Number(header) : null;
    return { ...trial, left: said ?? (trial.left === null ? null : Math.max(0, trial.left - 1)) };
};

/** What is known after a refusal. `notOffered`: a plain "Authentication required", with no reason given. */
export const afterGuestAiRefusal = (trial: GuestAiTrial, refusal: GuestAiRefusal, notOffered: boolean): GuestAiTrial => {
    if (refusal === 'exhausted') return { ...trial, left: 0 };
    if (refusal === 'account' && notOffered) return { ...trial, left: null };
    return trial;
};

/**
 * Whether a try can start, or why not. `cloudAllowed`: false with Cloud AI switched
 * off or "Only on this device" on: then no text of a guest goes to the cloud, tries
 * or not, and the sign-in is offered as before.
 */
export const guestAiStart = (trial: GuestAiTrial | null, cloudAllowed: boolean, textLength = 0): GuestAiRefusal | null => {
    if (!cloudAllowed || !trial || trial.left === null) return 'account';
    if (trial.left <= 0) return 'exhausted';
    return trial.maxChars !== null && textLength > trial.maxChars ? 'text_too_long' : null;
};

/** A guest's request that needs the sign-in; callers that know no reasons see AccountRequiredError. */
export class GuestAiRefusedError extends AccountRequiredError {
    constructor(readonly reason: GuestAiRefusal, readonly maxChars: number | null = null) {
        super();
    }
}

/** The reason of a guest's refusal, when the error carries one. */
export const guestAiRefusedReason = (error: unknown): GuestAiRefusal | null => {
    const value = error as { name?: string; reason?: unknown } | null;
    if (value?.name !== 'AccountRequiredError' || typeof value.reason !== 'string') return null;
    return value.reason as GuestAiRefusal;
};
