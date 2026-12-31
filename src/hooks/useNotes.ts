import { useCallback, useRef, useState, useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import { Note, NoteImprovement, NotePrivacy, StorageScope } from '../api/notes';
import { encrypt } from '../crypto/encryption';
import { getMasterKey, subscribeMasterKey } from '../crypto/e2ee';
import { getCryptoMode } from '../crypto/encryption';
import {
    initDatabase,
    saveNoteLocal,
    getNotesLocal,
    deleteNoteLocal,
    saveImprovementLocal,
    setActiveVariant as setActiveVariantDB,
    getNoteById,
    getNotesByIdsLocal,
    getNoteSyncMetaByIdLocal,
    getVoiceRecordingsLocal,
    deleteVoiceRecordingLocal,
    saveVoiceRecordingLocal,
    noteHasVoiceRecordings,
    getNoteAudioMark,
    updateSyncStateLocal,
    sanitizeLocalImprovementLabels,
    repairUnlinkedNoteAudio,
    saveTrashEntry,
    getTrashEntries,
    removeTrashEntry,
    purgeTrash,
    reviveTrashedNote,
    trashedNoteAwaitsAudio,
    TRASH_RETENTION_DAYS,
    localDataStamp,
    type TrashEntry,
} from '../services/DatabaseService';
import { canReuseLocalRead, rowsWrittenBetween, type LocalReadState } from '../utils/localReadReuse';
import { reuseUnchangedNotes } from '../utils/stableNotes';
import { useAuth } from './useAuth';
import { generateUUID } from '../utils/uuid';
import { restoredRecordingIds } from '../utils/pendingQueueLink';
import { movePendingTranscriptionsToRestoredNote } from '../services/pendingTranscriptions';
import { syncService } from '../services/SyncService';
import { deletionAwaitsAudio, serverAudioMissingHere } from '../services/syncSelection';
import { AudioService } from '../services/AudioService';
import { drawingWordsIn, hasMeaningfulRichContent, richContentToMarkdown, richContentToPlainText, stripAudioEmbedsFromRichContent } from '../utils/richContent';
import { forgetNoteReminders, reconcileReminders, restoreNoteReminders } from '../services/notifications';
import { isUnreadableNote } from '../utils/unreadableNote';
import type { ReminderNoteState } from '../utils/taskReminders';
import { listSearchTerms, matchesListQuery } from '../utils/noteSearch';
import { plainVariantTitle } from '../i18n/variantLabels';
import { sanitizeStepLabel } from '../i18n/variantLabels';
import { compareByContentDateDesc, nextContentUpdatedAt } from '../utils/contentDate';
import { noteWritten } from '../services/noteActivity';
import { createKeyedQueue, updateFromLatest } from '../utils/noteWriteQueue';
import { waitForLaunchKey } from '../utils/launchKeyGate';
import { afterFirstScreen } from '../utils/firstScreen';
import { startupMark } from '../utils/startupTrace';
import { LocalSaveError } from '../utils/localSaveError';
import { textToStore, type OpenText } from '../utils/openNoteText';

/** Longest the first read of the notes waits for the key kept on this device. */
const LAUNCH_KEY_WAIT_MS = 2500;
/** The first sync starts this long after the list is on screen. */
const FIRST_SYNC_AFTER_SCREEN_MS = 300;

// Writes to one note run one at a time, whoever issues them (an editor, the
// background transcription): each is a read-modify-write of the whole note.
const noteWrites = createKeyedQueue();
// Reserved draft IDs can be reached by text and audio creation concurrently.
const reservedNoteWrites = new Map<string, Promise<Note>>();

/** How many times a save is made again when the row changes under it (a sync writes outside the queue). */
const SAVE_ATTEMPTS = 5;

/**
 * saveNoteLocal for what a person wrote: throws LocalSaveError when it did not
 * reach the database (no space, the database is busy). Answering as if it were
 * saved lost the text: the editor stopped holding it and nobody was told.
 * False only with `expectedUpdatedAt`: the row changed since it was read.
 */
const storeNote = async (userId: string, note: Note, options: Parameters<typeof saveNoteLocal>[2] = {}): Promise<boolean> => {
    let stored = false;
    try {
        stored = await saveNoteLocal(userId, note, { ...options, throwOnError: true });
    } catch (error) {
        throw new LocalSaveError(error);
    }
    if (!stored && options.expectedUpdatedAt === undefined) throw new LocalSaveError(null);
    return stored;
};

/** The same for a version. */
const storeImprovement = async (userId: string, improvement: NoteImprovement, expectedUpdatedAt?: string): Promise<boolean> => {
    let stored = false;
    try {
        stored = await saveImprovementLocal(userId, improvement, { throwOnError: true, expectedUpdatedAt });
    } catch (error) {
        throw new LocalSaveError(error);
    }
    if (!stored && expectedUpdatedAt === undefined) throw new LocalSaveError(null);
    return stored;
};

/** The open text is now in step with what its editor just stored. */
const markStored = (open: OpenText | undefined, updates: { title?: string; content?: string }) => {
    if (!open) return;
    if (updates.title !== undefined && open.title !== undefined) open.title = updates.title;
    if (updates.content !== undefined) open.text = stripAudioEmbedsFromRichContent(updates.content);
};

/** Nothing that a write builds on changed between two reads of a note. */
const sameNoteState = (a: Note, b: Note): boolean => a.updated_at === b.updated_at
    && a.title === b.title && a.content === b.content && a.transcription === b.transcription
    && !!a.deleted === !!b.deleted && !!a.locked === !!b.locked && !!a.is_protected === !!b.is_protected
    && a.privacy === b.privacy && a.storage_scope === b.storage_scope && a.version === b.version;

/**
 * Builds a change from the latest saved copy of a note (read inside the note's
 * write queue); null leaves the note as it is.
 */
export type NoteUpdateBuilder = (latest: Note) => Partial<Note> | null | Promise<Partial<Note> | null>;

/** Dates carried over when a note is recreated (restore from trash). */
type NoteTimestamps = { created_at?: string; updated_at?: string; content_updated_at?: string };

export interface NoteAudio {
    filePath: string;
    duration: number;
    transcription?: string;
}

const reminderTexts = (contents: string[]): string[] => contents.map((content) => richContentToMarkdown(content));

const reminderNoteStates = (notes: Note[]) => {
    const byId = new Map(notes.map((note) => [note.id, note]));
    return (noteId: string): ReminderNoteState => {
        const note = byId.get(noteId);
        if (!note) return notes.length > 0 ? { kind: 'deleted' } : { kind: 'unknown' };
        if (note.deleted || note.pending_delete) return { kind: 'deleted' };
        if (note.locked || isUnreadableNote(note)) return { kind: 'unknown' };
        const texts = reminderTexts([note.content || '', ...(note.improvements || [])
            .filter((imp) => !imp.deleted)
            .map((imp) => imp.content || '')]);
        return { kind: 'readable', texts, hidden: !!note.is_protected || note.privacy === 'hidden' };
    };
};

export const useNotes = () => {
    const { isAuthenticated, userId } = useAuth();
    const [notes, setNotes] = useState<Note[]>([]);
    // Notes kept on the device that cannot be read without signing in / unlocking.
    const [lockedCount, setLockedCount] = useState(0);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [isHydrated, setIsHydrated] = useState(false);
    const [isInitialSyncComplete, setIsInitialSyncComplete] = useState(false);
    // The account the two flags above were last reset for. Until the reset below
    // runs, they still describe the previous one (e.g. no user yet at launch).
    const bootstrapKey = `${userId ?? ''}|${isAuthenticated}`;
    const [flagsKey, setFlagsKey] = useState<string | null>(null);
    const notesRef = useRef<Note[]>([]);
    const allNotesRef = useRef<Note[]>([]);
    const notesSignatureRef = useRef<string>('');
    const hydratedRef = useRef(false);
    const refreshSeqRef = useRef(0);
    const initialSyncRef = useRef(false);
    const lastBootstrapSyncAtRef = useRef<number | null>(null);
    const suppressSyncRefreshRef = useRef(true);
    const pendingSyncRefreshRef = useRef(false);
    // The key the latest local read decrypted with (undefined: no read yet), and
    // whether the account's first read is still to come (bootstrap waits for the
    // launch key). The key's arrival needs no read of its own when one already
    // uses it: at launch the key-restored read and the first read ran side by
    // side, two full decrypt passes on the JS thread, and the list waited for
    // both (the older one was then dropped).
    const lastReadKeyRef = useRef<Uint8Array | null | undefined>(undefined);
    const firstReadPendingRef = useRef(false);
    // What the list on screen was read from: an unchanged database needs no
    // new read (localReadReuse.ts).
    const lastReadStateRef = useRef<LocalReadState | null>(null);
    const cancelReminderCheckRef = useRef<(() => void) | null>(null);

    const markHydrated = useCallback(() => {
        if (hydratedRef.current) return;
        hydratedRef.current = true;
        setIsHydrated(true);
    }, []);

    const markInitialSyncComplete = useCallback(() => {
        if (initialSyncRef.current) return;
        initialSyncRef.current = true;
        setIsInitialSyncComplete(true);
    }, []);

    const buildNotesSignature = useCallback((source: Note[]) => {
        return source.map((note) => {
            const activeChild = note.improvements?.find(imp => imp.is_active);
            return [
                note.id,
                note.updated_at ?? '',
                note.content_updated_at ?? '',
                note.is_pinned ? '1' : '0',
                note.has_audio ? '1' : '0',
                // Audio downloaded by sync changes only these two: the open
                // note must see it to offer its play button.
                note.audio_file_path ?? '',
                note.audio_duration ?? '',
                note.storage_scope ?? '',
                note.privacy ?? '',
                activeChild?.id ?? '',
                activeChild?.updated_at ?? '',
                note.improvements?.length ?? 0,
            ].join(':');
        }).join('|');
    }, []);

    // Update SyncService auth state
    useEffect(() => {
        syncService.setAuthenticated(isAuthenticated);
        // Inform sync service about current user to migrate local notes if needed
        void syncService.setCurrentUser(userId ?? null);
    }, [isAuthenticated, userId]);

    // Initialize DB on mount
    useEffect(() => {
        initDatabase().then(() => startupMark('db_open')).catch(err => console.error('[useNotes] Failed to init DB:', err));
    }, []);

    useEffect(() => {
        notesRef.current = notes;
    }, [notes]);

    const buildTitle = useCallback((title?: string | null) => {
        if (title && title.trim().length > 0) {
            return title.trim();
        }
        return '';
    }, []);

    const normalizeStorageScope = useCallback((scope?: StorageScope): StorageScope => {
        return scope === 'local_only' ? 'local_only' : 'sync';
    }, []);

    const normalizePrivacy = useCallback((privacy?: NotePrivacy): NotePrivacy => {
        if (privacy === 'hidden') return privacy;
        return 'normal';
    }, []);

    const shouldSyncNote = useCallback((note: Partial<Note>): boolean => {
        const scope = normalizeStorageScope(note.storage_scope);
        if (scope !== 'sync') return false;
        // Same rule as SyncService: protected notes sync only end-to-end encrypted.
        return !note.is_protected || getCryptoMode() === 'e2ee';
    }, [normalizeStorageScope]);

    const filterAndCleanupNotes = useCallback(
        async (source: Note[]) => {
            const main: Note[] = [];
            for (const note of source) {
                if (note.deleted || note.pending_delete) {
                    continue;
                }
                // Undecryptable right now: hidden until the key is back (see Note.locked).
                if (note.locked) {
                    continue;
                }
                const privacy = normalizePrivacy(note.privacy);
                const normalized: Note = {
                    ...note,
                    storage_scope: normalizeStorageScope(note.storage_scope),
                    privacy,
                };

                // Empty notes stay in the list: removing them here can lose data
                // during sync/encryption transitions. (Not checked either: that
                // parsed the text of every note on every read.)

                // Hidden mode is reserved; keep it out of default list.
                if (privacy === 'hidden') {
                    continue;
                }
                main.push(normalized);
            }
            return main;
        },
        [normalizePrivacy, normalizeStorageScope],
    );

    const buildLocalNote = useCallback(
        async (params: {
            id: string;
            title: string;
            content: string;
            audio?: NoteAudio;
            transcription?: string;
            dirty?: boolean;
            storage_scope?: StorageScope;
            privacy?: NotePrivacy;
            is_protected?: boolean;
            timestamps?: NoteTimestamps;
        }) => {
            if (!userId) throw new Error('Cannot save note without user ID');

            const {
                id,
                title,
                content,
                audio,
                transcription,
                dirty = true,
                storage_scope,
                privacy,
                is_protected = false,
                timestamps,
            } = params;
            const normalizedPrivacy = normalizePrivacy(privacy);
            const normalizedScope = normalizeStorageScope(storage_scope);
            const encryptedTitle = await encrypt(title);
            const encryptedContent = await encrypt(content);
            const encryptedTranscription = transcription ? await encrypt(transcription) : undefined;
            const now = new Date().toISOString();
            const syncAllowed = shouldSyncNote({ storage_scope: normalizedScope, is_protected });
            const localNote: Note = {
                id,
                encrypted_title: encryptedTitle,
                encrypted_content: encryptedContent,
                created_at: timestamps?.created_at || now,
                updated_at: timestamps?.updated_at || now,
                content_updated_at: timestamps?.content_updated_at || timestamps?.updated_at || now,
                audio_file_path: audio?.filePath,
                audio_duration: audio?.duration,
                encrypted_transcription: encryptedTranscription,
                transcription,
                has_audio: !!audio,
                title,
                content,
                synced: 0,
                dirty: syncAllowed ? dirty : false,
                deleted: false,
                version: 0,
                is_active: true, // New parent notes are active by default
                storage_scope: normalizedScope,
                privacy: normalizedPrivacy,
                is_protected,
                pending_server_delete: false,
            };
            await storeNote(userId, localNote);
            return localNote;
        },
        [normalizePrivacy, normalizeStorageScope, shouldSyncNote, userId]
    );

    const buildLocalImprovement = useCallback(
        async (params: {
            id: string;
            noteId: string;
            content: string;
            title?: string;
            label?: string;
            optionId?: string;
            storage_scope?: StorageScope;
            privacy?: NotePrivacy;
            // The parent's flag: a protected note's versions follow the same rule.
            is_protected?: boolean;
        }): Promise<NoteImprovement> => {
            if (!userId) throw new Error('Cannot save improvement without user ID');

            const { id, noteId, content, title, label, optionId, storage_scope, privacy, is_protected } = params;
            let encryptedContent = await encrypt(content);
            let encryptedTitle = title ? await encrypt(title) : undefined;

            if (encryptedContent === undefined || encryptedContent === null) {
                console.warn('[useNotes] Encryption returned null/undefined, defaulting to empty string');
                encryptedContent = '';
            }

            const now = new Date().toISOString();
            const improvementSyncAllowed = shouldSyncNote({
                storage_scope: storage_scope ?? 'sync',
                privacy: privacy ?? 'normal',
                is_protected,
            });
            const improvement: NoteImprovement = {
                id,
                note_id: noteId,
                encrypted_content: encryptedContent,
                encrypted_title: encryptedTitle,
                title,
                label,
                option_id: optionId,
                content,
                created_at: now,
                updated_at: now,
                synced: 0,
                dirty: improvementSyncAllowed,
                deleted: false,
                version: 0,
                ...(storage_scope ? { storage_scope } : {}),
                ...(privacy ? { privacy } : {}),
            };
            await storeImprovement(userId, improvement);
            return improvement;
        },
        [shouldSyncNote, userId]
    );

    // Active list search. Notes are encrypted at rest, so searching the database would
    // decrypt every note on every keystroke; the decrypted notes are already in memory.
    const searchTermsRef = useRef<string[]>([]);
    const searchTextCacheRef = useRef(new WeakMap<Note, string>());

    const searchableText = useCallback((note: Note): string => {
        const cached = searchTextCacheRef.current.get(note);
        if (cached !== undefined) return cached;
        const parts = [note.title || '', richContentToPlainText(note.content || ''), drawingWordsIn(note.content || ''), note.transcription || ''];
        for (const imp of note.improvements || []) {
            if (imp.deleted) continue;
            parts.push(plainVariantTitle(imp.title) || '', richContentToPlainText(imp.content || ''), drawingWordsIn(imp.content || ''));
        }
        const text = parts.join('\n');
        searchTextCacheRef.current.set(note, text);
        return text;
    }, []);

    const applyListSearch = useCallback((list: Note[]): Note[] => {
        const terms = searchTermsRef.current;
        if (terms.length === 0) return list;
        return list.filter((note) => matchesListQuery(searchableText(note), terms));
    }, [searchableText]);

    const refreshFromLocal = useCallback(async () => {
        if (!userId) {
            setNotes([]);
            allNotesRef.current = [];
            notesRef.current = [];
            notesSignatureRef.current = '';
            markHydrated();
            markInitialSyncComplete();
            return [];
        }

        // Taken before the read: a write landing during it changes the stamp,
        // so the next refresh reads again.
        const readState: LocalReadState = {
            owner: userId,
            stamp: await localDataStamp(),
            key: getMasterKey(),
            mode: getCryptoMode(),
        };
        if (hydratedRef.current && canReuseLocalRead(lastReadStateRef.current, readState)) {
            // Nothing written since the list was read (a sync that brought
            // nothing, a return to the screen): the list on screen is current.
            console.log('[useNotes] Local notes unchanged, list kept');
            return allNotesRef.current;
        }
        const refreshSeq = ++refreshSeqRef.current;
        lastReadKeyRef.current = readState.key as Uint8Array | null;
        const localNotes = await getNotesLocal(userId);
        // A reminder follows its task: gone with it (deleted note, ticked or removed
        // checkbox), back with it, moved when the time in its line was changed.
        // At launch once the list is on screen (it reads the reminders' storage and
        // the text of their notes); the latest read is the one checked.
        cancelReminderCheckRef.current?.();
        cancelReminderCheckRef.current = afterFirstScreen(() => {
            void reconcileReminders(userId, reminderNoteStates(localNotes)).catch(() => undefined);
            cancelReminderCheckRef.current = null;
        });
        // Unchanged notes keep their objects: their cards are not drawn again.
        const visibleMain = reuseUnchangedNotes(allNotesRef.current, await filterAndCleanupNotes(localNotes));
        // Reads overlap (key restored, sync finished): an older read must not
        // replace a newer one.
        if (refreshSeq !== refreshSeqRef.current) return visibleMain;
        lastReadStateRef.current = readState;
        setLockedCount(localNotes.filter((n) => n.locked && !n.deleted && !n.pending_delete).length);

        const nextSignature = buildNotesSignature(visibleMain);
        const prevSignature = notesSignatureRef.current;
        allNotesRef.current = visibleMain;
        notesRef.current = visibleMain;
        notesSignatureRef.current = nextSignature;
        if (nextSignature !== prevSignature) {
            // A background refresh must not drop an active list search.
            setNotes(applyListSearch(visibleMain));
        }
        markHydrated();
        return visibleMain;
    }, [applyListSearch, buildNotesSignature, filterAndCleanupNotes, markHydrated, markInitialSyncComplete, userId]);

    /**
     * After a write of one note: only that note is read again when nothing else
     * was written since the list was read. Every pause in typing read all notes
     * with their drawings (megabytes each) out of the database.
     * `before`: the stamp taken right before the write; `rows`: how many it wrote.
     */
    const refreshWrittenNote = useCallback(async (id: string, before: string | null, rows: number): Promise<void> => {
        const after = await localDataStamp();
        const last = lastReadStateRef.current;
        const isOnlyChange = !!userId && hydratedRef.current
            && canReuseLocalRead(last, { owner: userId, stamp: before, key: getMasterKey(), mode: getCryptoMode() })
            && rowsWrittenBetween(before, after) === rows
            // The check of all reminders is still to come, with this note as it was read then.
            && cancelReminderCheckRef.current === null
            && allNotesRef.current.some((note) => note.id === id);
        if (!last || !userId || !isOnlyChange) {
            await refreshFromLocal();
            return;
        }
        const refreshSeq = ++refreshSeqRef.current;
        const read = await getNotesByIdsLocal(userId, [id]).catch(() => []);
        const [shown] = await filterAndCleanupNotes(read);
        if (!shown) {
            await refreshFromLocal();
            return;
        }
        // A newer read has this write too.
        if (refreshSeq !== refreshSeqRef.current) return;
        void reconcileReminders(userId, (noteId) => (noteId === id ? reminderNoteStates(read)(id) : { kind: 'unknown' })).catch(() => undefined);
        lastReadStateRef.current = { ...last, stamp: after };
        // As the database gives them: the last written first among notes of the same date.
        const next = reuseUnchangedNotes(allNotesRef.current, [shown, ...allNotesRef.current.filter((note) => note.id !== id)])
            .sort(compareByContentDateDesc);
        const nextSignature = buildNotesSignature(next);
        const isChanged = nextSignature !== notesSignatureRef.current;
        allNotesRef.current = next;
        notesRef.current = next;
        notesSignatureRef.current = nextSignature;
        if (isChanged) setNotes(applyListSearch(next));
    }, [applyListSearch, buildNotesSignature, filterAndCleanupNotes, refreshFromLocal, userId]);

    // The master key is restored asynchronously at startup (and after a JS
    // reload). Notes read before that decrypt to nothing and are filtered out,
    // so re-read as soon as the key becomes available.
    useEffect(() => {
        const unsubscribe = subscribeMasterKey((available) => {
            if (!available) {
                return;
            }
            // The first read of the account is still to come and will use this
            // key, or the latest read already does: nothing new to decrypt.
            if (firstReadPendingRef.current || lastReadKeyRef.current === getMasterKey()) {
                return;
            }
            // Not held back by the first sync: the list is already on screen and
            // must not stay empty until the sync ends. Read again after it too.
            if (suppressSyncRefreshRef.current) {
                pendingSyncRefreshRef.current = true;
            }
            void refreshFromLocal();
        });
        return unsubscribe;
    }, [refreshFromLocal]);

    // Subscribe to SyncService updatess
    useEffect(() => {
        const unsubscribe = syncService.subscribe(() => {
            console.log('[useNotes] Sync finished, refreshing local notes');
            if (suppressSyncRefreshRef.current) {
                pendingSyncRefreshRef.current = true;
                return;
            }
            refreshFromLocal();
        });
        return unsubscribe;
    }, [refreshFromLocal]);

    // Re-fetch and run initial sync on user change
    useEffect(() => {
        let cancelled = false;
        const INITIAL_SYNC_TIMEOUT_MS = 8000;

        hydratedRef.current = false;
        lastReadStateRef.current = null;
        initialSyncRef.current = false;
        suppressSyncRefreshRef.current = true;
        pendingSyncRefreshRef.current = false;
        setIsHydrated(false);
        setIsInitialSyncComplete(false);
        setFlagsKey(bootstrapKey);
        lastBootstrapSyncAtRef.current = null;

        firstReadPendingRef.current = !!userId;
        const bootstrap = async () => {
            if (userId) {
                // Older versions stored note text in the (unencrypted) label; drop it locally too.
                // Read once the key kept on this device is in memory (launchKeyGate):
                // the notes are decrypted in one pass instead of read locked first.
                await Promise.all([
                    sanitizeLocalImprovementLabels(userId),
                    // Before the read: the copies in memory then already have the path.
                    repairUnlinkedNoteAudio(userId),
                    waitForLaunchKey(userId, LAUNCH_KEY_WAIT_MS),
                ]);
                if (cancelled) return;
                startupMark('read_gate_open');
            }
            firstReadPendingRef.current = false;
            await refreshFromLocal();
            if (cancelled || !userId) {
                suppressSyncRefreshRef.current = false;
                pendingSyncRefreshRef.current = false;
                return;
            }

            if (!isAuthenticated) {
                suppressSyncRefreshRef.current = false;
                if (pendingSyncRefreshRef.current) {
                    pendingSyncRefreshRef.current = false;
                    await refreshFromLocal();
                }
                markInitialSyncComplete();
                return;
            }

            // The first sync starts once the list is on screen, not during the
            // frame that replaces the splash (it decrypts and writes on the JS thread).
            // Notes already on the device are shown without it; an empty device
            // waits for it (the splash does), so it starts at once there.
            if (notesRef.current.length > 0 || allNotesRef.current.length > 0) {
                await new Promise<void>((resolve) => {
                    const cancel = afterFirstScreen(resolve, FIRST_SYNC_AFTER_SCREEN_MS);
                    // Never longer than the launch itself may take.
                    setTimeout(() => { cancel(); resolve(); }, INITIAL_SYNC_TIMEOUT_MS);
                });
                if (cancelled) return;
            }

            let timeoutId: NodeJS.Timeout | null = null;
            try {
                const timeoutPromise = new Promise<void>((resolve) => {
                    timeoutId = setTimeout(resolve, INITIAL_SYNC_TIMEOUT_MS);
                });
                await Promise.race([
                    syncService.syncNow('app_start'),
                    timeoutPromise,
                ]);
            } catch (err) {
                console.warn('[useNotes] Initial sync failed', err);
            } finally {
                if (cancelled) {
                    return;
                }
                if (timeoutId) {
                    clearTimeout(timeoutId);
                }
                await refreshFromLocal();
                suppressSyncRefreshRef.current = false;
                if (pendingSyncRefreshRef.current) {
                    pendingSyncRefreshRef.current = false;
                    await refreshFromLocal();
                }
                lastBootstrapSyncAtRef.current = Date.now();
                if (!cancelled) {
                    markInitialSyncComplete();
                }
            }
        };

        void bootstrap();

        return () => {
            cancelled = true;
        };
    }, [isAuthenticated, markInitialSyncComplete, refreshFromLocal, userId, bootstrapKey]);

    // Periodic Sync Interval (30s)
    useEffect(() => {
        if (!isAuthenticated || !userId) return;

        console.log('[useNotes] Starting periodic sync interval');
        const intervalId = setInterval(async () => {
            if (AppState.currentState !== 'active') return;

            try {
                const hasChanges = await syncService.hasUnsyncedChanges();
                if (hasChanges) {
                    console.log('[useNotes] Periodic check: Found unsynced changes, syncing...');
                    await syncService.syncNow('auto');
                }
            } catch (e) {
                console.warn('[useNotes] Periodic sync check failed', e);
            }
        }, 30000); // 30 seconds

        return () => {
            clearInterval(intervalId);
        };
    }, [isAuthenticated, userId]);

    const fetchNotes = useCallback(async () => {
        console.log('[useNotes] fetchNotes called');
        setLoading(true);
        setError(null);
        try {
            await refreshFromLocal();
            // Trigger sync on fetch (e.g. screen mount)
            if (isAuthenticated && userId) {
                const lastBootstrap = lastBootstrapSyncAtRef.current;
                const now = Date.now();
                const recentlyBootstrapped = !!lastBootstrap && now - lastBootstrap < 8000;
                if (!recentlyBootstrapped) {
                    syncService.syncNow('app_start');
                }
            }
        } catch (err) {
            console.error('[useNotes] Error fetching notes:', err);
            setError('Failed to fetch notes');
        } finally {
            setLoading(false);
        }
    }, [refreshFromLocal, isAuthenticated, userId]);

    // Manual sync (pull-to-refresh)
    const syncNotes = useCallback(async () => {
        if (!isAuthenticated) return;
        setLoading(true);
        try {
            await syncService.syncNow('manual');
            await refreshFromLocal();
        } finally {
            setLoading(false);
        }
    }, [isAuthenticated, refreshFromLocal]);

    const createNoteImpl = async (data: {
        /** Reserved by a recoverable drawing in a new editor. */
        id?: string;
        title?: string;
        content: string;
        audio?: NoteAudio;
        storage_scope?: StorageScope;
        privacy?: NotePrivacy;
        is_protected?: boolean;
        /** Restore from trash: keep the note's original dates. */
        timestamps?: NoteTimestamps;
    }) => {
        const { id: reservedId, title, content, audio, storage_scope, privacy, is_protected, timestamps } = data;
        const titleToUse = buildTitle(title);
        const contentToUse = content || '';
        const isEmpty = !titleToUse.trim() && !hasMeaningfulRichContent(contentToUse) && !audio;
        if (isEmpty) {
            console.warn('[useNotes] Skipping creation of empty note');
            return Promise.reject(new Error('Cannot create empty note'));
        }

        setLoading(true);
        setError(null);

        try {
            let id = reservedId || await generateUUID();
            if (reservedId && userId) {
                const existing = await getNoteById(userId, reservedId);
                // Emptied and deleted since: what is written now is a note of its own.
                if (existing && (existing.deleted || existing.pending_delete)) id = await generateUUID();
                // Created meanwhile (by the recording): the caller counts this text
                // as saved, so it is written, not only answered with the row.
                else if (existing) return await updateNote(reservedId, { title: titleToUse, content: contentToUse, ...(audio ? { audio } : {}) });
            }
            const newLocal = await buildLocalNote({
                id,
                title: titleToUse,
                content: contentToUse,
                audio,
                transcription: audio?.transcription,
                storage_scope: storage_scope ?? 'sync',
                privacy: privacy ?? 'normal',
                is_protected: !!is_protected,
                timestamps,
            });
            await refreshFromLocal();
            // A note restored from the trash is not one written today.
            if (!timestamps) noteWritten(`${titleToUse}\n${richContentToPlainText(contentToUse)}\n${audio?.transcription ?? ''}`);

            // Schedule auto-sync
            syncService.scheduleAutoSync();

            return newLocal;
        } catch (err) {
            setError('Failed to create note');
            console.error(err);
            throw err;
        } finally {
            setLoading(false);
        }
    };

    const createNote = (data: Parameters<typeof createNoteImpl>[0]): Promise<Note> => {
        if (!data.id) return createNoteImpl(data);
        const key = JSON.stringify([userId, data.id]);
        const previous = reservedNoteWrites.get(key);
        const result = (previous ? previous.catch(() => undefined) : Promise.resolve())
            .then(() => createNoteImpl(data));
        reservedNoteWrites.set(key, result);
        const release = () => { if (reservedNoteWrites.get(key) === result) reservedNoteWrites.delete(key); };
        void result.then(release, release);
        return result;
    };

    /**
     * The note's list and a sync, after a write left its queue: only the
     * read-modify-save runs inside the queue, so the next write of the note
     * does not wait for a list reload.
     */
    const afterNoteWrite = async (scheduleSync = true) => {
        await refreshFromLocal();
        if (scheduleSync) syncService.scheduleAutoSync();
    };

    /**
     * The note as saved right now, for a write inside its queue (the copy in
     * memory may predate a write that just left the queue, e.g. words the
     * background put in). Falls back to memory if the database read fails.
     */
    const readNoteForWrite = async (id: string): Promise<Note | null> => {
        const fromDb = userId ? await getNoteById(userId, id) : null;
        if (fromDb) return fromDb.deleted ? null : fromDb;
        return notesRef.current.find(n => n.id === id) || allNotesRef.current.find(n => n.id === id) || null;
    };

    /**
     * Changes a note's marks (pinned, protected, where it is stored, its dates)
     * in its write queue. Only those columns are written: saving the whole note
     * from the list's copy put its text back over newer words (a transcript
     * just inserted, a sync). `change` gets the note as saved right now.
     */
    const writeNoteMarks = async (
        id: string,
        change: (existing: Note) => Omit<Parameters<typeof updateSyncStateLocal>[3], 'version' | 'deleted' | 'updated_at' | 'synced'> & { dirty: boolean },
    ): Promise<{ dirty: boolean }> => {
        if (!userId) throw new Error('No user');
        const owner = userId;
        return noteWrites.enqueue(id, async () => {
            const existing = await readNoteForWrite(id);
            if (!existing) throw new Error('Note not found');
            const marks = change(existing);
            let stored = false;
            try {
                stored = await updateSyncStateLocal(owner, 'notes', id, { ...marks, updated_at: new Date().toISOString(), synced: 0 });
            } catch (error) {
                throw new LocalSaveError(error);
            }
            if (!stored) throw new Error('Note not found');
            return { dirty: marks.dirty };
        });
    };

    const setNotePinned = (id: string, pinned: boolean) => writeNoteMarks(id, (existing) => ({
        is_pinned: pinned,
        dirty: shouldSyncNote(existing) || !!existing.pending_server_delete,
    }));

    /**
     * The note of a version that was just written: it goes up with the next
     * sync, and `contentChanged` moves its place in the list. The version is
     * stored already, so a failure here is not the caller's.
     */
    const touchNoteOfVersion = async (noteId: string, contentChanged: boolean) => {
        try {
            await writeNoteMarks(noteId, (existing) => ({
                ...(contentChanged ? { content_updated_at: new Date().toISOString() } : {}),
                dirty: shouldSyncNote(existing) || !!existing.pending_server_delete,
            }));
        } catch (error) {
            console.warn('[useNotes] Could not update the note of a version', error);
        }
    };

    /**
     * The note an update goes over: as stored right now. The list's copy may
     * predate a sync or a write that just left the queue; saved whole, it put
     * its older text back. A stored note this phone cannot read is never
     * written over, unless the list holds that same row, read earlier.
     */
    const readNoteToUpdate = async (id: string): Promise<Note | undefined> => {
        const inMemory = notesRef.current.find(n => n.id === id) || allNotesRef.current.find(n => n.id === id);
        const fromDb = userId ? await getNoteById(userId, id) : null;
        if (!fromDb) return inMemory;
        // Edited after it was deleted elsewhere: the text here is the one to keep.
        if (fromDb.deleted) return { ...(inMemory ?? fromDb), updated_at: fromDb.updated_at, deleted: true };
        if (!fromDb.locked && !isUnreadableNote(fromDb)) return fromDb;
        if (inMemory && !inMemory.locked && !isUnreadableNote(inMemory) && inMemory.updated_at === fromDb.updated_at) return inMemory;
        throw new LocalSaveError(new Error('The stored note cannot be read'));
    };

    /**
     * Inside the note's write queue only (it does not queue itself): saves the
     * update, without reloading the list or scheduling a sync (afterNoteWrite).
     * `base`: the copy the updates were built from (updateNoteWith); otherwise the one stored now.
     * `open`: what the editor's text comes from; a stored text it has not seen is kept (utils/openNoteText).
     */
    const writeNoteNow = async (
        id: string,
        updates: Partial<Note> & { audio?: NoteAudio | null },
        base?: Note,
        open?: OpenText,
        attempt = 1,
    ): Promise<Note> => {
        if (!userId) return Promise.reject(new Error('No user'));

        setLoading(true);
        setError(null);
        try {
            const existing = base || await readNoteToUpdate(id);
            if (!existing) throw new Error('Note not found');

            // What is left of a deleted note is not a text to keep beside the editor's.
            const { title, content } = open && !existing.deleted ? textToStore(open, existing, updates) : updates;
            const titleToUse = buildTitle(title ?? existing.title);
            const contentToUse = content ?? existing.content ?? '';

            let audioPath = existing.audio_file_path;
            let audioDuration = existing.audio_duration;
            let hasAudio = existing.has_audio;
            let transcription = existing.transcription;
            let encryptedTranscription = existing.encrypted_transcription;

            if (updates.audio) {
                audioPath = updates.audio.filePath;
                audioDuration = updates.audio.duration;
                hasAudio = true;
                if (updates.audio.transcription) {
                    transcription = updates.audio.transcription;
                    encryptedTranscription = await encrypt(updates.audio.transcription);
                }
            } else if (updates.audio === null) {
                audioPath = undefined;
                audioDuration = undefined;
                hasAudio = false;
                transcription = undefined;
                encryptedTranscription = undefined;
            }

            if (updates.audio_file_path !== undefined) {
                audioPath = updates.audio_file_path;
            }
            if (updates.audio_duration !== undefined) {
                audioDuration = updates.audio_duration;
            }
            if (updates.has_audio !== undefined) {
                hasAudio = updates.has_audio;
            } else if (updates.audio === undefined && !base) {
                // The copy in memory may predate a sync that brought the audio, or
                // the deletion of the last recording: the stored mark decides.
                hasAudio = await getNoteAudioMark(userId, id) ?? hasAudio;
            }

            if (typeof updates.encrypted_transcription === 'string') {
                transcription = updates.encrypted_transcription;
                encryptedTranscription = await encrypt(updates.encrypted_transcription);
            }

            const hasImprovements = (existing.improvements?.length ?? 0) > 0;
            // A note whose recordings are still in the database keeps its audio mark
            // and is never deleted as empty: a caller that had not loaded them yet
            // (a note just opened) must not erase a voice note waiting for its text.
            const looksEmpty = !titleToUse.trim() && !hasMeaningfulRichContent(contentToUse) && !hasAudio;
            if (looksEmpty && await noteHasVoiceRecordings(userId, id)) hasAudio = true;
            const willBeEmpty = looksEmpty && !hasAudio;
            if (willBeEmpty && !hasImprovements) {
                // Already inside this note's queue: the unqueued delete.
                await deleteNoteNow(id);
                markStored(open, updates);
                return existing;
            }

            const nextPrivacy = normalizePrivacy(updates.privacy ?? existing.privacy);
            const nextScope = normalizeStorageScope((updates.storage_scope ?? existing.storage_scope) as StorageScope);
            const pendingServerDelete = updates.pending_server_delete ?? existing.pending_server_delete ?? false;
            const dirtyFlag = shouldSyncNote({
                storage_scope: nextScope,
                privacy: nextPrivacy,
                is_protected: updates.is_protected ?? existing.is_protected,
            }) || pendingServerDelete;

            const updatedAt = new Date().toISOString();
            // Only a real change of what the note says moves its content date
            // (and with it the list position); a save that just re-sends the
            // same text, privacy or scope does not.
            const contentUpdatedAt = nextContentUpdatedAt(existing, {
                title: titleToUse,
                content: contentToUse,
                transcription,
                has_audio: hasAudio,
                audio_file_path: audioPath,
            }, updatedAt);
            const updatedLocal: Note = {
                ...existing,
                title: titleToUse,
                content: contentToUse,
                // Encrypted where the row is written (saveNoteLocal), once.
                encrypted_title: '',
                encrypted_content: '',
                encrypted_transcription: encryptedTranscription,
                transcription,
                audio_file_path: audioPath,
                audio_duration: audioDuration,
                has_audio: hasAudio,
                updated_at: updatedAt,
                content_updated_at: contentUpdatedAt,
                synced: 0,
                dirty: dirtyFlag,
                deleted: false,
                storage_scope: nextScope,
                privacy: nextPrivacy,
                pending_server_delete: pendingServerDelete,
            };
            // The copy in memory may predate the audio pass (it moves no stamp and
            // reloads the list only at its end): a save of the text written from it
            // put back the file that pass had just replaced, or marked a synced
            // copy for upload over another phone's newer recording.
            const changesAudio = updates.audio !== undefined || updates.audio_file_path !== undefined;
            const stored = await storeNote(userId, updatedLocal, {
                audio: changesAudio ? 'file' : 'stored',
                ...(base ? {} : { expectedUpdatedAt: existing.updated_at ?? null }),
            });
            if (!stored) {
                // A sync stored another text since this one was read: over that one, again.
                if (attempt >= SAVE_ATTEMPTS) throw new LocalSaveError(new Error('The note keeps changing'));
                return await writeNoteNow(id, updates, undefined, open, attempt + 1);
            }
            markStored(open, updates);
            // The daily reminder and the summary of the day: only a change of what the note says.
            if (contentUpdatedAt !== existing.content_updated_at) {
                noteWritten(`${titleToUse}\n${richContentToPlainText(contentToUse)}\n${transcription ?? ''}`);
            }
            return updatedLocal;
        } catch (err) {
            setError('Failed to update note');
            console.error(err);
            throw err;
        } finally {
            setLoading(false);
        }
    };

    /** `open`: given by an editor with the text it shows, so that its save keeps what it has not seen. */
    const updateNote = async (id: string, updates: Partial<Note> & { audio?: NoteAudio | null }, open?: OpenText): Promise<Note> => {
        const { saved, before } = await noteWrites.enqueue(id, async () => {
            const stamp = await localDataStamp();
            return { before: stamp, saved: await writeNoteNow(id, updates, undefined, open) };
        });
        await refreshWrittenNote(id, before, 1);
        syncService.scheduleAutoSync();
        return saved;
    };

    /**
     * The note as stored once every write before this one is done. `use` runs
     * inside the note's queue, before any later write: an editor compares it
     * with its OpenText there.
     */
    const withStoredNote = async (id: string, use: (stored: Note | null) => void): Promise<void> => {
        if (!userId) return;
        const owner = userId;
        await noteWrites.enqueue(id, async () => use(await getNoteById(owner, id)));
    };

    /**
     * An update built from the note as it is saved right now, not from a copy
     * read earlier: inside the note's write queue the note is read from the
     * database, `build` makes the change from it (and may decline with null:
     * locked, opened, signed out meanwhile), and the note is read once more
     * before the save; if it changed in between, `build` runs again on the
     * newer copy. Resolves to the saved note, or null when nothing was written.
     */
    const updateNoteWith = async (id: string, build: NoteUpdateBuilder, open?: OpenText): Promise<Note | null> => {
        if (!userId) throw new Error('No user');
        const owner = userId;
        const saved = await noteWrites.enqueue(id, () => updateFromLatest<Note, Partial<Note>, Note>({
            read: () => getNoteById(owner, id),
            build,
            write: (latest, updates) => writeNoteNow(id, updates, latest, open),
            same: sameNoteState,
        }));
        if (saved) await afterNoteWrite();
        return saved;
    };

    /**
     * Keeps a deleted note restorable for 30 days: a snapshot (title, text,
     * protection, recordings) goes to the local trash and the audio files stay
     * on disk until the trash is purged. The note itself is deleted as before,
     * including on the server; restoring creates it again.
     * `markDeleted` runs once the snapshot is stored. If it fails the note stays
     * as it is, with its recordings, and the snapshot goes.
     * A recording only the server has comes into the snapshot with the next
     * audio pass, before the server is told of the deletion (deletionAwaitsAudio).
     */
    const moveToTrash = async (existing: Note, markDeleted: () => Promise<void>) => {
        if (!userId) return;
        const recordings = await getVoiceRecordingsLocal(userId, existing.id);
        // An empty draft (the editor removes those when it closes) has nothing
        // worth restoring: keep it out of the trash.
        const hasSomething = !!(existing.title || '').trim()
            || hasMeaningfulRichContent(existing.content || '')
            || recordings.length > 0
            || !!existing.audio_file_path
            || serverAudioMissingHere(existing)
            || (existing.improvements || []).some((imp) => !imp.deleted && hasMeaningfulRichContent(imp.content || ''));
        if (!hasSomething) {
            await markDeleted();
            return;
        }
        const entry: TrashEntry = {
            id: existing.id,
            title: existing.title || '',
            content: existing.content || '',
            is_protected: !!existing.is_protected,
            storage_scope: existing.storage_scope,
            privacy: existing.privacy,
            audio_file_path: existing.audio_file_path ?? null,
            audio_duration: existing.audio_duration ?? null,
            recordings: recordings.map((recording) => ({
                id: recording.id,
                file_path: recording.file_path,
                duration: recording.duration,
                transcription: recording.transcription,
                timings: recording.timings,
            })),
            improvements: (existing.improvements || [])
                .filter((imp) => !imp.deleted && hasMeaningfulRichContent(imp.content || ''))
                .map((imp) => ({
                    title: imp.title,
                    content: imp.content || '',
                    label: imp.label ?? undefined,
                    option_id: imp.option_id ?? undefined,
                    is_active: !!imp.is_active,
                })),
            created_at: existing.created_at ?? undefined,
            updated_at: existing.updated_at ?? undefined,
            content_updated_at: existing.content_updated_at ?? undefined,
            deleted_at: new Date().toISOString(),
        };
        try {
            await saveTrashEntry(userId, entry);
        } catch (error) {
            // Without a trash copy, deleting must not lose the audio silently.
            console.error('[useNotes] Could not move note to trash', error);
            throw error;
        }
        try {
            await markDeleted();
        } catch (error) {
            await removeTrashEntry(userId, entry.id).catch(() => undefined);
            throw error;
        }
        for (const recording of recordings) {
            await deleteVoiceRecordingLocal(userId, recording.id, { keepFile: true });
        }
    };

    const listTrash = useCallback(async (): Promise<TrashEntry[]> => (
        userId ? getTrashEntries(userId) : []
    ), [userId]);

    const deleteFromTrash = useCallback(async (ids?: string[]) => {
        if (!userId) return 0;
        const purged = await purgeTrash(userId, ids ? { ids } : {});
        void forgetNoteReminders(userId, ids).catch(() => undefined);
        // A deletion that waited for the note's recording goes up now.
        if (purged) syncService.scheduleAutoSync();
        return purged;
    }, [userId]);

    // Expired trash goes away on its own, and so do stale unencrypted recordings.
    useEffect(() => {
        if (!userId) return;
        void purgeTrash(userId, { olderThanDays: TRASH_RETENTION_DAYS }).catch(() => undefined);
        void AudioService.sweepStaleRawAudio().catch(() => undefined);
    }, [userId]);

    /**
     * Inside the note's write queue only (writeNoteNow deletes a note left
     * empty this way): moves the note as saved right now to the trash and marks
     * it deleted, without reloading the list or scheduling a sync.
     */
    const deleteNoteNow = async (id: string, onlyIf?: (stored: Note) => boolean): Promise<boolean> => {
        if (!userId) return false;
        setLoading(true);
        setError(null);
        try {
            const fromDb = await getNoteById(userId, id);
            // Already deleted (a tombstone still to sync): nothing to do.
            if (fromDb?.deleted) return true;
            if (fromDb && onlyIf && !onlyIf(fromDb)) return false;
            const existing = fromDb || notesRef.current.find(n => n.id === id) || allNotesRef.current.find(n => n.id === id);
            if (!existing) {
                // If not in memory, try to delete from DB anyway (maybe it's hidden)
                await deleteNoteLocal(userId, id);
                return true;
            }

            // A file lost from this phone: the server's copy is the only one, as
            // for a recording never downloaded.
            const fileLost = Platform.OS !== 'web' && !!existing.audio_remote && !!existing.audio_file_path
                && await AudioService.getFileSize(existing.audio_file_path) === 0;
            const note: Note = fileLost ? { ...existing, audio_file_path: undefined, audio_synced: 0 } : existing;
            // Its recording is on the server only: the mark stays on the deleted
            // note until the audio pass has brought it into the trash.
            const awaitsAudio = Platform.OS !== 'web'
                && deletionAwaitsAudio({ ...note, deleted: true }, getCryptoMode() === 'e2ee');
            const marked: Note = {
                ...note,
                deleted: true, // Soft delete
                ...(awaitsAudio ? {} : { has_audio: false, audio_file_path: undefined, audio_duration: undefined }),
                synced: 0,
                dirty: shouldSyncNote(existing) || !!existing.pending_server_delete,
                updated_at: new Date().toISOString(),
            };
            try {
                await moveToTrash(note, async () => {
                    await storeNote(userId, marked, {
                        expectedAudioPath: existing.audio_file_path ?? '', ...(awaitsAudio && !fileLost ? { audio: 'stored' as const } : {}),
                    });
                });
            } catch (err) {
                // The audio pass stored another file since the note was read: the
                // trash must have that one, so once more from the note as it is now.
                const now = await getNoteSyncMetaByIdLocal(userId, id);
                if (!now || (now.audio_file_path ?? '') === (existing.audio_file_path ?? '')) throw err;
                return await deleteNoteNow(id, onlyIf);
            }
            return true;
        } catch (err) {
            setError('Failed to delete note');
            console.error(err);
            throw err;
        } finally {
            setLoading(false);
        }
    };

    /** `onlyIf`: asked about the note as stored right now; false leaves it. Resolves to whether it is deleted. */
    const deleteNote = async (id: string, onlyIf?: (stored: Note) => boolean): Promise<boolean> => {
        if (!userId) return false;
        const deleted = await noteWrites.enqueue(id, () => deleteNoteNow(id, onlyIf));
        await afterNoteWrite();
        return deleted;
    };

    /** Every visible note, regardless of an active list search (which narrows `notes`). */
    const getAllNotes = useCallback((): Note[] => allNotesRef.current, []);

    const searchNotes = async (query: string) => {
        if (!userId) return;
        searchTermsRef.current = listSearchTerms(query);
        setNotes(applyListSearch(allNotesRef.current));
    };

    const attachAudioToNote = async (id: string, audio: NoteAudio) => {
        return updateNote(id, { audio });
    };

    const removeAudioFromNote = async (id: string) => {
        return updateNote(id, { audio: null, has_audio: false, audio_file_path: undefined });
    };

    const createImprovement = useCallback(
        async (
            noteId: string,
            params: { content: string; title?: string; label?: string; optionId?: string }
        ): Promise<NoteImprovement> => {
            if (!userId) throw new Error('No user');

            let note = notesRef.current.find(n => n.id === noteId);
            if (!note) {
                // Fallback to DB for fast-following updates
                const dbNote = await getNoteById(userId, noteId);
                if (dbNote) note = dbNote;
            }
            if (!note) throw new Error('Note not found');
            const id = await generateUUID();

            // Ensure content is string
            const safeContent = params.content || '';

            console.log('[useNotes] createImprovement', {
                id,
                noteId,
                label: params.label
            });

            const uniqueLabel = sanitizeStepLabel(params.label, params.optionId);

            const improvement = await buildLocalImprovement({
                id,
                noteId,
                content: safeContent,
                title: params.title,
                label: uniqueLabel,
                optionId: params.optionId,
                storage_scope: note.storage_scope,
                privacy: note.privacy,
                is_protected: note.is_protected,
            });

            if (!improvement) throw new Error('Failed to build local improvement');

            // A new version is new text in the note.
            await touchNoteOfVersion(noteId, true);

            await refreshFromLocal();
            syncService.scheduleAutoSync();
            return improvement;
        },
        [buildLocalImprovement, refreshFromLocal, userId]
    );

    const updateImprovement = useCallback(
        async (
            noteId: string,
            improvementId: string,
            updates: { content?: string; title?: string; label?: string; optionId?: string; deleted?: boolean },
            /** As in updateNote: the editor's own text of this version. */
            open?: OpenText,
        ): Promise<NoteImprovement> => {
            if (!userId) throw new Error('No user');

            console.log('[useNotes] updateImprovement called:', {
                noteId,
                improvementId,
                updates: { ...updates, content: updates.content ? '<hidden>' : undefined }
            });

            // In the note's write queue, on the version as saved right now: the
            // list's copy may hold older text, and a rename or delete saves it all.
            const writeNow = async (attempt = 1): Promise<{ updated: NoteImprovement; versionTextChanged: boolean }> => {
                const note = (await getNoteById(userId, noteId)) || notesRef.current.find(n => n.id === noteId);

                if (!note) {
                    console.error('[useNotes] Parent note not found:', noteId);
                    throw new Error('Note not found');
                }

                console.log('[useNotes] Parent note found, improvements count:', note.improvements?.length || 0);

                const improvement = note.improvements?.find(imp => imp.id === improvementId);
                if (!improvement) {
                    console.error('[useNotes] Improvement not found:', {
                        improvementId,
                        availableImprovements: note.improvements?.map(i => ({ id: i.id, label: i.label }))
                    });
                    throw new Error('Improvement not found');
                }

                console.log('[useNotes] Found improvement to update:', {
                    id: improvement.id,
                    currentLabel: improvement.label,
                    newLabel: updates.label,
                    newOptionId: updates.optionId
                });

                const text = open ? textToStore(open, improvement, updates) : updates;
                let encryptedContent = improvement.encrypted_content;
                let plainContent = improvement.content ?? '';
                if (typeof text.content === 'string') {
                    encryptedContent = await encrypt(text.content);
                    plainContent = text.content;
                }

                let encryptedTitle = improvement.encrypted_title;
                if (typeof text.title === 'string') {
                    encryptedTitle = await encrypt(text.title);
                } else if (updates.title === null) {
                    // If it were nullable
                }

                const updated: NoteImprovement = {
                    ...improvement,
                    note_id: noteId, // Ensure parent ID is preserved
                    encrypted_content: encryptedContent,
                    encrypted_title: encryptedTitle,
                    title: typeof text.title === 'string' ? text.title : improvement.title,
                    content: plainContent,
                    label: sanitizeStepLabel(updates.label ?? improvement.label, updates.optionId ?? improvement.option_id),
                    option_id: updates.optionId ?? improvement.option_id,
                    deleted: updates.deleted ?? improvement.deleted ?? false,
                    updated_at: new Date().toISOString(),
                    synced: 0,
                    dirty: shouldSyncNote(note) && !note.pending_server_delete,
                };

                if (!(await storeImprovement(userId, updated, improvement.updated_at ?? ''))) {
                    if (attempt >= SAVE_ATTEMPTS) throw new LocalSaveError(new Error('The version keeps changing'));
                    return writeNow(attempt + 1);
                }
                markStored(open, updates);

                // Editing a version's text or title is a content edit; renaming its
                // step label or deleting it is not.
                const versionTextChanged = !updated.deleted && (
                    (updated.content ?? '') !== (improvement.content ?? '')
                    || (updated.title ?? '') !== (improvement.title ?? '')
                );
                return { updated, versionTextChanged };
            };
            const before = await localDataStamp();
            const { updated, versionTextChanged } = await noteWrites.enqueue(noteId, () => writeNow());
            await touchNoteOfVersion(noteId, versionTextChanged);

            // The version and the marks of its note.
            await refreshWrittenNote(noteId, before, 2);
            syncService.scheduleAutoSync();

            console.log('[useNotes] Improvement update complete');
            return updated;
        },
        [refreshWrittenNote, userId]
    );

    const deleteImprovement = useCallback(
        async (noteId: string, improvementId: string) => {
            await updateImprovement(noteId, improvementId, { deleted: true });
        },
        [updateImprovement]
    );

    const setActiveVariant = useCallback(
        async (noteId: string, variantId: string | null) => {
            if (!userId) return;
            try {
                await setActiveVariantDB(userId, noteId, variantId);
                await refreshFromLocal();

                // Immediate sync for logged-in users (is_active is user preference)
                if (isAuthenticated) {
                    console.log('[useNotes] Triggering immediate sync for is_active change');
                    syncService.syncNow('variant_switch');
                } else {
                    syncService.scheduleAutoSync();
                }
            } catch (error) {
                console.error('[useNotes] Failed to set active variant', error);
                throw error;
            }
        },
        [refreshFromLocal, isAuthenticated, userId]
    );

    const pinNote = useCallback(
        async (id: string) => {
            if (!userId) return;
            try {
                await setNotePinned(id, true);
                await refreshFromLocal();
                syncService.scheduleAutoSync();
            } catch (error) {
                console.error('[useNotes] Failed to pin note', error);
                throw error;
            }
        },
        [refreshFromLocal, userId]
    );

    const unpinNote = useCallback(
        async (id: string) => {
            if (!userId) return;
            try {
                await setNotePinned(id, false);
                await refreshFromLocal();
                syncService.scheduleAutoSync();
            } catch (error) {
                console.error('[useNotes] Failed to unpin note', error);
                throw error;
            }
        },
        [refreshFromLocal, userId]
    );

    const batchPinNotes = useCallback(
        async (ids: string[]) => {
            if (!userId) return;
            try {
                for (const id of ids) {
                    if (allNotesRef.current.some(n => n.id === id)) await setNotePinned(id, true);
                }
                await refreshFromLocal();
                syncService.scheduleAutoSync();
            } catch (error) {
                console.error('[useNotes] Failed to batch pin notes', error);
                // Those before the failure are done: the list shows them as they are now.
                await refreshFromLocal().catch(() => undefined);
                throw error;
            }
        },
        [refreshFromLocal, userId]
    );

    const batchUnpinNotes = useCallback(
        async (ids: string[]) => {
            if (!userId) return;
            try {
                for (const id of ids) {
                    if (allNotesRef.current.some(n => n.id === id)) await setNotePinned(id, false);
                }
                await refreshFromLocal();
                syncService.scheduleAutoSync();
            } catch (error) {
                console.error('[useNotes] Failed to batch unpin notes', error);
                // Those before the failure are done: the list shows them as they are now.
                await refreshFromLocal().catch(() => undefined);
                throw error;
            }
        },
        [refreshFromLocal, userId]
    );

    const batchDeleteNotes = useCallback(
        async (ids: string[]) => {
            if (!userId) return;
            try {
                // Each from the note as saved right now, as a single delete.
                for (const id of ids) await noteWrites.enqueue(id, () => deleteNoteNow(id));
                await refreshFromLocal();
                syncService.scheduleAutoSync();
            } catch (error) {
                console.error('[useNotes] Failed to batch delete notes', error);
                // Those before the failure are done: the list shows them as they are now.
                await refreshFromLocal().catch(() => undefined);
                throw error;
            }
        },
        [refreshFromLocal, userId]
    );

    const updateNoteStorageScope = useCallback(
        async (id: string, storageScope: StorageScope) => {
            if (!userId) return;
            const updated = await writeNoteMarks(id, (existing) => {
                const nextScope = normalizeStorageScope(storageScope);
                const wasSync = normalizeStorageScope(existing.storage_scope) === 'sync';
                const hasServerVersion = (existing.synced === 1) || (existing.version ?? 0) > 0;
                const pendingServerDelete = nextScope === 'local_only' && wasSync && hasServerVersion;
                return {
                    storage_scope: nextScope,
                    pending_server_delete: pendingServerDelete,
                    dirty: shouldSyncNote({ storage_scope: nextScope }) || pendingServerDelete,
                };
            });
            await afterNoteWrite(!!updated.dirty);
        },
        [normalizePrivacy, normalizeStorageScope, refreshFromLocal, shouldSyncNote, userId]
    );

    /**
     * Protect a note (it never leaves the device unencrypted) and choose whether it
     * syncs. When the note stops being syncable — sync turned off, or protected on
     * an account without end-to-end encryption — its server copy is deleted while
     * the local one stays.
     */
    const updateNoteProtection = useCallback(
        async (id: string, next: { isProtected: boolean; sync: boolean }) => {
            if (!userId) return;
            const updated = await writeNoteMarks(id, (existing) => {
                const candidate: Note = {
                    ...existing,
                    is_protected: next.isProtected,
                    storage_scope: next.sync ? 'sync' : 'local_only',
                };
                const wasSyncable = shouldSyncNote(existing);
                const willSync = shouldSyncNote(candidate);
                const hasServerVersion = (existing.synced === 1) || (existing.version ?? 0) > 0;
                const pendingServerDelete = wasSyncable && !willSync && hasServerVersion;
                return {
                    is_protected: next.isProtected,
                    storage_scope: candidate.storage_scope,
                    // Turning sync back on cancels a server delete that has not gone out yet.
                    pending_server_delete: willSync ? false : (pendingServerDelete || !!existing.pending_server_delete),
                    dirty: willSync || pendingServerDelete,
                };
            });
            await afterNoteWrite(!!updated.dirty);
        },
        [normalizePrivacy, refreshFromLocal, shouldSyncNote, userId]
    );

    const updateNotePrivacy = useCallback(
        async (id: string, privacy: NotePrivacy) => {
            if (!userId) return;
            let versionIds: string[] = [];
            const updated = await writeNoteMarks(id, (existing) => {
                versionIds = (existing.improvements ?? []).map((imp) => imp.id);
                return {
                    privacy: normalizePrivacy(privacy),
                    pending_server_delete: false,
                    dirty: shouldSyncNote({ storage_scope: existing.storage_scope }),
                };
            });
            // The versions go up with it; their texts are not written either.
            for (const versionId of versionIds) {
                await updateSyncStateLocal(userId, 'note_improvements', versionId, {
                    dirty: updated.dirty, synced: 0, updated_at: new Date().toISOString(),
                });
            }
            await afterNoteWrite(!!updated.dirty);
        },
        [normalizePrivacy, normalizeStorageScope, refreshFromLocal, shouldSyncNote, userId]
    );

    /** Brings a trashed note back, as a new note once its deletion could go up, with its recordings and AI versions. */
    const restoringRef = useRef<Set<string>>(new Set());
    const restoreFromTrash = useCallback(async (id: string): Promise<string | null> => {
        if (!userId || restoringRef.current.has(id)) return null;
        // Two quick taps must not create two notes sharing the same audio files.
        restoringRef.current.add(id);
        try {
            const read = async () => (await getTrashEntries(userId)).find((item) => item.id === id);
            let entry = await read();
            if (!entry) return null;
            if (await trashedNoteAwaitsAudio(userId, id)) {
                // The deletion has not gone up, and the recording is still on the
                // server only: the same note comes back, and its recording is
                // downloaded as for any note. A new note would have no sound.
                for (const recording of entry.recordings) {
                    await saveVoiceRecordingLocal(userId, {
                        ...recording, id: recording.id ?? await generateUUID(), note_id: id, created_at: new Date().toISOString(),
                    });
                }
                if (await noteWrites.enqueue(id, () => reviveTrashedNote(userId, id))) {
                    await afterNoteWrite();
                    return id;
                }
                entry = await read(); // the recording has just come into the trash
                if (!entry) return null;
            }
            // The note's own audio comes back as such: the one from another phone
            // has no recording row, and taking the first recording instead left
            // that sound out of the restored note.
            const ownPath = entry.audio_file_path || '';
            const ownListed = entry.recordings.find((recording) => recording.file_path === ownPath);
            const ownUnlisted = !!ownPath && !ownListed
                && (entry.recordings.length === 0
                    || await AudioService.getFileSize(ownPath).then((size) => size > 0, () => false));
            const mainRecording = ownUnlisted ? undefined : ownListed ?? entry.recordings[0];
            const mainAudio = mainRecording
                ? { filePath: mainRecording.file_path, duration: mainRecording.duration, transcription: mainRecording.transcription }
                : (entry.audio_file_path ? { filePath: entry.audio_file_path, duration: entry.audio_duration ?? 0 } : undefined);
            const restored = await createNote({
                title: entry.title,
                content: entry.content,
                audio: mainAudio,
                storage_scope: entry.storage_scope as StorageScope | undefined,
                privacy: entry.privacy as NotePrivacy | undefined,
                is_protected: entry.is_protected,
                timestamps: {
                    created_at: entry.created_at,
                    updated_at: entry.updated_at,
                    content_updated_at: entry.content_updated_at,
                },
            });
            // Every recording gets its row back, so it shows in the recordings list,
            // under its own id where the trash kept it (older entries: a new one).
            const recordingIds = await restoredRecordingIds(entry.recordings, generateUUID);
            for (const [index, recording] of entry.recordings.entries()) {
                const recordingId = recordingIds[index];
                // A row left behind under the old note (its delete failed) must not keep it there.
                if (recording.id === recordingId) await deleteVoiceRecordingLocal(userId, recordingId, { keepFile: true });
                await saveVoiceRecordingLocal(userId, {
                    id: recordingId,
                    note_id: restored.id,
                    file_path: recording.file_path,
                    duration: recording.duration,
                    transcription: recording.transcription,
                    timings: recording.timings,
                    created_at: new Date().toISOString(),
                });
            }
            let activeId: string | null = null;
            for (const version of entry.improvements || []) {
                const created = await createImprovement(restored.id, {
                    content: version.content,
                    title: version.title,
                    label: version.label,
                    optionId: version.option_id,
                });
                if (version.is_active) activeId = created.id;
            }
            if (activeId) await setActiveVariant(restored.id, activeId);
            // A recording that waited for text, or a transcript already received
            // for it, follows the note: transcribed or inserted as before the trash.
            await movePendingTranscriptionsToRestoredNote(userId, {
                oldNoteId: entry.id,
                newNoteId: restored.id,
                trashed: entry.recordings.map((recording) => ({ id: recording.id, hasText: !!recording.transcription?.trim() })),
                restoredIds: recordingIds,
            }).catch((error) => console.warn('[useNotes] Could not move pending transcriptions to the restored note', error));
            await removeTrashEntry(userId, id);
            // Its reminders still to come ring again.
            await restoreNoteReminders(userId, entry.id, restored.id, {
                kind: 'readable',
                texts: reminderTexts([entry.content, ...(entry.improvements || []).map((version) => version.content)]),
                hidden: !!entry.is_protected || entry.privacy === 'hidden',
            }).catch((error) => console.warn('[useNotes] Could not set the reminders of the restored note again', error));
            await refreshFromLocal();
            return restored.id;
        } finally {
            restoringRef.current.delete(id);
        }
    // createNote is recreated each render; the latest one is what we want.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [userId, createImprovement, setActiveVariant]);

    return {
        notes,
        loading,
        error,
        isHydrated: isHydrated && flagsKey === bootstrapKey,
        isInitialSyncComplete: isInitialSyncComplete && flagsKey === bootstrapKey,
        fetchNotes,
        createNote,
        updateNote,
        updateNoteWith,
        withStoredNote,
        deleteNote,
        listTrash,
        restoreFromTrash,
        deleteFromTrash,
        searchNotes,
        getAllNotes,
        lockedCount,
        syncNotes,
        attachAudioToNote,
        removeAudioFromNote,
        createImprovement,
        updateImprovement,
        deleteImprovement,
        setActiveVariant,
        pinNote,
        unpinNote,
        batchPinNotes,
        batchUnpinNotes,
        batchDeleteNotes,
        updateNoteStorageScope,
        updateNoteProtection,
        updateNotePrivacy,
    };
};
