/**
 * What is going on with a note's recordings that have no text yet, in one
 * word the list card and the note can show. The audio itself is always saved
 * (encrypted on the phone) before any transcription starts; these states only
 * say where its text is. Pure, no imports: tested under node.
 */

/** Why the last attempt left a recording without text (stored with its queue entry). */
export type RecordingFailure = 'offline' | 'network' | 'limit' | 'model' | 'error'
    /**
     * The server refused the audio itself (not readable as audio, empty, a
     * format it does not take: utils/audioRejected). The same answer every
     * time: never sent again on its own, only by Retry in the note.
     */
    | 'rejected'
    /**
     * Legacy: answered "no" to the old "Allow cloud AI?" question, which is
     * gone. Read like 'consent' (it goes on its own once cloud AI is on); never
     * written any more.
     */
    | 'declined'
    /**
     * Not a failure: "Cloud AI" is off in Settings and the phone's speech model
     * is not ready (utils/cloudRefusal). Kept as audio only; it goes to the
     * cloud on its own once cloud AI is on again (utils/pendingRetryPlan).
     */
    | 'consent'
    /** Not a failure: the text is there (kept encrypted) and the note inserts it when opened. */
    | 'awaitingNote';

export type RecordingStatus =
    /** Text is being made right now (cloud or on the phone). */
    | 'transcribing'
    /** No internet and no speech model on the phone: it waits for the network. */
    | 'waitingNetwork'
    /** Tried and failed (server error, minutes used up, audio the server refused): needs a retry. */
    | 'failed'
    /** Only the phone may transcribe it (protected note, "on this device") and there is no model. */
    | 'needsModel'
    /** The text is ready and waits for the note to be opened (a request for its AI, or it was busy). */
    | 'awaitingNote'
    /** Kept as audio only: cloud AI is off in Settings; it can be transcribed on the phone or cloud AI turned on. */
    | 'audioOnly'
    /** Saved, not tried yet or interrupted (the app was closed mid-way): opening the note retries it. */
    | 'queued';

export type PendingRecordingInfo = { noteId: string; recordingId: string; failure?: RecordingFailure };

export type RecordingStatusInput = {
    /** Queue entries: recordings saved without text yet. */
    pending: PendingRecordingInfo[];
    /** Recordings being transcribed right now in this app session. */
    activeRecordingIds: ReadonlySet<string>;
    /** The device definitely has no internet. */
    offline: boolean;
    /** The phone could transcribe without the network (a speech model is ready). */
    canTranscribeOnDevice: boolean;
    /**
     * "Cloud AI" in Settings, when the caller knows it. On, a recording that
     * waited for it ('consent', or a legacy 'declined' from the old question)
     * is just waiting for its turn, not "cloud AI is off". Left out (not read
     * yet): shown as audio only, as before.
     */
    cloudAIEnabled?: boolean;
    /**
     * Recordings the open note is working on right now (saving, sending,
     * putting the text in, a Retry just tapped): their outcome comes by
     * itself, so they read as 'transcribing', not "not ready · Retry". One
     * already known to be audio only (cloud AI off) still says so at once.
     */
    heldRecordingIds?: ReadonlySet<string>;
};

export const isRecordingFailure = (value: unknown): value is RecordingFailure =>
    value === 'offline' || value === 'network' || value === 'limit' || value === 'model' || value === 'error' || value === 'rejected' || value === 'awaitingNote' || value === 'declined' || value === 'consent';

/** The state of one recording still waiting for text. */
export const recordingStatusOf = (
    item: PendingRecordingInfo,
    input: Omit<RecordingStatusInput, 'pending'>,
): RecordingStatus => {
    const status = settledStatusOf(item, input);
    return status !== 'audioOnly' && status !== 'transcribing' && input.heldRecordingIds?.has(item.recordingId) ? 'transcribing' : status;
};

const settledStatusOf = (
    item: PendingRecordingInfo,
    { activeRecordingIds, offline, canTranscribeOnDevice, cloudAIEnabled }: Omit<RecordingStatusInput, 'pending'>,
): RecordingStatus => {
    if (activeRecordingIds.has(item.recordingId)) return 'transcribing';
    if (item.failure === 'model') return 'needsModel';
    // Nothing is sent any more, so the network does not matter.
    if (item.failure === 'awaitingNote') return 'awaitingNote';
    // Refused for its audio: it does not wait for the network, only for Retry.
    if (item.failure === 'rejected') return 'failed';
    // Cloud AI is off in Settings: not something that waits for the network.
    // Switched back on (or never off, for an old 'declined'), it goes on its own:
    // read like any recording waiting for its turn.
    if ((item.failure === 'declined' || item.failure === 'consent') && cloudAIEnabled !== true) return 'audioOnly';
    // Offline without a model nothing can happen until the network is back,
    // whatever the last attempt said.
    if (offline && !canTranscribeOnDevice) return 'waitingNetwork';
    if (item.failure === 'limit' || item.failure === 'error') return 'failed';
    // A dropped connection or "offline" while online now (or the phone can do it):
    // the next attempt is expected to work.
    return 'queued';
};

// The most useful thing to say about a note with several such recordings.
const PRIORITY: RecordingStatus[] = ['transcribing', 'failed', 'needsModel', 'waitingNetwork', 'awaitingNote', 'audioOnly', 'queued'];

/** One status per note id, only for notes that have a recording without text. */
export const noteRecordingStatuses = (input: RecordingStatusInput): Map<string, RecordingStatus> => {
    const result = new Map<string, RecordingStatus>();
    for (const item of input.pending) {
        const status = recordingStatusOf(item, input);
        const current = result.get(item.noteId);
        if (!current || PRIORITY.indexOf(status) < PRIORITY.indexOf(current)) result.set(item.noteId, status);
    }
    return result;
};

/** The failure to remember after an attempt that left the recording without text. */
export const recordingFailureFor = ({ offline, networkError, limitOrAuth, modelRequired, cloudOff, rejected }: {
    /** "Cloud AI" is off in Settings (and no model on the phone): kept as audio only. */
    cloudOff?: boolean;
    offline: boolean;
    networkError: boolean;
    limitOrAuth: boolean;
    modelRequired: boolean;
    /** The server refused the audio itself (utils/audioRejected): not sent again on its own. */
    rejected?: boolean;
}): RecordingFailure => {
    if (cloudOff) return 'consent';
    if (modelRequired) return 'model';
    if (offline) return 'offline';
    if (networkError) return 'network';
    if (limitOrAuth) return 'limit';
    if (rejected) return 'rejected';
    return 'error';
};

/**
 * What a new recording is queued with before anything is tried: known to be
 * audio only when "Cloud AI" is off and the phone cannot take it (checked
 * before "Transcribing…" would be shown), so the note says "Cloud AI is off"
 * from the start instead of "not ready · Retry" until the flow gets there.
 */
export const initialRecordingFailure = ({ cloudOff, modelMissing }: {
    cloudOff: boolean;
    /** Only the phone may transcribe it and the speech model is still downloading. */
    modelMissing?: boolean;
}): RecordingFailure | undefined => (cloudOff ? 'consent' : modelMissing ? 'model' : undefined);
