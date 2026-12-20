import axios from 'axios';
import { AUTH_API_URL } from '../utils/env';
import { storage } from '../utils/storage';
import { createFreshTokenGetter } from '../utils/tokenExpiry';
import { installRequestDeadline } from '../utils/requestDeadline';

/**
 * The one place that rotates the refresh token. Refresh tokens are single-use, so
 * the gateway client, the auth client and the transcription upload must share a
 * single in-flight refresh: two parallel refreshes with the same token make the
 * second one fail and sign the user out.
 */
export type RefreshResult =
    | { kind: 'success'; accessToken: string; refreshToken: string }
    | { kind: 'invalid_refresh' }
    | { kind: 'transient_failure' };

let inFlight: Promise<RefreshResult> | null = null;
const REFRESH_TIMEOUT_MS = 15000;
// Its own instance: the timeout must also hold while the call waits in the native queue.
const refreshHttp = installRequestDeadline(axios.create());

const isInvalidRefreshStatus = (status?: number): boolean =>
    status === 400 || status === 401 || status === 403;

/**
 * The session as it is stored now, for a refresh whose answer arrived after a
 * sign-out or a sign-in to another account: the waiting request goes on with
 * the current session, and nobody is signed out.
 */
const currentSession = async (): Promise<RefreshResult> => {
    const storedToken = await storage.getRefreshToken();
    const storedAccess = await storage.getToken();
    return storedToken && storedAccess
        ? { kind: 'success', accessToken: storedAccess, refreshToken: storedToken }
        : { kind: 'transient_failure' };
};

const attempt = async (): Promise<RefreshResult> => {
    const sentToken = await storage.getRefreshToken();
    if (!sentToken) {
        return { kind: 'invalid_refresh' };
    }
    const sentAccess = await storage.getToken();
    try {
        // Bounded: launch checks and requests wait on it, and a stalled network
        // must end in a transient failure, not a hang.
        const response = await refreshHttp.post(`${AUTH_API_URL}/auth/refresh`, { refresh_token: sentToken }, { timeout: REFRESH_TIMEOUT_MS });
        const { access_token, refresh_token } = response.data ?? {};
        if (!access_token || !refresh_token) {
            return { kind: 'transient_failure' };
        }
        // Compare-and-set: only the session the request was made for may be
        // updated. A sign-out or another sign-in while it was in flight wins
        // (sign-in writes the two tokens one after the other, so both are compared).
        if ((await storage.getRefreshToken()) !== sentToken || (await storage.getToken()) !== sentAccess) {
            return currentSession();
        }
        await storage.setToken(access_token);
        await storage.setRefreshToken(refresh_token);
        return { kind: 'success', accessToken: access_token, refreshToken: refresh_token };
    } catch (error) {
        if (axios.isAxiosError(error) && isInvalidRefreshStatus(error.response?.status)) {
            // Rejected — unless the stored token changed meanwhile (a sign-in or a
            // rotation finished elsewhere): then the session is fine, keep it.
            if ((await storage.getRefreshToken()) !== sentToken) {
                const current = await currentSession();
                if (current.kind === 'success') return current;
            }
            return { kind: 'invalid_refresh' };
        }
        // Offline, timeout, 5xx: never a reason to sign out.
        return { kind: 'transient_failure' };
    }
};

export const refreshSession = (): Promise<RefreshResult> => {
    if (!inFlight) {
        inFlight = attempt().finally(() => {
            inFlight = null;
        });
    }
    return inFlight;
};

/**
 * The shared refresh, waited for at most `maxWaitMs` (the timeout of the request
 * that is waiting on it: a launch check must not sit out a stalled renewal on
 * top of its own budget). Past that the request gives up as on a transient
 * failure, the session stays, and the renewal goes on in the background.
 */
export const refreshSessionWithin = (maxWaitMs?: number): Promise<RefreshResult> => {
    const refresh = refreshSession();
    if (!maxWaitMs || maxWaitMs <= 0) return refresh;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const giveUp = new Promise<RefreshResult>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'transient_failure' }), maxWaitMs);
    });
    return Promise.race([refresh, giveUp]).finally(() => clearTimeout(timer));
};

/** Renew this long before expiry when the app comes back to the front. */
export const RESUME_REFRESH_MARGIN_MS = 2 * 60_000;
/** Renew this long before expiry right before a request goes out. */
export const REQUEST_REFRESH_MARGIN_MS = 60_000;

/**
 * A guest's new access token (same device key, same guest), or null when the
 * session is not a guest's or the renewal failed. One renewal at a time for all
 * callers (api/guestSession). Never throws.
 */
export const renewGuestToken = async (): Promise<string | null> => {
    try {
        const { renewGuestSession } = await import('./guestSession');
        return await renewGuestSession();
    } catch (error) {
        console.warn('[tokenRefresh] Guest token renewal failed', error);
        return null;
    }
};

/**
 * The access token to send, renewed first when it is about to expire: through
 * the shared refresh for an account, by signing the guest in again for a guest
 * (whose token lived 30 minutes and has no refresh token). Failures get the
 * current token: the 401 path stays in charge of everything else.
 */
export const freshAccessToken = createFreshTokenGetter({
    getToken: () => storage.getToken(),
    getRefreshToken: () => storage.getRefreshToken(),
    refresh: async () => {
        const result = await refreshSession();
        return result.kind === 'success' ? { kind: 'success', accessToken: result.accessToken } : result;
    },
    renewGuest: renewGuestToken,
});
