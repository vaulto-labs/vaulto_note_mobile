import React, { createContext, useContext, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { AppState, InteractionManager } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { useAuth } from '../hooks/useAuth';
import { storage, CryptoMode, ProtectedNotesDecision, setPendingDecryptSync, clearPendingDecryptSync } from '../utils/storage';
import {
    KeyBundle,
    SecretMode,
    clearMasterKey,
    createKeyBundle,
    getMasterKey,
    getSecretValidationError,
    hasMasterKey,
    isKeyBundle,
    keyIdFromMasterKey,
    normalizeSecretInput,
    recoveryCodeFromMasterKey,
    masterKeyFromRecoveryCode,
    setMasterKey,
    unwrapMasterKeyAsync,
    wrapMasterKey,
} from '../crypto/e2ee';
import '../crypto/nativeKdf';
import '../utils/appStateBreath';
import { getCryptoMode, setCryptoMode, isMasterCiphertext } from '../crypto/encryption';
import { e2eeApi, E2EEEnableConflictError } from '../api/e2ee';
import { notesApi } from '../api/notes';
import { 
    initDatabase,
    setDeletionGuard,
    decryptAndRescueAllNotes,
    forceReencryptionLocal,
    archiveSyncedNotesAfterReset,
    finalizeResetArchiveAsLocal,
    promoteResetArchiveToSync,
    purgeSyncedNotesForUser,
    masterKeyNeeded,
    moveRecordingsToDeviceKey,
    type MasterKeyRescue,
    purgeUnreadableNotesForUser,
    updateSyncStateLocal,
} from '../services/DatabaseService';
import { syncService } from '../services/SyncService';
import { LocalSaveError } from '../utils/localSaveError';
import { isSameKeyGeneration } from '../services/encryptionState';
import { generateUUID } from '../utils/uuid';
import * as ExpoCrypto from 'expo-crypto';
import { backupKey, removeKeyBackup, restoreKey } from '../services/keyBackup';
import { clearWidgetSnapshots } from '../widgets/widgetBridge';
import { settleWithin } from '../utils/requestDeadline';
import { startupMark } from '../utils/startupTrace';
import { resetLaunchKey, settleLaunchKey } from '../utils/launchKeyGate';
import { attemptAutoEncryption, autoEncryptionRetryDelayMs, shouldHoldUploadsForAutoEncryption } from '../services/autoEncryption';

export type EncryptionStatus = 'loading' | 'uninitialized' | 'locked' | 'ready';
export type ResetEncryptionResult = { purged: boolean; syncSucceeded: boolean };
/** Protected notes the server holds, waiting for the person's decision before (or while) encryption is turned off. */
export type ProtectedNotesQuestion = {
    ids: string[];
    /** The account already left encryption; only finishing it waits. false: nothing was changed yet. */
    disableStarted: boolean;
};
/** resetEncryption needs an answer first: ask, and call it again with the decision. */
export class ProtectedNotesDecisionNeededError extends Error {
    constructor(readonly question: ProtectedNotesQuestion) {
        super('protected_notes_decision_needed');
        this.name = 'ProtectedNotesDecisionNeededError';
    }
}
export type EncryptionProgressCallback = (progress: number) => void;

interface EncryptionContextType {
    status: EncryptionStatus;
    /**
     * What this device can read is readable now: the key kept here is restored,
     * or no key is needed. The server's encryption state may still be loading
     * (`status` stays 'loading' until it answers); the launch does not wait for it.
     */
    localReady: boolean;
    mode: CryptoMode;
    syncEnabled: boolean;
    syncLocked: boolean;
    resetRecoveryPending: boolean;
    hasRemoteKeyBundle: boolean;
    bundle: KeyBundle | null;
    recoveryCode: string | null;
    enableE2EE: (secret: string, mode?: SecretMode, onProgress?: EncryptionProgressCallback) => Promise<void>;
    /** End-to-end encryption with a generated recovery key (no passphrase to invent). */
    enableE2EEWithRecoveryKey: (onProgress?: EncryptionProgressCallback) => Promise<void>;
    /** A recovery key from automatic setup still waits for "I saved the key". */
    recoveryKeyNeedsSaving: boolean;
    confirmRecoveryKeySaved: () => Promise<void>;
    /** Automatic encryption setup is running in the background. */
    autoEncrypting: boolean;
    /** Automatic setup did not complete yet: uploads wait, it is tried again. */
    autoEncryptionWaiting: boolean;
    /** Where the key is kept by the platform (Google / iCloud); null while unknown or unsaved. */
    keyBackup: { cloud: boolean } | null;
    /** The platform backup of the current key was attempted (keyBackup is final). */
    keyBackupChecked: boolean;
    setupWithRecoveryCode: (code: string) => Promise<void>;
    unlock: (secret: string, onProgress?: EncryptionProgressCallback) => Promise<void>;
    changePin: (secret: string, onProgress?: EncryptionProgressCallback) => Promise<void>;
    setSyncEnabledPreference: (enabled: boolean) => Promise<void>;
    /**
     * Turns end-to-end encryption off. Throws ProtectedNotesDecisionNeededError
     * while the server holds protected notes `decision` does not cover.
     */
    resetEncryption: (decision?: ProtectedNotesDecision) => Promise<ResetEncryptionResult>;
    /** Turning encryption off, resumed after a restart, waits for an answer about protected notes. */
    protectedNotesQuestion: ProtectedNotesQuestion | null;
    /**
     * Encryption is off on the server, the key is here and opens everything, but
     * the notes and recordings here could not all be moved off it (no space).
     */
    keyRescuePaused: boolean;
    /** The account already left encryption, and this phone has not finished it: it goes on by itself. */
    turningOff: boolean;
    /** Goes on with it now; throws what to tell the person when it does not finish. */
    retryTurningOff: () => Promise<void>;
    /** Goes on with that; throws what to tell the person when it does not finish. */
    retryKeyRescue: () => Promise<void>;
    forceResetEncryption: () => Promise<ResetEncryptionResult>;
    keepResetArchiveLocal: () => Promise<void>;
    resumeStandardSyncAfterReset: () => Promise<void>;
    lock: () => void;
}

const EncryptionContext = createContext<EncryptionContextType | undefined>(undefined);
/**
 * How long loading the encryption state waits for the server. The app stays on
 * its splash screen until that state is known, and a network that is up but
 * goes nowhere (Wi-Fi without internet, a weak signal) held it there for the
 * client's 30 s per request. A request that times out is treated as offline:
 * the key and mode stored on the device are used, as with no network at all.
 */
const LAUNCH_REQUEST_TIMEOUT_MS = 5000;
/**
 * An error a screen shows (enable, unlock, change passphrase, disable, reset):
 * a code, not an English sentence; getErrorMessage turns it into localised copy
 * (errors.*). Details that used to be in the text go to the log.
 */
const encryptionError = (code: string, name: string): Error => {
    const error = new Error(code);
    error.name = name;
    return error;
};
/**
 * When a deferred key check (the server answered the state, not the bundle) asks
 * again on its own; after that, on coming back to the app or to the network.
 */
const DEFERRED_KEY_CHECK_RETRY_MS = [1500, 5000];
/** Waits before a key store that failed to answer is asked again: "cannot read" is not "no key". */
const KEY_STORE_RETRY_MS = [200, 800];

/** The master key kept on this device (hex), null when there is none; throws while the key store does not answer. */
const readKeptKey = async (userId: string): Promise<string | null> => {
    for (const wait of KEY_STORE_RETRY_MS) {
        try {
            return await storage.getStoredMasterKey(userId, true);
        } catch {
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
    }
    return storage.getStoredMasterKey(userId, true);
};

type DeferredKeyCheck = {
    userId: string;
    /** Releases the SyncService hold: uploads run again. */
    release: () => void;
    timers: ReturnType<typeof setTimeout>[];
    unsubscribe: Array<() => void>;
    inFlight: boolean;
};
const clampProgress = (value: number): number => Math.max(0, Math.min(100, value));
const createProgressReporter = (onProgress?: EncryptionProgressCallback): EncryptionProgressCallback => {
    let lastProgress = 0;
    return (value: number) => {
        const nextProgress = Math.max(lastProgress, clampProgress(value));
        lastProgress = nextProgress;
        onProgress?.(nextProgress);
    };
};

const RESUME_RETRY_MS = 30000;
const RESUME_RETRY_MAX_MS = 5 * 60000;

/**
 * Goes on with an unfinished encryption change now, when the app comes back and
 * when the network does. A try that stopped with the app open is repeated by
 * itself: nothing else would start it until the app is left and opened again.
 */
const keepResuming = (
    resume: () => Promise<unknown>,
    unfinished: (result: unknown) => Promise<boolean>,
): (() => void) => {
    let stopped = false;
    let retryMs = RESUME_RETRY_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = async (): Promise<void> => {
        const result = await resume();
        if (stopped || !await unfinished(result) || stopped) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(start, retryMs);
        (timer as { unref?: () => void }).unref?.();
        retryMs = Math.min(retryMs * 2, RESUME_RETRY_MAX_MS);
    };
    const start = () => {
        void run().catch((error) => console.warn('[Encryption] Could not go on with the encryption change:', error));
    };
    start();
    const appState = AppState.addEventListener('change', (nextState) => {
        if (nextState === 'active') start();
    });
    let unsubscribeNetInfo: (() => void) | undefined;
    try {
        unsubscribeNetInfo = NetInfo.addEventListener((state) => {
            if (state.isConnected) start();
        });
    } catch (error) {
        console.warn('[Encryption] No network events; the encryption change goes on when the app comes back.', error);
    }
    return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        appState.remove();
        unsubscribeNetInfo?.();
    };
};

/**
 * Turning encryption off is not finished here: a new key now would replace the
 * one the rest of the notes still wait for, and the server would refuse it.
 */
const refuseWhileTurningOff = async (userId: string): Promise<void> => {
    const [kind, token] = await Promise.all([
        storage.getEncryptionTransitionKind(userId),
        storage.getEncryptionTransitionToken(userId),
    ]);
    if (kind === 'disable' && token) throw encryptionError('encryption_turning_off', 'EncryptionTurningOffError');
};

export const EncryptionProvider = ({ children }: { children: React.ReactNode }) => {
    const { userId, isGuest, isAuthenticated } = useAuth();
    const [status, setStatus] = useState<EncryptionStatus>('loading');
    const [mode, setMode] = useState<CryptoMode>('local');
    const [syncEnabled, setSyncEnabled] = useState(false);
    const [bundle, setBundle] = useState<KeyBundle | null>(null);
    const [syncUnlocked, setSyncUnlocked] = useState(false);
    const [hasRemoteKeyBundle, setHasRemoteKeyBundle] = useState(false);
    const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
    const [resetRecoveryPending, setResetRecoveryPending] = useState(false);
    const [recoveryKeyNeedsSaving, setRecoveryKeyNeedsSaving] = useState(false);
    const [autoEncrypting, setAutoEncrypting] = useState(false);
    const autoEncryptionAttemptRef = useRef<string | null>(null);
    // The account loadState last completed for: automatic setup runs only for it,
    // never for a stale id while a sign-in or sign-out is switching users.
    const loadedForUserRef = useRef<string | null>(null);
    const [loadedForUser, setLoadedForUser] = useState<string | null>(null);
    const enableInFlightRef = useRef(false);
    const [migrationCompletedAt, setMigrationCompletedAt] = useState(0);
    const [keyBackup, setKeyBackup] = useState<{ cloud: boolean } | null>(null);
    const [keyBackupChecked, setKeyBackupChecked] = useState(false);
    const keyBackedUpRef = useRef<string | null>(null);
    const keyRestoreAttemptRef = useRef<string | null>(null);
    const keyRestoreInFlightRef = useRef(false);
    const encryptionMigrationInFlightRef = useRef(false);
    const disableTransitionInFlightRef = useRef(false);
    const [protectedNotesQuestion, setProtectedNotesQuestion] = useState<ProtectedNotesQuestion | null>(null);
    const [keyRescuePaused, setKeyRescuePaused] = useState(false);
    const [turningOff, setTurningOff] = useState(false);
    const keyRescueRetryRef = useRef<Promise<void> | null>(null);
    const encryptionReconciliationInFlightRef = useRef<Promise<void> | null>(null);
    // A launch check that got the server state but not its key bundle, on a
    // device that holds the key of that same generation (see loadStateInner):
    // the key stays open, uploads wait, and the bundle is asked for again.
    const deferredKeyCheckRef = useRef<DeferredKeyCheck | null>(null);
    const loadStateRef = useRef<() => Promise<void>>(async () => {});
    const persistMasterKey = useCallback(async (currentUserId: string, key: Uint8Array) => {
        const hex = bytesToHex(key);
        await storage.setStoredMasterKey(currentUserId, hex);
    }, []);

    const restoreMasterKey = useCallback(async (currentUserId: string): Promise<boolean> => {
        try {
            const wrapped = await storage.getStoredMasterKey(currentUserId);
            if (!wrapped) return false;
            
            const keyBytes = hexToBytes(wrapped);
            setMasterKey(keyBytes);
            setRecoveryCode(recoveryCodeFromMasterKey(keyBytes));
            setSyncUnlocked(true);
            return true;
        } catch (error) {
            console.warn('[Encryption] Failed to restore master key:', error);
            return false;
        }
    }, []);

    // The key this device keeps for the account, if it belongs to the key bundle
    // stored with it (the generation this device last used). Nothing else is read.
    const readDeviceHeldKey = useCallback(async (currentUserId: string): Promise<Uint8Array | null> => {
        try {
            const [storedBundle, storedKey] = await Promise.all([
                storage.getKeyBundle(currentUserId),
                storage.getStoredMasterKey(currentUserId),
            ]);
            if (!storedKey || !storedBundle || !isKeyBundle(storedBundle)) return null;
            const keyBytes = hexToBytes(storedKey);
            if (storedBundle.key_id && keyIdFromMasterKey(keyBytes) !== storedBundle.key_id) return null;
            return keyBytes;
        } catch (error) {
            console.warn('[Encryption] Could not read the key kept on this device:', error);
            return null;
        }
    }, []);

    // Before the open master key is deleted: everything of the account on this
    // phone moves to the device key. Throws (a message for the person) while
    // something still needs the master key: then neither it nor its bundle may
    // go, and the same call later continues where this one stopped. What the key
    // cannot open (a damaged file) does not hold it back, unless the bundle
    // stored here is for another key, which might.
    const moveEverythingOffMasterKey = useCallback(async (
        currentUserId: string,
        { markDirty = false, recordingsOnly = false }: { markDirty?: boolean; recordingsOnly?: boolean } = {},
    ): Promise<MasterKeyRescue> => {
        let needsAnotherKey = false;
        try {
            const key = getMasterKey();
            const rescue = recordingsOnly
                ? await moveRecordingsToDeviceKey(currentUserId, key)
                : await decryptAndRescueAllNotes(currentUserId, markDirty, key);
            const { moved, unreadable } = rescue;
            const storedBundle = await storage.getKeyBundle(currentUserId);
            const bundleKeyId = storedBundle && isKeyBundle(storedBundle) ? storedBundle.key_id : null;
            const keyId = key ? keyIdFromMasterKey(key) : null;
            // An old bundle does not name its key. That the key opened something here
            // proves it, and is remembered: a later pass finds only the damaged items.
            if (storedBundle && !bundleKeyId && keyId && moved > 0) await storage.setProvenKeyId(currentUserId, keyId);
            if (unreadable === 0) return rescue;
            const keyIsTheBundles = !storedBundle
                || (!!keyId && (bundleKeyId ?? await storage.getProvenKeyId(currentUserId)) === keyId);
            if (!keyIsTheBundles) {
                needsAnotherKey = true;
                throw new Error(`${unreadable} items need another key`);
            }
            console.warn(`[Encryption] ${unreadable} damaged items cannot be opened with the key; going on without them.`);
            return rescue;
        } catch (error) {
            console.warn('[Encryption] Not everything is off the master key yet; keeping it.', error);
            throw Object.assign(
                encryptionError('encryption_rescue_incomplete', 'EncryptionRescueIncompleteError'),
                { needsAnotherKey },
            );
        }
    }, []);

    // Another key is about to be stored in place of the one kept here (a new key
    // generation, after its rescue at launch did not finish): what is still
    // under the old one moves to the device key first, or the old key stays.
    const rescueBeforeReplacingKey = useCallback(async (currentUserId: string, nextKey: Uint8Array): Promise<void> => {
        try {
            let stored: string | null;
            try {
                stored = await readKeptKey(currentUserId);
            } catch (error) {
                // A key store that never answers for this entry: replaced only if nothing here waits for that key.
                if (await masterKeyNeeded(currentUserId, nextKey)) throw error;
                return;
            }
            if (!stored || stored === bytesToHex(nextKey)) return;
            await decryptAndRescueAllNotes(currentUserId, false, hexToBytes(stored));
        } catch (error) {
            console.warn('[Encryption] The previous key is still needed; not replacing it yet.', error);
            throw encryptionError('encryption_rescue_incomplete', 'EncryptionRescueIncompleteError');
        }
    }, []);

    const ensureEncryptionTransitionToken = useCallback(async (
        currentUserId: string,
        kind: 'enable' | 'disable',
    ): Promise<string> => {
        const [existingToken, existingKind] = await Promise.all([
            storage.getEncryptionTransitionToken(currentUserId),
            storage.getEncryptionTransitionKind(currentUserId),
        ]);
        if (existingToken && existingKind === kind) {
            syncService.setEncryptionTransitionToken(existingToken);
            return existingToken;
        }
        if (existingToken && existingKind && existingKind !== kind) {
            console.warn('[Encryption] Another encryption transition is still pending on this device:', existingKind);
            throw encryptionError('encryption_busy', 'EncryptionBusyError');
        }
        const token = existingToken ?? await generateUUID();
        await storage.setEncryptionTransitionToken(currentUserId, token);
        await storage.setEncryptionTransitionKind(currentUserId, kind);
        syncService.setEncryptionTransitionToken(token);
        return token;
    }, []);

    const clearEncryptionTransitionToken = useCallback(async (currentUserId: string) => {
        await storage.clearEncryptionTransitionToken(currentUserId);
        syncService.setEncryptionTransitionToken(null);
        setTurningOff(false);
    }, []);

    const prepareForRemoteKeyGeneration = useCallback(async (
        currentUserId: string,
        localEpoch: number,
        serverEpoch: number,
    ): Promise<void> => {
        if (localEpoch <= 0 || serverEpoch <= 0 || localEpoch === serverEpoch) return;

        console.log('[Encryption] E2EE key generation changed remotely; preserving local notes before locking.', {
            local_key_epoch: localEpoch,
            server_key_epoch: serverEpoch,
        });

        setDeletionGuard(true);
        try {
            const oldKeyAvailable = hasMasterKey() || await restoreMasterKey(currentUserId);
            if (!oldKeyAvailable || !hasMasterKey()) {
                // A phone that never unlocked: nothing here waits for the old key.
                if (!await masterKeyNeeded(currentUserId)) {
                    await storage.removeStoredMasterKey(currentUserId);
                    await storage.removeKeyBundle(currentUserId);
                    return;
                }
                throw new Error('Previous master key is unavailable for local note migration.');
            }

            // Keep any local-only/dirty notes readable: decrypt with the old
            // master key and immediately protect them with the device key. Once
            // the new account key is unlocked, normal sync encrypts only the
            // dirty set with that new key.
            setCryptoMode('local');
            await moveEverythingOffMasterKey(currentUserId);

            clearMasterKey();
            await storage.removeStoredMasterKey(currentUserId);
            await storage.removeKeyBundle(currentUserId);
        } catch (error) {
            // Keep the old generation active if even one local row could not be
            // preserved. The server epoch guard will reject uploads with this
            // key, avoiding corruption while the user can retry/recover.
            setCryptoMode('e2ee');
            throw error;
        } finally {
            setDeletionGuard(false);
        }
    }, [restoreMasterKey, moveEverythingOffMasterKey]);

    const publishE2EEBundle = useCallback(async (
        currentUserId: string,
        keyBundle: KeyBundle,
    ) => {
        const transitionToken = await ensureEncryptionTransitionToken(currentUserId, 'enable');
        const current = await e2eeApi.fetchState(transitionToken);
        if (!current?.transition_state) {
            await e2eeApi.setConfig('standard');
        }
        const expectedEpoch = current?.key_epoch ?? await storage.getKeyEpoch(currentUserId);
        const atomicState = await e2eeApi.enableWithBundle(
            keyBundle,
            expectedEpoch,
            syncService.getServerSeqSnapshot(),
            transitionToken,
        );
        if (!atomicState) {
            // A split bundle/state write cannot be made crash-safe. Refuse the
            // legacy fallback and keep the local migration journal intact until
            // the account server supports the atomic transition protocol.
            throw new Error('The sync server must be updated before E2EE can be enabled safely.');
        }
        return atomicState;
    }, [ensureEncryptionTransitionToken]);

    const adoptConcurrentE2EE = useCallback(async (
        currentUserId: string,
    ): Promise<void> => {
        // Our locally-created key lost the server-side enable race. Re-wrap all
        // local rows with the device key before forgetting it, then adopt the
        // winning bundle and require its passphrase.
        setCryptoMode('local');
        await moveEverythingOffMasterKey(currentUserId);
        clearMasterKey();
        await storage.removeStoredMasterKey(currentUserId);
        await storage.removeKeyBundle(currentUserId);
        await storage.clearEncryptionMigrationState(currentUserId);
        await storage.setRemoteDisableRescuePending(currentUserId, false);
        await clearEncryptionTransitionToken(currentUserId);

        const [serverState, serverBundle] = await Promise.all([
            e2eeApi.fetchState(),
            e2eeApi.fetchKeyBundle(),
        ]);
        if (!serverState || serverState.enc_mode !== 'e2ee' || !serverBundle || !isKeyBundle(serverBundle)) {
            console.warn('[Encryption] Concurrent encryption setup was detected, but the active server key is unavailable.');
            throw new E2EEEnableConflictError();
        }

        await storage.setKeyBundle(currentUserId, serverBundle);
        await storage.setKeyEpoch(currentUserId, serverState.key_epoch);
        await storage.setVaultGeneration(currentUserId, serverState.vault_generation);
        await storage.setCryptoMode('e2ee', currentUserId);
        syncService.setKeyEpoch(serverState.key_epoch);
        syncService.setVaultGeneration(serverState.vault_generation);
        setCryptoMode('e2ee');
        setMode('e2ee');
        setBundle(serverBundle);
        setHasRemoteKeyBundle(true);
        setRecoveryCode(null);
        setSyncUnlocked(false);
        setStatus('locked');
    }, [clearEncryptionTransitionToken, moveEverythingOffMasterKey]);

    const runDatabaseInit = useCallback(async (_currentUserId: string) => {
        try {
            await initDatabase();
        } catch (error) {
            console.warn('[Encryption] Database init failed:', error);
        }
    }, []);

    const scheduleDatabaseInit = useCallback((currentUserId: string) => {
        InteractionManager.runAfterInteractions(() => {
            void runDatabaseInit(currentUserId);
        });
    }, [runDatabaseInit]);

    // The local half of a reset the person asked for: the synced copy goes, notes
    // that never left this phone stay readable. With the key still here they are
    // moved off it first; what only a lost key could open is deleted.
    const purgeVaultCopy = useCallback(async (currentUserId: string): Promise<void> => {
        // A key store that is only busy must not make unsent notes look lost.
        if (!hasMasterKey()) await readKeptKey(currentUserId).catch(() => null);
        const keyAvailable = hasMasterKey() || await restoreMasterKey(currentUserId);
        setCryptoMode('local');
        setMode('local');
        await storage.setCryptoMode('local', currentUserId);

        await purgeSyncedNotesForUser(currentUserId, { keyAvailable });
        if (keyAvailable) {
            try {
                await decryptAndRescueAllNotes(currentUserId, false);
            } catch (error) {
                console.warn('[Encryption] Reset paused: kept notes are not off the old key yet.', error);
                throw encryptionError('encryption_rescue_incomplete', 'EncryptionRescueIncompleteError');
            }
        }
        await purgeUnreadableNotesForUser(currentUserId, { keyAvailable });
    }, [restoreMasterKey]);

    const finalizeDestructiveResetLocally = useCallback(async (
        currentUserId: string,
        resetState: { key_epoch: number; vault_generation: number },
    ): Promise<void> => {
        // Sync is disabled before the server request and remains disabled until
        // the user explicitly chooses standard sync or E2EE again.
        await storage.setSyncEnabled(false, currentUserId);
        setSyncEnabled(false);
        syncService.setSyncEnabled(false);

        await purgeVaultCopy(currentUserId);

        await storage.clearEncryptionMigrationState(currentUserId);
        await storage.setRemoteDisableRescuePending(currentUserId, false);
        await clearEncryptionTransitionToken(currentUserId);
        await clearPendingDecryptSync(currentUserId);
        await storage.removeKeyBundle(currentUserId);
        await storage.removeStoredMasterKey(currentUserId);
        clearMasterKey();
        // The key was thrown away: its platform backup would only unlock nothing.
        void removeKeyBackup(currentUserId);
        setBundle(null);
        setHasRemoteKeyBundle(false);
        setRecoveryCode(null);

        syncService.setKeyEpoch(resetState.key_epoch);
        await storage.setKeyEpoch(currentUserId, resetState.key_epoch);
        syncService.setVaultGeneration(resetState.vault_generation);
        await storage.setVaultGeneration(currentUserId, resetState.vault_generation);

        await storage.setResetRecoveryPending(currentUserId, false);
        setResetRecoveryPending(false);
        await syncService.resetSyncState(currentUserId);
        setSyncUnlocked(true);
        setStatus('ready');
        await storage.clearDestructiveResetMarker(currentUserId);
        scheduleDatabaseInit(currentUserId);
    }, [purgeVaultCopy, scheduleDatabaseInit, clearEncryptionTransitionToken]);

    const completeEncryptionMigration = useCallback(async (
        currentUserId: string,
        onProgress?: EncryptionProgressCallback,
    ): Promise<boolean> => {
        if (!currentUserId) return false;

        const initialState = await storage.getEncryptionMigrationState(currentUserId);
        if (!initialState) return true;

        if (encryptionMigrationInFlightRef.current) {
            return false;
        }

        if (!hasMasterKey()) {
            console.warn('[Encryption] Pending E2EE migration found, but master key is locked.');
            return false;
        }

        const transitionToken = await ensureEncryptionTransitionToken(
            currentUserId,
            'enable',
        );

        const reportProgress = createProgressReporter(onProgress);

        encryptionMigrationInFlightRef.current = true;
        setDeletionGuard(true);

        try {
            await storage.clearSyncResetBlocked(currentUserId);
            await storage.setSyncEnabled(true, currentUserId);
            await storage.setCryptoMode('e2ee', currentUserId);
            setCryptoMode('e2ee');
            setMode('e2ee');
            setSyncEnabled(true);
            syncService.setSyncEnabled(true);
            setSyncUnlocked(true);
            setStatus('ready');

            let state = initialState;
            let bundlePublished = false;

            // Crash recovery: the atomic enable may have committed on the
            // server just before this device persisted migration_state='sync'.
            // Detect that idempotently before running the plaintext preflight
            // again, otherwise every retry would observe e2ee while in local
            // mode and pause forever.
            if (state === 'local') {
                const serverState = await e2eeApi.fetchState(transitionToken);
                if (serverState?.enc_mode === 'e2ee') {
                    const [storedBundle, serverBundle] = await Promise.all([
                        storage.getKeyBundle(currentUserId),
                        e2eeApi.fetchKeyBundle(),
                    ]);
                    const sameMasterKey = !!(
                        storedBundle
                        && serverBundle
                        && isKeyBundle(storedBundle)
                        && isKeyBundle(serverBundle)
                        && isSameKeyGeneration(
                            storedBundle.key_id,
                            serverBundle.key_id,
                            JSON.stringify(storedBundle) === JSON.stringify(serverBundle),
                        )
                    );
                    if (!sameMasterKey || !serverBundle || !isKeyBundle(serverBundle)) {
                        await adoptConcurrentE2EE(currentUserId);
                        throw new E2EEEnableConflictError();
                    }

                    await storage.setKeyBundle(currentUserId, serverBundle);
                    await storage.setKeyEpoch(currentUserId, serverState.key_epoch);
                    await storage.setVaultGeneration(currentUserId, serverState.vault_generation);
                    await storage.setEncryptionMigrationState(currentUserId, 'sync');
                    syncService.setKeyEpoch(serverState.key_epoch);
                    syncService.setVaultGeneration(serverState.vault_generation);
                    setBundle(serverBundle);
                    setHasRemoteKeyBundle(true);
                    state = 'sync';
                    bundlePublished = true;
                }
            }

            if (state === 'local') {
                console.log('[Encryption] Resuming local E2EE migration...');
                reportProgress(86);
                // Before the server flips to E2EE, capture every server-only
                // audio blob locally. Text can be rewrapped repeatedly, but an
                // old-mode audio object cannot be recovered after its key is
                // discarded. The migration remains pending while offline.
                setCryptoMode('local');
                try {
                    await syncService.pullAllFromServer(currentUserId, 'e2ee_migration');
                    await syncService.ensureAllRemoteAudioAvailable(currentUserId);
                    await syncService.markAllLocalAudioForResync(currentUserId);
                } finally {
                    setCryptoMode('e2ee');
                }

                await forceReencryptionLocal(currentUserId, ({ completed, total }) => {
                    if (total <= 0) {
                        reportProgress(94);
                        return;
                    }
                    reportProgress(86 + (completed / total) * 8);
                });
                reportProgress(95);
                console.log('[Encryption] Local E2EE migration finished.');
            }

            if (state === 'local') {
                reportProgress(96);

                const storedBundle = await storage.getKeyBundle(currentUserId);
                if (!storedBundle || !isKeyBundle(storedBundle)) {
                    console.warn('[Encryption] Cannot complete E2EE migration: key bundle missing.');
                    await storage.setEncryptionMigrationState(currentUserId, 'local');
                    return false;
                }

                try {
                    // Publish the bundle and claim the next epoch atomically so
                    // concurrent devices cannot establish different master keys.
                    const e2eeState = await publishE2EEBundle(currentUserId, storedBundle);
                    syncService.setKeyEpoch(e2eeState.key_epoch);
                    await storage.setKeyEpoch(currentUserId, e2eeState.key_epoch);
                    syncService.setVaultGeneration(e2eeState.vault_generation);
                    await storage.setVaultGeneration(currentUserId, e2eeState.vault_generation);
                    setHasRemoteKeyBundle(true);
                    await storage.setEncryptionMigrationState(currentUserId, 'sync');
                    state = 'sync';
                    bundlePublished = true;
                } catch (error) {
                    if (error instanceof E2EEEnableConflictError) {
                        await adoptConcurrentE2EE(currentUserId);
                        throw error;
                    }
                    console.warn('[Encryption] Failed to publish E2EE key bundle. Migration remains pending:', error);
                    await storage.setEncryptionMigrationState(currentUserId, 'local');
                    return false;
                }
            }

            if (state === 'sync') {
                reportProgress(96);

                if (!bundlePublished) {
                    const storedBundle = await storage.getKeyBundle(currentUserId);
                    if (!storedBundle || !isKeyBundle(storedBundle)) {
                        console.warn('[Encryption] Cannot complete E2EE migration: key bundle missing.');
                        await storage.setEncryptionMigrationState(currentUserId, 'sync');
                        return false;
                    }

                    try {
                        const e2eeState = await publishE2EEBundle(currentUserId, storedBundle);
                        syncService.setKeyEpoch(e2eeState.key_epoch);
                        await storage.setKeyEpoch(currentUserId, e2eeState.key_epoch);
                        syncService.setVaultGeneration(e2eeState.vault_generation);
                        await storage.setVaultGeneration(currentUserId, e2eeState.vault_generation);
                        setHasRemoteKeyBundle(true);
                    } catch (error) {
                        if (error instanceof E2EEEnableConflictError) {
                            await adoptConcurrentE2EE(currentUserId);
                            throw error;
                        }
                        console.warn('[Encryption] Failed to publish E2EE key bundle. Migration sync remains pending:', error);
                        await storage.setEncryptionMigrationState(currentUserId, 'sync');
                        return false;
                    }
                }

                try {
                    // A reset archive stays local-only throughout the standard
                    // mode preflight. Only after the server has atomically
                    // entered E2EE may it become dirty/syncable, ensuring its
                    // first upload is master-key ciphertext.
                    if (await storage.getResetRecoveryPending(currentUserId)) {
                        await promoteResetArchiveToSync(currentUserId);
                    }

                    const hasPendingChanges = await syncService.hasUnsyncedChanges(currentUserId);
                    if (hasPendingChanges) {
                        // The recordings were marked before the key was published; those
                        // sent since are done, also in a run that was interrupted.
                        await syncService.resetSyncState(currentUserId, { keepAudio: true });
                    }

                    reportProgress(97);
                    await syncService.syncNowAndWait('e2ee_migration');
                    await syncService.syncAudioNowAndWait();

                    const stillPending = await syncService.hasUnsyncedChanges(currentUserId);
                    if (stillPending) {
                        console.warn('[Encryption] E2EE migration sync is still pending.');
                        await storage.setEncryptionMigrationState(currentUserId, 'sync');
                        return false;
                    }

                    // Local dirty=0 is not enough to prove that every server row
                    // and audio descriptor was migrated. Keep the crash-resume
                    // marker until the server audits the active dataset.
                    try {
                        await e2eeApi.validateDataMode('e2ee', transitionToken);
                    } catch (error) {
                        // The server still holds something unencrypted that counts as
                        // sent here: the next run sends everything again.
                        if ((error as Error | null)?.name === 'E2EETransitionError') await syncService.resetSyncState(currentUserId);
                        throw error;
                    }

                    await storage.clearEncryptionMigrationState(currentUserId);
                    await clearEncryptionTransitionToken(currentUserId);
                    if (await storage.getResetRecoveryPending(currentUserId)) {
                        await storage.setResetRecoveryPending(currentUserId, false);
                        setResetRecoveryPending(false);
                    }
                    reportProgress(100);
                    console.log('[Encryption] E2EE migration completed.');
                    // An interrupted setup finishes here (on launch or reconnect):
                    // the recovery key prompt re-checks now that the key is final.
                    setMigrationCompletedAt(Date.now());
                    return true;
                } catch (error) {
                    console.warn('[Encryption] Failed to complete E2EE migration sync:', error);
                    await storage.setEncryptionMigrationState(currentUserId, 'sync');
                    return false;
                }
            }

            return true;
        } finally {
            setDeletionGuard(false);
            encryptionMigrationInFlightRef.current = false;
        }
    }, [
        publishE2EEBundle,
        adoptConcurrentE2EE,
        ensureEncryptionTransitionToken,
        clearEncryptionTransitionToken,
    ]);

    const loadStateInner = useCallback(async (
        holdSyncForKeyCheck: () => void,
        deferKeyCheck: () => void,
        localReady: () => void,
    ) => {
        setStatus('loading');
        setKeyRescuePaused(false);
        // A key shown for another account (or a guest) must not follow into this one.
        setRecoveryCode(null);
        setRecoveryKeyNeedsSaving(false);
        clearMasterKey();
        setSyncUnlocked(false);
        setBundle(null);
        setHasRemoteKeyBundle(false);

        const isAuthReady = !!userId && isAuthenticated && !isGuest;
        // All read at once: one after another, these device reads (several of
        // them from the keystore) added up on the splash screen. The key kept on
        // the device is read alongside and used only if the states allow (below).
        const deviceHeldKeyRead = isAuthReady ? readDeviceHeldKey(userId) : Promise.resolve(null);
        const [
            storedSyncEnabled,
            storedCryptoMode,
            destructiveResetMarker,
            storedVaultGeneration,
            storedResetRecoveryPending,
            remoteDisableRescuePending,
            pendingMigrationState,
            storedTransitionTokenRead,
            storedTransitionKind,
            storedSyncResetBlocked,
            autoEncryptionOptedOut,
        ] = await Promise.all([
            storage.getSyncEnabled(userId),
            storage.getCryptoMode(userId),
            isAuthReady ? storage.getDestructiveResetMarker(userId) : Promise.resolve(null),
            isAuthReady ? storage.getVaultGeneration(userId) : Promise.resolve(0),
            isAuthReady ? storage.getResetRecoveryPending(userId) : Promise.resolve(false),
            isAuthReady ? storage.getRemoteDisableRescuePending(userId) : Promise.resolve(false),
            isAuthReady ? storage.getEncryptionMigrationState(userId) : Promise.resolve(null),
            isAuthReady ? storage.getEncryptionTransitionToken(userId) : Promise.resolve(null),
            isAuthReady ? storage.getEncryptionTransitionKind(userId) : Promise.resolve(null),
            isAuthReady ? storage.getSyncResetBlocked(userId) : Promise.resolve(false),
            isAuthReady ? storage.getAutoEncryptionOptOut(userId) : Promise.resolve(false),
        ]);
        setResetRecoveryPending(storedResetRecoveryPending);
        let storedTransitionToken = storedTransitionTokenRead;
        syncService.setEncryptionTransitionToken(storedTransitionToken);
        setTurningOff(!!storedTransitionToken && storedTransitionKind === 'disable' && storedCryptoMode === 'local');
        let shouldEnableSync = isAuthReady
            && !destructiveResetMarker
            && !storedResetRecoveryPending
            && !remoteDisableRescuePending
            && (pendingMigrationState ? true : storedSyncEnabled !== false);

        // An account that should be encrypted by default uploads nothing until
        // automatic setup has decided (see the effect that runs it): a setup that
        // fails on the way must never leave the notes going up in plain text. Set
        // before sync is turned on; only that setup releases it.
        if (shouldHoldUploadsForAutoEncryption({
            signedIn: isAuthReady,
            syncOn: shouldEnableSync,
            cryptoMode: storedCryptoMode,
            migrationPending: !!pendingMigrationState,
            resetRecoveryPending: storedResetRecoveryPending,
            optedOut: !!autoEncryptionOptedOut,
        })) {
            syncService.holdForEncryptionSetup(Number.POSITIVE_INFINITY);
        }
        setMode(storedCryptoMode);
        setCryptoMode(storedCryptoMode);
        setSyncEnabled(shouldEnableSync);
        syncService.setSyncEnabled(shouldEnableSync);

        if (!isAuthReady) {
            // Explicitly retained notes still belong to the signed-out account.
            // Restore its device-held key for local reading; sync stays disabled.
            if (userId && storedCryptoMode === 'e2ee' && await storage.getKeepLocalNotes()) {
                await restoreMasterKey(userId);
            }
            setStatus('ready');
            if (userId) {
                scheduleDatabaseInit(userId);
            }
            return;
        }

        // Open the notes with the key this device keeps, without waiting for the
        // server. Offline, or on a network that goes nowhere, the requests below
        // take seconds to fail, and until then encrypted notes stayed hidden: only
        // voice cards and unencrypted notes were listed. The key is used to read
        // only: syncs that upload wait until the server state has been checked,
        // and every decision below (the key changed or encryption was turned off
        // on another device, a vault reset, a mismatched bundle) still preserves
        // local rows and clears or replaces the key as before. Journaled reset and
        // rescue states keep their own handling.
        let deviceHeldKey: Uint8Array | null = null;
        // A key still kept although the mode is already 'local', or while a rescue is
        // pending: moving everything off it was cut short. Re-encrypting recordings
        // takes minutes, so it goes on behind the list, not in front of it; what is
        // still under the key is read with it, exactly as in the run that began it.
        let rescueKeyOpened = false;
        if (!destructiveResetMarker && !storedSyncResetBlocked) {
            const heldKey = await deviceHeldKeyRead;
            if (heldKey) {
                holdSyncForKeyCheck();
                setMasterKey(heldKey);
                startupMark('device_key_restored');
                if (storedCryptoMode === 'e2ee' && !storedResetRecoveryPending && !remoteDisableRescuePending) {
                    deviceHeldKey = heldKey;
                } else {
                    rescueKeyOpened = true;
                }
            }
        }
        // What this device can read, it can read now: the notes are opened and
        // shown without waiting for the server's answer below (the splash no
        // longer waits for it). An encrypted account without its key here opens
        // too: what is readable is listed and the encrypted notes wait behind
        // "Unlocking notes…" (useNotesUnlockHold, while the state still loads)
        // instead of the splash waiting for the server. Not for the journaled
        // reset, rescue or migration states: those keep waiting for the server.
        if (
            !destructiveResetMarker
            && ((!storedResetRecoveryPending && !remoteDisableRescuePending) || rescueKeyOpened)
            && !pendingMigrationState
        ) {
            localReady();
        }

        const blockSyncForServerRollback = async (message: string) => {
            console.error(message);
            await storage.setSyncEnabled(false, userId);
            setSyncEnabled(false);
            syncService.setSyncEnabled(false);
            const retainedBundle = await storage.getKeyBundle(userId);
            if (retainedBundle && isKeyBundle(retainedBundle)) {
                setBundle(retainedBundle);
            }
            const keyAvailable = storedCryptoMode === 'e2ee'
                ? await restoreMasterKey(userId)
                : true;
            setCryptoMode(storedCryptoMode);
            setMode(storedCryptoMode);
            setSyncUnlocked(keyAvailable);
            setStatus(
                storedCryptoMode === 'e2ee' && !keyAvailable
                    ? 'locked'
                    : 'ready',
            );
            scheduleDatabaseInit(userId);
        };

        // Server-authoritative encryption state is the source of truth. If another
        // device disabled E2EE for this account, the server reports enc_mode='off'
        // with a higher key_epoch — this device must drop its key and switch to
        // plaintext rather than staying locked or re-encrypting on the next edit.
        // We also remember the mode so the lock decision below trusts the server,
        // not the device-local default cryptoMode (which is 'local' on a fresh
        // device and would otherwise leak plaintext into an e2ee account).
        let serverEncMode: 'off' | 'e2ee' | null = null;
        // The state request failed on the way (no answer within the launch timeout):
        // the network goes nowhere, so the bundle request gets the same short wait.
        // Once the server has answered, the bundle gets the client's usual time: a
        // slow answer must not read as "no valid bundle" and lock a device that holds its key.
        let serverUnreachable = false;
        // What the server's state said about the key generation, next to the one
        // this device last used (for a bundle request that fails, below).
        let serverKeyEpoch: number | null = null;
        let serverInTransition = false;
        let localEpochAtCheck = 0;
        // The bundle is asked for together with the state, not after it: on a
        // network that goes nowhere the two launch waits no longer add up on the
        // splash screen. Once the server has answered the state, the bundle still
        // gets the client's usual time (see where it is read below).
        type BundleAnswer = { bundle: KeyBundle | null } | { error: unknown };
        let earlyBundle: Promise<BundleAnswer> | null = null;
        let earlyBundleAt = 0;
        if (!pendingMigrationState || destructiveResetMarker) {
            earlyBundleAt = Date.now();
            earlyBundle = e2eeApi.fetchKeyBundle().then(
                (bundle): BundleAnswer => ({ bundle }),
                (error): BundleAnswer => ({ error }),
            );
            try {
                // An expired access token is renewed by the client and the request
                // repeated; only a session that could not be renewed throws here.
                const serverState = await e2eeApi.fetchState(storedTransitionToken, LAUNCH_REQUEST_TIMEOUT_MS);
                startupMark('e2ee_state_answered');
                // null => server doesn't support the state endpoint (older build);
                // leave serverEncMode unknown and fall back to legacy detection.
                if (serverState) {
                    serverEncMode = serverState.enc_mode;
                    const localEpoch = await storage.getKeyEpoch(userId);
                    serverKeyEpoch = serverState.key_epoch;
                    serverInTransition = !!serverState.transition_state;
                    localEpochAtCheck = localEpoch;

                    if (serverState.transition_state && !serverState.transition_owned) {
                        // A token left by an older local operation must never
                        // make this device look like the owner of a transition
                        // started elsewhere. The backend remains authoritative.
                        await clearEncryptionTransitionToken(userId);
                        storedTransitionToken = null;
                    } else if (
                        !serverState.transition_state
                        && storedTransitionToken
                        && storedTransitionKind !== 'disable'
                        && !pendingMigrationState
                    ) {
                        await clearEncryptionTransitionToken(userId);
                        storedTransitionToken = null;
                    }

                    // Resume or roll back a client-side destructive reset
                    // journal before any ordinary generation reconciliation.
                    if (destructiveResetMarker) {
                        if (
                            serverState.vault_generation
                            > destructiveResetMarker.expectedVaultGeneration
                        ) {
                            await finalizeDestructiveResetLocally(userId, serverState);
                            return;
                        }

                        // The server never crossed the destructive boundary.
                        // Restore the device's previous sync preference and
                        // clear the abandoned journal.
                        await storage.clearDestructiveResetMarker(userId);
                        await storage.setSyncEnabled(
                            destructiveResetMarker.previousSyncEnabled,
                            userId,
                        );
                        shouldEnableSync = destructiveResetMarker.previousSyncEnabled;
                        setSyncEnabled(shouldEnableSync);
                        syncService.setSyncEnabled(shouldEnableSync);
                    }

                    if (
                        storedVaultGeneration > 0
                        && serverState.vault_generation < storedVaultGeneration
                    ) {
                        await blockSyncForServerRollback(
                            '[Encryption] Server vault generation regressed; blocking sync to prevent stale-vault writes.',
                        );
                        return;
                    }

                    if (
                        serverState.enc_mode === 'e2ee'
                        && localEpoch > 0
                        && serverState.key_epoch > 0
                        && serverState.key_epoch < localEpoch
                    ) {
                        await blockSyncForServerRollback(
                            '[Encryption] Server key epoch regressed; blocking sync to preserve the current local key generation.',
                        );
                        return;
                    }

                    // A higher vault generation means a destructive reset was
                    // committed elsewhere. This is deliberately handled before
                    // the ordinary e2ee->off path: retained data must become a
                    // local-only archive, never an automatic plaintext upload.
                    if (serverState.vault_generation > storedVaultGeneration) {
                        const localBundle = await storage.getKeyBundle(userId);
                        const localMasterKey = await storage.getStoredMasterKey(userId);
                        const hadOldEncryptedVault = storedCryptoMode === 'e2ee'
                            || !!localBundle
                            || !!localMasterKey;

                        if (hadOldEncryptedVault) {
                            console.log('[Encryption] Encrypted vault was reset remotely; isolating retained notes locally.');
                            // Journal and stop sync BEFORE adopting the server
                            // generation. If the app is killed during rescue,
                            // the next launch still observes a higher generation
                            // and safely retries instead of uploading old dirty rows.
                            await storage.setResetRecoveryPending(userId, true);
                            setResetRecoveryPending(true);
                            await storage.setSyncEnabled(false, userId);
                            setSyncEnabled(false);
                            syncService.setSyncEnabled(false);
                            setDeletionGuard(true);
                            let archivedCount: number | null = null;
                            try {
                                const keyRestored = hasMasterKey() || await restoreMasterKey(userId);
                                if (!keyRestored || !hasMasterKey()) {
                                    throw new Error('The previous master key is unavailable on this device.');
                                }

                                setCryptoMode('local');
                                setMode('local');
                                await storage.setCryptoMode('local', userId);
                                // Mechanical re-wrap only. Preserve genuine dirty
                                // and deleted flags until the rows are archived.
                                await moveEverythingOffMasterKey(userId);
                                archivedCount = await archiveSyncedNotesAfterReset(userId);
                                await storage.setRemoteDisableRescuePending(userId, false);

                                clearMasterKey();
                                await storage.removeKeyBundle(userId);
                                await storage.removeStoredMasterKey(userId);
                                setBundle(null);
                                setHasRemoteKeyBundle(false);
                                setRecoveryCode(null);

                                syncService.setVaultGeneration(serverState.vault_generation);
                                await storage.setVaultGeneration(userId, serverState.vault_generation);
                                syncService.setKeyEpoch(serverState.key_epoch);
                                await storage.setKeyEpoch(userId, serverState.key_epoch);
                                setSyncUnlocked(true);
                                setStatus('ready');
                            } catch (error) {
                                // Keep the old local key material so the user can
                                // still unlock/export it. Sync remains stopped and
                                // the server generation fence rejects every write.
                                console.warn('[Encryption] Could not archive every retained reset note yet.', error);
                                if (localBundle && isKeyBundle(localBundle)) {
                                    setBundle(localBundle);
                                }
                                setCryptoMode('e2ee');
                                setMode('e2ee');
                                await storage.setCryptoMode('e2ee', userId);
                                const retainedKey = getMasterKey();
                                if (retainedKey) setRecoveryCode(recoveryCodeFromMasterKey(retainedKey));
                                setSyncUnlocked(hasMasterKey());
                                setStatus(hasMasterKey() ? 'ready' : 'locked');
                            } finally {
                                setDeletionGuard(false);
                            }
                            if (archivedCount === 0) {
                                await storage.setResetRecoveryPending(userId, false);
                                setResetRecoveryPending(false);
                                await storage.setSyncEnabled(shouldEnableSync, userId);
                                setSyncEnabled(shouldEnableSync);
                                syncService.setSyncEnabled(shouldEnableSync);
                                if (shouldEnableSync) {
                                    void syncService.pullAllFromServer(userId)
                                        .catch((error) => console.warn('[Encryption] Post-reset refresh failed:', error));
                                }
                            }
                            scheduleDatabaseInit(userId);
                            return;
                        }

                        // A generation boundary protects standard-sync data as
                        // well. Even without E2EE key material, old dirty rows
                        // must be isolated locally instead of being adopted into
                        // the new vault and resurrected automatically.
                        await storage.setResetRecoveryPending(userId, true);
                        setResetRecoveryPending(true);
                        await storage.setSyncEnabled(false, userId);
                        setSyncEnabled(false);
                        syncService.setSyncEnabled(false);
                        setCryptoMode('local');
                        setMode('local');
                        await storage.setCryptoMode('local', userId);
                        let archivedCount: number | null = null;
                        try {
                            archivedCount = await archiveSyncedNotesAfterReset(userId);
                            syncService.setVaultGeneration(serverState.vault_generation);
                            await storage.setVaultGeneration(userId, serverState.vault_generation);
                            syncService.setKeyEpoch(serverState.key_epoch);
                            await storage.setKeyEpoch(userId, serverState.key_epoch);
                        } catch (error) {
                            console.warn('[Encryption] Standard-sync reset archive is incomplete; sync remains paused.', error);
                        }
                        if (archivedCount === 0) {
                            await storage.setResetRecoveryPending(userId, false);
                            setResetRecoveryPending(false);
                            await storage.setSyncEnabled(shouldEnableSync, userId);
                            setSyncEnabled(shouldEnableSync);
                            syncService.setSyncEnabled(shouldEnableSync);
                            if (shouldEnableSync) {
                                void syncService.pullAllFromServer(userId)
                                    .catch((error) => console.warn('[Encryption] Post-reset refresh failed:', error));
                            }
                        }
                        setSyncUnlocked(true);
                        setStatus('ready');
                        scheduleDatabaseInit(userId);
                        return;
                    }

                    syncService.setVaultGeneration(serverState.vault_generation);
                    await storage.setVaultGeneration(userId, serverState.vault_generation);

                    if (
                        serverState.enc_mode === 'e2ee'
                        && storedCryptoMode === 'e2ee'
                        && localEpoch > 0
                        && serverState.key_epoch !== localEpoch
                    ) {
                        await prepareForRemoteKeyGeneration(userId, localEpoch, serverState.key_epoch);
                    }

                    syncService.setKeyEpoch(serverState.key_epoch);
                    await storage.setKeyEpoch(userId, serverState.key_epoch);

                    if (
                        serverState.enc_mode === 'off'
                        && !serverState.transition_state
                        && serverState.key_epoch >= localEpoch
                    ) {
                    const localBundleBeforeDisable = await storage.getKeyBundle(userId);
                    const hadE2EE = storedCryptoMode === 'e2ee' || !!localBundleBeforeDisable || remoteDisableRescuePending;
                    if (hadE2EE) {
                        console.log('[Encryption] Account encryption disabled remotely — switching this device to plaintext.');
                        // Switch to local mode FIRST so encrypt() targets the device key.
                        setCryptoMode('local');
                        setMode('local');
                        await storage.setCryptoMode('local', userId);
                        // Rescue any local-only ciphertext to the device key WHILE the
                        // master key can still be restored, so notes that never reached
                        // the server are not stranded as undecryptable after we drop it.
                        let rescueCompleted = false;
                        let keyHere = false;
                        let needsAnotherKey = false;
                        try {
                            const keyRestored = await restoreMasterKey(userId);
                            keyHere = keyRestored && hasMasterKey();
                            // A phone that never unlocked, or was signed out with its
                            // data deleted, has nothing to rescue: it must not ask for
                            // a passphrase that no longer opens anything.
                            if (!keyHere && await masterKeyNeeded(userId)) {
                                throw new Error('Previous master key is unavailable for local note rescue.');
                            }
                            // Never delete the old key after a partial pass. One
                            // unreadable local-only row is enough to keep it for
                            // the next retry/recovery attempt.
                            // Re-wrap clean rows mechanically without converting
                            // them into semantic edits. Existing dirty rows remain
                            // dirty and will be reconciled normally.
                            if (keyHere) await moveEverythingOffMasterKey(userId);
                            if (storedResetRecoveryPending) {
                                await archiveSyncedNotesAfterReset(userId);
                            }
                            rescueCompleted = true;
                        } catch (e) {
                            console.warn('[Encryption] Local rescue during remote-disable is incomplete; retaining the old key.', e);
                            needsAnotherKey = !!(e as { needsAnotherKey?: boolean } | null)?.needsAnotherKey;
                        }
                        if (rescueCompleted) {
                            // Only the rescue kept sync off since an earlier launch.
                            if (remoteDisableRescuePending && !storedResetRecoveryPending) {
                                shouldEnableSync = storedSyncEnabled !== false;
                            }
                            await storage.setRemoteDisableRescuePending(userId, false);
                            await clearEncryptionTransitionToken(userId);
                            clearMasterKey();
                            await storage.removeKeyBundle(userId);
                            await storage.removeStoredMasterKey(userId);
                        } else if (storedResetRecoveryPending) {
                            // This is an old reset archive, not an ordinary
                            // disable transition. Keep its local bundle and let
                            // the user unlock it; never fall through to plaintext.
                            if (localBundleBeforeDisable && isKeyBundle(localBundleBeforeDisable)) {
                                setBundle(localBundleBeforeDisable);
                            }
                            setCryptoMode('e2ee');
                            setMode('e2ee');
                            await storage.setCryptoMode('e2ee', userId);
                            setSyncUnlocked(false);
                            setStatus('locked');
                            await storage.setSyncEnabled(false, userId);
                            setSyncEnabled(false);
                            syncService.setSyncEnabled(false);
                            scheduleDatabaseInit(userId);
                            return;
                        } else if (keyHere && hasMasterKey() && !needsAnotherKey) {
                            // The key is on this phone and still open: what it reads stays
                            // readable, new notes go under the device key, and there is
                            // nothing to ask a passphrase for. Most likely no room for the
                            // recordings' new copies: the person is told so, sync waits, and
                            // it goes on by itself (retryKeyRescue, or the next launch).
                            await storage.setRemoteDisableRescuePending(userId, true);
                            setBundle(null);
                            setHasRemoteKeyBundle(false);
                            setSyncUnlocked(true);
                            setStatus('ready');
                            setSyncEnabled(false);
                            syncService.setSyncEnabled(false);
                            setKeyRescuePaused(true);
                            scheduleDatabaseInit(userId);
                            return;
                        } else {
                            // The cloud is already plaintext, but local-only rows
                            // may still require the old passphrase. Keep the old
                            // bundle locally and pause sync until unlock() can
                            // rewrap them with the device key.
                            await storage.setRemoteDisableRescuePending(userId, true);
                            if (localBundleBeforeDisable && isKeyBundle(localBundleBeforeDisable)) {
                                setBundle(localBundleBeforeDisable);
                            }
                            setCryptoMode('e2ee');
                            setMode('e2ee');
                            await storage.setCryptoMode('e2ee', userId);
                            setSyncUnlocked(false);
                            setStatus('locked');
                            setSyncEnabled(false);
                            syncService.setSyncEnabled(false);
                            scheduleDatabaseInit(userId);
                            return;
                        }
                    }
                    setCryptoMode('local');
                    setMode('local');
                    setBundle(null);
                    setHasRemoteKeyBundle(false);
                    setSyncUnlocked(true);
                    setStatus('ready');
                    setSyncEnabled(shouldEnableSync);
                    syncService.setSyncEnabled(shouldEnableSync);
                    scheduleDatabaseInit(userId);
                    if (hadE2EE) {
                        // Push the rescued plaintext and pull the now-plaintext server
                        // notes (overwriting any stale local ciphertext).
                        void syncService.pullAllFromServer(userId)
                            .catch((e) => console.warn('[Encryption] Re-pull after remote disable failed', e));
                    }
                    return;
                    }
                }
            } catch (error) {
                // Older server without /e2ee/state, or offline — fall through to
                // the legacy bundle-based detection below.
                serverUnreachable = true;
                console.warn('[Encryption] Could not fetch server encryption state:', error);
            }
        }

        const chooseNewestBundle = (local: KeyBundle | null, remote: KeyBundle | null): KeyBundle | null => {
            if (!local) return remote;
            if (!remote) return local;
            const localTime = Date.parse(local.created_at || '');
            const remoteTime = Date.parse(remote.created_at || '');
            if (!Number.isNaN(localTime) && !Number.isNaN(remoteTime)) {
                return remoteTime > localTime ? remote : local;
            }
            if (!Number.isNaN(localTime) && Number.isNaN(remoteTime)) {
                return local;
            }
            return remote;
        };

        let activeBundle: KeyBundle | null = null;
        let validServerBundleSeen = false;
        // The bundle request failed (network, timeout, 5xx, a session not renewed
        // in time), as opposed to the server answering "no bundle".
        let bundleRequestFailed = false;
        const syncResetBlocked = await storage.getSyncResetBlocked(userId);
        if (syncResetBlocked) {
            await storage.removeKeyBundle(userId);
        } else {
            const localBundle = await storage.getKeyBundle(userId);
            if (localBundle && isKeyBundle(localBundle)) {
                activeBundle = localBundle;
            }

            try {
                let serverBundle: KeyBundle | null;
                if (earlyBundle) {
                    // The state request failed on the way: the bundle gets the
                    // launch timeout counted from when it was sent, as before.
                    const answer = serverUnreachable
                        ? await settleWithin<BundleAnswer>(
                            earlyBundle,
                            LAUNCH_REQUEST_TIMEOUT_MS - (Date.now() - earlyBundleAt),
                            () => ({ error: new Error('Key bundle request timed out (server unreachable)') }),
                        )
                        : await earlyBundle;
                    if ('error' in answer) throw answer.error;
                    serverBundle = answer.bundle;
                } else {
                    serverBundle = await e2eeApi.fetchKeyBundle(serverUnreachable ? LAUNCH_REQUEST_TIMEOUT_MS : undefined);
                }
                if (serverBundle && isKeyBundle(serverBundle)) {
                    validServerBundleSeen = true;
                    let hasEncryptedRemoteNotes = false;
                    // Only an unknown server mode needs this probe, and it downloads
                    // every note: a known mode decides on its own (see below).
                    if (serverEncMode === null) {
                        try {
                            const notesResponse = await notesApi.sync({ 
                                changes: [], 
                                improvement_changes: [],
                                since_updated_at: '1970-01-01T00:00:00+00:00',
                                vault_generation: await storage.getVaultGeneration(userId),
                                transition_token: storedTransitionToken ?? undefined,
                            });
                        
                            const isEnc = (n: any) => n.content_type === 'encrypted' || (typeof n.content_ciphertext === 'string' && isMasterCiphertext(n.content_ciphertext));
                        
                            const hasEncNotes = (notesResponse.server_changes || []).some(n => !n.deleted && isEnc(n)) || 
                                               (notesResponse.updated || []).some(n => !n.deleted && isEnc(n));
                            const hasEncImps = (notesResponse.improvement_changes || []).some(n => !n.deleted && (typeof n.content_ciphertext === 'string' && isMasterCiphertext(n.content_ciphertext))) || 
                                               (notesResponse.improvement_updates || []).some(n => !n.deleted && (typeof n.content_ciphertext === 'string' && isMasterCiphertext(n.content_ciphertext)));
                        
                            hasEncryptedRemoteNotes = hasEncNotes || hasEncImps;
                        } catch (e) {
                            hasEncryptedRemoteNotes = false;
                        }
                    }

                    // Adopt the server bundle when the account is authoritatively
                    // e2ee (serverEncMode) OR — for older servers without the state
                    // endpoint — when we can still detect encrypted notes. This also
                    // covers an e2ee account that currently has no encrypted notes
                    // (e.g. just enabled / empty), where the heuristic alone would
                    // miss it and a fresh device would wrongly skip the lock.
                    const accountEncrypted = serverEncMode === 'e2ee'
                        || (serverEncMode === null && hasEncryptedRemoteNotes);
                    if (accountEncrypted) {
                        setHasRemoteKeyBundle(true);
                        // On a modern server the account state and bundle are
                        // authoritative. Client timestamps are not trustworthy
                        // enough to select a cryptographic key generation.
                        const chosen = serverEncMode === 'e2ee'
                            ? serverBundle
                            : chooseNewestBundle(activeBundle, serverBundle);
                        activeBundle = chosen;
                        if (chosen === serverBundle) {
                            await storage.setKeyBundle(userId, serverBundle);
                        }
                    } else {
                        // Encryption is off (or a legacy bundle with no encrypted
                        // data) — no need to force a lock.
                        setHasRemoteKeyBundle(false);
                        activeBundle = activeBundle || null;
                    }
                }
            } catch (error) {
                bundleRequestFailed = true;
                console.warn('[Encryption] Failed to fetch key bundle from server:', error);
            }

            // Once the modern state endpoint says E2EE is active, a local
            // cached bundle must never substitute for a missing/invalid server
            // bundle. It might belong to a losing concurrent setup or an older
            // generation. Lock and retry the authoritative fetch instead.
            //
            // One exception, for a request that failed rather than an answer:
            // the server confirmed the very generation this device holds the key
            // of (same key epoch, no transition), and that key belongs to the
            // bundle stored with it. Locking it out of its own notes for a lost
            // request helps nobody; the key stays open, uploads wait as at launch,
            // and the bundle is asked for again (deferKeyCheck). A different
            // epoch or key_id, no bundle, or any other answer decides as before.
            const openKey = getMasterKey();
            const canDeferKeyCheck = serverEncMode === 'e2ee'
                && !validServerBundleSeen
                && bundleRequestFailed
                && !serverUnreachable
                && !serverInTransition
                && !pendingMigrationState
                && localEpochAtCheck > 0
                && serverKeyEpoch === localEpochAtCheck
                && !!deviceHeldKey
                && !!openKey
                && !!localBundle
                && isKeyBundle(localBundle)
                && !!localBundle.key_id
                && keyIdFromMasterKey(deviceHeldKey) === localBundle.key_id
                && keyIdFromMasterKey(openKey) === localBundle.key_id;
            if (canDeferKeyCheck) {
                console.warn('[Encryption] Key bundle unavailable for the confirmed key generation; keeping the device key, uploads wait for the check.');
                activeBundle = localBundle;
                setHasRemoteKeyBundle(true);
                deferKeyCheck();
            } else if (serverEncMode === 'e2ee' && !validServerBundleSeen) {
                activeBundle = null;
                setHasRemoteKeyBundle(false);
            }
        }

        if (activeBundle) {
            setBundle(activeBundle);
            let keyExists = await restoreMasterKey(userId);
            const restoredKey = getMasterKey();
            if (
                keyExists
                && restoredKey
                && activeBundle.key_id
                && keyIdFromMasterKey(restoredKey) !== activeBundle.key_id
            ) {
                console.warn('[Encryption] Stored master key does not match the active server bundle; preserving local rows and locking.');
                try {
                    setCryptoMode('local');
                    // Only this old key goes (the bundle is the new one's): what it
                    // cannot open does not need it.
                    await decryptAndRescueAllNotes(userId, false);
                    await storage.removeStoredMasterKey(userId);
                } catch (error) {
                    console.warn('[Encryption] Could not preserve every row from the mismatched key generation.', error);
                } finally {
                    clearMasterKey();
                    setCryptoMode('e2ee');
                }
                keyExists = false;
            }
            if (keyExists) {
                // Defensive: a key-holding device on an e2ee account must be in
                // e2ee mode, otherwise outgoing sync would emit plaintext (which
                // the server now rejects). Corrects any stale local 'local' mode.
                if (serverEncMode === 'e2ee' && storedCryptoMode !== 'e2ee') {
                    await storage.setCryptoMode('e2ee', userId);
                    setCryptoMode('e2ee');
                    setMode('e2ee');
                }
                setStatus('ready');
                setSyncUnlocked(true);
                if (userId) {
                    scheduleDatabaseInit(userId);
                    if (pendingMigrationState) {
                        void completeEncryptionMigration(userId)
                            .then(() => scheduleDatabaseInit(userId))
                            .catch((error) => {
                                console.warn('[Encryption] Failed to resume E2EE migration:', error);
                            });
                    }
                }
            } else {
                // No master key on this device. The lock decision is driven by the
                // SERVER's encryption mode, not the device-local cryptoMode default.
                //
                // If the account is genuinely e2ee we must lock — even when the
                // local default is 'local' (e.g. a freshly signed-in device).
                // Locking does NOT block the app: the user can keep creating notes
                // (stored locally, device-key encrypted) and sync stays paused until
                // the passphrase is entered, at which point unlock() re-encrypts and
                // uploads them. This is what prevents plaintext from leaking into an
                // encrypted account.
                //
                // We only skip the lock when the server says encryption is 'off'
                // (handled by the early off-branch above) or when we couldn't reach
                // the server AND the user explicitly chose local mode before.
                const accountIsE2EE = serverEncMode === 'e2ee'
                    || (serverEncMode === null && storedCryptoMode === 'e2ee')
                    || (serverEncMode === null && !!pendingMigrationState);

                if (accountIsE2EE) {
                    console.log('[Encryption] Account is e2ee and key is missing. Entering locked state.');
                    // Nothing opened at launch stays in memory once locked.
                    clearMasterKey();
                    // Ensure encryptForSync() refuses to emit plaintext while locked.
                    await storage.setCryptoMode('e2ee', userId);
                    setCryptoMode('e2ee');
                    setMode('e2ee');
                    setStatus('locked');
                    setSyncUnlocked(false);
                } else {
                    console.log('[Encryption] Server has a (legacy) bundle but encryption is not active. Skipping lock.');
                    setStatus('ready');
                    setSyncUnlocked(true);
                }
            }
        } else {
            if (serverEncMode === 'e2ee') {
                // Broken/legacy partial transition: the account requires E2EE
                // but no bundle is available. Never fall back to ready/local,
                // which would repeatedly attempt plaintext uploads. The reset
                // action remains available from the locked banner. A key opened
                // at launch is not kept: the server has no bundle to check it by.
                clearMasterKey();
                await storage.setCryptoMode('e2ee', userId);
                setCryptoMode('e2ee');
                setMode('e2ee');
                setStatus('locked');
                setSyncUnlocked(false);
            } else {
                if (pendingMigrationState && userId) {
                    await storage.clearEncryptionMigrationState(userId);
                }
                setStatus('ready');
                setSyncUnlocked(true);
            }
        }

        setSyncEnabled(shouldEnableSync);
        syncService.setSyncEnabled(shouldEnableSync);
    }, [
        userId,
        isAuthenticated,
        isGuest,
        restoreMasterKey,
        readDeviceHeldKey,
        prepareForRemoteKeyGeneration,
        moveEverythingOffMasterKey,
        scheduleDatabaseInit,
        completeEncryptionMigration,
        finalizeDestructiveResetLocally,
        clearEncryptionTransitionToken,
    ]);

    // Ends a deferred key check (only `entry`, when given): its retries and
    // listeners stop and uploads held for it run.
    const stopDeferredKeyCheck = useCallback((entry?: DeferredKeyCheck) => {
        const current = deferredKeyCheckRef.current;
        if (!current || (entry && entry !== current)) return;
        deferredKeyCheckRef.current = null;
        current.timers.forEach(clearTimeout);
        current.unsubscribe.forEach((unsubscribe) => {
            try { unsubscribe(); } catch { /* already gone */ }
        });
        current.release();
    }, []);

    // Asks the server again for the state and bundle a launch check could not
    // finish. The same generation with a bundle for the open key ends the wait;
    // any other answer is decided by the full check (loadState), exactly as at
    // launch. A failed request keeps waiting for the next occasion.
    const recheckDeferredKey = useCallback(async (entry: DeferredKeyCheck) => {
        if (deferredKeyCheckRef.current !== entry || entry.inFlight) return;
        entry.inFlight = true;
        try {
            const forUser = entry.userId;
            const [transitionToken, localEpoch, storedGeneration] = await Promise.all([
                storage.getEncryptionTransitionToken(forUser),
                storage.getKeyEpoch(forUser),
                storage.getVaultGeneration(forUser),
            ]);
            const [serverState, serverBundle] = await Promise.all([
                e2eeApi.fetchState(transitionToken, LAUNCH_REQUEST_TIMEOUT_MS),
                e2eeApi.fetchKeyBundle(LAUNCH_REQUEST_TIMEOUT_MS),
            ]);
            if (deferredKeyCheckRef.current !== entry) return;
            const openKey = getMasterKey();
            const confirmed = !!serverState
                && serverState.enc_mode === 'e2ee'
                && !serverState.transition_state
                && localEpoch > 0
                && serverState.key_epoch === localEpoch
                && serverState.vault_generation === storedGeneration
                && !!serverBundle
                && isKeyBundle(serverBundle)
                && !!serverBundle.key_id
                && !!openKey
                && keyIdFromMasterKey(openKey) === serverBundle.key_id;
            if (confirmed && serverBundle) {
                console.log('[Encryption] Deferred key check confirmed the device key.');
                await storage.setKeyBundle(forUser, serverBundle);
                setBundle(serverBundle);
                setHasRemoteKeyBundle(true);
                stopDeferredKeyCheck(entry);
                return;
            }
            console.log('[Encryption] Deferred key check got another answer; reloading the encryption state.');
            let reconciliation = encryptionReconciliationInFlightRef.current;
            if (!reconciliation) {
                reconciliation = loadStateRef.current();
                encryptionReconciliationInFlightRef.current = reconciliation;
            }
            try {
                await reconciliation;
            } finally {
                if (encryptionReconciliationInFlightRef.current === reconciliation) {
                    encryptionReconciliationInFlightRef.current = null;
                }
            }
        } catch (error) {
            console.warn('[Encryption] Deferred key check failed; uploads keep waiting:', error);
        } finally {
            entry.inFlight = false;
        }
    }, [stopDeferredKeyCheck]);

    // Starts (or keeps) a deferred key check for `forUser`: uploads are held
    // until the server confirms the key, retried shortly, then whenever the app
    // comes back to the front or the network comes back.
    const startDeferredKeyCheck = useCallback((forUser: string) => {
        const current = deferredKeyCheckRef.current;
        // A reload that deferred again keeps the hold and the listeners it had.
        if (current?.userId === forUser) return;
        stopDeferredKeyCheck();
        const entry: DeferredKeyCheck = {
            userId: forUser,
            release: syncService.holdForKeyCheck(),
            timers: [],
            unsubscribe: [],
            inFlight: false,
        };
        deferredKeyCheckRef.current = entry;
        let elapsed = 0;
        for (const delay of DEFERRED_KEY_CHECK_RETRY_MS) {
            elapsed += delay;
            entry.timers.push(setTimeout(() => { void recheckDeferredKey(entry); }, elapsed));
        }
        try {
            const subscription = AppState.addEventListener('change', (nextState) => {
                if (nextState === 'active') void recheckDeferredKey(entry);
            });
            entry.unsubscribe.push(() => subscription.remove());
        } catch (error) {
            console.warn('[Encryption] AppState unavailable for the deferred key check:', error);
        }
        try {
            // Only a change from no connection to a connection: the first event
            // reports the current state.
            let connected: boolean | null = null;
            const unsubscribe = NetInfo.addEventListener((state) => {
                const nowConnected = !!state.isConnected && state.isInternetReachable !== false;
                const cameBack = connected === false && nowConnected;
                connected = nowConnected;
                if (cameBack) void recheckDeferredKey(entry);
            });
            entry.unsubscribe.push(unsubscribe);
        } catch (error) {
            console.warn('[Encryption] NetInfo unavailable for the deferred key check:', error);
        }
    }, [stopDeferredKeyCheck, recheckDeferredKey]);

    // Whichever way loadState finishes (it has many early exits), record the
    // account it finished for: automatic encryption setup waits for exactly that.
    const loadState = useCallback(async () => {
        loadedForUserRef.current = null;
        setLoadedForUser(null);
        // Every (re)load of an account may need the platform key again (signed out
        // and back in, reinstall).
        keyRestoreAttemptRef.current = null;
        const forUser = userId && isAuthenticated && !isGuest ? userId : null;
        const loadKey = `${userId ?? ''}|${isAuthenticated}|${isGuest}`;
        setLocalReadyKey(null);
        resetLaunchKey(userId);
        const markLocalReady = () => {
            setLocalReadyKey(loadKey);
            settleLaunchKey(userId);
        };
        let releaseSyncHold: (() => void) | null = null;
        let keyCheckDeferred = false;
        try {
            await loadStateInner(() => {
                releaseSyncHold ??= syncService.holdForKeyCheck();
            }, () => {
                keyCheckDeferred = true;
            }, markLocalReady);
        } finally {
            // However loading ended, what can be read is decided now.
            markLocalReady();
            // A deferred key check takes over holding uploads before the launch
            // hold goes; any other outcome ends a check left from before.
            if (keyCheckDeferred && forUser) startDeferredKeyCheck(forUser);
            else stopDeferredKeyCheck();
            // Whatever was decided (and however loading ended), syncs skipped
            // meanwhile run now.
            (releaseSyncHold as (() => void) | null)?.();
            loadedForUserRef.current = forUser;
            setLoadedForUser(forUser);
        }
    }, [loadStateInner, userId, isAuthenticated, isGuest, startDeferredKeyCheck, stopDeferredKeyCheck]);
    loadStateRef.current = loadState;

    // The account state `status` was last loaded for. Until the effect below
    // starts a load, `status` still describes the previous one (no user yet at
    // launch, or a guest), so it is reported as loading.
    const stateKey = `${userId ?? ''}|${isAuthenticated}|${isGuest}`;
    const [statusKey, setStatusKey] = useState<string | null>(null);
    // The account whose notes this device can already read (key kept here restored,
    // or none needed), while the server's answer may still be awaited.
    const [localReadyKey, setLocalReadyKey] = useState<string | null>(null);
    useEffect(() => {
        setStatusKey(stateKey);
        void loadState();
    }, [loadState, stateKey]);
    // A deferred key check does not outlive the provider.
    useEffect(() => () => stopDeferredKeyCheck(), [stopDeferredKeyCheck]);

    // When the server rejects a write because the account encryption mode changed
    // underneath us, or reports a new mode in an otherwise successful pull,
    // reconcile by reloading the authoritative state. SyncService awaits this
    // callback and does not apply the stale-mode response or advance its cursor.
    useEffect(() => {
        syncService.registerEncryptionConflictHandler(async (info) => {
            console.log('[Encryption] Server reported encryption-mode mismatch; reconciling.', info);

            let reconciliation = encryptionReconciliationInFlightRef.current;
            if (!reconciliation) {
                reconciliation = loadState();
                encryptionReconciliationInFlightRef.current = reconciliation;
            }

            try {
                await reconciliation;
            } finally {
                if (encryptionReconciliationInFlightRef.current === reconciliation) {
                    encryptionReconciliationInFlightRef.current = null;
                }
            }
        });
        return () => syncService.registerEncryptionConflictHandler(null);
    }, [loadState]);

    const resumePendingEncryptionMigration = useCallback(async () => {
        if (!userId || !isAuthenticated || isGuest || !hasMasterKey()) return;

        const pendingMigrationState = await storage.getEncryptionMigrationState(userId);
        if (!pendingMigrationState) return;

        try {
            const completed = await completeEncryptionMigration(userId);
            if (completed) {
                scheduleDatabaseInit(userId);
            }
        } catch (error) {
            console.warn('[Encryption] Failed to resume pending E2EE migration:', error);
        }
    }, [userId, isAuthenticated, isGuest, completeEncryptionMigration, scheduleDatabaseInit]);

    useEffect(() => {
        if (!userId || !isAuthenticated || isGuest) return;

        return keepResuming(
            resumePendingEncryptionMigration,
            async () => !!await storage.getEncryptionMigrationState(userId),
        );
    }, [userId, isAuthenticated, isGuest, resumePendingEncryptionMigration]);

    const enableE2EE = useCallback(async (
        secret: string,
        mode: SecretMode = 'passphrase',
        onProgress?: EncryptionProgressCallback,
        presetMasterKey?: Uint8Array,
    ) => {
        if (!isAuthenticated || isGuest) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }
        if (!userId) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }

        await refuseWhileTurningOff(userId);
        const existingMigration = await storage.getEncryptionMigrationState(userId);
        if (existingMigration) {
            const resumed = await completeEncryptionMigration(userId, onProgress);
            if (!resumed) {
                // Without the key the pending setup cannot go on by itself.
                if (!hasMasterKey()) throw encryptionError('encryption_locked', 'EncryptionLockedError');
                throw encryptionError('encryption_migration_pending', 'EncryptionMigrationPendingError');
            }
            return;
        }

        const existingServerState = await e2eeApi.fetchState();
        if (existingServerState?.enc_mode === 'e2ee') {
            throw encryptionError('encryption_already_on', 'EncryptionAlreadyOnError');
        }

        const validationError = getSecretValidationError(secret, mode);
        if (validationError) {
            throw new Error(validationError);
        }

        const normalizedSecret = normalizeSecretInput(secret, mode);
        const reportProgress = createProgressReporter(onProgress);
        
        // PROTECTION: Enable deletion guard during encryption setup.
        setDeletionGuard(true);
        
        try {
            reportProgress(5);
            // STEP 1: Create the master key FIRST so all subsequent operations use it
            const onKdf = (kdfProgress: number) => reportProgress(5 + kdfProgress * 75);
            const { bundle: newBundle, masterKey } = presetMasterKey
                ? { bundle: await wrapMasterKey(presetMasterKey, normalizedSecret, mode, onKdf), masterKey: presetMasterKey }
                : await createKeyBundle(normalizedSecret, mode, onKdf);
            await rescueBeforeReplacingKey(userId, masterKey);
            // The old key has nothing left to open: that rescue is over too.
            await storage.setRemoteDisableRescuePending(userId, false);
            setKeyRescuePaused(false);
            // Kept on this phone before anything is encrypted with it: a key that is
            // only in memory would take every note with it when the app closes.
            await persistMasterKey(userId, masterKey);
            if (await storage.getStoredMasterKey(userId) !== bytesToHex(masterKey)) {
                console.warn('[Encryption] The key store did not keep the new key; encryption not turned on.');
                throw new LocalSaveError(null);
            }
            setMasterKey(masterKey);
            reportProgress(80);

            // STEP 2: Persist the key material before switching mode. If the app
            // is killed after this point, the pending migration can be resumed.
            await storage.clearSyncResetBlocked(userId);
            setRecoveryCode(recoveryCodeFromMasterKey(masterKey));
            setSyncUnlocked(true);
            await storage.setKeyBundle(userId, newBundle);
            await storage.setEncryptionMigrationState(userId, 'local');

            // STEP 3: Switch crypto mode to E2EE now that the resume state exists.
            await storage.setSyncEnabled(true, userId);
            await storage.setCryptoMode('e2ee', userId);
            setCryptoMode('e2ee');
            setMode('e2ee');
            setSyncEnabled(true);
            syncService.setSyncEnabled(true);
            setBundle(newBundle);
            setStatus('ready');
            reportProgress(84);

            const completed = await completeEncryptionMigration(userId, reportProgress);
            if (!completed) {
                throw encryptionError('encryption_migration_pending', 'EncryptionMigrationPendingError');
            }

            scheduleDatabaseInit(userId);
        } finally {
            // ALWAYS disable the guard after setup.
            setDeletionGuard(false);
        }
    }, [isAuthenticated, isGuest, userId, resetRecoveryPending, scheduleDatabaseInit, persistMasterKey, rescueBeforeReplacingKey, completeEncryptionMigration]);

    // The master key is random; its 24-word form is the recovery key. The escrowed
    // bundle is wrapped with that same key, so typing it (or scanning its QR) on a
    // new phone unlocks the notes through either unlock path.
    const enableE2EEWithRecoveryKey = useCallback(async (onProgress?: EncryptionProgressCallback) => {
        if (!userId) throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        if (enableInFlightRef.current) throw encryptionError('encryption_busy', 'EncryptionBusyError');
        enableInFlightRef.current = true;
        try {
            await refuseWhileTurningOff(userId);
            const masterKey = await ExpoCrypto.getRandomBytesAsync(32);
            const recoveryKey = recoveryCodeFromMasterKey(masterKey);
            await storage.setRecoveryKeySaved(userId, false);
            await enableE2EE(recoveryKey, 'recovery_code', onProgress, masterKey);
            await storage.setAutoEncryptionOptOut(userId, false);
            // Shown only now: the bundle is published and this key is the account's.
            if (loadedForUserRef.current === userId) setRecoveryKeyNeedsSaving(true);
        } finally {
            enableInFlightRef.current = false;
        }
    }, [userId, enableE2EE]);

    const confirmRecoveryKeySaved = useCallback(async () => {
        setRecoveryKeyNeedsSaving(false);
        if (userId) await storage.setRecoveryKeySaved(userId, true);
    }, [userId]);

    const setupWithRecoveryCode = useCallback(async (code: string) => {
        if (!isAuthenticated || isGuest || !userId) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }

        const normalized = normalizeSecretInput(code, 'recovery_code');
        let mk: Uint8Array;
        try {
            mk = masterKeyFromRecoveryCode(normalized);
        } catch (error) {
            console.warn('[Encryption] Recovery key could not be read:', error);
            throw encryptionError('wrong_recovery_key', 'WrongRecoveryKeyError');
        }
        if (bundle?.key_id && keyIdFromMasterKey(mk) !== bundle.key_id) {
            throw encryptionError('wrong_recovery_key', 'WrongRecoveryKeyError');
        }
        await rescueBeforeReplacingKey(userId, mk);
        await storage.setRecoveryKeySaved(userId, true);

        // To protect the Master Key even when using a Recovery Code for entry,
        // we should ideally ask for a local Passphrase to wrap it for storage.
        // For now, we'll use the roadmap's "Lock with Biometrics" approach (Phase 2).
        // For Phase 1, we'll store it wrapped with the device key.
        
        setMasterKey(mk);
        setRecoveryCode(recoveryCodeFromMasterKey(mk));
        setSyncUnlocked(true);
        await persistMasterKey(userId, mk);

        // Entering a recovery code means the account is e2ee — switch this device
        // to e2ee mode so re-encryption uses the master key and sync never emits
        // plaintext (which the server would now reject).
        await storage.setCryptoMode('e2ee', userId);
        setCryptoMode('e2ee');
        setMode('e2ee');

        // When using recovery code, we don't necessarily have a server bundle yet,
        // or we might want to create one using a dummy passphrase or similar.
        // But the roadmap says: "Вводит Код восстановления -> Новое устройство расшифровывает данные".

        await storage.setSyncEnabled(true, userId);
        setSyncEnabled(true);
        syncService.setSyncEnabled(true);
        setStatus('ready');
        scheduleDatabaseInit(userId);

        const pendingMigrationState = await storage.getEncryptionMigrationState(userId);
        if (pendingMigrationState) {
            await completeEncryptionMigration(userId);
        } else {
            // Ensure local data is re-encrypted with the restored key
            await forceReencryptionLocal(userId);
            try {
                await syncService.resetSyncState(userId);
                await syncService.syncNowAndWait('manual');
            } catch (error) {
                console.warn('[Encryption] Failed to refresh sync after recovery code setup:', error);
            }
        }
    }, [isAuthenticated, isGuest, userId, bundle, persistMasterKey, rescueBeforeReplacingKey, scheduleDatabaseInit, completeEncryptionMigration]);

    // Encryption was turned off elsewhere: everything here moves off the old key,
    // then the key goes and ordinary sync resumes. Throws while something still
    // needs the key; nothing is lost then and it can be run again.
    const finishRemoteDisableRescue = useCallback(async (
        currentUserId: string,
        stillCurrent: () => boolean = () => true,
    ): Promise<void> => {
        setCryptoMode('local');
        setMode('local');
        await storage.setCryptoMode('local', currentUserId);
        await moveEverythingOffMasterKey(currentUserId);
        // Another account was opened meanwhile: this one is finished at its next launch.
        if (!stillCurrent()) return;
        await storage.setRemoteDisableRescuePending(currentUserId, false);
        setKeyRescuePaused(false);
        await clearEncryptionTransitionToken(currentUserId);
        clearMasterKey();
        await storage.removeStoredMasterKey(currentUserId);
        await storage.removeKeyBundle(currentUserId);
        setBundle(null);
        setHasRemoteKeyBundle(false);
        setRecoveryCode(null);
        setSyncUnlocked(true);
        setStatus('ready');
        const resumeSync = await storage.getSyncEnabled(currentUserId) !== false;
        setSyncEnabled(resumeSync);
        syncService.setSyncEnabled(resumeSync);
        scheduleDatabaseInit(currentUserId);
        if (resumeSync) {
            void syncService.pullAllFromServer(currentUserId)
                .catch((error) => console.warn('[Encryption] Standard sync refresh after local rescue failed:', error));
        }
    }, [moveEverythingOffMasterKey, clearEncryptionTransitionToken, scheduleDatabaseInit]);

    const unlock = useCallback(async (secret: string, onProgress?: EncryptionProgressCallback) => {
        if (!secret.trim()) {
            throw new Error('Access key is required.');
        }
        if (!bundle) {
            console.warn('[Encryption] Unlock asked without a key bundle.');
            throw encryptionError('unlock_failed', 'UnlockFailedError');
        }
        const reportProgress = createProgressReporter(onProgress);

        let resolvedMasterKey: Uint8Array;
        try {
            reportProgress(10);
            resolvedMasterKey = await unwrapMasterKeyAsync(
                bundle,
                secret,
                (kdfProgress) => reportProgress(8 + kdfProgress * 80),
            );
            reportProgress(88);
        } catch (error: any) {
            const message = String(error?.message || '').toLowerCase();
            if (message.includes('invalid access key') || message.includes('invalid tag')) {
                throw encryptionError('wrong_passphrase', 'WrongPassphraseError');
            }
            throw error;
        }

        if (userId) await rescueBeforeReplacingKey(userId, resolvedMasterKey);
        setMasterKey(resolvedMasterKey);
        setRecoveryCode(recoveryCodeFromMasterKey(resolvedMasterKey));
        setSyncUnlocked(true);
        if (userId) {
            await persistMasterKey(userId, resolvedMasterKey);
            // Only a verified recovery key proves it was saved. Do this before
            // publishing ready, so recovery never opens the first-setup prompt.
            if (bundle.secret_mode === 'recovery_code') {
                await storage.setRecoveryKeySaved(userId, true);
            }

            // The server vault may have been destructively reset while this
            // device was locked. The local bundle can still unlock its retained
            // copy, but that copy must be isolated before any sync resumes.
            if (await storage.getResetRecoveryPending(userId)) {
                setCryptoMode('local');
                setMode('local');
                await storage.setCryptoMode('local', userId);
                await moveEverythingOffMasterKey(userId);
                await archiveSyncedNotesAfterReset(userId);
                await storage.setRemoteDisableRescuePending(userId, false);
                clearMasterKey();
                await storage.removeStoredMasterKey(userId);
                await storage.removeKeyBundle(userId);
                setBundle(null);
                setHasRemoteKeyBundle(false);
                setRecoveryCode(null);
                // Only refreshes the local counters: the rescue above is done, so a
                // failed read must not stop the unlock from finishing.
                const resetServerState = await e2eeApi.fetchState().catch(() => null);
                if (resetServerState) {
                    syncService.setVaultGeneration(resetServerState.vault_generation);
                    await storage.setVaultGeneration(userId, resetServerState.vault_generation);
                    syncService.setKeyEpoch(resetServerState.key_epoch);
                    await storage.setKeyEpoch(userId, resetServerState.key_epoch);
                }
                setSyncUnlocked(true);
                setStatus('ready');
                await storage.setSyncEnabled(false, userId);
                setSyncEnabled(false);
                syncService.setSyncEnabled(false);
                scheduleDatabaseInit(userId);
                reportProgress(100);
                return;
            }

            if (await storage.getRemoteDisableRescuePending(userId)) {
                // The account was converted to standard sync on another
                // device. This passphrase is needed only to rescue this
                // device's old local ciphertext; never re-enable E2EE or upload
                // it until it has been rewrapped with the device key.
                await finishRemoteDisableRescue(userId);
                reportProgress(100);
                return;
            }
            // Unlocking always means the account is e2ee — make sure outgoing sync
            // encrypts with the master key (never emits plaintext to the server).
            await storage.setCryptoMode('e2ee', userId);
        }
        setCryptoMode('e2ee');
        setMode('e2ee');
        reportProgress(92);
        setStatus('ready');

        if (!hasMasterKey()) {
            throw encryptionError('unlock_failed', 'UnlockFailedError');
        }

        if (userId) {
            scheduleDatabaseInit(userId);
            const pendingMigrationState = await storage.getEncryptionMigrationState(userId);
            if (pendingMigrationState) {
                await completeEncryptionMigration(userId, (migrationProgress) => {
                    const normalizedMigrationProgress = Math.max(86, migrationProgress);
                    reportProgress(92 + ((normalizedMigrationProgress - 86) / 14) * 8);
                });
            } else {
                try {
                    reportProgress(96);
                    // A device unlocking an account that was migrated elsewhere
                    // must not mark every stale local copy dirty: doing so turns
                    // a read-only key transition into avoidable version conflicts.
                    // Reset only the cursor; genuinely local edits already carry
                    // dirty=1 and will still be uploaded with the active key.
                    await syncService.pullAllFromServer(userId);
                } catch (error) {
                    console.warn('[Encryption] Failed to refresh sync after unlock:', error);
                }
            }
        }
        reportProgress(100);
    }, [
        bundle,
        userId,
        scheduleDatabaseInit,
        persistMasterKey,
        moveEverythingOffMasterKey,
        rescueBeforeReplacingKey,
        completeEncryptionMigration,
        finishRemoteDisableRescue,
    ]);

    const changePin = useCallback(async (secret: string, onProgress?: EncryptionProgressCallback) => {
        if (!isAuthenticated || isGuest) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }
        if (!userId) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }
        if (!hasMasterKey()) {
            throw encryptionError('encryption_locked', 'EncryptionLockedError');
        }

        const validationError = getSecretValidationError(secret, 'passphrase');
        if (validationError) {
            throw new Error(validationError);
        }

        const currentMasterKey = getMasterKey();
        if (!currentMasterKey) {
            throw encryptionError('encryption_locked', 'EncryptionLockedError');
        }
        const reportProgress = createProgressReporter(onProgress);

        const normalizedSecret = normalizeSecretInput(secret, 'passphrase');
        await storage.clearSyncResetBlocked(userId);
        reportProgress(20);

        const newBundle = await wrapMasterKey(
            currentMasterKey,
            normalizedSecret,
            'passphrase',
            (kdfProgress) => reportProgress(8 + kdfProgress * 80),
        );
        reportProgress(88);
        await e2eeApi.setConfig('standard');
        await e2eeApi.storeKeyBundle(newBundle);
        reportProgress(94);

        await storage.setKeyBundle(userId, newBundle);
        setBundle(newBundle);
        setHasRemoteKeyBundle(true);
        reportProgress(100);
    }, [isAuthenticated, isGuest, userId]);

    const setSyncEnabledPreference = useCallback(async (enabled: boolean) => {
        if (!isAuthenticated || isGuest) {
            throw encryptionError('sync_sign_in_required', 'SyncSignInRequiredError');
        }
        if (!userId) {
            throw encryptionError('sync_sign_in_required', 'SyncSignInRequiredError');
        }
        if (enabled && await storage.getResetRecoveryPending(userId)) {
            throw encryptionError('reset_archive_choice_needed', 'ResetArchiveChoiceNeededError');
        }
        if (enabled && await storage.getRemoteDisableRescuePending(userId)) {
            // The key is here and only the space was missing: goes on now, or says so.
            if (!keyRescuePaused) throw encryptionError('previous_key_needed', 'PreviousKeyNeededError');
            await retryKeyRescueRef.current();
        }
        // Turned on for an account that should be encrypted by default: nothing
        // goes up until automatic setup has decided (as at launch).
        if (enabled && shouldHoldUploadsForAutoEncryption({
            signedIn: true,
            syncOn: true,
            cryptoMode: getCryptoMode(),
            migrationPending: !!(await storage.getEncryptionMigrationState(userId)),
            resetRecoveryPending: false,
            optedOut: await storage.getAutoEncryptionOptOut(userId),
        })) {
            syncService.holdForEncryptionSetup(Number.POSITIVE_INFINITY);
        }
        await storage.setSyncEnabled(enabled, userId);
        setSyncEnabled(enabled);
        syncService.setSyncEnabled(enabled);
    }, [isAuthenticated, isGuest, userId, keyRescuePaused]);

    const keepResetArchiveLocal = useCallback(async (): Promise<void> => {
        if (!userId) throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        await finalizeResetArchiveAsLocal(userId);
        await storage.setResetRecoveryPending(userId, false);
        await storage.setRemoteDisableRescuePending(userId, false);
        setResetRecoveryPending(false);
        await storage.setSyncEnabled(false, userId);
        setSyncEnabled(false);
        syncService.setSyncEnabled(false);
        scheduleDatabaseInit(userId);
    }, [userId, scheduleDatabaseInit]);

    const resumeStandardSyncAfterReset = useCallback(async (): Promise<void> => {
        if (!isAuthenticated || isGuest || !userId) {
            throw encryptionError('sync_sign_in_required', 'SyncSignInRequiredError');
        }
        if (mode === 'e2ee' || hasMasterKey()) {
            throw encryptionError('encryption_locked', 'EncryptionLockedError');
        }

        await promoteResetArchiveToSync(userId);
        await storage.setResetRecoveryPending(userId, false);
        await storage.setRemoteDisableRescuePending(userId, false);
        setResetRecoveryPending(false);
        await storage.setSyncEnabled(true, userId);
        setSyncEnabled(true);
        syncService.setSyncEnabled(true);
        await syncService.resetSyncState(userId);
        await syncService.syncNowAndWait('manual', true);
        scheduleDatabaseInit(userId);
    }, [isAuthenticated, isGuest, userId, mode, scheduleDatabaseInit]);

    // `decision`: what to do with protected notes, as just answered (null: not
    // asked yet); 'resume': go on with the one kept from before the restart.
    const resetSync = useCallback(async (
        decision: ProtectedNotesDecision | null | 'resume',
    ): Promise<{ purged: boolean; syncSucceeded: boolean }> => {
        if (!isAuthenticated || isGuest) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }
        if (!userId) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }

        // Disabling encryption must operate over the WHOLE account, not just the
        // notes that happen to live on this device — otherwise notes that exist
        // only on the server stay ciphertext after the key bundle is deleted and
        // become permanently unreadable. Required ordering:
        //   1. (key present) pull every server note locally and decrypt it
        //   2. flip the account to enc_mode='off' so the server accepts plaintext
        //   3. re-encrypt locally with the device key and push plaintext for all
        //   4. only after everything is plaintext on the server, delete the key
        if (!hasMasterKey()) {
            throw encryptionError('encryption_locked', 'EncryptionLockedError');
        }

        if (disableTransitionInFlightRef.current) {
            throw encryptionError('encryption_busy', 'EncryptionBusyError');
        }
        disableTransitionInFlightRef.current = true;
        let transitionToken: string;
        let protectedDecision: ProtectedNotesDecision | null = null;
        const previousSyncEnabled = await storage.getSyncEnabled(userId).catch(() => null);
        // Resumed after the server switched: true also while the server cannot be asked.
        let serverDisabled = false;
        try {
            serverDisabled = await storage.getEncryptionTransitionKind(userId) === 'disable'
                && !!await storage.getEncryptionTransitionToken(userId)
                && await storage.getCryptoMode(userId) === 'local';
            // Kept before the token: a resumed disable never finds an answer
            // given for an earlier one.
            if (decision !== 'resume') await storage.setProtectedNotesDecision(userId, decision);
            protectedDecision = decision === 'resume' ? await storage.getProtectedNotesDecision(userId) : decision;
            transitionToken = await ensureEncryptionTransitionToken(userId, 'disable');
        } catch (error) {
            disableTransitionInFlightRef.current = false;
            throw error;
        }
        setDeletionGuard(true);

        let syncSucceeded = false;
        let keyDeleted = false;
        // Stopped before anything was changed, to ask or tell the person something:
        // nothing may go on by itself afterwards, and sync stays as it was.
        let notBegun = false;
        const stopBeforeStart = async (): Promise<void> => {
            await storage.setProtectedNotesDecision(userId, null);
            if (serverDisabled) return;
            notBegun = true;
            await clearEncryptionTransitionToken(userId);
        };
        // Protected notes never go up as plain text on their own, and the server
        // cannot keep them encrypted. An answer covers the notes it was given for.
        const requireDecision = async (ids: string[]): Promise<void> => {
            if (ids.every((id) => protectedDecision?.ids.includes(id))) return;
            await stopBeforeStart();
            throw new ProtectedNotesDecisionNeededError({ ids, disableStarted: serverDisabled });
        };
        const pullWholeAccount = async (): Promise<void> => {
            try {
                await syncService.pullAllFromServer(userId);
                await syncService.ensureAllRemoteAudioAvailable(userId);
                console.log('[Encryption] Full pre-reset pull completed');
            } catch (err) {
                // If we cannot guarantee we have the whole account locally, abort
                // rather than risk orphaning encrypted notes on the server.
                console.warn('[Encryption] Pre-reset pull failed — aborting reset to avoid data loss', err);
                // Says what is missing: a recording that lies only on the server.
                if ((err as Error | null)?.name === 'AudioNotDownloadedError') throw err;
                throw encryptionError('encryption_server_failed', 'EncryptionServerError');
            }
        };
        const deleteKeyMaterial = async (): Promise<void> => {
            // Once more, right before the point of no return: whatever was still
            // being saved under the key while the notes went up.
            await moveEverythingOffMasterKey(userId);
            const deleteResult = await e2eeApi.deleteKeyBundle();
            if (deleteResult !== 'deleted') {
                console.warn('[Encryption] Server could not confirm deletion of the encryption key:', deleteResult);
                throw encryptionError('encryption_server_failed', 'EncryptionServerError');
            }
            await clearEncryptionTransitionToken(userId);
            await storage.setProtectedNotesDecision(userId, null);
            // Nothing here needs the key any more: sync must not wait for a rescue at the next launch.
            await storage.setRemoteDisableRescuePending(userId, false);
            setKeyRescuePaused(false);
            await storage.removeKeyBundle(userId);
            await storage.removeStoredMasterKey(userId);
            clearMasterKey();
            // Last: until here the key may still be needed, also after a reinstall.
            void removeKeyBackup(userId);
            setBundle(null);
            setHasRemoteKeyBundle(false);
            setStatus('uninitialized');
            keyDeleted = true;
        };
        try {
            await storage.clearEncryptionMigrationState(userId);
            const initialState = await e2eeApi.fetchState(transitionToken);
            if (!initialState) {
                console.warn('[Encryption] Server encryption state is unavailable; disable not started.');
                throw encryptionError('encryption_server_failed', 'EncryptionServerError');
            }
            // Resumed after the server switched: whatever stops this run, the
            // account stays off encryption.
            serverDisabled = initialState.enc_mode === 'off';
            if (serverDisabled) setTurningOff(true);
            if (initialState.transition_state && !initialState.transition_owned) {
                console.warn('[Encryption] Another device is changing encryption:', initialState.transition_state);
                throw encryptionError('encryption_busy_elsewhere', 'EncryptionBusyElsewhereError');
            }
            if (initialState.transition_state === 'enabling_e2ee') {
                console.warn('[Encryption] Encryption setup on this device is not finished; disable not started.');
                throw encryptionError('encryption_busy', 'EncryptionBusyError');
            }

            // Crash recovery: server validation may have completed immediately
            // before this device removed the retained bundle. Re-audit the
            // plaintext dataset and finish only the irreversible key cleanup.
            if (initialState.enc_mode === 'off' && !initialState.transition_state) {
                serverDisabled = true;
                await storage.setAutoEncryptionOptOut(userId, true);
                await clearWidgetSnapshots();
                setCryptoMode('local');
                setMode('local');
                await storage.setCryptoMode('local', userId);
                await moveEverythingOffMasterKey(userId);
                await e2eeApi.validateDataMode('off', transitionToken);
                await clearPendingDecryptSync(userId);
                syncSucceeded = true;
                await deleteKeyMaterial();
                return { purged: true, syncSucceeded: true };
            }

            // --- STEP 1: capture server-only notes while still E2EE + unlocked.
            syncService.setSyncEnabled(true);
            await pullWholeAccount();

            // Asked with the whole account in hand and before anything irreversible.
            await requireDecision(await syncService.protectedNotesOnServer(userId));

            // Versions of notes deleted by older apps, still encrypted on the server:
            // while one is there the account can never leave encryption.
            if (!serverDisabled) {
                let orphans: { deleted: number; inTrash: number };
                try {
                    orphans = await syncService.deleteOrphanedVersions(userId);
                } catch (err) {
                    console.warn('[Encryption] Versions of deleted notes could not be removed; encryption stays on.', err);
                    if ((err as Error | null)?.name === 'EncryptionChangedError') throw err;
                    throw encryptionError('encryption_server_failed', 'EncryptionServerError');
                }
                if (orphans.inTrash > 0) {
                    // The note may still be restored: not ours to delete.
                    await stopBeforeStart();
                    throw encryptionError('versions_in_trash', 'VersionsInTrashError');
                }
                if (orphans.deleted > 0) await pullWholeAccount();
            }

            // The recordings first: they are what a full phone has no room for, and
            // the account is still encrypted if this stops here. Either key reads
            // them on this phone, so nothing changes for the notes meanwhile.
            const { unreadableFiles } = await moveEverythingOffMasterKey(userId, { recordingsOnly: true });
            // A synced recording whose copy here is damaged or gone comes from the
            // server again, while the key still opens it there.
            if (await syncService.dropUnusableAudioCopies(userId, unreadableFiles) > 0) {
                try {
                    await syncService.ensureAllRemoteAudioAvailable(userId);
                } catch (err) {
                    console.warn('[Encryption] A recording could not be downloaded again; encryption stays on.', err);
                    if ((err as Error | null)?.name === 'AudioNotDownloadedError') throw err;
                    throw encryptionError('encryption_server_failed', 'EncryptionServerError');
                }
            }
            // Which notes are protected may have changed while the recordings were
            // re-encrypted (minutes): the answer is applied to what is protected now,
            // and a note it does not cover is asked about before the server switches.
            // The server copy of a note kept here only is deleted below, so this phone
            // must hold all of it: as of `coveredAt`, the point up to which it has taken
            // the server's changes. Once more has come in (another device replaced a
            // recording: only its size is known here until it downloads), every note is
            // checked again.
            const covered = new Set<string>();
            let coveredAt = -1;
            const coverProtectedNotes = async (): Promise<number> => {
                for (;;) {
                    const seq = syncService.getServerSeqSnapshot();
                    if (seq !== coveredAt) covered.clear();
                    coveredAt = seq;
                    const protectedNow = await syncService.protectedNotesOnServer(userId);
                    await requireDecision(protectedNow);
                    const unchecked = protectedNow.filter((id) => !covered.has(id));
                    if (unchecked.length === 0) return coveredAt;
                    if (protectedDecision?.choice === 'keep_local') await syncService.ensureNotesCompleteHere(userId, unchecked);
                    unchecked.forEach((id) => covered.add(id));
                }
            };
            await coverProtectedNotes();

            // --- STEP 2: flip account encryption OFF (bumps key epoch). After
            // this the server rejects ciphertext writes and accepts plaintext.
            // Written before it: automatic setup must not bring encryption back,
            // also when the app is closed right after.
            await storage.setAutoEncryptionOptOut(userId, true);
            try {
                const currentState = await e2eeApi.fetchState(transitionToken);
                const canResumeDisable = currentState?.enc_mode === 'off'
                    && currentState.transition_state === 'disabling_e2ee'
                    && currentState.transition_owned;
                if (!currentState || (currentState.enc_mode !== 'e2ee' && !canResumeDisable)) {
                    console.warn('[Encryption] Server encryption state changed before disable:', currentState);
                    throw encryptionError('encryption_changed', 'EncryptionChangedError');
                }
                // The server refuses if anything came after what was checked.
                const state = await e2eeApi.disableAtSnapshot(
                    currentState.key_epoch,
                    await coverProtectedNotes(),
                    transitionToken,
                );
                serverDisabled = state.enc_mode === 'off';
                if (serverDisabled) setTurningOff(true);
                syncService.setKeyEpoch(state.key_epoch);
                await storage.setKeyEpoch(userId, state.key_epoch);
                syncService.setVaultGeneration(state.vault_generation);
                await storage.setVaultGeneration(userId, state.vault_generation);
            } catch (err) {
                console.warn('[Encryption] Failed to set account encryption off on server', err);
                throw err;
            }
            // Home-screen widgets must not keep showing note text from before.
            await clearWidgetSnapshots();

            // --- STEP 3: decrypt locally + push plaintext for the whole set.
            setCryptoMode('local');
            setMode('local');
            await storage.setCryptoMode('local', userId);
            // Again as they are now: one whose protection was taken off meanwhile syncs
            // like any other; one protected only now waits for an answer of its own.
            for (const id of await syncService.protectedNotesOnServer(userId)) {
                if (!covered.has(id)) continue;
                await updateSyncStateLocal(userId, 'notes', id, {
                    ...(protectedDecision?.choice === 'unprotect'
                        ? { is_protected: false }
                        : { storage_scope: 'local_only', pending_server_delete: true }),
                    dirty: true,
                    synced: 0,
                    updated_at: new Date().toISOString(),
                });
            }
            await moveEverythingOffMasterKey(userId, { markDirty: true });
            await syncService.markAllLocalAudioForResync(userId, { keepPlain: true });
            console.log('[Encryption] Everything on this phone is off the master key');

            await setPendingDecryptSync(userId);
            await syncService.resetSyncState(userId, { keepAudio: true });
            await syncService.syncNowAndWait('manual', true);
            await syncService.syncAudioNowAndWait();

            const stillPending = await syncService.hasUnsyncedChanges(userId);
            if (!stillPending) {
                await e2eeApi.validateDataMode('off', transitionToken);
                await clearPendingDecryptSync(userId);
                syncSucceeded = true;
                console.log('[Encryption] Plaintext push completed — server fully decrypted');
            } else {
                console.warn('[Encryption] Some plaintext notes still pending; key retained for retry');
            }

            // --- STEP 4: only delete the key bundle once everything is plaintext.
            if (syncSucceeded) {
                await deleteKeyMaterial();
                try {
                    await e2eeApi.setConfig('standard');
                } catch (error) {
                    console.warn('[Encryption] Failed to reset server sync mode:', error);
                }
            } else {
                // Encryption is logically off but the local key is kept so a later
                // retry (network restore / app resume) can finish pushing plaintext
                // before the irreversible key deletion.
                setStatus('ready');
            }
        } finally {
            disableTransitionInFlightRef.current = false;
            setDeletionGuard(false);
            // Standard sync does not require a master key. Once disable is
            // complete, the account must not remain visually "locked" merely
            // because the obsolete local key was removed.
            setSyncUnlocked(true);
            if (serverDisabled) {
                setCryptoMode('local');
                setMode('local');
                await storage.setCryptoMode('local', userId);
            } else {
                setCryptoMode('e2ee');
                setMode('e2ee');
                await storage.setCryptoMode('e2ee', userId);
            }
            const syncOn = notBegun ? previousSyncEnabled !== false : true;
            await storage.setSyncEnabled(syncOn, userId);
            setSyncEnabled(syncOn);
            syncService.setSyncEnabled(syncOn);
        }

        setProtectedNotesQuestion(null);
        return { purged: keyDeleted, syncSucceeded };
    }, [
        isAuthenticated,
        isGuest,
        userId,
        moveEverythingOffMasterKey,
        ensureEncryptionTransitionToken,
        clearEncryptionTransitionToken,
    ]);

    /** What stopped it, null when it finished or there was nothing to resume. */
    const resumePendingDisable = useCallback(async (): Promise<unknown> => {
        if (
            !userId
            || !isAuthenticated
            || isGuest
            || status === 'loading'
            || !hasMasterKey()
            || disableTransitionInFlightRef.current
        ) {
            return null;
        }
        const [kind, token] = await Promise.all([
            storage.getEncryptionTransitionKind(userId),
            storage.getEncryptionTransitionToken(userId),
        ]);
        if (kind !== 'disable' || !token) {
            setProtectedNotesQuestion(null);
            return null;
        }
        try {
            await resetSync('resume');
            return null;
        } catch (error) {
            // Not begun on the server: encryption simply stays on, as after "Cancel".
            if (error instanceof ProtectedNotesDecisionNeededError && error.question.disableStarted) {
                setProtectedNotesQuestion(error.question);
            }
            // Off on the server, and this phone had no room for the rest of it.
            if ((error as Error | null)?.name === 'EncryptionRescueIncompleteError' && getCryptoMode() === 'local') {
                setKeyRescuePaused(true);
            }
            console.warn('[Encryption] Pending encryption disable remains paused:', error);
            return error;
        }
    }, [userId, isAuthenticated, isGuest, status, resetSync]);

    // The question of one account is never put to another.
    useEffect(() => setProtectedNotesQuestion(null), [userId]);

    const retryKeyRescue = (): Promise<void> => {
        const forUser = userId;
        if (!forUser || !keyRescuePaused) return Promise.resolve();
        keyRescueRetryRef.current ??= (async () => {
            try {
                // Turned off on this phone: the rest of that, the server's key included.
                if (await storage.getEncryptionTransitionKind(forUser) === 'disable'
                    && await storage.getEncryptionTransitionToken(forUser)) {
                    const error = await resumePendingDisable();
                    if (error && !(error instanceof ProtectedNotesDecisionNeededError)) throw error;
                } else if (hasMasterKey() && loadedForUserRef.current === forUser) {
                    await finishRemoteDisableRescue(forUser, () => loadedForUserRef.current === forUser);
                }
            } finally {
                keyRescueRetryRef.current = null;
            }
        })();
        return keyRescueRetryRef.current;
    };
    const retryKeyRescueRef = useRef(retryKeyRescue);
    retryKeyRescueRef.current = retryKeyRescue;

    // Space may have been freed in the system settings: go on when the app comes back.
    useEffect(() => {
        if (!keyRescuePaused) return;
        const subscription = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'active') void retryKeyRescueRef.current().catch(() => undefined);
        });
        return () => subscription.remove();
    }, [keyRescuePaused]);

    useEffect(() => {
        if (!userId || !isAuthenticated || isGuest) return;

        return keepResuming(resumePendingDisable, async (error) => (
            // These two wait for the person: an answer, or free space.
            !(error instanceof ProtectedNotesDecisionNeededError)
            && (error as Error | null)?.name !== 'EncryptionRescueIncompleteError'
            && await storage.getEncryptionTransitionKind(userId) === 'disable'
            && !!await storage.getEncryptionTransitionToken(userId)
        ));
    }, [userId, isAuthenticated, isGuest, resumePendingDisable]);

    const retryTurningOff = async (): Promise<void> => {
        if (!userId) return;
        const error = await resumePendingDisable();
        if (error) throw error;
        // Running already, or something has not gone up yet.
        await refuseWhileTurningOff(userId);
    };
    const retryTurningOffRef = useRef(retryTurningOff);
    retryTurningOffRef.current = retryTurningOff;

    const resetEncryption = useCallback(
        (decision?: ProtectedNotesDecision): Promise<ResetEncryptionResult> => resetSync(decision ?? null),
        [resetSync],
    );

    // Destructive "forgot passphrase" reset. Unlike resetSync() this must work
    // while the key is LOCKED: the passphrase is gone, so every note that is
    // ciphertext under the lost key — on the server and on this device — is
    // forfeited (the ResetEncryptionModal warns about exactly this). The server
    // purge runs first; if the server is unreachable nothing is deleted locally
    // and the user can retry.
    const forceResetEncryption = useCallback(async (): Promise<ResetEncryptionResult> => {
        if (!isAuthenticated || isGuest) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }
        // Home-screen widgets must not keep showing note text from before the reset.
        await clearWidgetSnapshots();
        if (!userId) {
            throw encryptionError('encryption_sign_in_required', 'EncryptionSignInRequiredError');
        }
        await storage.setAutoEncryptionOptOut(userId, true);

        if (await storage.getRemoteDisableRescuePending(userId)) {
            const serverState = await e2eeApi.fetchState();
            if (serverState?.enc_mode === 'off' && !serverState.transition_state) {
                // "Forgot passphrase" after a remote disable is a local cleanup,
                // not permission to erase the already-plaintext cloud vault.
                const storedSyncPreference = await storage.getSyncEnabled(userId);
                await storage.setSyncEnabled(false, userId);
                setSyncEnabled(false);
                syncService.setSyncEnabled(false);
                setDeletionGuard(true);
                try {
                    await purgeVaultCopy(userId);
                    await storage.setRemoteDisableRescuePending(userId, false);
                    setKeyRescuePaused(false);
                    await storage.clearEncryptionMigrationState(userId);
                    await clearPendingDecryptSync(userId);
                    await clearEncryptionTransitionToken(userId);
                    await storage.removeKeyBundle(userId);
                    await storage.removeStoredMasterKey(userId);
                    clearMasterKey();
                    void removeKeyBackup(userId);
                    setBundle(null);
                    setHasRemoteKeyBundle(false);
                    setRecoveryCode(null);
                    syncService.setKeyEpoch(serverState.key_epoch);
                    await storage.setKeyEpoch(userId, serverState.key_epoch);
                    syncService.setVaultGeneration(serverState.vault_generation);
                    await storage.setVaultGeneration(userId, serverState.vault_generation);
                    await syncService.resetSyncState(userId);
                    setSyncUnlocked(true);
                    setStatus('ready');
                    const resumeSync = storedSyncPreference !== false;
                    setSyncEnabled(resumeSync);
                    syncService.setSyncEnabled(resumeSync);
                    scheduleDatabaseInit(userId);
                    if (resumeSync) {
                        void syncService.pullAllFromServer(userId)
                            .catch((error) => console.warn('[Encryption] Standard sync refresh after discarded local key failed:', error));
                    }
                    return { purged: true, syncSucceeded: true };
                } finally {
                    setDeletionGuard(false);
                }
            }
        }

        const expectedVaultGeneration = await storage.getVaultGeneration(userId);
        const storedSyncPreference = await storage.getSyncEnabled(userId);
        const previousSyncEnabled = storedSyncPreference !== false;
        await storage.setDestructiveResetMarker(userId, {
            expectedVaultGeneration,
            previousSyncEnabled,
        });
        // Stop future sync before asking the server to cross the generation
        // boundary. An already-running old-generation transaction is serialized
        // by the backend account lock and will be tombstoned by the reset.
        await storage.setSyncEnabled(false, userId);
        setSyncEnabled(false);
        syncService.setSyncEnabled(false);

        setDeletionGuard(true);
        try {
            // Server side: soft-delete all synced notes, drop the key bundle,
            // purge audio blobs, custody mode back to standard.
            let resetState: { key_epoch: number; vault_generation: number };
            try {
                resetState = await e2eeApi.resetSyncData();
            } catch (err) {
                console.warn('[Encryption] Force reset: server purge failed', err);
                // The DB transaction may have committed even when object-store
                // cleanup or the response failed. Resolve the authoritative
                // generation before deciding whether to roll back the journal.
                let observedState = null;
                try {
                    observedState = await e2eeApi.fetchState();
                } catch {
                    // Keep the journal + sync pause. A later load/retry will
                    // finish safely once the server becomes reachable.
                }
                if (
                    observedState
                    && observedState.vault_generation > expectedVaultGeneration
                ) {
                    resetState = observedState;
                } else {
                    if (observedState) {
                        await storage.clearDestructiveResetMarker(userId);
                        await storage.setSyncEnabled(previousSyncEnabled, userId);
                        setSyncEnabled(previousSyncEnabled);
                        syncService.setSyncEnabled(previousSyncEnabled);
                    }
                    throw encryptionError('encryption_server_failed', 'EncryptionServerError');
                }
            }

            await finalizeDestructiveResetLocally(userId, resetState);
        } finally {
            setDeletionGuard(false);
        }

        return { purged: true, syncSucceeded: true };
    }, [
        isAuthenticated,
        isGuest,
        userId,
        finalizeDestructiveResetLocally,
        purgeVaultCopy,
        clearEncryptionTransitionToken,
        scheduleDatabaseInit,
    ]);

    const lock = useCallback(() => {
        clearMasterKey();
        setSyncUnlocked(false);
        if (bundle) {
            setStatus('locked');
        } else {
            setStatus('uninitialized');
        }
    }, [bundle]);

    // Signed in, syncing, and the account was never end-to-end encrypted: encrypt
    // with a generated recovery key, once per account and launch. An account that
    // had encryption before (turned off or reset, on any device) is left alone.
    // Note uploads stay held until this decides (the load sets the hold): a failed
    // attempt (offline, a server or key store error) keeps it and is tried again
    // later, on reconnect or on coming back to the app, so a failed setup never
    // turns into plain-text sync. Settings shows that sync waits meanwhile.
    const [autoEncryptionWaiting, setAutoEncryptionWaiting] = useState(false);
    const [autoEncryptionRetryTick, setAutoEncryptionRetryTick] = useState(0);
    const autoEncryptionRunningRef = useRef(false);
    const autoEncryptionFailuresRef = useRef(0);
    const autoEncryptionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        if (!isAuthenticated || isGuest || !userId) return;
        if (status === 'loading' || loadedForUser !== userId) return;
        if (autoEncryptionRunningRef.current) return; // the running attempt decides
        if (status !== 'ready' || mode !== 'local' || !syncEnabled || resetRecoveryPending) {
            setAutoEncryptionWaiting(false);
            syncService.releaseEncryptionHold();
            return;
        }
        // "Turn on" is running: its end decides. A new mode re-runs this; if it
        // failed before switching (the mode is unchanged), look again shortly.
        if (enableInFlightRef.current) {
            if (!autoEncryptionTimerRef.current) {
                autoEncryptionTimerRef.current = setTimeout(() => {
                    autoEncryptionTimerRef.current = null;
                    setAutoEncryptionRetryTick((n) => n + 1);
                }, 5_000);
            }
            return;
        }
        if (autoEncryptionAttemptRef.current === userId) {
            // Decided earlier for this account (a reload set the hold again).
            syncService.releaseEncryptionHold();
            return;
        }
        autoEncryptionAttemptRef.current = userId;
        autoEncryptionRunningRef.current = true;
        if (autoEncryptionTimerRef.current) {
            clearTimeout(autoEncryptionTimerRef.current);
            autoEncryptionTimerRef.current = null;
        }
        const forUser = userId;
        setAutoEncrypting(true);
        void (async () => {
            let outcome: 'done' | 'retry' | 'stale' = 'retry';
            try {
                outcome = await attemptAutoEncryption({
                    optedOut: () => storage.getAutoEncryptionOptOut(forUser),
                    migrationPending: async () => !!(await storage.getEncryptionMigrationState(forUser)),
                    online: async () => {
                        const net = await NetInfo.fetch().catch(() => null);
                        return !(net?.isConnected === false || net?.isInternetReachable === false);
                    },
                    fetchState: () => e2eeApi.fetchState(),
                    stillCurrent: () => loadedForUserRef.current === forUser,
                    enable: () => enableE2EEWithRecoveryKey(),
                    markOptedOut: () => storage.setAutoEncryptionOptOut(forUser, true),
                    encryptedNow: () => getCryptoMode() === 'e2ee',
                    onError: (error) => console.warn('[Encryption] Automatic end-to-end setup did not complete', error),
                });
            } finally {
                autoEncryptionRunningRef.current = false;
                setAutoEncrypting(false);
                // The hold is one for the whole service: an attempt that ended
                // after another account (or a reload) took over must not release
                // the hold that account's load set. The effect looks again for
                // whoever is loaded (it skipped while this attempt ran).
                const stillCurrent = loadedForUserRef.current === forUser;
                if (outcome === 'done' && stillCurrent) {
                    autoEncryptionFailuresRef.current = 0;
                    setAutoEncryptionWaiting(false);
                    syncService.releaseEncryptionHold();
                } else if (outcome === 'done') {
                    // Decided for forUser (kept in autoEncryptionAttemptRef): a reload
                    // of the same account releases once it is loaded again.
                    setAutoEncryptionRetryTick((n) => n + 1);
                } else if (outcome === 'retry' && stillCurrent) {
                    // Uploads stay held. Asked again after a growing wait, or
                    // sooner on reconnect / coming back (the effect below).
                    autoEncryptionAttemptRef.current = null;
                    autoEncryptionFailuresRef.current += 1;
                    setAutoEncryptionWaiting(true);
                    autoEncryptionTimerRef.current = setTimeout(() => {
                        autoEncryptionTimerRef.current = null;
                        setAutoEncryptionRetryTick((n) => n + 1);
                    }, autoEncryptionRetryDelayMs(autoEncryptionFailuresRef.current));
                } else {
                    // Another account is loaded now (or a reload is running): its
                    // own load holds or not, and its own attempt decides.
                    if (autoEncryptionAttemptRef.current === forUser) autoEncryptionAttemptRef.current = null;
                    setAutoEncryptionRetryTick((n) => n + 1);
                }
            }
        })();
    }, [isAuthenticated, isGuest, userId, loadedForUser, status, mode, syncEnabled, resetRecoveryPending, enableE2EEWithRecoveryKey, autoEncryptionRetryTick]);

    // While automatic setup waits to be tried again: try at once on reconnect or
    // on coming back to the app. No timer outlives the provider.
    useEffect(() => {
        if (!autoEncryptionWaiting) return;
        const retryNow = () => {
            if (autoEncryptionRunningRef.current) return;
            if (autoEncryptionTimerRef.current) {
                clearTimeout(autoEncryptionTimerRef.current);
                autoEncryptionTimerRef.current = null;
            }
            setAutoEncryptionRetryTick((n) => n + 1);
        };
        const appStateSubscription = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'active') retryNow();
        });
        let unsubscribeNetInfo: (() => void) | undefined;
        try {
            unsubscribeNetInfo = NetInfo.addEventListener((state) => {
                if (state.isConnected && state.isInternetReachable !== false) retryNow();
            });
        } catch {
            // No NetInfo: the timer and the app coming back still retry.
        }
        return () => {
            appStateSubscription.remove();
            unsubscribeNetInfo?.();
        };
    }, [autoEncryptionWaiting]);
    useEffect(() => () => {
        if (autoEncryptionTimerRef.current) clearTimeout(autoEncryptionTimerRef.current);
    }, []);
    useEffect(() => {
        // Another account: its failures start over.
        autoEncryptionFailuresRef.current = 0;
        setAutoEncryptionWaiting(false);
    }, [userId]);

    // A recovery key shown after automatic setup but not yet confirmed comes back.
    useEffect(() => {
        if (!userId || status !== 'ready' || mode !== 'e2ee' || !recoveryCode) return;
        if (bundle?.secret_mode !== 'recovery_code' || loadedForUser !== userId) return;
        void (async () => {
            // Not while the key may still be replaced (setup or a concurrent enable).
            if (await storage.getEncryptionMigrationState(userId)) return;
            if (!(await storage.getRecoveryKeySaved(userId))) setRecoveryKeyNeedsSaving(true);
        })();
    }, [userId, loadedForUser, status, mode, recoveryCode, bundle?.secret_mode, migrationCompletedAt]);

    // Keep the unlocked key in the platform store (Google Block Store / iCloud
    // Keychain), so a reinstall or a new phone opens the notes by itself.
    useEffect(() => {
        if (!userId || loadedForUser !== userId) return;
        if (status !== 'ready' || mode !== 'e2ee' || !recoveryCode) {
            if (mode !== 'e2ee') setKeyBackup(null);
            return;
        }
        const stamp = `${userId}:${bundle?.key_id ?? recoveryCode.slice(0, 12)}`;
        if (keyBackedUpRef.current === stamp) return;
        keyBackedUpRef.current = stamp;
        setKeyBackupChecked(false);
        const forUser = userId;
        void (async () => {
            if (await storage.getEncryptionMigrationState(forUser)) {
                keyBackedUpRef.current = null; // not final yet; retried when setup completes
                return;
            }
            const saved = await backupKey(forUser, recoveryCode);
            if (loadedForUserRef.current === forUser) {
                setKeyBackup(saved);
                setKeyBackupChecked(true);
            }
        })();
    }, [userId, loadedForUser, status, mode, recoveryCode, bundle?.key_id, migrationCompletedAt]);

    // Locked on this phone (reinstall, new phone, signed in again): try the key the
    // platform kept before asking the user for it. A sign-in reloads the account
    // state more than once; an attempt cut short by that is not counted as done.
    useEffect(() => {
        if (!userId || loadedForUser !== userId || status !== 'locked' || !bundle) return;
        const attemptKey = `${userId}:${bundle.key_id ?? ''}`;
        if (keyRestoreAttemptRef.current === attemptKey || keyRestoreInFlightRef.current) return;
        keyRestoreAttemptRef.current = attemptKey;
        keyRestoreInFlightRef.current = true;
        const forUser = userId;
        void (async () => {
            const abandon = () => {
                // Not a verdict on the key: let the next settled state try again.
                if (keyRestoreAttemptRef.current === attemptKey) keyRestoreAttemptRef.current = null;
            };
            try {
                if (resetRecoveryPending || await storage.getRemoteDisableRescuePending(forUser)) return;
                const saved = await restoreKey(forUser);
                // Another account (or a reload in progress, which re-runs this when done).
                if (loadedForUserRef.current !== forUser) return abandon();
                if (!saved) return;
                let candidate: Uint8Array;
                try {
                    candidate = masterKeyFromRecoveryCode(normalizeSecretInput(saved, 'recovery_code'));
                } catch {
                    return;
                }
                if (!bundle.key_id || keyIdFromMasterKey(candidate) !== bundle.key_id) return; // an old key
                await storage.setRecoveryKeySaved(forUser, true);
                if (bundle.secret_mode === 'recovery_code') {
                    await unlock(saved);
                } else {
                    await setupWithRecoveryCode(saved);
                }
                console.log('[Encryption] Unlocked with the key kept by the platform.');
            } catch (error) {
                console.warn('[Encryption] Platform key restore did not unlock', error instanceof Error ? error.message : 'unknown');
                abandon();
            } finally {
                keyRestoreInFlightRef.current = false;
            }
        })();
    }, [userId, loadedForUser, status, bundle, resetRecoveryPending, unlock, setupWithRecoveryCode]);

    const value = useMemo(() => ({
        status: (statusKey === stateKey ? status : 'loading') as EncryptionStatus,
        localReady: statusKey === stateKey && (status !== 'loading' || localReadyKey === stateKey),
        mode,
        syncEnabled,
        syncLocked: status === 'locked' || (syncEnabled && !syncUnlocked),
        resetRecoveryPending,
        hasRemoteKeyBundle,
        bundle,
        recoveryCode,
        enableE2EE,
        enableE2EEWithRecoveryKey,
        recoveryKeyNeedsSaving,
        confirmRecoveryKeySaved,
        autoEncrypting,
        autoEncryptionWaiting,
        keyBackup,
        keyBackupChecked,
        setupWithRecoveryCode,
        unlock,
        changePin,
        setSyncEnabledPreference,
        resetEncryption,
        protectedNotesQuestion,
        keyRescuePaused,
        retryKeyRescue: () => retryKeyRescueRef.current(),
        turningOff,
        retryTurningOff: () => retryTurningOffRef.current(),
        forceResetEncryption,
        keepResetArchiveLocal,
        resumeStandardSyncAfterReset,
        lock,
    }), [status, statusKey, stateKey, localReadyKey, mode, syncEnabled, syncUnlocked, resetRecoveryPending, hasRemoteKeyBundle, bundle, recoveryCode, enableE2EE, enableE2EEWithRecoveryKey, recoveryKeyNeedsSaving, confirmRecoveryKeySaved, autoEncrypting, autoEncryptionWaiting, keyBackup, keyBackupChecked, setupWithRecoveryCode, unlock, changePin, setSyncEnabledPreference, resetEncryption, protectedNotesQuestion, keyRescuePaused, turningOff, forceResetEncryption, keepResetArchiveLocal, resumeStandardSyncAfterReset, lock]);

    return (
        <EncryptionContext.Provider value={value}>
            {children}
        </EncryptionContext.Provider>
    );
};

export const useEncryption = () => {
    const context = useContext(EncryptionContext);
    if (!context) {
        throw new Error('useEncryption must be used within an EncryptionProvider');
    }
    return context;
};
