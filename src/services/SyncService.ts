import { AppState, AppStateStatus, Platform } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { generateUUID } from '../utils/uuid';
import * as FileSystem from 'expo-file-system/legacy';

import {
    notesApi,
    Note,
    ServerNote,
    NoteImprovement,
    ServerImprovement,
    SyncChangeRequest,
    SyncImprovementChangeRequest,
} from '../api/notes';
import {
    saveNoteLocal,
    hardDeleteNoteLocal,
    getAllImprovementsLocal,
    saveImprovementLocal,
    markAllDirty,
    finishNoteAudioDelete,
    settleCutShortAudioDelete,
    queueUploadedAudioDelete,
    takeReplacedNoteAudio,
    isNoteInTrash,
    releaseTrashedNote,
    storeTrashedNoteAudio,
    isAudioFileReferenced,
    migrateGuestData,
    registerResyncCallback,
    setNoteAudioSyncState,
    adoptServerNoteAudio,
    getSyncStampLocal,
    updateSyncStateLocal,
    getNoteSyncMetaLocal,
    getNoteSyncMetaByIdLocal,
    getImprovementSyncMetaLocal,
    getNotesByIdsLocal,
    getImprovementsByIdsLocal,
    findIdsKeptHere,
    findNoteIdByAudioPath,
    repointRecordingFile,
} from './DatabaseService';
import {
    ImprovementSyncMeta,
    NoteSyncMeta,
    audioDeletePending,
    audioNeedsUpload,
    audioTransferable,
    AUDIO_COPY_UNMEASURED,
    audioCopyUnmeasured,
    countAudioKeptLocal,
    countUnsynced,
    deletionAwaitsAudio,
    isServerAudioCopy,
    localAudioStale,
    serverAudioMissingHere,
    serverAudioPlainSize,
    improvementNeedsPush,
    incomingNeedsLocalCopy,
    isProtectedOnServer,
    keptWithoutServerCopy,
    isSyncableNote,
    noteNeedsPush,
    unprotectedElsewhere,
} from './syncSelection';
import { AudioService } from './AudioService';
import { audioSyncMimeType } from '../utils/audioFormat';
import { incomingContentUpdatedAt } from '../utils/contentDate';
import { audioApi } from '../api/audio';
import { AudioTransferError, cancelAudioTransfers, downloadAudio, uploadAudio } from './audioTransfer';
import { audioObjectIdFrom, withoutDeletedAudio } from '../utils/audioObjectDelete';
import { AudioRetryPlan } from '../utils/audioRetryPlan';
import { isTransportFailure } from '../utils/transportFailure';
import { AUDIO_SYNC_MAX_BYTES, audioSyncLimitFrom } from '../utils/audioSizeLimit';

import {
    decrypt,
    encrypt,
    encryptForSync,
    decryptFromSync,
    getCryptoMode,
    isMasterCiphertext,
    isDeviceCiphertext,
    AUDIO_NOT_E2EE_ERROR,
} from '../crypto/encryption';
import { hasMasterKey, subscribeMasterKey } from '../crypto/e2ee';
import { storage, hasPendingDecryptSync, clearPendingDecryptSync } from '../utils/storage';
import {
    isRetryableSyncConflict,
    rebasedClientTimestamp,
    shouldPauseForEncryptionState,
} from './encryptionState';
import { isOwnSentText, parseSentTexts, withSentTexts, type SentTexts } from './sentTexts';
import { isNetworkError } from '../utils/errorMessage';
import { breathe } from '../utils/eventLoopBreath';
import { conflictCopyTitle, parseServerTime } from '../utils/conflictCopy';
import i18n from 'i18next';


// Numeric monotonic cursor (server_seq). New key so stale ISO timestamps from
// the previous timestamp-based cursor are never parsed as a number.
const SYNC_SEQ_KEY = 'vaulto_last_sync_seq';
// Times of the texts this device sent, per user; see sentTexts.ts.
const SENT_TEXTS_KEY = 'vaulto_sync_sent_texts';
const SYNC_DEBOUNCE_MS = 5000;
const RESUME_SYNC_THRESHOLD_MS = 30000; // 30 seconds
/** One recording may take this long before whoever waits for the audio pass gives up. */
const AUDIO_PASS_STALL_MS = 15 * 60 * 1000;

/**
 * Waits until `busy` ends, at most `limitMs` since the start or the last progress.
 * Timers stand still while the app is in the background: a long gap between two
 * looks was no waiting, and the time starts over when the app comes back.
 */
const waitWhile = async (busy: () => boolean, limitMs: number, progressAt: () => number = () => 0): Promise<void> => {
    let since = Date.now();
    let last = since;
    while (busy()) {
        const now = Date.now();
        if (now - last > limitMs / 2) since = now;
        last = now;
        if (now - Math.max(since, progressAt()) >= limitMs) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
};

type SyncReason = 'app_start' | 'resume' | 'auto' | 'manual' | 'variant_switch' | 'e2ee_migration';
type SyncListener = () => void;
type EncryptionConflictInfo = {
    enc_mode: 'off' | 'e2ee' | null;
    key_epoch: number | null;
    transition_state: 'enabling_e2ee' | 'disabling_e2ee' | null;
    transition_owned: boolean;
    previous_key_epoch: number;
    vault_generation: number | null;
    previous_vault_generation: number;
};
type EncryptionConflictHandler = (info: EncryptionConflictInfo) => void | Promise<void>;
type SyncEncryptionConflict = {
    error: string;
    server_enc_mode?: 'off' | 'e2ee';
    server_key_epoch?: number;
    server_vault_generation?: number;
    transition_state?: 'enabling_e2ee' | 'disabling_e2ee' | null;
    transition_owned?: boolean;
};

const isE2ee = (): boolean => getCryptoMode() === 'e2ee';

// Without end-to-end encryption the sync payload is plaintext, so a protected
// note (text, versions, audio) stays on the device until E2EE is on.
const shouldSyncNote = (note: { storage_scope?: string | null; is_protected?: boolean | null }): boolean => (
    isSyncableNote(note, isE2ee())
);

const getErrorMessage = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    return String(error ?? '');
};

/**
 * An error the screens may show (manual sync, encryption changes): a code, not
 * an English sentence; getErrorMessage turns it into localised copy (errors.*).
 */
const syncError = (code: string, name: string): Error => {
    const error = new Error(code);
    error.name = name;
    return error;
};

/** What deletes a version on the server; it carries no text. */
const versionDeletion = (
    version: { id: string; note_id: string; version?: number; updated_at?: string },
    encEpoch: number,
): SyncImprovementChangeRequest => ({
    id: version.id,
    note_id: version.note_id,
    content_ciphertext: '',
    content_nonce: null,
    encrypted_title: null,
    label: null,
    option_id: null,
    deleted: true,
    base_version: version.version ?? 0,
    client_updated_at: version.updated_at || new Date().toISOString(),
    is_active: false,
    enc_epoch: encEpoch,
});

/** A recording whose bytes were sent, but the server's record of it was not confirmed. */
type SentAudio = {
    path: string;
    scheme: 'none' | 'e2ee';
    epoch: number;
    generation: number;
    uploadId: string;
    mimeType: string;
    sha256: string;
    uploadBytes: number;
    plainSize: number;
};

class SyncService {
    private isSyncing = false;
    /** A sync was asked for while one was running; one more pass follows it. */
    private followUpRequested = false;
    private lastSyncCompletedAtMs: number = 0;
    // Monotonic per-user server cursor (server_seq). null => full pull (seq 0).
    private lastSyncSeq: number | null = null;
    // Server-authoritative encryption epoch stamped onto outgoing writes.
    private currentKeyEpoch = 0;
    private currentVaultGeneration = 0;
    private syncTimeout: NodeJS.Timeout | null = null;
    private listeners: SyncListener[] = [];
    private endListeners: SyncListener[] = [];
    private passesStarted = 0;
    private isAuthenticated = false;
    private currentUserId: string | null = null;
    private syncEnabled = false;
    private currentTransitionToken: string | null = null;
    private encryptionConflictHandler: EncryptionConflictHandler | null = null;

    constructor() {
        // App State Listener
        AppState.addEventListener('change', this.handleAppStateChange);
        // At launch the first syncs run before the E2EE key is restored from
        // secure storage and are skipped; run the skipped sync once it is there.
        subscribeMasterKey(() => {
            if (this.skippedWhileLocked && hasMasterKey()) {
                this.skippedWhileLocked = false;
                this.syncNow('auto');
            }
        });
        // Register callback so DatabaseService can trigger immediate re-sync
        // when stuck E2EE notes are detected in local mode after disable.
        registerResyncCallback(() => this.scheduleAutoSync());
        // Network restore listener — completes pending decrypt sync when internet comes back
        try {
            NetInfo.addEventListener((state) => this.handleNetworkChange(state.isConnected ?? false));
        } catch (error) {
            console.warn('[SyncService] NetInfo native module not found. Automatic re-sync on network restore will be disabled until the app is rebuilt.', error);
        }
    }

    public setAuthenticated(auth: boolean) {
        this.isAuthenticated = auth;
    }

    public setSyncEnabled(enabled: boolean) {
        this.syncEnabled = enabled;
    }

    public async setCurrentUser(userId: string | null, previousUserId?: string | null) {
        // Wait for any in-flight sync to avoid racing migrations
        while (this.isSyncing) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }

        const lastKnown = this.currentUserId;
        const migrationSourceUserId = previousUserId ?? null;

        // Run migration only when caller explicitly provides the previous user.
        // This avoids accidental guest->guest merges on transient session switches.
        if (userId && migrationSourceUserId && userId !== migrationSourceUserId) {
            await migrateGuestData(migrationSourceUserId, userId);
        }

        if (userId !== lastKnown) {
            // The previous account's recordings stop here; nothing of theirs
            // waits (or is left half-sent) under the next one.
            this.resetAudioRetries();
            this.sentAudio.clear();
            this.lastSyncSeq = null;
            this.currentTransitionToken = null;
            if (userId) {
                this.currentUserId = userId;
                void this.bootstrapSync();
            } else {
                this.currentUserId = null;
            }
            // After the switch: the running pass sees it and ends.
            cancelAudioTransfers();
        }
    }

    public subscribe(listener: SyncListener) {
        this.listeners.push(listener);
        return () => {
            this.listeners = this.listeners.filter(l => l !== listener);
        };
    }

    /**
     * Called once a sync pass is over and nothing writes notes any more
     * (`subscribe` listeners also run mid-pass, after the pull is saved).
     */
    public onSyncEnd(listener: SyncListener) {
        this.endListeners.push(listener);
        return () => {
            this.endListeners = this.endListeners.filter(l => l !== listener);
        };
    }

    public isSyncInProgress(): boolean {
        return this.isSyncing;
    }

    /** Counts sync passes started: a read that saw it change may have seen a pass writing. */
    public syncPassesStarted(): number {
        return this.passesStarted;
    }

    /** Lets EncryptionContext reconcile when the server reports a mode mismatch. */
    public registerEncryptionConflictHandler(handler: EncryptionConflictHandler | null) {
        this.encryptionConflictHandler = handler;
    }

    public setKeyEpoch(epoch: number) {
        this.currentKeyEpoch = Number.isFinite(epoch) ? epoch : 0;
    }

    public setVaultGeneration(generation: number) {
        this.currentVaultGeneration = Number.isFinite(generation) ? Math.max(0, generation) : 0;
    }

    /** Identifies the one device allowed to finish an account mode transition. */
    public setEncryptionTransitionToken(token: string | null) {
        this.currentTransitionToken = token;
    }

    /** A sync was skipped because the E2EE key was not loaded yet. */
    private skippedWhileLocked = false;
    /** Last fully-applied server cursor used to fence encryption transitions. */
    public getServerSeqSnapshot(): number {
        return Number.isFinite(this.lastSyncSeq) ? Math.max(0, this.lastSyncSeq as number) : 0;
    }

    /**
     * Reconcile the account-level encryption state before applying a sync
     * response. A mode change can happen without producing a write conflict
     * (for example, a clean second device only pulls), so conflicts alone are
     * not a reliable state-change signal.
     *
     * Returns true when the caller must stop the current sync pass. In that
     * case the response must not be applied and the cursor must not advance;
     * EncryptionContext will switch modes or lock the device, and the next
     * sync will replay the same server changes safely.
     */
    private async reconcileEncryptionState(
        serverMode: 'off' | 'e2ee' | null | undefined,
        serverEpoch: number | null | undefined,
        serverVaultGeneration: number | null | undefined,
        transitionState: 'enabling_e2ee' | 'disabling_e2ee' | null | undefined = null,
        transitionOwned = false,
    ): Promise<boolean> {
        if (!this.currentUserId) return false;

        const normalizedEpoch = serverEpoch != null && Number.isFinite(serverEpoch)
            ? serverEpoch
            : null;
        const previousEpoch = this.currentKeyEpoch;
        const previousVaultGeneration = this.currentVaultGeneration;
        const localCryptoMode = getCryptoMode();
        const localAccountMode: 'off' | 'e2ee' = localCryptoMode === 'e2ee' ? 'e2ee' : 'off';
        const ownsActiveTransition = !!transitionState && transitionOwned;
        const transitionNeedsOwner = !!transitionState && !ownsActiveTransition;
        const encryptionStateChanged = transitionNeedsOwner || (!ownsActiveTransition && shouldPauseForEncryptionState(
            localCryptoMode,
            serverMode,
            previousEpoch,
            normalizedEpoch,
            previousVaultGeneration,
            serverVaultGeneration,
        ));

        if (encryptionStateChanged) {
            console.log('[SyncService] Server encryption state changed; pausing sync before apply.', {
                local_mode: localAccountMode,
                server_mode: serverMode,
                local_key_epoch: previousEpoch,
                server_key_epoch: normalizedEpoch,
                local_vault_generation: previousVaultGeneration,
                server_vault_generation: serverVaultGeneration,
            });

            if (!this.encryptionConflictHandler) {
                // EncryptionContext may still be mounting. Keep both the cursor
                // and local epoch untouched so the next sync observes the same
                // transition instead of pairing a new epoch with an old key.
                console.log('[SyncService] Encryption reconciliation handler is not ready; deferring state change.');
                return true;
            }

            await this.encryptionConflictHandler({
                enc_mode: serverMode ?? null,
                key_epoch: normalizedEpoch,
                previous_key_epoch: previousEpoch,
                vault_generation: serverVaultGeneration ?? null,
                previous_vault_generation: previousVaultGeneration,
                transition_state: transitionState ?? null,
                transition_owned: ownsActiveTransition,
            });

            // EncryptionContext owns durable reconciliation. It may
            // intentionally reject a regressed vault generation or delay a new
            // epoch until local rescue is complete, so never overwrite that
            // decision with raw response values here.
            this.currentKeyEpoch = await storage.getKeyEpoch(this.currentUserId);
            this.currentVaultGeneration = await storage.getVaultGeneration(this.currentUserId);
            return true;
        }

        if (normalizedEpoch != null && normalizedEpoch !== previousEpoch) {
            this.currentKeyEpoch = normalizedEpoch;
            await storage.setKeyEpoch(this.currentUserId, normalizedEpoch);
        }
        if (
            serverVaultGeneration != null
            && Number.isFinite(serverVaultGeneration)
            && serverVaultGeneration !== previousVaultGeneration
        ) {
            this.currentVaultGeneration = serverVaultGeneration;
            await storage.setVaultGeneration(this.currentUserId, serverVaultGeneration);
        }
        return false;
    }

    public async resetSyncState(userId?: string | null, options: { keepAudio?: boolean } = {}) {
        this.lastSyncSeq = null;
        const effectiveUserId = userId ?? this.currentUserId;
        if (effectiveUserId) {
            await AsyncStorage.removeItem(`${SYNC_SEQ_KEY}_${effectiveUserId}`);
            await markAllDirty(effectiveUserId, options);
        }
        this.notifyListeners();
    }

    /**
     * Force a full re-pull from the server (cursor reset to 0) and wait for it.
     * Unlike resetSyncState() this does NOT mark everything dirty, so it only
     * pulls server state into the local DB. Used by the encryption reset flow to
     * capture notes that exist on the server but not yet on this device before
     * decrypting and re-uploading them as plaintext.
     */
    public async pullAllFromServer(
        userId?: string | null,
        reason: SyncReason = 'manual',
    ): Promise<void> {
        const effectiveUserId = userId ?? this.currentUserId;
        if (!effectiveUserId) return;
        await this.clearLocalSyncCursor(effectiveUserId);
        // A migration preflight must never upload local dirty rows. In
        // particular, a retained E2EE reset archive must not briefly reach a
        // standard-mode server as plaintext before E2EE is established.
        await this.syncNowAndWait(reason, true, false, true);
    }

    /** A deleted local database must never reuse its old incremental cursor. */
    public async clearLocalSyncCursor(userId: string): Promise<void> {
        if (userId === this.currentUserId) this.lastSyncSeq = null;
        await AsyncStorage.removeItem(`${SYNC_SEQ_KEY}_${userId}`);
    }

    /** Waits for any in-progress sync to complete, then runs a fresh sync. */
    public async syncNowAndWait(
        reason: SyncReason = 'manual',
        throwOnError = false,
        uploadLocalChanges = true,
        fromStart = false,
    ): Promise<void> {
        // An encryption change stops at a timeout and has to be started again:
        // on a slow phone the notes of a large account take longer than that.
        const limitMs = throwOnError || reason === 'e2ee_migration' ? 120000 : 15000;
        // Wait for any in-flight sync to finish first
        await waitWhile(() => this.isSyncing, limitMs);
        if (this.isSyncing) {
            // The pass asked for (a full pull after unlock, say) still has to
            // run: one more pass once the running one ends. Not for a pull-only
            // call (a migration preflight): the follow-up is a regular pass that
            // uploads, which such a caller must never cause (as in syncNow).
            if (uploadLocalChanges) this.followUpRequested = true;
            if (throwOnError) throw syncError('sync_timeout', 'SyncTimeoutError');
            console.warn('[SyncService] Timed out waiting for the previous sync operation.');
            return;
        }

        // The pass waited for has written its cursor over the one cleared before it:
        // the full pull would bring only what is newer. Nothing runs in between here.
        if (fromStart) this.lastSyncSeq = null;
        await this.syncNow(reason, throwOnError, uploadLocalChanges);
        // Wait for the sync we just started to complete
        await waitWhile(() => this.isSyncing, limitMs);
        if (this.isSyncing && throwOnError) {
            throw syncError('sync_timeout', 'SyncTimeoutError');
        }
    }

    private notifyListeners() {
        this.listeners.forEach(l => l());
    }

    /**
     * unsyncedCount: what sync still has to send. audioKeptLocalCount:
     * recordings the server refused for their size, so only this phone has
     * them (sign-out counts them as at risk; an encryption change does not
     * wait for them).
     */
    public async getSyncStatus(userId?: string | null): Promise<{ unsyncedCount: number; audioKeptLocalCount?: number }> {
        if (!this.syncEnabled) return { unsyncedCount: 0 };
        const effectiveUserId = userId ?? this.currentUserId;
        if (!effectiveUserId) return { unsyncedCount: 0 };
        // Note flags only: counting never reads or decrypts the note texts.
        const e2ee = isE2ee();
        const notes = await getNoteSyncMetaLocal(effectiveUserId);
        const notesById = new Map(notes.map((n) => [n.id, n]));
        // A version that cannot be decrypted here (no key, foreign or damaged
        // ciphertext) is never sent, so it must not count either: otherwise
        // an encryption change waiting for "nothing unsynced" never finishes.
        // Only the dirty versions are read in full to tell.
        const pendingImprovementIds = (await getImprovementSyncMetaLocal(effectiveUserId))
            .filter((imp) => improvementNeedsPush(imp, notesById.get(imp.note_id), e2ee))
            .map((imp) => imp.id);
        let readableImprovements: ImprovementSyncMeta[] = [];
        try {
            readableImprovements = (await getImprovementsByIdsLocal(effectiveUserId, pendingImprovementIds))
                .map((imp) => ({ id: imp.id, note_id: imp.note_id, dirty: !!imp.dirty, deleted: !!imp.deleted, synced: imp.synced }));
        } catch (e) {
            console.warn('[SyncService] Could not read pending versions to count them', e);
        }
        return {
            unsyncedCount: countUnsynced(notes, readableImprovements, e2ee, this.audioSyncLimitBytes),
            audioKeptLocalCount: countAudioKeptLocal(notes, e2ee, this.audioSyncLimitBytes),
        };
    }

    public async hasUnsyncedChanges(userId?: string | null): Promise<boolean> {
        if (!this.syncEnabled) return false;
        const status = await this.getSyncStatus(userId);
        return status.unsyncedCount > 0;
    }

    private lastNetworkState: boolean | null = null;

    private handleNetworkChange = async (isConnected: boolean) => {
        const wasOffline = this.lastNetworkState === false;
        this.lastNetworkState = isConnected;

        if (!isConnected || !wasOffline) return;
        const audioWaited = this.audioRetryTimer !== null;
        this.resetAudioRetries();
        if (!this.currentUserId || !this.syncEnabled || !this.isAuthenticated) return;

        // Check if there's a pending decrypt sync (DISABLE E2EE failed due to no network)
        const pending = await hasPendingDecryptSync(this.currentUserId);
        if (pending) {
            console.log('[SyncService] Network restored — completing pending decrypt sync');
            await clearPendingDecryptSync(this.currentUserId);
            await this.syncNowAndWait('manual');
        } else if (audioWaited) {
            this.scheduleAutoSync();
        }
    };

    private handleAppStateChange = (nextAppState: AppStateStatus) => {
        if (nextAppState === 'active') {
            const now = Date.now();
            if (now - this.lastSyncCompletedAtMs > RESUME_SYNC_THRESHOLD_MS) {
                this.syncNow('resume');
            }
        }
    };

    public scheduleAutoSync() {
        if (this.syncTimeout) {
            clearTimeout(this.syncTimeout);
        }
        this.syncTimeout = setTimeout(() => {
            this.syncNow('auto');
        }, SYNC_DEBOUNCE_MS);
        // Local changes were made; update listeners (e.g. Settings sync status)
        this.notifyListeners();
    }

    // Uploads wait for automatic end-to-end setup, so notes reach the server
    // already encrypted. A new sign-in holds for a bounded time; the encryption
    // load holds without a limit (Infinity) for an account that should be
    // encrypted, until the setup decides. A shorter hold never cuts a longer one.
    // The encryption migration itself is never held.
    // While held, passes only pull (see syncNow): notes from other devices
    // still arrive, nothing is written to the server. A pass that left local
    // changes behind for the hold sets uploadsHeld; when the hold ends (the
    // setup releases it, or a bounded hold runs out) a full pass runs at once.
    private encryptionHoldUntil = 0;
    private encryptionHoldTimer: ReturnType<typeof setTimeout> | null = null;
    private uploadsHeld = false;

    private encryptionSetupHeld() {
        return Date.now() < this.encryptionHoldUntil;
    }

    public holdForEncryptionSetup(ms = 120_000) {
        this.encryptionHoldUntil = Math.max(this.encryptionHoldUntil, Date.now() + ms);
        if (this.encryptionHoldTimer) clearTimeout(this.encryptionHoldTimer);
        this.encryptionHoldTimer = null;
        if (!Number.isFinite(this.encryptionHoldUntil)) return;
        const timer = setTimeout(() => {
            this.encryptionHoldTimer = null;
            if (this.encryptionSetupHeld()) return;
            this.encryptionHoldUntil = 0;
            this.runHeldUploads();
        }, Math.max(0, this.encryptionHoldUntil - Date.now()) + 10);
        (timer as { unref?: () => void }).unref?.();
        this.encryptionHoldTimer = timer;
    }

    /** The hold has ended: send what it kept back now, not at the next poll. */
    private runHeldUploads() {
        if (!this.uploadsHeld) return;
        if (this.isSyncing) {
            // The running pass read the notes under the hold; one full pass
            // right after it (see the end of syncNow).
            this.followUpRequested = true;
            return;
        }
        void this.syncNow('auto');
    }

    // Encryption state loads that opened the notes with the key kept on this
    // device before the server state was checked (see EncryptionContext): syncs
    // that upload wait for them, so nothing is sent with a key the server may
    // have replaced or retired meanwhile. Pull-only passes are not held back.
    private keyCheckHolds = 0;
    private skippedForKeyCheck = false;

    public holdForKeyCheck(): () => void {
        this.keyCheckHolds++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.keyCheckHolds = Math.max(0, this.keyCheckHolds - 1);
            if (this.keyCheckHolds === 0 && this.skippedForKeyCheck) {
                this.skippedForKeyCheck = false;
                void this.syncNow('auto');
            }
        };
    }

    public releaseEncryptionHold() {
        if (this.encryptionHoldTimer) clearTimeout(this.encryptionHoldTimer);
        this.encryptionHoldTimer = null;
        if (this.encryptionHoldUntil === 0) return;
        this.encryptionHoldUntil = 0;
        if (this.isSyncing) {
            this.followUpRequested = true;
            this.uploadsHeld = true;
            return;
        }
        void this.syncNow('auto');
    }

    private async bootstrapSync() {
        const userId = this.currentUserId;
        if (!userId) return;
        
        // If there's a pending decrypt sync (DISABLE E2EE failed during sync),
        // we force a full sync state reset to ensure everything is pushed up.
        const pending = await hasPendingDecryptSync(userId);
        if (pending) {
            console.log('[SyncService] bootstrapSync found pending decrypt sync — forcing full push');
            await clearPendingDecryptSync(userId);
            // Its recordings were marked before the marker was written; those sent since are done.
            await this.resetSyncState(userId, { keepAudio: true });
        }

        const stored = await AsyncStorage.getItem(`${SYNC_SEQ_KEY}_${userId}`);
        const parsed = stored != null ? Number(stored) : NaN;
        this.lastSyncSeq = Number.isFinite(parsed) ? parsed : null;
        this.currentKeyEpoch = await storage.getKeyEpoch(userId);
        this.currentVaultGeneration = await storage.getVaultGeneration(userId);
        this.currentTransitionToken = await storage.getEncryptionTransitionToken(userId);
        await this.syncNow('app_start');
    }

    private async notifySuccess(newSeq: number | null) {
        this.lastSyncCompletedAtMs = Date.now();
        if (newSeq != null && this.currentUserId) {
            this.lastSyncSeq = newSeq;
            await AsyncStorage.setItem(`${SYNC_SEQ_KEY}_${this.currentUserId}`, String(newSeq));
        }
        this.notifyListeners();
    }

    public async refreshLocalVersionsFromServer(): Promise<void> {
        if (!this.isAuthenticated || !this.currentUserId) {
            return;
        }

        const response = await notesApi.sync({
            changes: [],
            improvement_changes: [],
            since_seq: 0,
            vault_generation: this.currentVaultGeneration,
            transition_token: this.currentTransitionToken ?? undefined,
        });

        const incomingNotes = new Map<string, ServerNote>();
        [...(response.updated || []), ...(response.server_changes || [])].forEach((note) => {
            if (!note.deleted) {
                incomingNotes.set(note.id, note);
            }
        });

        if (incomingNotes.size > 0) {
            const localNotes = await getNoteSyncMetaLocal(this.currentUserId);
            for (const local of localNotes) {
                const server = incomingNotes.get(local.id);
                if (!server || local.dirty) continue;
                if ((local.version ?? 0) >= (server.version ?? 0)) continue;

                // Only the version, and only if the note was not edited meanwhile.
                await updateSyncStateLocal(this.currentUserId, 'notes', local.id, {
                    version: server.version,
                }, local.updated_at ?? null);
            }
        }

        const incomingImprovements = new Map<string, ServerImprovement>();
        [...(response.improvement_updates || []), ...(response.improvement_changes || [])].forEach((improvement) => {
            if (!improvement.deleted) {
                incomingImprovements.set(improvement.id, improvement);
            }
        });

        if (incomingImprovements.size > 0) {
            const localImprovements = await getImprovementSyncMetaLocal(this.currentUserId);
            for (const local of localImprovements) {
                const server = incomingImprovements.get(local.id);
                if (!server || local.dirty) continue;
                if ((local.version ?? 0) >= (server.version ?? 0)) continue;

                await updateSyncStateLocal(this.currentUserId, 'note_improvements', local.id, {
                    version: server.version,
                }, local.updated_at ?? null);
            }
        }
    }

    /**
     * The text of a server revision, or null if this device cannot read it (a
     * damaged text, another key). There is nothing to keep then, and it must not
     * stop the pass: it would fail the same way every time, for every note.
     */
    private async readServerRevision(note: ServerNote): Promise<{ content: string; title: string } | null> {
        try {
            return {
                content: await decryptFromSync(note.content_ciphertext),
                title: note.title ? await decryptFromSync(note.title) : '',
            };
        } catch (error) {
            console.warn(`[SyncService] Could not read the server revision of note ${note.id}; no copy kept`, getErrorMessage(error));
            return null;
        }
    }

    /**
     * Keeps another device's text, which an edit made here is about to replace,
     * as a separate note on this phone only, without sharing audio paths. Not
     * this device's own earlier text (a push whose reply was lost): the edit
     * only continues it. Nothing to keep when the server's revision is not
     * newer, says the same or cannot be read, or the note was deleted on either
     * side. Resolves to the copy's id, null without one.
     */
    private async keepServerNote(
        server: ServerNote,
        local: Note,
        sentTexts: SentTexts,
        serverVersion = server.version ?? 0,
    ): Promise<string | null> {
        if (server.deleted || !server.content_ciphertext || serverVersion <= (local.version ?? 0)
            || local.deleted || local.pending_delete || isOwnSentText(sentTexts, server)) return null;
        const revision = await this.readServerRevision(server);
        if (!revision || (revision.content === (local.content ?? '') && revision.title === (local.title ?? ''))) return null;
        return this.saveConflictCopy(revision, local.title, server.updated_at, {
            is_protected: !!local.is_protected || !!server.is_protected,
            privacy: local.privacy,
        });
    }

    public async syncNow(
        reason: SyncReason,
        throwOnError = false,
        uploadLocalChanges = true,
    ) {
        if (this.isSyncing) {
            console.log(`[SyncService] Sync already in progress. Reason: ${reason} ignored.`);
            // What asked for it may have changed since the running pass read
            // the notes: one more pass after it, however many asked.
            if (uploadLocalChanges) this.followUpRequested = true;
            if (throwOnError) {
                throw syncError('sync_in_progress', 'SyncInProgressError');
            }
            return;
        }

        if (!this.isAuthenticated || !this.currentUserId) {
            console.log('[SyncService] Not authenticated or no user selected. Skipping sync.');
            if (throwOnError) throw syncError('sync_sign_in_required', 'SyncSignInRequiredError');
            return;
        }
        if (!this.syncEnabled) {
            console.log('[SyncService] Sync disabled. Skipping sync.');
            if (throwOnError) throw syncError('sync_disabled', 'SyncDisabledError');
            return;
        }
        if (getCryptoMode() === 'e2ee' && !hasMasterKey()) {
            console.log('[SyncService] Encryption locked. Skipping sync.');
            this.skippedWhileLocked = true;
            if (throwOnError) throw syncError('encryption_locked', 'EncryptionLockedError');
            return;
        }
        // Automatic encryption setup undecided: this pass only pulls. Nothing
        // is read to go up and no audio is uploaded, so no note can reach the
        // server in plain text; the encryption state of every response is
        // still checked before anything is applied.
        const uploadsHeldForSetup = uploadLocalChanges && reason !== 'e2ee_migration' && this.encryptionSetupHeld();
        if (uploadsHeldForSetup) {
            console.log('[SyncService] Waiting for automatic encryption setup. Pulling only.');
            uploadLocalChanges = false;
        }
        if (this.keyCheckHolds > 0 && uploadLocalChanges && reason !== 'e2ee_migration') {
            console.log('[SyncService] Checking the encryption state. Skipping sync.');
            this.skippedForKeyCheck = true;
            if (throwOnError) throw syncError('encryption_check_in_progress', 'EncryptionCheckInProgressError');
            return;
        }
        // Claimed before the first await: two calls in the same tick (a poll
        // and a scheduled sync) must never both pass the check above and run
        // two passes side by side over the same notes.
        this.isSyncing = true;
        let pendingEncryptionMigration: Awaited<ReturnType<typeof storage.getEncryptionMigrationState>>;
        try {
            pendingEncryptionMigration = await storage.getEncryptionMigrationState(this.currentUserId);
        } catch (error) {
            this.isSyncing = false;
            throw error;
        }
        const migrationNeedsOwner =
            pendingEncryptionMigration === 'local' ||
            (pendingEncryptionMigration === 'sync' && (getCryptoMode() !== 'e2ee' || !hasMasterKey()));
        if (migrationNeedsOwner && reason !== 'e2ee_migration') {
            this.isSyncing = false;
            console.log('[SyncService] E2EE migration is pending. Skipping regular sync until encryption is ready.');
            if (throwOnError) throw syncError('encryption_migration_pending', 'EncryptionMigrationPendingError');
            return;
        }

        console.log(`[SyncService] Starting sync for user ${this.currentUserId}. Reason: ${reason}`);
        this.passesStarted++;
        this.versionsWithoutNote = false;
        // A full pass sends everything the hold kept back.
        if (uploadsHeldForSetup) this.uploadsHeld = true;
        else if (uploadLocalChanges) this.uploadsHeld = false;
        let passCompleted = false;
        this.followUpRequested = false;
        let changedDuringSync = false;
        // Stamp the generation the ciphertext was produced under. Plaintext
        // (local mode) is epoch 0; encrypted writes carry the current key epoch.
        const outgoingEncEpoch = getCryptoMode() === 'e2ee' ? this.currentKeyEpoch : 0;

        try {
            // 1. Gather local changes. The flags of every row are read without
            // the texts; only the notes and versions that go up are read in
            // full (and decrypted).
            const e2ee = isE2ee();
            let allNoteMeta = await getNoteSyncMetaLocal(this.currentUserId);
            // Recordings deleted here go from the server by their id, before the
            // push: its has_audio=false drops whatever recording the server has,
            // another device's new one included.
            if (uploadLocalChanges && await this.deleteQueuedAudioObjects(this.currentUserId, allNoteMeta)) {
                allNoteMeta = await getNoteSyncMetaLocal(this.currentUserId);
            }
            const noteMetaById = new Map(allNoteMeta.map((n) => [n.id, n]));
            const allImprovementMeta = uploadLocalChanges
                ? await getImprovementSyncMetaLocal(this.currentUserId)
                : [];
            // A deletion erases the note's recording on the server too: it waits
            // until the audio pass has brought that recording into the trash.
            const goesUp = (n: Note | NoteSyncMeta) => noteNeedsPush(n, e2ee) && !deletionAwaitsAudio(n, e2ee);
            const dirtyNoteIds = new Set(
                uploadLocalChanges ? allNoteMeta.filter(goesUp).map((n) => n.id) : [],
            );
            const dirtyImprovementIds = allImprovementMeta
                .filter((imp) => improvementNeedsPush(imp, noteMetaById.get(imp.note_id), e2ee))
                .map((imp) => imp.id);
            const dirtyNotes = (await getNotesByIdsLocal(this.currentUserId, dirtyNoteIds)).filter(goesUp);
            const dirtyImprovements = (await getImprovementsByIdsLocal(this.currentUserId, dirtyImprovementIds))
                .filter((imp) => improvementNeedsPush(imp, noteMetaById.get(imp.note_id), e2ee));
            // The version each note shows (what a full read lists as
            // note.improvements: not deleted, active), for is_active below.
            const activeImprovementByNote = new Map<string, string>();
            for (const imp of allImprovementMeta) {
                if (imp.deleted || !imp.is_active || activeImprovementByNote.has(imp.note_id)) continue;
                activeImprovementByNote.set(imp.note_id, imp.id);
            }
            const hasLocalNotes = allNoteMeta.some((n) => shouldSyncNote(n));
            // updated_at of every row as this pass read it. The pass awaits the
            // network and the crypto for a long time; a row whose stamp moved
            // meanwhile was edited here (typing, a transcript arriving) and its
            // snapshot must never be written back over it. A note sent up keeps
            // the stamp of the copy that is sent.
            const noteStamps = new Map<string, string | null>(
                allNoteMeta.map((n) => [n.id, n.updated_at ?? null]),
            );
            dirtyNotes.forEach((n) => noteStamps.set(n.id, n.updated_at ?? null));
            // The same for the versions.
            const improvementStamps = new Map<string, string | null>(
                allImprovementMeta.map((imp) => [imp.id, imp.updated_at ?? null]),
            );
            dirtyImprovements.forEach((imp) => improvementStamps.set(imp.id, imp.updated_at ?? null));

            // 2. Prepare changes for server
            const changes: SyncChangeRequest[] = [];
            const improvementChanges: SyncImprovementChangeRequest[] = [];
            const noteMap = new Map<string, Note>();
            const improvementMap = new Map<string, typeof dirtyImprovements[number]>();
            /** Notes this pass deletes on the server. */
            const deletedNoteIds = new Set<string>();

            let processedNotes = 0;
            const YIELD_EVERY = 20;
            for (const note of dirtyNotes) {
                if (!note.id || typeof note.id !== 'string' || note.id.trim().length === 0) {
                    console.warn('[SyncService] Skipping note with empty id');
                    continue;
                }

                noteMap.set(note.id, note);

                const shouldDelete = !!note.deleted || !!note.pending_delete || !!note.pending_server_delete;

                // Skip notes that failed decryption — never send '[Encrypted]', and never
                // send a locked note (no key here): its empty text would wipe the server copy.
                if (note.locked) {
                    console.warn(`[SyncService] Skipping locked note ${note.id} — no key to read it on this device`);
                    continue;
                }
                if (!shouldDelete && (note.content === '[Encrypted]' || note.title === '[Encrypted]' || note.transcription === '[Encrypted]')) {
                    console.warn(`[SyncService] Skipping note ${note.id} with placeholder content — decryption may have failed`);
                    continue;
                }

                if (shouldDelete) deletedNoteIds.add(note.id);
                const titleToSync = shouldDelete ? '' : await encryptForSync(note.title || '');
                // The deletion of its recording by id has no answer yet: the text
                // goes, the server's audio is left to that deletion.
                const audioDeleteWaits = !shouldDelete && !note.has_audio && this.audioDeleteWaits(note);
                const contentToSync = shouldDelete ? '' : await encryptForSync(note.content || '');
                const transcriptionToSync = !shouldDelete && note.transcription
                    ? await encryptForSync(note.transcription)
                    : null;

                changes.push({
                    id: note.id,
                    content_ciphertext: contentToSync,
                    content_nonce: note.content_nonce ?? null,
                    title: titleToSync,
                    deleted: shouldDelete,
                    base_version: note.version ?? 0,
                    client_updated_at: note.updated_at || new Date().toISOString(),
                    is_active: note.is_active,
                    is_pinned: note.is_pinned ?? false,
                    is_protected: !!note.is_protected,
                    last_variant_id: null,
                    enc_epoch: outgoingEncEpoch,
                    transcription_ciphertext: transcriptionToSync,
                    audio_duration: audioDeleteWaits ? null : note.audio_duration ?? null,
                    has_audio: !shouldDelete && (!!note.has_audio || audioDeleteWaits),
                    // Decided here, not by the server: with end-to-end encryption
                    // it cannot compare the text.
                    content_updated_at: note.content_updated_at || null,
                });
                processedNotes += 1;
                if (processedNotes % YIELD_EVERY === 0) {
                    await breathe();
                }
            }

            let processedImprovements = 0;
            for (const improvement of dirtyImprovements) {
                // The versions of a deleted note go after it (deleteVersionsWithNotes).
                if (deletedNoteIds.has(improvement.note_id)) continue;
                improvementMap.set(improvement.id, improvement);
                const isActive = activeImprovementByNote.get(improvement.note_id) === improvement.id;

                let improvementTitle: string | null = null;
                if (improvement.encrypted_title) {
                    try {
                        const titlePlain = await decrypt(improvement.encrypted_title);
                        improvementTitle = await encryptForSync(titlePlain);
                    } catch (e) {
                        console.warn('[SyncService] Failed to re-encrypt improvement title', e);
                        improvementTitle = null;
                    }
                }

                improvementChanges.push({
                    id: improvement.id,
                    note_id: improvement.note_id,
                    // Skip improvements that failed decryption
                    content_ciphertext: (improvement.content && improvement.content !== '[Encrypted]')
                        ? await encryptForSync(improvement.content)
                        : '',
                    content_nonce: improvement.content_nonce ?? null,
                    encrypted_title: improvementTitle,
                    label: improvement.label ?? null,
                    option_id: improvement.option_id ?? null,
                    deleted: !!improvement.deleted,
                    base_version: improvement.version ?? 0,
                    client_updated_at: improvement.updated_at || new Date().toISOString(),
                    is_active: isActive,
                    enc_epoch: outgoingEncEpoch,
                });
                processedImprovements += 1;
                if (processedImprovements % YIELD_EVERY === 0) {
                    await breathe();
                }
            }

            // 3. Send to server (monotonic seq cursor; 0 = full pull)
            const sinceSeq = !hasLocalNotes || this.lastSyncSeq == null ? 0 : this.lastSyncSeq;

            // Written down before the request: its reply may never arrive.
            const sentTextsKey = `${SENT_TEXTS_KEY}_${this.currentUserId}`;
            let sentTexts = parseSentTexts(await AsyncStorage.getItem(sentTextsKey).catch(() => null));
            if (changes.length > 0) {
                sentTexts = withSentTexts(sentTexts, changes);
                await AsyncStorage.setItem(sentTextsKey, JSON.stringify(sentTexts)).catch((error) => {
                    console.warn('[SyncService] Could not note the texts being sent', error);
                });
            }
            // Versions too (the server keeps their client_updated_at), in a list
            // of their own: a push of many versions (enabling encryption) must
            // not push the notes out of the 300 the list keeps.
            const sentVersionsKey = `${SENT_TEXTS_KEY}_versions_${this.currentUserId}`;
            let sentVersions = parseSentTexts(await AsyncStorage.getItem(sentVersionsKey).catch(() => null));
            if (improvementChanges.length > 0) {
                sentVersions = withSentTexts(sentVersions, improvementChanges);
                await AsyncStorage.setItem(sentVersionsKey, JSON.stringify(sentVersions)).catch((error) => {
                    console.warn('[SyncService] Could not note the versions being sent', error);
                });
            }

            // Encryption went on or off while the texts were being prepared: a
            // protected note chosen for an encrypted account would go up as plain
            // text. Nothing is sent; the next pass chooses again.
            if (isE2ee() !== e2ee) {
                console.log('[SyncService] The encryption mode changed while the changes were prepared; nothing is sent.');
                if (throwOnError) throw syncError('encryption_changed', 'EncryptionChangedError');
                this.scheduleAutoSync();
                return;
            }

            const response = await notesApi.sync({
                changes,
                improvement_changes: improvementChanges,
                since_seq: sinceSeq,
                vault_generation: this.currentVaultGeneration,
                transition_token: this.currentTransitionToken ?? undefined,
            });

            // Encryption state is part of every modern sync response. Check it
            // before applying notes or clearing dirty flags: a clean stale
            // device receives no write conflict, but still has to lock when
            // another device enables E2EE.
            const encryptionStateChanged = await this.reconcileEncryptionState(
                response.enc_mode,
                response.key_epoch,
                response.vault_generation,
                response.transition_state,
                response.transition_owned === true,
            );
            if (encryptionStateChanged) {
                if (throwOnError) {
                    throw syncError('encryption_changed', 'EncryptionChangedError');
                }
                return;
            }

            // Track server seqs we could NOT apply (e.g. locked while in another
            // crypto mode), so we never advance the cursor past them.
            const deferredSeqs: number[] = [];

            // 4. Process response
            const allConflicts = response.conflicts || [];
            const allImprovementConflicts = response.improvement_conflicts || [];
            const conflictedNoteIds = new Set(allConflicts.map((c) => c.id));
            const retryableNoteConflictIds = new Set(
                allConflicts
                    .filter((c) => isRetryableSyncConflict(c.error))
                    .map((c) => c.id),
            );
            if (conflictedNoteIds.size > 0) {
                console.warn(`[SyncService] Server reported ${conflictedNoteIds.size} note conflicts; keeping local notes dirty.`);
            }

            // Surface encryption-mode mismatches so the app can transition this
            // device (e.g. another device disabled E2EE for the account).
            const encConflict = (
                allConflicts.find(
                    (c) => c.error === 'encryption_disabled'
                        || c.error === 'encryption_required'
                        || c.error === 'key_epoch_mismatch'
                        || c.error === 'vault_generation_mismatch'
                        || c.error === 'encryption_transition_in_progress',
                )
                ?? allImprovementConflicts.find(
                    (c) => c.error === 'encryption_disabled'
                        || c.error === 'encryption_required'
                        || c.error === 'key_epoch_mismatch'
                        || c.error === 'vault_generation_mismatch'
                        || c.error === 'encryption_transition_in_progress',
                )
            ) as SyncEncryptionConflict | undefined;
            if (encConflict) {
                if (this.encryptionConflictHandler) {
                    await this.encryptionConflictHandler({
                        enc_mode: encConflict.server_enc_mode ?? response.enc_mode ?? null,
                        key_epoch: encConflict.server_key_epoch ?? response.key_epoch ?? null,
                        previous_key_epoch: this.currentKeyEpoch,
                        vault_generation: encConflict.server_vault_generation ?? response.vault_generation ?? null,
                        previous_vault_generation: this.currentVaultGeneration,
                        transition_state: encConflict.transition_state ?? response.transition_state ?? null,
                        transition_owned: encConflict.transition_owned ?? response.transition_owned ?? false,
                    });
                }
                // The rejected changes must remain dirty, and the response must
                // be replayed after reconciliation. Do not apply it or advance
                // the cursor in the stale crypto mode.
                if (throwOnError) {
                    console.warn(`[SyncService] Server rejected stale encryption state: ${encConflict.error}`);
                    throw syncError('encryption_changed', 'EncryptionChangedError');
                }
                return;
            }

            const serverNotes = [
                ...(response.updated || []),
                ...(response.server_changes || []),
            ];
            const uniqueIncoming = new Map<string, ServerNote>();
            serverNotes.forEach(n => uniqueIncoming.set(n.id, n));
            uniqueIncoming.forEach((note) => this.noteServerAudioScheme(note.id, note.audio_available ? note.audio_enc_scheme : null));

            // Only the notes whose deletion the server took: a refused one (another
            // device edited the note) still lives there, and its versions with it.
            const versionDeletions = await this.deleteVersionsWithNotes(
                allImprovementMeta.filter((version) => (
                    deletedNoteIds.has(version.note_id)
                    && !conflictedNoteIds.has(version.note_id)
                    && !!uniqueIncoming.get(version.note_id)?.deleted
                )),
                outgoingEncEpoch,
                response.next_cursor ?? sinceSeq,
            );
            const versionsStillThere = versionDeletions.notesWithVersionsLeft;

            if (uniqueIncoming.size > 0) {
                // A dirty local edit that lost optimistic concurrency must not
                // be overwritten by the server echo. Keep its semantic content,
                // rebase it onto the observed server version below, and retry.
                const safeIncoming = Array.from(uniqueIncoming.values()).filter(
                    (note) => !retryableNoteConflictIds.has(note.id) && !versionsStillThere.has(note.id),
                );
                const res = await this.applyServerChanges(safeIncoming, !uploadLocalChanges, noteStamps, noteMap, sentTexts);
                deferredSeqs.push(...res.deferredSeqs);
            }

            const incomingImprovements = [
                ...(response.improvement_updates || []),
                ...(response.improvement_changes || []),
            ];
            const conflictedImprovementIds = new Set(allImprovementConflicts.map((c) => c.id));
            const retryableImprovementConflictIds = new Set(
                allImprovementConflicts
                    .filter((c) => isRetryableSyncConflict(c.error))
                    .map((c) => c.id),
            );
            if (conflictedImprovementIds.size > 0) {
                console.warn(`[SyncService] Server reported ${conflictedImprovementIds.size} improvement conflicts; keeping local improvements dirty.`);
            }
            
            // Check if still unlocked before applying (safety)
            if (getCryptoMode() === 'e2ee' && !hasMasterKey()) {
                console.log('[SyncService] Encryption locked before applying server improvements. Skipping.');
                return;
            }

            if (incomingImprovements.length > 0) {
                const safeIncomingImprovements = incomingImprovements.filter(
                    (improvement) => !retryableImprovementConflictIds.has(improvement.id)
                        // As it was before it was deleted with its note a moment ago.
                        && !versionDeletions.deleted.has(improvement.id),
                );
                const res = await this.applyServerImprovements(
                    safeIncomingImprovements,
                    !uploadLocalChanges,
                    improvementStamps,
                    sentVersions,
                );
                deferredSeqs.push(...res.deferredSeqs);
            }

            // Rebase retryable conflicts after the pull. This is especially
            // important when another device only re-encrypted a note: an
            // offline semantic edit must survive that mechanical version bump.
            // Move the client timestamp past the observed server timestamp so
            // the replay guard accepts the retry even when device clocks differ.
            for (const conflict of allConflicts) {
                if (!retryableNoteConflictIds.has(conflict.id) || !this.currentUserId) continue;
                const local = noteMap.get(conflict.id);
                if (!local) continue;
                const incoming = uniqueIncoming.get(conflict.id);
                const serverNote = incoming && withoutDeletedAudio(incoming, await getNoteSyncMetaByIdLocal(this.currentUserId, conflict.id));
                // A stale_timestamp conflict carries no version (only the
                // server's stamp, from a device whose clock runs ahead) and the
                // server copy is usually pulled already: the base is unchanged,
                // only the stamp moves, else the note is re-sent with the same
                // old stamp and refused on every pass.
                const serverVersion = conflict.server_version ?? serverNote?.version
                    ?? (conflict.error === 'stale_timestamp' ? local.version ?? 0 : undefined);
                if (serverVersion == null) continue;
                // The retry replaces the other device's text: keep that first.
                if (serverNote) await this.keepServerNote(serverNote, local, sentTexts, serverVersion);
                const retryTimestamp = rebasedClientTimestamp(
                    Date.now(),
                    conflict.server_updated_at ?? serverNote?.updated_at,
                );
                // Audio the other device added meanwhile: the retry keeps it.
                if (serverNote && !serverNote.deleted && serverNote.audio_available) {
                    await adoptServerNoteAudio(this.currentUserId, conflict.id, {
                        size: serverAudioPlainSize(serverNote.audio_size_bytes, serverNote.audio_enc_scheme),
                        duration: serverNote.audio_duration,
                    });
                    // Or put in place of the copy held here: this response is not
                    // merged into the note, and the audio pass runs before the retry.
                    const current = await getNoteSyncMetaByIdLocal(this.currentUserId, conflict.id);
                    if (current) await this.recordServerAudio(this.currentUserId, current, serverNote);
                } else if (serverNote?.deleted) {
                    // Deleted there: the retry brings the note back, its recording has to go up anew.
                    const current = await getNoteSyncMetaByIdLocal(this.currentUserId, conflict.id);
                    if (current) await this.recordServerAudio(this.currentUserId, current, serverNote);
                }
                // Bookkeeping only: the stored text may be newer than the copy
                // this pass sent, and it is what the retry must carry.
                await updateSyncStateLocal(this.currentUserId, 'notes', conflict.id, {
                    version: serverVersion,
                    updated_at: retryTimestamp,
                    dirty: true,
                    synced: 0,
                    // Protected on another device meanwhile: this edit does not undo that.
                    ...(serverNote?.is_protected && !serverNote.deleted && serverVersion > (local.version ?? 0)
                        ? { is_protected: true } : {}),
                });
            }

            for (const conflict of allImprovementConflicts) {
                if (!retryableImprovementConflictIds.has(conflict.id) || !this.currentUserId) continue;
                const local = improvementMap.get(conflict.id);
                if (!local) continue;
                const serverImprovement = incomingImprovements.find((item) => item.id === conflict.id);
                const serverVersion = conflict.server_version ?? serverImprovement?.version
                    ?? (conflict.error === 'stale_timestamp' ? local.version ?? 0 : undefined);
                if (serverVersion == null) continue;
                // As for notes: the retry replaces the other device's version.
                if (serverImprovement) {
                    await this.keepServerImprovement(serverImprovement, local, noteMetaById.get(local.note_id), sentVersions, serverVersion);
                }
                const retryTimestamp = rebasedClientTimestamp(
                    Date.now(),
                    conflict.server_updated_at ?? serverImprovement?.updated_at,
                );
                await updateSyncStateLocal(this.currentUserId, 'note_improvements', conflict.id, {
                    version: serverVersion,
                    updated_at: retryTimestamp,
                    dirty: true,
                    synced: 0,
                });
            }

            // 5. Cleanup dirty flags
            for (const change of changes) {
                const local = noteMap.get(change.id);
                if (!local || !this.currentUserId) continue;

                // Never clear dirty on conflicted notes — they'll be re-sent next cycle.
                if (conflictedNoteIds.has(change.id)) {
                    continue;
                }

                const serverNote = uniqueIncoming.get(change.id);
                const serverConfirmedDelete = !!serverNote?.deleted;

                if (deletedNoteIds.has(change.id) && versionsStillThere.has(change.id)) {
                    // Not finished: the deletion goes again, on the version it got now.
                    // After a failed request with the next regular pass, not at once.
                    await updateSyncStateLocal(this.currentUserId, 'notes', local.id, {
                        version: serverNote?.version ?? (local.version ?? 0) + 1,
                    });
                    if (versionDeletions.answered) changedDuringSync = true;
                    continue;
                }

                if (local.pending_server_delete) {
                    if (serverNote && !serverConfirmedDelete) continue;
                    // Its recording went with it: the file here is the only copy,
                    // and goes up anew if the note is synced again. Left marked as
                    // synced it never did, and signing out erased it unasked.
                    await setNoteAudioSyncState(this.currentUserId, local.id, {
                        audio_synced: 0, audio_remote: 0, audio_local_size: null, audio_server_size: null,
                        audio_object_id: null, audio_delete_object_id: null,
                    });
                    await updateSyncStateLocal(this.currentUserId, 'notes', local.id, {
                        pending_server_delete: false,
                        dirty: false,
                        synced: 0,
                        deleted: false,
                    });
                    continue;
                }

                if (change.deleted || serverConfirmedDelete) {
                    await hardDeleteNoteLocal(this.currentUserId, local.id);
                } else {
                    // The server knows now that the note has no audio (and one without
                    // the deletion by id dropped it with this push): nothing is left to delete.
                    if (!change.has_audio && local.audio_delete_object_id) {
                        await finishNoteAudioDelete(this.currentUserId, local.id, local.audio_delete_object_id);
                    }
                    // Clear dirty regardless of whether server echoed the note back.
                    // If the server didn't return a conflict, the change was accepted.
                    // Only if the note was not edited since this pass read it:
                    // a newer edit stays dirty (on the new base version) and
                    // goes up with the next pass.
                    const acceptedVersion = serverNote?.version ?? Math.max(local.version ?? 0, change.base_version ?? 0) + 1;
                    const acked = await updateSyncStateLocal(this.currentUserId, 'notes', local.id, {
                        dirty: false,
                        synced: 1,
                        version: acceptedVersion,
                    }, noteStamps.get(local.id) ?? null);
                    if (!acked) {
                        await updateSyncStateLocal(this.currentUserId, 'notes', local.id, {
                            version: acceptedVersion,
                        });
                        changedDuringSync = true;
                        console.log(`[SyncService] Note ${local.id} changed during sync; keeping it for the next push.`);
                    }
                }
            }

            if (improvementChanges.length > 0) {
                const processedImprovementIds = new Set(incomingImprovements.map(imp => imp.id));
                for (const change of improvementChanges) {
                    if (conflictedImprovementIds.has(change.id)) continue;
                    if (!processedImprovementIds.has(change.id)) continue;
                    const localImprovement = improvementMap.get(change.id);
                    if (!localImprovement || !this.currentUserId) continue;
                    const acceptedVersion = incomingImprovements.find((imp) => imp.id === change.id)?.version ?? Math.max(localImprovement.version ?? 0, change.base_version ?? 0) + 1;
                    const acked = await updateSyncStateLocal(this.currentUserId, 'note_improvements', change.id, {
                        dirty: false,
                        synced: 1,
                        version: acceptedVersion,
                    }, improvementStamps.get(change.id) ?? null);
                    if (!acked) {
                        await updateSyncStateLocal(this.currentUserId, 'note_improvements', change.id, {
                            version: acceptedVersion,
                        });
                        changedDuringSync = true;
                    }
                }
            }

            // 6. Advance the cursor — but NEVER past an item we failed to apply
            //    (e.g. a ciphertext we could not decrypt yet). Those stay behind
            //    the watermark so they're retried once a key becomes available.
            const serverNext = versionDeletions.cursor ?? response.next_cursor;
            let finalSeq: number | null = this.lastSyncSeq;
            if (serverNext != null) {
                finalSeq = serverNext;
                if (deferredSeqs.length > 0) {
                    const minDeferred = Math.min(...deferredSeqs);
                    // Hold the cursor strictly below the earliest deferred item.
                    finalSeq = Math.min(serverNext, minDeferred - 1);
                    // Never move backwards past where we already were.
                    if (this.lastSyncSeq != null) {
                        finalSeq = Math.max(finalSeq, this.lastSyncSeq);
                    }
                }
            }
            await this.notifySuccess(finalSeq);
            const pendingEncryptionMigration = await storage.getEncryptionMigrationState(this.currentUserId);
            if (pendingEncryptionMigration === 'sync') {
                const { unsyncedCount } = await this.getSyncStatus(this.currentUserId);
                if (unsyncedCount === 0) {
                    await storage.clearEncryptionMigrationState(this.currentUserId);
                }
            }
            passCompleted = true;

        } catch (e) {
            if (isNetworkError(e)) {
                // Offline is expected; the next sync retries. No extra pass
                // for calls that came meanwhile: the regular poll retries.
                this.followUpRequested = false;
                console.warn('[SyncService] Sync skipped: offline');
            } else {
                console.error('[SyncService] Sync failed', e);
            }
            if (throwOnError) throw e;
        } finally {
            this.isSyncing = false;
            this.endListeners.forEach((l) => { try { l(); } catch { /* a listener must not break sync */ } });
        }

        // The hold ended while this pull ran: the full pass goes right away.
        const heldUploadsReleased = this.uploadsHeld && !this.encryptionSetupHeld();
        // An edit made during the pass asked for a sync that was ignored as
        // "already in progress"; send it now instead of waiting for the poll.
        if (heldUploadsReleased) {
            this.followUpRequested = false;
            void this.syncNow('auto');
        } else if (changedDuringSync || this.followUpRequested) {
            this.followUpRequested = false;
            this.scheduleAutoSync();
        }

        // Audio blobs ride behind the text sync, outside the isSyncing critical
        // section so slow transfers never block the next text sync. Retries are
        // driven by the per-note state flags, so a failed pass self-heals on the
        // following sync.
        // Not when the full pass was just started: it moves the audio both
        // ways, and a download-only pass still running would make it skip
        // the recordings the hold kept back.
        if (!heldUploadsReleased) {
            // "Sync now": recordings that wait after a failure go at once.
            if (reason === 'manual') this.resetAudioRetries();
            void this.syncAudioBlobs(uploadLocalChanges).catch((audioError) => {
                console.warn('[SyncService] Audio blob sync failed', audioError);
            });
        }

        // "Sync now" pulled; its upload part waits for the setup.
        if (passCompleted && uploadsHeldForSetup && throwOnError) {
            throw syncError('encryption_setup_in_progress', 'EncryptionSetupInProgressError');
        }
    }

    /**
     * Deletes the versions of notes the server has just deleted. They are rows of
     * their own there: left behind, they stay encrypted for good and the account
     * can never leave end-to-end encryption. Never in the request that deletes the
     * notes: the server judges every row by itself and would delete the versions
     * of a note whose deletion it refused.
     * notesWithVersionsLeft: notes whose deletion must be sent again, because some
     * version is still there (another device changed it, or no answer came).
     */
    private async deleteVersionsWithNotes(
        versions: ImprovementSyncMeta[],
        encEpoch: number,
        sinceSeq: number,
    ): Promise<{ deleted: Set<string>; notesWithVersionsLeft: Set<string>; answered: boolean; cursor: number | null }> {
        const notesWithVersionsLeft = new Set<string>();
        const userId = this.currentUserId;
        const onServer = new Map(versions
            // Never sent, or its own deletion was taken before: nothing to delete there.
            .filter((version) => (version.version ?? 0) > 0 && !(version.deleted && version.synced))
            .map((version) => [version.id, version]));
        if (!userId || onServer.size === 0) return { deleted: new Set(), notesWithVersionsLeft, answered: true, cursor: null };
        let answer: Awaited<ReturnType<typeof notesApi.sync>>;
        try {
            answer = await notesApi.sync({
                changes: [],
                improvement_changes: [...onServer.values()].map((version) => versionDeletion(version, encEpoch)),
                since_seq: sinceSeq,
                vault_generation: this.currentVaultGeneration,
                transition_token: this.currentTransitionToken ?? undefined,
            });
        } catch (error) {
            console.warn('[SyncService] The versions of deleted notes are not deleted yet:', getErrorMessage(error));
            onServer.forEach((version) => notesWithVersionsLeft.add(version.note_id));
            return { deleted: new Set(), notesWithVersionsLeft, answered: false, cursor: null };
        }
        let answered = true;
        for (const conflict of answer.improvement_conflicts || []) {
            const version = onServer.get(conflict.id);
            if (!version) continue;
            onServer.delete(conflict.id);
            // Not there any more: nothing is left to delete.
            if (conflict.error === 'note_not_found' || conflict.error === 'improvement_id_in_use_by_another_user') continue;
            notesWithVersionsLeft.add(version.note_id);
            if (!isRetryableSyncConflict(conflict.error)) {
                // The account's encryption is changing: the next pass deals with it.
                answered = false;
                continue;
            }
            await updateSyncStateLocal(userId, 'note_improvements', version.id, {
                version: conflict.server_version ?? version.version,
                updated_at: rebasedClientTimestamp(Date.now(), conflict.server_updated_at),
            });
        }
        const echoed = new Map((answer.improvement_updates || []).map((version) => [version.id, version]));
        for (const version of onServer.values()) {
            // The note may stay here (kept on this phone only): its versions wait
            // to go up again, should it sync again one day. Gone with it otherwise.
            await updateSyncStateLocal(userId, 'note_improvements', version.id, {
                ...(version.deleted ? { dirty: false, synced: 1 } : { dirty: true, synced: 0 }),
                version: echoed.get(version.id)?.version ?? (version.version ?? 0) + 1,
            });
        }
        // The cursor moves past these deletions only if nothing else came with them.
        const others = [...(answer.server_changes || []), ...(answer.improvement_changes || [])]
            .some((row) => !onServer.has(row.id));
        return { deleted: new Set(onServer.keys()), notesWithVersionsLeft, answered, cursor: others ? null : answer.next_cursor ?? null };
    }

    /**
     * Keeps another device's version of an AI version, which a retry is about
     * to replace, as a separate note on this phone only: a version cannot be
     * kept on the phone alone, and a new one would go up with its note.
     * Nothing to keep when it says the same, or cannot be read. The rules and
     * the result are those of keepServerNote.
     */
    private async keepServerImprovement(
        server: ServerImprovement,
        local: NoteImprovement,
        parent: NoteSyncMeta | undefined,
        sentVersions: SentTexts,
        serverVersion = server.version ?? 0,
    ): Promise<string | null> {
        if (server.deleted || !server.content_ciphertext || serverVersion <= (local.version ?? 0) || local.deleted
            || isOwnSentText(sentVersions, {
                id: server.id,
                content_updated_at: parseServerTime(server.updated_at)?.toISOString() ?? null,
            })) return null;
        let content: string;
        let title: string;
        try {
            content = await decryptFromSync(server.content_ciphertext);
            title = server.encrypted_title ? await decryptFromSync(server.encrypted_title) : '';
        } catch (error) {
            console.warn(`[SyncService] Could not read the server revision of version ${server.id}; no copy kept`, getErrorMessage(error));
            return null;
        }
        if (content === (local.content ?? '') && title === (local.title ?? '')) return null;
        return this.saveConflictCopy({ content, title }, local.title || local.label, server.updated_at, {
            is_protected: !!parent?.is_protected,
            privacy: parent?.privacy,
        });
    }

    /** Throws when the copy is not stored: the text it keeps must not be replaced then. */
    private async saveConflictCopy(
        { content, title }: { content: string; title: string },
        localTitle: string | null | undefined,
        savedAt: string | null | undefined,
        marks: Pick<Note, 'is_protected' | 'privacy'>,
    ): Promise<string> {
        const id = await generateUUID();
        const now = new Date().toISOString();
        const saved = await saveNoteLocal(this.currentUserId!, {
            id,
            title: conflictCopyTitle({
                title, localTitle, savedAt,
                language: i18n.language,
                translate: (key, fallback, options) => i18n.t(key, fallback, options) as string,
            }),
            content, encrypted_content: await encrypt(content),
            created_at: now, updated_at: now, is_active: true,
            ...marks, storage_scope: 'local_only',
            dirty: false, synced: 0, version: 0,
        }, { throwOnError: true });
        if (!saved) throw new Error('Could not preserve the conflicting text');
        return id;
    }

    // -----------------------------------------------------------------------
    // Audio blob sync. Runs after the text sync: uploads local recordings that
    // are not yet in server storage and downloads blobs recorded on other
    // devices. In E2EE mode blobs are encrypted client-side with the master
    // key (binary VAE1 framing); in standard mode the raw m4a is uploaded and
    // at-rest encryption is the bucket's responsibility.
    // -----------------------------------------------------------------------

    /** The last pass got versions whose note is not on this phone: they hold the cursor back. */
    private versionsWithoutNote = false;

    private audioSyncInProgress = false;
    /** When the running audio pass last got to another recording. */
    private audioSyncProgressAt = 0;
    /** Notes whose recording lies unencrypted on the server, as it last said (enc_scheme). */
    private plainServerAudio = new Set<string>();
    /** The server's per-recording limit: its default until /audio/upload-url reports one. */
    private audioSyncLimitBytes = AUDIO_SYNC_MAX_BYTES;
    /**
     * The server named its limit in this run (max_size_bytes, or a 413 that
     * names it). Until then the default is a guess: a recording refused in an
     * earlier run is asked about again, so a raised limit takes it even when it
     * is the only recording to upload.
     */
    private audioSyncLimitKnown = false;
    /**
     * Recordings (note id → file) refused by a 413 that named no limit, e.g. a
     * proxy's: it says nothing about other recordings, so the known limit is
     * kept and only this file waits, until the next launch.
     */
    private audioRefusedThisRun = new Map<string, string>();
    private audioLeftoversSwept = false;
    /** Pauses after failed transfers (utils/audioRetryPlan). */
    private audioRetries = new AudioRetryPlan();
    private audioRetryTimer: ReturnType<typeof setTimeout> | null = null;
    /** Note id -> its recording already in storage, waiting only for the commit. */
    private sentAudio = new Map<string, SentAudio>();

    private noteServerAudioScheme(noteId: string, scheme: string | null | undefined): void {
        if (scheme === 'none') this.plainServerAudio.add(noteId);
        else this.plainServerAudio.delete(noteId);
    }

    private resetAudioRetries(): void {
        this.audioRetries.reset();
        if (this.audioRetryTimer) clearTimeout(this.audioRetryTimer);
        this.audioRetryTimer = null;
    }

    /**
     * What failed is tried again by itself: with every text already sent, the
     * regular poll starts no sync, and so no audio pass. A whole sync, not just
     * the audio: its checks (key, encryption setup, account) come first.
     */
    private scheduleAudioRetry(): void {
        if (this.audioRetryTimer) clearTimeout(this.audioRetryTimer);
        this.audioRetryTimer = null;
        const now = Date.now();
        const at = this.audioRetries.nextAt(now);
        if (at === null) return;
        const timer = setTimeout(() => {
            this.audioRetryTimer = null;
            void this.syncNow('auto').catch(() => undefined);
        }, at - now + 50);
        (timer as { unref?: () => void }).unref?.();
        this.audioRetryTimer = timer;
    }

    /** The largest recording the server stores, as known now (for the note's "too large to sync"). */
    public getAudioSyncLimitBytes(): number {
        return this.audioSyncLimitBytes;
    }

    public async syncAudioNowAndWait(allowUploads = true): Promise<void> {
        // The running pass may have a hundred recordings to send, minutes of work: it
        // is waited for while it moves. A transfer that stands still ends by itself.
        await waitWhile(() => this.audioSyncInProgress, AUDIO_PASS_STALL_MS, () => this.audioSyncProgressAt);
        if (this.audioSyncInProgress) {
            throw syncError('sync_timeout', 'SyncTimeoutError');
        }
        await this.syncAudioBlobs(allowUploads, true);
    }

    /**
     * This server does not delete a recording by its id (or refuses to): asked
     * once per run, deletions go as before ids existed, and the queue is kept.
     */
    private audioObjectDeleteUnsupported = false;

    /**
     * Note id -> the recording the server confirmed deleted in this pass. The
     * push may say "no audio" only then: another phone can put a new recording
     * there at any time, and that push drops whatever the server has.
     */
    private audioDeletedThisPass = new Map<string, string>();

    /**
     * Whether the push must leave the note's server audio to its queued
     * deletion. Not while this device changes the account's encryption: the
     * server ends that only once no recording is left in the old mode.
     */
    private audioDeleteWaits(note: { id: string; audio_delete_object_id?: string | null }): boolean {
        return !!note.audio_delete_object_id && !this.audioObjectDeleteUnsupported && !this.currentTransitionToken
            && this.audioDeletedThisPass.get(note.id) !== note.audio_delete_object_id;
    }

    /**
     * Deletes from the server, by their ids, the recordings deleted here. The
     * queue is a column of the note: it outlives the app, and the same id is
     * sent until the server gives a clear answer. Resolves to whether any note
     * changed. Failures wait as the audio transfers do (audioRetries).
     */
    private async deleteQueuedAudioObjects(userId: string, notes: NoteSyncMeta[]): Promise<boolean> {
        this.audioDeletedThisPass.clear();
        if (Platform.OS === 'web' || this.audioObjectDeleteUnsupported) return false;
        const e2ee = isE2ee();
        const queued = notes.filter((note) => audioDeletePending(note, e2ee));
        if (queued.length === 0 || this.audioRetries.paused(Date.now())) return false;
        let changed = false;
        for (const note of queued) {
            const objectId = note.audio_delete_object_id!;
            const retryId = `delete:${note.id}`;
            if (this.audioRetries.waits(retryId, objectId, Date.now())) continue;
            try {
                const { outcome, transport } = await audioApi.deleteAudioObject(
                    note.id, objectId, this.currentVaultGeneration, this.currentTransitionToken,
                );
                if (userId !== this.currentUserId) return changed;
                if (outcome === 'unsupported') {
                    this.audioObjectDeleteUnsupported = true;
                    // Notes whose text already went while the deletion waited say
                    // "no audio" now, as before ids existed; that push ends their queue.
                    for (const left of queued) {
                        if (left.has_audio || left.dirty) continue;
                        changed = await updateSyncStateLocal(userId, 'notes', left.id, { dirty: true, synced: 0 }, left.updated_at ?? null) || changed;
                    }
                    return changed;
                }
                if (outcome === 'later') {
                    // The others would wait out the same dead network, one at each
                    // pass, with the text behind them: they wait with this one.
                    if (transport) {
                        for (const other of queued) {
                            if (other.id !== note.id) this.audioRetries.failed(`delete:${other.id}`, other.audio_delete_object_id!, false, Date.now());
                        }
                    }
                    this.audioRetries.failed(retryId, objectId, transport, Date.now());
                    if (transport) return changed;
                    continue;
                }
                if (outcome === 'replaced') await this.keepReplacingAudio(userId, note.id, objectId);
                else if (outcome === 'deleted') await this.settleDeletedAudio(userId, note.id, objectId);
                else await finishNoteAudioDelete(userId, note.id, objectId);
                changed = true;
                this.audioRetries.succeeded(retryId);
            } catch (error) {
                console.warn(`[SyncService] Could not finish the audio deletion of note ${note.id}:`, getErrorMessage(error));
                this.audioRetries.failed(retryId, objectId, isTransportFailure(error), Date.now());
            }
        }
        return changed;
    }

    /**
     * The server has dropped the recording deleted here. A note left without
     * audio is sent once more, now saying so (while the deletion waited, the
     * push kept has_audio). Its queue ends with that push (syncNow): should the
     * push fail, the next pass asks again whose recording is there first.
     */
    private async settleDeletedAudio(userId: string, noteId: string, objectId: string): Promise<void> {
        const cutShort = await getNoteSyncMetaByIdLocal(userId, noteId);
        if (cutShort?.audio_file_path && cutShort.audio_synced && !cutShort.audio_remote) {
            const path = cutShort.audio_file_path;
            const fileLeft = await AudioService.getFileSize(path).then((size) => size > 0, () => true);
            await settleCutShortAudioDelete(userId, noteId, path, fileLeft);
        }
        const note = await getNoteSyncMetaByIdLocal(userId, noteId);
        if (!note || note.has_audio) {
            await finishNoteAudioDelete(userId, noteId, objectId);
            return;
        }
        this.audioDeletedThisPass.set(noteId, objectId);
        if (!note.dirty) await updateSyncStateLocal(userId, 'notes', noteId, { dirty: true, synced: 0 });
    }

    /**
     * The recording deleted here was replaced on the server by another device's
     * meanwhile. The note takes that recording, so neither the push of
     * has_audio=false nor the upload of the recording that moved into its place
     * here removes it. Throws when the server does not describe it now: the
     * deletion stays queued and the answer will be the same.
     */
    private async keepReplacingAudio(userId: string, noteId: string, objectId: string): Promise<void> {
        const note = await getNoteSyncMetaByIdLocal(userId, noteId);
        if (!note) return;
        const path = note.audio_file_path ?? '';
        // The note already took another recording from the server.
        if (!path && note.has_audio) {
            await finishNoteAudioDelete(userId, noteId, objectId);
            return;
        }
        const target = await audioApi.getDownloadUrl(noteId, this.currentTransitionToken);
        const size = serverAudioPlainSize(target.size_bytes, target.enc_scheme);
        // This phone's own upload, its answer lost: the file here is that recording.
        const ownUpload = !!path && size != null && await AudioService.storedAudioPlainSize(path).catch(() => null) === size;
        if (!ownUpload && await takeReplacedNoteAudio(userId, noteId, objectId, path, { size, duration: target.duration ?? null })) return;
        // A file no recording of the note plays stays the note's audio: it may be
        // the only copy. What the server holds is recorded, so an old copy whose
        // deletion was cut short is seen as stale and downloaded anew.
        await setNoteAudioSyncState(userId, noteId, { audio_remote: 1, audio_server_size: size }, path);
        await finishNoteAudioDelete(userId, noteId, objectId);
    }

    /**
     * A recording about to go up in the place of a deleted one whose deletion
     * has no answer yet. Its commit replaces whatever the server has: fine for
     * the deleted one, but another phone's new recording is taken into the note
     * instead, as when the deletion itself finds it.
     */
    private async tookReplacingAudio(userId: string, note: NoteSyncMeta): Promise<boolean> {
        const deletedId = note.audio_delete_object_id!;
        let current: string | null;
        try {
            current = audioObjectIdFrom((await audioApi.getDownloadUrl(note.id, this.currentTransitionToken)).audio_object_id);
        } catch (error: any) {
            if (error?.response?.status === 404) return false; // nothing there
            throw error;
        }
        if (!current || current === deletedId) return false;
        await this.keepReplacingAudio(userId, note.id, deletedId);
        this.scheduleAutoSync(); // downloads it
        return true;
    }

    /** Ensure no server audio would be stranded by a key/mode transition. */
    public async ensureAllRemoteAudioAvailable(userId: string): Promise<void> {
        await this.measureLocalAudioCopies(userId);
        await this.syncAudioNowAndWait(false);
        const notes = await getNoteSyncMetaLocal(userId);
        // A stale copy counts as missing: the transition re-uploads the local
        // files, and this one would replace the newer server recording.
        // So does the recording a trashed note still waits for.
        const missing = notes.find((note) => (
            (shouldSyncNote(note) && !note.deleted && serverAudioMissingHere(note)) || deletionAwaitsAudio(note, isE2ee())
        ));
        if (missing) {
            console.warn(`[SyncService] Audio for note ${missing.id} is not available locally.`);
            throw syncError('audio_not_downloaded', 'AudioNotDownloadedError');
        }
    }

    /**
     * Protected notes the server holds: turning encryption off needs a decision
     * about them. Throws when the database cannot be read.
     */
    public async protectedNotesOnServer(userId: string): Promise<string[]> {
        return (await getNoteSyncMetaLocal(userId, true)).filter(isProtectedOnServer).map((note) => note.id);
    }

    /**
     * For turning encryption off, right after a full pull and never otherwise:
     * deletes from the server the versions whose note is deleted there. Older apps
     * left them behind with the note; no device can show them, they hold the
     * cursor back, stay encrypted, and the server never lets the account out.
     *
     * Only on proof: one full answer of the unchanged account names both the
     * version and its note as deleted, and nothing on this phone, trash included,
     * knows that note. A note that is merely missing, an answer that does not show
     * all this phone has synced, a version another device changes meanwhile: left
     * as they are. A failed request or read throws, with nothing more deleted.
     * `inTrash`: versions left because their note is in the trash of this phone.
     */
    public async deleteOrphanedVersions(userId: string): Promise<{ deleted: number; inTrash: number }> {
        const result = { deleted: 0, inTrash: 0 };
        if (!this.versionsWithoutNote || !userId || userId !== this.currentUserId) return result;
        if (!isE2ee() || !hasMasterKey()) return result;
        const request = (changes: SyncImprovementChangeRequest[], sinceSeq: number) => notesApi.sync({
            changes: [],
            improvement_changes: changes,
            since_seq: sinceSeq,
            vault_generation: this.currentVaultGeneration,
            transition_token: this.currentTransitionToken ?? undefined,
        });
        const sameAccountState = (answer: Awaited<ReturnType<typeof request>>) => (
            answer.enc_mode === 'e2ee'
            && !answer.transition_state
            && answer.key_epoch === this.currentKeyEpoch
            && (answer.vault_generation ?? 0) === this.currentVaultGeneration
            && Array.isArray(answer.server_changes)
            && Array.isArray(answer.improvement_changes)
        );

        const full = await request([], 0);
        const cursor = full.next_cursor;
        if (!sameAccountState(full) || cursor == null) {
            console.warn('[SyncService] The account changed or was not listed whole; no version is deleted.');
            return result;
        }
        const serverNotes = new Map(full.server_changes.map((note) => [note.id, note]));
        const missing = (await getNoteSyncMetaLocal(userId, true)).find((note) => (
            isSyncableNote(note, true) && note.synced === 1 && !note.dirty && !note.deleted
            && (note.version ?? 0) > 0 && !serverNotes.has(note.id)
        ));
        if (missing) {
            console.warn(`[SyncService] The server did not list note ${missing.id}, which is synced; no version is deleted.`);
            return result;
        }
        const orphans = full.improvement_changes.filter((version) => (
            !version.deleted && (version.version ?? 0) > 0 && serverNotes.get(version.note_id)?.deleted === true
        ));
        if (orphans.length === 0) return result;

        for (const version of orphans) {
            // An answer to an earlier deletion may have brought the note back.
            if (serverNotes.get(version.note_id)?.deleted !== true) continue;
            // Asked for each one, right before it goes.
            const { kept, trashed } = await findIdsKeptHere([version.note_id, version.id]);
            if (trashed.has(version.note_id)) {
                result.inTrash++;
                continue;
            }
            if (kept.size > 0) continue;
            if (userId !== this.currentUserId) return result;
            const answer = await request([versionDeletion({
                ...version,
                updated_at: rebasedClientTimestamp(Date.now(), version.updated_at),
            }, this.currentKeyEpoch)], cursor);
            const taken = (answer.improvement_updates || []).find((row) => row.id === version.id && row.deleted);
            if (!taken) {
                console.warn(`[SyncService] Version ${version.id} was not deleted; left as it is:`, answer.improvement_conflicts?.[0]?.error);
            } else {
                result.deleted++;
            }
            (answer.server_changes || []).forEach((note) => serverNotes.set(note.id, note));
            // Another phone brought the note back (it held an unsent edit) between the
            // answer above and this deletion: its version goes back too.
            if (taken && serverNotes.get(version.note_id)?.deleted !== true) await this.putVersionBack(version, taken, request, cursor);
            if (!sameAccountState(answer)) break;
        }
        console.log(`[SyncService] Deleted ${result.deleted} versions of deleted notes from the server; ${result.inTrash} have their note in the trash.`);
        return result;
    }

    /** Undoes the deletion of a version with the text the server had; throws when it could not be put back. */
    private async putVersionBack(
        version: ServerImprovement,
        deleted: ServerImprovement,
        request: (changes: SyncImprovementChangeRequest[], sinceSeq: number) => ReturnType<typeof notesApi.sync>,
        sinceSeq: number,
    ): Promise<void> {
        let failure: unknown = null;
        for (const waitMs of [0, 1000, 3000]) {
            if (waitMs) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
            try {
                const answer = await request([{
                    id: version.id,
                    note_id: version.note_id,
                    content_ciphertext: version.content_ciphertext,
                    content_nonce: version.content_nonce ?? null,
                    encrypted_title: version.encrypted_title ?? null,
                    label: version.label ?? null,
                    option_id: version.option_id ?? null,
                    deleted: false,
                    base_version: deleted.version,
                    client_updated_at: rebasedClientTimestamp(Date.now(), deleted.updated_at),
                    is_active: !!version.is_active,
                    enc_epoch: this.currentKeyEpoch,
                }], sinceSeq);
                // Whoever changed it since has it: only a version still deleted is not back.
                const now = [...(answer.improvement_updates || []), ...(answer.improvement_changes || [])]
                    .filter((row) => row.id === version.id).pop();
                if (now && !now.deleted) return;
                failure = answer.improvement_conflicts?.[0]?.error ?? 'no answer about the version';
            } catch (error) {
                failure = error;
            }
        }
        console.error(`[SyncService] Version ${version.id} of a note that came back could not be put back:`, getErrorMessage(failure));
        throw syncError('encryption_changed', 'EncryptionChangedError');
    }

    /**
     * Before the server copy of these notes is deleted: this phone must hold all
     * of it. The texts and versions must be readable, the recording whole; one
     * that is missing here or cannot be opened is downloaded again. Works in
     * either crypto mode (an encryption change resumed after a restart). Throws
     * a message for the person when the copy here is not complete.
     */
    public async ensureNotesCompleteHere(userId: string, ids: string[]): Promise<void> {
        const incomplete = (id: string, what: string) => {
            console.warn(`[SyncService] The copy of note ${id} on this phone is not complete: ${what}`);
            return syncError('protected_copy_incomplete', 'ProtectedCopyIncompleteError');
        };
        const placeholder = (text?: string | null) => text === '[Encrypted]';
        const notes = new Map((await getNotesByIdsLocal(userId, ids)).map((note) => [note.id, note]));
        const versionIds = (await getImprovementSyncMetaLocal(userId, true))
            .filter((version) => ids.includes(version.note_id) && !version.deleted).map((version) => version.id);
        const readable = new Set((await getImprovementsByIdsLocal(userId, versionIds))
            .filter((version) => !placeholder(version.content)).map((version) => version.id));
        if (versionIds.some((id) => !readable.has(id))) throw incomplete('?', 'a version cannot be read');
        for (const id of ids) {
            const note = notes.get(id);
            if (!note || note.locked || placeholder(note.content) || placeholder(note.title) || placeholder(note.transcription)) {
                throw incomplete(id, 'its text cannot be read');
            }
            const meta = await getNoteSyncMetaByIdLocal(userId, id);
            if (!meta) throw incomplete(id, 'its flags cannot be read');
            if (!meta.audio_remote) continue; // nothing of it on the server to lose
            try {
                if (await this.hasWholeAudio(meta)) continue;
            } catch (error) {
                // Not known to be whole is not whole; nor is it damaged, so nothing replaces it.
                console.warn(`[SyncService] Audio of note ${id} could not be checked:`, getErrorMessage(error));
                throw incomplete(id, 'its recording could not be checked');
            }
            try {
                await this.downloadNoteAudio(userId, meta);
            } catch (error) {
                console.warn(`[SyncService] Audio of note ${id} could not be downloaded:`, getErrorMessage(error));
                throw incomplete(id, 'its recording did not download');
            }
            const now = await getNoteSyncMetaByIdLocal(userId, id);
            // A download is checked while it is stored, in a new file. audio_remote 0:
            // the server had no recording to give.
            if (!now || (now.audio_remote && (!now.audio_file_path || now.audio_file_path === meta.audio_file_path))) {
                throw incomplete(id, 'its recording is missing');
            }
        }
    }

    /**
     * The recording of the note lies here whole: its own newer one, or all of the
     * server's. The file is opened to the end, whatever its format; a copy of a
     * server recording whose size is not known is not taken for whole (it is
     * downloaded again). Throws when the file could not be checked.
     */
    private async hasWholeAudio(note: NoteSyncMeta): Promise<boolean> {
        if (!note.audio_file_path || localAudioStale(note)) return false;
        const ownRecording = !isServerAudioCopy(note);
        if (!ownRecording && note.audio_server_size == null) return false;
        const size = await AudioService.openedAudioSize(note.audio_file_path);
        return size > 0 && (ownRecording || size === note.audio_server_size);
    }

    /**
     * Synced recordings whose file here is gone or cannot be opened (`unreadable`:
     * found damaged by the caller) are downloaded again by the next audio pass, as
     * on a new phone. The damaged file itself stays on disk. Returns how many.
     */
    public async dropUnusableAudioCopies(userId: string, unreadable: string[]): Promise<number> {
        const damaged = new Set(unreadable);
        let dropped = 0;
        for (const note of await getNoteSyncMetaLocal(userId)) {
            const path = note.audio_file_path;
            if (!shouldSyncNote(note) || note.deleted || !note.has_audio || !note.audio_remote || !path) continue;
            // A recording never uploaded is this phone's own: the server has another one.
            if (!isServerAudioCopy(note)) continue;
            if (!damaged.has(path) && await AudioService.getFileSize(path) > 0) continue;
            if (await setNoteAudioSyncState(userId, note.id, {
                audio_file_path: null, audio_synced: 0, audio_local_size: null,
            }, path)) dropped++;
        }
        return dropped;
    }

    /**
     * The file of a synced recording that this phone can never open (damaged, or
     * left under a key that is gone; the caller found that out by opening it) is
     * downloaded again. The new file is opened and checked while it is stored, and
     * only then replaces the old one; a recording not yet uploaded, or one the
     * server has no readable copy of, is left alone. Returns the new file or null.
     */
    public async replaceUnreadableAudio(path: string): Promise<string | null> {
        const userId = this.currentUserId;
        if (Platform.OS === 'web' || !userId || !this.syncEnabled || !this.isAuthenticated) return null;
        const e2ee = isE2ee();
        if (e2ee && !hasMasterKey()) return null; // locked: the key may open it yet
        const noteId = await findNoteIdByAudioPath(userId, path);
        const note = noteId ? await getNoteSyncMetaByIdLocal(userId, noteId) : null;
        if (!note || note.deleted || note.audio_file_path !== path) return null;
        if (!audioTransferable(note, e2ee) || !note.has_audio || !note.audio_remote || !isServerAudioCopy(note)) return null;
        // Another device replaced the recording: the note gets the new one, but a
        // recording made here (same file) is not the same thing any more.
        const sameRecording = !localAudioStale(note);
        await this.downloadNoteAudio(userId, note);
        const fresh = (await getNoteSyncMetaByIdLocal(userId, note.id))?.audio_file_path;
        if (!fresh || fresh === path) return null;
        if (sameRecording && await repointRecordingFile(userId, path, fresh) > 0
            && !await isAudioFileReferenced(userId, path).catch(() => true)) {
            await AudioService.deleteAudioFile(path).catch(() => undefined);
        }
        console.log(`[SyncService] The unreadable recording of note ${note.id} was downloaded again`);
        this.notifyListeners();
        return fresh;
    }

    /**
     * Force local audio to be committed again under the new account mode. A
     * copy another device has since replaced is left alone: uploading it would
     * bring the replaced recording back on every device. It is downloaded
     * again instead (ensureAllRemoteAudioAvailable runs first).
     *
     * `keepPlain`, for turning encryption off, right after a full pull: a recording
     * the server already has unencrypted is done. Marked again at every resume, a
     * hundred of them went up from the first one each time and it never finished.
     */
    public async markAllLocalAudioForResync(userId: string, { keepPlain = false } = {}): Promise<void> {
        const notes = await getNoteSyncMetaLocal(userId);
        for (const note of notes) {
            if (
                shouldSyncNote(note)
                && !note.deleted
                && !!note.has_audio
                && !!note.audio_file_path
            ) {
                if (localAudioStale(note)) {
                    console.warn(`[SyncService] Local audio of note ${note.id} was replaced on the server; not uploaded.`);
                    continue;
                }
                if (keepPlain && this.plainServerAudio.has(note.id)) continue;
                await setNoteAudioSyncState(userId, note.id, {
                    audio_synced: 0,
                    ...(audioCopyUnmeasured(note) ? { audio_local_size: AUDIO_COPY_UNMEASURED } : {}),
                }, note.audio_file_path);
            }
        }
        this.notifyListeners();
    }

    /**
     * Synced copies from before the sizes were kept: measure the local file so
     * a copy of a recording another device has replaced is recognised before
     * a transition uploads every local file again. Measured from the stored
     * file's length and its last bytes (AudioService.storedAudioPlainSize):
     * no file is read or decrypted whole.
     */
    private async measureLocalAudioCopies(userId: string): Promise<void> {
        if (Platform.OS === 'web') return;
        const notes = await getNoteSyncMetaLocal(userId);
        for (const note of notes) {
            if (
                !shouldSyncNote(note)
                || note.deleted
                || !audioCopyUnmeasured(note)
                || note.audio_server_size == null
            ) continue;
            try {
                // null: a file in another format, left unmeasured (never stale).
                const localSize = await AudioService.storedAudioPlainSize(note.audio_file_path!);
                if (localSize == null) continue;
                await setNoteAudioSyncState(userId, note.id, { audio_local_size: localSize }, note.audio_file_path);
            } catch (error) {
                console.warn(`[SyncService] Could not measure local audio of note ${note.id}:`, getErrorMessage(error));
            }
        }
    }

    /**
     * What the server now holds for a note's audio, recorded before the merge
     * may skip the note: a new recording on another device does not move the
     * note version. Learning a different size is what marks this device's
     * synced copy stale (localAudioStale), so it is downloaded again rather
     * than kept and later uploaded back. The local file stays until the new
     * one is in hand. Updates `existing` in place for the merge that follows.
     */
    private async recordServerAudio(userId: string, existing: Note | NoteSyncMeta, serverNote: ServerNote): Promise<void> {
        if (Platform.OS === 'web') return;
        const awaited = deletionAwaitsAudio(existing, isE2ee());
        if (awaited && !serverNote.deleted && serverNote.audio_available === false) {
            // Another device deleted the recording the trash was waiting for.
            await releaseTrashedNote(userId, existing.id);
            existing.has_audio = false;
            this.scheduleAutoSync(); // sends the deletion
            return;
        }
        if (serverNote.deleted) {
            // The recording went with the note there. A note that stays here all
            // the same (kept on this phone only, or edited here: then it goes up
            // again) has the only copy, and must not count as uploaded.
            if (!existing.audio_remote && !existing.audio_synced && !existing.audio_delete_object_id) return;
            const gone = {
                audio_synced: 0, audio_remote: 0, audio_local_size: null, audio_server_size: null,
                audio_object_id: null, audio_delete_object_id: null,
            };
            if (await setNoteAudioSyncState(userId, existing.id, gone, existing.audio_file_path ?? '')) Object.assign(existing, gone);
            return;
        }
        if (!serverNote.audio_available) return;
        if (!shouldSyncNote(existing) || (existing.deleted && !awaited) || existing.pending_server_delete) return;
        const state: {
            audio_remote?: number;
            has_audio?: boolean;
            audio_duration?: number;
            audio_local_size?: number | null;
            audio_server_size?: number | null;
            audio_object_id?: string | null;
        } = {};
        const serverSize = serverAudioPlainSize(serverNote.audio_size_bytes, serverNote.audio_enc_scheme);
        // A server that does not say keeps what is known.
        if (serverSize != null && serverSize !== (existing.audio_server_size ?? null)) state.audio_server_size = serverSize;
        if (!existing.audio_remote) state.audio_remote = 1;
        // Not over an audio removal not yet sent (dirty, the blob known here):
        // the push would then keep the removed recording on the server. But a
        // recording of another size is not the removed one: another phone has
        // put it there since, and "no audio" would delete it.
        const replacedSinceRemoval = serverSize != null && existing.audio_server_size != null && serverSize !== existing.audio_server_size;
        if (!existing.audio_file_path && !existing.has_audio
            && (!(existing.dirty && existing.audio_remote) || replacedSinceRemoval)) {
            state.has_audio = true;
            // Its length: the next push must not write that of the removed one over it.
            if (serverNote.audio_duration != null) state.audio_duration = serverNote.audio_duration;
        }
        // A copy from before the sizes were kept: measure it now (a few bytes of
        // the file, once), so the size comparison sees a replacement. The hashes
        // cannot tell: 1.0.128 and older wrote the server's hash of the new
        // recording into the row that still held the old file.
        if (serverSize != null && audioCopyUnmeasured(existing)) {
            try {
                const localSize = await AudioService.storedAudioPlainSize(existing.audio_file_path!);
                if (localSize != null) state.audio_local_size = localSize;
            } catch (error) {
                console.warn(`[SyncService] Could not measure local audio of note ${existing.id}:`, getErrorMessage(error));
            }
        }
        // The server's id of the recording this phone holds a copy of, for its
        // deletion later. Of a different recording it is not taken: deleting the
        // local one must not delete that.
        const objectId = audioObjectIdFrom(serverNote.audio_object_id);
        const localSize = state.audio_local_size ?? existing.audio_local_size;
        if (
            objectId && objectId !== existing.audio_object_id
            && isServerAudioCopy(existing) && serverSize != null && localSize === serverSize
            && !(serverNote.audio_sha256 && existing.audio_sha256 && serverNote.audio_sha256 !== existing.audio_sha256)
        ) {
            state.audio_object_id = objectId;
        }
        if (Object.keys(state).length === 0) return;
        const applied = await setNoteAudioSyncState(userId, existing.id, state, existing.audio_file_path ?? '');
        if (applied) Object.assign(existing, state);
    }

    /**
     * Whether a copy of server audio marked for upload again (a key or mode
     * change) must not go up, because the server holds another recording by now.
     * Only the first upload since the sizes are kept asks the server (one small
     * request): 1.0.128 and older may have passed the change that replaced it
     * without keeping any trace of it.
     */
    private async replacedOnServer(userId: string, note: NoteSyncMeta): Promise<boolean> {
        if (this.audioDeleteWaits(note) && await this.tookReplacingAudio(userId, note)) return true;
        if (!isServerAudioCopy(note) || !note.audio_remote) return false;
        const state: { audio_local_size?: number; audio_server_size?: number } = {};
        if (audioCopyUnmeasured(note)) {
            const localSize = await AudioService.storedAudioPlainSize(note.audio_file_path!);
            if (localSize == null) return false; // another format: it cannot be compared
            state.audio_local_size = localSize;
        }
        if (note.audio_server_size == null) {
            try {
                const target = await audioApi.getDownloadUrl(note.id, this.currentTransitionToken);
                const serverSize = serverAudioPlainSize(target.size_bytes, target.enc_scheme);
                if (serverSize != null) state.audio_server_size = serverSize;
            } catch (error: any) {
                if (error?.response?.status !== 404) throw error;
                return false; // nothing there: this copy is the only one
            }
        }
        if (Object.keys(state).length > 0) {
            if (!await setNoteAudioSyncState(userId, note.id, state, note.audio_file_path)) return true; // the row moved on
            Object.assign(note, state);
        }
        return localAudioStale(note);
    }

    /** `everything`: an encryption change needs all audio now, whatever failed before. */
    private async syncAudioBlobs(allowUploads = true, everything = false): Promise<void> {
        if (Platform.OS === 'web') return;
        if (!this.currentUserId || !this.syncEnabled || !this.isAuthenticated) return;
        if (this.audioSyncInProgress) return;
        if (!everything && this.audioRetries.paused(Date.now())) {
            this.scheduleAudioRetry();
            return;
        }
        const mode = getCryptoMode();
        if (mode === 'e2ee' && !hasMasterKey()) return; // locked: retry next sync
        // Whoever asks: no recording goes up unencrypted while the automatic
        // setup may still turn encryption on (the migration itself uploads
        // under e2ee and is not affected).
        if (mode !== 'e2ee' && this.encryptionSetupHeld()) allowUploads = false;

        this.audioSyncInProgress = true;
        const userId = this.currentUserId;
        let audioStateChanged = false;
        let deletionsReleased = false;
        this.audioRetries.passStarted();
        // Another recording of the note, here or on the server, is a new try.
        const versionOf = (note: NoteSyncMeta) => `${note.audio_file_path ?? ''}|${note.audio_server_size ?? ''}`;
        try {
            if (!this.audioLeftoversSwept) {
                // Copies a killed transfer left in cache (100 MB for a 100 MB
                // recording); none of ours is running while this pass holds the flag.
                this.audioLeftoversSwept = true;
                await AudioService.sweepAudioTransferLeftovers().catch(() => 0);
            }
            // Flags only: the audio state needs no decrypted text.
            const e2ee = mode === 'e2ee';
            const notes = await getNoteSyncMetaLocal(userId);
            const wantsUpload = (note: NoteSyncMeta) => (
                allowUploads
                && audioNeedsUpload(note, e2ee, this.audioSyncLimitKnown ? this.audioSyncLimitBytes : Number.MAX_SAFE_INTEGER)
                && this.audioRefusedThisRun.get(note.id) !== note.audio_file_path
            );
            const wantsDownload = (note: NoteSyncMeta) => (
                (audioTransferable(note, e2ee) && serverAudioMissingHere(note)) || deletionAwaitsAudio(note, e2ee)
            );
            // First those a deletion waits for: until then the note is still on the other devices.
            const awaited = notes.filter((note) => deletionAwaitsAudio(note, e2ee));
            for (const listed of awaited.length ? [...awaited, ...notes.filter((note) => !awaited.includes(note))] : notes) {
                if (!wantsUpload(listed) && !wantsDownload(listed)) continue;
                this.audioSyncProgressAt = Date.now();
                if (userId !== this.currentUserId) return; // user switched mid-pass
                if (!everything && this.audioRetries.waits(listed.id, versionOf(listed), Date.now())) continue;
                try {
                    // The list is as old as this pass, and a pass with long
                    // recordings takes minutes: a text sync may have learned
                    // meanwhile that this audio was replaced or removed.
                    const note = await getNoteSyncMetaByIdLocal(userId, listed.id);
                    if (!note) continue;
                    if (wantsUpload(note) && !await this.replacedOnServer(userId, note)) {
                        // A refusal changes what the note says: the open note learns it.
                        if (await this.uploadNoteAudio(userId, note) === 'too_large') audioStateChanged = true;
                    } else if (wantsDownload(note)) {
                        if (await this.downloadNoteAudio(userId, note)) audioStateChanged = true;
                        const after = await getNoteSyncMetaByIdLocal(userId, note.id);
                        if (after?.deleted && !deletionAwaitsAudio(after, e2ee)) deletionsReleased = true;
                    } else {
                        continue;
                    }
                    this.audioRetries.succeeded(listed.id);
                } catch (error) {
                    console.warn(`[SyncService] Audio sync failed for note ${listed.id}:`, getErrorMessage(error));
                    if (userId !== this.currentUserId) return; // stopped by the switch: not a failure
                    const transport = error instanceof AudioTransferError || isTransportFailure(error);
                    const networkDown = this.audioRetries.failed(listed.id, versionOf(listed), transport, Date.now());
                    if (networkDown && !everything) {
                        console.warn('[SyncService] Audio sync paused: the network does not answer');
                        break;
                    }
                }
            }
        } finally {
            this.audioSyncInProgress = false;
            if (userId === this.currentUserId) this.scheduleAudioRetry();
            if (deletionsReleased && userId === this.currentUserId) this.scheduleAutoSync(); // notifies too
            else if (audioStateChanged) {
                this.notifyListeners();
            }
        }
    }

    /**
     * Uploads a note's recording, or records that the server will not store it
     * ('too_large': larger than its per-recording limit, AUDIO_MAX_SIZE_BYTES).
     * That is known from the stored file's length before anything is encrypted
     * or sent, else from the upload copy, from upload-url's `max_size_bytes`, or
     * from a 413; the note keeps its audio on this phone and sync stops sending
     * it (audio_too_large) until the recording changes or the limit grows.
     */
    private async uploadNoteAudio(userId: string, note: NoteSyncMeta): Promise<'uploaded' | 'too_large' | 'skipped'> {
        const scheme: 'none' | 'e2ee' = getCryptoMode() === 'e2ee' ? 'e2ee' : 'none';
        // The pass may have begun while the account was still encrypted: a protected
        // recording it chose then must not go up in the clear (the server takes it).
        if (!audioTransferable(note, scheme === 'e2ee')) return 'skipped';
        const refuse = async (sizeBytes: number, limitBytes?: number | null): Promise<'too_large'> => {
            // The limit the refusal names holds for every recording. A 413 that
            // names none (or one this size is under) holds for this file only, in
            // this run: lowering the limit to it would refuse every larger
            // recording, and one proxy 413 would stop audio sync for good.
            if (limitBytes && limitBytes < sizeBytes) {
                this.audioSyncLimitBytes = limitBytes;
                this.audioSyncLimitKnown = true;
            } else if (!this.audioSyncLimitKnown || sizeBytes <= this.audioSyncLimitBytes) {
                this.audioRefusedThisRun.set(note.id, note.audio_file_path ?? '');
            }
            // Only while the row still holds this file: a new recording is asked about again.
            await setNoteAudioSyncState(userId, note.id, { audio_too_large: Math.max(1, sizeBytes) }, note.audio_file_path);
            console.warn(`[SyncService] Audio of note ${note.id} is too large to sync (${sizeBytes} bytes, limit ${this.audioSyncLimitBytes}); it stays on this phone`);
            return 'too_large';
        };
        const tooLargeStatus = (error: any): boolean => error?.response?.status === 413;
        const learnLimit = (value: unknown) => {
            const serverLimit = audioSyncLimitFrom(value);
            if (!serverLimit) return;
            this.audioSyncLimitBytes = serverLimit;
            this.audioSyncLimitKnown = true;
        };
        const limitInError = (error: any): number | null => {
            const detail = error?.response?.data?.detail;
            return audioSyncLimitFrom(typeof detail === 'string' ? detail : detail?.message);
        };

        /**
         * Records the uploaded object on the note. 'gone' (only for one sent
         * `earlier`): the server cannot use it (the object is not there, the key
         * changed), so the recording has to go up again.
         */
        const commit = async (sent: SentAudio, earlier: boolean): Promise<'uploaded' | 'too_large' | 'gone'> => {
            let committed: ServerNote | undefined;
            try {
                committed = await audioApi.commit(note.id, {
                    upload_id: sent.uploadId,
                    enc_scheme: scheme,
                    enc_epoch: sent.epoch,
                    mime_type: sent.mimeType,
                    // The hash is of the plaintext: under E2EE it would let the server
                    // match a recording against a known file and link copies across
                    // accounts. It stays on this device for the re-upload check; the
                    // AES-GCM tag protects the encrypted blob on download.
                    ...(scheme === 'e2ee' ? {} : { sha256: sent.sha256 }),
                    duration: note.audio_duration ?? null,
                    vault_generation: this.currentVaultGeneration,
                    transition_token: this.currentTransitionToken ?? undefined,
                });
            } catch (error: any) {
                // The server measured the object and deleted it: never send it again as is.
                if (tooLargeStatus(error)) {
                    this.sentAudio.delete(note.id);
                    return refuse(sent.uploadBytes || 1, limitInError(error));
                }
                if ([400, 404, 409, 410, 422].includes(error?.response?.status)) {
                    this.sentAudio.delete(note.id);
                    if (earlier) return 'gone';
                }
                throw error; // no answer, or not now: the object stays, only the commit is repeated
            }
            this.sentAudio.delete(note.id);
            this.noteServerAudioScheme(note.id, scheme);
            const committedSize = serverAudioPlainSize(committed?.audio_size_bytes, committed?.audio_enc_scheme ?? scheme);
            const objectId = audioObjectIdFrom(committed?.audio_object_id);
            const recorded = await setNoteAudioSyncState(userId, note.id, {
                audio_synced: 1,
                audio_remote: 1,
                audio_sha256: sent.sha256,
                audio_too_large: 0,
                audio_local_size: sent.plainSize,
                audio_server_size: committedSize ?? sent.plainSize,
                audio_object_id: objectId,
                // The commit replaced whatever recording the server had.
                audio_delete_object_id: null,
            }, note.audio_file_path);
            // Deleted here while it was going up: the server drops it again.
            if (!recorded && objectId && await queueUploadedAudioDelete(userId, note.id, sent.path, objectId)) {
                this.scheduleAutoSync();
            }
            console.log(`[SyncService] Uploaded audio for note ${note.id} (${scheme})`);
            return 'uploaded';
        };
        const epoch = () => (scheme === 'e2ee' ? this.currentKeyEpoch : 0);
        // An earlier attempt sent every byte and lost only the answer: the
        // recording is not sent again.
        const earlier = this.sentAudio.get(note.id);
        if (
            earlier && earlier.path === note.audio_file_path && earlier.scheme === scheme
            && earlier.epoch === epoch() && earlier.generation === this.currentVaultGeneration
        ) {
            const outcome = await commit(earlier, true);
            if (outcome !== 'gone') return outcome;
        }
        this.sentAudio.delete(note.id);

        // Before any work: a 100 MB recording took minutes to encrypt and upload
        // only for the commit to answer 413, at every pass.
        const atLeast = await AudioService.syncUploadBytes(note.audio_file_path!, scheme);
        if (atLeast !== null && atLeast > this.audioSyncLimitBytes) {
            if (this.audioSyncLimitKnown) return refuse(atLeast);
            // The default limit is only a guess: ask upload-url, which stores
            // nothing, whether it takes this size before encrypting anything.
            let probe;
            try {
                probe = await audioApi.getUploadUrl(
                    note.id,
                    'application/octet-stream',
                    atLeast,
                    this.currentVaultGeneration,
                    this.currentTransitionToken,
                );
            } catch (error) {
                if (tooLargeStatus(error)) return refuse(atLeast, limitInError(error));
                throw error;
            }
            learnLimit(probe.max_size_bytes);
            if (this.audioSyncLimitKnown && atLeast > this.audioSyncLimitBytes) return refuse(atLeast);
        }

        const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
        if (!cacheDir) throw new Error('No cache directory for audio upload');
        // Named per attempt: a cancelled transfer may hold its file a moment longer.
        const tempUri = `${cacheDir}audioup_${note.id}_${Date.now()}.bin`;
        let sent: SentAudio;
        try {
            // The bytes to upload, written natively from file to file (VAE1 for E2EE):
            // a long recording is never held in JS (AudioService.prepareAudioUpload).
            const prepared = await AudioService.prepareAudioUpload(note.audio_file_path!, tempUri, scheme);
            const sha256 = prepared.sha256;
            // The audio's own bytes, counted while it was copied (no file read again).
            const plainSize = prepared.size;
            const mimeType = scheme === 'e2ee' ? 'application/octet-stream' : audioSyncMimeType(prepared.head);
            // Exact: what the server will measure (a file in another format had no
            // estimate). upload-url checks it, and answers with the limit it has now.
            const uploadBytes = await AudioService.getFileSize(tempUri);

            // Same bytes already on the server (e.g. re-login re-marked everything):
            // just record the fact instead of re-uploading.
            if (
                !this.currentTransitionToken
                && note.audio_remote
                && note.audio_sha256
                && note.audio_sha256 === sha256
            ) {
                // A server size already known is kept: if it differs, another
                // device replaced the recording and this copy is stale (downloaded
                // again), not the server's object now.
                await setNoteAudioSyncState(userId, note.id, {
                    audio_synced: 1,
                    audio_sha256: sha256,
                    audio_too_large: 0,
                    audio_local_size: plainSize,
                    ...(note.audio_server_size == null ? { audio_server_size: plainSize } : {}),
                }, note.audio_file_path);
                return 'uploaded';
            }

            let target;
            try {
                target = await audioApi.getUploadUrl(
                    note.id,
                    mimeType,
                    uploadBytes > 0 ? uploadBytes : undefined,
                    this.currentVaultGeneration,
                    this.currentTransitionToken,
                );
            } catch (error) {
                if (tooLargeStatus(error) && uploadBytes > 0) return await refuse(uploadBytes, limitInError(error));
                throw error;
            }
            learnLimit(target.max_size_bytes);
            if (uploadBytes > this.audioSyncLimitBytes) return await refuse(uploadBytes);
            const audioEncryptionStateChanged = await this.reconcileEncryptionState(
                target.required_enc_scheme === 'e2ee' ? 'e2ee' : 'off',
                target.key_epoch,
                target.vault_generation,
            );
            if (audioEncryptionStateChanged) {
                return 'skipped';
            }
            if (target.required_enc_scheme !== scheme) {
                // Account encryption state changed under us; the text sync conflict
                // path reconciles the mode, we just skip this round.
                console.warn(`[SyncService] Audio upload skipped for note ${note.id}: server requires enc_scheme=${target.required_enc_scheme}`);
                return 'skipped';
            }

            if (userId !== this.currentUserId) return 'skipped'; // signed out while it was prepared
            sent = {
                path: note.audio_file_path!,
                scheme,
                epoch: epoch(),
                generation: this.currentVaultGeneration,
                uploadId: target.upload_id!,
                mimeType,
                sha256,
                uploadBytes,
                plainSize,
            };
            // Without its own object name (an old server) nothing says which upload a commit is about.
            const remember = () => { if (sent.uploadId && userId === this.currentUserId) this.sentAudio.set(note.id, sent); };
            try {
                const result = await uploadAudio(target.url, tempUri, target.headers);
                if (result.status < 200 || result.status >= 300) {
                    throw new Error(`Audio upload failed with HTTP ${result.status}`);
                }
            } catch (error) {
                if (error instanceof AudioTransferError && error.sentAll) remember();
                throw error;
            }
            remember();
        } finally {
            await FileSystem.deleteAsync(tempUri, { idempotent: true }).catch(() => {});
        }

        return await commit(sent, false) === 'too_large' ? 'too_large' : 'uploaded';
    }

    /**
     * True when the note's audio changed here (false: this phone cannot take the
     * file in). That of a note deleted here goes into its trash entry.
     */
    private async downloadNoteAudio(userId: string, note: NoteSyncMeta): Promise<boolean> {
        if (note.deleted && !await isNoteInTrash(userId, note.id)) {
            await releaseTrashedNote(userId, note.id);
            return false;
        }
        // Without the native module only a small file fits in memory: a larger one
        // was downloaded whole and refused, at every pass.
        const tooLarge = async (sizeBytes: number | null | undefined): Promise<boolean> => {
            if (!sizeBytes || await AudioService.canStoreAudio(sizeBytes)) return false;
            console.warn(`[SyncService] Audio of note ${note.id} is too large for this phone (${sizeBytes} bytes); not downloaded`);
            if (note.deleted) await releaseTrashedNote(userId, note.id); // it can never be restored here
            return true;
        };
        if (await tooLarge(note.audio_server_size)) return false;
        let target;
        try {
            target = await audioApi.getDownloadUrl(note.id, this.currentTransitionToken);
        } catch (error: any) {
            if (error?.response?.status === 404) {
                // Blob vanished server-side; stop trying until sync says otherwise.
                // A local copy is then the only one: no longer stale.
                await setNoteAudioSyncState(userId, note.id, {
                    audio_remote: 0,
                    audio_object_id: null,
                    ...(note.audio_file_path ? { audio_server_size: null } : {}),
                });
                return true;
            }
            throw error;
        }
        if (await tooLarge(target.size_bytes)) return false;

        if (target.enc_scheme === 'e2ee' && !hasMasterKey()) {
            return false; // locked: retry once unlocked
        }

        if (userId !== this.currentUserId) return false; // signed out meanwhile

        const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
        if (!cacheDir) throw new Error('No cache directory for audio download');
        const tempUri = `${cacheDir}audiodl_${note.id}_${Date.now()}.bin`;
        let filePath: string;
        let sha256: string;
        let plainSize: number;
        try {
            const result = await downloadAudio(target.url, tempUri);
            if (result.status < 200 || result.status >= 300) {
                throw new Error(`Audio download failed with HTTP ${result.status}`);
            }
            // Decrypted and stored natively from file to file (AudioService.storeDownloadedAudio).
            // E2EE audio must be VAE1: its AES-GCM tag is the integrity check (the
            // server keeps no checksum for it); older plain uploads are verified
            // against the server's checksum below.
            let stored: { filePath: string; sha256: string; size: number };
            try {
                stored = await AudioService.storeDownloadedAudio(tempUri, target.enc_scheme === 'e2ee' ? 'e2ee' : 'none');
            } catch (error: any) {
                if (error?.code !== 'NOT_E2EE' && getErrorMessage(error) !== AUDIO_NOT_E2EE_ERROR) throw error;
                // Not this person's recording (no VAE1 frame): downloading it again
                // every sync would only waste data. As after a 404, it is retried
                // when the server reports the note's audio again.
                console.warn(`[SyncService] Audio for note ${note.id} is not end-to-end encrypted; not stored.`);
                await setNoteAudioSyncState(userId, note.id, {
                    audio_remote: 0,
                    audio_object_id: null,
                    ...(note.audio_file_path ? { audio_server_size: null } : {}),
                });
                return true;
            }
            filePath = stored.filePath;
            // The hash of the file stored here, never the server's: kept locally
            // only, so a later pass does not upload the same bytes again.
            sha256 = stored.sha256;
            // Counted natively while the file was stored: no read of it again.
            plainSize = stored.size;
            if (target.sha256 && stored.sha256 !== target.sha256) {
                await AudioService.deleteAudioFile(filePath).catch(() => undefined);
                throw new Error(`Audio checksum mismatch for note ${note.id}`);
            }
        } finally {
            await FileSystem.deleteAsync(tempUri, { idempotent: true }).catch(() => {});
        }

        // Replaces a stale copy only while the row still holds it: a recording
        // made during the download is kept, and the downloaded file dropped.
        const previousPath = note.audio_file_path || '';
        const applied = await setNoteAudioSyncState(userId, note.id, {
            audio_file_path: filePath,
            audio_synced: 1,
            audio_remote: 1,
            audio_sha256: sha256,
            audio_too_large: 0,
            has_audio: true,
            audio_duration: target.duration ?? note.audio_duration ?? null,
            audio_local_size: plainSize,
            audio_server_size: plainSize,
            audio_object_id: audioObjectIdFrom(target.audio_object_id),
        }, previousPath);
        // Deleted (or already in the trash when the download began): the recording goes there.
        const trashed = applied ? null : await storeTrashedNoteAudio(userId, note.id, { path: filePath, duration: target.duration ?? null })
            .catch(async (error) => {
                await AudioService.deleteAudioFile(filePath).catch(() => undefined);
                throw error;
            });
        if (trashed?.stored) console.log(`[SyncService] Downloaded audio of note ${note.id} into the trash`);
        let unused = applied ? previousPath : trashed?.stored ? trashed.replaced ?? '' : filePath;
        // The replaced copy may be one of this device's own recordings of the
        // note (its file is the note's audio here): the recording keeps it.
        if (unused && unused !== filePath && await isAudioFileReferenced(userId, unused).catch(() => true)) unused = '';
        if (unused) {
            await AudioService.deleteAudioFile(unused).catch((error) => {
                console.warn(`[SyncService] Failed to remove replaced audio for note ${note.id}:`, getErrorMessage(error));
            });
        }
        if (!applied) return true;
        console.log(`[SyncService] Downloaded audio for note ${note.id}${previousPath ? ' (replaced a stale copy)' : ''}`);
        return true;
    }

    private async applyServerImprovements(
        improvements: ServerImprovement[],
        preserveAllDirty = false,
        stamps: Map<string, string | null> = new Map(),
        sentVersions: SentTexts = {},
    ): Promise<{ deferredSeqs: number[] }> {
        const deferredSeqs: number[] = [];
        if (!this.currentUserId) return { deferredSeqs };
        if (getCryptoMode() === 'e2ee' && !hasMasterKey()) {
            console.log('[SyncService] Skipping applyServerImprovements: E2EE enabled but locked.');
            // We applied nothing — keep the cursor behind every incoming item.
            improvements.forEach((imp) => { if (imp.server_seq != null) deferredSeqs.push(imp.server_seq); });
            return { deferredSeqs };
        }
        // The parent's flags decide; its text is not needed.
        const localNotes = await getNoteSyncMetaLocal(this.currentUserId);
        const notesById = new Map(localNotes.map((n) => [n.id, n]));
        const localImprovements = preserveAllDirty
            ? await getAllImprovementsLocal(this.currentUserId)
            : [];
        const localImprovementsById = new Map(localImprovements.map((item) => [item.id, item]));
        // A version edited here after this pass read it (typing while the
        // server was answering) keeps its text: the server copy, often just the
        // echo of the older text this pass sent, is written only over the row
        // the pass started from. The edit stays queued, and the server copy is
        // pulled again after it went up. The same rule as for notes below.
        const store = async (incoming: ServerImprovement, row: any): Promise<boolean> => {
            const existing = localImprovementsById.get(incoming.id);
            const expected = stamps.has(incoming.id)
                ? { expectedUpdatedAt: stamps.get(incoming.id) ?? null }
                : existing ? { expectedUpdatedAt: existing.updated_at ?? null } : {};
            if (await saveImprovementLocal(this.currentUserId!, row, expected)) {
                stamps.set(incoming.id, row.updated_at ?? null);
                return true;
            }
            console.log(`[SyncService] Version ${incoming.id} was edited during sync or could not be stored; applying the server copy later.`);
            if (incoming.server_seq != null) deferredSeqs.push(incoming.server_seq);
            return false;
        };
        let processed = 0;
        let skippedExpectedDecryptFailures = 0;
        const YIELD_EVERY = 20;
        for (const improvement of improvements) {
            const existingLocalImprovement = localImprovementsById.get(improvement.id);
            if (preserveAllDirty && existingLocalImprovement?.dirty) {
                // As for notes below: the other device's text first.
                const copyId = await this.keepServerImprovement(
                    improvement, existingLocalImprovement, notesById.get(improvement.note_id), sentVersions,
                );
                const rebased = await store(improvement, {
                    ...existingLocalImprovement,
                    version: Math.max(
                        existingLocalImprovement.version ?? 0,
                        improvement.version ?? 0,
                    ),
                    server_updated_at: improvement.updated_at,
                    dirty: true,
                });
                if (!rebased && copyId) await hardDeleteNoteLocal(this.currentUserId, copyId);
                continue;
            }
            const parent = notesById.get(improvement.note_id);
            if (parent && (!shouldSyncNote(parent) || parent.pending_server_delete)) {
                continue;
            }
            // Deleted together with its note, which is gone here: nothing to wait for.
            if (!parent && improvement.deleted) continue;
            if (!parent) {
                // Parent note not materialized locally yet (e.g. its own sync was
                // deferred while locked, or it arrives in a later page). Saving now
                // would violate the note_improvements -> notes foreign key and crash
                // the sync loop. Defer this improvement's seq so it is retried once
                // the parent note exists.
                this.versionsWithoutNote = true;
                if (improvement.server_seq != null) deferredSeqs.push(improvement.server_seq);
                continue;
            }
            let content = '';
            let encryptedTitle: string | null = null;
            try {
                if (improvement.content_ciphertext) {
                    content = await decryptFromSync(improvement.content_ciphertext);
                }
                if (improvement.encrypted_title) {
                    const titlePlain = await decryptFromSync(improvement.encrypted_title);
                    encryptedTitle = await encrypt(titlePlain);
                }
            } catch (e: any) {
                const message = (e?.message || '').toLowerCase();
                const isLocked = message.includes('e2ee locked') || message.includes('master key missing');
                const isTagError = message.includes('invalid tag') || message.includes('ghash tag') || message.includes('invalid ciphertext');

                if (isLocked) {
                    skippedExpectedDecryptFailures += 1;
                    if (improvement.server_seq != null) deferredSeqs.push(improvement.server_seq);
                    continue;
                }

                if (isTagError) {
                    console.warn(`[SyncService] Key mismatch or corruption for improvement ${improvement.id}. Saving as [Encrypted].`);
                    await store(improvement, {
                        id: improvement.id,
                        note_id: improvement.note_id,
                        encrypted_content: improvement.content_ciphertext || '',
                        encrypted_title: improvement.encrypted_title || null,
                        content: '[Encrypted]',
                        title: '[Encrypted]',
                        version: improvement.version,
                        updated_at: improvement.updated_at,
                        synced: 1,
                        dirty: false,
                    });
                    processed += 1;
                    continue;
                }

                console.error(`[SyncService] Failed to decrypt improvement ${improvement.id}`, e);
                continue;
            }

            await store(improvement, {
                id: improvement.id,
                note_id: improvement.note_id,
                encrypted_content: await encrypt(content),
                encrypted_title: encryptedTitle,
                content_nonce: improvement.content_nonce ?? null,
                label: improvement.label ?? null,
                option_id: improvement.option_id ?? null,
                deleted: improvement.deleted,
                version: improvement.version,
                created_at: improvement.updated_at,
                updated_at: improvement.updated_at,
                synced: 1,
                dirty: false,
                is_active: improvement.is_active ?? false,
            });
            processed += 1;
            if (processed % YIELD_EVERY === 0) {
                await breathe();
            }
        }
        if (skippedExpectedDecryptFailures > 0) {
            console.warn(
                `[SyncService] Skipped ${skippedExpectedDecryptFailures} improvements due to locked encryption or key mismatch.`
            );
        }
        return { deferredSeqs };
    }

    private async applyServerChanges(
        serverNotes: ServerNote[],
        preserveAllDirty = false,
        stamps: Map<string, string | null> = new Map(),
        readThisPass: Map<string, Note> = new Map(),
        sentTexts: SentTexts = {},
    ): Promise<{ deferredSeqs: number[] }> {
        const deferredSeqs: number[] = [];
        if (!this.currentUserId) return { deferredSeqs };
        if (getCryptoMode() === 'e2ee' && !hasMasterKey()) {
            console.log('[SyncService] Skipping applyServerChanges: E2EE enabled but locked.');
            serverNotes.forEach((n) => { if (n.server_seq != null) deferredSeqs.push(n.server_seq); });
            return { deferredSeqs };
        }
        // Flags of every note decide what is skipped; only the notes a server
        // copy is merged into are read in full (their texts are kept or
        // compared). A note missing from that read was removed meanwhile and
        // is handled from its flags, as from an older copy before.
        const e2ee = isE2ee();
        const localMeta = await getNoteSyncMetaLocal(this.currentUserId);
        const localMap = new Map<string, Note>(localMeta.map((n) => [n.id, n as unknown as Note]));
        const toRead: string[] = [];
        for (const serverNote of serverNotes) {
            const meta = localMap.get(serverNote.id);
            if (!incomingNeedsLocalCopy(meta, serverNote, preserveAllDirty, e2ee)) continue;
            // A note this pass already read to send it (the server echoes it
            // back) is not read again while its stamp is unchanged; every edit
            // moves the stamp. Its flags are taken from the fresh read above.
            const sent = readThisPass.get(serverNote.id);
            if (sent && meta && (sent.updated_at ?? null) === (meta.updated_at ?? null)) {
                localMap.set(serverNote.id, { ...sent, ...meta } as Note);
                continue;
            }
            toRead.push(serverNote.id);
        }
        if (toRead.length > 0) {
            (await getNotesByIdsLocal(this.currentUserId, toRead)).forEach((n) => localMap.set(n.id, n));
        }
        let processed = 0;
        let skippedExpectedDecryptFailures = 0;
        const YIELD_EVERY = 20;
        const userId = this.currentUserId;
        // True when the local row was edited after this pass read it (the
        // stamp the pass started from, else the copy read above). Its newer
        // text must not be replaced by a merge built from the old copy; the
        // server change is pulled again next pass, after the edit is pushed.
        const expectedStamp = (id: string, existing: Note): string | null => (
            stamps.has(id) ? stamps.get(id) ?? null : existing.updated_at ?? null
        );
        const editedMeanwhile = async (id: string, existing: Note | undefined): Promise<boolean> => {
            if (!existing) return false;
            const current = await getSyncStampLocal(userId, 'notes', id);
            return current !== null && current !== (expectedStamp(id, existing) ?? '');
        };
        // The check and the write in one statement (compare-and-set), so an
        // edit cannot land between them.
        const casOptions = (id: string, existing: Note | undefined) => (
            // The audio pass runs beside this one and does not move the stamp: a
            // file it stored meanwhile must not be put back to the one it replaced.
            existing ? { expectedUpdatedAt: expectedStamp(id, existing), expectedAudioPath: existing.audio_file_path ?? '' } : {}
        );
        const deferEdited = (serverNote: ServerNote) => {
            console.log(`[SyncService] Note ${serverNote.id} was edited during sync; applying the server copy later.`);
            if (serverNote.server_seq != null) deferredSeqs.push(serverNote.server_seq);
        };

        // audio_sha256 is the hash of the file on this phone, never the server's
        // (with or without E2EE: an old upload's hash says nothing about the
        // local file, and the server may hold another recording now); upload and
        // download compute it. It used to be taken from the server without E2EE.

        for (const incoming of serverNotes) {
            const existing = localMap.get(incoming.id);
            const serverNote = withoutDeletedAudio(incoming, existing);
            // Before recordServerAudio learns of the server blob.
            const knewServerAudio = !!existing?.audio_remote;
            const deletionHeld = !!existing && deletionAwaitsAudio(existing, e2ee);
            if (existing) await this.recordServerAudio(userId, existing, serverNote);

            if (existing && deletionHeld && !preserveAllDirty && !serverNote.deleted) {
                // Deleted here, only its recording is still on the way to the
                // trash: another device's edit must not bring the note back. It
                // is pulled again, for the push of the deletion (or of the note,
                // if it is restored) to meet it. The same when that device took
                // the recording away, which ends the wait (recordServerAudio).
                if ((existing.version ?? 0) < (serverNote.version ?? 0) && serverNote.server_seq != null) deferredSeqs.push(serverNote.server_seq);
                continue;
            }

            if (existing?.dirty && preserveAllDirty) {
                // On the newer version below the edit goes up without a conflict,
                // so another device's text is kept now or never. An edit that
                // lands before the rebase puts it all off, the copy too: the next
                // pull makes it, once.
                const copyId = await this.keepServerNote(serverNote, existing, sentTexts);
                // Pull-only migration preflights preserve the local semantic
                // edit, but still rebase its server metadata. In particular,
                // learn about a remote audio blob so it can be downloaded
                // before the account encryption mode changes.
                const serverHasAudio = !serverNote.deleted && !!serverNote.audio_available;
                const keepLocalAudio = !!existing.audio_file_path;
                // The person removed the audio here and the removal is not
                // sent yet: the server blob it knew about is not brought back.
                const removedHere = !existing.has_audio && !keepLocalAudio && knewServerAudio;
                // Protected on another device since this phone's edit began: the edit
                // must not take the text out of protection when the mode changes.
                const protectedElsewhere = !serverNote.deleted && !!serverNote.is_protected
                    && (serverNote.version ?? 0) > (existing.version ?? 0);
                const rebased = await saveNoteLocal(this.currentUserId, {
                    ...existing,
                    is_protected: !!existing.is_protected || protectedElsewhere,
                    version: Math.max(existing.version ?? 0, serverNote.version ?? 0),
                    server_updated_at: serverNote.updated_at,
                    audio_remote: serverHasAudio ? 1 : 0,
                    // The hash of the file this device holds, never the
                    // server's: the server may hold another recording now.
                    audio_sha256: keepLocalAudio ? existing.audio_sha256 ?? null : null,
                    audio_duration: serverNote.audio_duration ?? existing.audio_duration,
                    has_audio: keepLocalAudio || (serverHasAudio && !removedHere && !existing.deleted) || !!existing.has_audio,
                    audio_synced: !serverHasAudio && keepLocalAudio
                        ? 0
                        : existing.audio_synced,
                    dirty: true,
                }, { ...casOptions(serverNote.id, existing), keepUploadState: serverHasAudio || !keepLocalAudio });
                if (!rebased) {
                    if (copyId) await hardDeleteNoteLocal(userId, copyId);
                    deferEdited(serverNote);
                }
                continue;
            }

            // Skip dirty local notes ONLY if our version is >= server version.
            // This protects locally-migrated notes (e.g. after re-encryption) from
            // being overwritten by a stale server echo in the same sync cycle.
            // If the server has a NEWER version, we must apply it — it could be
            // a change from another device that we haven't seen yet.
            if (
                existing?.dirty
                && (existing.version ?? 0) >= (serverNote.version ?? 0)
            ) {
                continue;
            }

            const unchanged =
                existing &&
                !existing.dirty &&
                existing.version === serverNote.version &&
                existing.deleted === serverNote.deleted;
            if (unchanged) {
                continue;
            }
            if (existing && (
                (!shouldSyncNote(existing) && !unprotectedElsewhere(existing, serverNote))
                || existing.pending_server_delete
            )) {
                continue;
            }

            if (serverNote.deleted) {
                if (await editedMeanwhile(serverNote.id, existing)) {
                    deferEdited(serverNote);
                    continue;
                }
                if (existing && keptWithoutServerCopy(existing)) {
                    await updateSyncStateLocal(userId, 'notes', serverNote.id, {
                        version: serverNote.version ?? existing.version,
                        dirty: true,
                    });
                    continue;
                }
                await hardDeleteNoteLocal(this.currentUserId, serverNote.id);
                localMap.delete(serverNote.id);
                continue;
            }

            let title = '';
            let content = '';
            let encryptedTitle: string | undefined = undefined;
            let transcription: string | undefined =
                existing?.transcription && existing.transcription !== '[Encrypted]'
                    ? existing.transcription
                    : undefined;

            try {
                if (serverNote.content_ciphertext) {
                    content = await decryptFromSync(serverNote.content_ciphertext);
                }

                if (serverNote.transcription_ciphertext) {
                    try {
                        transcription = await decryptFromSync(serverNote.transcription_ciphertext);
                    } catch (transcriptionError) {
                        // Keep the local transcription rather than blanking it; the
                        // content decrypt above would already have failed on a real
                        // key problem.
                        console.warn(`[SyncService] Failed to decrypt transcription for note ${serverNote.id}`, transcriptionError);
                    }
                }

                if (serverNote.title) {
                    try {
                        title = await decryptFromSync(serverNote.title);
                    } catch (e) {
                        // Only fall back to raw value if it looks like plaintext
                        // (not an undecodable E2EE blob like v3m.xxx)
                        const raw = serverNote.title as string;
                        if (!isMasterCiphertext(raw) && !isDeviceCiphertext(raw)) {
                            title = raw;
                        } else {
                            // Can't decrypt the title with the current key. Keep the
                            // existing local title rather than silently blanking it.
                            title = existing?.title && existing.title !== '[Encrypted]'
                                ? existing.title
                                : '';
                        }
                    }
                }

                if (!title) {
                    title = '';
                }

                encryptedTitle = await encrypt(title);
            } catch (e: any) {
                const message = (e?.message || '').toLowerCase();
                const isLocked = message.includes('e2ee locked') || message.includes('master key missing');
                const isTagError = message.includes('invalid tag') || message.includes('ghash tag') || message.includes('invalid ciphertext');

                if (isLocked) {
                    skippedExpectedDecryptFailures += 1;
                    if (serverNote.server_seq != null) deferredSeqs.push(serverNote.server_seq);
                    continue;
                }

                if (isTagError) {
                    console.warn(`[SyncService] Key mismatch for note ${serverNote.id}. Storing raw ciphertext for later decryption.`);
                    // Persist the ORIGINAL server ciphertext (title/content left
                    // undefined so saveNoteLocal keeps the raw blobs instead of
                    // re-encrypting the literal "[Encrypted]" string). The read
                    // path (processNotes) shows "[Encrypted]" until the correct
                    // key is available, then transparently decrypts it — no
                    // re-fetch needed, and no infinite loop because syncNow skips
                    // notes whose decrypted content is "[Encrypted]".
                    const placeholder: Note = {
                        ...(existing ?? {}),
                        id: serverNote.id,
                        title: undefined,
                        content: undefined,
                        transcription: undefined,
                        encrypted_title: serverNote.title || '',
                        encrypted_content: serverNote.content_ciphertext || '',
                        encrypted_transcription: serverNote.transcription_ciphertext || existing?.encrypted_transcription,
                        content_nonce: serverNote.content_nonce ?? null,
                        updated_at: serverNote.updated_at,
                        content_updated_at: serverNote.content_updated_at
                            || existing?.content_updated_at
                            || serverNote.updated_at,
                        version: serverNote.version,
                        server_updated_at: serverNote.updated_at,
                        synced: 1,
                        dirty: false,
                    } as any;
                    try {
                        const stored = await saveNoteLocal(this.currentUserId, placeholder, {
                            throwOnError: true,
                            ...casOptions(serverNote.id, existing),
                        });
                        if (!stored) {
                            deferEdited(serverNote);
                            continue;
                        }
                        stamps.set(serverNote.id, placeholder.updated_at ?? null);
                    } catch {
                        if (serverNote.server_seq != null) deferredSeqs.push(serverNote.server_seq);
                        continue;
                    }
                    processed += 1;
                    continue;
                }

                console.error(`[SyncService] Failed to decrypt note ${serverNote.id}`, e);
                continue;
            }

            // Audio reconciliation. Server has_audio=false is only authoritative
            // when this device knows the blob was on the server before
            // (audio_remote=1) — otherwise it is a legacy note whose local-only
            // recording predates audio sync and must not be destroyed. Nor is one
            // that never reached the server (made here offline, or refused for its
            // size): the removal was of the older recording it replaced here, and
            // this file is the only copy. It goes up instead.
            const onlyCopyHere = !!existing && !isServerAudioCopy(existing);
            const serverRemovedAudio = serverNote.has_audio === false
                && !!existing?.audio_remote && !!existing?.audio_file_path && !onlyCopyHere;
            const keepLocalAudio = !!existing?.audio_file_path && !serverRemovedAudio;
            const mergedHasAudio = keepLocalAudio || !!serverNote.has_audio;
            const mergedAudioPath = keepLocalAudio ? existing?.audio_file_path : '';

            const merged: Note = {
                ...(existing ?? {}),
                id: serverNote.id,
                title,
                content,
                encrypted_title: encryptedTitle,
                encrypted_content: await encrypt(content),
                updated_at: serverNote.updated_at,
                // A pin or version switch from another device keeps the date the
                // list shows; servers that predate the field leave it to us.
                content_updated_at: incomingContentUpdatedAt({
                    serverContentUpdatedAt: serverNote.content_updated_at,
                    serverUpdatedAt: serverNote.updated_at,
                    existing,
                    incoming: {
                        title,
                        content,
                        transcription,
                        has_audio: mergedHasAudio,
                        audio_file_path: mergedAudioPath,
                    },
                }),
                created_at: existing?.created_at ?? serverNote.updated_at,
                transcription,
                encrypted_transcription: transcription !== undefined ? undefined : existing?.encrypted_transcription,
                audio_file_path: mergedAudioPath,
                audio_duration: serverNote.audio_duration ?? (keepLocalAudio ? existing?.audio_duration : undefined),
                has_audio: mergedHasAudio,
                audio_remote: serverNote.audio_available ? 1 : 0,
                audio_synced: serverRemovedAudio ? 0 : existing?.audio_synced ?? 0,
                // The hash of the file this device holds, never the server's:
                // a download records the server's once the file is here.
                audio_sha256: keepLocalAudio ? existing?.audio_sha256 ?? null : null,
                is_pinned: serverNote.is_pinned ?? existing?.is_pinned ?? false,
                is_protected: serverNote.is_protected ?? existing?.is_protected ?? false,
                synced: 1,
                dirty: false,
                deleted: false,
                pending_delete: false,
                version: serverNote.version,
                server_updated_at: serverNote.updated_at,
                content_nonce: serverNote.content_nonce ?? null,
                conflict_of: serverNote.conflict_of ?? null,
                is_active: serverNote.is_active ?? existing?.is_active ?? false,
                storage_scope: existing?.storage_scope ?? 'sync',
                privacy: existing?.privacy ?? 'normal',
                pending_server_delete: false,
            };

            try {
                const stored = await saveNoteLocal(this.currentUserId, merged, {
                    throwOnError: true,
                    ...casOptions(serverNote.id, existing),
                    keepUploadState: !!existing && !serverRemovedAudio,
                });
                if (!stored) {
                    deferEdited(serverNote);
                    continue;
                }
                stamps.set(serverNote.id, merged.updated_at ?? null);
                // Only once the note no longer names the file (a note edited
                // meanwhile keeps both), and not the file of a recording made
                // here: its row still plays it.
                const removedPath = serverRemovedAudio ? existing?.audio_file_path : undefined;
                if (removedPath && !await isAudioFileReferenced(userId, removedPath).catch(() => true)) {
                    await AudioService.deleteAudioFile(removedPath).catch((audioError) => {
                        console.warn(`[SyncService] Failed to remove local audio for note ${serverNote.id}`, audioError);
                    });
                }
            } catch {
                // Not stored locally: pull it again next time instead of letting
                // the cursor move past it (the device would never get it otherwise).
                console.warn(`[SyncService] Could not store note ${serverNote.id}; it will be pulled again.`);
                if (serverNote.server_seq != null) deferredSeqs.push(serverNote.server_seq);
                continue;
            }
            localMap.set(serverNote.id, merged);
            processed += 1;
            if (processed % YIELD_EVERY === 0) {
                await breathe();
            }
        }
        if (skippedExpectedDecryptFailures > 0) {
            console.warn(
                `[SyncService] Skipped ${skippedExpectedDecryptFailures} notes due to locked encryption or key mismatch.`
            );
        }
        return { deferredSeqs };
    }
}

export const syncService = new SyncService();
