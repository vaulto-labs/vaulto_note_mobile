/**
 * A guest has no refresh token: its 30-minute access token is renewed by
 * signing in anonymously again with the same device key, which the server
 * answers with the same guest (its notes and free minutes) and a new token.
 * One renewal at a time for the whole app, and after a failure none for a
 * while, so a refused or offline renewal never turns into a loop of sign-ins.
 * Pure (the app wires storage and the sign-in in api/guestSession.ts), so
 * tests can load it.
 */
export type GuestSignInAnswer = { access_token?: string | null; user_id?: string | null } | null | undefined;

export type GuestRenewalDeps = {
    /** The session is a guest's (anonymous profile, no refresh token). */
    isGuest: () => Promise<boolean>;
    /** The guest the app holds now (its profile id). */
    currentUserId: () => Promise<string | null>;
    /** POST /auth/anonymous with this device's key. */
    signInAgain: () => Promise<GuestSignInAnswer>;
    saveToken: (accessToken: string) => Promise<void>;
    /**
     * The server answered with another user (the device was not known any
     * more): not swapped behind the app's back; the full guest-session path
     * takes over (it moves the local notes as well).
     */
    onOtherUser?: () => Promise<void> | void;
    now?: () => number;
    retryAfterMs?: number;
};

export const GUEST_RENEWAL_RETRY_AFTER_MS = 30_000;

export const createGuestRenewal = (deps: GuestRenewalDeps) => {
    const now = deps.now ?? (() => Date.now());
    const retryAfterMs = deps.retryAfterMs ?? GUEST_RENEWAL_RETRY_AFTER_MS;
    let pending: Promise<string | null> | null = null;
    let lastFailedAt = -Infinity;

    const attempt = async (): Promise<string | null> => {
        try {
            if (!(await deps.isGuest())) return null;
            const answer = await deps.signInAgain();
            const accessToken = answer?.access_token;
            if (!accessToken) {
                lastFailedAt = now();
                return null;
            }
            // Signed in to an account meanwhile: that session wins, nothing is written.
            if (!(await deps.isGuest())) return null;
            const known = await deps.currentUserId();
            if (known && answer?.user_id && answer.user_id !== known) {
                lastFailedAt = now();
                await deps.onOtherUser?.();
                return null;
            }
            await deps.saveToken(accessToken);
            return accessToken;
        } catch {
            // Offline, 429, a server error: the caller goes on as before.
            lastFailedAt = now();
            return null;
        }
    };

    /** The new access token, or null when it is not a guest or the renewal failed. */
    return (): Promise<string | null> => {
        if (pending) return pending;
        if (now() - lastFailedAt < retryAfterMs) return Promise.resolve(null);
        pending = attempt().finally(() => { pending = null; });
        return pending;
    };
};
