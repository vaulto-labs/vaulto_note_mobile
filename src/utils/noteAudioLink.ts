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
