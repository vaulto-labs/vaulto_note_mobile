/**
 * Keeps the transcription queue (services/pendingTranscriptions) attached to a
 * note across the trash, and reads the stored queue without ever losing it.
 *
 * A note moved to the trash keeps its queue entries (a recording still waiting
 * for text, or a transcript already received and kept for the note): the
 * background never sends a deleted note's audio, so they wait. Restoring makes
 * a new note; its recordings keep their ids (the same Idempotency-Key: a
 * transcript the server already made is not charged again), and the entries
 * move to the new note. Trash entries from older versions have no recording
 * ids: an entry is matched only when there is no doubt (a single entry and a
 * single recording without text).
 */

export type QueueLinkEntry = { noteId: string; recordingId: string };

/** Ids the restored recordings get: their own when the trash kept it, a new one otherwise. */
export const restoredRecordingIds = async (
    recordings: ReadonlyArray<{ id?: string | null }>,
    newId: () => Promise<string> | string,
): Promise<string[]> => {
    const used = new Set<string>();
    const ids: string[] = [];
    for (const recording of recordings) {
        const own = typeof recording.id === 'string' && recording.id && !used.has(recording.id) ? recording.id : null;
        const id = own ?? await newId();
        used.add(id);
        ids.push(id);
    }
    return ids;
};

/**
 * The queue after a restore: entries of the trashed note go to the restored
 * one (with the recording's new id where it changed). Anything that cannot be
 * matched stays as it was: never dropped. Returns null when nothing changes.
 */
export const remapQueueForRestore = <T extends QueueLinkEntry>(
    items: readonly T[],
    restore: {
        oldNoteId: string;
        newNoteId: string;
        /** The trashed recordings in order, with their ids from the trash (absent in older entries)… */
        trashed: ReadonlyArray<{ id?: string | null; hasText: boolean }>;
        /** …and the ids they got back, in the same order. */
        restoredIds: readonly string[];
    },
): T[] | null => {
    const { oldNoteId, newNoteId, trashed, restoredIds } = restore;
    const byOldId = new Map<string, string>();
    trashed.forEach((recording, index) => {
        if (recording.id && restoredIds[index]) byOldId.set(recording.id, restoredIds[index]);
    });
    const ofNote = items.filter((item) => item.noteId === oldNoteId);
    if (!ofNote.length) return null;
    // An older trash entry: only an unambiguous pair.
    let legacy: { recordingId: string; to: string } | null = null;
    const unknown = ofNote.filter((item) => !byOldId.has(item.recordingId));
    const legacyCandidates = trashed
        .map((recording, index) => ({ recording, to: restoredIds[index] }))
        .filter(({ recording, to }) => !recording.id && !recording.hasText && !!to);
    if (unknown.length === 1 && legacyCandidates.length === 1 && trashed.every((recording) => !recording.id)) {
        legacy = { recordingId: unknown[0].recordingId, to: legacyCandidates[0].to };
    }
    let changed = false;
    const next = items.map((item) => {
        if (item.noteId !== oldNoteId) return item;
        const to = byOldId.get(item.recordingId) ?? (legacy && legacy.recordingId === item.recordingId ? legacy.to : undefined);
        if (!to) return item;
        changed = true;
        return { ...item, noteId: newNoteId, recordingId: to };
    });
    if (!changed) return null;
    // The restored note may already have an entry for the same recording: one stays (the one with a kept transcript).
    const seen = new Map<string, number>();
    const result: T[] = [];
    for (const item of next) {
        const key = JSON.stringify([item.noteId, item.recordingId]);
        const at = seen.get(key);
        if (at === undefined) {
            seen.set(key, result.length);
            result.push(item);
        } else if (!(result[at] as { transcript?: unknown }).transcript && (item as { transcript?: unknown }).transcript) {
            result[at] = item;
        }
    }
    return result;
};

export type ParsedQueue = {
    items: unknown[];
    /** The stored value was not a readable list: it must be kept aside before anything is written. */
    damaged: boolean;
};

/**
 * Reads the stored queue. A damaged value (cut off by a crash, not a list)
 * never throws: whatever complete entries it still holds are recovered, and
 * the caller keeps the original aside.
 */
export const parsePendingQueue = (raw: string | null | undefined): ParsedQueue => {
    if (!raw) return { items: [], damaged: false };
    try {
        const value: unknown = JSON.parse(raw);
        if (Array.isArray(value)) return { items: value, damaged: false };
        return { items: [], damaged: true };
    } catch {
        return { items: salvageObjects(raw), damaged: true };
    }
};

/** Complete top-level objects of a list cut off in the middle. */
const salvageObjects = (raw: string): unknown[] => {
    const text = raw.trimStart();
    if (!text.startsWith('[')) return [];
    const found: unknown[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 1; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') {
            if (depth === 0) start = i;
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0 && start >= 0) {
                try { found.push(JSON.parse(text.slice(start, i + 1))); } catch { /* not a whole entry */ }
                start = -1;
            }
            if (depth < 0) break;
        } else if (ch === ']' && depth === 0) break;
    }
    return found;
};
