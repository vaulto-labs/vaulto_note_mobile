/**
 * Which recording is the note's own audio (notes.audio_file_path).
 *
 * The sync uploads a note's audio only from that path (SyncService.syncAudioBlobs);
 * rows in voice_recordings never leave the phone by themselves. A recording that
 * lands in a note somebody else created first (the editor saved the typed title
 * or the text shown at the server's answer while the copy was still being
 * encrypted) got only a row and the microphone mark: the note looked fine here
 * and came to every other device without sound.
 *
 * Rules: a recording becomes the note's audio only when the note has none of its
 * own yet, here or on the server. A note whose path is empty while the server
 * holds its audio (audio_remote) is waiting for that audio to be downloaded:
 * taking a new recording as its audio would replace the one on the server.
 */

export type NoteAudioSlot = {
    audio_file_path?: string | null;
    audio_remote?: number | boolean | null;
    deleted?: number | boolean | null;
    pending_server_delete?: number | boolean | null;
};

export type LinkedAudio = { audio_file_path: string; audio_duration: number };

/** The note has no audio of its own anywhere: a recording stored for it may become it. */
export const noteAudioSlotFree = (note: NoteAudioSlot | null | undefined): boolean => (
    !!note
    && !note.deleted
    && !note.pending_server_delete
    && !(note.audio_file_path || '').trim()
    && !note.audio_remote
);

/**
 * What a recording just stored for an existing note adds to the note itself:
 * its path and length when the note has no audio of its own yet, nothing
 * otherwise (a second recording stays one of the note's recordings).
 */
export const linkRecordingAsNoteAudio = (
    note: NoteAudioSlot | null | undefined,
    recording: { filePath: string | null | undefined; duration?: number | null },
): LinkedAudio | null => {
    const filePath = (recording.filePath || '').trim();
    if (!filePath || !noteAudioSlotFree(note)) return null;
    const duration = Number(recording.duration);
    return { audio_file_path: filePath, audio_duration: Number.isFinite(duration) && duration > 0 ? duration : 0 };
};

export type UnlinkedRecordingRow = {
    note_id: string;
    file_path: string | null;
    duration?: number | null;
    created_at?: string | null;
};

/**
 * Notes left with the microphone mark but without their own audio (the race
 * above, before it was fixed): each gets its latest recording whose file is
 * still on this phone. `rows` are the recordings of such notes (already
 * filtered in SQL: has_audio, no path, nothing on the server, not deleted).
 * A recording the person deleted has no row any more, and a note whose last
 * recording was deleted has no microphone mark, so nothing deleted comes back.
 */
export const repairsForUnlinkedAudio = (
    rows: UnlinkedRecordingRow[],
    fileExists: (path: string) => boolean,
): Array<{ noteId: string } & LinkedAudio> => {
    const latest = new Map<string, UnlinkedRecordingRow>();
    for (const row of rows) {
        const path = (row.file_path || '').trim();
        if (!row.note_id || !path || !fileExists(path)) continue;
        const current = latest.get(row.note_id);
        if (!current || (row.created_at || '') > (current.created_at || '')) latest.set(row.note_id, row);
    }
    const repairs: Array<{ noteId: string } & LinkedAudio> = [];
    for (const [noteId, row] of latest) {
        const linked = linkRecordingAsNoteAudio({}, { filePath: row.file_path, duration: row.duration });
        if (linked) repairs.push({ noteId, ...linked });
    }
    return repairs;
};

export type NoteRecordingPath = {
    id: string;
    file_path: string | null;
    duration?: number | null;
    created_at?: string | null;
};

/**
 * The recording whose file was replaced by the note's own audio downloaded
 * again (the local file was lost, the sync fetched the blob into a new file):
 * notes.audio_file_path moved, the recording row still names the old, missing
 * file, and the phrase player said "Could not play this recording".
 *
 * Only a recording whose file is gone can be it, and only while no recording
 * already plays the note's audio, and only one of the note's length (within
 * 10%, at least 2 s) when both lengths are known. Of several such recordings
 * the closest length wins; without a length, the earliest one, which is the
 * one a new note takes as its audio.
 */
export const recordingForNoteAudio = <R extends NoteRecordingPath>(
    rows: readonly R[],
    note: { audio_file_path?: string | null; audio_duration?: number | null } | null | undefined,
    fileExists: (path: string) => boolean,
): R | null => {
    const notePath = (note?.audio_file_path || '').trim();
    if (!notePath || rows.length === 0) return null;
    if (rows.some((row) => (row.file_path || '').trim() === notePath)) return null;
    if (!fileExists(notePath)) return null;
    const missing = rows.filter((row) => {
        const path = (row.file_path || '').trim();
        return !path || !fileExists(path);
    });
    const noteDuration = Number(note?.audio_duration);
    const noteLength = Number.isFinite(noteDuration) && noteDuration > 0 ? noteDuration : null;
    const lengthOf = (row: R) => {
        const duration = Number(row.duration);
        return Number.isFinite(duration) && duration > 0 ? duration : null;
    };
    // A recording of another length is not the note's audio (a second recording
    // whose file was lost, the note's own one deleted earlier): it keeps its
    // missing file rather than playing, and taking the timings of, other audio.
    const tolerance = noteLength == null ? 0 : Math.max(2, noteLength * 0.1);
    const candidates = missing.filter((row) => {
        const length = lengthOf(row);
        return noteLength == null || length == null || Math.abs(length - noteLength) <= tolerance;
    });
    if (candidates.length <= 1) return candidates[0] ?? null;
    const byAge = [...candidates].sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
    if (noteLength == null) return byAge[0];
    const gap = (row: R) => {
        const length = lengthOf(row);
        return length == null ? Infinity : Math.abs(length - noteLength);
    };
    return byAge.reduce((best, row) => (gap(row) < gap(best) ? row : best), byAge[0]);
};

export type NoteAudioAfterDelete = { has_audio: boolean; audio_file_path: string; audio_duration: number };

const samePath = (a: string | null | undefined, b: string | null | undefined): boolean => {
    const clean = (value: string | null | undefined) => (value || '').trim().replace(/^file:\/\/\/?/, '/').replace(/\/+/g, '/');
    return !!clean(a) && clean(a) === clean(b);
};

/**
 * What the note's own audio becomes once the person deleted one of its
 * recordings (`remaining`: the recordings left whose files are still on this
 * phone, any order). Null: the note's audio stays as it is.
 *
 * The deleted recording was the note's audio (or the note had none of its own):
 * the latest recording left becomes it. Its upload replaces the deleted one on
 * the server (the commit removes the old blob) and other phones download the new
 * one. Only clearing the path left the server copy in place, and with
 * audio_remote still set the sync downloaded the deleted recording back.
 * Nothing left: the note has no audio, and the push of has_audio=false makes the
 * server drop its copy (sync_service orphaned_audio_keys).
 *
 * Deleting another recording leaves the note's audio alone (it used to clear
 * the path, so the sync downloaded the same audio again as a second file).
 */
export const noteAudioAfterRecordingDeleted = (
    note: NoteAudioSlot | null | undefined,
    deletedPath: string,
    remaining: Array<{ file_path: string | null | undefined; duration?: number | null; created_at?: string | null }>,
): NoteAudioAfterDelete | null => {
    if (!note || note.deleted || note.pending_server_delete) return null;
    const ownPath = (note.audio_file_path || '').trim();
    const deletedOwn = samePath(ownPath, deletedPath);
    if (!deletedOwn && (ownPath || note.audio_remote)) return null;
    let latest: (typeof remaining)[number] | null = null;
    for (const row of remaining) {
        const path = (row.file_path || '').trim();
        if (!path || samePath(path, deletedPath)) continue;
        if (!latest || (row.created_at || '') > (latest.created_at || '')) latest = row;
    }
    if (!latest) return { has_audio: false, audio_file_path: '', audio_duration: 0 };
    const duration = Number(latest.duration);
    return {
        has_audio: true,
        audio_file_path: (latest.file_path || '').trim(),
        audio_duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    };
};
