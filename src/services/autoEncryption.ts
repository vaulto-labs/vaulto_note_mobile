// Automatic end-to-end setup for a signed-in account that never used encryption.
//
// Until the setup has either finished or been ruled out for this account, note
// uploads are held (SyncService.holdForEncryptionSetup): an account that should be
// encrypted by default must never send its notes in plain text because the setup
// failed on the way (no network, a server error, the keystore, the app killed).
// A failed attempt keeps the hold and is tried again; only a decision ends it.

export type AutoEncryptionServerState = {
    enc_mode: 'off' | 'e2ee';
    key_epoch?: number | null;
    vault_generation?: number | null;
    transition_state?: string | null;
} | null;

/**
 * What the server's encryption state means for automatic setup:
 * - enable: never encrypted, nothing in progress, so turn it on;
 * - opt_out: encrypted before and turned off (or reset), so leave it off for good;
 * - leave: already encrypted, the normal load handles it;
 * - wait: no usable answer, or a change in progress elsewhere; ask again later.
 */
export function autoEncryptionVerdict(state: AutoEncryptionServerState): 'enable' | 'opt_out' | 'leave' | 'wait' {
    if (!state) return 'wait';
    if (state.enc_mode === 'e2ee') return 'leave';
    if (state.enc_mode !== 'off') return 'wait';
    if (state.transition_state) return 'wait';
    const usedBefore = Number(state.key_epoch ?? 0) > 0 || Number(state.vault_generation ?? 0) > 0;
    return usedBefore ? 'opt_out' : 'enable';
}

/**
 * Whether a launch must hold note uploads until automatic setup decides: a signed-in
 * account that will sync, is not encrypted on this device, has no setup of its own
 * pending (that one holds sync itself) and has not turned encryption off before.
 */
export function shouldHoldUploadsForAutoEncryption(input: {
    signedIn: boolean;
    syncOn: boolean;
    cryptoMode: 'local' | 'e2ee';
    migrationPending: boolean;
    resetRecoveryPending: boolean;
    optedOut: boolean;
}): boolean {
    return input.signedIn
        && input.syncOn
        && input.cryptoMode !== 'e2ee'
        && !input.migrationPending
        && !input.resetRecoveryPending
        && !input.optedOut;
}

export type AutoEncryptionDeps = {
    optedOut: () => Promise<boolean>;
    /** An enable already persisted its state; it holds sync and resumes by itself. */
    migrationPending: () => Promise<boolean>;
    online: () => Promise<boolean>;
    fetchState: () => Promise<AutoEncryptionServerState>;
    /** The account this attempt is for is still the loaded one. */
    stillCurrent: () => boolean;
    enable: () => Promise<void>;
    markOptedOut: () => Promise<void>;
    /** This device is in end-to-end mode now (enabled, or adopted another device's key). */
    encryptedNow: () => boolean;
    onError?: (error: unknown) => void;
};

/**
 * One attempt. done: decided, the upload hold may go. retry: undecided, keep the
 * hold and try again later. stale: the account changed meanwhile; the new load
 * decides, this attempt must neither release nor retry.
 */
export async function attemptAutoEncryption(deps: AutoEncryptionDeps): Promise<'done' | 'retry' | 'stale'> {
    try {
        if (await deps.optedOut()) return 'done';
        if (await deps.migrationPending()) return 'done';
        if (!(await deps.online())) return 'retry';
        const verdict = autoEncryptionVerdict(await deps.fetchState());
        if (!deps.stillCurrent()) return 'stale';
        if (verdict === 'leave') return 'done';
        if (verdict === 'wait') return 'retry';
        if (verdict === 'opt_out') {
            await deps.markOptedOut();
            return 'done';
        }
        await deps.enable();
        return 'done';
    } catch (error) {
        deps.onError?.(error);
        if (!deps.stillCurrent()) return 'stale';
        // Failed after the enable persisted its state (or switched to another
        // device's key): the encrypted setup now holds and resumes sync itself.
        try {
            if (deps.encryptedNow() || await deps.migrationPending()) return 'done';
        } catch {
            // Storage unreadable: stay held.
        }
        return 'retry';
    }
}

/** Wait before the next attempt after `failures` failed ones: 15 s, doubling, at most 5 min. */
export function autoEncryptionRetryDelayMs(failures: number): number {
    const n = Math.max(1, Math.floor(failures));
    return Math.min(15_000 * 2 ** (n - 1), 300_000);
}
