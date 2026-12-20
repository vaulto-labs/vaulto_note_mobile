import axios from 'axios';
import client from './client';
import { KeyBundle } from '../crypto/e2ee';
import { isAccountRequiredAnswer } from '../utils/sessionErrors';

/**
 * 404/405: a server older than the endpoint. 401 is deliberately NOT accepted
 * here: an expired access token must reach the client's interceptor, which
 * renews it and repeats the request. Taking it as "older server" made every
 * launch after 30 minutes away skip the server's encryption state.
 */
const isLegacyServerStatus = (status: number): boolean => status === 404 || status === 405;
const acceptOkOrLegacy = (status: number): boolean =>
    (status >= 200 && status < 300) || isLegacyServerStatus(status);

/**
 * The gateway refuses encryption endpoints to a guest with 401 "Authentication
 * required…" (and may answer 403 account_required later). A guest has no
 * encryption state: answer "none", as before, without touching the session.
 * Any other 401 (the session could not be renewed) is thrown, so it is never
 * mistaken for an older server.
 */
const isGuestRefusal = (error: unknown): boolean =>
    axios.isAxiosError(error) && isAccountRequiredAnswer(error.response?.status, error.response?.data);

export type DeleteKeyBundleResult = 'deleted' | 'unsupported';
export type ResetSyncResult = E2EEStateResponse & {
    status: 'ok';
    deleted_notes: number;
    key_deleted: boolean;
};

export interface E2EEConfigResponse {
    custody_mode: 'standard';
}

export type AccountEncMode = 'off' | 'e2ee';

export interface E2EEStateResponse {
    enc_mode: AccountEncMode;
    key_epoch: number;
    vault_generation: number;
    transition_state?: 'enabling_e2ee' | 'disabling_e2ee' | null;
    transition_owned?: boolean;
}

export class E2EEEnableConflictError extends Error {
    constructor() {
        // A code, not a sentence: getErrorMessage turns it into localised copy.
        super('encryption_enabled_elsewhere');
        this.name = 'E2EEEnableConflictError';
    }
}

export type E2EETransitionReason =
    | 'server_changed'
    | 'key_epoch_mismatch'
    | 'different_key'
    | 'strict_custody'
    | 'encryption_transition_conflict'
    | 'data_mode_incomplete'
    | 'atomic_disable_required'
    | string;

export class E2EETransitionError extends Error {
    readonly reason: E2EETransitionReason;
    readonly serverEncMode: AccountEncMode | null;
    readonly serverKeyEpoch: number | null;

    constructor(
        reason: E2EETransitionReason,
        message: string,
        serverEncMode: AccountEncMode | null = null,
        serverKeyEpoch: number | null = null,
    ) {
        super(message);
        this.name = 'E2EETransitionError';
        this.reason = reason;
        this.serverEncMode = serverEncMode;
        this.serverKeyEpoch = serverKeyEpoch;
    }
}

const transitionErrorFromResponse = (data: any): E2EETransitionError => {
    const detail = data?.detail ?? data ?? {};
    const reason = String(detail?.error || 'encryption_transition_conflict');
    return new E2EETransitionError(
        reason,
        String(detail?.message || 'Encryption state changed while data was being migrated.'),
        detail?.server_enc_mode === 'e2ee' || detail?.server_enc_mode === 'off'
            ? detail.server_enc_mode
            : null,
        Number.isFinite(Number(detail?.server_key_epoch))
            ? Number(detail.server_key_epoch)
            : null,
    );
};

export const e2eeApi = {
    fetchConfig: async (): Promise<E2EEConfigResponse> => {
        let response;
        try {
            response = await client.get('/e2ee/config', { validateStatus: acceptOkOrLegacy });
        } catch (error) {
            if (isGuestRefusal(error)) return { custody_mode: 'standard' };
            throw error;
        }

        if (isLegacyServerStatus(response.status)) {
            return { custody_mode: 'standard' };
        }

        if (response.data?.custody_mode === 'standard') {
            return response.data;
        }
        return { custody_mode: 'standard' };
    },
    // Returns null when the server does not support the endpoint (older build)
    // so callers fall back to legacy detection instead of mistaking a missing
    // endpoint for "encryption disabled" (which would drop a valid key bundle).
    /** `timeoutMs` shortens the client's 30 s wait where a stalled network must not hold the app up. */
    fetchState: async (transitionToken?: string | null, timeoutMs?: number): Promise<E2EEStateResponse | null> => {
        let response;
        try {
            response = await client.get('/e2ee/state', {
                ...(timeoutMs ? { timeout: timeoutMs } : {}),
                headers: transitionToken
                    ? { 'X-Encryption-Transition-Token': transitionToken }
                    : undefined,
                validateStatus: acceptOkOrLegacy,
            });
        } catch (error) {
            if (isGuestRefusal(error)) return null;
            throw error;
        }
        if (isLegacyServerStatus(response.status)) {
            return null;
        }
        if (response.data?.enc_mode !== 'off' && response.data?.enc_mode !== 'e2ee') {
            // Unexpected payload — treat as unknown rather than guessing 'off'.
            return null;
        }
        return {
            enc_mode: response.data.enc_mode,
            key_epoch: Number(response.data?.key_epoch ?? 0),
            vault_generation: Number(response.data?.vault_generation ?? 0),
            transition_state: response.data?.transition_state ?? null,
            transition_owned: response.data?.transition_owned === true,
        };
    },
    setState: async (enc_mode: AccountEncMode, key_epoch?: number): Promise<E2EEStateResponse> => {
        const response = await client.put('/e2ee/state', {
            enc_mode,
            ...(key_epoch !== undefined ? { key_epoch } : {}),
        }, {
            validateStatus: (status) =>
                (status >= 200 && status < 300) || status === 404 || status === 405 || status === 409,
        });
        if (response.status === 404 || response.status === 405) {
            // Older server — no-op, the account is implicitly plaintext.
            return { enc_mode, key_epoch: key_epoch ?? 0, vault_generation: 0 };
        }
        if (response.status === 409) {
            throw new Error('Encryption state epoch conflict');
        }
        const mode = response.data?.enc_mode === 'e2ee' ? 'e2ee' : 'off';
        return {
            enc_mode: mode,
            key_epoch: Number(response.data?.key_epoch ?? 0),
            vault_generation: Number(response.data?.vault_generation ?? 0),
        };
    },
    enableWithBundle: async (
        bundle: KeyBundle,
        expectedKeyEpoch: number,
        expectedServerSeq: number,
        transitionToken: string,
    ): Promise<E2EEStateResponse | null> => {
        const response = await client.put('/e2ee/enable', {
            bundle,
            expected_key_epoch: expectedKeyEpoch,
            expected_server_seq: expectedServerSeq,
            transition_token: transitionToken,
        }, {
            validateStatus: (status) =>
                (status >= 200 && status < 300) || status === 404 || status === 405 || status === 409,
        });
        if (response.status === 404 || response.status === 405) {
            return null;
        }
        if (response.status === 409) {
            const error = transitionErrorFromResponse(response.data);
            if (error.reason === 'different_key') {
                throw new E2EEEnableConflictError();
            }
            throw error;
        }
        return {
            enc_mode: response.data?.enc_mode === 'e2ee' ? 'e2ee' : 'off',
            key_epoch: Number(response.data?.key_epoch ?? 0),
            vault_generation: Number(response.data?.vault_generation ?? 0),
            transition_state: response.data?.transition_state ?? null,
        };
    },
    disableAtSnapshot: async (
        expectedKeyEpoch: number,
        expectedServerSeq: number,
        transitionToken: string,
    ): Promise<E2EEStateResponse> => {
        const response = await client.put('/e2ee/disable', {
            expected_key_epoch: expectedKeyEpoch,
            expected_server_seq: expectedServerSeq,
            transition_token: transitionToken,
        }, {
            validateStatus: (status) => (status >= 200 && status < 300) || status === 409,
        });
        if (response.status === 409) {
            throw transitionErrorFromResponse(response.data);
        }
        return {
            enc_mode: response.data?.enc_mode === 'e2ee' ? 'e2ee' : 'off',
            key_epoch: Number(response.data?.key_epoch ?? 0),
            vault_generation: Number(response.data?.vault_generation ?? 0),
            transition_state: response.data?.transition_state ?? null,
        };
    },
    validateDataMode: async (
        encMode: AccountEncMode,
        transitionToken: string,
    ): Promise<void> => {
        const response = await client.post('/e2ee/validate', {
            enc_mode: encMode,
            transition_token: transitionToken,
        }, {
            validateStatus: (status) => (status >= 200 && status < 300) || status === 409,
        });
        if (response.status === 409) {
            throw transitionErrorFromResponse(response.data);
        }
    },
    setConfig: async (syncMode: 'standard' = 'standard'): Promise<E2EEConfigResponse> => {
        const response = await client.put('/e2ee/config', {
            custody_mode: syncMode,
        });
        if (response.data?.custody_mode === 'standard') {
            return response.data;
        }
        return { custody_mode: 'standard' };
    },
    fetchKeyBundle: async (timeoutMs?: number): Promise<KeyBundle | null> => {
        let response;
        try {
            response = await client.get('/e2ee/master-key', {
                ...(timeoutMs ? { timeout: timeoutMs } : {}),
                validateStatus: acceptOkOrLegacy,
            });
        } catch (error) {
            if (isGuestRefusal(error)) return null;
            throw error;
        }

        if (isLegacyServerStatus(response.status)) {
            return null;
        }

        return response.data;
    },
    storeKeyBundle: async (bundle: KeyBundle): Promise<void> => {
        const response = await client.put('/e2ee/master-key', bundle, {
            validateStatus: (status) => (status >= 200 && status < 300) || status === 409,
        });
        if (response.status === 409) {
            // The account key changed meanwhile (another device). A code for
            // getErrorMessage, like SyncService's; the details stay in the log.
            console.warn('[e2ee] Server rejected the key bundle:', response.status, response.data?.detail ?? '');
            const error = new Error('encryption_changed');
            error.name = 'EncryptionChangedError';
            throw error;
        }
    },
    deleteKeyBundle: async (): Promise<DeleteKeyBundleResult> => {
        const response = await client.delete('/e2ee/master-key', {
            validateStatus: (status) => (status >= 200 && status < 300) || status === 405,
        });

        if (response.status === 405) {
            return 'unsupported';
        }

        return 'deleted';
    },
    resetSyncData: async (): Promise<ResetSyncResult> => {
        const response = await client.delete('/e2ee/reset');
        return {
            status: 'ok',
            deleted_notes: Number(response.data?.deleted_notes ?? 0),
            key_deleted: !!response.data?.key_deleted,
            enc_mode: response.data?.enc_mode === 'e2ee' ? 'e2ee' : 'off',
            key_epoch: Number(response.data?.key_epoch ?? 0),
            vault_generation: Number(response.data?.vault_generation ?? 0),
        };
    },
};
