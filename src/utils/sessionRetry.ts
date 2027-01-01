import { AccountRequiredError, ServerUnreachableError, SessionExpiredError } from './sessionErrors';

/**
 * A fetch to our own API that survives an access token expiring between two
 * requests: on 401 the shared refresh runs and the request is sent once more.
 * Only a session that cannot be renewed ends in SessionExpiredError. Pure (the
 * app wires storage, refresh and fetch in api/sessionFetch.ts), so tests can load it.
 */
export type RefreshOutcome =
    | { kind: 'success'; accessToken: string }
    | { kind: 'invalid_refresh' }
    | { kind: 'transient_failure' };

export type SessionFetchDeps = {
    getToken: () => Promise<string | null>;
    refresh: () => Promise<RefreshOutcome>;
    send: (url: string, init: RequestInit) => Promise<{ status: number }>;
    /** The session is gone for good: sign out and ask the user to sign in again. */
    onExpired: () => Promise<void> | void;
    /**
     * The answer says the feature needs an account (a guest asked for cloud AI),
     * not that the token is stale. Optional: without it every 401 is a token.
     */
    isAccountRequired?: (response: { status: number }) => Promise<boolean>;
    /** The session belongs to a guest: it has no refresh token. */
    isGuest?: () => Promise<boolean>;
    /**
     * A guest's new access token (signed in again with the same device key:
     * the same guest), or null when that failed. Shared and single-flight.
     */
    renewGuest?: () => Promise<string | null>;
    /** Offer a sign-in for the feature; the session itself is kept. */
    onAccountRequired?: () => Promise<void> | void;
};

export type SessionFetchOptions = {
    /**
     * A request nobody asked for (a home-screen widget refreshing itself): a
     * refusal that would offer a sign-in (a guest's 401, an account_required
     * answer) is handed back as the response instead, with no dialog. The
     * caller treats it as a failed request and tries again later. An account's
     * expired token is still renewed as usual.
     */
    background?: boolean;
    /** The caller shows the sign-in itself (a guest's AI tries): as above, no dialog from here. */
    ownPrompt?: boolean;
};

export const createSessionFetch = <R extends { status: number }>(deps: Omit<SessionFetchDeps, 'send' | 'isAccountRequired'> & {
    send: (url: string, init: RequestInit) => Promise<R>;
    isAccountRequired?: (response: R) => Promise<boolean>;
}) => async (url: string, buildInit: (accessToken: string) => RequestInit, options: SessionFetchOptions = {}): Promise<R> => {
    const token = await deps.getToken();
    if (!token) {
        // No session at all: the first seconds after install, before the guest
        // session exists. The way forward is the sign-in, not a bare "Sign in to
        // use Vaulto AI." with no button. A background request just fails.
        if (options.background) throw new Error('Sign in required to use Vaulto AI.');
        if (!options.ownPrompt) await deps.onAccountRequired?.();
        throw new AccountRequiredError();
    }

    const refused = async (response: R): Promise<R> => {
        if (options.background || options.ownPrompt) return response;
        await deps.onAccountRequired?.();
        throw new AccountRequiredError();
    };

    const first = await deps.send(url, buildInit(token));
    if ((first.status === 401 || first.status === 403) && await deps.isAccountRequired?.(first)) {
        return refused(first);
    }
    if (first.status !== 401) return first;
    if (await deps.isGuest?.()) {
        // A guest's token ran out (it lives 30 minutes and has no refresh
        // token): renew it once, quietly, and send again. Only a real
        // account_required answer, or a renewal that did not work, offers a
        // sign-in; the guest session (its notes and free minutes) stays.
        const renewed = await deps.renewGuest?.();
        if (!renewed) return refused(first);
        const second = await deps.send(url, buildInit(renewed));
        if (second.status === 401 || ((second.status === 403) && await deps.isAccountRequired?.(second))) {
            return refused(second);
        }
        return second;
    }

    const refresh = await deps.refresh();
    if (refresh.kind === 'transient_failure') {
        // Offline or the sign-in service is down: never a reason to sign out.
        throw new ServerUnreachableError();
    }
    if (refresh.kind === 'success') {
        const second = await deps.send(url, buildInit(refresh.accessToken));
        if ((second.status === 401 || second.status === 403) && await deps.isAccountRequired?.(second)) {
            return refused(second);
        }
        if (second.status !== 401) return second;
        // A brand-new token refused as well: the account itself needs a sign-in.
    }
    await deps.onExpired();
    throw new SessionExpiredError();
};
