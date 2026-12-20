/**
 * When the access token runs out, read from its own `exp` claim, so the app can
 * renew it before a batch of requests goes out with a dead token (the gateway's
 * access tokens live 30 minutes; coming back to the app after that used to send
 * 3-5 requests that all failed with 401 first). Pure, so tests can load it.
 */

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const decodeBase64Url = (input: string): string | null => {
    let bits = 0;
    let value = 0;
    let out = '';
    for (const char of input.replace(/=+$/, '')) {
        const index = BASE64URL.indexOf(char === '+' ? '-' : char === '/' ? '_' : char);
        if (index < 0) return null;
        value = (value << 6) | index;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out += String.fromCharCode((value >> bits) & 0xff);
        }
    }
    return out;
};

/** Milliseconds since the epoch when the token expires; null when it cannot be told. */
export const accessTokenExpiresAt = (token: string | null | undefined): number | null => {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const json = decodeBase64Url(parts[1]);
    if (!json) return null;
    try {
        // The claims are ASCII JSON; exp is seconds since the epoch.
        const exp = Number(JSON.parse(json)?.exp);
        return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
    } catch {
        return null;
    }
};

/** True when the token is gone or within `marginMs` of expiring. Unknown expiry: false. */
export const expiresWithin = (token: string | null | undefined, marginMs: number, now = Date.now()): boolean => {
    const expiresAt = accessTokenExpiresAt(token);
    return expiresAt !== null && expiresAt - now <= marginMs;
};

export type AheadRefreshOutcome =
    | { kind: 'success'; accessToken: string }
    | { kind: 'invalid_refresh' }
    | { kind: 'transient_failure' };

export type FreshTokenDeps = {
    getToken: () => Promise<string | null>;
    /** Guests have none: their token is replaced by a new guest session instead. */
    getRefreshToken: () => Promise<string | null>;
    /** The shared single-flight refresh (refresh tokens are single-use). */
    refresh: () => Promise<AheadRefreshOutcome>;
    /**
     * Without a refresh token: a guest's new token (signed in again with the
     * same device key), or null when it is not a guest or that failed.
     */
    renewGuest?: () => Promise<string | null>;
    now?: () => number;
};

/**
 * Returns the access token to send, renewed first when it is about to expire.
 * Never signs anyone out: a refused or failed renewal hands back the current
 * token and the usual 401 path decides. A device clock far ahead of the server
 * would make every fresh token look expired: after one such renewal the check
 * stays off (until a token with time left on it shows up), so it cannot turn
 * into a refresh per request.
 */
export const createFreshTokenGetter = (deps: FreshTokenDeps) => {
    const now = deps.now ?? (() => Date.now());
    let clockUntrusted = false;
    let pending: Promise<string | null> | null = null;
    let lastFailedAt = -Infinity;
    const guestOutcome = async (): Promise<AheadRefreshOutcome> => {
        const accessToken = await deps.renewGuest?.();
        return accessToken ? { kind: 'success', accessToken } : { kind: 'transient_failure' };
    };
    // After a refused or failed renewal, requests go out as before for a while
    // instead of asking the sign-in service again on every one of them.
    const RETRY_AFTER_MS = 30_000;

    const renew = async (token: string, marginMs: number, guest: boolean): Promise<string | null> => {
        const result: AheadRefreshOutcome = guest
            ? await guestOutcome()
            : await deps.refresh();
        if (result.kind !== 'success') {
            lastFailedAt = now();
            return token;
        }
        if (expiresWithin(result.accessToken, marginMs, now())) {
            // A token minted this very moment already looks stale: the device clock is off.
            clockUntrusted = true;
        }
        return result.accessToken;
    };

    /**
     * Waits at most `maxWaitMs` for a renewal (a request with a short timeout
     * must not be held up longer than its own budget); the renewal itself goes
     * on in the background, and the request is sent with the current token.
     */
    const bounded = (renewal: Promise<string | null>, token: string | null, maxWaitMs?: number) => {
        if (!maxWaitMs || maxWaitMs <= 0) return renewal;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fallback = new Promise<string | null>((resolve) => {
            timer = setTimeout(() => resolve(token), maxWaitMs);
        });
        return Promise.race([renewal, fallback]).finally(() => clearTimeout(timer));
    };

    return async (marginMs: number, maxWaitMs?: number): Promise<string | null> => {
        if (pending) return bounded(pending, await deps.getToken(), maxWaitMs);
        const token = await deps.getToken();
        if (!token) return token;
        const expiring = expiresWithin(token, marginMs, now());
        // A token with time left on it (renewed by the 401 path, or the clock
        // was put right) means the clock can be trusted again.
        if (clockUntrusted && !expiring) clockUntrusted = false;
        if (clockUntrusted || !expiring) return token;
        if (now() - lastFailedAt < RETRY_AFTER_MS) return token;
        const guest = !(await deps.getRefreshToken());
        if (guest && !deps.renewGuest) return token;
        if (!pending) pending = renew(token, marginMs, guest).finally(() => { pending = null; });
        return bounded(pending, token, maxWaitMs);
    };
};
