/**
 * Which local rows a sync pass has to send, merge or transfer, decided from
 * their sync flags alone. The flags are read without the encrypted texts
 * (DatabaseService.getNoteSyncMetaLocal), so counting unsent changes or
 * comparing with the server never decrypts the notes; only the rows that are
 * really sent or merged are read in full. Pure: no React Native imports.
 */

/** A note's sync flags as stored (no title, text or transcript). */
export type NoteSyncMeta = {
    id: string;
    user_id?: string;
    created_at?: string;
    updated_at?: string;
    content_updated_at?: string | null;
    audio_file_path?: string;
    audio_duration?: number;
    has_audio?: boolean;
    audio_synced?: number;
    audio_remote?: number;
    audio_sha256?: string | null;
    /** Bytes the server refused to store for this recording (0: none); see audioSyncRefused. */
    audio_too_large?: number;
    audio_local_size?: number | null;
    audio_server_size?: number | null;
    audio_object_id?: string | null;
    audio_delete_object_id?: string | null;
    synced?: number;
    dirty?: boolean;
    deleted?: boolean;
    pending_delete?: boolean;
    pending_server_delete?: boolean;
    is_active?: boolean | number;
    is_pinned?: boolean;
    is_protected?: boolean;
    storage_scope?: 'sync' | 'local_only';
    reset_archived?: boolean;
    privacy?: 'normal' | 'hidden';
    version?: number;
};

/** A version's sync flags as stored (no text). */
export type ImprovementSyncMeta = {
    id: string;
    note_id: string;
    updated_at?: string;
    version?: number;
    synced?: number;
    dirty?: boolean;
    deleted?: boolean;
    is_active?: boolean | number;
};

type SyncScope = { storage_scope?: string | null; is_protected?: boolean | null };

/**
 * Whether a note takes part in sync. Without end-to-end encryption the sync
 * payload is plaintext, so a protected note stays on the device.
 */
export const isSyncableNote = (note: SyncScope, e2ee: boolean): boolean => {
    if ((note.storage_scope ?? 'sync') !== 'sync') return false;
    if (note.is_protected && !e2ee) return false;
    return true;
};

type NoteFlags = SyncScope & {
    dirty?: boolean;
    deleted?: boolean;
    pending_delete?: boolean;
    pending_server_delete?: boolean;
    version?: number;
    synced?: number;
};

/**
 * A deleted protected note the server still has. A deletion carries no text, so
 * it goes up without end-to-end encryption too: kept back, its ciphertext would
 * stay on the server for good and turning encryption off could never finish.
 */
const isProtectedDeletion = (note: NoteFlags): boolean => (
    !!note.is_protected && (note.storage_scope ?? 'sync') === 'sync'
    && !!(note.deleted || note.pending_delete) && (note.version ?? 0) > 0
);

/**
 * A protected note the server holds (end-to-end encrypted). When encryption is
 * turned off it can neither stay there nor go up as plain text: the person
 * decides (EncryptionContext.resetEncryption).
 */
export const isProtectedOnServer = (note: NoteFlags): boolean => (
    !!note.is_protected && (note.storage_scope ?? 'sync') === 'sync'
    && !note.deleted && !note.pending_delete && !note.pending_server_delete
    && ((note.version ?? 0) > 0 || note.synced === 1)
);

/**
 * Another device took the protection off a note this phone holds unchanged since
 * its last sync: without end-to-end encryption too, the note follows. One changed
 * here, or never in sync, keeps its protection. (A deletion is not followed: the
 * protected copy on this phone is not removed without a word.)
 */
export const unprotectedElsewhere = (
    note: NoteFlags,
    serverNote: { version?: number; deleted?: boolean; is_protected?: boolean | null },
): boolean => (
    isProtectedOnServer(note) && !note.dirty && note.synced === 1
    && !serverNote.deleted && serverNote.is_protected === false
    && (serverNote.version ?? 0) > (note.version ?? 0)
);

/**
 * A protected note that stayed on this phone while the account was not end-to-end
 * encrypted: its server copy was deleted, or it was edited here since. Once
 * encryption is on (another device turned it on) the note syncs again, and the old
 * deletion the server still lists is not about it: it may be the only copy.
 */
export const keptWithoutServerCopy = (note: NoteFlags): boolean => (
    !!note.is_protected && !note.dirty && note.synced !== 1
    && !note.deleted && !note.pending_delete && !note.pending_server_delete
);

/** A note change (edit or deletion) waiting to go up. */
export const noteNeedsPush = (note: NoteFlags, e2ee: boolean): boolean => (
    (isSyncableNote(note, e2ee) || !!note.pending_server_delete || isProtectedDeletion(note))
    && !!(note.dirty || note.deleted || note.pending_delete || note.pending_server_delete)
);

/**
 * A version change waiting to go up; a version without its note never goes. A
 * deleted version stays in the database once the server took the deletion
 * (synced): counted as unsent, "nothing left to send" would never come and an
 * encryption change waiting for it would never finish.
 */
export const improvementNeedsPush = (
    improvement: { dirty?: boolean; deleted?: boolean; synced?: number },
    parent: NoteFlags | undefined,
    e2ee: boolean,
): boolean => (
    !!parent
    && isSyncableNote(parent, e2ee)
    && !parent.pending_server_delete
    && !!(improvement.dirty || (improvement.deleted && !improvement.synced))
);

type AudioFlags = NoteFlags & AudioCopyFlags & {
    has_audio?: boolean;
    audio_too_large?: number | null;
};

/**
 * A recording the server will not store (larger than its per-recording limit):
 * it stays on this phone and is not sent again, every pass, only to be refused.
 * `limitBytes` is the largest limit known now (0: none learned): a server that
 * raised its limit takes the recording on the next pass.
 */
export const audioSyncRefused = (note: { audio_too_large?: number | null }, limitBytes = 0): boolean => {
    const refused = note.audio_too_large ?? 0;
    return refused > 0 && refused > limitBytes;
};

/** A note whose audio may be transferred (not deleted, not on its way out). */
export const audioTransferable = (note: AudioFlags, e2ee: boolean): boolean => (
    isSyncableNote(note, e2ee) && !note.deleted && !note.pending_delete && !note.pending_server_delete
);

/** A recording deleted here whose copy on the server is still to be deleted, by its id. */
export const audioDeletePending = (
    note: NoteFlags & { audio_delete_object_id?: string | null },
    e2ee: boolean,
): boolean => audioTransferable(note, e2ee) && !!note.audio_delete_object_id;

/** A local recording not yet in server storage (and not one the server refused for its size). */
export const audioNeedsUpload = (note: AudioFlags, e2ee: boolean, syncLimitBytes = 0): boolean => (
    audioTransferable(note, e2ee) && !!note.has_audio && !!note.audio_file_path && !note.audio_synced
    && !audioSyncRefused(note, syncLimitBytes) && !localAudioStale(note)
);

/**
 * Recordings that exist only on this phone because the server refused their
 * size: not "unsynced" (sync will not send them), but deleting this device's
 * data loses them, so signing out must still warn about them.
 */
export const countAudioKeptLocal = (notes: NoteSyncMeta[], e2ee: boolean, syncLimitBytes = 0): number => (
    notes.filter((note) => (
        audioTransferable(note, e2ee) && !!note.has_audio && !!note.audio_file_path && !note.audio_synced
        && audioSyncRefused(note, syncLimitBytes)
    )).length
);

/** 'VAE1' (4) + nonce (12) + GCM tag (16) around E2EE audio (crypto/encryption). */
export const AUDIO_E2EE_FRAME_BYTES = 32;

/** Bytes a base64 string decodes to (no whitespace, as the file APIs return it). */
export const base64ByteLength = (base64: string): number => {
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
};

/**
 * Plaintext bytes of the audio a sync payload or download target describes:
 * the stored object less the E2EE frame. E2EE notes carry no hash, so this is
 * how a device tells that another device replaced the recording.
 */
export const serverAudioPlainSize = (
    sizeBytes: number | null | undefined,
    encScheme: string | null | undefined,
): number | null => {
    if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) return null;
    if (encScheme === 'e2ee') return sizeBytes >= AUDIO_E2EE_FRAME_BYTES ? sizeBytes - AUDIO_E2EE_FRAME_BYTES : null;
    return sizeBytes;
};

type AudioCopyFlags = {
    audio_file_path?: string | null;
    audio_synced?: number | boolean;
    audio_remote?: number | boolean;
    audio_local_size?: number | null;
    audio_server_size?: number | null;
};

/**
 * audio_local_size of a file that was in sync with the server before the sizes
 * were kept (1.0.128 and older) and is marked for upload again: a copy, its
 * size still to be measured. DatabaseService.markAllDirty writes it in SQL.
 */
export const AUDIO_COPY_UNMEASURED = -1;

/**
 * The local file is a copy of audio the server had (uploaded or downloaded by
 * this phone), whether or not an encryption change marked it for upload again.
 * Another file in the note clears audio_local_size (DatabaseService.saveNoteLocal),
 * so a recording made here and never uploaded is not a copy.
 */
export const isServerAudioCopy = (note: AudioCopyFlags): boolean => (
    !!note.audio_file_path && (!!note.audio_synced || note.audio_local_size != null)
);

/** A copy whose size is not known yet: it cannot be compared with the server's. */
export const audioCopyUnmeasured = (note: AudioCopyFlags): boolean => (
    isServerAudioCopy(note) && (note.audio_local_size ?? AUDIO_COPY_UNMEASURED) < 0
);

/**
 * A local file that is a copy of server audio another device has since
 * replaced (a re-recording, or a deleted recording whose next one took its
 * place). It must be downloaded again and never uploaded back: that would
 * restore the replaced recording on every device. That holds for a copy marked
 * for upload again too (audio_synced=0 after a key or mode change): this phone
 * may learn of the replacement only afterwards. A recording never uploaded has
 * no audio_local_size and is never stale: it is this device's change.
 */
export const localAudioStale = (note: AudioCopyFlags): boolean => (
    isServerAudioCopy(note)
    && !!note.audio_remote
    && !audioCopyUnmeasured(note)
    && note.audio_server_size != null
    && note.audio_local_size !== note.audio_server_size
);

/**
 * A deleted note whose recording the trash does not have yet: this phone never
 * downloaded it, or holds an older one than the server. The server erases a
 * note's recording together with the note, so the deletion goes up only once
 * the audio pass has brought the recording into the trash. A note deleted for
 * good, or whose recording cannot come, has no has_audio left and waits for
 * nothing. The same in SQL: DatabaseService.TRASH_AWAITS_AUDIO_SQL.
 */
export const deletionAwaitsAudio = (note: AudioFlags, e2ee: boolean): boolean => (
    !!note.deleted && isSyncableNote(note, e2ee) && !note.pending_server_delete && serverAudioMissingHere(note)
);

/** The server has a recording of the note that this phone does not (or not the current one). */
export const serverAudioMissingHere = (note: Pick<AudioFlags, 'has_audio'> & AudioCopyFlags): boolean => (
    !!note.has_audio && !!note.audio_remote && (!note.audio_file_path || localAudioStale(note))
);

/** Changes not yet on the server: notes, versions and recordings. */
export const countUnsynced = (
    notes: NoteSyncMeta[],
    improvements: ImprovementSyncMeta[],
    e2ee: boolean,
    syncLimitBytes = 0,
): number => {
    const notesById = new Map(notes.map((n) => [n.id, n]));
    let count = 0;
    for (const note of notes) {
        if (noteNeedsPush(note, e2ee)) count++;
        if (audioNeedsUpload(note, e2ee, syncLimitBytes)) count++;
    }
    for (const improvement of improvements) {
        if (improvementNeedsPush(improvement, notesById.get(improvement.note_id), e2ee)) count++;
    }
    return count;
};

/**
 * Whether merging this server copy needs the stored note's texts. Mirrors the
 * checks applyServerChanges makes before it builds a merge: a note it skips
 * (unchanged, a newer local edit, not synced, deleted on the server) or does
 * not have yet is never read in full.
 */
export const incomingNeedsLocalCopy = (
    existing: NoteFlags | undefined,
    serverNote: { version?: number; deleted?: boolean; is_protected?: boolean | null },
    preserveAllDirty: boolean,
    e2ee: boolean,
): boolean => {
    if (!existing) return false;
    if (existing.dirty && preserveAllDirty) return true;
    if (existing.dirty && (existing.version ?? 0) >= (serverNote.version ?? 0)) return false;
    const unchanged = !existing.dirty
        && existing.version === serverNote.version
        && existing.deleted === serverNote.deleted;
    if (unchanged) return false;
    if (!isSyncableNote(existing, e2ee) && !unprotectedElsewhere(existing, serverNote)) return false;
    if (existing.pending_server_delete) return false;
    if (serverNote.deleted) return false;
    return true;
};
