import AsyncStorage from '@react-native-async-storage/async-storage';
import type { RecordingFailure } from '../utils/recordingStatus';
import { createRecordingLocks } from '../utils/pendingRetryPlan';
import { parsePendingQueue, remapQueueForRestore } from '../utils/pendingQueueLink';
import type { TranscriptionResult } from './TranscriptionService';
import { currentLocalOwner } from '../utils/localOwner';

export type PendingTranscription = {
    noteId: string; recordingId: string; variantId: string; micMode?: 'agent' | 'force_text'; segments?: string[]; segmentsEncrypted?: boolean;
    /** Why the last attempt gave no text; only shown to the user (utils/recordingStatus). */
    failure?: RecordingFailure;
    /**
     * The transcript the background already got, left for the note
     * (failure 'awaitingNote'): the note inserts it when opened, the audio is
     * not sent again. Device-encrypted like a recording's own transcript
     * (services/handedOffTranscripts); this file never sees the words.
     */
    transcript?: string;
};
const PREFIX = 'vaulto_pending_transcriptions_v1:';
const FAILURES: ReadonlySet<unknown> = new Set<RecordingFailure>(['offline', 'network', 'limit', 'model', 'error', 'rejected', 'awaitingNote', 'declined', 'consent']);

// The notes list and the open note show what waits for text; they follow every
// change to the queue here instead of reading AsyncStorage on each render.
const listeners = new Set<(userId: string, items: PendingTranscription[]) => void>();
const publish = (userId: string, items: PendingTranscription[]) => {
    listeners.forEach((listener) => listener(userId, items));
};
const write = async (userId: string, items: PendingTranscription[]) => {
    if (items.length) await AsyncStorage.setItem(PREFIX + userId, JSON.stringify(items));
    else await AsyncStorage.removeItem(PREFIX + userId);
    publish(userId, items);
};
// A reconnect and a new recording can update the same queue concurrently.
let writes: Promise<unknown> = Promise.resolve();
const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = writes.then(operation, operation);
    writes = result.catch(() => undefined);
    return result;
};
// Each operation goes by the owner when it runs: a recording queued under a
// provisional id while the guest session adopted it must not be left behind.
// A damaged stored value (cut off by a crash) never blocks the queue: it is
// kept aside under its own key, the complete entries it still holds are
// written back, and new recordings are queued as usual.
const DAMAGED_PREFIX = 'vaulto_pending_transcriptions_damaged_v1:';
const read = async (userId: string): Promise<PendingTranscription[]> => {
    const raw = await AsyncStorage.getItem(PREFIX + userId);
    if (!raw) return [];
    const parsed = parsePendingQueue(raw);
    const items = valid(parsed.items);
    if (parsed.damaged) {
        console.warn(`[Transcription] The pending transcription queue was damaged; ${items.length} entries recovered, the stored value is kept aside`);
        await AsyncStorage.setItem(`${DAMAGED_PREFIX}${userId}:${Date.now()}`, raw);
        await write(userId, items);
    }
    return items;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const valid = (items: any[]): PendingTranscription[] =>
    items.filter((item): item is PendingTranscription => !!item
        && typeof item.noteId === 'string' && typeof item.recordingId === 'string'
        && typeof item.variantId === 'string')
        .map((item) => (item.failure === undefined || FAILURES.has(item.failure) ? item : { ...item, failure: undefined }))
        .map((item) => (item.transcript === undefined || (typeof item.transcript === 'string' && item.transcript) ? item : { ...item, transcript: undefined }));

// Identifiers only, plus a transcript kept for the note, encrypted by the caller;
// the audio itself stays in encrypted storage.
export const enqueuePendingTranscription = (userId: string, job: PendingTranscription): Promise<void> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const items = await read(userId);
    const next = items.filter((item) => item.recordingId !== job.recordingId || item.noteId !== job.noteId);
    await write(userId, [...next, job]);
});

/** Remembers why a recording is still without text (no-op once it left the queue). */
export const markPendingTranscriptionFailed = (userId: string, noteId: string, recordingId: string, failure: RecordingFailure): Promise<void> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const items = await read(userId);
    // A kept transcript stays the state to show: the note only has to insert it.
    if (!items.some((item) => item.noteId === noteId && item.recordingId === recordingId && item.failure !== failure && !item.transcript)) return;
    await write(userId, items.map((item) => (item.noteId === noteId && item.recordingId === recordingId ? { ...item, failure } : item)));
});

/** Waits only for cloud AI: 'consent', or 'declined' kept from the old "Allow cloud AI?" question. */
const waitsForCloud = (failure: RecordingFailure | undefined): boolean => failure === 'consent' || failure === 'declined';

/**
 * Cloud AI is on (the default) or the phone's speech model is ready:
 * recordings that waited only for it may go again (their mark goes, the
 * background takes them). Returns how many were waiting.
 */
export const resumeCloudWaiting = (userId: string): Promise<number> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const items = await read(userId);
    const waiting = items.filter((item) => waitsForCloud(item.failure)).length;
    if (!waiting) return 0;
    await write(userId, items.map((item) => (waitsForCloud(item.failure) ? { ...item, failure: undefined } : item)));
    return waiting;
});

/**
 * The phone's speech model is there and recordings are transcribed on the
 * phone: those that waited only for it go again. Returns their ids.
 */
export const resumeModelWaiting = (userId: string): Promise<string[]> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const items = await read(userId);
    const waits = (item: PendingTranscription) => item.failure === 'model' && !item.transcript;
    const waiting = items.filter(waits).map((item) => item.recordingId);
    if (!waiting.length) return [];
    await write(userId, items.map((item) => (waits(item) ? { ...item, failure: undefined } : item)));
    return waiting;
});

/**
 * Keeps an encrypted transcript with a queue entry for its note ('awaitingNote').
 * False when the entry is gone (the note took the recording meanwhile).
 */
export const keepPendingTranscript = (userId: string, noteId: string, recordingId: string, ciphertext: string): Promise<boolean> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const items = await read(userId);
    if (!ciphertext || !items.some((item) => item.noteId === noteId && item.recordingId === recordingId)) return false;
    await write(userId, items.map((item) => (item.noteId === noteId && item.recordingId === recordingId
        ? { ...item, transcript: ciphertext, failure: 'awaitingNote' as const }
        : item)));
    return true;
});

export const getPendingTranscriptions = (userId: string, noteId?: string): Promise<PendingTranscription[]> =>
    serialized(async () => (await read(currentLocalOwner(userId))).filter((item) => noteId === undefined || item.noteId === noteId));

export const removePendingTranscription = (userId: string, noteId: string, recordingId: string): Promise<void> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const all = await read(userId);
    const items = all.filter((item) => item.noteId !== noteId || item.recordingId !== recordingId);
    if (items.length === all.length) return;
    await write(userId, items);
});

export const clearPendingTranscriptions = (userId?: string): Promise<string[]> => serialized(async () => {
    const keys = userId ? [PREFIX + userId] : (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(PREFIX));
    const paths: string[] = [];
    for (const key of keys) {
        for (const job of await read(key.slice(PREFIX.length))) {
            if (job.segmentsEncrypted) paths.push(...(job.segments ?? []));
        }
        await AsyncStorage.removeItem(key);
        publish(key.slice(PREFIX.length), []);
    }
    // Copies of a damaged queue kept aside go with it.
    const damaged = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(userId ? `${DAMAGED_PREFIX}${userId}:` : DAMAGED_PREFIX));
    if (damaged.length) await AsyncStorage.multiRemove(damaged);
    return paths;
});

/**
 * A note restored from the trash (a new note): the entries of the trashed one
 * follow it, so a recording still waiting for text is transcribed and a
 * transcript already received is inserted (utils/pendingQueueLink).
 */
export const movePendingTranscriptionsToRestoredNote = (
    userId: string,
    restore: Parameters<typeof remapQueueForRestore>[1],
): Promise<number> => serialized(async () => {
    userId = currentLocalOwner(userId);
    const items = await read(userId);
    const next = remapQueueForRestore(items, restore);
    if (!next) return 0;
    await write(userId, next);
    return next.filter((item) => item.noteId === restore.newNoteId).length;
});

/**
 * Notes deleted for good (the trash purged): their entries go too, returning
 * the encrypted meeting parts to delete. Nothing else ever drops them.
 */
export const removePendingTranscriptionsForNotes = (userId: string, noteIds: readonly string[]): Promise<string[]> => serialized(async () => {
    userId = currentLocalOwner(userId);
    if (!noteIds.length) return [];
    const ids = new Set(noteIds);
    const all = await read(userId);
    const gone = all.filter((item) => ids.has(item.noteId));
    if (!gone.length) return [];
    await write(userId, all.filter((item) => !ids.has(item.noteId)));
    return gone.flatMap((item) => (item.segmentsEncrypted ? item.segments ?? [] : []));
});

/** Called only alongside the explicit guest-note migration on sign-in. */
export const movePendingTranscriptions = (fromUserId: string, toUserId: string): Promise<void> => serialized(async () => {
    if (fromUserId === toUserId) return;
    const source = await read(fromUserId);
    if (!source.length) return;
    const target = await read(toUserId);
    const ids = new Set(target.map((item) => JSON.stringify([item.noteId, item.recordingId])));
    await write(toUserId, [...target, ...source.filter((item) => !ids.has(JSON.stringify([item.noteId, item.recordingId])))]);
    await write(fromUserId, []);
});

// Recordings whose transcript an opened note put back into its empty text
// (utils/pendingRetryPlan transcriptsToRestore): once only, so words the person
// deletes afterwards stay deleted. Identifiers only.
const RESTORED_PREFIX = 'vaulto_restored_transcripts_v1:';
const RESTORED_MAX = 500;

export const getRestoredTranscripts = async (userId: string): Promise<ReadonlySet<string>> => {
    try {
        const items: unknown = JSON.parse((await AsyncStorage.getItem(RESTORED_PREFIX + userId)) || '[]');
        return new Set(Array.isArray(items) ? items.filter((id): id is string => typeof id === 'string') : []);
    } catch {
        return new Set();
    }
};

export const markTranscriptRestored = (userId: string, recordingId: string): Promise<void> => serialized(async () => {
    const ids = [...(await getRestoredTranscripts(userId))].filter((id) => id !== recordingId);
    ids.push(recordingId);
    await AsyncStorage.setItem(RESTORED_PREFIX + userId, JSON.stringify(ids.slice(-RESTORED_MAX)));
});

/** Follows every change to a user's queue (hooks/useRecordingStatus). */
export const subscribePendingTranscriptions = (listener: (userId: string, items: PendingTranscription[]) => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

// Recordings being transcribed right now. In memory on purpose: after the app
// is closed nothing runs, so nothing can be left looking "in progress"; the
// queue entry stays and the note retries it when opened.
const activeIds = new Map<string, number>();
const activeListeners = new Set<() => void>();
let activeSnapshot: ReadonlySet<string> = new Set();
const publishActive = () => {
    activeSnapshot = new Set(activeIds.keys());
    activeListeners.forEach((listener) => listener());
};

/** Marks a recording as being transcribed; call the returned function when done. */
export const beginTranscription = (recordingId: string): (() => void) => {
    activeIds.set(recordingId, (activeIds.get(recordingId) ?? 0) + 1);
    publishActive();
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        const left = (activeIds.get(recordingId) ?? 1) - 1;
        if (left > 0) activeIds.set(recordingId, left);
        else activeIds.delete(recordingId);
        publishActive();
    };
};

export const getActiveTranscriptions = (): ReadonlySet<string> => activeSnapshot;

export const subscribeActiveTranscriptions = (listener: () => void): (() => void) => {
    activeListeners.add(listener);
    return () => { activeListeners.delete(listener); };
};

// Who transcribes a queued recording right now: a new recording's own flow,
// the note's retry or the background pass (services/pendingTranscriptionRetry).
// Only the holder sends it, so it is never uploaded or inserted twice at once.
const recordingLocks = createRecordingLocks();
export const tryLockRecording = recordingLocks.tryLock;
export const isRecordingLocked = recordingLocks.isLocked;
export const lockedRecordings = recordingLocks.locked;

// Notes open in an editor: the editor retries their recordings itself, and the
// background must not write under it.
const openNotes = new Map<string, number>();
/** Marks a note as open in an editor; call the returned function when it closes. */
export const markNoteOpen = (noteId: string): (() => void) => {
    openNotes.set(noteId, (openNotes.get(noteId) ?? 0) + 1);
    let closed = false;
    return () => {
        if (closed) return;
        closed = true;
        const left = (openNotes.get(noteId) ?? 1) - 1;
        if (left > 0) openNotes.set(noteId, left);
        else openNotes.delete(noteId);
    };
};
export const isNoteOpen = (noteId: string): boolean => openNotes.has(noteId);
export const openNoteIds = (): ReadonlySet<string> => new Set(openNotes.keys());

// A transcript the background got but left to the note (the note was opened
// meanwhile, or the words sound like a request for the note's AI). This is the
// in-memory copy that also tells an open note to pick it up; the lasting one is
// kept encrypted with the queue entry (services/handedOffTranscripts).
export type HandedOffTranscript = { noteId: string; result: TranscriptionResult };
const handoffs = new Map<string, HandedOffTranscript>();
const handoffListeners = new Set<(noteId: string) => void>();
export const handOffTranscript = (recordingId: string, transcript: HandedOffTranscript): void => {
    handoffs.set(recordingId, transcript);
    handoffListeners.forEach((listener) => listener(transcript.noteId));
};
/** The handed-off transcript of a recording, once (it is removed). */
export const takeHandedOffTranscript = (recordingId: string): TranscriptionResult | null => {
    const transcript = handoffs.get(recordingId);
    if (!transcript) return null;
    handoffs.delete(recordingId);
    return transcript.result;
};
/**
 * Tells an open note again about a transcript still waiting for it: handed
 * over while the background still held the recording, the note's own retry
 * found it locked and skipped it. Called once the background lets go.
 */
export const repeatHandOff = (recordingId: string): void => {
    const transcript = handoffs.get(recordingId);
    if (transcript) handoffListeners.forEach((listener) => listener(transcript.noteId));
};
export const hasHandedOffTranscript = (recordingId: string): boolean => handoffs.has(recordingId);
export const subscribeHandedOffTranscripts = (listener: (noteId: string) => void): (() => void) => {
    handoffListeners.add(listener);
    return () => { handoffListeners.delete(listener); };
};
