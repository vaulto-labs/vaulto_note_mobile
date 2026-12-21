/**
 * Which recording the note editor's pill plays.
 *
 * Recordings made on this device are rows of voice_recordings. A voice note
 * recorded on another device arrives by sync with its audio in
 * notes.audio_file_path only (stored encrypted with this device's key, like a
 * local recording), so without a row the pill was missing and the synced
 * audio could not be played. That file is used when the note has no local
 * recording rows: nothing is written to the database, so sync, transcription
 * and minutes are untouched.
 */

export interface PlayableRecordingRow {
    id: string;
    file_path: string;
    duration: number;
    created_at: string;
}

export interface PlayableNoteAudio {
    id: string;
    audio_file_path?: string | null;
    audio_duration?: number | null;
    created_at?: string | null;
}

/** Id given to the note's own (synced) audio; never a voice_recordings row. */
export const noteAudioRecordingId = (noteId: string): string => `note-audio:${noteId}`;

/**
 * The newest local recording; otherwise the note's own audio file, if any.
 */
export const pickPlayableRecording = <R extends PlayableRecordingRow>(
    recordings: readonly R[],
    note?: PlayableNoteAudio | null,
): R | PlayableRecordingRow | null => {
    const latest = recordings.reduce<R | null>(
        (best, rec) => (!best || (rec.created_at || '') > (best.created_at || '') ? rec : best),
        null,
    );
    if (latest) return latest;
    const path = typeof note?.audio_file_path === 'string' ? note.audio_file_path.trim() : '';
    if (!note || !path) return null;
    const duration = Number(note.audio_duration);
    return {
        id: noteAudioRecordingId(note.id),
        file_path: path,
        duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
        created_at: note.created_at || '',
    };
};
