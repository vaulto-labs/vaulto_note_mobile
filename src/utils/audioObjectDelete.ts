/**
 * Removing one exact recording from the server (DELETE …/audio/object).
 *
 * The server names each stored recording with an opaque `audio_object_id`; a
 * deletion carries the id of the recording the person deleted, so a newer one
 * another device has put in its place stays. Servers that predate it send no
 * id: nothing is queued then, and a deletion travels as before (the push of
 * has_audio=false, or the next recording's commit).
 *
 * Pure: no React Native imports.
 */

/** The id as the server gives it; null for a missing, empty or malformed one (never sent). */
export const audioObjectIdFrom = (value: unknown): string | null => (
    typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= 64 ? value : null
);

/**
 * deleted: that recording is not on the server any more.
 * replaced: the server holds another recording; it stays.
 * obsolete: nothing to delete there (no such note, the vault was reset).
 * unsupported: this server cannot do it; not asked again in this run.
 * later: no clear answer; the same id is sent again after a pause.
 */
export type AudioObjectDeleteOutcome = 'deleted' | 'replaced' | 'obsolete' | 'unsupported' | 'later';

/** Only an answer that says so means the recording is gone (not, say, a proxy's page with 200). */
export const outcomeOfDeleteAnswer = (data: unknown): AudioObjectDeleteOutcome => {
    const note = data as { audio_available?: unknown; audio_object_id?: unknown } | null | undefined;
    return !!note && typeof note === 'object' && note.audio_available === false && note.audio_object_id == null
        ? 'deleted'
        : 'later';
};

export const outcomeOfDeleteError = (error: unknown): AudioObjectDeleteOutcome => {
    const response = (error as { response?: { status?: number; data?: any } } | null)?.response;
    const detail = response?.data?.detail;
    const code = typeof detail === 'string' ? detail : detail?.error;
    switch (response?.status) {
        case 404:
            if (code === 'Note not found') return 'obsolete';
            // The framework's own answer for an unknown path; any other 404 may be a proxy's.
            return code === 'Not Found' ? 'unsupported' : 'later';
        case 405:
        case 422:
            return 'unsupported';
        case 409:
            if (code === 'audio_object_mismatch') return 'replaced';
            return code === 'vault_generation_mismatch' ? 'obsolete' : 'later';
        default:
            return 'later';
    }
};

type ServerAudioFields = {
    deleted?: boolean;
    has_audio?: boolean;
    audio_available?: boolean;
    audio_object_id?: string | null;
    audio_size_bytes?: number | null;
    audio_sha256?: string | null;
    audio_duration?: number | null;
};

/**
 * A server note as this phone should see it while a deletion waits to go up:
 * the deleted recording is not the note's audio, although the server still has
 * it (or has just dropped it and still says has_audio). Without this a pull
 * would download the recording back. Another recording is left as it is; an
 * unnamed one counts as the deleted one, as before ids existed.
 */
export const withoutDeletedAudio = <T extends ServerAudioFields>(
    serverNote: T,
    local: { has_audio?: boolean | number | null; audio_delete_object_id?: string | null } | null | undefined,
): T => {
    const deletedId = local?.audio_delete_object_id;
    if (!deletedId || serverNote.deleted) return serverNote;
    const serverId = audioObjectIdFrom(serverNote.audio_object_id);
    if (serverNote.audio_available && serverId && serverId !== deletedId) return serverNote;
    return {
        ...serverNote,
        has_audio: !!local?.has_audio,
        audio_available: false,
        audio_object_id: null,
        audio_size_bytes: null,
        audio_sha256: null,
        audio_duration: null,
    };
};
