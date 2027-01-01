import { Platform } from 'react-native';
import { currentLocalOwner, localOwnerAliases } from '../utils/localOwner';
import * as SQLite from 'expo-sqlite';
import { Note, NoteImprovement, NotePrivacy, StorageScope, VoiceRecording } from '../api/notes';
import { decrypt, decryptBatch, encrypt, encryptForDevice, getCryptoMode, isMasterCiphertext, isDeviceCiphertext, ensureDeviceKeyStored, masterTextToDevice, UnreadableCiphertextError } from '../crypto/encryption';
// Bare: installs the native batch decryption before the first read (Android).
import '../crypto/nativeTextGcm';
import { getMasterKey, hasMasterKey } from '../crypto/e2ee';
import { ReadTextCache, cachedDecrypt } from '../crypto/readTextCache';
import { AUDIO_COPY_UNMEASURED, type ImprovementSyncMeta, type NoteSyncMeta } from './syncSelection';

import { AudioService } from './AudioService';
import { sanitizeStepLabel } from '../i18n/variantLabels';
import { compareByContentDateDesc } from '../utils/contentDate';
import { clearPendingTranscriptions, getPendingTranscriptions, movePendingTranscriptions, removePendingTranscriptionsForNotes } from './pendingTranscriptions';
import { clearMeetingPartials } from './meetingPartialStore';
import { eraseIntakes } from './recordingIntakeStore';
import { fileNameOf } from '../utils/recordingRecovery';
import { startupMark, startupMarked } from '../utils/startupTrace';
import { recordingForNoteAudio, repairsForUnlinkedAudio } from '../utils/noteAudioLink';
import { createTransactionGate } from '../utils/transactionGate';

const STORAGE_KEY_PREFIX = 'vaulto_notes_local_store_';

type StoredRecording = VoiceRecording & { user_id: string; note_ciphertext?: string; note_title_ciphertext?: string; note_transcript_ciphertext?: string };
/**
 * Texts already decrypted by an earlier full read (readTextCache.ts): the
 * notes are read in full many times after a launch, and only new or changed
 * texts need decrypting again. Scoped to the owner, master key and mode of
 * the read (useReadScope).
 */
const readTextCache = new ReadTextCache();
const useReadScope = (owner: string) => {
    readTextCache.useScope({ owner, masterKey: getMasterKey(), mode: getCryptoMode() });
};
/** decrypt() of a stored text of `owner`'s, answered from the cache when known. */
const decryptStored = (owner: string, text: string): Promise<string> => {
    useReadScope(owner);
    return cachedDecrypt(readTextCache, text, decrypt);
};

/** Timings are a convenience: unreadable ones (locked, damaged) are simply absent. */
const decodeTimings = async (owner: string, value: string | null | undefined): Promise<string | undefined> => {
    if (!value) return undefined;
    try {
        return (await decryptStored(owner, value)) || undefined;
    } catch {
        return undefined;
    }
};

const decodeRecordings = async (rows: StoredRecording[]): Promise<VoiceRecording[]> => Promise.all(rows.map(async (row) => {
    const { note_ciphertext, note_title_ciphertext, note_transcript_ciphertext, timings: storedTimings, ...rest } = row;
    const recording = { ...rest, timings: rest.transcription ? await decodeTimings(rest.user_id, storedTimings) : undefined };
    if (!recording.transcription) return recording;
    try {
        const previous = recording.transcription;
        const locked = !hasMasterKey() && [note_ciphertext, note_title_ciphertext, note_transcript_ciphertext].some((value) => !!value && isMasterCiphertext(value));
        const legacyPlaintext = !isDeviceCiphertext(previous) && !isMasterCiphertext(previous);
        // Backfill old local plaintext too. Compare-and-set protects a newer ASR result.
        if (legacyPlaintext || (!locked && isMasterCiphertext(previous))) {
            const wrapped = await encryptForDevice(await decrypt(previous));
            await withDbRetry('protect voice transcript', (database) => database.runAsync(
                'UPDATE voice_recordings SET transcription = ? WHERE id = ? AND user_id = ? AND transcription = ?',
                [wrapped, recording.id, recording.user_id, previous],
            ));
            recording.transcription = wrapped;
        }
        return locked
            ? { ...recording, transcription: undefined, timings: undefined }
            : { ...recording, transcription: await decryptStored(recording.user_id, recording.transcription) };
    } catch (error) {
        console.warn('[DatabaseService] Voice transcript remains unavailable', recording.id, error);
        return { ...recording, transcription: undefined, timings: undefined };
    }
}));

const normalizeStorageScope = (value: unknown): 'sync' | 'local_only' => {
    return value === 'local_only' ? 'local_only' : 'sync';
};

const normalizePrivacy = (value: unknown): 'normal' | 'hidden' => {
    if (value === 'hidden') return value;
    return 'normal';
};

const encryptForPrivacy = async (plaintext: string): Promise<string> => {
    if (!plaintext) return '';
    return await encrypt(plaintext);
};

const decryptByPrivacy = async (ciphertext: string): Promise<string> => {
    if (!ciphertext) return '';
    return await decrypt(ciphertext);
};

type TextDecryptor = (ciphertext: string) => Promise<string>;

/**
 * decryptByPrivacy for a whole read: the texts are first decrypted in one
 * native batch (decryptBatch), and whatever it did not answer goes through
 * decrypt() one by one, as before (same results, same errors).
 */
const batchDecryptor = async (owner: string, ciphertexts: Iterable<string>): Promise<{ decryptText: TextDecryptor; native: number; cached: number }> => {
    // Texts an earlier read already answered are not sent again.
    useReadScope(owner);
    const generation = readTextCache.generation;
    const unknown: string[] = [];
    let cached = 0;
    for (const text of ciphertexts) {
        if (readTextCache.lookup(text)) cached++;
        else unknown.push(text);
    }
    let plain: Map<string, string>;
    try {
        plain = unknown.length > 0 ? await decryptBatch(unknown) : new Map();
    } catch {
        plain = new Map();
    }
    useReadScope(owner);
    plain.forEach((value, text) => readTextCache.remember(text, value, generation));
    const decryptText: TextDecryptor = async (ciphertext) => {
        if (!ciphertext) return '';
        const hit = plain.get(ciphertext);
        return hit !== undefined ? hit : await decryptStored(owner, ciphertext);
    };
    return { decryptText, native: plain.size, cached };
};

function* noteTexts(rawNotes: any[], rawImprovements: any[]): Generator<string> {
    for (const n of rawNotes) {
        if (n.encrypted_title) yield n.encrypted_title;
        if (n.encrypted_content) yield n.encrypted_content;
        if (n.encrypted_transcription) yield n.encrypted_transcription;
    }
    for (const imp of rawImprovements) {
        if (imp.encrypted_content) yield imp.encrypted_content;
        if (imp.encrypted_title) yield imp.encrypted_title;
    }
}

const getStorageKey = (userId: string): string => {
    return `${STORAGE_KEY_PREFIX}${userId}`;
};

// Web Store Implementation
const getWebStore = (userId: string): Note[] => {
    try {
        const stored = localStorage.getItem(getStorageKey(userId));
        if (!stored) return [];
        return JSON.parse(stored) as Note[];
    } catch (e) {
        console.error('[DatabaseService] Failed to load from localStorage', e);
        return [];
    }
};

const saveWebStore = (userId: string, notes: Note[]) => {
    try {
        localStorage.setItem(getStorageKey(userId), JSON.stringify(notes));
    } catch (e) {
        console.error('[DatabaseService] Failed to save to localStorage', e);
    }
};

const getUniqueAudioPaths = (paths: Array<string | null | undefined>): string[] => {
    return Array.from(
        new Set(paths.filter((path): path is string => typeof path === 'string' && path.length > 0))
    );
};

// Loaded only when notes move: it brings the navigation and the alerts with it.
const reminders = async () => require('./notifications') as typeof import('./notifications');
// Recovery copies of unfinished drawings; loaded only when notes are erased or moved.
const inkCleanup = async () => require('./inkRecoveryCleanup') as typeof import('./inkRecoveryCleanup');

const purgeAudioFiles = async (paths: Array<string | null | undefined>, reason: string): Promise<void> => {
    const uniquePaths = getUniqueAudioPaths(paths);
    for (const path of uniquePaths) {
        try {
            // Critical: remove on-disk audio blobs when note/recording is deleted.
            await AudioService.deleteAudioFile(path);
        } catch (error) {
            console.warn(`[DatabaseService] Failed to delete audio file (${reason})`, path, error);
        }
    }
};

// Native Store Implementation
let db: SQLite.SQLiteDatabase | null = null;
let dbInitPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let lastHealthCheckAt = 0;
const DB_HEALTHCHECK_INTERVAL_MS = 5000;
let deletionGuardEnabled = false;

// Callback registered by SyncService to trigger an immediate re-sync
// when stuck E2EE notes are detected in local mode.
let resyncCallback: (() => void) | null = null;
export const registerResyncCallback = (cb: () => void) => { resyncCallback = cb; };

export type LocalMigrationProgress = {
    completed: number;
    total: number;
};

export const setDeletionGuard = (enabled: boolean) => {
    deletionGuardEnabled = enabled;
    console.log(`[DatabaseService] Deletion guard ${enabled ? 'ENABLED' : 'DISABLED'}`);
};

const createTables = async (database: SQLite.SQLiteDatabase) => {
    await database.runAsync(`
        CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            encrypted_title TEXT,
            encrypted_content TEXT,
            created_at TEXT,
            updated_at TEXT,
            audio_file_path TEXT,
            audio_duration REAL,
            encrypted_transcription TEXT,
            has_audio INTEGER,
            synced INTEGER DEFAULT 0,
            dirty INTEGER DEFAULT 0,
            deleted INTEGER DEFAULT 0,
            is_active INTEGER DEFAULT 0,
            is_pinned INTEGER DEFAULT 0,
            storage_scope TEXT DEFAULT 'sync',
            reset_archived INTEGER DEFAULT 0,
            privacy TEXT DEFAULT 'normal',
            pending_server_delete INTEGER DEFAULT 0,
            version INTEGER DEFAULT 0,
            is_protected INTEGER DEFAULT 0,
            content_updated_at TEXT
        );
    `);

    await database.runAsync(`
        CREATE TABLE IF NOT EXISTS note_improvements (
            id TEXT PRIMARY KEY,
            note_id TEXT NOT NULL,
            user_id TEXT,
            encrypted_content TEXT NOT NULL,
            encrypted_title TEXT,
            content_nonce TEXT,
            label TEXT,
            option_id TEXT,
            created_at TEXT,
            updated_at TEXT,
            synced INTEGER DEFAULT 0,
            dirty INTEGER DEFAULT 0,
            deleted INTEGER DEFAULT 0,
            is_active INTEGER DEFAULT 0,
            version INTEGER DEFAULT 0,
            server_updated_at TEXT,
            FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE
        );
    `);

    // Deleted notes kept for 30 days. The note itself is encrypted into `payload`
    // like note content, so the trash leaks nothing the notes table would not.
    await database.runAsync(`
        CREATE TABLE IF NOT EXISTS trash (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            deleted_at TEXT NOT NULL
        );
    `);
    await database.runAsync('CREATE INDEX IF NOT EXISTS idx_trash_user ON trash(user_id, deleted_at);');
    await database.runAsync('CREATE INDEX IF NOT EXISTS idx_note_improvements_note_id ON note_improvements(note_id);');
    await database.runAsync('CREATE INDEX IF NOT EXISTS idx_notes_user_id ON notes(user_id);');

    await database.runAsync(`
        CREATE TABLE IF NOT EXISTS voice_recordings (
            id TEXT PRIMARY KEY,
            note_id TEXT NOT NULL,
            user_id TEXT,
            file_path TEXT NOT NULL,
            duration REAL,
            transcription TEXT,
            created_at TEXT,
            iso_code TEXT,
            FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE
        );
    `);
    await database.runAsync('CREATE INDEX IF NOT EXISTS idx_voice_recordings_note_id ON voice_recordings(note_id);');
};

/** Column names of a table; null when they cannot be read (every ALTER is then tried). */
const columnsOf = async (database: SQLite.SQLiteDatabase, table: string): Promise<Set<string> | null> => {
    try {
        const rows = await database.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
        return rows.length > 0 ? new Set(rows.map((row) => row.name)) : null;
    } catch {
        return null;
    }
};

/** Adds a column the table lacks; true when it was added now. */
const addColumn = async (
    database: SQLite.SQLiteDatabase,
    existing: Set<string> | null,
    table: string,
    column: string,
    definition: string,
): Promise<boolean> => {
    if (existing?.has(column)) return false;
    try {
        await database.runAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
        existing?.add(column);
        return true;
    } catch {
        return false;
    }
};

/** Counts connections opened, so a reopened database never matches an older stamp (localDataStamp). */
let connectionsOpened = 0;

/**
 * iOS gives the app a new folder on an update; the recordings move with it, the
 * paths saved here do not (utils/containerPath). Before the first read, so that
 * every comparison of paths sees the same one. Only the path changes: the rows
 * are not marked for sync.
 */
const moveRecordingPathsToContainer = async (database: SQLite.SQLiteDatabase): Promise<void> => {
    if (Platform.OS !== 'ios') return;
    for (const [table, column] of [['notes', 'audio_file_path'], ['voice_recordings', 'file_path']]) {
        try {
            const rows = await database.getAllAsync<{ path: string }>(
                `SELECT DISTINCT ${column} AS path FROM ${table} WHERE ${column} LIKE '%/Containers/Data/Application/%'`,
            );
            for (const { path } of rows) {
                const moved = AudioService.currentPath(path);
                if (moved !== path) await database.runAsync(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, [moved, path]);
            }
        } catch (error) {
            // AudioService still finds each file by itself.
            console.warn(`[DatabaseService] Recording paths in ${table} were not updated:`, error);
        }
    }
};

const openDb = async (): Promise<SQLite.SQLiteDatabase> => {
    connectionsOpened++;
    const database = await SQLite.openDatabaseAsync('vaulto.db');
    await database.runAsync('PRAGMA foreign_keys = ON;');
    await createTables(database);

    // Migration for existing tables. Only the columns a table lacks are added:
    // trying every ALTER on every launch cost ~20 failing statements (a round
    // trip and a thrown error each) before the first read of the notes.
    const notesColumns = await columnsOf(database, 'notes');
    const improvementColumns = await columnsOf(database, 'note_improvements');
    const voiceColumns = await columnsOf(database, 'voice_recordings');
    await addColumn(database, notesColumns, 'notes', 'dirty', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'deleted', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'is_pinned', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'is_active', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'storage_scope', "TEXT DEFAULT 'sync'");
    await addColumn(database, notesColumns, 'notes', 'reset_archived', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'privacy', "TEXT DEFAULT 'normal'");
    await addColumn(database, notesColumns, 'notes', 'pending_server_delete', 'INTEGER DEFAULT 0');
    // "Local-only" notes became protected notes with sync turned off: they keep
    // never leaving the device, and now also never reach cloud AI. Once, when
    // the column arrives: since then a note kept on this phone without
    // protection (sync turned off, a sync conflict copy) is a choice of its
    // own, and re-running this on every launch made those notes protected.
    if (await addColumn(database, notesColumns, 'notes', 'is_protected', 'INTEGER DEFAULT 0')) {
        try {
            await database.runAsync(
                "UPDATE notes SET is_protected = 1 WHERE storage_scope = 'local_only' AND COALESCE(reset_archived, 0) = 0 AND COALESCE(is_protected, 0) = 0;"
            );
        } catch (e) {}
    }

    // USER ID MIGRATION
    if (await addColumn(database, notesColumns, 'notes', 'user_id', 'TEXT')) {
        try { await database.runAsync('CREATE INDEX IF NOT EXISTS idx_notes_user_id ON notes(user_id);'); } catch (e) {}
    }
    await addColumn(database, improvementColumns, 'note_improvements', 'user_id', 'TEXT');
    await addColumn(database, voiceColumns, 'voice_recordings', 'user_id', 'TEXT');
    // Phrase timestamps ("tap a phrase to hear it"), device-encrypted like the transcription.
    await addColumn(database, voiceColumns, 'voice_recordings', 'timings', 'TEXT');

    // VERSION MIGRATION
    await addColumn(database, notesColumns, 'notes', 'version', 'INTEGER DEFAULT 0');
    await addColumn(database, improvementColumns, 'note_improvements', 'version', 'INTEGER DEFAULT 0');

    // AUDIO SYNC MIGRATION: blob upload/download state for voice notes.
    // audio_synced: local recording has been uploaded to server storage.
    // audio_remote: server storage holds a blob for this note (download source).
    // audio_sha256: hash of the plaintext audio, for change detection.
    await addColumn(database, notesColumns, 'notes', 'audio_synced', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'audio_remote', 'INTEGER DEFAULT 0');
    await addColumn(database, notesColumns, 'notes', 'audio_sha256', 'TEXT');
    // audio_too_large: bytes the server refused to store for this recording (its
    // per-recording limit); local only. Sync stops sending it until the recording
    // changes, and the note says the audio stays on this phone.
    await addColumn(database, notesColumns, 'notes', 'audio_too_large', 'INTEGER DEFAULT 0');
    // Plaintext bytes of the server audio, to tell a replaced recording from
    // the one this device holds (E2EE notes carry no hash):
    // audio_local_size: of the server blob the local file is a copy of, set
    //   when this device uploaded, downloaded or checked that file;
    // audio_server_size: of the server blob as sync last reported it.
    // Both known and different: the local copy is stale (see syncSelection).
    await addColumn(database, notesColumns, 'notes', 'audio_local_size', 'INTEGER');
    await addColumn(database, notesColumns, 'notes', 'audio_server_size', 'INTEGER');
    // audio_object_id: the server's id of the recording the local file is a copy of.
    // audio_delete_object_id: of a recording deleted here, until the server confirms
    //   that it is deleted there. Both stay empty with a server that gives no ids.
    // No default and no backfill: adding them does not touch the rows.
    await addColumn(database, notesColumns, 'notes', 'audio_object_id', 'TEXT');
    await addColumn(database, notesColumns, 'notes', 'audio_delete_object_id', 'TEXT');

    // CONTENT DATE MIGRATION: when the text last changed, separate from
    // updated_at (which pins and version switches also move). Existing notes
    // start from updated_at; the backfill runs only right after the column is
    // added.
    if (await addColumn(database, notesColumns, 'notes', 'content_updated_at', 'TEXT')) {
        try { await database.runAsync('UPDATE notes SET content_updated_at = updated_at WHERE content_updated_at IS NULL;'); } catch (e) {}
    }

    await moveRecordingPathsToContainer(database);

    return database;
};

const resetDbConnection = () => {
    db = null;
    dbInitPromise = null;
    lastHealthCheckAt = 0;
};

const isRecoverableDbError = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : String(error);
    const lowered = message.toLowerCase();
    return (
        lowered.includes('nativedatabase.prepareasync') ||
        lowered.includes('nullpointerexception') ||
        lowered.includes('database is closed') ||
        lowered.includes('failed to prepare')
    );
};

const getDb = async () => {
    if (Platform.OS === 'web') return null;
    if (!db) {
        if (!dbInitPromise) {
            dbInitPromise = openDb().catch((err) => {
                resetDbConnection();
                throw err;
            });
        }
        db = await dbInitPromise;
    }

    const now = Date.now();
    if (now - lastHealthCheckAt > DB_HEALTHCHECK_INTERVAL_MS) {
        try {
            await db.getAllAsync('SELECT 1;');
            lastHealthCheckAt = now;
        } catch (error) {
            if (isRecoverableDbError(error)) {
                console.warn('[DatabaseService] DB connection lost, reopening...', error);
                // Fully reset — must null both refs before opening new promise
                db = null;
                dbInitPromise = null;
                lastHealthCheckAt = 0;
                await new Promise<void>((resolve) => setTimeout(resolve, 200));
                dbInitPromise = openDb().catch((err) => {
                    db = null;
                    dbInitPromise = null;
                    lastHealthCheckAt = 0;
                    throw err;
                });
                db = await dbInitPromise;
                lastHealthCheckAt = Date.now();
            } else {
                throw error;
            }
        }
    }
    return db;
};

// Every statement and every transaction goes through it (withDbRetry, withDbTransaction).
const transactionGate = createTransactionGate();

/** Never call it (or withDbTransaction) from inside an operation: see transactionGate.ts. */
const withDbRetry = <T>(
    label: string,
    operation: (database: SQLite.SQLiteDatabase) => Promise<T>
): Promise<T> => transactionGate.shared(() => runWithDbRetry(label, operation));

/**
 * All of `operation` or none of it, and nothing else: no other write of the app
 * runs inside the transaction, so a rollback takes back only its own statements.
 */
const withDbTransaction = (
    label: string,
    operation: (database: SQLite.SQLiteDatabase) => Promise<void>
): Promise<void> => transactionGate.exclusive(() => runWithDbRetry(label, (database) => (
    database.withTransactionAsync(() => operation(database))
)));

const runWithDbRetry = async <T>(
    label: string,
    operation: (database: SQLite.SQLiteDatabase) => Promise<T>
): Promise<T> => {
    const database = await getDb();
    if (!database) {
        throw new Error('Database unavailable');
    }
    try {
        return await operation(database);
    } catch (error) {
        if (!isRecoverableDbError(error)) {
            throw error;
        }
        console.warn(`[DatabaseService] ${label} failed, reopening database`, error);
        // Fully reset so getDb() opens a brand-new connection
        db = null;
        dbInitPromise = null;
        lastHealthCheckAt = 0;
        // Give Android's SQLite layer time to release the old handle
        await new Promise<void>((resolve) => setTimeout(resolve, 300));
        const retryDb = await getDb();
        if (!retryDb) {
            throw error;
        }
        return await operation(retryDb);
    }
};

export const initDatabase = async (): Promise<void> => {
    if (Platform.OS === 'web') return;
    try {
        await getDb();
    } catch (e) {
        console.error('[DatabaseService] Failed to init native DB', e);
    }
};

/** SQL: this column holds a text under the account's master key (as isMasterCiphertext: "v2.0 plan" is not one). */
const NONCE_GLOB = '[0-9a-fA-F]'.repeat(24);
const underMasterKeySql = (column: string): string =>
    `(${['v3m.', 'v2m.', `v3.${NONCE_GLOB}`, `v2.${NONCE_GLOB}`].map((prefix) => `${column} GLOB '${prefix}*'`).join(' OR ')})`;
/** SQL: one of the note's texts is under the master key (`table`: 'n.' in a join). */
const noteUnderMasterKeySql = (table = ''): string =>
    `(${['encrypted_title', 'encrypted_content', 'encrypted_transcription'].map((column) => underMasterKeySql(`${table}${column}`)).join(' OR ')})`;

/** SQL: what the note says is under the master key (its text, or all it has). */
const noteTextUnderMasterKeySql = (table = ''): string => `(
    ${underMasterKeySql(`${table}encrypted_content`)}
    OR (COALESCE(${table}encrypted_content, '') = '' AND ${noteUnderMasterKeySql(table)})
)`;

export type MasterKeyRescue = {
    /** Texts and files the key opened, moved to the device key in this run. */
    moved: number;
    /** Texts and files of this account the key cannot open (damaged, another key): left as they are. */
    unreadable: number;
    /** The recording files among the unreadable ones. */
    unreadableFiles: string[];
};

/**
 * Texts being saved right now. One encrypted before the mode changed may reach
 * the database after a pass has looked there: each pass waits for those first
 * (the ones begun later already use the device key).
 */
const textSaves = new Set<Promise<unknown>>();
const trackedTextSave = async <T>(saving: Promise<T>): Promise<T> => {
    textSaves.add(saving);
    try {
        return await saving;
    } finally {
        textSaves.delete(saving);
    }
};

/**
 * A ciphertext a caller hands back from an earlier read (a version renamed, a
 * mark set): once this phone is off the master key it must not return under it.
 * `plaintext`: the same text, when the caller has it.
 */
const keptCiphertext = async <T extends string | null | undefined>(ciphertext: T, plaintext?: string | null): Promise<T | string> => {
    if (!ciphertext || getCryptoMode() !== 'local' || !isMasterCiphertext(ciphertext)) return ciphertext;
    const masterKey = getMasterKey();
    if (!masterKey) return plaintext && plaintext !== '[Encrypted]' ? encryptForDevice(plaintext) : ciphertext;
    try {
        return await masterTextToDevice(ciphertext, masterKey);
    } catch (error) {
        if (error instanceof UnreadableCiphertextError) return ciphertext;
        throw error;
    }
};

/** The tables with encrypted texts. Transcripts and trash of old versions may be under the master key too. */
const ENCRYPTED_COLUMNS: { table: string; columns: string[] }[] = [
    { table: 'notes', columns: ['encrypted_title', 'encrypted_content', 'encrypted_transcription'] },
    { table: 'note_improvements', columns: ['encrypted_title', 'encrypted_content'] },
    { table: 'voice_recordings', columns: ['transcription', 'timings'] },
    { table: 'trash', columns: ['payload'] },
];

/** How often a row edited while it is being encrypted is read again. */
const REWRAP_ATTEMPTS = 20;

/**
 * One row's texts under the device key. Only the texts change, and only while
 * they are still the ones read here: an edit saved meanwhile wins and is read
 * again. No flag or date moves.
 */
const moveRowToDeviceKey = async (
    userId: string,
    table: string,
    columns: string[],
    id: string,
    masterKey: Uint8Array,
): Promise<{ moved: number; unreadable: number }> => {
    for (let attempt = 0; attempt < REWRAP_ATTEMPTS; attempt++) {
        const row = await withDbRetry(`read ${table} for the device key`, (database) => (
            database.getFirstAsync<Record<string, string | null>>(
                `SELECT ${columns.join(', ')} FROM ${table} WHERE id = ? AND user_id = ?`, [id, userId],
            )
        ));
        if (!row) return { moved: 0, unreadable: 0 };
        const next: (string | null)[] = [];
        let moved = 0;
        let unreadable = 0;
        let changed = false;
        for (const column of columns) {
            const value = row[column];
            if (!value || isDeviceCiphertext(value)) {
                next.push(value);
                continue;
            }
            try {
                if (isMasterCiphertext(value)) {
                    next.push(await masterTextToDevice(value, masterKey));
                    moved++;
                } else {
                    // Plain text of the oldest versions is protected on the way (no proof of the key).
                    next.push(await encryptForDevice(value));
                }
                changed = true;
            } catch (error) {
                if (!(error instanceof UnreadableCiphertextError)) throw error;
                console.warn(`[DatabaseService] ${table} ${id}: ${column} cannot be opened with this key; left as it is`);
                next.push(value);
                unreadable++;
            }
        }
        if (!changed) return { moved, unreadable };
        const result = await withDbRetry(`move ${table} to the device key`, (database) => database.runAsync(
            `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(', ')}
             WHERE id = ? AND user_id = ? AND ${columns.map((column) => `${column} IS ?`).join(' AND ')}`,
            [...next, id, userId, ...columns.map((column) => row[column])],
        ));
        if (result.changes > 0) return { moved, unreadable };
    }
    throw new Error(`${table} ${id} kept changing while it was re-encrypted`);
};

/** Every recording file the account's rows, readable trash and transcription queue name. */
const namedAudioPaths = async (userId: string): Promise<string[]> => {
    const rows = await withDbRetry('recordings for the device key', (database) => database.getAllAsync<{ path: string | null }>(
        `SELECT audio_file_path AS path FROM notes WHERE user_id = ?
         UNION SELECT file_path AS path FROM voice_recordings WHERE user_id = ?`,
        [userId, userId],
    ));
    const trashed = (await getTrashEntries(userId)).flatMap(trashAudioPaths);
    const queued = (await getPendingTranscriptions(userId)).flatMap((job) => (job.segmentsEncrypted ? job.segments ?? [] : []));
    return getUniqueAudioPaths([...rows.map((row) => row.path), ...trashed, ...queued]);
};

/**
 * Whether anything of the account on this phone is still under a master key:
 * without that key at hand, its bundle may go only when nothing is. With
 * `openedBy`, what that key opens does not count: once it has opened one text it
 * is the same key, and the recordings are its too.
 */
export const masterKeyNeeded = async (userId: string, openedBy?: Uint8Array): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return false;
    await Promise.allSettled([...textSaves]);
    await AudioService.storedAudioSettled();
    let found = false;
    for (const { table, columns } of ENCRYPTED_COLUMNS) {
        const rows = await withDbRetry(`find ${table} under the master key`, (database) => database.getAllAsync<Record<string, string | null>>(
            `SELECT ${columns.join(', ')} FROM ${table} WHERE user_id = ? AND (${columns.map(underMasterKeySql).join(' OR ')})`, [userId],
        ));
        for (const value of rows.flatMap((row) => columns.map((column) => row[column]))) {
            if (!value || !isMasterCiphertext(value)) continue;
            if (!openedBy) return true;
            found = true;
            try {
                await masterTextToDevice(value, openedBy);
                return false;
            } catch (error) {
                if (!(error instanceof UnreadableCiphertextError)) throw error;
            }
        }
    }
    if (found) return true;
    for (const path of await namedAudioPaths(userId)) if (await AudioService.isUnderMasterKey(path)) return true;
    return false;
};

/**
 * Every recording file under the master key, moved to the device key: those
 * named by notes, recordings, the trash and the transcription queue, and
 * whatever else lies in the audio folder (a recording just saved). Repeating
 * it continues where the last run stopped. Throws on a passing failure (no space).
 */
export const moveRecordingsToDeviceKey = async (
    userId: string,
    masterKey: Uint8Array | null = getMasterKey(),
): Promise<MasterKeyRescue> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return { moved: 0, unreadable: 0, unreadableFiles: [] };
    if (!masterKey) throw new Error('E2EE locked');
    await ensureDeviceKeyStored();
    await AudioService.storedAudioSettled();

    const named = await namedAudioPaths(userId);
    const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
    const known = new Set(named.map(nameOf));
    const unnamed = (await AudioService.listStoredAudioFiles()).filter((path) => !known.has(nameOf(path)));

    const result: MasterKeyRescue = { moved: 0, unreadable: 0, unreadableFiles: [] };
    for (const path of named) {
        const outcome = await AudioService.moveAudioFileToDeviceKey(path, masterKey);
        if (outcome === 'moved') result.moved++;
        if (outcome === 'unreadable') {
            console.warn('[DatabaseService] Recording cannot be opened with this key; left as it is:', nameOf(path));
            result.unreadable++;
            result.unreadableFiles.push(path);
        }
    }
    // Not of this account's notes: an unreadable one may be another account's.
    for (const path of unnamed) {
        if (await AudioService.moveAudioFileToDeviceKey(path, masterKey) === 'moved') result.moved++;
    }
    return result;
};

/** How many passes look for what was saved under the master key meanwhile. */
const RESCUE_PASSES = 5;

/**
 * Moves everything of this account on the phone from the master key to the
 * device key: notes, versions, transcripts, the trash and the recording files.
 * Must succeed before the master key is deleted; the caller deletes nothing
 * when it throws (a passing failure: no space, the database busy). Each row and
 * file is replaced on its own, so a run cut off half-way is simply repeated.
 *
 * With markDirty the synced notes and their versions then go up again, in the
 * account's new mode. Deleted rows stay deleted, and what never leaves this
 * phone (local-only, protected) stays unmarked. The key is the open one unless
 * given (a previous generation still kept on the phone).
 */
export const decryptAndRescueAllNotes = async (
    userId: string,
    markDirty = true,
    masterKey: Uint8Array | null = getMasterKey(),
): Promise<MasterKeyRescue> => {
    userId = currentLocalOwner(userId);
    if (!userId) return { moved: 0, unreadable: 0, unreadableFiles: [] };
    if (!masterKey) throw new Error('E2EE locked');
    try {
        await ensureDeviceKeyStored();
        const total: MasterKeyRescue = { moved: 0, unreadable: 0, unreadableFiles: [] };
        for (let pass = 0; pass < RESCUE_PASSES; pass++) {
            await Promise.allSettled([...textSaves]);
            const found = { moved: 0, unreadable: 0 };
            const add = (part: { moved: number; unreadable: number }) => {
                found.moved += part.moved;
                found.unreadable += part.unreadable;
            };
            for (const { table, columns } of ENCRYPTED_COLUMNS) {
                const pending = columns.map((column) => (
                    `(${column} != '' AND ${column} NOT LIKE 'v3d.%' AND ${column} NOT LIKE 'v2d.%')`
                )).join(' OR ');
                const rows = await withDbRetry(`find ${table} for the device key`, (database) => database.getAllAsync<{ id: string }>(
                    `SELECT id FROM ${table} WHERE user_id = ? AND (${pending})`, [userId],
                ));
                for (const row of rows) add(await moveRowToDeviceKey(userId, table, columns, row.id, masterKey));
            }
            // After the trash: its entries name files.
            const recordings = await moveRecordingsToDeviceKey(userId, masterKey);
            add(recordings);
            total.moved += found.moved;
            total.unreadable = found.unreadable;
            total.unreadableFiles = recordings.unreadableFiles;
            // A save that began before the mode changed may land behind this pass.
            if (found.moved === 0) break;
        }

        if (markDirty) {
            const now = new Date().toISOString();
            await withDbRetry('mark rescued notes for upload', async (database) => {
                await database.runAsync(
                    `UPDATE notes SET dirty = 1, synced = 0, updated_at = ?
                     WHERE user_id = ? AND COALESCE(deleted, 0) = 0
                       AND COALESCE(storage_scope, 'sync') = 'sync' AND COALESCE(is_protected, 0) = 0
                       AND NOT COALESCE(${noteUnderMasterKeySql()}, 0)`,
                    [now, userId],
                );
                await database.runAsync(
                    `UPDATE note_improvements SET dirty = 1, synced = 0, updated_at = ?
                     WHERE user_id = ? AND COALESCE(deleted, 0) = 0
                       AND NOT COALESCE(${underMasterKeySql('encrypted_content')} OR ${underMasterKeySql('encrypted_title')}, 0)
                       AND note_id IN (
                           SELECT id FROM notes WHERE user_id = ? AND COALESCE(deleted, 0) = 0
                             AND COALESCE(storage_scope, 'sync') = 'sync' AND COALESCE(is_protected, 0) = 0
                       )`,
                    [now, userId, userId],
                );
            });
        }
        console.log(`[DatabaseService] Moved ${total.moved} texts and recordings to the device key, ${total.unreadable} unreadable`);
        return total;
    } catch (e) {
        console.error('[DatabaseService] Moving to the device key failed; the master key is still needed', e);
        throw e;
    }
};

/** The encrypted texts of a row, per table. */
const CIPHERTEXT_COLUMNS = {
    notes: ['encrypted_title', 'encrypted_content', 'encrypted_transcription'],
    note_improvements: ['encrypted_title', 'encrypted_content'],
} as const;

/** How many times a row is read again when it keeps being edited meanwhile. */
const REENCRYPT_ATTEMPTS = 5;

/**
 * Re-encrypts one row's texts with the current key. Compare-and-set: the row is
 * written only while it still holds the texts that were read. An edit saved in
 * between (the person goes on typing while encryption is being turned on) is
 * read and re-encrypted instead of being replaced by the older copy.
 * Resolves to whether the row was written (false: it is gone).
 */
const reencryptRow = async (userId: string, table: keyof typeof CIPHERTEXT_COLUMNS, row: any): Promise<boolean> => {
    const columns = CIPHERTEXT_COLUMNS[table];
    let current = row;
    for (let attempt = 0; attempt < REENCRYPT_ATTEMPTS; attempt++) {
        const rewrapped: (string | null)[] = [];
        for (const column of columns) {
            const stored = current[column];
            // The text always (an unreadable or absent one throws: the row is skipped);
            // the title stays a string, an absent transcription stays null.
            if (column === 'encrypted_content') rewrapped.push(await encrypt(await decrypt(stored)));
            else if (column === 'encrypted_title') rewrapped.push(await encrypt(stored ? await decrypt(stored) : ''));
            else {
                const text = stored ? await decrypt(stored) : '';
                rewrapped.push(text ? await encrypt(text) : null);
            }
        }
        const result = await withDbRetry(`re-encrypt ${table} ${row.id}`, (database) => database.runAsync(
            `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(', ')}, dirty = 1, synced = 0, updated_at = ?
              WHERE id = ? AND user_id = ? AND ${columns.map((column) => `${column} IS ?`).join(' AND ')}`,
            [...rewrapped, new Date().toISOString(), row.id, userId, ...columns.map((column) => current[column] ?? null)],
        ));
        if ((result?.changes ?? 0) > 0) return true;
        current = await withDbRetry(`re-read ${table} ${row.id}`, (database) => database.getFirstAsync<any>(
            `SELECT ${columns.join(', ')} FROM ${table} WHERE id = ? AND user_id = ?`,
            [row.id, userId],
        ));
        if (!current) return false;
    }
    throw new Error('The row kept changing');
};

export const forceReencryptionLocal = async (
    userId: string,
    onProgress?: (progress: LocalMigrationProgress) => void,
): Promise<number> => {
    if (!userId) return 0;
    try {
        const { rawNotes, rawImprovements } = await withDbRetry('get raw notes for re-encryption', async (database) => {
            const notes = await database.getAllAsync<any>('SELECT * FROM notes WHERE user_id = ?', [userId]);
            const imps = await database.getAllAsync<any>('SELECT * FROM note_improvements WHERE user_id = ?', [userId]);
            return { rawNotes: notes, rawImprovements: imps };
        });

        const notesToProcess = rawNotes.filter((n: any) => !!n.id);
        const improvementsToProcess = rawImprovements.filter((imp: any) => !!imp.id);
        const total = notesToProcess.length + improvementsToProcess.length;
        let completed = 0;
        let count = 0;
        const reportProgress = () => {
            onProgress?.({ completed, total });
        };

        reportProgress();

        // Each row is updated atomically and independently.
        // If the app crashes mid-loop, only already-processed rows are changed.
        // On restart, unprocessed rows still have the old prefix and will be retried.
        for (const n of notesToProcess) {
            try {
                if (await reencryptRow(userId, 'notes', n)) count++;
            } catch (err) {
                console.warn(`[DatabaseService] Failed to re-encrypt note ${n.id}, skipping`, err);
            } finally {
                completed++;
                reportProgress();
            }
        }

        for (const imp of improvementsToProcess) {
            try {
                await reencryptRow(userId, 'note_improvements', imp);
            } catch (err) {
                console.warn(`[DatabaseService] Failed to re-encrypt improvement ${imp.id}, skipping`, err);
            } finally {
                completed++;
                reportProgress();
            }
        }

        console.log(`[DatabaseService] Re-encrypted ${count} notes for user ${userId}`);
        return count;
    } catch (e) {
        console.error('[DatabaseService] Force re-encryption failed', e);
        throw e;
    }
};

const writeNoteRow = async (
    userId: string,
    note: Note,
    options: {
        /**
         * Rethrow a failed write. The sync engine needs to know, so it keeps its
         * cursor behind a server change it could not store (e.g. "database is
         * locked") instead of skipping that change for good.
         */
        throwOnError?: boolean;
        /**
         * Compare-and-set: overwrite an existing row only if its updated_at
         * is still this value (no edit landed since it was read). A missing
         * row is inserted as usual.
         */
        expectedUpdatedAt?: string | null;
        /** The same for the note's own audio file ('' for none): the audio pass replaces it without moving updated_at. */
        expectedAudioPath?: string;
        /**
         * What the save says about the note's audio. The upload state belongs to
         * the sync engine, and a screen's copy of the note may predate it.
         * 'stored': nothing; the file, its length and upload state stay as stored
         * (has_audio is still the caller's). 'file': the note's file is the
         * caller's, the upload state of the same file stays as stored.
         * Omitted (the sync engine): everything is the caller's.
         */
        audio?: 'stored' | 'file';
        /**
         * For a merge of the server's answer: the upload state of the same file
         * stays as stored. The audio pass runs beside the text sync, and the copy
         * being merged may have been read before its recording went up.
         */
        keepUploadState?: boolean;
    } = {},
): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || !note || !note.id) return false;
    const casStamp = options.expectedUpdatedAt === undefined ? undefined : options.expectedUpdatedAt ?? '';

    if (Platform.OS === 'web') {
        const requestedPrivacy = normalizePrivacy(note.privacy);
        const notes = getWebStore(userId);
        const index = notes.findIndex(n => n.id === note.id);
        if (casStamp !== undefined && index >= 0 && (notes[index].updated_at ?? '') !== casStamp) return false;
        const storageScope = normalizeStorageScope(note.storage_scope);
        const encryptedTitle = (typeof note.title === 'string' && (note.title.length > 0 || !note.encrypted_title))
            ? await encryptForPrivacy(note.title)
            : note.encrypted_title;
        const encryptedContent = (typeof note.content === 'string' && (note.content.length > 0 || !note.encrypted_content))
            ? await encryptForPrivacy(note.content)
            : note.encrypted_content;
        const encryptedTranscription = (typeof note.transcription === 'string' && (note.transcription.length > 0 || !note.encrypted_transcription))
            ? await encryptForPrivacy(note.transcription)
            : note.encrypted_transcription;

        const normalizedNote = {
            ...note,
            encrypted_title: encryptedTitle,
            encrypted_content: encryptedContent,
            encrypted_transcription: encryptedTranscription,
            dirty: note.dirty ?? false,
            deleted: note.deleted ?? false,
            version: note.version ?? (index >= 0 ? notes[index].version ?? 0 : 0),
            storage_scope: storageScope,
            privacy: requestedPrivacy,
            synced: note.synced ?? 1,
        } as Note;

        const safeNote = { ...normalizedNote };
        delete (safeNote as any).title;
        delete (safeNote as any).content;
        delete (safeNote as any).transcription;
        // Same rule as the SQLite path: no value keeps the stored content date.
        if (!safeNote.content_updated_at) {
            delete (safeNote as any).content_updated_at;
            if (index < 0) safeNote.content_updated_at = safeNote.updated_at;
        }

        if (index >= 0) {
            notes[index] = { ...notes[index], ...safeNote };
        } else {
            notes.push(safeNote);
        }
        saveWebStore(userId, notes);
        return true;
    }

    try {
        const privacy = normalizePrivacy(note.privacy);
        const storageScope = normalizeStorageScope(note.storage_scope);
        const isDirty = note.dirty ? 1 : 0;
        const isDeleted = note.deleted || note.pending_delete ? 1 : 0;
        const isActive = note.is_active ? 1 : 0;
        const pendingServerDelete = note.pending_server_delete ? 1 : 0;

        const encryptedTitle = (typeof note.title === 'string' && (note.title.length > 0 || !note.encrypted_title))
            ? await encryptForPrivacy(note.title)
            : await keptCiphertext(note.encrypted_title);
        const encryptedContent = (typeof note.content === 'string' && (note.content.length > 0 || !note.encrypted_content))
            ? await encryptForPrivacy(note.content)
            : await keptCiphertext(note.encrypted_content);
        const encryptedTranscription = (typeof note.transcription === 'string' && (note.transcription.length > 0 || !note.encrypted_transcription))
            ? await encryptForPrivacy(note.transcription)
            : await keptCiphertext(note.encrypted_transcription);

        const updatedAt = note.updated_at || new Date().toISOString();
        const { expectedAudioPath } = options;
        const keepsAudio = options.audio === 'stored';
        const ownsAudioState = options.audio === undefined;
        const uploadStateFrom = ownsAudioState && !options.keepUploadState ? 'excluded' : 'notes';
        const conditions = [
            ...(casStamp !== undefined ? ["COALESCE(notes.updated_at, '') = ?"] : []),
            ...(expectedAudioPath !== undefined ? ["COALESCE(notes.audio_file_path, '') = ?"] : []),
        ];
        const result = await withDbRetry('save note', (database) => (
            database.runAsync(
                `INSERT INTO notes (
                    id, user_id, encrypted_title, encrypted_content, created_at, updated_at,
                    audio_file_path, audio_duration, encrypted_transcription, has_audio, is_pinned, synced, dirty, deleted, is_active,
                    storage_scope, reset_archived, privacy, pending_server_delete, version, audio_synced, audio_remote, audio_sha256,
                    is_protected, content_updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    user_id=excluded.user_id,
                    encrypted_title=excluded.encrypted_title,
                    encrypted_content=excluded.encrypted_content,
                    updated_at=excluded.updated_at,
                    ${keepsAudio ? '' : `audio_file_path=excluded.audio_file_path,
                    audio_duration=excluded.audio_duration,`}
                    encrypted_transcription=excluded.encrypted_transcription,
                    has_audio=excluded.has_audio,
                    is_pinned=excluded.is_pinned,
                    synced=excluded.synced,
                    dirty=excluded.dirty,
                    deleted=excluded.deleted,
                    is_active=excluded.is_active,
                    storage_scope=excluded.storage_scope,
                    reset_archived=excluded.reset_archived,
                    privacy=excluded.privacy,
                    pending_server_delete=excluded.pending_server_delete,
                    version=excluded.version,
                    is_protected=excluded.is_protected,
                    ${keepsAudio ? '' : `-- A different recording invalidates the upload state no matter
                    -- what the caller passed (UI paths just spread the old note).
                    audio_synced=CASE WHEN excluded.audio_file_path IS notes.audio_file_path THEN ${uploadStateFrom}.audio_synced ELSE 0 END,
                    audio_sha256=CASE WHEN excluded.audio_file_path IS notes.audio_file_path THEN ${uploadStateFrom}.audio_sha256 ELSE NULL END,
                    -- Only the sync engine sets it (setNoteAudioSyncState); another file is asked about again.
                    audio_too_large=CASE WHEN excluded.audio_file_path IS notes.audio_file_path THEN notes.audio_too_large ELSE 0 END,
                    audio_local_size=CASE WHEN excluded.audio_file_path IS notes.audio_file_path THEN notes.audio_local_size ELSE NULL END,
                    audio_object_id=CASE WHEN excluded.audio_file_path IS notes.audio_file_path THEN notes.audio_object_id ELSE NULL END,`}
                    ${options.audio === 'file' ? `-- The person's change took the recording out of the note: its copy
                    -- on the server is deleted by id, in the same write.
                    audio_delete_object_id=CASE WHEN ${AUDIO_TAKEN_OUT_SQL} THEN notes.audio_object_id ELSE notes.audio_delete_object_id END,
                    audio_server_size=CASE WHEN ${AUDIO_TAKEN_OUT_SQL} THEN NULL ELSE notes.audio_server_size END,
                    audio_remote=CASE WHEN ${AUDIO_TAKEN_OUT_SQL} THEN 0 ELSE notes.audio_remote END,` : ''}
                    ${ownsAudioState ? 'audio_remote=excluded.audio_remote,' : ''}
                    -- A caller that does not know the content date keeps the stored one.
                    content_updated_at=COALESCE(?, notes.content_updated_at, excluded.content_updated_at)
                ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
                `,
                [
                    // The owner as of the write, not as of the call: the guest session
                    // may have adopted this provisional id while the note was encrypted.
                    note.id, currentLocalOwner(userId), encryptedTitle || '', encryptedContent,
                    note.created_at || new Date().toISOString(), updatedAt,
                    note.audio_file_path || null, note.audio_duration || 0,
                    encryptedTranscription || null, note.has_audio ? 1 : 0, note.is_pinned ? 1 : 0,
                    note.synced ?? 1, isDirty, isDeleted, isActive, storageScope, note.reset_archived ? 1 : 0, privacy, pendingServerDelete,
                    note.version ?? 0,
                    note.audio_synced ?? 0, note.audio_remote ?? 0, note.audio_sha256 ?? null,
                    note.is_protected ? 1 : 0,
                    note.content_updated_at || updatedAt,
                    note.content_updated_at || null,
                    ...(casStamp !== undefined ? [casStamp] : []),
                    ...(expectedAudioPath !== undefined ? [expectedAudioPath || ''] : []),
                ]
            )
        ));
        return conditions.length === 0 || (result?.changes ?? 0) > 0;
    } catch (e) {
        console.error('[DatabaseService] Failed to save note', e);
        if (options.throwOnError) {
            throw e;
        }
        return false;
    }
};

export const saveNoteLocal = (...args: Parameters<typeof writeNoteRow>): Promise<boolean> => trackedTextSave(writeNoteRow(...args));

export type SyncStampTable = 'notes' | 'note_improvements';

/**
 * The stored updated_at of a note or version, or null when the row is gone.
 * Every local edit moves it, so the sync engine compares it with the value it
 * read at the start of a pass to tell whether the row changed in between.
 */
export const getSyncStampLocal = async (
    userId: string,
    table: SyncStampTable,
    id: string,
): Promise<string | null> => {
    userId = currentLocalOwner(userId);
    if (!userId || !id) return null;
    if (Platform.OS === 'web') {
        const row = getWebStore(userId).find((n) => n.id === id);
        return row ? row.updated_at ?? '' : null;
    }
    const row = await withDbRetry('get sync stamp', (database) => (
        database.getFirstAsync<{ updated_at: string | null }>(
            `SELECT updated_at FROM ${table} WHERE id = ? AND user_id = ?`,
            [id, userId],
        )
    ));
    return row ? row.updated_at ?? '' : null;
};

/**
 * Writes only sync bookkeeping (version, flags, the retry timestamp) and a
 * note's marks (pinned, protected, scope), never the text or the audio, so
 * neither a sync pass nor a pin can put back an older copy of a row read
 * before a local edit. With expectedUpdatedAt the write is a compare-and-set:
 * it applies only if no local edit landed since that stamp was read.
 * Returns whether a row was updated.
 */
export const updateSyncStateLocal = async (
    userId: string,
    table: SyncStampTable,
    id: string,
    state: {
        version?: number;
        updated_at?: string;
        dirty?: boolean;
        synced?: number;
        deleted?: boolean;
        pending_server_delete?: boolean;
        // Notes only: the marks a person sets beside the text.
        is_pinned?: boolean;
        is_protected?: boolean;
        storage_scope?: StorageScope;
        privacy?: NotePrivacy;
        content_updated_at?: string;
    },
    expectedUpdatedAt?: string | null,
): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || !id) return false;
    const stampMatches = (stored: string | null | undefined) =>
        expectedUpdatedAt === undefined || (stored ?? '') === (expectedUpdatedAt ?? '');
    if (Platform.OS === 'web') {
        const notes = getWebStore(userId);
        const index = notes.findIndex((n) => n.id === id);
        if (index < 0 || !stampMatches(notes[index].updated_at)) return false;
        const next: any = { ...notes[index] };
        for (const [key, value] of Object.entries(state)) {
            if (value !== undefined) next[key] = value;
        }
        if (state.deleted === false) next.pending_delete = false;
        notes[index] = next;
        saveWebStore(userId, notes);
        return true;
    }
    const assignments: string[] = [];
    const params: any[] = [];
    if (state.version !== undefined) { assignments.push('version = ?'); params.push(state.version); }
    if (state.updated_at !== undefined) { assignments.push('updated_at = ?'); params.push(state.updated_at); }
    if (state.dirty !== undefined) { assignments.push('dirty = ?'); params.push(state.dirty ? 1 : 0); }
    if (state.synced !== undefined) { assignments.push('synced = ?'); params.push(state.synced); }
    if (state.deleted !== undefined) { assignments.push('deleted = ?'); params.push(state.deleted ? 1 : 0); }
    if (state.pending_server_delete !== undefined && table === 'notes') {
        assignments.push('pending_server_delete = ?');
        params.push(state.pending_server_delete ? 1 : 0);
    }
    if (table === 'notes') {
        if (state.is_pinned !== undefined) { assignments.push('is_pinned = ?'); params.push(state.is_pinned ? 1 : 0); }
        if (state.is_protected !== undefined) { assignments.push('is_protected = ?'); params.push(state.is_protected ? 1 : 0); }
        if (state.storage_scope !== undefined) { assignments.push('storage_scope = ?'); params.push(state.storage_scope); }
        if (state.privacy !== undefined) { assignments.push('privacy = ?'); params.push(state.privacy); }
        if (state.content_updated_at !== undefined) { assignments.push('content_updated_at = ?'); params.push(state.content_updated_at); }
    }
    if (assignments.length === 0) return false;
    let where = 'id = ? AND user_id = ?';
    params.push(id, userId);
    if (expectedUpdatedAt !== undefined) {
        where += " AND COALESCE(updated_at, '') = ?";
        params.push(expectedUpdatedAt ?? '');
    }
    const result = await withDbRetry('update sync state', (database) => (
        database.runAsync(`UPDATE ${table} SET ${assignments.join(', ')} WHERE ${where}`, params)
    ));
    return (result?.changes ?? 0) > 0;
};

/**
 * Direct update of the audio blob sync state, bypassing saveNoteLocal's
 * "path changed → reset" heuristic (which would wrongly clear the state the
 * sync engine just recorded for a freshly downloaded/uploaded file).
 */
export const setNoteAudioSyncState = async (
    userId: string,
    noteId: string,
    state: {
        audio_file_path?: string | null;
        audio_synced?: number;
        audio_remote?: number;
        audio_sha256?: string | null;
        has_audio?: boolean;
        audio_duration?: number | null;
        audio_too_large?: number;
        audio_local_size?: number | null;
        audio_server_size?: number | null;
        audio_object_id?: string | null;
        audio_delete_object_id?: string | null;
    },
    // Write only while the row still holds this file ('' for none): a
    // recording made since the caller read the row is not replaced.
    expectFilePath?: string | null,
): Promise<boolean> => {
    if (Platform.OS === 'web') return false;
    const assignments: string[] = [];
    const params: any[] = [];
    if (state.audio_file_path !== undefined) { assignments.push('audio_file_path = ?'); params.push(state.audio_file_path || null); }
    if (state.audio_synced !== undefined) { assignments.push('audio_synced = ?'); params.push(state.audio_synced); }
    if (state.audio_remote !== undefined) { assignments.push('audio_remote = ?'); params.push(state.audio_remote); }
    if (state.audio_sha256 !== undefined) { assignments.push('audio_sha256 = ?'); params.push(state.audio_sha256); }
    if (state.has_audio !== undefined) { assignments.push('has_audio = ?'); params.push(state.has_audio ? 1 : 0); }
    if (state.audio_duration !== undefined) { assignments.push('audio_duration = ?'); params.push(state.audio_duration ?? 0); }
    if (state.audio_too_large !== undefined) { assignments.push('audio_too_large = ?'); params.push(Math.max(0, Math.floor(state.audio_too_large || 0))); }
    if (state.audio_local_size !== undefined) { assignments.push('audio_local_size = ?'); params.push(state.audio_local_size); }
    if (state.audio_server_size !== undefined) { assignments.push('audio_server_size = ?'); params.push(state.audio_server_size); }
    if (state.audio_object_id !== undefined) { assignments.push('audio_object_id = ?'); params.push(state.audio_object_id); }
    if (state.audio_delete_object_id !== undefined) { assignments.push('audio_delete_object_id = ?'); params.push(state.audio_delete_object_id); }
    if (assignments.length === 0) return false;
    params.push(noteId, userId);
    let where = 'id = ? AND user_id = ?';
    if (expectFilePath !== undefined) {
        where += " AND COALESCE(audio_file_path, '') = ?";
        params.push(expectFilePath || '');
    }
    // A downloaded file is not for a note deleted meanwhile: it belongs in the trash (storeTrashedNoteAudio).
    if (state.audio_file_path) where += ' AND COALESCE(deleted, 0) = 0';
    try {
        const result = await withDbRetry('set audio sync state', (database) => (
            database.runAsync(`UPDATE notes SET ${assignments.join(', ')} WHERE ${where}`, params)
        ));
        return (result?.changes ?? 0) > 0;
    } catch (e) {
        console.error('[DatabaseService] Failed to set audio sync state', e);
        return false;
    }
};

/**
 * The person is deleting the recording `filePath`: when it is the note's own
 * audio and the server named its copy, that copy is to be deleted there too.
 * Written before the file goes, so an app killed in between still sends it.
 * audio_remote is cleared: the note has no other audio on the server.
 *
 * A copy without an id (its recording was synced before the server gave ids)
 * that is known to be stale: the server holds another phone's recording by now,
 * so only the copy goes from the note and that recording comes in its place.
 * "No audio" would have made the server drop it.
 */
export const queueNoteAudioDelete = async (userId: string, noteId: string, filePath: string): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !userId || !filePath) return;
    try {
        await withDbRetry('queue audio delete', (database) => database.runAsync(
            `UPDATE notes SET audio_delete_object_id = audio_object_id, audio_object_id = NULL,
                    audio_remote = 0, audio_server_size = NULL
              WHERE id = ? AND user_id = ? AND audio_file_path = ? AND audio_object_id IS NOT NULL`,
            [noteId, userId, filePath],
        ));
        await withDbRetry('let go of a stale copy', (database) => database.runAsync(
            `UPDATE notes SET audio_file_path = NULL, has_audio = 1, audio_synced = 0, audio_sha256 = NULL,
                    audio_too_large = 0, audio_local_size = NULL
              WHERE id = ? AND user_id = ? AND audio_file_path = ? AND audio_object_id IS NULL AND ${STALE_AUDIO_SQL}`,
            [noteId, userId, filePath],
        ));
    } catch (e) {
        console.warn('[DatabaseService] Failed to queue the audio deletion', e);
    }
};

/**
 * An upload finished after its recording was deleted here: the server has just
 * been given a deleted recording. Queued only when neither the note nor a
 * recording of it plays that file any more. Resolves to whether it was queued.
 */
export const queueUploadedAudioDelete = async (
    userId: string,
    noteId: string,
    filePath: string,
    objectId: string,
): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !userId || !filePath || !objectId) return false;
    const result = await withDbRetry('queue uploaded audio delete', (database) => database.runAsync(
        `UPDATE notes SET audio_delete_object_id = ?, audio_remote = 0, audio_server_size = NULL
          WHERE id = ? AND user_id = ? AND COALESCE(deleted, 0) = 0 AND COALESCE(audio_file_path, '') != ?
            AND NOT EXISTS (SELECT 1 FROM voice_recordings vr WHERE vr.note_id = notes.id AND vr.file_path = ?)`,
        [objectId, noteId, userId, filePath, filePath],
    ));
    return (result?.changes ?? 0) > 0;
};

/** Ends the queued deletion of `objectId` (nothing when it is no longer the one queued). */
export const finishNoteAudioDelete = async (userId: string, noteId: string, objectId: string): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !userId) return false;
    const result = await withDbRetry('finish audio delete', (database) => database.runAsync(
        'UPDATE notes SET audio_delete_object_id = NULL WHERE id = ? AND user_id = ? AND audio_delete_object_id = ?',
        [noteId, userId, objectId],
    ));
    return (result?.changes ?? 0) > 0;
};

/**
 * The deletion of the note's own recording was cut short here (the app closed,
 * a write failed) between queueNoteAudioDelete and the save of the note: the
 * server has dropped its copy, and the note still names the file and counts as
 * synced. `fileLeft`: the recording is still in the note, now as the only copy,
 * so it goes up again. Otherwise the deletion is carried through: the note has
 * no audio, or that of a recording left in it (repairUnlinkedNoteAudio).
 */
export const settleCutShortAudioDelete = async (
    userId: string,
    noteId: string,
    filePath: string,
    fileLeft: boolean,
): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !userId || !filePath) return;
    const left = `EXISTS (SELECT 1 FROM voice_recordings vr WHERE vr.note_id = notes.id AND vr.file_path != notes.audio_file_path)`;
    const result = await withDbRetry('settle audio delete', (database) => database.runAsync(
        `UPDATE notes SET audio_synced = 0, audio_local_size = NULL${fileLeft ? '' : `, audio_file_path = NULL, audio_sha256 = NULL,
                has_audio = ${left}, audio_duration = CASE WHEN ${left} THEN audio_duration ELSE 0 END, dirty = 1, synced = 0`}
          WHERE id = ? AND user_id = ? AND audio_file_path = ? AND audio_synced = 1 AND COALESCE(audio_remote, 0) = 0${fileLeft ? '' : `
            -- The recording's row goes before its file: with the row there, the file is only unreadable now.
            AND NOT EXISTS (SELECT 1 FROM voice_recordings vr WHERE vr.note_id = notes.id AND vr.file_path = notes.audio_file_path)`}`,
        [noteId, userId, filePath],
    ));
    if (!fileLeft && (result?.changes ?? 0) > 0) await repairUnlinkedNoteAudio(userId);
};

/**
 * The recording deleted here had already been replaced on the server by another
 * device's: the note takes that one (the audio pass downloads it). A recording
 * of this phone that had moved into the deleted one's place stays one of the
 * note's recordings; a file no recording plays is never let go
 * (`expectFilePath`: the note's file as the caller read it).
 */
export const takeReplacedNoteAudio = async (
    userId: string,
    noteId: string,
    objectId: string,
    expectFilePath: string,
    audio: { size: number | null; duration: number | null },
): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !userId) return false;
    const result = await withDbRetry('take replaced audio', (database) => database.runAsync(
        `UPDATE notes SET audio_delete_object_id = NULL, audio_object_id = NULL, audio_file_path = NULL,
                has_audio = 1, audio_remote = 1, audio_synced = 0, audio_sha256 = NULL, audio_too_large = 0,
                audio_local_size = NULL, audio_server_size = ?, audio_duration = COALESCE(?, audio_duration)
          WHERE id = ? AND user_id = ? AND audio_delete_object_id = ? AND COALESCE(deleted, 0) = 0
            AND COALESCE(audio_file_path, '') = ?
            AND (COALESCE(audio_file_path, '') = '' OR EXISTS (
                SELECT 1 FROM voice_recordings vr WHERE vr.note_id = notes.id AND vr.file_path = notes.audio_file_path))`,
        [audio.size, audio.duration, noteId, userId, objectId, expectFilePath],
    ));
    return (result?.changes ?? 0) > 0;
};

export const deleteNoteLocal = async (userId: string, id: string): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId || !id) return;
    if (Platform.OS === 'web') {
        let notes = getWebStore(userId);
        const toDeleteIds = new Set([id]);
        notes.forEach(n => { if (n.parent_id === id) toDeleteIds.add(n.id); });
        notes = notes.filter(n => !toDeleteIds.has(n.id));
        saveWebStore(userId, notes);
        return;
    }

    if (deletionGuardEnabled) return;

    try {
        await withDbRetry('soft delete note', async (database) => {
            await database.runAsync(
                'UPDATE notes SET deleted = 1, synced = 0, dirty = 1, updated_at = ? WHERE id = ? AND user_id = ?',
                [new Date().toISOString(), id, userId]
            );
            await database.runAsync('UPDATE note_improvements SET deleted = 1, synced = 0, dirty = 1 WHERE note_id = ? AND user_id = ?', [id, userId]);
        });
    } catch (e) {
        console.error('[DatabaseService] Failed to soft-delete note', e);
    }
};

export const hardDeleteNoteLocal = async (userId: string, id: string): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId || !id) return;
    if (Platform.OS === 'web') return;
    try {
        await withDbRetry('hard delete note', (database) => (
            database.runAsync('DELETE FROM notes WHERE id = ? AND user_id = ?', [id, userId])
        ));
    } catch (e) {
        console.error('[DatabaseService] Failed to hard-delete note', e);
    }
};

export const hardDeleteImprovementLocal = async (userId: string, id: string): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId || !id) return;
    if (Platform.OS === 'web') return;
    try {
        await withDbRetry('hard delete improvement', (database) => (
            database.runAsync('DELETE FROM note_improvements WHERE id = ? AND user_id = ?', [id, userId])
        ));
    } catch (e) {
        console.error('[DatabaseService] Failed to hard-delete improvement', e);
    }
};

const writeImprovementRow = async (
    userId: string,
    improvement: NoteImprovement,
    options: {
        /** Compare-and-set, as in saveNoteLocal: overwrite only a row whose updated_at is still this value. */
        expectedUpdatedAt?: string | null;
        /** Rethrow a failed write, as in saveNoteLocal. */
        throwOnError?: boolean;
    } = {},
): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || !improvement || !improvement.id) return false;
    const casStamp = options.expectedUpdatedAt === undefined ? undefined : options.expectedUpdatedAt ?? '';
    if (Platform.OS === 'web') {
        const notes = getWebStore(userId);
        const index = notes.findIndex(n => n.id === improvement.id);
        if (casStamp !== undefined && index >= 0 && (notes[index].updated_at ?? '') !== casStamp) return false;
        const childNote: Note = {
            ...improvement,
            parent_id: improvement.note_id,
            encrypted_title: improvement.encrypted_title || undefined,
            title: improvement.title || undefined,
            is_active: !!improvement.is_active,
            privacy: 'normal',
            storage_scope: 'sync',
        } as any;
        const safeChild = { ...childNote };
        delete (safeChild as any).content;
        if (index >= 0) { notes[index] = { ...notes[index], ...safeChild }; }
        else { notes.push(safeChild); }
        saveWebStore(userId, notes);
        return true;
    }

    try {
        const isDirty = improvement.dirty ? 1 : 0;
        const isDeleted = improvement.deleted ? 1 : 0;
        const isActive = improvement.is_active ? 1 : 0;
        const encryptedContent = await keptCiphertext(improvement.encrypted_content, improvement.content);
        const encryptedTitle = await keptCiphertext(improvement.encrypted_title, improvement.title);

        const result = await withDbRetry('save improvement', (database) => (
            database.runAsync(
                `INSERT INTO note_improvements (
                    id, note_id, user_id, encrypted_content, encrypted_title, content_nonce, label, option_id,
                    created_at, updated_at, synced, dirty, deleted, version, server_updated_at, is_active
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    note_id=excluded.note_id, user_id=excluded.user_id,
                    encrypted_content=excluded.encrypted_content, encrypted_title=excluded.encrypted_title,
                    content_nonce=excluded.content_nonce, label=excluded.label, option_id=excluded.option_id,
                    created_at=excluded.created_at, updated_at=excluded.updated_at, synced=excluded.synced,
                    dirty=excluded.dirty, deleted=excluded.deleted, version=excluded.version,
                    server_updated_at=excluded.server_updated_at, is_active=excluded.is_active
                ${casStamp !== undefined ? "WHERE COALESCE(note_improvements.updated_at, '') = ?" : ''}
                `,
                [
                    improvement.id, improvement.note_id, userId, encryptedContent, encryptedTitle || null,
                    improvement.content_nonce || null, improvement.label || null, improvement.option_id || null,
                    improvement.created_at || new Date().toISOString(), improvement.updated_at || new Date().toISOString(),
                    improvement.synced ?? 1, isDirty, isDeleted, improvement.version ?? 0, improvement.server_updated_at || null, isActive,
                    ...(casStamp !== undefined ? [casStamp] : []),
                ]
            )
        ));
        return casStamp === undefined || (result?.changes ?? 0) > 0;
    } catch (e) {
        console.error('[DatabaseService] Failed to save improvement', e);
        if (options.throwOnError) throw e;
        return false;
    }
};

/** Resolves to whether the version was stored (false: a failed write, or an edit that landed first). */
export const saveImprovementLocal = (...args: Parameters<typeof writeImprovementRow>): Promise<boolean> => trackedTextSave(writeImprovementRow(...args));

/**
 * Changes whenever anything in the database may have changed: rows written
 * through this connection (SQLite total_changes()), by another connection
 * (PRAGMA data_version) or a reopened connection. Taken before a read, an
 * equal stamp later means a new read would return the same rows. null when
 * it cannot be told (web, an error): read again then.
 */
export const localDataStamp = async (): Promise<string | null> => {
    if (Platform.OS === 'web') return null;
    try {
        return await withDbRetry('data stamp', async (database) => {
            const changes = await database.getFirstAsync<{ c: number }>('SELECT total_changes() AS c');
            const version = await database.getFirstAsync<{ data_version: number }>('PRAGMA data_version');
            if (changes?.c == null || version?.data_version == null) return null;
            return `${connectionsOpened}:${changes.c}:${version.data_version}`;
        });
    } catch {
        return null;
    }
};

export const getNotesLocal = async (userId: string): Promise<Note[]> => {
    userId = currentLocalOwner(userId);
    if (!userId) return [];
    if (Platform.OS === 'web') {
        const allNotes = getWebStore(userId);
        const processed = await Promise.all(allNotes.map(async (n): Promise<Note | null> => {
            try {
                return {
                    ...n,
                    title: n.encrypted_title ? await decryptByPrivacy(n.encrypted_title) : '',
                    content: await decryptByPrivacy(n.encrypted_content),
                    transcription: n.encrypted_transcription ? await decryptByPrivacy(n.encrypted_transcription) : undefined,
                };
            } catch { return null; }
        }));
        const valid = processed.filter((n): n is Note => n !== null);
        const parents = valid.filter(n => !n.parent_id);
        const children = valid.filter(n => !!n.parent_id);
        const childrenMap = new Map<string, Note[]>();
        children.forEach(c => { const list = childrenMap.get(c.parent_id!) ?? []; list.push(c); childrenMap.set(c.parent_id!, list); });
        return parents.map(p => ({ ...p, improvements: childrenMap.get(p.id) || [] }))
            .sort(compareByContentDateDesc);
    }

    try {
        return await readNotesNative(userId);
    } catch (e) {
        console.error('[DatabaseService] Failed to get notes', e);
        return [];
    }
};

/**
 * Rows that could not be decrypted on a read: `locked` while the key is not
 * loaded (comes back with it), `unreadable` for damaged or foreign ciphertext
 * (notes read as "[Encrypted]", versions left out).
 */
type ReadStats = { locked: number; unreadable: number };

/** The device database read behind getNotesLocal; throws when it cannot be read. */
const readNotesNative = async (userId: string, stats?: ReadStats): Promise<Note[]> => {
    const readStartedAt = Date.now();
    const { rawNotes, rawImprovements, allVoice } = await withDbRetry('get notes', async (database) => {
        const notes = await database.getAllAsync<any>('SELECT * FROM notes WHERE user_id = ? ORDER BY updated_at DESC', [userId]);
        const imps = await database.getAllAsync<any>('SELECT * FROM note_improvements WHERE user_id = ?', [userId]);
        const voice = await database.getAllAsync<StoredRecording>('SELECT vr.*, n.encrypted_content AS note_ciphertext, n.encrypted_title AS note_title_ciphertext, n.encrypted_transcription AS note_transcript_ciphertext FROM voice_recordings vr JOIN notes n ON n.id = vr.note_id AND n.user_id = vr.user_id WHERE vr.user_id = ?', [userId]);
        return { rawNotes: notes, rawImprovements: imps, allVoice: voice };
    });

    const { notes, native, cached } = await decodeNoteRows(userId, rawNotes, rawImprovements, allVoice, stats);
    if (!startupMarked('notes_read_first')) {
        startupMark('notes_read_first', `rows=${rawNotes.length} versions=${rawImprovements.length} voice=${allVoice.length} native=${native} ms=${Date.now() - readStartedAt}`);
    } else if (!startupMarked('notes_read_second')) {
        startupMark('notes_read_second', `rows=${rawNotes.length} native=${native} cached=${cached} ms=${Date.now() - readStartedAt}`);
    }
    return notes;
};

/** Decrypts and assembles note rows read from the database (a full read or a few by id). */
const decodeNoteRows = async (
    userId: string,
    rawNotes: any[],
    rawImprovements: any[],
    allVoice: StoredRecording[],
    stats?: ReadStats,
): Promise<{ notes: Note[]; native: number; cached: number }> => {
    const { decryptText, native, cached } = await batchDecryptor(userId, noteTexts(rawNotes, rawImprovements));
    const improvementsMap = await processImprovements(rawImprovements, false, stats, decryptText);
    const voiceMap = new Map<string, VoiceRecording[]>();
    (await decodeRecordings(allVoice)).forEach(v => { const list = voiceMap.get(v.note_id) ?? []; list.push(v); voiceMap.set(v.note_id, list); });
    const { notes, hasStuckE2EE } = await processNotes(rawNotes, improvementsMap, voiceMap, stats, decryptText);

    // If stuck E2EE notes were found in local mode, trigger an immediate
    // re-sync so the server provides the plaintext version without delay.
    if (hasStuckE2EE && resyncCallback) {
        resyncCallback();
    }
    return { notes, native, cached };
};

/** SQLite allows a limited number of bound parameters per statement. */
const ID_CHUNK = 400;
const chunksOf = <T>(items: T[]): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += ID_CHUNK) chunks.push(items.slice(i, i + ID_CHUNK));
    return chunks;
};

/**
 * The given notes in full (texts decrypted, versions and recordings attached),
 * as getNotesLocal would return them; only these rows are read and decrypted.
 * A sync pass reads the flags of every note (getNoteSyncMetaLocal) and only
 * the notes it sends or merges like this. Throws when the database cannot be
 * read. Ids not found are left out.
 */
export const getNotesByIdsLocal = async (userId: string, ids: Iterable<string>): Promise<Note[]> => {
    userId = currentLocalOwner(userId);
    const wanted = Array.from(new Set(ids)).filter(Boolean);
    if (!userId || wanted.length === 0) return [];
    if (Platform.OS === 'web') {
        const set = new Set(wanted);
        return (await getNotesLocal(userId)).filter((n) => set.has(n.id));
    }
    const { rawNotes, rawImprovements, allVoice } = await withDbRetry('get notes by id', async (database) => {
        const notes: any[] = [];
        const imps: any[] = [];
        const voice: StoredRecording[] = [];
        for (const chunk of chunksOf(wanted)) {
            const marks = chunk.map(() => '?').join(', ');
            notes.push(...await database.getAllAsync<any>(`SELECT * FROM notes WHERE user_id = ? AND id IN (${marks}) ORDER BY updated_at DESC`, [userId, ...chunk]));
            imps.push(...await database.getAllAsync<any>(`SELECT * FROM note_improvements WHERE user_id = ? AND note_id IN (${marks})`, [userId, ...chunk]));
            voice.push(...await database.getAllAsync<StoredRecording>(`SELECT vr.*, n.encrypted_content AS note_ciphertext, n.encrypted_title AS note_title_ciphertext, n.encrypted_transcription AS note_transcript_ciphertext FROM voice_recordings vr JOIN notes n ON n.id = vr.note_id AND n.user_id = vr.user_id WHERE vr.user_id = ? AND vr.note_id IN (${marks})`, [userId, ...chunk]));
        }
        return { rawNotes: notes, rawImprovements: imps, allVoice: voice };
    });
    return (await decodeNoteRows(userId, rawNotes, rawImprovements, allVoice)).notes;
};

/** The given versions in full, deleted ones included, like getAllImprovementsLocal. */
export const getImprovementsByIdsLocal = async (userId: string, ids: Iterable<string>): Promise<NoteImprovement[]> => {
    userId = currentLocalOwner(userId);
    const wanted = Array.from(new Set(ids)).filter(Boolean);
    if (!userId || wanted.length === 0) return [];
    if (Platform.OS === 'web') {
        const set = new Set(wanted);
        return (await getAllImprovementsLocal(userId)).filter((imp) => set.has(imp.id));
    }
    const raw = await withDbRetry('get improvements by id', async (database) => {
        const rows: any[] = [];
        for (const chunk of chunksOf(wanted)) {
            const marks = chunk.map(() => '?').join(', ');
            rows.push(...await database.getAllAsync<any>(`SELECT * FROM note_improvements WHERE user_id = ? AND id IN (${marks})`, [userId, ...chunk]));
        }
        return rows;
    });
    const { decryptText } = await batchDecryptor(userId, noteTexts([], raw));
    const map = await processImprovements(raw, true, undefined, decryptText);
    return Array.from(map.values()).flat();
};

const NOTE_META_COLUMNS = [
    'id', 'user_id', 'created_at', 'updated_at', 'content_updated_at', 'audio_file_path', 'audio_duration',
    'has_audio', 'synced', 'dirty', 'deleted', 'is_active', 'is_pinned', 'storage_scope', 'reset_archived',
    'privacy', 'pending_server_delete', 'version', 'is_protected', 'audio_synced', 'audio_remote', 'audio_sha256',
    'audio_too_large', 'audio_local_size', 'audio_server_size', 'audio_object_id', 'audio_delete_object_id',
].join(', ');

/** The flags as processNotes normalises them, so decisions match a full read. */
const noteMetaOf = (n: any): NoteSyncMeta => ({
    id: n.id,
    user_id: n.user_id,
    created_at: n.created_at ?? undefined,
    updated_at: n.updated_at ?? undefined,
    content_updated_at: n.content_updated_at ?? null,
    audio_file_path: n.audio_file_path ?? undefined,
    audio_duration: n.audio_duration ?? undefined,
    has_audio: !!n.has_audio,
    audio_synced: n.audio_synced ?? 0,
    audio_remote: n.audio_remote ?? 0,
    audio_sha256: n.audio_sha256 ?? null,
    audio_too_large: n.audio_too_large ?? 0,
    audio_local_size: n.audio_local_size ?? null,
    audio_server_size: n.audio_server_size ?? null,
    audio_object_id: n.audio_object_id ?? null,
    audio_delete_object_id: n.audio_delete_object_id ?? null,
    synced: n.synced ?? 1,
    dirty: !!n.dirty,
    deleted: !!n.deleted,
    pending_delete: !!n.deleted || !!n.pending_delete,
    pending_server_delete: !!n.pending_server_delete,
    is_active: n.is_active,
    is_pinned: !!n.is_pinned,
    is_protected: !!n.is_protected,
    storage_scope: normalizeStorageScope(n.storage_scope),
    reset_archived: !!n.reset_archived,
    privacy: normalizePrivacy(n.privacy),
    version: n.version ?? 0,
});

/**
 * Sync flags of every note of the owner, without reading or decrypting the
 * texts: enough to count unsent changes, to compare with the server and to
 * find recordings to transfer. [] when the database cannot be read, like
 * getNotesLocal; with throwOnError that is not taken for "no notes" (before
 * something is deleted for good).
 */
export const getNoteSyncMetaLocal = async (userId: string, throwOnError = false): Promise<NoteSyncMeta[]> => {
    userId = currentLocalOwner(userId);
    if (!userId) return [];
    if (Platform.OS === 'web') {
        return getWebStore(userId).filter((n) => !n.parent_id).map(noteMetaOf);
    }
    try {
        const rows = await withDbRetry('get note sync flags', (database) => (
            database.getAllAsync<any>(`SELECT ${NOTE_META_COLUMNS} FROM notes WHERE user_id = ?`, [userId])
        ));
        return rows.map(noteMetaOf);
    } catch (e) {
        console.error('[DatabaseService] Failed to read note sync flags', e);
        if (throwOnError) throw e;
        return [];
    }
};

/** The same flags of one note, as stored right now; null when it is gone or cannot be read. */
export const getNoteSyncMetaByIdLocal = async (userId: string, noteId: string): Promise<NoteSyncMeta | null> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return null;
    try {
        const row = await withDbRetry('get one note sync flags', (database) => (
            database.getFirstAsync<any>(`SELECT ${NOTE_META_COLUMNS} FROM notes WHERE id = ? AND user_id = ?`, [noteId, userId])
        ));
        return row ? noteMetaOf(row) : null;
    } catch (e) {
        console.error('[DatabaseService] Failed to read note sync flags', e);
        return null;
    }
};

/** Sync flags of every version of the owner (deleted ones included), without the texts. throwOnError as above. */
export const getImprovementSyncMetaLocal = async (userId: string, throwOnError = false): Promise<ImprovementSyncMeta[]> => {
    userId = currentLocalOwner(userId);
    if (!userId) return [];
    const metaOf = (imp: any): ImprovementSyncMeta => ({
        id: imp.id,
        note_id: imp.note_id ?? imp.parent_id,
        updated_at: imp.updated_at ?? undefined,
        version: imp.version ?? 0,
        synced: imp.synced ?? 1,
        dirty: !!imp.dirty,
        deleted: !!imp.deleted,
        is_active: imp.is_active,
    });
    if (Platform.OS === 'web') {
        return getWebStore(userId).filter((n) => n.parent_id).map(metaOf);
    }
    try {
        const rows = await withDbRetry('get version sync flags', (database) => (
            database.getAllAsync<any>(
                'SELECT id, note_id, updated_at, version, synced, dirty, deleted, is_active FROM note_improvements WHERE user_id = ?',
                [userId],
            )
        ));
        return rows.map(metaOf);
    } catch (e) {
        console.error('[DatabaseService] Failed to read version sync flags', e);
        if (throwOnError) throw e;
        return [];
    }
};

/**
 * Which of these note and version ids anything on this phone still names, in
 * whatever state and for whichever account: a note (unsent, protected, on this
 * phone only, deleted but not yet on the server, unreadable), a version or
 * recording of it, or the trash (`trashed`). Rows are matched by id, never read
 * or decrypted, and a failed read throws: unknown must not pass for "gone".
 */
export const findIdsKeptHere = async (ids: string[]): Promise<{ kept: Set<string>; trashed: Set<string> }> => {
    const kept = new Set<string>();
    const trashed = new Set<string>();
    if (Platform.OS === 'web') return { kept: new Set(ids), trashed };
    for (const chunk of chunksOf(Array.from(new Set(ids)))) {
        const marks = chunk.map(() => '?').join(', ');
        const rows = await withDbRetry('find notes kept here', (database) => database.getAllAsync<{ id: string; place: string }>(
            `SELECT id, 'note' AS place FROM notes WHERE id IN (${marks})
             UNION SELECT id, 'note' AS place FROM note_improvements WHERE id IN (${marks})
             UNION SELECT note_id AS id, 'note' AS place FROM note_improvements WHERE note_id IN (${marks})
             UNION SELECT note_id AS id, 'note' AS place FROM voice_recordings WHERE note_id IN (${marks})
             UNION SELECT id, 'trash' AS place FROM trash WHERE id IN (${marks})`,
            [...chunk, ...chunk, ...chunk, ...chunk, ...chunk],
        ));
        for (const row of rows) (row.place === 'trash' ? trashed : kept).add(row.id);
    }
    return { kept, trashed };
};

/**
 * Notes as stored, with how many rows could not be read on this read; throws
 * when the database itself cannot be read (getNotesLocal returns [] then,
 * which would look like "no notes"). Home-screen widgets use it to tell a
 * real empty list from one that is only incomplete for now.
 */
export const readNotesChecked = async (userId: string): Promise<{ notes: Note[] } & ReadStats> => {
    userId = currentLocalOwner(userId);
    if (!userId) return { notes: [], locked: 0, unreadable: 0 };
    if (Platform.OS === 'web') return { notes: await getNotesLocal(userId), locked: 0, unreadable: 0 };
    const stats: ReadStats = { locked: 0, unreadable: 0 };
    const notes = await readNotesNative(userId, stats);
    return { notes, ...stats };
};

export const getAllImprovementsLocal = async (userId: string): Promise<NoteImprovement[]> => {
    userId = currentLocalOwner(userId);
    if (!userId) return [];
    if (Platform.OS === 'web') {
        const allNotes = getWebStore(userId);
        return allNotes.filter(n => n.parent_id) as any[];
    }
    try {
        const raw = await withDbRetry('get improvements', (database) => (
            database.getAllAsync<any>('SELECT * FROM note_improvements WHERE user_id = ?', [userId])
        ));
        const map = await processImprovements(raw, true);
        return Array.from(map.values()).flat();
    } catch (e) {
        console.error('[DatabaseService] Failed to fetch improvements', e);
        return [];
    }
};

const processImprovements = async (
    rawImprovements: any[],
    includeDeleted: boolean = false,
    stats?: ReadStats,
    decryptText: TextDecryptor = decryptByPrivacy,
): Promise<Map<string, NoteImprovement[]>> => {
    const grouped = new Map<string, NoteImprovement[]>();
    for (const imp of rawImprovements) {
        try {
            const content = await decryptText(imp.encrypted_content);
            const title = imp.encrypted_title ? await decryptText(imp.encrypted_title) : '';
            const improvement: NoteImprovement = {
                ...imp, title, content,
                deleted: !!imp.deleted, dirty: !!imp.dirty, synced: imp.synced ?? 1,
            };
            if (improvement.deleted && !includeDeleted) continue;
            const list = grouped.get(improvement.note_id) ?? [];
            list.push(improvement);
            grouped.set(improvement.note_id, list);
        } catch (e: any) {
            const keyMissing = e?.message === 'E2EE locked' || e?.message === 'Master key missing';
            if (stats && !(imp.deleted && !includeDeleted)) stats[keyMissing ? 'locked' : 'unreadable']++;
            // Expected until the master key is restored; the list re-reads
            // local data once it is (see subscribeMasterKey in useNotes).
            if (keyMissing) continue;
            console.error(`[DatabaseService] Failed to decrypt improvement ${imp.id}`, e);
        }
    }
    return grouped;
};

const processNotes = async (
    rawNotes: any[],
    improvements: Map<string, NoteImprovement[]>,
    voiceRecordings: Map<string, VoiceRecording[]>,
    stats?: ReadStats,
    decryptText: TextDecryptor = decryptByPrivacy,
): Promise<{ notes: Note[]; hasStuckE2EE: boolean }> => {
    let hasStuckE2EE = false;
    const notes = await Promise.all(rawNotes.map(async (n): Promise<Note | null> => {
        const baseNote = {
            ...n,
            has_audio: !!n.has_audio,
            is_pinned: !!n.is_pinned,
            is_protected: !!n.is_protected,
            synced: n.synced ?? 1,
            dirty: !!n.dirty,
            deleted: !!n.deleted,
            version: n.version ?? 0,
            pending_delete: !!n.deleted || !!n.pending_delete,
            storage_scope: normalizeStorageScope(n.storage_scope),
            reset_archived: !!n.reset_archived,
            privacy: normalizePrivacy(n.privacy),
            improvements: improvements.get(n.id) || [],
            voice_files: voiceRecordings.get(n.id) || [],
        };

        try {
            const [title, content, transcription] = await Promise.all([
                n.encrypted_title ? decryptText(n.encrypted_title) : Promise.resolve(''),
                decryptText(n.encrypted_content),
                n.encrypted_transcription ? decryptText(n.encrypted_transcription) : Promise.resolve(undefined)
            ]);
            return { ...baseNote, title, content, transcription };
        } catch (e: any) {
            const isLocked = e?.message === 'E2EE locked' || e?.message === 'Master key missing';
            if (stats && !n.deleted && !n.pending_delete) stats[isLocked ? 'locked' : 'unreadable']++;
            const currentMode = getCryptoMode();
            const masterKeyAvailable = hasMasterKey();

            // Case 1: local mode but note has master-key prefix (incomplete migration).
            // Mark dirty so it gets fetched fresh from server on next sync.
            if (isLocked && currentMode === 'local' && !masterKeyAvailable) {
                const rawContent = n.encrypted_content || '';
                if (isMasterCiphertext(rawContent)) {
                    console.warn(`[processNotes] Note ${n.id} has E2EE prefix in local mode — marking dirty for re-sync`);
                    hasStuckE2EE = true;
                    void withDbRetry(`mark note ${n.id} dirty`, (database) =>
                        database.runAsync('UPDATE notes SET dirty = 1, synced = 0 WHERE id = ?', [n.id])
                    ).catch(() => {});
                    return { ...baseNote, title: '', content: '', transcription: undefined, locked: true };
                }
            }

            // Case 2: E2EE locked (user hasn't entered passphrase yet)
            if (isLocked && currentMode === 'e2ee') {
                return { ...baseNote, title: '', content: '', transcription: undefined, locked: true } as any;
            }

            // Case 3: Genuine decryption error (corrupted data)
            const message = (e?.message || '').toLowerCase();
            const isExpected = 
                message.includes('invalid tag') || 
                message.includes('ghash tag') ||
                message.includes('invalid ciphertext');

            if (!isExpected) {
                console.error(`[processNotes] Failed to decrypt note ${n.id}:`, e);
            }
            return {
                ...baseNote,
                title: '[Encrypted]',
                content: '[Encrypted]',
                transcription: n.encrypted_transcription ? '[Encrypted]' : undefined,
            } as any;
        }
    }));
    const sorted = (notes.filter(n => n !== null) as Note[]).sort(compareByContentDateDesc);
    return { notes: sorted, hasStuckE2EE };
};

export const getNoteById = async (userId: string, id: string): Promise<Note | null> => {
    userId = currentLocalOwner(userId);
    const found = await readNoteById(userId, id);
    if (found || Platform.OS === 'web') return found;
    // A write that began under a provisional id can land there just after the
    // guest adopted it: move it now instead of answering "Note not found".
    for (const alias of localOwnerAliases(userId)) {
        if (!(await countNotesById(alias, id))) continue;
        await migrateGuestData(alias, userId);
        return readNoteById(userId, id);
    }
    return null;
};

const countNotesById = async (userId: string, id: string): Promise<number> => {
    try {
        const rows = await withDbRetry('find note owner', (database) => database.getAllAsync<{ id: string }>(
            'SELECT id FROM notes WHERE id = ? AND user_id = ?', [id, userId],
        ));
        return rows.length;
    } catch { return 0; }
};

const readNoteById = async (userId: string, id: string): Promise<Note | null> => {
    if (Platform.OS === 'web') {
        const allNotes = await getNotesLocal(userId);
        return allNotes.find(n => n.id === id) || null;
    }
    try {
        const { rawNote, rawImprovements, voiceRecordings } = await withDbRetry('get note by id', async (database) => {
            const note = await database.getFirstAsync<any>('SELECT * FROM notes WHERE id = ? AND user_id = ?', [id, userId]);
            if (!note) return { rawNote: null, rawImprovements: [], voiceRecordings: [] };
            const imps = await database.getAllAsync<any>('SELECT * FROM note_improvements WHERE note_id = ?', [id]);
            const voice = await database.getAllAsync<StoredRecording>('SELECT vr.*, n.encrypted_content AS note_ciphertext, n.encrypted_title AS note_title_ciphertext, n.encrypted_transcription AS note_transcript_ciphertext FROM voice_recordings vr JOIN notes n ON n.id = vr.note_id AND n.user_id = vr.user_id WHERE vr.note_id = ? AND vr.user_id = ?', [id, userId]);
            return { rawNote: note, rawImprovements: imps, voiceRecordings: voice };
        });
        if (!rawNote) return null;
        // Every save reads the note: texts the list has already read are not
        // decrypted again (a drawing or a few long versions are megabytes).
        const { decryptText } = await batchDecryptor(userId, noteTexts([rawNote], rawImprovements));
        const impsMap = await processImprovements(rawImprovements, false, undefined, decryptText);
        const voiceMap = new Map([[id, await decodeRecordings(voiceRecordings)]]);
        const processed = await processNotes([rawNote], impsMap, voiceMap, undefined, decryptText);
        return processed.notes[0] || null;
    } catch (e) { return null; }
};

/** Notes whose current contents cannot be recovered by signing in again.
 * Read metadata directly: locked ciphertext must still count, and disabling
 * sync does not make unsent changes or local-only notes safe to erase.
 */
export const getSignOutDataAtRiskCount = async (userId: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId) return 0;
    if (Platform.OS === 'web') {
        return getWebStore(userId).filter((note) => !note.deleted && !note.pending_delete && (
            note.storage_scope === 'local_only' || note.dirty || !note.synced
            || (note.has_audio && note.audio_file_path && !note.audio_synced)
        )).length;
    }
    const rows = await withDbRetry('count notes at risk on sign out', (database) => database.getAllAsync<{ count: number }>(
        `SELECT COUNT(*) AS count FROM notes n
         WHERE n.user_id = ? AND COALESCE(n.deleted, 0) = 0 AND (
             n.storage_scope = 'local_only'
             OR COALESCE(n.dirty, 0) = 1 OR COALESCE(n.synced, 0) = 0
             OR (n.has_audio = 1 AND n.audio_file_path IS NOT NULL AND n.audio_file_path != '' AND COALESCE(n.audio_synced, 0) = 0)
             OR EXISTS (
                 SELECT 1 FROM note_improvements i
                 WHERE i.note_id = n.id AND i.user_id = n.user_id
                   AND (i.dirty = 1 OR COALESCE(i.synced, 0) = 0)
             )
         )`,
        [userId],
    ));
    return rows[0]?.count ?? 0;
};

export const wipeLocalDatabase = async (userId?: string): Promise<void> => {
    if (Platform.OS === 'web') {
        if (userId) {
            localStorage.removeItem(getStorageKey(userId));
            await clearPendingTranscriptions(userId);
            return;
        }
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key?.startsWith(STORAGE_KEY_PREFIX)) localStorage.removeItem(key);
        }
        await clearPendingTranscriptions();
        return;
    }
    const scope = userId ? ' WHERE user_id = ?' : '';
    const params = userId ? [userId] : [];
    let voiceIds: string[] = [];
    try {
        const audioPaths = await withDbRetry('wipe (collect)', async (database) => {
            const notes = await database.getAllAsync<{ audio_file_path: string | null }>(`SELECT audio_file_path FROM notes${scope}`, params);
            const voice = await database.getAllAsync<{ id: string; file_path: string }>(`SELECT id, file_path FROM voice_recordings${scope}`, params);
            voiceIds = voice.map((r) => r.id);
            // Trashed notes keep their recordings on disk: erase those too.
            const trashRows = await database.getAllAsync<{ payload: string }>(`SELECT payload FROM trash${scope}`, params);
            const trashPaths: Array<string | null | undefined> = [];
            for (const row of trashRows) {
                try {
                    const entry = JSON.parse(await decrypt(row.payload)) as TrashEntry;
                    trashPaths.push(...trashAudioPaths(entry));
                } catch {
                    // Unreadable with the current key; its row is removed below.
                }
            }
            return [...notes.map(r => r.audio_file_path), ...voice.map(r => r.file_path), ...trashPaths];
        });
        await purgeAudioFiles(audioPaths, 'wipe');
        await withDbRetry('wipe (delete)', async (database) => {
            await database.runAsync(`DELETE FROM trash${scope}`, params);
            await database.runAsync(`DELETE FROM voice_recordings${scope}`, params);
            await database.runAsync(`DELETE FROM note_improvements${scope}`, params);
            await database.runAsync(`DELETE FROM notes${scope}`, params);
        });
        const pendingParts = await clearPendingTranscriptions(userId);
        for (const path of pendingParts) await AudioService.deleteAudioFile(path).catch(() => undefined);
        // Text of meetings still waiting for some parts.
        await clearMeetingPartials(userId ? voiceIds : undefined).catch(() => undefined);
        // The data is gone; what else lies around must not fail the sign-out.
        await eraseLeftoverFiles(userId).catch((error) => console.warn('[DatabaseService] Could not erase leftover files', error));
    } catch (e) { throw e; }
};

/**
 * After a wipe: decrypted temporary copies, shared files still on their way
 * into a note, and stored recordings no row names. Those come from a trash
 * entry that no longer decrypts (its file is only named inside it) or from a
 * process killed between writing the file and the row that names it. While
 * another account still has data here, stored recordings stay: its texts or
 * its locked trash may name them.
 */
const eraseLeftoverFiles = async (userId?: string): Promise<void> => {
    const owners = userId ? [userId, currentLocalOwner(userId), ...localOwnerAliases(userId)] : undefined;
    // Unfinished drawings of this account go with its notes.
    await inkCleanup().then((ink) => ink.eraseInkRecovery(owners)).catch((error) => console.warn('[DatabaseService] Could not erase drawing checkpoints', error));
    const intakes = await eraseIntakes(owners);
    const others = await withDbRetry('wipe (other accounts)', (database) => database.getFirstAsync<{ found: number }>(
        `SELECT 1 AS found FROM notes UNION ALL SELECT 1 AS found FROM voice_recordings
         UNION ALL SELECT 1 AS found FROM trash LIMIT 1`,
    ));
    await AudioService.eraseLeftovers({
        storedRecordings: !others && intakes.length === 0,
        keepIncoming: new Set(intakes.map((entry) => fileNameOf(entry.sourceUri))),
    });
};

/**
 * Preserve readable notes from an older, remotely reset encrypted vault.
 * They become an explicitly local-only archive and therefore cannot be
 * uploaded by normal sync, even if the user later enables the sync toggle.
 */
export const archiveSyncedNotesAfterReset = async (userId: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId) return 0;
    if (Platform.OS === 'web') {
        const notes = getWebStore(userId);
        let archived = 0;
        const retained = notes.flatMap((note) => {
            if (normalizeStorageScope(note.storage_scope) !== 'sync') return [note];
            if (note.deleted || note.pending_delete) return [];
            archived += 1;
            return [{
                ...note,
                storage_scope: 'local_only' as const,
                reset_archived: true,
                dirty: false,
                synced: 0,
                pending_server_delete: false,
            }];
        });
        saveWebStore(userId, retained);
        return archived;
    }

    return await withDbRetry('archive reset vault', async (database) => {
        // User-deleted rows are not useful recovery material and must not be
        // turned back into visible notes by the archive operation.
        await database.runAsync(
            "DELETE FROM notes WHERE user_id = ? AND (storage_scope IS NULL OR storage_scope = 'sync') AND deleted = 1",
            [userId],
        );
        const result = await database.runAsync(
            `UPDATE notes
             SET storage_scope = 'local_only', reset_archived = 1,
                 dirty = 0, synced = 0, pending_server_delete = 0
             WHERE user_id = ?
               AND (storage_scope IS NULL OR storage_scope = 'sync')
               AND deleted = 0`,
            [userId],
        );
        await database.runAsync(
            `UPDATE note_improvements
             SET dirty = 0, synced = 0
             WHERE user_id = ?
               AND note_id IN (
                   SELECT id FROM notes WHERE user_id = ? AND reset_archived = 1
               )`,
            [userId, userId],
        );
        return result.changes;
    });
};

/** Promote only the reset archive back into sync after explicit consent. */
export const promoteResetArchiveToSync = async (userId: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId) return 0;
    if (Platform.OS === 'web') {
        let promoted = 0;
        const notes = getWebStore(userId).map((note) => {
            if (!note.reset_archived) return note;
            promoted += 1;
            return {
                ...note,
                storage_scope: 'sync' as const,
                reset_archived: false,
                dirty: true,
                synced: 0,
            };
        });
        saveWebStore(userId, notes);
        return promoted;
    }

    return await withDbRetry('promote reset archive', async (database) => {
        await database.runAsync(
            `UPDATE note_improvements
             SET dirty = 1, synced = 0
             WHERE user_id = ?
               AND note_id IN (
                   SELECT id FROM notes WHERE user_id = ? AND reset_archived = 1
               )`,
            [userId, userId],
        );
        // The reset erased the server's audio: these files are the only copies.
        // With audio_remote left set the upload was skipped as "the same bytes
        // are already on the server", and the recording never reached it again.
        const result = await database.runAsync(
            `UPDATE notes
             SET storage_scope = 'sync', reset_archived = 0,
                 dirty = 1, synced = 0, audio_synced = 0, audio_remote = 0,
                 audio_local_size = NULL, audio_server_size = NULL,
                 audio_object_id = NULL, audio_delete_object_id = NULL
             WHERE user_id = ? AND reset_archived = 1`,
            [userId],
        );
        return result.changes;
    });
};

/** Keep recovered rows local permanently and dismiss the recovery marker. */
export const finalizeResetArchiveAsLocal = async (userId: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId) return 0;
    if (Platform.OS === 'web') {
        let finalized = 0;
        const notes = getWebStore(userId).map((note) => {
            if (!note.reset_archived) return note;
            finalized += 1;
            return { ...note, reset_archived: false, storage_scope: 'local_only' as const };
        });
        saveWebStore(userId, notes);
        return finalized;
    }
    return await withDbRetry('finalize reset archive', async (database) => {
        const result = await database.runAsync(
            `UPDATE notes SET reset_archived = 0
             WHERE user_id = ? AND reset_archived = 1`,
            [userId],
        );
        return result.changes;
    });
};

/**
 * Encrypted vault reset: delete the synced copy of one account. Kept: local-only
 * notes, and notes written here that never reached the server (no other copy
 * exists) when they can be read: under the device key, or under the master key
 * too with `keyAvailable` (decryptAndRescueAllNotes moves those next).
 */
export const purgeSyncedNotesForUser = async (
    userId: string,
    { keyAvailable = false }: { keyAvailable?: boolean } = {},
): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId) return 0;
    if (Platform.OS === 'web') {
        const notes = getWebStore(userId);
        const retained = notes.filter((note) => (
            normalizeStorageScope(note.storage_scope) === 'local_only'
            || (!note.version && (note.dirty || !note.synced) && !note.deleted
                && (keyAvailable || !hasMasterText(note)))
        ));
        saveWebStore(userId, retained);
        return notes.length - retained.length;
    }

    const purged = (table = '') => `(
        COALESCE(${table}storage_scope, 'sync') = 'sync'
        AND NOT (
            COALESCE(${table}version, 0) = 0
            AND (COALESCE(${table}dirty, 0) = 1 OR COALESCE(${table}synced, 0) = 0)
            AND COALESCE(${table}deleted, 0) = 0
            ${keyAvailable ? '' : `AND NOT COALESCE(${noteTextUnderMasterKeySql(table)}, 0)`}
        )
    )`;
    return purgeNotesWhere(userId, purged, 'encrypted vault reset');
};

const hasMasterText = (note: Note): boolean => (
    [note.encrypted_title, note.encrypted_content, note.encrypted_transcription]
        .some((value) => typeof value === 'string' && isMasterCiphertext(value))
);

/** Deletes the notes a condition names, with their recording files (`table`: 'n.' in a join). */
const purgeNotesWhere = async (userId: string, condition: (table?: string) => string, reason: string): Promise<number> => {
    const audioPaths = await withDbRetry(`${reason} (collect)`, async (database) => {
        const noteAudio = await database.getAllAsync<{ audio_file_path: string | null }>(
            `SELECT audio_file_path FROM notes
             WHERE user_id = ? AND ${condition()}
               AND audio_file_path IS NOT NULL AND audio_file_path != ''`,
            [userId],
        );
        const voiceAudio = await database.getAllAsync<{ file_path: string }>(
            `SELECT vr.file_path FROM voice_recordings vr
             JOIN notes n ON n.id = vr.note_id AND n.user_id = vr.user_id
             WHERE n.user_id = ? AND ${condition('n.')}
               AND vr.file_path IS NOT NULL AND vr.file_path != ''`,
            [userId],
        );
        return [
            ...noteAudio.map((row) => row.audio_file_path),
            ...voiceAudio.map((row) => row.file_path),
        ];
    });
    await purgeAudioFiles(audioPaths, reason);

    return await withDbRetry(`${reason} (delete)`, async (database) => {
        const result = await database.runAsync(`DELETE FROM notes WHERE user_id = ? AND ${condition()}`, [userId]);
        return result.changes;
    });
};

/**
 * After purgeSyncedNotesForUser: remove what is still protected by a master key
 * that is no longer available (a forgotten passphrase) or cannot open it.
 * Keeping those rows would misleadingly show blank/locked notes after the key
 * bundle is erased. Notes under the device key are preserved, also when only
 * their title or transcript is lost: that part alone is cleared. With
 * `keyAvailable` what is left is damaged, and the note's recordings are not (the
 * key was there to move them): a note that has any stays, without the damaged text.
 */
export const purgeUnreadableNotesForUser = async (
    userId: string,
    { keyAvailable = false }: { keyAvailable?: boolean } = {},
): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId) return 0;
    if (Platform.OS === 'web') {
        const notes = getWebStore(userId);
        const retained = notes.filter((note) => !hasMasterText(note));
        saveWebStore(userId, retained);
        return notes.length - retained.length;
    }
    const purged = await purgeNotesWhere(userId, (table = '') => `(
        COALESCE(${noteTextUnderMasterKeySql(table)}, 0)
        ${keyAvailable ? `AND COALESCE(${table}audio_file_path, '') = ''
            AND ${table}id NOT IN (SELECT note_id FROM voice_recordings WHERE note_id IS NOT NULL)` : ''}
    )`, 'unreadable reset data');
    await withDbRetry('clear unreadable parts of kept notes', (database) => database.runAsync(
        `UPDATE notes SET
            encrypted_title = CASE WHEN ${underMasterKeySql('encrypted_title')} THEN '' ELSE encrypted_title END,
            encrypted_content = CASE WHEN ${underMasterKeySql('encrypted_content')} THEN '' ELSE encrypted_content END,
            encrypted_transcription = CASE WHEN ${underMasterKeySql('encrypted_transcription')} THEN NULL ELSE encrypted_transcription END
         WHERE user_id = ? AND ${noteUnderMasterKeySql()}`,
        [userId],
    ));
    return purged;
};

/** localAudioStale (syncSelection) in SQL. */
const STALE_AUDIO_SQL = `(COALESCE(audio_file_path, '') != '' AND COALESCE(audio_remote, 0) != 0
    AND audio_local_size >= 0 AND audio_server_size IS NOT NULL
    AND audio_local_size != audio_server_size)`;

/**
 * In saveNoteLocal's update: the note's file changes, the server has a copy of
 * the old one, and no recording of the note plays the old file any more.
 */
const AUDIO_TAKEN_OUT_SQL = `(excluded.audio_file_path IS NOT notes.audio_file_path AND notes.audio_object_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM voice_recordings vr WHERE vr.note_id = notes.id AND vr.file_path = notes.audio_file_path))`;

/** deletionAwaitsAudio (syncSelection) in SQL; whether the note syncs at all is the caller's. */
const TRASH_AWAITS_AUDIO_SQL = `(COALESCE(deleted, 0) = 1 AND has_audio = 1 AND COALESCE(audio_remote, 0) != 0
    AND COALESCE(pending_server_delete, 0) = 0 AND (COALESCE(audio_file_path, '') = '' OR ${STALE_AUDIO_SQL}))`;

/**
 * Whether a stored audio file is still a recording of this account: a voice
 * recording row or a note's own audio. The sync then keeps it on disk.
 */
export const isAudioFileReferenced = async (userId: string, filePath: string): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !filePath) return false;
    const name = filePath.split('/').pop() || filePath;
    const like = `%${name.replace(/[\\%_]/g, (c) => `\\${c}`)}`;
    const row = await withDbRetry('audio file referenced', (database) => (
        database.getFirstAsync<{ found: number }>(
            `SELECT 1 AS found FROM voice_recordings WHERE user_id = ? AND file_path LIKE ? ESCAPE '\\'
             UNION ALL SELECT 1 AS found FROM notes WHERE user_id = ? AND audio_file_path LIKE ? ESCAPE '\\'
             LIMIT 1`,
            [userId, like, userId, like],
        )
    ));
    return !!row;
};

/**
 * Whether a note that is not deleted still plays this file (`exceptNoteId`: not
 * as that note's own audio). A move to the trash or a restore that was cut
 * short leaves one file in two places, a note and the trash or two notes:
 * deleting it in one must not take it from the other.
 */
export const isAudioFileInUse = async (userId: string, filePath: string, exceptNoteId = ''): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !filePath) return false;
    const like = `%${(filePath.split('/').pop() || filePath).replace(/[\\%_]/g, (c) => `\\${c}`)}`;
    const row = await withDbRetry('audio file in use', (database) => database.getFirstAsync<{ found: number }>(
        `SELECT 1 AS found FROM voice_recordings vr JOIN notes n ON n.id = vr.note_id AND COALESCE(n.deleted, 0) = 0
          WHERE vr.user_id = ? AND vr.file_path LIKE ? ESCAPE '\\'
         UNION ALL SELECT 1 AS found FROM notes
          WHERE user_id = ? AND id != ? AND COALESCE(deleted, 0) = 0 AND audio_file_path LIKE ? ESCAPE '\\'
         LIMIT 1`,
        [userId, like, userId, exceptNoteId, like],
    ));
    return !!row;
};

/** Those of the files no note plays; one that could not be asked about is not among them. */
const unusedAudioFiles = async (userId: string, paths: Array<string | null | undefined>, exceptNoteId = ''): Promise<string[]> => {
    const unused: string[] = [];
    for (const path of getUniqueAudioPaths(paths)) {
        if (!await isAudioFileInUse(userId, path, exceptNoteId).catch(() => true)) unused.push(path);
    }
    return unused;
};

/** `keepAudio`: which recordings go up again was decided already (markAllLocalAudioForResync). */
export const markAllDirty = async (userId: string, { keepAudio = false } = {}): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId) return;
    if (Platform.OS === 'web') {
        const updated = getWebStore(userId).map(n => ({ ...n, dirty: normalizeStorageScope(n.storage_scope) === 'sync', synced: 0 }));
        saveWebStore(userId, updated);
        return;
    }
    try {
        await withDbRetry('mark dirty', async (database) => {
            // audio_synced is reset too: mark-all-dirty runs on encryption mode /
            // key-epoch transitions, after which every blob must be re-uploaded
            // under the new scheme. Except a synced copy another device has
            // since replaced (localAudioStale): uploading it would bring the
            // replaced recording back everywhere; it is downloaded again.
            // A synced copy from before the sizes were kept is marked as one
            // (AUDIO_COPY_UNMEASURED): once audio_synced is gone nothing else
            // tells it from a recording made here, and it is compared with the
            // server's before it goes up.
            await database.runAsync(keepAudio
                ? `UPDATE notes SET dirty = 1, synced = 0
                 WHERE user_id = ? AND (storage_scope IS NULL OR storage_scope = 'sync')`
                : `UPDATE notes SET dirty = 1, synced = 0,
                     audio_synced = CASE WHEN ${STALE_AUDIO_SQL} THEN audio_synced ELSE 0 END,
                     audio_local_size = CASE WHEN COALESCE(audio_file_path, '') != '' AND COALESCE(audio_synced, 0) != 0
                         THEN COALESCE(audio_local_size, ${AUDIO_COPY_UNMEASURED}) ELSE audio_local_size END
                 WHERE user_id = ? AND (storage_scope IS NULL OR storage_scope = 'sync')`,
                [userId],
            );
            await database.runAsync('UPDATE note_improvements SET dirty = 1, synced = 0 WHERE user_id = ?', [userId]);
        });
    } catch (e) {}
};

/**
 * The note's audio was downloaded again into a new file (utils/noteAudioLink):
 * its recording row follows, so the phrase player plays it. The rows are
 * updated in place; files are checked only when no row names the note's audio.
 */
const repointRecordingToNoteAudio = async (
    userId: string,
    rows: Array<StoredRecording & { note_audio_path?: string | null; note_audio_duration?: number | null }>,
): Promise<void> => {
    const notePath = (rows[0]?.note_audio_path || '').trim();
    if (!notePath || rows.some((row) => (row.file_path || '').trim() === notePath)) return;
    try {
        const paths = [notePath, ...rows.map((row) => (row.file_path || '').trim()).filter(Boolean)];
        const present = new Set<string>();
        for (const path of new Set(paths)) {
            if (await AudioService.getFileSize(path).catch(() => 0) > 0) present.add(path);
        }
        const row = recordingForNoteAudio(
            rows,
            { audio_file_path: notePath, audio_duration: rows[0].note_audio_duration },
            (path) => present.has(path),
        );
        if (!row) return;
        const previous = row.file_path ?? null;
        await withDbRetry('repoint voice audio', (database) => database.runAsync(
            'UPDATE voice_recordings SET file_path = ? WHERE id = ? AND user_id = ? AND file_path IS ?',
            [notePath, row.id, userId, previous],
        ));
        row.file_path = notePath;
        console.log(`[DatabaseService] Recording ${row.id} now plays the note's downloaded audio`);
    } catch (e) {
        console.warn('[DatabaseService] Failed to repoint recording audio', e);
    }
};

export const getVoiceRecordingsLocal = async (userId: string, noteId: string): Promise<VoiceRecording[]> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web') return [];
    try {
        const rows = await withDbRetry('get voice', (database) => (
            database.getAllAsync<StoredRecording & { note_audio_path?: string | null; note_audio_duration?: number | null }>('SELECT vr.*, n.encrypted_content AS note_ciphertext, n.encrypted_title AS note_title_ciphertext, n.encrypted_transcription AS note_transcript_ciphertext, n.audio_file_path AS note_audio_path, n.audio_duration AS note_audio_duration FROM voice_recordings vr JOIN notes n ON n.id = vr.note_id AND n.user_id = vr.user_id WHERE vr.note_id = ? AND vr.user_id = ? ORDER BY vr.created_at DESC', [noteId, userId])
        ));
        await repointRecordingToNoteAudio(userId, rows);
        return await decodeRecordings(rows.map(({ note_audio_path, note_audio_duration, ...row }) => row));
    } catch (e) { return []; }
};

/**
 * Whether the note holds any recording. Unlike getVoiceRecordingsLocal a failed
 * read answers true: it guards deleting a note as empty, and a note must never
 * be deleted with its audio because the database was busy.
 */
export const noteHasVoiceRecordings = async (userId: string, noteId: string): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web') return false;
    try {
        const row = await withDbRetry('count voice', (database) => (
            database.getFirstAsync<{ count: number }>('SELECT COUNT(*) AS count FROM voice_recordings WHERE note_id = ? AND user_id = ?', [noteId, userId])
        ));
        return (row?.count ?? 0) > 0;
    } catch {
        return true;
    }
};

/**
 * The note's has_audio as stored right now: audio synced from another phone has
 * no voice_recordings row. Null when it is not known (web, no such note, the
 * read failed): the caller keeps what it has and must not assume "no audio".
 */
export const getNoteAudioMark = async (userId: string, noteId: string): Promise<boolean | null> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web') return null;
    try {
        const row = await withDbRetry('note audio mark', (database) => (
            database.getFirstAsync<{ has_audio: number | null }>('SELECT has_audio FROM notes WHERE id = ? AND user_id = ?', [noteId, userId])
        ));
        return row ? !!row.has_audio : null;
    } catch {
        return null;
    }
};

/**
 * A local edit lost to another device's version in which the note got audio
 * this phone has not heard of: the retry must not carry has_audio=false, which
 * deletes that audio on the server. Only for a note with no audio of its own
 * here and never known to have any on the server (audio_remote stays set when
 * the person deletes synced audio, and that deletion must still go through).
 * No hash: audio_sha256 is the hash of the file on this phone, and there is
 * none yet (the download computes it). `size`: the audio's own bytes there
 * (syncSelection.serverAudioPlainSize), null when the server does not say.
 */
export const adoptServerNoteAudio = async (
    userId: string,
    noteId: string,
    audio: { size?: number | null; duration?: number | null },
): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !userId) return;
    await withDbRetry('adopt server audio', (database) => database.runAsync(
        `UPDATE notes SET has_audio = 1, audio_remote = 1, audio_synced = 0, audio_sha256 = NULL, audio_too_large = 0,
                audio_local_size = NULL, audio_server_size = ?, audio_duration = ?
          WHERE id = ? AND user_id = ? AND COALESCE(deleted, 0) = 0
            AND (audio_file_path IS NULL OR audio_file_path = '') AND COALESCE(audio_remote, 0) = 0`,
        [audio.size ?? null, audio.duration ?? 0, noteId, userId],
    ));
};

/** Recordings that play file `from` play `to` from now on (the same audio, stored again). Returns how many. */
export const repointRecordingFile = async (userId: string, from: string, to: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !from || !to) return 0;
    const result = await withDbRetry('repoint recording file', (database) => database.runAsync(
        'UPDATE voice_recordings SET file_path = ? WHERE user_id = ? AND file_path = ?',
        [to, userId, from],
    ));
    return result.changes;
};

/** The note (if any) whose own audio is this stored file: one created right before the app died. */
export const findNoteIdByAudioPath = async (userId: string, filePath: string): Promise<string | null> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web' || !filePath) return null;
    const row = await withDbRetry('note by audio', (database) => (
        database.getFirstAsync<{ id: string }>(
            `SELECT id FROM notes WHERE user_id = ? AND audio_file_path = ?
             UNION SELECT note_id AS id FROM voice_recordings WHERE user_id = ? AND file_path = ? LIMIT 1`,
            [userId, filePath, userId, filePath],
        )
    ));
    return row?.id ?? null;
};

export const saveVoiceRecordingLocal = async (userId: string, recording: VoiceRecording): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web') return;
    try {
        const transcript = recording.transcription ? await encryptForDevice(recording.transcription) : null;
        const timings = recording.transcription && recording.timings ? await encryptForDevice(recording.timings) : null;
        // A save without timings keeps earlier ones: they describe the same audio file.
        await withDbRetry('save voice', (database) => (
            database.runAsync(
                `INSERT INTO voice_recordings (id, note_id, user_id, file_path, duration, transcription, created_at, iso_code, timings)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, file_path=excluded.file_path, transcription=excluded.transcription, iso_code=excluded.iso_code, timings=COALESCE(excluded.timings, voice_recordings.timings)`,
                [recording.id, recording.note_id, currentLocalOwner(userId), recording.file_path, recording.duration, transcript, recording.created_at, recording.iso_code || null, timings]
            )
        ));
    } catch (e) { throw e; }
};

export const deleteVoiceRecordingLocal = async (
    userId: string,
    id: string,
    options: { keepFile?: boolean } = {},
): Promise<void> => {
    if (Platform.OS === 'web') return;
    try {
        const rows = await withDbRetry('delete voice', async (database) => {
            const found = await database.getAllAsync<{ file_path: string | null; note_id: string }>('SELECT file_path, note_id FROM voice_recordings WHERE id = ? AND user_id = ?', [id, userId]);
            await database.runAsync('DELETE FROM voice_recordings WHERE id = ? AND user_id = ?', [id, userId]);
            return found;
        });
        // The trash keeps the file until it is purged.
        if (!options.keepFile) {
            await purgeAudioFiles(await unusedAudioFiles(userId, rows.map((row) => row.file_path), rows[0]?.note_id), 'delete voice');
        }
    } catch (e) {}
};

/**
 * Rewrites locally stored improvement labels that are not step names (older app
 * versions put a content-derived title there). Local only: the server applies the
 * same rule, so nothing is marked dirty and no timestamps move. Idempotent.
 */
export const sanitizeLocalImprovementLabels = async (userId: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return 0;
    try {
        return await withDbRetry('sanitize improvement labels', async (database) => {
            const rows = await database.getAllAsync<{ id: string; label: string | null; option_id: string | null }>(
                'SELECT id, label, option_id FROM note_improvements WHERE user_id = ? AND label IS NOT NULL',
                [userId]
            );
            let changed = 0;
            for (const row of rows) {
                const next = sanitizeStepLabel(row.label, row.option_id) ?? null;
                if (next === row.label) continue;
                await database.runAsync('UPDATE note_improvements SET label = ? WHERE id = ? AND user_id = ?', [next, row.id, userId]);
                changed += 1;
            }
            return changed;
        });
    } catch (e) {
        console.warn('[DatabaseService] Failed to sanitize improvement labels', e);
        return 0;
    }
};

/**
 * Notes that kept the microphone mark but lost their own audio path (a recording
 * that came while the editor created the note: utils/noteAudioLink) get the path
 * and length of their latest recording still on this phone, marked for upload.
 * SQL only, nothing decrypted; no transcription, no minutes. Timestamps and the
 * text sync state stay as they are. Run before the notes are read into memory.
 */
export const repairUnlinkedNoteAudio = async (userId: string): Promise<number> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return 0;
    try {
        const rows = await withDbRetry('find unlinked audio', (database) => database.getAllAsync<{
            note_id: string; file_path: string | null; duration: number | null; created_at: string | null;
        }>(
            `SELECT vr.note_id, vr.file_path, vr.duration, vr.created_at
               FROM notes n JOIN voice_recordings vr ON vr.note_id = n.id AND vr.user_id = n.user_id
              WHERE n.user_id = ? AND n.has_audio = 1
                AND (n.audio_file_path IS NULL OR n.audio_file_path = '')
                AND COALESCE(n.audio_remote, 0) = 0
                AND COALESCE(n.deleted, 0) = 0 AND COALESCE(n.pending_server_delete, 0) = 0
                AND vr.file_path IS NOT NULL AND vr.file_path != ''`,
            [userId],
        ));
        if (rows.length === 0) return 0;
        const present = new Set<string>();
        for (const row of rows) {
            const path = row.file_path!;
            // 0 also for a missing file (and an empty one is no recording either).
            if (await AudioService.getFileSize(path).catch(() => 0) > 0) present.add(path);
        }
        const repairs = repairsForUnlinkedAudio(rows, (path) => present.has(path));
        for (const repair of repairs) {
            // The same conditions again: a save since the read wins.
            await withDbRetry('link note audio', (database) => database.runAsync(
                `UPDATE notes SET audio_file_path = ?, audio_duration = ?, audio_synced = 0, audio_sha256 = NULL, audio_too_large = 0, audio_local_size = NULL
                  WHERE id = ? AND user_id = ? AND has_audio = 1
                    AND (audio_file_path IS NULL OR audio_file_path = '') AND COALESCE(audio_remote, 0) = 0`,
                [repair.audio_file_path, repair.audio_duration, repair.noteId, userId],
            ));
        }
        if (repairs.length) console.log(`[DatabaseService] Linked audio back to ${repairs.length} note(s)`);
        return repairs.length;
    } catch (e) {
        console.warn('[DatabaseService] Failed to repair unlinked note audio', e);
        return 0;
    }
};

export const setActiveVariant = async (userId: string, parentNoteId: string, activeChildId: string | null): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (Platform.OS === 'web') {
        const notes = getWebStore(userId);
        const parent = notes.find(n => n.id === parentNoteId);
        if (!parent) return;
        if (activeChildId === null) {
            parent.is_active = true;
            notes.forEach(n => { if (n.parent_id === parentNoteId) n.is_active = false; });
        } else {
            parent.is_active = false;
            notes.forEach(n => { if (n.parent_id === parentNoteId) n.is_active = (n.id === activeChildId); });
        }
        saveWebStore(userId, notes);
        return;
    }
    try {
        await withDbTransaction('set active', async (database) => {
            const now = new Date().toISOString();
            await database.runAsync('UPDATE notes SET is_active = ?, dirty = 1, updated_at = ? WHERE id = ? AND user_id = ?', [activeChildId ? 0 : 1, now, parentNoteId, userId]);
            await database.runAsync('UPDATE note_improvements SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END, dirty = 1, updated_at = ? WHERE note_id = ? AND user_id = ?', [activeChildId, now, parentNoteId, userId]);
        });
    } catch (e) {
        console.warn('[DatabaseService] Failed to set the active version', e);
    }
};

/** Resolves to whether nothing is left behind under `fromUserId` (false: the move failed, try again). */
export const migrateGuestData = async (fromUserId: string, toUserId: string): Promise<boolean> => {
    if (!fromUserId || !toUserId || fromUserId === toUserId) return true;
    if (Platform.OS === 'web') {
        const guest = getWebStore(fromUserId);
        if (guest.length === 0) return true;
        const target = getWebStore(toUserId);
        const targetIds = new Set(target.map(n => n.id));
        const merged = [...target, ...guest.filter(n => !targetIds.has(n.id)).map(n => ({ ...n, dirty: normalizeStorageScope(n.storage_scope) === 'sync', synced: 0 }))];
        saveWebStore(toUserId, merged);
        localStorage.removeItem(getStorageKey(fromUserId));
        await movePendingTranscriptions(fromUserId, toUserId).catch((error) => console.warn('[DatabaseService] Notes moved, but recording retries need migration', error));
        return true;
    }
    try {
        await withDbTransaction('migrate', async (database) => {
            await database.runAsync("UPDATE notes SET user_id = ?, dirty = 1, synced = 0, audio_synced = 0, audio_remote = 0, audio_object_id = NULL, audio_delete_object_id = NULL WHERE user_id = ? AND (storage_scope IS NULL OR storage_scope = 'sync')", [toUserId, fromUserId]);
            await database.runAsync("UPDATE notes SET user_id = ? WHERE user_id = ? AND storage_scope = 'local_only'", [toUserId, fromUserId]);
            await database.runAsync("UPDATE note_improvements SET user_id = ?, dirty = 1, synced = 0 WHERE user_id = ?", [toUserId, fromUserId]);
            await database.runAsync("UPDATE voice_recordings SET user_id = ? WHERE user_id = ?", [toUserId, fromUserId]);
            await database.runAsync("UPDATE trash SET user_id = ? WHERE user_id = ?", [toUserId, fromUserId]);
        });
        await inkCleanup().then((ink) => ink.moveInkRecovery(fromUserId, toUserId)).catch((error) => console.warn('[DatabaseService] Notes moved, but a drawing checkpoint did not', error));
        await movePendingTranscriptions(fromUserId, toUserId).catch((error) => console.warn('[DatabaseService] Notes moved, but recording retries need migration', error));
        // Left with the guest, a reminder would ring for a note deleted or protected since.
        await reminders().then((service) => service.moveRemindersToAccount(fromUserId, toUserId)).catch((error) => console.warn('[DatabaseService] Notes moved, but their reminders did not', error));
        return true;
    } catch (e) {
        // The transaction rolled back: the guest's notes stay on the phone under the
        // guest id rather than half-moved. Surface it instead of hiding it.
        console.error('[Database] Moving guest notes into the account failed', e);
        return false;
    }
};

// ─── Trash ──────────────────────────────────────────────────────────────────

export const TRASH_RETENTION_DAYS = 30;

export interface TrashedRecording {
    /**
     * The recording's own id (absent in entries from older versions): it comes
     * back with it, so its transcription queue entry and Idempotency-Key still match.
     */
    id?: string;
    file_path: string;
    duration: number;
    transcription?: string;
    /** Phrase timings (see VoiceRecording.timings); the whole entry is encrypted. */
    timings?: string;
}

export interface TrashEntry {
    id: string;
    title: string;
    content: string;
    is_protected?: boolean;
    storage_scope?: string;
    privacy?: string;
    audio_file_path?: string | null;
    audio_duration?: number | null;
    recordings: TrashedRecording[];
    /** AI versions (meeting notes, rewrites), restored with the note. */
    improvements?: Array<{ title?: string; content: string; label?: string; option_id?: string; is_active?: boolean }>;
    /** The note's own dates, so a restored note goes back to its place in the list (absent in older entries). */
    created_at?: string;
    updated_at?: string;
    content_updated_at?: string;
    deleted_at: string;
}

const trashAudioPaths = (entry: TrashEntry): string[] => getUniqueAudioPaths([
    entry.audio_file_path,
    ...entry.recordings.map((recording) => recording.file_path),
]);

export const saveTrashEntry = (userId: string, entry: TrashEntry): Promise<void> => trackedTextSave(writeTrashRow(userId, entry));

const writeTrashRow = async (userId: string, entry: TrashEntry): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return;
    const payload = await encrypt(JSON.stringify(entry));
    await withDbRetry('save trash entry', (database) => database.runAsync(
        'INSERT OR REPLACE INTO trash (id, user_id, payload, deleted_at) VALUES (?, ?, ?, ?)',
        [entry.id, userId, payload, entry.deleted_at],
    ));
};

/** Newest first. Entries that no longer decrypt (e.g. after an encryption reset) are skipped. */
export const getTrashEntries = async (userId: string): Promise<TrashEntry[]> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return [];
    const rows = await withDbRetry('read trash', (database) => database.getAllAsync<{ payload: string }>(
        'SELECT payload FROM trash WHERE user_id = ? ORDER BY deleted_at DESC',
        [userId],
    ));
    // All in one native batch: one by one, hundreds of them took seconds.
    const plain = await decryptBatch(rows.map((row) => row.payload)).catch(() => new Map<string, string>());
    const entries: TrashEntry[] = [];
    for (const row of rows) {
        try {
            entries.push(JSON.parse(plain.get(row.payload) ?? await decrypt(row.payload)) as TrashEntry);
        } catch {
            // Unreadable with the current key: it will be purged when it expires.
        }
    }
    return entries;
};

const readTrashRow = (userId: string, id: string): Promise<{ payload: string } | null> => (
    withDbRetry('read trash entry', (database) => database.getFirstAsync<{ payload: string }>(
        'SELECT payload FROM trash WHERE id = ? AND user_id = ?', [id, userId],
    ))
);

/** Whether the trash still has the note: only then is its recording worth waiting for. */
export const isNoteInTrash = async (userId: string, id: string): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return false;
    return !!(await readTrashRow(userId, id));
};

/** The deletion of a trashed note no longer waits for its recording (syncSelection.deletionAwaitsAudio): it may go up. */
export const releaseTrashedNote = async (userId: string, id: string): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return;
    await withDbRetry('release trashed note', (database) => database.runAsync(
        'UPDATE notes SET has_audio = 0 WHERE id = ? AND user_id = ? AND deleted = 1', [id, userId],
    ));
};

/**
 * The recording a deleted note was waiting for has come: the trash entry takes
 * it as the note's audio, and in the same transaction the deletion may go up.
 * `stored` false: the note does not wait any more (restored, deleted for good),
 * and the file is the caller's to remove. `replaced`: the older copy the entry
 * had, when nothing plays it. Throws while the entry is locked (no key yet).
 */
export const storeTrashedNoteAudio = async (
    userId: string,
    id: string,
    audio: { path: string; duration: number | null },
): Promise<{ stored: boolean; replaced?: string }> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return { stored: false };
    const waiting = await withDbRetry('trashed note awaits audio', (database) => database.getFirstAsync<{ audio_file_path: string | null }>(
        `SELECT audio_file_path FROM notes WHERE id = ? AND user_id = ? AND ${TRASH_AWAITS_AUDIO_SQL}`, [id, userId],
    ));
    if (!waiting) return { stored: false };
    const stale = waiting.audio_file_path || '';
    const row = await readTrashRow(userId, id);
    let entry: TrashEntry | null = null;
    try {
        if (row) entry = JSON.parse(await decrypt(row.payload)) as TrashEntry;
    } catch (error) {
        if (getCryptoMode() === 'e2ee' && !hasMasterKey()) throw error;
    }
    // Gone, not readable with any key left here, or with audio of its own: nothing to wait for.
    if (!row || !entry || (entry.audio_file_path || '') !== stale) {
        await releaseTrashedNote(userId, id);
        return { stored: false };
    }
    const payload = await encrypt(JSON.stringify({
        ...entry, audio_file_path: audio.path, audio_duration: audio.duration ?? entry.audio_duration,
    }));
    let stored = false;
    await withDbTransaction('store trashed audio', async (database) => {
        stored = false;
        const released = await database.runAsync(
            `UPDATE notes SET has_audio = 0, audio_file_path = NULL, audio_duration = 0, audio_synced = 0, audio_sha256 = NULL,
                    audio_local_size = NULL, audio_object_id = NULL
              WHERE id = ? AND user_id = ? AND COALESCE(audio_file_path, '') = ? AND ${TRASH_AWAITS_AUDIO_SQL}`,
            [id, userId, stale],
        );
        if ((released?.changes ?? 0) === 0) return;
        const saved = await database.runAsync(
            'UPDATE trash SET payload = ? WHERE id = ? AND user_id = ? AND payload = ?', [payload, id, userId, row.payload],
        );
        if ((saved?.changes ?? 0) === 0) throw new Error('The trash entry changed');
        stored = true;
    });
    const replaced = stored && stale && !entry.recordings.some((recording) => recording.file_path === stale) ? stale : undefined;
    return { stored, replaced };
};

/** Whether the trashed note's deletion has not gone up, waiting for the recording: it can come back as itself. */
export const trashedNoteAwaitsAudio = async (userId: string, id: string): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return false;
    return !!(await withDbRetry('trashed note awaits audio', (database) => database.getFirstAsync<{ found: number }>(
        `SELECT 1 AS found FROM notes WHERE id = ? AND user_id = ? AND ${TRASH_AWAITS_AUDIO_SQL}`, [id, userId],
    )));
};

/**
 * Restores a note whose deletion never went up: the same note, with its
 * recording still on the server to be downloaded, leaves the trash. False:
 * the recording has come into the trash meanwhile, restore from there.
 */
export const reviveTrashedNote = async (userId: string, id: string): Promise<boolean> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return false;
    let revived = false;
    await withDbTransaction('revive trashed note', async (database) => {
        const result = await database.runAsync(
            `UPDATE notes SET deleted = 0, dirty = 1, synced = 0, updated_at = ? WHERE id = ? AND user_id = ? AND ${TRASH_AWAITS_AUDIO_SQL}`,
            [new Date().toISOString(), id, userId],
        );
        revived = (result?.changes ?? 0) > 0;
        if (revived) await database.runAsync('DELETE FROM trash WHERE id = ? AND user_id = ?', [id, userId]);
    });
    return revived;
};

/** Removes the entry; its audio files stay (a restored note now owns them). */
export const removeTrashEntry = async (userId: string, id: string): Promise<void> => {
    userId = currentLocalOwner(userId);
    if (!userId || Platform.OS === 'web') return;
    await withDbRetry('remove trash entry', (database) => database.runAsync(
        'DELETE FROM trash WHERE id = ? AND user_id = ?', [id, userId],
    ));
};

/**
 * Deletes entries for good, with their audio files: all of them, the given
 * ids, or those older than the retention period. A deletion that waited for
 * the note's recording waits no more: the next sync erases it on the server.
 */
export const purgeTrash = async (
    userId: string,
    options: { ids?: string[]; olderThanDays?: number } = {},
): Promise<number> => {
    if (!userId || Platform.OS === 'web') return 0;
    const entries = await getTrashEntries(userId);
    const cutoff = options.olderThanDays !== undefined
        ? Date.now() - options.olderThanDays * 24 * 60 * 60 * 1000
        : null;
    const doomed = entries.filter((entry) => (
        (options.ids ? options.ids.includes(entry.id) : true)
        && (cutoff === null || new Date(entry.deleted_at).getTime() < cutoff)
    ));
    const purged: string[] = [];
    for (const entry of doomed) {
        // First: from here on no recording comes into the entry. One may have come since it was read.
        await releaseTrashedNote(userId, entry.id);
        const row = await readTrashRow(currentLocalOwner(userId), entry.id);
        if (!row) continue; // restored since: the note owns the files
        const latest = await decrypt(row.payload).then((text) => JSON.parse(text) as TrashEntry, () => entry);
        // Another entry may name the same file, as a note may (isAudioFileInUse): it goes with the last of them.
        const kept = new Set(entries.filter((other) => other.id !== entry.id && !purged.includes(other.id)).flatMap(trashAudioPaths));
        const files = [...trashAudioPaths(entry), ...trashAudioPaths(latest)].filter((path) => !kept.has(path));
        await purgeAudioFiles(await unusedAudioFiles(userId, files), 'trash');
        await removeTrashEntry(userId, entry.id);
        purged.push(entry.id);
    }
    // Recordings that waited for text in those notes are gone for good: so are their queue entries.
    if (purged.length) {
        await inkCleanup().then((ink) => ink.eraseInkRecoveryForNotes(currentLocalOwner(userId), purged))
            .catch((error) => console.warn('[DatabaseService] Could not erase drawing checkpoints', error));
        const parts = await removePendingTranscriptionsForNotes(userId, purged).catch(() => [] as string[]);
        for (const path of parts) await AudioService.deleteAudioFile(path).catch(() => undefined);
    }
    if (cutoff !== null) {
        // Rows that no longer decrypt never appear above; drop them once expired.
        const expired = [userId, new Date(cutoff).toISOString()];
        await withDbRetry('purge unreadable trash', async (database) => {
            await database.runAsync(
                `UPDATE notes SET has_audio = 0 WHERE user_id = ? AND deleted = 1 AND has_audio = 1
                    AND id IN (SELECT id FROM trash WHERE user_id = ? AND deleted_at < ?)`,
                [userId, ...expired],
            );
            await database.runAsync('DELETE FROM trash WHERE user_id = ? AND deleted_at < ?', expired);
        });
    }
    return purged.length;
};

