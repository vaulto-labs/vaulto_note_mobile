import {
    AudioModule,
    RecordingPresets,
    requestRecordingPermissionsAsync,
    getRecordingPermissionsAsync,
    setAudioModeAsync,
    type AudioRecorder,
    type RecorderState,
    type RecordingOptions,
} from 'expo-audio';
import * as FileSystem from 'expo-file-system/legacy';
import { AppState, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import {
    encrypt, decrypt, currentEncryptionKey, deviceEncryptionKey, encryptAudioBase64ForSync, decryptAudioBase64FromSync,
    isDamagedCiphertextError, isMasterStoredHead, isV3StoredHead, masterTextToDevice, UnreadableCiphertextError, v3DecryptionKey, v3StoredAudioBytes,
} from '../crypto/encryption';
import { getMasterKey } from '../crypto/e2ee';
import { isUnsupportedAudioFile, keyHex, nativeAudioFiles, readPlainHead, readStoredHead, type AudioFileResult } from '../crypto/nativeAudioFile';
import { audioExtension } from '../utils/audioFormat';
import { inCurrentContainer } from '../utils/containerPath';
import { base64ByteLength } from './syncSelection';
import { AudioTooLargeError, audioSizeLimit, checkAudioSize, isAudioTooLarge, isOutOfMemory, JS_AUDIO_MAX_BYTES, storedAudioBytes, storedAudioUploadBytes } from '../utils/audioSizeLimit';
import * as Crypto from 'expo-crypto';
import { ActiveClock, LONG_MEETING_PART_SECONDS, msToStoredSeconds, resolveRecordedMs } from '../utils/recordingClock';
import { fileNameOf, isRecorderOutputName, recorderFolder, shouldSweepRecorderOutput, RAW_AUDIO_MAX_AGE_MS, type RecordedNote } from '../utils/recordingRecovery';
import { loadRecoveryState, noteRecordingHandled, noteRecordingJoin, noteRecordingMode, noteRecordingPart } from './recordingJournal';
import { backgroundRecordingPlan } from '../utils/backgroundRecording';
import { clearExportTemp } from './exportTemp';
import { sweepSharedAudio } from './audioShareFiles';
import { eraseTemporaryFiles } from './temporaryFiles';

export const MAX_RECORDING_DURATION_MS = 5 * 60 * 1000; // 5 minutes in milliseconds



/** A meeting may run up to an hour; it is recorded in short segments (see rollSegment). */
export const MAX_MEETING_DURATION_MS = 60 * 60 * 1000;
/** Each meeting segment stays well under what one transcription request handles. */
export const MEETING_SEGMENT_MS = 4.5 * 60 * 1000;

export interface AudioRecording {
    uri: string;
    duration: number; // in seconds
    mimeType: string;
    /** Meeting mode: the recording is a meeting; transcribe per segment, then summarise. */
    meeting?: boolean;
    /** Meeting mode: the short files `uri` was joined from, in order (for transcription). */
    segments?: string[];
    /** `uri` cut up for its transcript (stopRecording's `cutOverSeconds`), in order. */
    pieces?: string[];
    /**
     * An unfinished recording saved after a kill: every recorder file it was
     * recovered from. Once the note stores it they are never offered again.
     */
    recoveredFrom?: string[];
    /**
     * The microphone heard (almost) only silence and the user kept it anyway:
     * the note says so instead of showing an empty page.
     */
    noSpeech?: boolean;
    /** What the phone's own recognizer heard while recording: the note's text when nothing else can transcribe. */
    liveText?: string;
}

/**
 * `AudioModule.AudioRecorder` expects the per-platform options already flattened
 * (the same thing expo-audio's `useAudioRecorder` hook does before constructing it).
 */
function flattenRecordingOptions(options: RecordingOptions): Partial<RecordingOptions> {
    const common = {
        extension: options.extension,
        sampleRate: options.sampleRate,
        numberOfChannels: options.numberOfChannels,
        bitRate: options.bitRate,
        isMeteringEnabled: options.isMeteringEnabled ?? false,
    };
    if (Platform.OS === 'ios') {
        return { ...common, ...options.ios };
    }
    if (Platform.OS === 'android') {
        return { ...common, ...options.android };
    }
    return { ...common, ...options.web };
}

/**
 * Background recording is on whatever the notification permission says, and
 * starting a recording never asks for it (see backgroundRecordingPlan).
 */
const backgroundRecording = (): boolean => backgroundRecordingPlan({ platform: Platform.OS }).background;

type AdtsRecorder = {
    remuxAdts(uri: string): Promise<string>;
    splitAdts(uri: string, segmentMs: number): Promise<string[]>;
    beginAdtsSync?(uri: string): void;
    endAdtsSync?(uri: string): void;
};

// ADTS has a header on each frame. A power cut cannot orphan the entire
// lecture for lack of a final MP4 index. Old builds keep their old recorder.
const adtsRecorder = (): AdtsRecorder | null => {
    if (Platform.OS !== 'android') return null;
    const native = NativeModules.AudioConcat as Partial<AdtsRecorder> | undefined;
    return native?.remuxAdts && native.splitAdts ? native as AdtsRecorder : null;
};

class AudioServiceClass {
    private recording: AudioRecorder | null = null;
    private adtsUri: string | null = null;
    /** Written beside ink: never rolled into parts while it runs. */
    private isInk = false;

    get capturesContinuousInk(): boolean {
        return this.isInk && !!this.adtsUri;
    }

    /**
     * The recorder file being written: the whole recording on Android; on iOS
     * its first part, the recovery finds the others through the journal.
     */
    get inkSource(): string | null {
        const uri = this.adtsUri ?? (Platform.OS === 'ios' ? this.recording?.uri : null);
        return uri ? fileNameOf(uri).replace(/\.aac$/, '.m4a') : null;
    }

    /** Convert only a closed recording. A failed conversion retains the original for recovery. */
    async closeInkStream(source: string, split: boolean | ((uri: string) => Promise<boolean>)): Promise<{ uri: string; segments?: string[] }> {
        const native = adtsRecorder();
        if (!native) throw new Error('No ADTS reader');
        const uri = await native.remuxAdts(source);
        let segments: string[] | undefined;
        if (typeof split === 'function' ? await split(uri).catch(() => true) : split) {
            try {
                const parts = await native.splitAdts(source, MEETING_SEGMENT_MS);
                if (parts.length > 1) segments = parts;
                else if (parts.length) await FileSystem.deleteAsync(parts[0], { idempotent: true });
            } catch (error) {
                // A transcription failure cannot invalidate the complete, playable original.
                console.warn('[AudioService] Could not prepare transcription parts', error);
            }
        }
        await FileSystem.deleteAsync(source, { idempotent: true }).catch(() => undefined);
        return { uri, ...(segments ? { segments } : {}) };
    }

    private finishInkSync(): void {
        const uri = this.adtsUri;
        this.adtsUri = null;
        if (uri) adtsRecorder()?.endAdtsSync?.(uri);
    }
    private playbackCopySequence = 0;
    /** Recordings being stored right now (storedAudioSettled). */
    private readonly savesInFlight = new Set<Promise<unknown>>();
    private recordingStartTime: number = 0;
    // Recording time without pauses, for the saved duration (the start time above
    // includes pauses). Meetings add their finished segments' lengths.
    private activeClock = new ActiveClock();
    private completedSegmentsMs = 0;
    private meteringTimer: ReturnType<typeof setInterval> | null = null;
    private micPermissionGranted = false;
    // The recording in progress, for offering it back if the app is killed
    // (see utils/recordingRecovery): a meeting's parts share one session.
    private session: { id: string; startedAt: number; mode: 'note' | 'meeting'; note?: RecordedNote } | null = null;
    private recordedNote: RecordedNote | undefined;
    private sessionUris: string[] = [];
    private rollingSegment = false;
    // iOS: the system took the microphone away (a call, Siri, an alarm). The
    // file so far is closed at once and the recording goes on in a new one.
    private held: string[] = [];
    private interrupted = false;
    private holding: Promise<void> | null = null;
    private resuming: Promise<boolean> | null = null;
    private pausedByUser = false;
    /** Parts of this recording were handed out already (rollSegment): the caller joins them all. */
    private handedOut = false;
    private watchingInterruptions = false;
    private interruptionListener: ((interrupted: boolean) => void) | null = null;
    /** Recorder files written since the app started: never leftovers of an earlier run. */
    private readonly filesThisRun = new Set<string>();

    /** Told when the microphone starts and stops (services/recordingPriority: Whisper gives way). */
    private activityListener: ((recording: boolean) => void) | null = null;
    private recordingActive = false;

    onRecordingActivity(listener: ((recording: boolean) => void) | null): void {
        this.activityListener = listener;
    }

    private setRecordingActive(active: boolean): void {
        if (this.recordingActive === active) return;
        this.recordingActive = active;
        try {
            this.activityListener?.(active);
        } catch {
            // A listener never breaks recording.
        }
    }

    private stopMetering(): void {
        if (this.meteringTimer) {
            clearInterval(this.meteringTimer);
            this.meteringTimer = null;
        }
    }

    private async releaseRecorder(recorder: AudioRecorder): Promise<void> {
        this.stopMetering();
        try {
            if (recorder.isRecording) {
                await recorder.stop();
            }
        } catch (error) {
            console.warn('[AudioService] Failed to stop recorder during release:', error);
        }
        try {
            recorder.release();
        } catch {
            // Already released
        }
    }

    private async encryptAudioPayload(payloadBase64: string): Promise<string> {
        return await encrypt(payloadBase64);
    }

    private async decryptAudioPayload(payload: string): Promise<string> {
        return await decrypt(payload);
    }

    private async getAudioDir(): Promise<string> {
        if (Platform.OS === 'web') {
            throw new Error('Audio recording not supported on web');
        }

        // Try to get base directory, with fallback
        // @ts-ignore
        let baseDir = FileSystem.documentDirectory;

        if (!baseDir) {
            // @ts-ignore
            baseDir = FileSystem.cacheDirectory;
        }

        if (!baseDir) {
            // Last resort: use a default path that Expo GO can handle
            // This path will be created by FileSystem when needed
            console.warn('Using fallback audio directory');
            return 'file:///data/user/0/host.exp.exponent/cache/audio/';
        }

        return `${baseDir}audio/`;
    }

    /**
     * Initialize the audio directory
     */
    async init(): Promise<void> {
        if (Platform.OS === 'web') return;
        try {
            const audioDir = await this.getAudioDir();
            const dirInfo = await FileSystem.getInfoAsync(audioDir);
            if (!dirInfo.exists) {
                await FileSystem.makeDirectoryAsync(audioDir, { intermediates: true });
            }
        } catch (error) {
            console.warn('Could not initialize audio directory, will use temp storage:', error);
            // Don't throw - let Recording handle its own temp storage
        }
    }

    /**
     * Request audio recording permissions
     */
    async requestPermissions(): Promise<boolean> {
        if (Platform.OS === 'web') return false;
        try {
            // Asking goes through the system's permission flow every time
            // (6 s on an emulator before the recorder could start); reading a
            // granted permission is quicker, and once granted it holds for the
            // life of the process (Android and iOS restart the app when it is
            // revoked), so later recordings start without either call.
            if (this.micPermissionGranted) return true;
            const current = await getRecordingPermissionsAsync().catch(() => null);
            const granted = current?.granted || (await requestRecordingPermissionsAsync()).granted;
            this.micPermissionGranted = granted;
            return granted;
        } catch (error) {
            console.error('Error requesting audio permissions:', error);
            return false;
        }
    }

    /**
     * Start recording audio
     */
    /**
     * Start recording audio
     */
    private lastMeteringCallback?: (level: number) => void;
    private lastRecordingMode: 'note' | 'meeting' = 'note';

    async startRecording(
        onMeteringUpdate?: (level: number) => void,
        mode: 'note' | 'meeting' = 'note',
        options: { permissionGranted?: boolean; ink?: boolean; note?: RecordedNote } = {},
    ): Promise<void> {
        this.lastMeteringCallback = onMeteringUpdate;
        this.lastRecordingMode = mode;
        this.recordedNote = options.note;
        if (Platform.OS === 'web') {
            alert('Audio recording is not supported in the browser. Please use the mobile app.');
            return;
        }
        // First of all: a transcription running on its own gives the CPU to the person.
        this.setRecordingActive(true);
        try {
            // The recorder asked already; asking again is a native round trip
            // on every start (and every meeting segment).
            const hasPermission = options.permissionGranted || await this.requestPermissions();
            if (!hasPermission) {
                throw new Error('Audio recording permission not granted');
            }

            // Set audio mode for recording
            // Background recording: without it the recorder pauses itself as soon
            // as the screen turns off or another app comes to the front, and a
            // voice note taken with the phone in a pocket came out cut short.
            // Android keeps the microphone through a foreground service with a
            // "recording" notification (hidden, not refused, when notifications are
            // not allowed); iOS through the audio background mode.
            await setAudioModeAsync({
                allowsRecording: true,
                playsInSilentMode: true,
                allowsBackgroundRecording: backgroundRecording(),
            });

            console.log('[V3] Creating audio recording...');

            // AAC/m4a, 44.1 kHz mono @ 64 kbps for every recording. Phone microphones
            // are mono, so the HIGH_QUALITY stereo 128 kbps preset only doubled the file:
            // slower cloud uploads and sync for no gain in speech (meetings proved it).
            // An .m4a gets its index only at the end: a power cut left nothing of it (0 bytes).
            const continuous = adtsRecorder();
            // With JS file encryption, 64 kb/s exceeds the 12 MiB cap in 26 minutes.
            // Speech at 24 kb/s for an hour fits including the audio container.
            const speech = options.ink && !(await nativeAudioFiles())
                ? { sampleRate: 22050, bitRate: 24000 }
                : { sampleRate: 44100, bitRate: 64000 };
            const recordingOptions: RecordingOptions = {
                ...RecordingPresets.HIGH_QUALITY,
                numberOfChannels: 1,
                ...speech,
                android: {
                    ...RecordingPresets.HIGH_QUALITY.android, numberOfChannels: 1, ...speech,
                    ...(continuous ? { extension: '.aac', outputFormat: 'aac_adts', sampleRate: 44100 } : {}),
                } as any,
                ios: { ...RecordingPresets.HIGH_QUALITY.ios, numberOfChannels: 1, ...speech } as any,
                isMeteringEnabled: true,
            };

            // Ensure any existing recording is released before creating a new one
            if (this.recording) {
                console.log('[AudioService] Cleaning up dangling recording instance');
                await this.releaseRecorder(this.recording);
                this.finishInkSync();
                this.recording = null;
            }

            // Create recording - it will use its own temp storage
            const recording = new AudioModule.AudioRecorder(flattenRecordingOptions(recordingOptions));
            try {
                await recording.prepareToRecordAsync();
                recording.record();
            } catch (error) {
                await this.releaseRecorder(recording);
                throw error;
            }

            if (onMeteringUpdate) {
                this.meteringTimer = setInterval(() => {
                    try {
                        const status = recording.getStatus();
                        if (status.isRecording && status.metering !== undefined) {
                            onMeteringUpdate(status.metering);
                        }
                    } catch {
                        this.stopMetering();
                    }
                }, 100);
            }

            console.log('[V3] Recording created successfully');
            this.recording = recording;
            this.recordingStartTime = Date.now();
            this.adtsUri = continuous ? recording.uri : null;
            this.isInk = !!options.ink;
            if (this.adtsUri) {
                this.filesThisRun.add(fileNameOf(this.adtsUri));
                continuous?.beginAdtsSync?.(this.adtsUri);
            }
            // Give the journal the final name even if the process dies before remux.
            this.trackRecordingPart(this.adtsUri?.replace(/\.aac$/, '.m4a') ?? recording.uri, mode);
            this.activeClock.start(this.recordingStartTime);
            this.completedSegmentsMs = 0;
            if (!this.rollingSegment) this.forgetInterruption();
            this.watchInterruptions();
        } catch (error) {
            console.error('Failed to start recording:', error);
            if (!this.recording) this.setRecordingActive(false);
            throw error;
        }
    }

    /** Told when the system takes the microphone away and when recording goes on. */
    onInterruption(listener: ((interrupted: boolean) => void) | null): void {
        this.interruptionListener = listener;
    }

    private forgetInterruption(): void {
        this.held = [];
        this.interrupted = false;
        this.pausedByUser = false;
        this.handedOut = false;
    }

    /** iOS only: Android's recorder keeps running through a call. */
    private watchInterruptions(): void {
        if (this.watchingInterruptions || Platform.OS !== 'ios' || !NativeModules.AudioInterruption) return;
        this.watchingInterruptions = true;
        new NativeEventEmitter(NativeModules.AudioInterruption).addListener('audioInterruption', (event: { began: boolean; at?: number; shouldResume?: boolean }) => {
            if (event.began) this.holdRecording(event.at);
            else if (event.shouldResume && !this.pausedByUser) void this.continueRecording().catch(() => undefined);
        });
        // The end of a call is not always announced to an app that was stopped meanwhile.
        AppState.addEventListener('change', (state) => {
            if (state === 'active' && this.interrupted && !this.pausedByUser) void this.continueRecording().catch(() => undefined);
        });
    }

    private holdRecording(at: number = Date.now()): void {
        const recorder = this.recording;
        // A part being switched right now ends by itself (rollSegment).
        if (!recorder || this.interrupted || this.rollingSegment) return;
        this.interrupted = true;
        this.activeClock.pause(Math.min(at, Date.now()));
        this.stopMetering();
        this.recording = null;
        this.holding = (async () => {
            const uri = recorder.uri;
            try {
                await recorder.stop();
            } catch (error) {
                console.warn('[AudioService] Could not close the interrupted part', error);
            }
            try { recorder.release(); } catch { /* native recorder already gone */ }
            // A part that did not close is left out of the join natively.
            if (uri) this.held.push(uri);
        })();
        this.setRecordingActive(false);
        this.interruptionListener?.(true);
    }

    /** Goes on in a new part after an interruption; false while the microphone is still taken. */
    private continueRecording(): Promise<boolean> {
        if (this.resuming) return this.resuming;
        const run = (async () => {
            await this.holding;
            if (!this.interrupted) return !!this.recording;
            const recordedMs = this.completedSegmentsMs + this.activeClock.elapsedMs(Date.now());
            const startedAt = this.recordingStartTime;
            try {
                this.rollingSegment = true;
                await this.startRecording(this.lastMeteringCallback, this.lastRecordingMode, { permissionGranted: true });
            } catch {
                return false;
            } finally {
                this.rollingSegment = false;
            }
            this.recordingStartTime = startedAt;
            this.completedSegmentsMs = recordedMs;
            const recorder = this.recording as AudioRecorder | null;
            if (recorder?.isRecording === false) {
                // Accepted, but the microphone is still someone else's.
                await this.releaseRecorder(recorder);
                this.recording = null;
                this.activeClock.reset();
                this.setRecordingActive(false);
                return false;
            }
            this.interrupted = false;
            this.pausedByUser = false;
            this.interruptionListener?.(false);
            return true;
        })();
        this.resuming = run;
        const clear = () => { if (this.resuming === run) this.resuming = null; };
        void run.then(clear, clear);
        return run;
    }

    /** Notes the file being written, so an interrupted recording can be found after a kill. */
    private trackRecordingPart(uri: string | null | undefined, mode: 'note' | 'meeting'): void {
        if (!this.rollingSegment || !this.session) {
            this.session = { id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, startedAt: Date.now(), mode, ...(this.recordedNote ? { note: this.recordedNote } : {}) };
            this.sessionUris = [];
        }
        if (!uri) return;
        this.sessionUris.push(uri);
        this.filesThisRun.add(fileNameOf(uri));
        void noteRecordingPart(this.session, uri);
    }

    /**
     * The recording in progress became a meeting (the "Meeting" switch turned
     * on mid-recording, "Continue as a meeting") or went back to a note before
     * its first part closed. The next parts and the recovery journal follow it,
     * so a meeting cut off by a kill is offered back as a meeting.
     */
    setRecordingMode(mode: 'note' | 'meeting'): void {
        this.lastRecordingMode = mode;
        if (!this.session || this.session.mode === mode) return;
        this.session = { ...this.session, mode };
        void noteRecordingMode(this.session.id, mode);
    }

    /** Names of recorder files written since the app started. */
    getFilesRecordedThisRun(): Set<string> {
        return new Set(this.filesThisRun);
    }

    /**
     * Recorder files are stored in a note (or discarded): an interrupted
     * recording is no longer offered for them.
     */
    markRecordingHandled(uris: Array<string | null | undefined>): Promise<void> {
        return noteRecordingHandled(uris);
    }

    /** Discard a temporary recording explicitly finished by its owner. */
    async discardTemporaryRecording(recording: AudioRecording | null): Promise<void> {
        if (!recording?.uri) return;
        await noteRecordingHandled([recording.uri]);
        await this.deleteAudioFile(recording.uri).catch(() => undefined);
    }

    /**
     * Stop recording and return the audio file. `cutOverSeconds`: a last part
     * longer than this comes with its `pieces` too (Android).
     */
    async stopRecording(cutOverSeconds = Infinity): Promise<AudioRecording | null> {
        if (Platform.OS === 'web') return null;
        this.setRecordingActive(false);
        await this.resuming?.catch(() => undefined);
        await this.holding;
        try {
            const held = this.held;
            if (this.interrupted && held.length) {
                const ms = this.completedSegmentsMs + this.activeClock.elapsedMs(Date.now());
                return await this.joinHeld(held, msToStoredSeconds(ms));
            }
            if (!this.recording) {
                return null;
            }

            const recorder = this.recording;
            this.stopMetering();
            // Read before stop: the recorder's own count skips paused time.
            const nativeMs = this.readNativeDurationMs(recorder);
            const trackedMs = this.activeClock.elapsedMs(Date.now());
            const stream = this.adtsUri;
            let uri: string | null = null;
            try {
                await recorder.stop();
                uri = recorder.uri;
            } catch (error) {
                // A dead microphone can still have left complete ADTS frames.
                if (!stream && !held.length) throw error;
            } finally {
                this.finishInkSync();
                try { recorder.release(); } catch { /* native recorder already gone */ }
            }
            const partMs = resolveRecordedMs(nativeMs, trackedMs);
            const duration = msToStoredSeconds(this.completedSegmentsMs + partMs);
            if (stream && this.isInk) {
                const audio = await this.closeInkStream(stream, duration * 1000 > MEETING_SEGMENT_MS);
                return { ...audio, duration, mimeType: 'audio/m4a' };
            }
            if (stream) {
                const { uri: whole, segments: pieces } = await this.closeInkStream(stream, partMs > cutOverSeconds * 1000);
                return { uri: whole, duration, mimeType: 'audio/m4a', ...(pieces ? { pieces } : {}) };
            }

            if (held.length) return await this.joinHeld([...held, ...(uri ? [uri] : [])], duration);

            if (!uri) {
                return null;
            }

            // Paused time is not part of the recording (nor of a meeting's earlier parts).
            return {
                uri,
                duration,
                mimeType: 'audio/m4a', // AAC audio in M4A container
            };
        } catch (error) {
            console.error('Error stopping recording:', error);
            throw error;
        } finally {
            this.recording = null;
            this.recordingStartTime = 0;
            this.activeClock.reset();
            this.completedSegmentsMs = 0;
            this.forgetInterruption();
        }
    }

    /**
     * One recording again after interruptions. When the caller has earlier
     * parts, or the join fails, `segments` names every file so none is lost.
     */
    private async joinHeld(parts: string[], duration: number): Promise<AudioRecording> {
        const base = { duration, mimeType: 'audio/m4a' };
        if (parts.length === 1) return { ...base, uri: parts[0] };
        if (this.handedOut) return { ...base, uri: parts[0], segments: parts };
        try {
            return { ...base, uri: await this.concatSegments(parts) };
        } catch (error) {
            console.warn('[AudioService] Could not join the interrupted recording', error);
            return { ...base, uri: parts[0], meeting: true, segments: parts };
        }
    }

    /**
     * Time recorded so far without pauses (all meeting parts included): the
     * recorder's timer reads this, so what it shows is what gets stored.
     */
    getRecordedMs(): number {
        if (!this.recording && !this.interrupted) return 0;
        return this.completedSegmentsMs + this.activeClock.elapsedMs(Date.now());
    }

    private readNativeDurationMs(recorder: AudioRecorder): number | null {
        try {
            const value = recorder.getStatus()?.durationMillis;
            return typeof value === 'number' && Number.isFinite(value) ? value : null;
        } catch {
            return null;
        }
    }

    /**
     * Meeting mode: closes the current segment and continues recording into a
     * new one with the same settings; returns the finished segment's file.
     * The gap is a few milliseconds. `earlier`: what an interruption had cut
     * off from this segment, before `uri`. `pieces`: `uri` cut up for its
     * transcript, when it grew long with the screen off.
     */
    async rollSegment(): Promise<{ uri: string | null; restarted: boolean; earlier?: string[]; pieces?: string[] }> {
        await this.resuming?.catch(() => undefined);
        // Waiting for the microphone: the segment goes on when it is back.
        if (this.interrupted) return { uri: null, restarted: true };
        if (!this.recording) return { uri: null, restarted: false };
        const recorder = this.recording;
        const earlier = this.held.length ? { earlier: this.held } : {};
        this.held = [];
        this.handedOut = true;
        this.stopMetering();
        const segmentMs = resolveRecordedMs(this.readNativeDurationMs(recorder), this.activeClock.elapsedMs(Date.now()));
        const completedBefore = this.completedSegmentsMs;
        const stream = this.adtsUri;
        await recorder.stop();
        const file = recorder.uri ?? null;
        this.finishInkSync();
        recorder.release();
        this.recording = null;
        // Once the next part records: closing 25 minutes takes a while. If it
        // fails, the stream is kept for the recovery at the next start.
        const finished = async (): Promise<{ uri: string | null; pieces?: string[] }> => {
            if (!stream) return { uri: file };
            return this.closeInkStream(stream, segmentMs > LONG_MEETING_PART_SECONDS * 1000).then(
                ({ uri, segments: pieces }) => ({ uri, ...(pieces ? { pieces } : {}) }),
                (error) => {
                    console.warn('[AudioService] Could not close a finished part', error);
                    return { uri: null };
                },
            );
        };
        const startedAt = this.recordingStartTime;
        try {
            this.rollingSegment = true;
            await this.startRecording(this.lastMeteringCallback, this.lastRecordingMode, { permissionGranted: true });
        } catch (error) {
            // The finished segment is still good: hand it back so the meeting
            // can be saved with what was recorded so far.
            console.warn('[AudioService] Could not start the next segment', error);
            return { ...await finished(), restarted: false, ...earlier };
        } finally {
            this.rollingSegment = false;
        }
        // The caller tracks the total length; keep the original start for it.
        this.recordingStartTime = startedAt;
        // startRecording reset the counters; the finished part still counts.
        this.completedSegmentsMs = completedBefore + segmentMs;
        return { ...await finished(), restarted: true, ...earlier };
    }

    /** Joins meeting segments into one .m4a (natively, the audio is copied as it is). */
    async concatSegments(uris: string[]): Promise<string> {
        if (uris.length === 1) return uris[0];
        const native = NativeModules.AudioConcat as { concatM4a?: (uris: string[]) => Promise<string> } | undefined;
        if (native?.concatM4a) {
            const joined = await native.concatM4a(uris);
            // Storing the join stores its parts: they are not offered back after a kill.
            await noteRecordingJoin(joined, uris).catch(() => undefined);
            return joined;
        }
        throw new Error('Joining audio segments is not supported on this platform yet');
    }

    async pauseRecording(): Promise<void> {
        this.pausedByUser = true;
        if (this.recording) {
            this.recording.pause();
            this.activeClock.pause(Date.now());
        }
    }

    /**
     * Resume recording
     */
    async resumeRecording(): Promise<void> {
        if (this.interrupted) {
            if (!(await this.continueRecording())) throw new Error('The microphone is in use');
            return;
        }
        this.pausedByUser = false;
        if (this.recording) {
            this.recording.record();
            this.activeClock.resume(Date.now());
        }
    }

    /**
     * Get current recording status
     */
    async getRecordingStatus(): Promise<(RecorderState & { interrupted?: boolean }) | null> {
        // On iOS the status goes on saying "recording" after the system has
        // stopped it; the recorder itself knows.
        if (Platform.OS === 'ios' && this.recording && !this.pausedByUser && !this.rollingSegment && !this.recording.isRecording) {
            this.holdRecording();
            void this.continueRecording().catch(() => undefined);
        }
        if (this.interrupted) {
            return { canRecord: true, isRecording: false, interrupted: true, durationMillis: this.getRecordedMs() } as RecorderState & { interrupted: boolean };
        }
        if (!this.recording) {
            return null;
        }
        return this.recording.getStatus();
    }

    /**
     * Cancel recording and clean up
     */
    async cancelRecording(): Promise<void> {
        this.setRecordingActive(false);
        await this.resuming?.catch(() => undefined);
        await this.holding;
        const held = this.held;
        const wasInterrupted = this.interrupted;
        this.forgetInterruption();
        if (held.length) {
            await noteRecordingHandled([...this.sessionUris, ...held]);
            for (const uri of held) await this.deleteAudioFile(uri).catch(() => undefined);
        }
        if (wasInterrupted && !this.recording) {
            this.recordingStartTime = 0;
            this.activeClock.reset();
            this.completedSegmentsMs = 0;
        }
        if (this.recording) {
            const recorder = this.recording;
            const original = this.adtsUri ?? recorder.uri;
            const sources = [...this.sessionUris];
            try {
                this.stopMetering();
                await recorder.stop();
            } catch (err) {
                console.error('Error cancelling recording:', err);
            } finally {
                const uri = original ?? recorder.uri;
                this.finishInkSync();
                try { recorder.release(); } catch { /* native recorder already gone */ }
                this.recording = null;
                this.recordingStartTime = 0;
                this.activeClock.reset();
                this.completedSegmentsMs = 0;
                // An explicit discard must remain a discard even if native Stop failed.
                await noteRecordingHandled([...sources, uri]);
                if (uri) await this.deleteAudioFile(uri).catch(() => undefined);
            }
        }
    }

    private async ensureAudioDir(): Promise<string> {
        const audioDir = await this.getAudioDir();
        const dirInfo = await FileSystem.getInfoAsync(audioDir);
        if (!dirInfo.exists) {
            await FileSystem.makeDirectoryAsync(audioDir, { intermediates: true });
        }
        return audioDir;
    }

    private static fileUri(uri: string): string {
        // Saved before an update of the app: iOS has moved the file since.
        if (Platform.OS === 'ios') return inCurrentContainer(uri, FileSystem.documentDirectory);
        // Robust path handling for Android absolute paths
        return Platform.OS === 'android' && uri.startsWith('/') && !uri.startsWith('file://') ? `file://${uri}` : uri;
    }

    /** Where a file saved under `path` is now (iOS moves the app's folder on an update). */
    currentPath(path: string): string {
        return Platform.OS === 'ios' ? inCurrentContainer(path, FileSystem.documentDirectory) : path;
    }

    /**
     * A stored file read natively (crypto/nativeAudioFile), or null for the JS
     * code: no native module, or a format it leaves to JS. In JS the whole file
     * is in memory several times over; with `guard` (sync, where a failure comes
     * back at every pass) a stored file too large for that is refused in words
     * (AudioTooLargeError) instead of running out of memory.
     */
    private async withStoredFile<T>(
        uri: string,
        run: (native: NonNullable<Awaited<ReturnType<typeof nativeAudioFiles>>>, key: Uint8Array) => Promise<T>,
        guard = false,
    ): Promise<T | null> {
        const native = await nativeAudioFiles();
        // A missing file: the JS read below fails as it always did.
        const info = native ? await FileSystem.getInfoAsync(uri).catch(() => null) : null;
        if (native && info?.exists) {
            const head = await readStoredHead(uri);
            const key = await v3DecryptionKey(head);
            if (key) {
                try {
                    return await run(native, key);
                } catch (error) {
                    if ((error as { code?: string } | null)?.code === 'BAD_TAG') {
                        // Moved to another key between the two reads (moveAudioFileToDeviceKey): not damaged.
                        const headNow = await readStoredHead(uri).catch(() => head);
                        const keyNow = headNow.slice(0, 4) !== head.slice(0, 4) ? await v3DecryptionKey(headNow) : null;
                        if (keyNow) return await run(native, keyNow);
                    }
                    if (!isUnsupportedAudioFile(error)) throw error;
                }
            }
        }
        if (guard) checkAudioSize(storedAudioBytes(await this.getFileSize(uri)), false);
        return null;
    }

    /**
     * Save audio file permanently with encryption.
     *
     * Natively, from file to file: the stored text is the same `encrypt()` of the
     * file's base64 the JS code writes (and still writes without the module).
     */
    async saveAudioFile(
        tempUri: string,
        shouldDeleteOriginal: boolean = true
    ): Promise<string> {
        return this.tracked(this.storeAudioFile(tempUri, shouldDeleteOriginal));
    }

    private async tracked<T>(saving: Promise<T>): Promise<T> {
        this.savesInFlight.add(saving);
        try {
            return await saving;
        } finally {
            this.savesInFlight.delete(saving);
        }
    }

    private async storeAudioFile(tempUri: string, shouldDeleteOriginal: boolean): Promise<string> {
        if (Platform.OS === 'web') return tempUri;
        try {
            const audioDir = await this.ensureAudioDir();
            const size = await this.getFileSize(tempUri);
            const native = size > 0 ? await nativeAudioFiles() : null;
            // Over the limit: said in words now, nothing written.
            checkAudioSize(size, !!native);

            let targetUri: string;
            if (native) {
                const head = await readPlainHead(tempUri);
                targetUri = `${audioDir}audio_${Date.now()}.${audioExtension(head, tempUri)}`;
                const { key, prefix } = await currentEncryptionKey();
                await native.encryptFile(tempUri, targetUri, keyHex(key), prefix);
            } else {
                // Read the audio file
                const audioData = await FileSystem.readAsStringAsync(tempUri, {
                    encoding: 'base64',
                });
                targetUri = `${audioDir}audio_${Date.now()}.${audioExtension(audioData, tempUri)}`;

                // Encrypt the audio data
                const encryptedData = await this.encryptAudioPayload(audioData);

                // Save encrypted data
                await FileSystem.writeAsStringAsync(targetUri, encryptedData, {
                    encoding: 'utf8',
                });
            }

            // Delete temp file if requested
            if (shouldDeleteOriginal) {
                // For retained sources, NoteEditScreen acknowledges after the DB write.
                await noteRecordingHandled([tempUri]);
                await FileSystem.deleteAsync(tempUri, { idempotent: true });
            }

            return targetUri;
        } catch (error) {
            console.error('Error saving audio file:', error);
            if (isOutOfMemory(error)) {
                // Never the raw Java message: the size check above missed it (an unknown size).
                throw new AudioTooLargeError(await this.getFileSize(tempUri), JS_AUDIO_MAX_BYTES);
            }
            throw error;
        }
    }

    /**
     * Read and decrypt audio file
     */
    async readAudioFile(uri: string, tempPrefix: string = 'temp'): Promise<string> {
        if (Platform.OS === 'web') return uri;
        try {
            const sourceUri = AudioServiceClass.fileUri(uri);

            // Create temp file for playback
            // @ts-ignore
            const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
            if (!cacheDir) {
                throw new Error('No cache directory available for audio playback');
            }
            const sanitizedPrefix = (tempPrefix || 'temp').replace(/[^a-z0-9_-]/gi, '') || 'temp';
            const tempBase = `${cacheDir}${sanitizedPrefix}_${Date.now()}_${++this.playbackCopySequence}`;

            const natively = await this.withStoredFile(sourceUri, async (native, key) => {
                const partUri = `${tempBase}.decrypting`;
                const result = await native.decryptFile(sourceUri, partUri, keyHex(key));
                const tempUri = `${tempBase}.${audioExtension(result.head, sourceUri)}`;
                await FileSystem.moveAsync({ from: partUri, to: tempUri });
                return tempUri;
            });
            if (natively) return natively;

            // Read encrypted data
            const encryptedData = await FileSystem.readAsStringAsync(sourceUri, {
                encoding: 'utf8',
            });

            // Decrypt
            const decryptedData = await this.decryptAudioPayload(encryptedData);

            const tempUri = `${tempBase}.${audioExtension(decryptedData, sourceUri)}`;
            await FileSystem.writeAsStringAsync(tempUri, decryptedData, {
                encoding: 'base64',
            });


            return tempUri;
        } catch (error: any) {
            // Suppress RedBox for file not found errors
            if (error?.message?.includes('ENOENT') || error?.code === 'ENOENT' || error?.message?.includes('No such file')) {
                console.log('[AudioService] File not found (likely deleted):', uri);
            } else {
                console.error('Error reading audio file:', error);
            }
            throw error;
        }
    }

    /**
     * Read a locally stored (encrypted) audio file and return the plaintext
     * audio as base64. Used to export notes (services/notesTransfer); the whole
     * recording is in JS memory, so one too large for that is refused in words.
     */
    async readAudioBase64(uri: string): Promise<string> {
        if (Platform.OS === 'web') throw new Error('Audio sync not supported on web');
        const sourceUri = AudioServiceClass.fileUri(uri);
        checkAudioSize(storedAudioBytes(await this.getFileSize(sourceUri)), false);
        const encryptedData = await FileSystem.readAsStringAsync(sourceUri, { encoding: 'utf8' });
        return await this.decryptAudioPayload(encryptedData);
    }

    /**
     * A stored recording as a plain audio file at `targetUri` (sharing it).
     * Natively from file to file, whatever its size; a format only the JS code
     * reads, or without the native module, through JS memory within its
     * limit (AudioTooLargeError over it). Returns base64 of the first bytes, for
     * utils/audioFormat. Nothing is left at `targetUri` on failure.
     */
    async decryptAudioTo(uri: string, targetUri: string): Promise<string> {
        if (Platform.OS === 'web') throw new Error('Audio sync not supported on web');
        const sourceUri = AudioServiceClass.fileUri(uri);
        const natively = await this.withStoredFile(sourceUri, (native, key) => native.decryptFile(sourceUri, targetUri, keyHex(key)));
        if (natively) return natively.head;
        // A locked key is said as such, before the size JS could take.
        await v3DecryptionKey(await readStoredHead(sourceUri));
        const plainBase64 = await this.readAudioBase64(sourceUri);
        try {
            await FileSystem.writeAsStringAsync(targetUri, plainBase64, { encoding: 'base64' });
        } catch (error) {
            await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => undefined);
            throw error;
        }
        return plainBase64.slice(0, 64);
    }

    /**
     * Runs `run` with a stored recording's file URI and its key (hex) when the
     * native code reads it (the module is there and matched the JS code, the
     * file is in the phone's v3 format): the notes export decrypts it straight
     * into its ZIP (ZipWriterModule), with no decrypted copy on disk. Null when
     * it does not, or when `run` rejects UNSUPPORTED: the caller then uses
     * readAudioBase64 within its limit.
     */
    async withNativeAudioKey<T>(uri: string, run: (fileUri: string, keyHex: string) => Promise<T>): Promise<T | null> {
        if (Platform.OS === 'web') return null;
        const sourceUri = AudioServiceClass.fileUri(uri);
        return this.withStoredFile(sourceUri, async (_native, key) => run(sourceUri, keyHex(key)));
    }

    /**
     * Persist plaintext audio (base64) as a new encrypted local audio file and
     * return its path. Used when notes are imported (and by sync without the native module).
     */
    async writeAudioBase64(plainBase64: string): Promise<string> {
        return this.tracked(this.storeAudioBase64(plainBase64));
    }

    private async storeAudioBase64(plainBase64: string): Promise<string> {
        if (Platform.OS === 'web') throw new Error('Audio sync not supported on web');
        const filename = `audio_${Date.now()}.${audioExtension(plainBase64)}`;
        const audioDir = await this.ensureAudioDir();
        const targetUri = `${audioDir}${filename}`;
        const encryptedData = await this.encryptAudioPayload(plainBase64);
        await FileSystem.writeAsStringAsync(targetUri, encryptedData, { encoding: 'utf8' });
        return targetUri;
    }

    /**
     * The bytes sync uploads for a stored recording, written to `uploadUri`:
     * VAE1 under the master key for E2EE, else the plain audio. Natively from
     * file to file; the hash and the format head are what the JS code computed
     * from the whole base64 (the same `audio_sha256` as before and on other devices).
     * `size`: the audio's own bytes, counted on the way (sync's audio_local_size;
     * an E2EE upload is 32 bytes more, the VAE1 frame).
     */
    async prepareAudioUpload(uri: string, uploadUri: string, scheme: 'none' | 'e2ee'): Promise<{ sha256: string; head: string; size: number }> {
        if (Platform.OS === 'web') throw new Error('Audio sync not supported on web');
        const sourceUri = AudioServiceClass.fileUri(uri);
        const masterHex = (): string => {
            if (scheme !== 'e2ee') return '';
            const masterKey = getMasterKey();
            if (!masterKey) throw new Error('E2EE locked');
            return keyHex(masterKey);
        };
        const natively = await this.withStoredFile(sourceUri, async (native, key): Promise<AudioFileResult> =>
            native.toUpload(sourceUri, uploadUri, keyHex(key), masterHex()), true);
        if (natively) return { sha256: natively.sha256, head: natively.head, size: natively.size };

        const plainBase64 = await this.readAudioBase64(sourceUri);
        const sha256 = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, plainBase64);
        const uploadBase64 = scheme === 'e2ee' ? await encryptAudioBase64ForSync(plainBase64) : plainBase64;
        await FileSystem.writeAsStringAsync(uploadUri, uploadBase64, { encoding: 'base64' });
        return { sha256, head: plainBase64.slice(0, 64), size: base64ByteLength(plainBase64) };
    }

    /**
     * The bytes prepareAudioUpload would write for a stored recording, from the
     * file's length and prefix alone (no decryption): the least it can be, exact
     * up to base64 padding (utils/audioSizeLimit.storedAudioUploadBytes). Sync
     * checks it against the server's limit before any of that work. null when
     * the file is missing or in another format.
     */
    async syncUploadBytes(uri: string, scheme: 'none' | 'e2ee'): Promise<number | null> {
        if (Platform.OS === 'web') return null;
        const sourceUri = AudioServiceClass.fileUri(uri);
        const size = await this.getFileSize(sourceUri);
        if (!size) return null;
        const head = await readStoredHead(sourceUri, 4).catch(() => '');
        return storedAudioUploadBytes(size, head, scheme === 'e2ee');
    }

    /**
     * The audio's own bytes in a stored recording, exactly, without reading or
     * decrypting the file (encryption.v3StoredAudioBytes: its length and a few
     * bytes at each end). null for a missing file or another format. Sync
     * compares it with the server's size to tell a replaced recording.
     */
    async storedAudioPlainSize(uri: string): Promise<number | null> {
        if (Platform.OS === 'web') return null;
        const sourceUri = AudioServiceClass.fileUri(uri);
        const size = await this.getFileSize(sourceUri);
        if (!size) return null;
        return v3StoredAudioBytes(size, async (position, length) => atob(
            await FileSystem.readAsStringAsync(sourceUri, { encoding: 'base64', position, length }),
        ));
    }

    /**
     * The bytes of the audio in a stored recording, counted by opening all of it
     * (its tag is checked, in every format), before the only other copy of it is
     * deleted: storedAudioPlainSize measures a file and does not vouch for it. The
     * decrypted copy goes at once. 0 when the recording is not here or can never
     * be opened (damaged, another key); throws when that is not known (no space
     * for the copy, too large to open here, no key now).
     */
    async openedAudioSize(uri: string): Promise<number> {
        if (Platform.OS === 'web') throw new Error('Audio files are not stored on web');
        const sourceUri = AudioServiceClass.fileUri(uri);
        const info = await FileSystem.getInfoAsync(sourceUri);
        if (!info.exists || info.isDirectory || !info.size) return 0;
        const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
        if (!cacheDir) throw new Error('No cache directory available to open the recording');
        // Named like a playback copy: temporaryFiles sweeps it if the app dies here.
        const copyUri = `${cacheDir}verify_${Date.now()}_${++this.playbackCopySequence}.decrypting`;
        try {
            await this.decryptAudioTo(sourceUri, copyUri);
            const copy = await FileSystem.getInfoAsync(copyUri);
            if (!copy.exists || copy.isDirectory) throw new Error('The recording was not opened');
            return copy.size;
        } catch (error) {
            if ((error as { code?: string } | null)?.code === 'BAD_TAG' || isDamagedCiphertextError(error)) return 0;
            // The native code opens a whole v3 file of any size: one it left to the
            // JS code, which has no room for it, is cut short or damaged.
            if (isAudioTooLarge(error) && await nativeAudioFiles() && isV3StoredHead(await readStoredHead(sourceUri))) return 0;
            throw error;
        } finally {
            await FileSystem.deleteAsync(copyUri, { idempotent: true }).catch(() => undefined);
        }
    }

    /** Whether storeDownloadedAudio can take in audio of this size (the JS fallback holds it whole in memory). */
    async canStoreAudio(sizeBytes: number): Promise<boolean> {
        return sizeBytes <= audioSizeLimit(!!await nativeAudioFiles());
    }

    /**
     * Upload and download copies (cache/audioup_*.bin, audiodl_*.bin) left by
     * a sync the app was killed in: a 100 MB recording leaves 100 MB. Sync runs
     * this before its first audio pass, when no transfer of its own is running.
     */
    async sweepAudioTransferLeftovers(): Promise<number> {
        if (Platform.OS === 'web') return 0;
        const cacheDir = FileSystem.cacheDirectory;
        if (!cacheDir) return 0;
        const names = await FileSystem.readDirectoryAsync(cacheDir).catch(() => [] as string[]);
        let removed = 0;
        for (const name of names) {
            if (!/^audio(up|dl)_.+\.bin$/.test(name)) continue;
            await FileSystem.deleteAsync(`${cacheDir}${name}`, { idempotent: true }).catch(() => undefined);
            removed += 1;
        }
        return removed;
    }

    /**
     * A downloaded blob (VAE1 for E2EE, else the plain audio) stored as a new
     * encrypted local file. Returns its path, the SHA-256 of the audio's base64
     * and the audio's bytes (counted while it was stored). An E2EE blob must be
     * VAE1 (natively NOT_E2EE, in JS AUDIO_NOT_E2EE_ERROR): its AES-GCM tag
     * proves it is ours, and a plaintext substitute is refused.
     */
    async storeDownloadedAudio(
        downloadUri: string,
        scheme: 'none' | 'e2ee',
    ): Promise<{ filePath: string; sha256: string; size: number }> {
        return this.tracked(this.storeDownload(downloadUri, scheme));
    }

    private async storeDownload(
        downloadUri: string,
        scheme: 'none' | 'e2ee',
    ): Promise<{ filePath: string; sha256: string; size: number }> {
        if (Platform.OS === 'web') throw new Error('Audio sync not supported on web');
        const size = await this.getFileSize(downloadUri);
        const native = size > 0 ? await nativeAudioFiles() : null;
        if (native) {
            let masterHex = '';
            if (scheme === 'e2ee') {
                const masterKey = getMasterKey();
                if (!masterKey) throw new Error('E2EE locked');
                masterHex = keyHex(masterKey);
            }
            const audioDir = await this.ensureAudioDir();
            const partUri = `${audioDir}audio_${Date.now()}.downloading`;
            const { key, prefix } = await currentEncryptionKey();
            try {
                const result = await native.fromDownload(downloadUri, partUri, masterHex, keyHex(key), prefix);
                const filePath = `${audioDir}audio_${Date.now()}.${audioExtension(result.head)}`;
                await FileSystem.moveAsync({ from: partUri, to: filePath });
                return { filePath, sha256: result.sha256, size: result.size };
            } finally {
                await FileSystem.deleteAsync(partUri, { idempotent: true }).catch(() => undefined);
            }
        }
        checkAudioSize(size, false);
        const payloadBase64 = await FileSystem.readAsStringAsync(downloadUri, { encoding: 'base64' });
        const plainBase64 = scheme === 'e2ee' ? await decryptAudioBase64FromSync(payloadBase64) : payloadBase64;
        const sha256 = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, plainBase64);
        return { filePath: await this.writeAudioBase64(plainBase64), sha256, size: base64ByteLength(plainBase64) };
    }

    /**
     * Moves a stored recording from the account's master key to this phone's
     * device key, in place (before the master key is deleted: DatabaseService
     * decryptAndRescueAllNotes). The old file stays until the new one is whole
     * on disk, so an interrupted run is simply repeated.
     * 'kept': nothing to do (another key, or no recording inside); 'missing': no
     * such file; 'unreadable': damaged, or not under this key, left as it is.
     * Throws when trying again may help (no space, no memory).
     */
    async moveAudioFileToDeviceKey(uri: string, masterKey: Uint8Array): Promise<'moved' | 'kept' | 'missing' | 'unreadable'> {
        if (Platform.OS === 'web') return 'kept';
        const fileUri = AudioServiceClass.fileUri(uri);
        let info = await FileSystem.getInfoAsync(fileUri);
        if (!info.exists && Platform.OS === 'ios') {
            // moveAsync deletes the target first there: killed in between, the whole new file is still aside.
            const aside = `${fileUri}.part`;
            if ((await FileSystem.getInfoAsync(aside)).exists) {
                await FileSystem.moveAsync({ from: aside, to: fileUri });
                info = await FileSystem.getInfoAsync(fileUri);
            }
        }
        if (!info.exists || info.isDirectory) return 'missing';
        // Shorter than prefix + nonce: no ciphertext (reading the head of an empty file fails).
        if (info.size < 30) return 'kept';
        const head = await readStoredHead(fileUri);
        if (!isMasterStoredHead(head)) return 'kept';

        const native = isV3StoredHead(head) ? await nativeAudioFiles() : null;
        if (native) {
            const { key, prefix } = await deviceEncryptionKey();
            try {
                await native.reencryptFile(fileUri, fileUri, keyHex(masterKey), keyHex(key), prefix);
                return 'moved';
            } catch (error) {
                if ((error as { code?: string } | null)?.code === 'BAD_TAG') {
                    // Unless another run has just moved it.
                    return isMasterStoredHead(await readStoredHead(fileUri)) ? 'unreadable' : 'kept';
                }
                if (!isUnsupportedAudioFile(error)) {
                    // Deleted meanwhile (its note was): nothing left to keep.
                    if (!(await FileSystem.getInfoAsync(fileUri)).exists) return 'missing';
                    throw error;
                }
                // Not what this app writes natively. Truncated or damaged if it is
                // large: only a file JS can hold is given to the JS code below.
                if (storedAudioBytes(info.size) > JS_AUDIO_MAX_BYTES) return 'unreadable';
            }
        }
        checkAudioSize(storedAudioBytes(info.size), false);
        let moved: string;
        try {
            moved = await masterTextToDevice(await FileSystem.readAsStringAsync(fileUri, { encoding: 'utf8' }), masterKey);
        } catch (error) {
            if (error instanceof UnreadableCiphertextError) return 'unreadable';
            throw error;
        }
        const partUri = `${fileUri}.part`;
        try {
            await FileSystem.writeAsStringAsync(partUri, moved, { encoding: 'utf8' });
            await FileSystem.moveAsync({ from: partUri, to: fileUri });
        } catch (error) {
            await FileSystem.deleteAsync(partUri, { idempotent: true }).catch(() => undefined);
            throw error;
        }
        return 'moved';
    }

    /** Whether a stored recording needs the account's master key (its first bytes only). */
    async isUnderMasterKey(uri: string): Promise<boolean> {
        if (Platform.OS === 'web') return false;
        const fileUri = AudioServiceClass.fileUri(uri);
        return await this.getFileSize(fileUri) >= 30 && isMasterStoredHead(await readStoredHead(fileUri));
    }

    /**
     * Every recording file in permanent storage, whether or not a note names it
     * (one just saved, one of a damaged queue). Not the files being written.
     */
    async listStoredAudioFiles(): Promise<string[]> {
        if (Platform.OS === 'web') return [];
        const audioDir = await this.getAudioDir();
        if (!(await FileSystem.getInfoAsync(audioDir)).exists) return [];
        const names = await FileSystem.readDirectoryAsync(audioDir);
        return names.filter((name) => !/\.(part|downloading)$/.test(name)).map((name) => `${audioDir}${name}`);
    }

    /** Waits for recordings being stored right now: they may still use the key open when they began. */
    async storedAudioSettled(): Promise<void> {
        await Promise.allSettled([...this.savesInFlight]);
    }

    /**
     * Delete audio file
     */
    async deleteAudioFile(uri: string): Promise<void> {
        if (Platform.OS === 'web') return;
        try {
            const fileUri = AudioServiceClass.fileUri(uri);
            const fileInfo = await FileSystem.getInfoAsync(fileUri);
            if (fileInfo.exists) {
                await FileSystem.deleteAsync(fileUri);
            }
        } catch (error) {
            console.error('Error deleting audio file:', error);
            throw error;
        }
    }

    /**
     * Get audio file size in bytes
     */
    async getFileSize(uri: string): Promise<number> {
        if (Platform.OS === 'web') return 0;
        try {
            const fileInfo = await FileSystem.getInfoAsync(AudioServiceClass.fileUri(uri));
            return fileInfo.exists && 'size' in fileInfo ? fileInfo.size : 0;
        } catch (error) {
            console.error('Error getting file size:', error);
            return 0;
        }
    }

    /**
     * Clean up old temporary files
     */
    /**
     * Unencrypted leftovers: recorder output (cache/Audio), meeting joins and
     * shared audio that an interrupted flow never saved or discarded. Only
     * files older than a day are removed, so nothing in use is touched.
     * Recorder output that no note holds and the user has not decided about
     * is an interrupted recording offered back at start-up
     * (services/recordingRecovery): it is kept up to a week instead.
     */
    async sweepStaleRawAudio(maxAgeMs: number = RAW_AUDIO_MAX_AGE_MS): Promise<number> {
        if (Platform.OS === 'web' || !FileSystem.cacheDirectory) return 0;
        const now = Date.now();
        let removed = 0;
        const recovery = await loadRecoveryState();
        const sweep = async (dir: string, match: (name: string) => boolean, recorderOutput = false, maxAge = maxAgeMs) => {
            const info = await FileSystem.getInfoAsync(dir).catch(() => null);
            if (!info?.exists) return;
            const names = await FileSystem.readDirectoryAsync(dir).catch(() => [] as string[]);
            for (const name of names) {
                if (!match(name)) continue;
                const uri = `${dir}${name}`;
                const stat = await FileSystem.getInfoAsync(uri).catch(() => null);
                const modified = stat && stat.exists && 'modificationTime' in stat ? (stat.modificationTime || 0) * 1000 : 0;
                const stale = recorderOutput
                    ? shouldSweepRecorderOutput({ name, modifiedMs: modified }, recovery.handled[name] !== undefined, now)
                    : !!modified && now - modified > maxAge;
                if (stale) {
                    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
                    removed += 1;
                }
            }
        };
        const cache = FileSystem.cacheDirectory;
        await sweep(`${cache}${recorderFolder(Platform.OS)}`, isRecorderOutputName, true);
        await sweep(`${cache}shared/`, () => true);
        // Decrypted recordings and export ZIPs handed to the share sheet.
        removed += await sweepSharedAudio(now);
        // A notes export or a share killed half-way: what it decrypted goes at once.
        await clearExportTemp();
        // Export ZIPs of earlier versions sat in the cache root and stayed if the app was killed before their timer.
        await sweep(cache, (name) => /^Vaulto(-|%20| )notes.*\.zip$/i.test(name), false, Math.min(maxAgeMs, 60 * 60 * 1000));
        await sweep(cache, (name) => /^(meeting_|diag_|preview_|embed_).*\.(m4a|wav|mp3|aac|ogg|flac|webm|amr)$/i.test(name));
        // Copies of imported files (a Vaulto export holds plain notes and recordings); earlier versions never deleted them.
        await sweep(`${cache}DocumentPicker/`, () => true);
        return removed;
    }

    /**
     * "Delete from device": every decrypted temporary file (services/temporaryFiles)
     * and, with `storedRecordings` (no account has data left here), whatever
     * stored recordings remain without a note.
     */
    async eraseLeftovers(options: { storedRecordings: boolean; keepIncoming?: ReadonlySet<string> }): Promise<void> {
        if (Platform.OS === 'web') return;
        await eraseTemporaryFiles({ recording: !!this.recording || this.interrupted, keepIncoming: options.keepIncoming });
        if (!options.storedRecordings) return;
        const dir = await this.getAudioDir();
        for (const name of await FileSystem.readDirectoryAsync(dir).catch(() => [] as string[])) {
            await FileSystem.deleteAsync(`${dir}${encodeURIComponent(name)}`, { idempotent: true }).catch(() => undefined);
        }
    }

    async cleanupTempFiles(prefixes: string[] = ['temp']): Promise<void> {
        if (Platform.OS === 'web') return;
        try {
            // @ts-ignore
            const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
            if (!cacheDir) return;

            const files = await FileSystem.readDirectoryAsync(cacheDir);
            const normalizedPrefixes = prefixes
                .map((prefix) => (prefix || '').replace(/[^a-z0-9_-]/gi, ''))
                .filter(Boolean);
            const tempAudioFiles = files.filter((file) => (
                /\.(m4a|wav|mp3|aac|ogg|flac|webm|amr)$/i.test(file)
                && normalizedPrefixes.some((prefix) => file.startsWith(`${prefix}_`))
            ));

            for (const file of tempAudioFiles) {
                const uri = `${cacheDir}${file}`;
                await FileSystem.deleteAsync(uri, { idempotent: true });
            }
        } catch (error) {
            console.error('Error cleaning up temp files:', error);
        }
    }
}

export const AudioService = new AudioServiceClass();
