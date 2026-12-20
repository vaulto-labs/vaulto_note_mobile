import i18n from 'i18next';
import { AppState, NativeModules, Platform } from 'react-native';
import { cloudOffBeforeTranscribing } from '../utils/cloudRefusal';
import {
    createKeepAliveCopyState,
    createTranscriptionKeepAlive,
    KeepAliveHold,
    KeepAliveNative,
    KeepAliveWork,
    keepAliveCopy,
    shouldKeepAliveForSharedAudio,
} from '../utils/transcriptionKeepAlive';

/**
 * Android: a foreground service (type dataSync) with a "Transcribing note… N%"
 * notification ("Saving recording…" while cloud AI is off and nothing is
 * transcribed) and a partial wake lock while a recording becomes text on the
 * phone or a long one is uploaded. Without it the system kills or freezes the
 * backgrounded app and the transcription is lost
 * (android/.../TranscriptionForegroundService.kt).
 *
 * iOS and builds without the module: no-op. No notification permission is asked
 * for: without it Android still runs the service, the notification is just hidden.
 */

type NativeTranscriptionForeground = {
    start: (title: string, text: string, progress: number) => Promise<boolean>;
    update: (title: string, text: string, progress: number) => Promise<boolean>;
    stop: () => Promise<boolean>;
};

const resolveModule = (): NativeTranscriptionForeground | null => {
    if (Platform.OS !== 'android') return null;
    const module = (NativeModules as Record<string, unknown>).TranscriptionForeground as
        | NativeTranscriptionForeground
        | undefined;
    return module && typeof module.start === 'function' ? module : null;
};

/**
 * "Cloud AI" is off in Settings and the phone's model will not take the
 * recording: it is only saved (as audio, without text), so the notification
 * must not say "Transcribing". Same check as the note screen's
 * (utils/cloudRefusal); loaded lazily, TranscriptionService imports this file.
 */
const savesOnly = async (): Promise<boolean> => {
    const { getOnDeviceTranscription } = await import('../utils/storage');
    const { isCloudTranscriptionAllowed, isLocalSpeechReady, isOnDeviceTranscriptionActive } = await import('./TranscriptionService');
    return cloudOffBeforeTranscribing(
        { transcribe: true, protectedNote: false },
        {
            onDevice: async () => await getOnDeviceTranscription() || await isOnDeviceTranscriptionActive(),
            cloudAllowed: () => isCloudTranscriptionAllowed(),
            localSpeechReady: () => isLocalSpeechReady(),
        },
    );
};

const copyState = createKeepAliveCopyState(savesOnly);

const copy = (work: KeepAliveWork, progress: number | null) => {
    const { title, text } = keepAliveCopy(work, progress);
    return {
        title: i18n.t(title.key, { defaultValue: title.defaultValue }),
        text: text.percent === undefined
            ? i18n.t(text.key, { defaultValue: text.defaultValue })
            : i18n.t(text.key, { percent: text.percent, defaultValue: text.defaultValue }),
    };
};

const nativeAdapter = (): KeepAliveNative | null => {
    const module = resolveModule();
    if (!module) return null;
    return {
        start: async (progress) => {
            const { title, text } = copy(await copyState.atStart(), progress);
            return module.start(title, text, progress ?? -1);
        },
        update: (progress) => {
            const { title, text } = copy(copyState.atUpdate(progress), progress);
            return module.update(title, text, progress ?? -1);
        },
        stop: () => module.stop(),
    };
};

const keepAlive = createTranscriptionKeepAlive(nativeAdapter);

/**
 * Keeps the app alive for the length of `task` (Whisper on the phone, a long
 * upload): real transcription, so a notification that said "Saving
 * recording…" now says "Transcribing note…". `progress` takes Whisper's 0-100.
 */
export const withTranscriptionKeepAlive = <T>(task: (progress: KeepAliveHold['progress']) => Promise<T>): Promise<T> =>
    keepAlive.run(async (progress) => {
        if (copyState.beginTranscribing()) void keepAlive.refresh();
        try {
            return await task(progress);
        } finally {
            copyState.endTranscribing();
        }
    });

/**
 * Holds the service from now until `release()`: taken as soon as a recording or
 * a shared file arrives, while the app is surely in front (a start from the
 * background is refused on Android 12+), and kept through saving, conversion,
 * model loading and the transcription itself.
 */
export const holdTranscriptionKeepAlive = (): KeepAliveHold => keepAlive.acquire();

/** Listens for a refused start (the work then runs unprotected); returns the unsubscribe. */
export const onTranscriptionKeepAliveRefused = keepAlive.onRefused;

/** Some transcription work in this process still holds the service. */
export const isTranscriptionKeepAliveHeld = (): boolean => keepAlive.holders() > 0;

// Back in front, a start refused in the background is allowed: the work still
// running (the process was frozen, not killed) gets its protection after all.
if (Platform.OS === 'android') {
    AppState.addEventListener('change', (state) => {
        if (state === 'active') void keepAlive.retryStart();
    });
}

/**
 * "Share -> Vaulto" with audio: each shared file (keyed by its path) is held
 * from the moment it is taken until its note screen takes over
 * (`releaseSharedAudioKeepAlive(path)` after taking its own hold), or two
 * minutes at most should it never get there. Keyed, so two files shared one
 * after the other each keep their own hold until their own note has it.
 */
const sharedHolds = new Map<string, { hold: KeepAliveHold; timer: ReturnType<typeof setTimeout> }>();
const SHARED_HOLD_MAX_MS = 2 * 60 * 1000;

export const holdSharedAudioKeepAlive = (key: string): void => {
    releaseSharedAudioKeepAlive(key);
    const hold = keepAlive.acquire();
    sharedHolds.set(key, { hold, timer: setTimeout(() => releaseSharedAudioKeepAlive(key), SHARED_HOLD_MAX_MS) });
};

export const hasSharedAudioKeepAlive = (key: string | undefined | null): boolean =>
    !!key && sharedHolds.has(key);

/** Call after the note screen took its own hold: the service keeps running. */
export function releaseSharedAudioKeepAlive(key: string | undefined | null): void {
    if (!key) return;
    const entry = sharedHolds.get(key);
    if (!entry) return;
    sharedHolds.delete(key);
    clearTimeout(entry.timer);
    entry.hold.release();
}

/**
 * The shared file's length is known: a short one (under 30 s, like a short
 * recording) drops its hold at once, so its note screen takes none and no
 * "Keeps going if you leave the app" notification is shown for it. An unknown
 * length keeps the hold.
 */
export function settleSharedAudioKeepAlive(key: string | undefined | null, durationSeconds: number): void {
    if (!shouldKeepAliveForSharedAudio(durationSeconds)) releaseSharedAudioKeepAlive(key);
}

export { shouldKeepAliveForRecording, shouldKeepAliveForUpload } from '../utils/transcriptionKeepAlive';
