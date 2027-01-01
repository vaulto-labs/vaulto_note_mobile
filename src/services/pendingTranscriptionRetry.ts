/**
 * Recordings saved without text (no network, a dropped upload, the app closed
 * mid-way) are transcribed again without opening their note: when the app
 * starts, when the network is back and when the app returns to the screen,
 * and, while anything waits and the app is in front, on their own every
 * 30 s … 5 min (the network may never "change": only our server was down).
 *
 * One recording at a time, with a pause between them and a growing pause after
 * a failure (utils/pendingRetryPlan). Where, as the note would: the phone's
 * speech model for "Transcribe on this phone", a local AI provider, a
 * protected note or no internet with the model ready; the cloud otherwise,
 * unless "Cloud AI" is off in Settings (read on the phone before the server is
 * asked anything: then the recording is marked 'consent' once, shown as audio
 * only, and not polled until cloud AI is on again or the speech model is
 * ready, then it goes at once), never for a protected note. Never for
 * hidden or unreadable ("[Encrypted]") notes, nor meetings: those stay for the
 * note. Used-up minutes and a missing model wait for the person.
 *
 * On the phone (the same conversion and Whisper as the note screen): only
 * started with the app in front, holding the foreground service from the
 * start; only on an idle model, and it gives way to anything the person
 * starts (a recording, dictation, the local AI model: utils/whisperPriority),
 * the recording then waits a minute. A run that ended with the app (killed,
 * or out of memory) is tried again at most MAX_INTERRUPTED_DEVICE_ATTEMPTS
 * times, then left for the person: never a crash at every launch.
 *
 * The words go into the note as the note's own plain-text retry puts them
 * (cleaned, at the end of the original, a title from them if it had none),
 * through useNotes.updateNoteWith: built from the note as saved right then,
 * after every check from the start of the pass is made again (deleted, locked,
 * unreadable on this phone, protected, hidden, the
 * account). They are saved with the recording first, so a crash never inserts
 * them twice (utils/pendingRetryPlan commitTranscript).
 *
 * Words that sound like a request for the AI ("make a list of…"), or meant for
 * an improved version of the note, are not pasted: the transcript is kept, encrypted, with the queue entry
 * ('awaitingNote', services/handedOffTranscripts) and the note runs it through
 * its AI when opened, without sending the audio again - also after a restart;
 * the background never sends such a recording again. A note open in an editor
 * is left to that editor; one opened (or locked…) while its recording was being
 * transcribed gets the transcript kept the same way.
 *
 * Android: a recording of 30 s or more holds the transcription foreground
 * service from the decryption on (services/transcriptionForeground), taken
 * while the app is in front, so leaving mid-upload does not get it killed; a
 * refused start marks the note, and on return (services/transcriptionResume)
 * that note's pauses are cleared and a pass is asked for ('resume').
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as FileSystem from 'expo-file-system/legacy';
import { useAuth } from '../hooks/useAuth';
import { useEncryption } from '../context/EncryptionContext';
import { useNotesContext } from '../contexts/NotesContext';
import type { Note } from '../api/notes';
import { AudioService } from './AudioService';
import { getNoteById, getVoiceRecordingsLocal, saveVoiceRecordingLocal } from './DatabaseService';
import type { NoteUpdateBuilder } from '../hooks/useNotes';
import { keepTranscriptForNote } from './handedOffTranscripts';
import { scheduleSpokenReminder } from './notifications';
import i18n from 'i18next';
import { changeWithWords, instantVoicePass } from '../utils/instantVoice';
import { spokenReminderLine } from '../utils/spokenReminder';
import { markRecordingSilent } from './silentRecordings';
import {
    beginTranscription,
    getPendingTranscriptions,
    lockedRecordings,
    markPendingTranscriptionFailed,
    isNoteOpen,
    resumeCloudWaiting,
    resumeModelWaiting,
    openNoteIds,
    removePendingTranscription,
    repeatHandOff,
    subscribePendingTranscriptions,
    tryLockRecording,
    type PendingTranscription,
} from './pendingTranscriptions';
import { AUDIO_TOO_LONG_FOR_CLOUD, isCloudTranscriptionAllowed, isLocalSpeechModelDownloaded, isLocalSpeechReady, ON_DEVICE_MODEL_REQUIRED, transcribeAudio } from './TranscriptionService';
import { abortBackgroundLocalWhisper, isLocalWhisperBusy, LOCAL_WHISPER_YIELDED, subscribeLocalWhisperModelDownloaded } from './LocalWhisperService';
import { subscribeCloudAIEnabled } from './cloudAIConsent';
import { holdTranscriptionKeepAlive, shouldKeepAliveForRecording } from './transcriptionForeground';
import { watchTranscriptionForResume } from './transcriptionResume';
import { isDeviceAgentCandidate, resolveVoiceAgentRoute } from './voiceAgent';
import { currentLocalOwner } from '../utils/localOwner';
import { isDeviceOffline } from '../utils/connectivity';
import { isNetworkError } from '../utils/errorMessage';
import { isServerUnavailable } from '../utils/transportFailure';
import { isAudioRejected } from '../utils/audioRejected';
import { getAIProvider, getDictationCleanupEnabled, getOnDeviceTranscription, getVoiceCommandsEnabled, storage } from '../utils/storage';
import { cleanDictation } from '../utils/dictationCleanup';
import { contentWithDictation } from '../utils/dictationInsert';
import { deriveTitleFromTranscript, richContentToPlainText, titleBesideText } from '../utils/richContent';
import { sanitizeDisplayLabel } from '../utils/markdownUtils';
import { timingsFromTranscription } from '../utils/phraseTiming';
import { looksLikeVoiceCommand } from '../utils/voiceCommand';
import {
    BACKGROUND_RETRY_GAP_MS,
    bodyHasTranscript,
    backgroundInsertsDirectly,
    backgroundMayWriteNote,
    backgroundRouteWithCloud,
    backgroundTranscriptionRoute,
    cloudWaitEnded,
    modelWaitEnded,
    deviceAttemptAllowed,
    yieldedBackoff,
    type BackgroundRoute,
    classifyAttempt,
    clearOfflineBackoff,
    commitTranscript,
    createDeviceRunCounter,
    createSingleFlight,
    isLimitOrAuthFailure,
    isRateLimited,
    nextBackoff,
    nextPassDelay,
    pendingEntryAction,
    selectBackgroundRetryJobs,
    type RetryBackoff,
} from '../utils/pendingRetryPlan';

type Context = {
    userId: string;
    signedIn: boolean;
    updateNoteWith: (id: string, build: NoteUpdateBuilder) => Promise<Note | null>;
    refreshProfile: () => Promise<unknown>;
};

let context: Context | null = null;
const backoff = new Map<string, RetryBackoff>();
/** Looked at and left for the note this session (protected, hidden, a request for the AI…). */
const skipped = new Set<string>();
let wakeTimer: ReturnType<typeof setTimeout> | null = null;
/** How many queue polls ran since something new was queued or the app came back (utils/pendingRetryPlan queuePollDelay). */
let pollStep = 0;
/**
 * Recordings already seen in the queue, with their note: a new one starts the
 * poll over, and so does one that moved to another note (restored from the
 * trash: what was left while its note was deleted is looked at again).
 */
const knownQueued = new Map<string, string>();

/** Read anew each time: the app can leave the screen during a pass. */
const inBackground = (): boolean => AppState.currentState === 'background';
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What decides where a recording is transcribed (utils/pendingRetryPlan backgroundTranscriptionRoute). */
type RouteSettings = {
    onDeviceSetting: boolean;
    provider: string;
    modelDownloaded: boolean;
    localSpeechReady: boolean;
    offline: boolean;
    /** "Cloud AI" is on in Settings (read on the phone, nothing asked of the server). */
    cloudAllowed: boolean;
};

const readRouteSettings = async (): Promise<RouteSettings> => ({
    onDeviceSetting: await getOnDeviceTranscription(),
    provider: await getAIProvider(),
    modelDownloaded: await isLocalSpeechModelDownloaded(),
    localSpeechReady: await isLocalSpeechReady(),
    offline: await isDeviceOffline(),
    cloudAllowed: await isCloudTranscriptionAllowed(),
});

/** 'cloudOff': the cloud is the way, cloud AI is off in Settings and there is no model on the phone. */
const routeFor = (settings: RouteSettings, note: Note | null): BackgroundRoute | 'cloudOff' | null =>
    backgroundRouteWithCloud({
        route: backgroundTranscriptionRoute({ ...settings, protectedNote: !!note?.is_protected }),
        cloudAllowed: settings.cloudAllowed,
        localSpeechReady: settings.localSpeechReady,
    });

type JobResult = 'done' | 'skip' | 'stop';

/** The background may transcribe this note's audio this way and put words into it (utils/pendingRetryPlan). */
const mayWriteNote = (note: Note | null, route: BackgroundRoute): Promise<boolean> =>
    backgroundMayWriteNote(note, route);

/**
 * Background runs on the phone still going when the app ended: counted from the
 * start of the run until it ends in the process, so what is left counts runs
 * the app did not survive.
 */
const DEVICE_ATTEMPTS_KEY = 'vaulto_background_device_runs_v1';
let deviceAttemptWrites: Promise<unknown> = Promise.resolve();
const updateDeviceAttempts = (change: (runs: Record<string, number>) => void): Promise<void> => {
    const next = deviceAttemptWrites.then(async () => {
        const raw = await AsyncStorage.getItem(DEVICE_ATTEMPTS_KEY).catch(() => null);
        let runs: Record<string, number> = {};
        try {
            const parsed: unknown = raw ? JSON.parse(raw) : {};
            if (parsed && typeof parsed === 'object') runs = parsed as Record<string, number>;
        } catch {
            // Unreadable: start over.
        }
        change(runs);
        await AsyncStorage.setItem(DEVICE_ATTEMPTS_KEY, JSON.stringify(runs));
    });
    deviceAttemptWrites = next.catch(() => undefined);
    return next;
};
const interruptedDeviceRuns = async (recordingId: string): Promise<number> => {
    await deviceAttemptWrites;
    try {
        const runs = JSON.parse((await AsyncStorage.getItem(DEVICE_ATTEMPTS_KEY)) || '{}') as Record<string, unknown>;
        const count = runs?.[recordingId];
        return typeof count === 'number' && Number.isFinite(count) ? count : 0;
    } catch {
        return 0;
    }
};
const countDeviceRun = (recordingId: string) => updateDeviceAttempts((runs) => {
    runs[recordingId] = (typeof runs[recordingId] === 'number' ? runs[recordingId] : 0) + 1;
});
const uncountDeviceRun = (recordingId: string, forget = false) => updateDeviceAttempts((runs) => {
    const left = (typeof runs[recordingId] === 'number' ? runs[recordingId] : 1) - 1;
    if (forget || left <= 0) delete runs[recordingId];
    else runs[recordingId] = left;
});
/**
 * Counted only while the app is on screen: leaving the app (and then swiping it
 * away) during a run is not a crash (utils/pendingRetryPlan createDeviceRunCounter).
 */
const deviceRuns = createDeviceRunCounter((recordingId, delta) =>
    (delta > 0 ? countDeviceRun(recordingId) : uncountDeviceRun(recordingId)));
deviceRuns.appState(AppState.currentState);
AppState.addEventListener('change', (state) => deviceRuns.appState(state));

/** Still the account the pass started for (no sign-out or switch meanwhile). */
const sameAccount = async (ctx: Context): Promise<boolean> =>
    context === ctx && await storage.getUserId() === currentLocalOwner(ctx.userId);

const retryOne = async (ctx: Context, owner: string, job: PendingTranscription, settings: RouteSettings): Promise<JobResult> => {
    const release = tryLockRecording(job.recordingId);
    if (!release) return 'skip';
    let endActive: (() => void) | null = null;
    let endKeepAlive: (() => void) | null = null;
    let deviceRunStarted = false;
    let sourceUri: string | undefined;
    try {
        const note = await getNoteById(owner, job.noteId);
        // Not possible right now (no internet, the model missing): a later pass.
        const route = routeFor(settings, note);
        if (!route) return 'skip';
        if (!(await mayWriteNote(note, route === 'cloudOff' ? 'cloud' : route))) {
            skipped.add(job.recordingId);
            return 'skip';
        }
        const recording = (await getVoiceRecordingsLocal(owner, job.noteId)).find((item) => item.id === job.recordingId);
        if (!recording) {
            skipped.add(job.recordingId);
            return 'skip';
        }
        const action = pendingEntryAction({ recordingHasText: !!recording.transcription?.trim(), transcriptKept: !!job.transcript });
        // Text already saved with the recording (it is saved before the note is
        // written): the entry goes, nothing is sent or inserted again.
        if (action === 'drop') {
            await removePendingTranscription(owner, job.noteId, job.recordingId);
            return 'done';
        }
        // The transcript waits for the note: never sent again.
        if (action === 'leaveForNote') {
            skipped.add(job.recordingId);
            return 'skip';
        }
        if (isNoteOpen(job.noteId)) return 'skip';
        // Cloud AI off in Settings (and no model on the phone): nothing is sent;
        // it waits as audio only until cloud AI is on again or the model comes.
        if (route === 'cloudOff') {
            await markPendingTranscriptionFailed(owner, job.noteId, job.recordingId, 'consent').catch(() => undefined);
            console.log('[Transcription] Cloud AI is off in Settings; the recording waits as audio only');
            return 'skip';
        }

        if (route === 'device') {
            // Started only in front, where the service may start.
            if (inBackground()) return 'stop';
            // The model is in use or wanted: the person comes first.
            if (isLocalWhisperBusy()) {
                backoff.set(job.recordingId, yieldedBackoff(backoff.get(job.recordingId), Date.now()));
                return 'stop';
            }
            // Ended with the app more than once: left for the person.
            if (!deviceAttemptAllowed(await interruptedDeviceRuns(job.recordingId))) {
                await markPendingTranscriptionFailed(owner, job.noteId, job.recordingId, 'error').catch(() => undefined);
                await uncountDeviceRun(job.recordingId, true).catch(() => undefined);
                return 'skip';
            }
        }

        // Android: a long one, and any run on the phone, keeps the foreground
        // service from here (the pass runs only in front, so the start is
        // allowed) through the upload or Whisper.
        if (route === 'device' || shouldKeepAliveForRecording(recording.duration)) {
            const hold = holdTranscriptionKeepAlive();
            const stopResumeWatch = watchTranscriptionForResume(owner, job.noteId);
            endKeepAlive = () => {
                hold.release();
                stopResumeWatch();
            };
        }
        endActive = beginTranscription(job.recordingId);
        if (route === 'device') {
            deviceRunStarted = true;
            await deviceRuns.begin(job.recordingId);
        }
        sourceUri = await AudioService.readAudioFile(recording.file_path, `transcription_${recording.id}`);
        // Signed out or another account meanwhile: not worth minutes of Whisper.
        if (context !== ctx) return 'stop';
        const result = await transcribeAudio(sourceUri, undefined, route === 'device'
            // The note's own path (conversion, Whisper), never an upload.
            ? { onDeviceOnly: true, background: true, idempotencyKey: recording.id }
            : { cloudOnly: true, idempotencyKey: recording.id, durationSeconds: recording.duration || undefined });
        if (result.error === LOCAL_WHISPER_YIELDED) {
            // Stopped by a sign-out or account switch: nothing to remember.
            if (context !== ctx) return 'stop';
            // The person took the model: not a failure, a short pause.
            backoff.set(job.recordingId, yieldedBackoff(backoff.get(job.recordingId), Date.now()));
            return 'stop';
        }
        if (result.error === ON_DEVICE_MODEL_REQUIRED) {
            skipped.add(job.recordingId);
            return 'stop';
        }
        if (result.error === AUDIO_TOO_LONG_FOR_CLOUD) {
            // Over the cloud's 25 MB / 30 minutes: the same answer every time, so it
            // waits for the speech model (the note offers it), never sent again.
            await markPendingTranscriptionFailed(owner, job.noteId, job.recordingId, 'model').catch(() => undefined);
            skipped.add(job.recordingId);
            return 'skip';
        }
        // A 502/503/504 or a proxy's error page (the gateway restarting): like a
        // dropped connection, tried again after the usual pause.
        const networkError = result.errorKind === 'network' || isNetworkError(result.error) || isServerUnavailable(result);
        const outcome = classifyAttempt({
            success: result.success,
            cloudOff: result.errorKind === 'cloudOff',
            networkError,
            offline: !result.success && networkError && await isDeviceOffline(),
            limitOrAuth: !result.success && isLimitOrAuthFailure(result),
            // The same request still runs on the server (an earlier attempt): later.
            rateLimited: !result.success && (isRateLimited(result) || result.errorCode === 'idempotency_request_in_progress'),
            // Not readable as audio, empty, a format it does not take: never sent again on its own.
            rejected: !result.success && !networkError && isAudioRejected(result),
        });
        if (outcome.kind !== 'done') {
            if (outcome.failure === 'consent') console.log('[Transcription] Cloud AI was switched off; the recording waits as audio only');
            if (outcome.kind === 'later') backoff.set(job.recordingId, nextBackoff(backoff.get(job.recordingId), Date.now()));
            await markPendingTranscriptionFailed(owner, job.noteId, job.recordingId, outcome.failure).catch(() => undefined);
            return outcome.stopPass ? 'stop' : 'skip';
        }
        backoff.delete(job.recordingId);

        // Signed out (or another account) meanwhile: nothing is written.
        if (!(await sameAccount(ctx))) return 'stop';
        const stillThere = (await getVoiceRecordingsLocal(owner, job.noteId)).find((item) => item.id === job.recordingId);
        if (!stillThere) return 'skip';

        const raw = result.text.trim();
        if (!raw) {
            // Silence (or speech nobody could make out): like the note, the recording
            // stays without text and leaves the queue; its card says so.
            await markRecordingSilent(stillThere.file_path).catch(() => undefined);
            await removePendingTranscription(owner, job.noteId, job.recordingId);
            return 'done';
        }
        // From here the words exist: whatever happens, they are not sent again.
        const keepForNote = async () => {
            await keepTranscriptForNote(owner, job, result);
            skipped.add(job.recordingId);
        };
        // The note was opened meanwhile, the words are meant for an improved
        // version, or they look like a request its AI should carry out: the
        // note takes the transcript from its queue entry.
        const wordForWord = job.micMode === 'force_text' || !(await getVoiceCommandsEnabled());
        const agentRoute = wordForWord
            ? null
            : await resolveVoiceAgentRoute({ signedIn: ctx.signedIn, protectedNote: !!note?.is_protected }).catch(() => null);
        // A list, a tick, "добавь сыр" or a reminder needs no AI: done here as the note does it.
        const cleanup = await getDictationCleanupEnabled();
        const read = (content: string) => instantVoicePass(raw, content, {
            cleanup,
            structure: !wordForWord && !job.segments?.length,
            saidAt: new Date(stillThere.created_at),
            formatReminder: (reminder) => spokenReminderLine(reminder, i18n.language),
        });
        const first = read(note?.content || '');
        const settledHere = first.kind !== 'text' || !!first.list;
        if (isNoteOpen(job.noteId) || !backgroundInsertsDirectly(job) || (agentRoute && !settledHere && (looksLikeVoiceCommand(raw) || (agentRoute === 'device' && isDeviceAgentCandidate(raw, note?.content || ''))))) {
            await keepForNote();
            return 'done';
        }

        const words = cleanup ? cleanDictation(raw) : raw;
        const timings = timingsFromTranscription(raw, result);
        // Runs inside the note's write queue on the copy about to be replaced:
        // every check from the start again, the text built from that copy.
        let privateNote = !!note?.is_protected || note?.privacy === 'hidden';
        const build: NoteUpdateBuilder = async (latest) => {
            privateNote = !!latest.is_protected || latest.privacy === 'hidden';
            if (!(await sameAccount(ctx)) || isNoteOpen(job.noteId) || !(await mayWriteNote(latest, route))) return null;
            const instant = read(latest.content || '');
            if (instant.kind !== 'text') {
                // With the words in it the change was made already (killed before the queue entry went).
                const madeBefore = bodyHasTranscript(richContentToPlainText(latest.content || ''), words);
                return {
                    ...(madeBefore ? {} : changeWithWords(latest.content || '', instant, words)),
                    encrypted_transcription: raw,
                };
            }
            const noteWords = instant.list ? instant.noteText : words;
            const untitled = !(latest.title || '').trim();
            const title = untitled
                ? titleBesideText(sanitizeDisplayLabel(instant.list?.heading || deriveTitleFromTranscript(instant.reminder?.task ?? words)), noteWords)
                : '';
            // Already in its text: a new note shows its words at the server's answer,
            // before the recording's row and queue entry are written; killed in
            // between, the recording is sent again (same Idempotency-Key, no second
            // charge) and must not add the same words twice.
            const body = richContentToPlainText(latest.content || '');
            const inBody = bodyHasTranscript(body, words) || bodyHasTranscript(body, noteWords);
            return {
                ...(inBody ? {} : { content: contentWithDictation(latest.content || '', noteWords) }),
                encrypted_transcription: raw,
                ...(title ? { title } : {}),
            };
        };
        const written = await commitTranscript({
            markTranscribed: () => saveVoiceRecordingLocal(owner, { ...stillThere, transcription: raw, timings }),
            insert: async () => !!(await ctx.updateNoteWith(job.noteId, build)),
            keepForNote,
            unmarkTranscribed: () => saveVoiceRecordingLocal(owner, { ...stillThere, transcription: undefined, timings: undefined }),
            dequeue: () => removePendingTranscription(owner, job.noteId, job.recordingId),
        });
        // Only with its task in the note: one deleted, locked or opened meanwhile sets its own.
        if (written === 'inserted' && (first.kind === 'text' || first.kind === 'edit') && first.reminder) {
            void scheduleSpokenReminder(first.reminder, { noteId: job.noteId, userId: owner, protectedNote: privateNote });
        }
        if (route === 'cloud') void ctx.refreshProfile().catch(() => undefined);
        return 'done';
    } catch (error) {
        console.warn('[Transcription] Background retry kept the recording queued', error);
        backoff.set(job.recordingId, nextBackoff(backoff.get(job.recordingId), Date.now()));
        return 'skip';
    } finally {
        if (deviceRunStarted) await deviceRuns.end(job.recordingId).catch(() => undefined);
        endActive?.();
        endKeepAlive?.();
        release();
        // A note opened meanwhile could not take the transcript handed to it
        // while the recording was still held here: tell it again now.
        repeatHandOff(job.recordingId);
        if (sourceUri) await FileSystem.deleteAsync(sourceUri, { idempotent: true }).catch(() => undefined);
    }
};

/**
 * The next pass on its own: when a paused recording may go, and while anything
 * waits at all, a poll with a growing pause (30 s … 5 min): the only way the
 * text comes when the network never "changed" (just our server was down).
 */
const scheduleWake = (jobs: PendingTranscription[]) => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
    if (!context) return;
    const delay = nextPassDelay(jobs, { backoff, now: Date.now(), pollStep, skippedRecordingIds: skipped });
    if (delay === null) return;
    pollStep += 1;
    wakeTimer = setTimeout(() => {
        wakeTimer = null;
        if (!inBackground()) void flight.run();
    }, delay + 250);
};

const runPass = async () => {
    const ctx = context;
    if (!ctx || inBackground()) return;
    const owner = currentLocalOwner(ctx.userId);
    if (await storage.getUserId() !== owner) return;
    let all = await getPendingTranscriptions(owner);
    if (!all.length) return;
    // What this pass looks at is known with its note from here (see knownQueued).
    for (const job of all) if (!knownQueued.has(job.recordingId)) knownQueued.set(job.recordingId, job.noteId);
    try {
        const settings = await readRouteSettings();
        // Cloud AI is on (the default) or the model is ready: what waited for it goes now,
        // including recordings kept by the old "Allow cloud AI?" question ('declined').
        if (cloudWaitEnded(settings) && all.some((job) => job.failure === 'consent' || job.failure === 'declined')) {
            const resumed = await resumeCloudWaiting(owner);
            if (resumed) console.log(`[Transcription] Cloud AI or the speech model is there; ${resumed} recording(s) go again`);
            all = await getPendingTranscriptions(owner);
        }
        // The speech model was downloaded after they were recorded: no need to open each note.
        if (all.some((job) => job.failure === 'model' && !job.transcript)
            && modelWaitEnded({ route: backgroundTranscriptionRoute({ ...settings, protectedNote: false }), localSpeechReady: settings.localSpeechReady })) {
            for (const id of await resumeModelWaiting(owner)) {
                skipped.delete(id);
                backoff.delete(id);
            }
            all = await getPendingTranscriptions(owner);
        }
        // Neither the cloud nor the phone can take any recording now.
        if (!backgroundTranscriptionRoute({ ...settings, protectedNote: false })
            && !backgroundTranscriptionRoute({ ...settings, protectedNote: true })) return;
        const jobs = selectBackgroundRetryJobs(all, {
            now: Date.now(),
            backoff,
            busyRecordingIds: lockedRecordings(),
            openNoteIds: openNoteIds(),
            skippedRecordingIds: skipped,
        });
        for (let index = 0; index < jobs.length; index++) {
            if (context !== ctx || inBackground()) break;
            if (index > 0) await wait(BACKGROUND_RETRY_GAP_MS);
            // A run on the phone takes minutes: the settings and the network are read again.
            const current = index === 0 ? settings : await readRouteSettings();
            if (await retryOne(ctx, owner, jobs[index], current) === 'stop') break;
        }
    } finally {
        scheduleWake(await getPendingTranscriptions(owner).catch(() => []));
    }
};

const flight = createSingleFlight(runPass);

/** Asks for a background pass (several requests at once make one pass, then one more). */
export const requestPendingTranscriptionRetry = async (
    reason: 'start' | 'online' | 'foreground' | 'resume' | 'consent' | 'model',
    /** 'resume': the note whose transcription was interrupted (not failed): no pause for it. */
    noteId?: string,
): Promise<void> => {
    if (reason === 'online' && context) {
        const jobs = await getPendingTranscriptions(currentLocalOwner(context.userId)).catch(() => []);
        clearOfflineBackoff(backoff, jobs);
    }
    // Something changed (network, the app in front, a new start): the poll starts short again.
    if (reason !== 'resume') pollStep = 0;
    if (reason === 'resume' && noteId && context) {
        const jobs = await getPendingTranscriptions(currentLocalOwner(context.userId), noteId).catch(() => []);
        for (const job of jobs) backoff.delete(job.recordingId);
    }
    await flight.run();
};

/** Mounted once under the providers (navigation/RootNavigator). */
export const usePendingTranscriptionRetry = (): void => {
    const { userId, isAuthenticated, isGuest, refreshProfile } = useAuth();
    const { status } = useEncryption();
    const { updateNoteWith, isHydrated } = useNotesContext();
    const ready = !!userId && status === 'ready' && isHydrated;
    const signedIn = isAuthenticated && !isGuest;

    // The current user and the latest functions, without restarting the listeners below.
    useEffect(() => {
        const previous = context;
        if (!ready || !userId) {
            context = null;
            // Signed out (or the notes are gone for now): a run on the phone for
            // that account would be thrown away, so it stops now and lets the
            // foreground service go (retryOne's finally).
            if (previous) void abortBackgroundLocalWhisper();
            return;
        }
        if (context?.userId === userId) {
            // Same object: a pass that started for this user keeps going.
            Object.assign(context, { signedIn, updateNoteWith, refreshProfile });
            return;
        }
        // Another account (guest -> account, a switch): its run stops the same way.
        if (previous && currentLocalOwner(previous.userId) !== userId) void abortBackgroundLocalWhisper();
        backoff.clear();
        skipped.clear();
        knownQueued.clear();
        pollStep = 0;
        context = { userId, signedIn, updateNoteWith, refreshProfile };
    });

    useEffect(() => {
        if (!ready) return undefined;
        // Give the first screen and the first sync a moment.
        const startTimer = setTimeout(() => { void requestPendingTranscriptionRetry('start'); }, 4000);
        let wasOnline: boolean | null = null;
        const unsubscribeNet = NetInfo.addEventListener((state) => {
            // Right after Wi-Fi comes up reachability is still unknown: wait for a verdict.
            if (state.isConnected !== true || state.isInternetReachable === null) {
                if (state.isConnected === false) wasOnline = false;
                return;
            }
            const online = state.isInternetReachable !== false;
            if (online && wasOnline === false) void requestPendingTranscriptionRetry('online');
            wasOnline = online;
        });
        let previousAppState = AppState.currentState;
        const appStateSub = AppState.addEventListener('change', (next) => {
            if (next === 'active' && previousAppState !== 'active') void requestPendingTranscriptionRetry('foreground');
            previousAppState = next;
        });
        // Something new in the queue (the note saved it without text): the poll
        // starts over, so it is tried within a minute even if nobody opens it.
        const unsubscribeQueue = subscribePendingTranscriptions((owner, items) => {
            const ctx = context;
            if (!ctx || owner !== currentLocalOwner(ctx.userId)) return;
            let added = false;
            for (const item of items) {
                const knownNote = knownQueued.get(item.recordingId);
                if (knownNote !== item.noteId) {
                    if (knownNote !== undefined) {
                        skipped.delete(item.recordingId);
                        backoff.delete(item.recordingId);
                    }
                    knownQueued.set(item.recordingId, item.noteId);
                    added = true;
                }
            }
            if (!added) return;
            pollStep = 0;
            // A running pass schedules the next one itself when it ends.
            if (!flight.isRunning()) scheduleWake(items);
        });
        // Cloud AI switched back on in Settings (or from a note): recordings that
        // waited for it go now, not at the next poll.
        const unsubscribeConsent = subscribeCloudAIEnabled(() => { void requestPendingTranscriptionRetry('consent'); });
        // A speech model downloaded: the same, on the phone. The download dialog
        // switches local models on right after, so give it a moment.
        let modelTimer: ReturnType<typeof setTimeout> | null = null;
        const unsubscribeModel = subscribeLocalWhisperModelDownloaded(() => {
            if (modelTimer) clearTimeout(modelTimer);
            modelTimer = setTimeout(() => { modelTimer = null; void requestPendingTranscriptionRetry('model'); }, 3000);
        });
        return () => {
            clearTimeout(startTimer);
            if (modelTimer) clearTimeout(modelTimer);
            unsubscribeConsent();
            unsubscribeModel();
            unsubscribeNet();
            unsubscribeQueue();
            appStateSub.remove();
            if (wakeTimer) clearTimeout(wakeTimer);
            wakeTimer = null;
        };
    }, [ready, userId]);
};
