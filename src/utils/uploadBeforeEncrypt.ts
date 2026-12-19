/**
 * Cloud transcription of a new recording goes out before its encrypted copy
 * is written.
 *
 * The encrypted copy (AudioService.saveAudioFile) is made in JS: the whole file
 * is encrypted in one synchronous call (estimated from the same code under
 * node: roughly half a second per minute of audio on a mid-range phone, a few
 * times that on a slow one; tens of seconds for an hour). Nothing else runs in JS
 * meanwhile, so a request started after it waits the whole time, and a request
 * started at the same moment may not get out either. So the upload of the
 * plain recording (in the app's cache, where it already is) starts first. Once
 * the request has been handed to the network layer, the native side does the
 * upload and the encryption runs in parallel.
 *
 * Only for a request that asks nothing on the way: cloud consent already
 * given, online, not a protected note, not the phone's model, not a meeting.
 * Everything else keeps the old order (stored, queued, then asked).
 *
 * The plain file may go only once both are over, and only if the encrypted
 * copy was written. Otherwise it is all that is left of the recording.
 *
 * The recording is written into the intake journal (services/recordingIntake)
 * with its id before the request goes out. Killed between the upload and the
 * end of the encrypted copy, the next start stores and queues it from the
 * journal under that same id, so the retry carries the same Idempotency-Key
 * and the server answers from its store instead of charging the minutes again.
 * The start-up offer of unfinished recordings (services/recordingRecovery)
 * leaves journalled files alone: otherwise it would make a second note under a
 * new id.
 *
 * Pure: tested under node (tests/uploadBeforeEncrypt.test.cjs).
 */

/**
 * Whether the upload can start before the recording is stored. The checks run
 * one by one and stop at the first "no": the consent check runs only for a
 * note that may go to the cloud at all (for a protected one it would show its
 * refusal). A check that fails means "no": the old order is always safe.
 */
export const decideUploadBeforeEncrypt = async (
    facts: {
        /** "To text" is on for this recording. */
        transcribe: boolean;
        /** A meeting: its parts are stored and transcribed one by one. */
        meeting: boolean;
        /** Protected notes never leave the phone. */
        protectedNote: boolean;
    },
    checks: {
        /** The phone's model transcribes (chosen, or offline with the model ready). */
        onDevice: () => Promise<boolean>;
        /** Cloud consent already given, and no "private note" question to ask. */
        consentWithoutPrompt: () => Promise<boolean>;
        offline: () => Promise<boolean>;
    },
): Promise<boolean> => {
    if (!facts.transcribe || facts.meeting || facts.protectedNote) return false;
    try {
        if (await checks.onDevice()) return false;
        if (!(await checks.consentWithoutPrompt())) return false;
        return !(await checks.offline());
    } catch {
        return false;
    }
};

/**
 * If the request never says it has gone (another route, an error before the
 * upload, a slow sign-in), the encrypted copy is not held back for longer than
 * this: the recording must be stored soon.
 */
export const SAVE_WAIT_FOR_UPLOAD_MS = 4000;

export type UploadThenSave<T, S> = {
    /** Never rejects: an error becomes `onTranscriptionError`'s result. */
    transcription: Promise<T>;
    /** The encrypted copy; rejects when it could not be written. */
    saved: Promise<S>;
    /** Both are over. `saved`: whether the plain file may now be deleted. */
    settled: Promise<{ saved: boolean }>;
};

type Timer = { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const realTimer: Timer = {
    set: (run, ms) => setTimeout(run, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Starts the transcription; the save starts once the request has been sent
 * (`onSent`), the transcription is over, or `maxWaitMs` has passed, whichever
 * comes first, and only once.
 */
export const startUploadThenSave = <T, S>(options: {
    transcribe: (onSent: () => void) => Promise<T>;
    save: () => Promise<S>;
    onTranscriptionError: (error: unknown) => T;
    maxWaitMs?: number;
    timer?: Timer;
}): UploadThenSave<T, S> => {
    const timer = options.timer ?? realTimer;
    let startSave!: () => void;
    const saveCanStart = new Promise<void>((resolve) => { startSave = resolve; });
    const handle = timer.set(() => startSave(), options.maxWaitMs ?? SAVE_WAIT_FOR_UPLOAD_MS);
    const saved = saveCanStart.then(() => {
        timer.clear(handle);
        return options.save();
    });
    let transcription: Promise<T>;
    try {
        transcription = options.transcribe(() => startSave());
    } catch (error) {
        transcription = Promise.reject(error);
    }
    transcription = transcription
        .catch((error) => options.onTranscriptionError(error))
        .finally(() => startSave());
    const settled = Promise.allSettled([transcription, saved])
        .then(([, save]) => ({ saved: save.status === 'fulfilled' }));
    // Awaited by the caller in its own time: never an unhandled rejection meanwhile.
    saved.catch(() => undefined);
    return { transcription, saved, settled };
};
