import { freshAccessToken, refreshSession, renewGuestToken, REQUEST_REFRESH_MARGIN_MS } from './tokenRefresh';
import { storage } from '../utils/storage';
import { onUnauthorized } from '../utils/authEvents';
import { createSessionFetch } from '../utils/sessionRetry';
import { isAccountRequiredResponse } from '../utils/sessionErrors';

type SessionListener = () => void;
const sessionExpiredListeners = new Set<SessionListener>();
let lastAnnouncedAt = 0;

/** Fires when a request found the session gone for good (the user must sign in again). */
export const onSessionExpired = (listener: SessionListener): (() => void) => {
    sessionExpiredListeners.add(listener);
    return () => { sessionExpiredListeners.delete(listener); };
};

const announceSessionExpired = async () => {
    const now = Date.now();
    // Parallel requests refused together are one event, not a stack of dialogs.
    if (now - lastAnnouncedAt < 3000) return;
    lastAnnouncedAt = now;
    await storage.removeToken();
    await storage.removeRefreshToken();
    onUnauthorized.emit();
    sessionExpiredListeners.forEach((listener) => {
        try { listener(); } catch (error) { console.warn('[sessionFetch] listener failed', error); }
    });
};

const accountRequiredListeners = new Set<SessionListener>();
let lastAccountPromptAt = 0;

/** Fires when a guest asked for something that needs an account (cloud AI). */
export const onAccountRequired = (listener: SessionListener): (() => void) => {
    accountRequiredListeners.add(listener);
    return () => { accountRequiredListeners.delete(listener); };
};

const announceAccountRequired = () => {
    const now = Date.now();
    if (now - lastAccountPromptAt < 3000) return;
    // A parallel request that found the session just ended (its tokens removed):
    // the "session expired" dialog already offers the sign-in.
    if (now - lastAnnouncedAt < 3000) return;
    lastAccountPromptAt = now;
    // The session stays: the guest keeps their notes and free minutes.
    accountRequiredListeners.forEach((listener) => {
        try { listener(); } catch (error) { console.warn('[sessionFetch] listener failed', error); }
    });
};

/** A guest session: anonymous profile and no refresh token (accounts always have one). */
const isGuestSession = async (): Promise<boolean> => {
    if (await storage.getRefreshToken()) return false;
    const profile = await storage.getUserProfile();
    return profile?.provider === 'anonymous';
};

/**
 * A plain fetch() has no timeout at all on React Native (OkHttp is set up with
 * none): on a dead network (Wi-Fi up, packets dropped) it hangs for minutes and
 * holds one of the few connections to our server that requests share. A caller
 * that passes its own signal decides for itself; the rest give up after this,
 * which is well past any AI answer the server gives (it is not used for audio).
 */
export const SESSION_FETCH_TIMEOUT_MS = 120_000;

const fetchWithDefaultTimeout = async (url: string, init: RequestInit): Promise<Response> => {
    if (init.signal) return fetch(url, init);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SESSION_FETCH_TIMEOUT_MS);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
};

/**
 * fetch() to our own API (the AI endpoints) with the session handling of the
 * axios clients: an expired access token is renewed silently (a guest's by
 * signing the same guest in again) and the request sent once more; a session
 * that cannot be renewed throws SessionExpiredError.
 */
export const fetchWithSession = createSessionFetch<Response>({
    getToken: () => freshAccessToken(REQUEST_REFRESH_MARGIN_MS),
    refresh: async () => {
        const result = await refreshSession();
        return result.kind === 'success'
            ? { kind: 'success', accessToken: result.accessToken }
            : result;
    },
    send: (url, init) => fetchWithDefaultTimeout(url, init),
    onExpired: announceSessionExpired,
    isAccountRequired: (response) => isAccountRequiredResponse(response),
    isGuest: isGuestSession,
    renewGuest: renewGuestToken,
    onAccountRequired: announceAccountRequired,
});
