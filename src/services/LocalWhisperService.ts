import { AppState, NativeModules, Platform } from 'react-native';
import { normalizeVocabulary, pickRetryLanguage, stripPromptEcho, stripWhisperHallucinations, vocabularyPrompt } from '../utils/whisperText';
import * as FileSystem from 'expo-file-system/legacy';
import { getLocalWhisperModelKey, getSpeechVocabulary, setLocalWhisperModelKey } from '../utils/storage';
import { canDeviceRunModel, describeDeviceMemory } from './DeviceCapabilities';
import { releaseLocalLLMContext } from './LocalLLMService';
import {
    createMutex,
    deletePartialModelDownload,
    DOWNLOAD_CANCELLED,
    downloadModelFile,
    formatBytes,
    GGML_MAGIC,
    hasPendingModelDownload,
    hasRoomForModel,
    ModelDownloadHandle,
    ModelDownloadProgress,
} from './modelDownload';

import type { TimedSegment } from '../utils/phraseTiming';
import {
    awaitStoppableRun,
    createWhisperPriority,
    LOCAL_WHISPER_YIELDED,
    wavSecondsFromBytes,
    type BackgroundTicket,
} from '../utils/whisperPriority';

export { LOCAL_WHISPER_YIELDED };

export type LocalWhisperModelKey = 'tiny' | 'base' | 'small' | 'large' | 'turbo';

export interface LocalWhisperModelDescriptor {
    key: LocalWhisperModelKey;
    label: string;
    sizeLabel: string;
    sizeBytes: number;
    filename: string;
    url: string;
    power: number; // 1-4 scale
    recommended?: boolean;
}

export interface LocalWhisperModelStatus {
    selectedModel: LocalWhisperModelDescriptor;
    isDownloaded: boolean;
    fileUri: string;
    bytesOnDisk: number;
}

export interface RealtimeDictationHandle {
    stop: () => Promise<void>;
}

type WhisperTranscriptPayload = {
    result?: string;
    text?: string;
    /** whisper.cpp segments; t0/t1 are in centiseconds (10 ms). */
    segments?: Array<{ text?: string; t0?: number; t1?: number }>;
    /** Language whisper detected (or was given). */
    language?: string;
    /** Stopped before the end (whisper.rn abort). */
    isAborted?: boolean;
};

type WhisperRealtimeEvent = {
    isCapturing: boolean;
    code: number;
    error?: string;
    data?: WhisperTranscriptPayload;
};

type WhisperRnContext = {
    transcribe: (
        audioUri: string,
        options?: Record<string, unknown>
    ) => { promise?: Promise<WhisperTranscriptPayload>; stop?: () => Promise<void> } | Promise<WhisperTranscriptPayload>;
    transcribeRealtime: (
        options?: Record<string, unknown>
    ) => Promise<{
        stop: () => Promise<void>;
        subscribe: (callback: (event: WhisperRealtimeEvent) => void) => void;
    }>;
    release?: () => Promise<void> | void;
};

type WhisperRnModule = {
    initWhisper: (options: Record<string, unknown>) => Promise<WhisperRnContext>;
};

const hasAsyncTranscript = (
    value: { promise?: Promise<WhisperTranscriptPayload> } | Promise<WhisperTranscriptPayload>
): value is { promise?: Promise<WhisperTranscriptPayload> } => {
    return typeof (value as { promise?: Promise<WhisperTranscriptPayload> }).promise !== 'undefined';
};

const MODELS: Record<LocalWhisperModelKey, LocalWhisperModelDescriptor> = {
    tiny: {
        key: 'tiny',
        label: 'Tiny',
        sizeLabel: '~75 MB',
        sizeBytes: 77691713,
        filename: 'ggml-tiny.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin',
        power: 1,
    },
    base: {
        key: 'base',
        label: 'Base',
        sizeLabel: '~141 MB',
        sizeBytes: 147951465,
        filename: 'ggml-base.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
        power: 2,
    },
    small: {
        key: 'small',
        label: 'Small',
        sizeLabel: '~181 MB',
        sizeBytes: 190085487,
        filename: 'ggml-small-q5_1.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
        power: 3,
    },
    large: {
        key: 'large',
        label: 'Large',
        sizeLabel: '~2.9 GB',
        sizeBytes: 3095033483,
        filename: 'ggml-large-v3.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin',
        power: 4,
    },
    turbo: {
        key: 'turbo',
        label: 'Turbo',
        sizeLabel: '~547 MB',
        sizeBytes: 574041195,
        filename: 'ggml-large-v3-turbo-q5_0.bin',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
        power: 4,
        recommended: true,
    },
};

type AudioTranscodeModuleShape = {
    convertToWav: (inputUri: string) => Promise<string>;
};

const baseDir = FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? null;
const MODELS_DIR = baseDir ? `${baseDir}whisper-models/` : null;

/** whisper.cpp processes audio in 30s chunks; slices below that keep latency low. */
const REALTIME_SLICE_SEC = 20;
/** Upper bound for one dictation session. The old 30s default ended dictation mid-sentence. */
const REALTIME_MAX_SEC = 900;

let activeContext: WhisperRnContext | null = null;
let activeModelUri: string | null = null;
let activeDownloadResumable: ModelDownloadHandle | null = null;
// A cancel that arrives before the download task exists (memory/space checks
// still running) is remembered and applied as soon as the task is created.
let downloadInProgress = false;
let cancelRequested = false;
/** Whisper allows one job per context: a second one entering whisper_full crashes the app. */
let activeJob: 'transcribe' | 'dictation' | null = null;
const withContextLock = createMutex();

const ensureModelsDir = async () => {
    if (!MODELS_DIR) {
        throw new Error('Local storage directory is unavailable on this device');
    }

    const info = await FileSystem.getInfoAsync(MODELS_DIR);
    if (!info.exists) {
        await FileSystem.makeDirectoryAsync(MODELS_DIR, { intermediates: true });
    }
};

const getDescriptor = (key: string): LocalWhisperModelDescriptor => {
    return MODELS[(key as LocalWhisperModelKey)] || MODELS.tiny;
};

const getFileUriForModel = async (key?: string) => {
    const resolvedKey = key || await getLocalWhisperModelKey();
    const model = getDescriptor(resolvedKey);
    await ensureModelsDir();
    return {
        model,
        fileUri: `${MODELS_DIR}${model.filename}`,
    };
};

const resolveWhisperModule = (): WhisperRnModule | null => {
    try {
        const pkg = require('whisper.rn');
        if (pkg?.initWhisper) {
            return pkg as WhisperRnModule;
        }
    } catch {
        // Dependency is optional until native local transcription is enabled in the build.
    }

    const nativeModule = (NativeModules as Record<string, any>).WhisperContext || (NativeModules as Record<string, any>).RNWhisper;
    if (nativeModule?.initWhisper) {
        return nativeModule as WhisperRnModule;
    }

    return null;
};

export const isLocalWhisperRuntimeAvailable = (): boolean => resolveWhisperModule() !== null;

const resolveAudioTranscodeModule = (): AudioTranscodeModuleShape | null => {
    const nativeModule = (NativeModules as Record<string, unknown>).AudioTranscode;
    if (
        nativeModule &&
        typeof (nativeModule as AudioTranscodeModuleShape).convertToWav === 'function'
    ) {
        return nativeModule as AudioTranscodeModuleShape;
    }
    return null;
};

const beginJob = (kind: 'transcribe' | 'dictation') => {
    if (activeJob) {
        throw new Error(
            activeJob === 'dictation'
                ? 'Dictation is already running. Stop it before starting another recognition.'
                : 'Another recording is being transcribed. Wait for it to finish.'
        );
    }
    activeJob = kind;
};

const endJob = (kind: 'transcribe' | 'dictation') => {
    if (activeJob === kind) {
        activeJob = null;
        scheduleWhisperIdleRelease();
    }
};

const getReadyContext = async (modelUri: string): Promise<WhisperRnContext> => withContextLock(async () => {
    if (activeContext && activeModelUri === modelUri) {
        return activeContext;
    }

    // Drop the old context first: keeping the reference around means a failed
    // init below would hand the next caller an already released native pointer.
    const previous = activeContext;
    activeContext = null;
    activeModelUri = null;
    if (previous?.release) {
        await Promise.resolve(previous.release()).catch(() => undefined);
    }

    const whisperModule = resolveWhisperModule();
    if (!whisperModule) {
        throw new Error('Local Whisper engine is not installed in this build');
    }

    const context = await whisperModule.initWhisper({
        filePath: modelUri,
        // Metal on iOS; Core ML is ignored when the GPU is enabled and we ship no Core ML assets.
        useGpu: Platform.OS === 'ios',
    });
    activeContext = context;
    activeModelUri = modelUri;
    return context;
});

/**
 * The speech model and the AI model together do not fit in a 6 GB phone (the
 * system kills the app). Before loading Whisper, drop the AI model; it reloads
 * in seconds. Done outside this module's lock so the two never wait on each other.
 */
const makeRoomForWhisper = async (modelUri: string) => {
    if (activeContext && activeModelUri === modelUri) return;
    await releaseLocalLLMContext().catch(() => undefined);
};

// Like the AI model: free the weights after a quiet minute, not only on background.
const WHISPER_IDLE_RELEASE_MS = 60_000;
let whisperIdleTimer: ReturnType<typeof setTimeout> | null = null;
const scheduleWhisperIdleRelease = () => {
    if (whisperIdleTimer) clearTimeout(whisperIdleTimer);
    whisperIdleTimer = setTimeout(() => {
        whisperIdleTimer = null;
        void releaseLocalWhisperContext();
    }, WHISPER_IDLE_RELEASE_MS);
};

/** Frees the native context and its weights (0.5-3 GB of RAM). Safe to call at any time. */
export const releaseLocalWhisperContext = async (): Promise<void> => withContextLock(async () => {
    if (activeJob) return;

    const previous = activeContext;
    activeContext = null;
    activeModelUri = null;
    if (previous?.release) {
        await Promise.resolve(previous.release()).catch(() => undefined);
    }
});

// Whisper weights stay resident until released, which is what gets the app killed
// in the background on Android.
AppState.addEventListener('change', (state) => {
    if (state === 'background') {
        void releaseLocalWhisperContext();
    }
});

export const getAvailableLocalWhisperModels = (): LocalWhisperModelDescriptor[] => {
    return Object.values(MODELS);
};

export const getSelectedLocalWhisperModel = async (): Promise<LocalWhisperModelDescriptor> => {
    return getDescriptor(await getLocalWhisperModelKey());
};

export const setSelectedLocalWhisperModel = async (key: LocalWhisperModelKey): Promise<void> => {
    await setLocalWhisperModelKey(key);
};

/** Whether the device can still fit this model on disk. */
export const canFitLocalWhisperModel = async (key: LocalWhisperModelKey): Promise<boolean> => {
    return hasRoomForModel(getDescriptor(key).sizeBytes);
};

/** Whether this device has the RAM to load the model at all. */
export const isLocalWhisperModelSupportedByDevice = async (key: LocalWhisperModelKey): Promise<boolean> => {
    return canDeviceRunModel(getDescriptor(key).sizeBytes);
};

export const getLocalWhisperModelStatus = async (key?: string): Promise<LocalWhisperModelStatus> => {
    const { model, fileUri } = await getFileUriForModel(key);
    const info = await FileSystem.getInfoAsync(fileUri);
    const bytesOnDisk = info.exists ? info.size ?? 0 : 0;

    return {
        selectedModel: model,
        // A short file is a leftover from an interrupted or rejected download, not a usable model.
        isDownloaded: bytesOnDisk >= Math.round(model.sizeBytes * 0.9),
        fileUri,
        bytesOnDisk,
    };
};

// Told when a speech model has finished downloading (services/pendingTranscriptionRetry:
// recordings that waited without the cloud AI permission can go to the phone).
const modelReadyListeners = new Set<() => void>();
export const subscribeLocalWhisperModelDownloaded = (listener: () => void): (() => void) => {
    modelReadyListeners.add(listener);
    return () => { modelReadyListeners.delete(listener); };
};

export const downloadLocalWhisperModel = async (
    key: LocalWhisperModelKey,
    onProgress?: ModelDownloadProgress,
): Promise<LocalWhisperModelStatus> => {
    if (Platform.OS === 'web') {
        throw new Error('Local Whisper is not supported in the browser');
    }
    if (downloadInProgress) {
        // A second transfer into the same temp file would corrupt the first.
        throw new Error('A model is already downloading. Wait for it to finish.');
    }
    downloadInProgress = true;
    cancelRequested = false;
    try {
        const status = await downloadLocalWhisperModelInner(key, onProgress);
        modelReadyListeners.forEach((listener) => {
            try { listener(); } catch { /* not the download's failure */ }
        });
        return status;
    } finally {
        downloadInProgress = false;
        cancelRequested = false;
    }
};

const downloadLocalWhisperModelInner = async (
    key: LocalWhisperModelKey,
    onProgress?: ModelDownloadProgress,
): Promise<LocalWhisperModelStatus> => {
    const descriptor = getDescriptor(key);
    if (!(await canDeviceRunModel(descriptor.sizeBytes))) {
        throw new Error(
            `${descriptor.label} needs more memory than this device has (${await describeDeviceMemory()} of RAM). Choose a smaller model.`
        );
    }
    // The model in use stays selected until the new one is fully on the phone,
    // so transcription keeps working (and a killed download changes nothing).
    const { model, fileUri } = await getFileUriForModel(key);

    // A transfer resumed after the app was reopened already holds its space.
    if (!(await hasPendingModelDownload(fileUri)) && !(await hasRoomForModel(descriptor.sizeBytes))) {
        throw new Error(`Not enough free space for ${descriptor.label} (${formatBytes(descriptor.sizeBytes)}).`);
    }

    try {
        await downloadModelFile(
            { url: model.url, sizeBytes: model.sizeBytes, magic: GGML_MAGIC, label: `Whisper ${model.label}` },
            fileUri,
            onProgress,
            (task) => {
                // Cancelled while the checks ran: stop before the transfer starts.
                if (cancelRequested) throw new Error(DOWNLOAD_CANCELLED);
                activeDownloadResumable = task;
            },
        );
    } finally {
        activeDownloadResumable = null;
    }

    // The replaced file may be the one currently loaded natively.
    if (activeModelUri === fileUri) {
        await releaseLocalWhisperContext();
    }

    await setSelectedLocalWhisperModel(key);
    return getLocalWhisperModelStatus(key);
};

export const cancelLocalWhisperDownload = async (): Promise<void> => {
    if (downloadInProgress) {
        cancelRequested = true;
    }
    if (activeDownloadResumable) {
        try {
            await activeDownloadResumable.cancelAsync();
        } catch (e) {
            console.warn('Failed to cancel whisper download', e);
        } finally {
            activeDownloadResumable = null;
        }
    }
};

export const deleteLocalWhisperModel = async (key?: string): Promise<void> => {
    const { fileUri } = await getFileUriForModel(key);

    if (activeModelUri === fileUri) {
        await releaseLocalWhisperContext();
    }

    await FileSystem.deleteAsync(fileUri, { idempotent: true });
    await deletePartialModelDownload(fileUri);
};

export const transcribeWithLocalWhisper = async (
    audioUri: string,
    options?: { language?: string }
): Promise<string> => (await transcribeWithLocalWhisperTimed(audioUri, options)).text;

/**
 * Recordings that reach the phone's model at the same time (meeting parts sent
 * in parallel that fell back to the device, a queued retry) wait for each other
 * instead of failing with "another recording is being transcribed".
 */
const withTranscriptionQueue = createMutex();

/**
 * Jobs the app starts on its own (`background`) take the model only when it is
 * idle and give way to anything the person waits for (utils/whisperPriority):
 * never two Whisper runs at once, never the person behind a background one.
 */
const priority = createWhisperPriority();

/** The model is busy or wanted: a background job would only have to give way. */
export const isLocalWhisperBusy = (): boolean => activeJob !== null || priority.busy();

/**
 * Other work the person waits for that needs the memory (the local AI model):
 * stops a background transcription, keeps a new one from starting until
 * `end()`, and resolves once the stopped one is gone.
 */
export const holdLocalWhisperForForeground = async (): Promise<() => void> => {
    const end = priority.beginForeground();
    await priority.yieldForUser();
    return end;
};

/**
 * The person starts recording: a background transcription, or one they left
 * (they went back from its note), stops at once so the recording does not
 * compete with Whisper for the CPU; none starts until `end()`. Not awaited:
 * the recording never waits for it.
 */
export const claimLocalWhisperForRecording = (): (() => void) => priority.claimForUser();

/**
 * Sign-out or another account: stops the app's own background transcription
 * (it fails with LOCAL_WHISPER_YIELDED); the person's own jobs are untouched.
 */
export const abortBackgroundLocalWhisper = (): Promise<void> => priority.yieldBackground();

const yieldedError = () => new Error(LOCAL_WHISPER_YIELDED);

/** The transcript plus whisper's segments in seconds, for "tap a phrase to hear it". */
export const transcribeWithLocalWhisperTimed = (
    audioUri: string,
    options?: LocalTranscribeOptions
): Promise<{ text: string; segments: TimedSegment[]; language?: string }> => {
    if (options?.background) {
        const ticket = activeJob ? null : priority.beginBackground();
        if (!ticket) return Promise.reject(yieldedError());
        return withTranscriptionQueue(() => runLocalTranscription(audioUri, options, ticket)).finally(ticket.end);
    }
    if (options?.yieldWhen) {
        const ticket = priority.beginUserJob(options.yieldWhen);
        return withTranscriptionQueue(() => runLocalTranscription(audioUri, options, ticket)).finally(ticket.end);
    }
    const end = priority.beginForeground();
    return withTranscriptionQueue(() => runLocalTranscription(audioUri, options)).finally(end);
};

type LocalTranscribeOptions = {
    /** Whisper code, or "auto" / undefined to detect. */
    language?: string;
    /** The user's languages (device locales as Whisper codes): a detected language outside them is retried. */
    userLanguages?: string[];
    /** whisper.rn's progress, 0-100 per pass (a language retry starts again from 0). */
    onProgress?: (percent: number) => void;
    /**
     * Started by the app on its own (background retry): runs only on an idle
     * model and is stopped (LOCAL_WHISPER_YIELDED) when anything else wants it.
     */
    background?: boolean;
    /**
     * Started by the person, who may leave it (utils/whisperPriority
     * beginUserJob): while this answers true, their next recording, dictation
     * or local AI request stops it (LOCAL_WHISPER_YIELDED).
     */
    yieldWhen?: () => boolean;
    /** "Words to recognize": passed as Whisper's initial prompt; its echo on silence is dropped. */
    vocabulary?: string[];
};

/**
 * Beam search keeps the 5 best guesses instead of the first: fewer misheard words
 * (Small: 7% -> 5% of words in Russian). On the iPhone GPU it costs little; on
 * Android's CPU it doubled the time, so there it stays greedy.
 */
const decodingOptions = () => (Platform.OS === 'ios' ? { beamSize: 5 } : {});

const runLocalTranscription = async (
    audioUri: string,
    options?: LocalTranscribeOptions,
    ticket?: BackgroundTicket,
): Promise<{ text: string; segments: TimedSegment[]; language?: string }> => {
    const giveWayIfAsked = () => {
        if (ticket?.yielded()) throw yieldedError();
    };
    if (Platform.OS === 'web') {
        throw new Error('Local Whisper is not supported in the browser');
    }

    const status = await getLocalWhisperModelStatus();
    if (!status.isDownloaded) {
        throw new Error(`Local Whisper model "${status.selectedModel.label}" is not downloaded`);
    }

    giveWayIfAsked();
    await makeRoomForWhisper(status.fileUri);
    giveWayIfAsked();
    if (ticket) {
        // How much audio is left decides whether a nearly done run finishes
        // instead of giving way (utils/whisperPriority isNearlyDone).
        const info = await FileSystem.getInfoAsync(audioUri).catch(() => null);
        ticket.setAudioSeconds(info?.exists ? wavSecondsFromBytes(info.size ?? 0) : null);
    }
    beginJob('transcribe');
    try {
        const context = await getReadyContext(status.fileUri);
        const onProgress = ticket || options?.onProgress
            ? (percent: number) => {
                ticket?.setProgress(percent);
                options?.onProgress?.(percent);
            }
            : undefined;
        const vocabulary = options?.vocabulary ?? [];
        const prompt = vocabularyPrompt(vocabulary);
        const run = async (language?: string): Promise<WhisperTranscriptPayload> => {
            giveWayIfAsked();
            const response = context.transcribe(audioUri, {
                language,
                translate: false,
                ...(prompt ? { prompt } : {}),
                ...decodingOptions(),
                ...(onProgress ? { onProgress } : {}),
            });
            if (!hasAsyncTranscript(response)) return await response;
            // A text that came back whole is kept even if the person started
            // recording meanwhile; only a run Whisper really cut short gives way.
            const payload = await awaitStoppableRun(response, ticket);
            if (ticket?.yielded()) console.log('[LocalWhisper] Nearly done or finished before it could give way; keeping the text');
            return payload;
        };

        let result = await run(options?.language);
        const detecting = !options?.language || options.language === 'auto';
        const retryLanguage = detecting ? pickRetryLanguage(result?.language, options?.userLanguages ?? []) : null;
        if (retryLanguage) {
            result = await run(retryLanguage);
        }

        const text = stripPromptEcho(stripWhisperHallucinations(result?.result || result?.text || ''), vocabulary);
        const segments: TimedSegment[] = (Array.isArray(result?.segments) ? result.segments : [])
            .filter((segment) => typeof segment?.text === 'string' && Number.isFinite(segment.t0) && Number.isFinite(segment.t1))
            // A segment that is only the prompt read back has no speech behind it.
            .filter((segment) => !vocabulary.length || (!!text && !!stripPromptEcho(segment.text as string, vocabulary).trim()))
            .map((segment) => ({ text: segment.text as string, start: (segment.t0 as number) / 100, end: (segment.t1 as number) / 100 }));
        const language = typeof result?.language === 'string' && result.language ? result.language : undefined;
        return { text, segments, ...(language ? { language } : {}) };
    } finally {
        endJob('transcribe');
    }
};

/**
 * whisper.cpp needs canonical 16 kHz mono PCM16 WAV. A .wav suffix alone
 * does not guarantee sample rate, channels, encoding or header layout.
 * Normalize imported WAVs too, using the same streaming native converter.
 */
export const prepareAudioForLocalWhisper = async (audioUri: string): Promise<string> => {
    if (Platform.OS === 'web') {
        throw new Error('Local Whisper is not supported in the browser');
    }

    const transcodeModule = resolveAudioTranscodeModule();
    if (!transcodeModule) {
        throw new Error('Audio conversion module is not installed in this build');
    }

    return await transcodeModule.convertToWav(audioUri);
};

/**
 * Streams microphone audio through Whisper. `onTranscript` receives the full
 * transcript of the session so far (whisper.rn re-emits the accumulated text on
 * every update), so callers must replace their buffer rather than append to it.
 */
export const startRealtimeDictation = async (
    options: {
        language?: string;
        onTranscript?: (text: string) => void;
        /** Fired when recognition stops on its own: max duration reached, or a native error. */
        onEnd?: (error?: string) => void;
    }
): Promise<RealtimeDictationHandle> => {
    if (Platform.OS === 'web') {
        throw new Error('Local Whisper is not supported in the browser');
    }

    const status = await getLocalWhisperModelStatus();
    if (!status.isDownloaded) {
        throw new Error(`Local Whisper model "${status.selectedModel.label}" is not downloaded`);
    }

    // A background transcription gives the model to the person, and none
    // starts before dictation holds it.
    const endForeground = priority.beginForeground();
    try {
        await priority.yieldForUser();
        await makeRoomForWhisper(status.fileUri);
        beginJob('dictation');
    } finally {
        endForeground();
    }

    let finished = false;
    const finish = (error?: string) => {
        if (finished) return;
        finished = true;
        endJob('dictation');
        options.onEnd?.(error);
    };

    try {
        const context = await getReadyContext(status.fileUri);
        const vocabulary = normalizeVocabulary(await getSpeechVocabulary());
        const prompt = vocabularyPrompt(vocabulary);
        const realtimeJob = await context.transcribeRealtime({
            language: options.language,
            ...(prompt ? { prompt } : {}),
            realtimeAudioSec: REALTIME_MAX_SEC,
            realtimeAudioSliceSec: REALTIME_SLICE_SEC,
            realtimeAudioMinSec: 1,
            useVad: true,
            vadMs: 2000,
            audioSessionOnStartIos: {
                category: 'PlayAndRecord',
                options: ['MixWithOthers', 'DefaultToSpeaker'],
                mode: 'Default',
                active: true,
            },
            audioSessionOnStopIos: 'restore',
        });

        realtimeJob.subscribe((event) => {
            if (event.code !== 0 && event.code !== undefined && event.error) {
                finish(event.error);
                return;
            }

            const text = event.data?.result ?? event.data?.text;
            if (typeof text === 'string') {
                options.onTranscript?.(stripPromptEcho(stripWhisperHallucinations(text), vocabulary));
            }

            if (event.isCapturing === false) {
                finish();
            }
        });

        return {
            stop: async () => {
                try {
                    await realtimeJob.stop();
                } finally {
                    finish();
                }
            },
        };
    } catch (error) {
        finish();
        throw error;
    }
};
