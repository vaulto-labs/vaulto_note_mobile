import axios from 'axios';
import { freshAccessToken, refreshSessionWithin, renewGuestToken, REQUEST_REFRESH_MARGIN_MS } from './tokenRefresh';
import { API_URL } from '../utils/env';
import { storage } from '../utils/storage';
import { onUnauthorized } from '../utils/authEvents';
import { isAccountRequiredAnswer } from '../utils/sessionErrors';
import { installRequestDeadline } from '../utils/requestDeadline';

const client = axios.create({
    baseURL: API_URL,
    timeout: 30000, // 30 seconds timeout
    headers: {
        'Content-Type': 'application/json',
    },
});
// The timeout holds even when the call is stuck in the native queue (dead network).
installRequestDeadline(client);

const resolveFinalUrl = (request?: { url?: string; baseURL?: string }) => {
    if (!request?.url) {
        return request?.baseURL;
    }

    try {
        return client.getUri({
            baseURL: request.baseURL,
            url: request.url,
        });
    } catch {
        return request.baseURL ? `${request.baseURL}${request.url}` : request.url;
    }
};

let unauthorizedEmitted = false;

const isGuestSignIn = (url?: string): boolean => !!url && url.includes('/auth/anonymous');


type RefreshAttemptResult =
    | { kind: 'success'; tokens: { accessToken: string; refreshToken: string } }
    | { kind: 'invalid_refresh' }
    | { kind: 'transient_failure' };

const refreshAccessTokenSafely = async (maxWaitMs?: number): Promise<RefreshAttemptResult> => {
    // Shared with every other client: refresh tokens are single-use. Waited for
    // no longer than the request's own timeout.
    const result = await refreshSessionWithin(maxWaitMs);
    if (result.kind !== 'success') return result;
    unauthorizedEmitted = false;
    return { kind: 'success', tokens: { accessToken: result.accessToken, refreshToken: result.refreshToken } };
};

const emitUnauthorizedOnce = async () => {
    if (unauthorizedEmitted) {
        return;
    }
    unauthorizedEmitted = true;
    await storage.removeToken();
    await storage.removeRefreshToken();
    onUnauthorized.emit();
};

// Add a request interceptor to attach the token
client.interceptors.request.use(
    async (config) => {
        if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
            // Let the native adapter set multipart boundaries automatically.
            if (typeof config.headers?.setContentType === 'function') {
                config.headers.setContentType(false);
            }
            if (typeof config.headers?.delete === 'function') {
                config.headers.delete('Content-Type');
            } else if (config.headers) {
                delete (config.headers as Record<string, unknown>)['Content-Type'];
            }
        }
        // A token about to expire is renewed first (coming back to the app after
        // 30 minutes), instead of every request of the batch failing with 401.
        // Except for the guest sign-in itself: it renews a guest's token, so it
        // must not wait for that renewal.
        const token = isGuestSignIn(config.url)
            ? await storage.getToken()
            : await freshAccessToken(REQUEST_REFRESH_MARGIN_MS, config.timeout);
        if (token) {
            // A fresh token exists (e.g. after manual sign-in), allow future unauthorized handling again.
            unauthorizedEmitted = false;
            config.headers.Authorization = `Bearer ${token}`;
        }
        return config;
    },
    (error) => {
        return Promise.reject(error);
    }
);

// Add a response interceptor to handle 401s
client.interceptors.response.use(
    (response) => response,
    async (error) => {
        const originalRequest = error.config;

        // A guest asking for an account-only feature: the token is valid, so
        // there is nothing to renew and the session must stay as it is.
        if (isAccountRequiredAnswer(error.response?.status, error.response?.data)) {
            return Promise.reject(error);
        }

        // The guest sign-in is what renews a guest's token: its own refusal is
        // handed to its caller, never renewed through itself.
        if (isGuestSignIn(originalRequest?.url)) {
            return Promise.reject(error);
        }

        if (error.response && error.response.status === 401 && originalRequest && !originalRequest._retry) {
            console.log('[client] 401 received, attempting refresh...');
            originalRequest._retry = true;

            const refreshResult = await refreshAccessTokenSafely(originalRequest.timeout);
            if (refreshResult.kind === 'success') {
                originalRequest.headers = originalRequest.headers ?? {};
                originalRequest.headers.Authorization = `Bearer ${refreshResult.tokens.accessToken}`;
                return client(originalRequest);
            }

            if (refreshResult.kind === 'invalid_refresh') {
                // No refresh token: a guest whose token ran out is signed in again as
                // the same guest and the request repeated, without resetting the session.
                const guestToken = await renewGuestToken();
                if (guestToken) {
                    unauthorizedEmitted = false;
                    originalRequest.headers = originalRequest.headers ?? {};
                    originalRequest.headers.Authorization = `Bearer ${guestToken}`;
                    return client(originalRequest);
                }
                console.log('[client] 401 unrecoverable (invalid refresh), emitting unauthorized event');
                await emitUnauthorizedOnce();
            } else {
                console.log('[client] Refresh failed due to transient issue, keeping current session');
            }
        } else if (error.response && error.response.status === 401 && originalRequest?._retry) {
            const refreshToken = await storage.getRefreshToken();
            if (!refreshToken) {
                console.log('[client] 401 after retry and no refresh token, emitting unauthorized event');
                await emitUnauthorizedOnce();
            }
        }

        const status = error.response?.status;

        // Expanded logging for unexpected network/client errors.
        if (axios.isAxiosError(error)) {
            if (status === 401) {
                return Promise.reject(error);
            }
            // 428 on /auth/anonymous is the Play Integrity handshake, answered
            // by the caller (api/auth.ts), not a failure.
            if (status === 428) {
                return Promise.reject(error);
            }
            console.error('[client] Axios Error:', {
                message: error.message,
                code: error.code,
                url: originalRequest?.url,
                baseURL: originalRequest?.baseURL,
                finalUrl: resolveFinalUrl(originalRequest),
                method: originalRequest?.method,
                status,
            });
        }

        return Promise.reject(error);
    }
);

export default client;
