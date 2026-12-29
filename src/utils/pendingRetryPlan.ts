/**
 * Which queued recordings the app transcribes on its own, outside the note
 * (services/pendingTranscriptionRetry), where, and how often it tries. Pure
 * (the one import, utils/unreadableNote, is pure too): tested under node.
 *
 * Only recordings that waited for the network (or were never tried / were
 * interrupted) go automatically. Used-up minutes and a missing speech model
 * need the person to do something, a server error gets a Retry button (and
 * audio the server refused, 'rejected', is not sent again even when the note
 * is opened: retriedOnNoteOpen): those
 * stay for the note, and so does one kept while "Cloud AI" was off in Settings
 * ('consent', until it is on again or the model is ready). Meetings (many parts, each its own upload or Whisper run,
 * partial results and the minutes made from them) are left to the note, and
 * so are recordings whose text was already got and waits for the note
 * ('awaitingNote': a request for the note's AI, a note busy at the time, or a
 * recording meant for a version other than the original, whose text only the
 * note can put into that version).
 *
 * Where (backgroundTranscriptionRoute) follows the note screen: the phone's
 * speech model for "Transcribe on this phone", a local AI provider, a
 * protected note, or no internet with the model ready; the cloud otherwise.
 */
import type { RecordingFailure } from './recordingStatus';
import { isUnreadableNote } from './unreadableNote';

export type RetryJob = {
    noteId: string;
    recordingId: string;
    variantId: string;
    segments?: string[];
    failure?: RecordingFailure;
    /** A transcript already got and kept (encrypted) for the note: never sent again. */
    transcript?: string;
};

export type RetryBackoff = { attempts: number; nextAt: number };

/**
 * Pauses after a failed background attempt (the last one repeats). Passes run
 * only with the app in front, so a short cap costs little and the text comes
 * within minutes of the server being back (Android often does not report a
 * network change when only our server was unreachable).
 */
export const BACKGROUND_RETRY_DELAYS_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000];

/**
 * While anything waits in the queue and the app is in front, a pass is asked
 * for on its own after these pauses (the last one repeats), also when nothing
 * failed in the background: a recording the note queued ("Saved · text will
 * appear later"), one whose note was open or busy at the last pass. Back to
 * the start when something new is queued, the network returns or the app
 * comes to the front.
 */
export const QUEUE_POLL_DELAYS_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000];

/** The pause before the poll number `step` (0-based), the last one repeating. */
export const queuePollDelay = (step: number): number =>
    QUEUE_POLL_DELAYS_MS[Math.min(Math.max(0, Math.floor(step)), QUEUE_POLL_DELAYS_MS.length - 1)];
/** Pause between two recordings of one pass: one upload at a time, not a burst. */
export const BACKGROUND_RETRY_GAP_MS = 1500;

const AUTOMATIC: ReadonlySet<RecordingFailure | undefined> = new Set<RecordingFailure | undefined>([undefined, 'offline', 'network']);

/** Whether the app may transcribe this recording without the person asking. */
export const isBackgroundRetryable = (job: RetryJob): boolean =>
    AUTOMATIC.has(job.failure) && !job.transcript
    && !(job.segments && job.segments.length > 0);

/**
 * The words go straight into the note only for its original text; for an
 * improved version the note puts them in when opened (its versions are edited
 * by the note screen only).
 */
export const backgroundInsertsDirectly = (job: Pick<RetryJob, 'variantId'>): boolean => job.variantId === 'original';

export type BackgroundRoute = 'cloud' | 'device';

const LOCAL_PROVIDERS: ReadonlySet<string> = new Set(['local_whisper', 'local_llm', 'local']);

/**
 * Where the background transcribes a recording, as the note screen would
 * (TranscriptionService.transcribeAudio), or null when it cannot now: the
 * phone is required and its model is missing (the note asks for the download),
 * or the cloud is the way and there is no internet.
 */
export const backgroundTranscriptionRoute = (state: {
    /** "Transcribe on this phone" is on. */
    onDeviceSetting: boolean;
    /** The note is protected: its audio never leaves the phone. */
    protectedNote: boolean;
    provider: string;
    /** The speech model file is on the phone. */
    modelDownloaded: boolean;
    /** The model is there and local models are switched on (the offline fallback). */
    localSpeechReady: boolean;
    offline: boolean;
}): BackgroundRoute | null => {
    if (state.onDeviceSetting || state.protectedNote) return state.modelDownloaded ? 'device' : null;
    if (state.offline && state.localSpeechReady) return 'device';
    if (LOCAL_PROVIDERS.has(state.provider)) return state.modelDownloaded ? 'device' : null;
    return state.offline ? null : 'cloud';
};

/**
 * What the background does with a recording headed for the cloud, decided on
 * the phone before anything is asked of the server (GET /ai/provider): with
 * cloud AI on (the default) it goes; with it switched off in Settings, the
 * phone's speech model takes it when ready (as the note falls back to it);
 * otherwise it waits as audio only ('cloudOff': marked 'consent', no network
 * call, no poll) until cloud AI is on again or the model is ready. Other
 * routes pass.
 */
export const backgroundRouteWithCloud = (state: {
    route: BackgroundRoute | null;
    /** Cloud AI may be used for this recipient (services/cloudAIConsent). */
    cloudAllowed: boolean;
    localSpeechReady: boolean;
}): BackgroundRoute | 'cloudOff' | null => {
    if (state.route !== 'cloud' || state.cloudAllowed) return state.route;
    return state.localSpeechReady ? 'device' : 'cloudOff';
};

/**
 * Recordings that wait for cloud AI ('consent', or a legacy 'declined') may
 * go again: it is on, or the speech model is ready on the phone.
 */
export const cloudWaitEnded = (state: { cloudAllowed: boolean; localSpeechReady: boolean }): boolean =>
    state.cloudAllowed || state.localSpeechReady;

/**
 * Recordings that wait for the phone's speech model may go again. Only when an
 * ordinary note is transcribed on the phone too: with the cloud as the way, a
 * file too long for it would just be refused and marked again.
 */
export const modelWaitEnded = (state: { route: BackgroundRoute | null; localSpeechReady: boolean }): boolean =>
    state.route === 'device' && state.localSpeechReady;

/**
 * Background runs on the phone that ended with the app while it was on screen
 * (what killed it: a phone short of memory, a crash in the model) before the
 * recording is left for the person: never a crash at every launch. Runs the
 * app left the screen during are not counted (createDeviceRunCounter).
 */
export const MAX_INTERRUPTED_DEVICE_ATTEMPTS = 2;

/** A background run on the phone may start for a recording interrupted this many times. */
export const deviceAttemptAllowed = (interrupted: number | undefined): boolean =>
    (interrupted ?? 0) < MAX_INTERRUPTED_DEVICE_ATTEMPTS;

/**
 * Which running phone runs count as "the app may die of this one". A run is
 * counted (`change(id, +1)`, kept on disk) while the app is in front and
 * uncounted (`-1`) as soon as it goes to the background: from there the person
 * may swipe the app away or the system may reclaim it, and neither is a reason
 * to give up on the recording. Back in front it is counted again; `end` takes
 * off what is still counted. What is left on disk after a restart are runs the
 * app died during while on screen (out of memory, a crash in the model).
 * Background passes never start a run on the phone from the background.
 */
export const createDeviceRunCounter = (change: (recordingId: string, delta: 1 | -1) => unknown) => {
    const counted = new Map<string, boolean>();
    let away = false;
    return {
        /** Resolves once the count is stored (before the model starts). */
        begin: (recordingId: string): Promise<unknown> => {
            counted.set(recordingId, !away);
            return Promise.resolve(away ? undefined : change(recordingId, 1));
        },
        end: (recordingId: string): Promise<unknown> => {
            const wasCounted = counted.get(recordingId) === true;
            counted.delete(recordingId);
            return Promise.resolve(wasCounted ? change(recordingId, -1) : undefined);
        },
        /** React Native's AppState: 'background' uncounts, 'active' counts again. */
        appState: (state: string): void => {
            const nextAway = state === 'background';
            if (state !== 'active' && !nextAway) return;
            if (nextAway === away) return;
            away = nextAway;
            for (const [recordingId, isCounted] of [...counted]) {
                if (away && isCounted) {
                    counted.set(recordingId, false);
                    void Promise.resolve(change(recordingId, -1)).catch(() => undefined);
                } else if (!away && !isCounted) {
                    counted.set(recordingId, true);
                    void Promise.resolve(change(recordingId, 1)).catch(() => undefined);
                }
            }
        },
    };
};

/** The pause after giving the phone's model to the person (not a failure: no growing pause). */
export const BACKGROUND_YIELD_PAUSE_MS = 60_000;

export const yieldedBackoff = (previous: RetryBackoff | undefined, now: number): RetryBackoff => ({
    attempts: previous?.attempts ?? 0,
    nextAt: now + BACKGROUND_YIELD_PAUSE_MS,
});

/** The recordings to try now, in queue order, each once. */
export const selectBackgroundRetryJobs = <T extends RetryJob>(jobs: readonly T[], state: {
    now: number;
    backoff: ReadonlyMap<string, RetryBackoff>;
    /** Being transcribed (or claimed) elsewhere right now. */
    busyRecordingIds: ReadonlySet<string>;
    /** Open in an editor: that screen retries them itself. */
    openNoteIds: ReadonlySet<string>;
    /** Looked at this session and left for the note (protected, hidden, gone). */
    skippedRecordingIds?: ReadonlySet<string>;
}): T[] => {
    const seen = new Set<string>();
    return jobs.filter((job) => {
        if (seen.has(job.recordingId)) return false;
        seen.add(job.recordingId);
        if (!isBackgroundRetryable(job)) return false;
        if (state.busyRecordingIds.has(job.recordingId) || state.openNoteIds.has(job.noteId)) return false;
        if (state.skippedRecordingIds?.has(job.recordingId)) return false;
        const wait = state.backoff.get(job.recordingId);
        return !wait || wait.nextAt <= state.now;
    });
};

/** The pause after one more failed attempt. */
export const nextBackoff = (previous: RetryBackoff | undefined, now: number): RetryBackoff => {
    const attempts = (previous?.attempts ?? 0) + 1;
    const delay = BACKGROUND_RETRY_DELAYS_MS[Math.min(attempts, BACKGROUND_RETRY_DELAYS_MS.length) - 1];
    return { attempts, nextAt: now + delay };
};

/**
 * The network came back: recordings that only waited for it go at once. One
 * that failed on the way while online keeps its pause (the server may be down).
 */
export const clearOfflineBackoff = (backoff: Map<string, RetryBackoff>, jobs: readonly RetryJob[]): void => {
    for (const job of jobs) {
        if (job.failure === 'offline' || job.failure === undefined) backoff.delete(job.recordingId);
    }
};

/** Milliseconds until the next paused recording may go, or null when none waits. */
export const nextWakeDelay = (jobs: readonly RetryJob[], backoff: ReadonlyMap<string, RetryBackoff>, now: number): number | null => {
    let earliest: number | null = null;
    for (const job of jobs) {
        if (!isBackgroundRetryable(job)) continue;
        const wait = backoff.get(job.recordingId);
        if (!wait || wait.nextAt <= now) continue;
        earliest = earliest === null ? wait.nextAt : Math.min(earliest, wait.nextAt);
    }
    return earliest === null ? null : earliest - now;
};

/**
 * The note's quick retries after a dropped upload wait (without using up an
 * attempt) while another recording or AI step of the note runs, but at most
 * this many times in a row: a flag that never clears under load must not keep
 * the retries, and the "text will appear later" that ends them, away for good.
 */
export const NOTE_RETRY_MAX_POSTPONES = 10;

export const mayPostponeNoteRetry = (postponedSoFar: number): boolean => postponedSoFar < NOTE_RETRY_MAX_POSTPONES;

/**
 * When the next background pass should run, or null when nothing in the queue
 * can go on its own: the earliest paused recording, or the queue poll
 * (queuePollDelay) while recordings wait without a pause (queued by the note,
 * open or claimed at the last pass). Recordings left for the note this session
 * do not keep the poll going.
 */
export const nextPassDelay = (
    jobs: readonly RetryJob[],
    state: {
        backoff: ReadonlyMap<string, RetryBackoff>;
        now: number;
        pollStep: number;
        skippedRecordingIds?: ReadonlySet<string>;
    },
): number | null => {
    const waiting = jobs.filter((job) => isBackgroundRetryable(job) && !state.skippedRecordingIds?.has(job.recordingId));
    if (!waiting.length) return null;
    const poll = queuePollDelay(state.pollStep);
    const paused = nextWakeDelay(waiting, state.backoff, state.now);
    return paused === null ? poll : Math.min(paused, poll);
};

/**
 * Minutes used up, a guest out of trial, a session that needs signing in again:
 * known by the HTTP status or by the exact error the transcription service
 * returns for them, never by a word that happens to be in a message.
 */
const LIMIT_OR_AUTH_ERRORS: ReadonlySet<string> = new Set([
    'Usage limit reached',
    'Session expired. Please sign in again.',
    'Sign in required to use Vaulto AI.',
]);

/** The HTTP status of a failed attempt: the service's own, or one in "API error: 401 - …" (a custom provider). */
export const failureStatus = (result: { httpStatus?: number; error?: string }): number | undefined => {
    if (typeof result.httpStatus === 'number') return result.httpStatus;
    const match = /^API error: (\d{3})\b/.exec(result.error || '');
    return match ? Number(match[1]) : undefined;
};

export const isLimitOrAuthFailure = (result: { httpStatus?: number; error?: string }): boolean => {
    const status = failureStatus(result);
    if (status === 401 || status === 402 || status === 403) return true;
    return LIMIT_OR_AUTH_ERRORS.has((result.error || '').trim());
};

/** Too many requests: the same recording may go again after a pause. */
export const isRateLimited = (result: { httpStatus?: number; error?: string }): boolean => failureStatus(result) === 429;

export type AttemptOutcome =
    /** Text (or definite silence) came back. */
    | { kind: 'done' }
    /** Try this one again later; the rest of the pass goes on unless `stopPass`. */
    | { kind: 'later'; failure: RecordingFailure; stopPass: boolean }
    /**
     * Left for the person (Retry in the note); with `stopPass` nothing else is
     * tried now either. 'consent': cloud AI was switched off in Settings
     * meanwhile: it waits as audio only.
     */
    | { kind: 'failed'; failure: RecordingFailure; stopPass: boolean };

/** What one background attempt means for the queue and for the rest of the pass. */
export const classifyAttempt = (result: {
    success: boolean;
    cloudOff?: boolean;
    networkError: boolean;
    offline: boolean;
    limitOrAuth: boolean;
    /** 429: the service asks to slow down, the recording goes again after a pause. */
    rateLimited?: boolean;
    /** The server refused the audio itself (utils/audioRejected): the same answer every time. */
    rejected?: boolean;
}): AttemptOutcome => {
    if (result.success) return { kind: 'done' };
    // The same for every recording headed for the cloud: the pass ends.
    if (result.cloudOff) return { kind: 'failed', failure: 'consent', stopPass: true };
    // Minutes used up, a guest out of trial, an expired session: the same for
    // every recording, so the pass ends here.
    if (result.limitOrAuth) return { kind: 'failed', failure: 'limit', stopPass: true };
    if (result.offline) return { kind: 'later', failure: 'offline', stopPass: true };
    if (result.networkError || result.rateLimited) return { kind: 'later', failure: 'network', stopPass: true };
    // About this file only: the rest of the pass goes on; it is never sent on its own again.
    if (result.rejected) return { kind: 'failed', failure: 'rejected', stopPass: false };
    return { kind: 'failed', failure: 'error', stopPass: false };
};

/**
 * Whether opening the note sends this recording again on its own: every one
 * but a recording whose audio the server refused ('rejected', the same answer
 * every time; Retry in the note still sends it). Words already got (kept for
 * the note, or in the recording) still go in or leave the queue.
 */
export const retriedOnNoteOpen = (entry: { failure?: RecordingFailure; transcriptKept: boolean; recordingHasText: boolean }): boolean =>
    entry.failure !== 'rejected' || entry.transcriptKept || entry.recordingHasText;

/** What the background does with a queue entry it is about to look at. */
export type PendingEntryAction =
    /** The recording already has its text (saved before the note was written): it leaves the queue, nothing is inserted. */
    | 'drop'
    /** The text is kept for the note: nothing is sent. */
    | 'leaveForNote'
    | 'transcribe';

type WritableNote = {
    title?: string | null;
    content?: string | null;
    deleted?: boolean;
    locked?: boolean;
    is_protected?: boolean;
    privacy?: string | null;
    storage_scope?: string | null;
};

/**
 * The background may send this note's recording and put words into it: the
 * same checks at the start of a pass (before any audio is sent) and right
 * before the write. Never a deleted, locked or hidden note, nor one this phone
 * cannot decrypt ("[Encrypted]" in its text: writing would replace the real,
 * still recoverable ciphertext with the placeholder for good). For the cloud
 * also never a protected note; on the phone it is fine (as in the note).
 * Private ("only on this device") notes go like any other: cloud AI is on by
 * default and nothing is asked (services/cloudAIConsent).
 */
export const backgroundMayWriteNote = async (
    note: WritableNote | null | undefined,
    /** 'device': nothing leaves the phone, so protected notes are fine too. */
    route: BackgroundRoute = 'cloud',
): Promise<boolean> => {
    if (!note || note.deleted || note.locked || note.privacy === 'hidden') return false;
    if (isUnreadableNote(note)) return false;
    if (route === 'device') return true;
    return !note.is_protected;
};

export const pendingEntryAction = (entry: { recordingHasText: boolean; transcriptKept: boolean }): PendingEntryAction => {
    // A transcript is kept with the entry only when the note could not be
    // written (commitTranscript, or a note left before its text went in): it
    // still has to go in, also when the recording holds the words as well (a
    // crash between keeping it and putting the recording back, or the note
    // screen saving the recording first). The note checks its text before
    // inserting, so the words never go in twice.
    if (entry.transcriptKept) return 'leaveForNote';
    if (entry.recordingHasText) return 'drop';
    return 'transcribe';
};

/** Letters and digits only, lower case, single spaces: text compared across formatting. */
const comparableWords = (text: string): string =>
    (text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Whether a note's text (plain, as shown) already holds these words: the
 * guard that keeps a transcript from going into a note twice.
 */
export const bodyHasTranscript = (bodyPlainText: string, words: string): boolean => {
    const needle = comparableWords(words);
    // Whole words only: "да" is not in "когда", "art" not in "restart" - a
    // short recording would otherwise be dropped as if it were already there.
    return !!needle && ` ${comparableWords(bodyPlainText)} `.includes(` ${needle} `);
};

/**
 * What happens to a transcript that came back after the person left its note
 * (or the screen moved to another note): the editor that would insert it is
 * gone, so its result means nothing.
 * - 'inBody': the stored note already has the words (inserted before leaving);
 * - 'write': the words go into the stored note directly (its original text,
 *   at the end, as the editor would add them);
 * - 'keepForNote': kept (encrypted) with the queue entry, the note inserts it
 *   when opened: a version other than the original (only the note edits
 *   those), or words meant for the note's AI.
 */
export type TranscriptDelivery = 'inBody' | 'write' | 'keepForNote';

export const transcriptDeliveryAfterLeaving = (state: {
    variantId: string;
    /** The words go to the note's AI (a request), not in as text. */
    forNoteAI: boolean;
    /** The stored text of the target already holds the words. */
    textInBody: boolean;
}): TranscriptDelivery => {
    if (state.variantId !== 'original' || state.forNoteAI) return 'keepForNote';
    return state.textInBody ? 'inBody' : 'write';
};

/**
 * Notes left by the defect this fixes: the transcript saved with the
 * recording, the queue entry gone, the note's text empty. Opening such a note
 * puts the words in once, oldest recording first. Only when the note is
 * empty (nothing the person wrote or kept can be doubled) and has no versions
 * (their words may live there), never a recording still queued (the queue
 * inserts it), never one restored before (deleting the words again keeps
 * them deleted), and never words that were a request for the note's AI ("rename
 * the note…" leaves the text empty on purpose).
 */
export const transcriptsToRestore = <T extends { id: string; transcription?: string | null; created_at?: string | null }>(state: {
    recordings: readonly T[];
    /** The stored original text and the text on screen are both empty. */
    noteEmpty: boolean;
    hasVersions: boolean;
    queuedRecordingIds: ReadonlySet<string>;
    restoredRecordingIds: ReadonlySet<string>;
    /** Words that read as a request for the note's AI (utils/voiceCommand looksLikeVoiceCommand). */
    isRequest?: (words: string) => boolean;
}): T[] => {
    if (!state.noteEmpty || state.hasVersions) return [];
    return state.recordings
        .filter((recording) => !!recording.transcription?.trim()
            && !state.queuedRecordingIds.has(recording.id)
            && !state.restoredRecordingIds.has(recording.id)
            && !state.isRequest?.(recording.transcription))
        .slice()
        .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
};

/**
 * Puts a transcript the background got into its note, in an order where a
 * crash at any point never inserts the words twice:
 * 1. the words are saved with the recording (from then on it counts as
 *    transcribed: the next pass drops its queue entry, see pendingEntryAction);
 * 2. the note is written (atomically, against its latest state);
 * 3. the queue entry goes.
 * When the note may not be written now (opened, locked, protected meanwhile)
 * or the write fails, the transcript is kept (encrypted) for the note first and
 * only then is the recording put back without text, so the note inserts it
 * when opened, without sending the audio again. A crash in between leaves the
 * words in the recording only, never twice in the note.
 */
export const commitTranscript = async (steps: {
    markTranscribed: () => Promise<void>;
    /** False: the note may not be written now. */
    insert: () => Promise<boolean>;
    keepForNote: () => Promise<void>;
    unmarkTranscribed: () => Promise<void>;
    dequeue: () => Promise<void>;
}): Promise<'inserted' | 'keptForNote'> => {
    await steps.markTranscribed();
    let inserted = false;
    let failure: unknown = null;
    try {
        inserted = await steps.insert();
    } catch (error) {
        failure = error;
    }
    if (!inserted) {
        await steps.keepForNote();
        await steps.unmarkTranscribed();
        if (failure) throw failure;
        return 'keptForNote';
    }
    await steps.dequeue();
    return 'inserted';
};

/**
 * Runs `task` one at a time: a call while it runs asks for exactly one more
 * run afterwards (a reconnect during a pass must not be lost, nor start a
 * second pass beside it).
 */
export const createSingleFlight = (task: () => Promise<void>) => {
    let running: Promise<void> | null = null;
    let again = false;
    const run = (): Promise<void> => {
        if (running) {
            again = true;
            return running;
        }
        running = (async () => {
            try {
                do {
                    again = false;
                    try {
                        await task();
                    } catch {
                        // The next trigger tries again.
                    }
                } while (again);
            } finally {
                running = null;
            }
        })();
        return running;
    };
    return { run, isRunning: () => running !== null };
};

/**
 * Claims on recordings: whoever holds one (a new recording's own flow, the
 * note's retry, the background pass) is the only one transcribing it.
 */
export const createRecordingLocks = () => {
    const held = new Set<string>();
    return {
        /** The release function, or null when someone else holds it. */
        tryLock: (recordingId: string): (() => void) | null => {
            if (held.has(recordingId)) return null;
            held.add(recordingId);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                held.delete(recordingId);
            };
        },
        isLocked: (recordingId: string): boolean => held.has(recordingId),
        locked: (): ReadonlySet<string> => held,
    };
};
