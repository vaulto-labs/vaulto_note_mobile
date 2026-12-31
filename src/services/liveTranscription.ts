/**
 * Live transcript while recording, from the phone's own speech recognizer.
 *
 * It only shows the words as they are said. The recording itself is still
 * made by AudioService and transcribed as before (Whisper on the phone or the
 * cloud), so what goes into the note is unchanged.
 *
 * Privacy: recognition is always on the device (`requiresOnDeviceRecognition`).
 * Where the phone cannot recognise a language offline, nothing is shown, and
 * the audio never goes to Apple or Google. On iOS the library would otherwise
 * fall back to Apple's servers for such a language: see
 * patches/expo-speech-recognition+*.patch.
 *
 * Android: needs 13+, where the recognizer reads the microphone through our own
 * process (continuous mode feeds it via EXTRA_AUDIO_SOURCE, source
 * VOICE_RECOGNITION), so it shares the microphone with the recorder (source
 * MIC, which keeps priority) instead of competing with it.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import * as Localization from 'expo-localization';
import type {
    ExpoSpeechRecognitionErrorEvent,
    ExpoSpeechRecognitionResultEvent,
    SetCategoryOptions,
} from 'expo-speech-recognition';
import { pickRecognizerLocale } from '../utils/liveTranscript';

type SpeechModule = typeof import('expo-speech-recognition')['ExpoSpeechRecognitionModule'];

let cachedModule: SpeechModule | null | undefined;

/** The native module, or null in a build made before it was added. */
const speechModule = (): SpeechModule | null => {
    if (cachedModule !== undefined) return cachedModule;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        cachedModule = require('expo-speech-recognition').ExpoSpeechRecognitionModule ?? null;
    } catch {
        cachedModule = null;
    }
    return cachedModule ?? null;
};

const platformSupported = (): boolean => {
    if (Platform.OS === 'android') return Number(Platform.Version) >= 33;
    if (Platform.OS === 'ios') return parseFloat(String(Platform.Version)) >= 17;
    return false;
};

/**
 * Errors after which trying again in this recording is pointless. Others
 * (iOS 203 "audio-capture", a recognizer that crashed, busy) are retried.
 */
const FATAL_ERRORS = new Set([
    'not-allowed',
    'service-not-allowed',
    'language-not-supported',
    'bad-grammar',
]);

/** A start that neither begins nor fails within this time is given up. */
const START_TIMEOUT_MS = 5000;
/** How long a stopped session may take to report its end before the next may start. */
const END_TIMEOUT_MS = 1500;
/**
 * Android's recognition service is still letting go of the last session for a
 * moment after reporting its end; starting at once is refused with "Server
 * disconnected" (seen on the emulator after every pause/resume).
 */
const SETTLE_AFTER_END_MS = 300;

export interface LiveSessionCallbacks {
    onResult: (transcript: string, isFinal: boolean) => void;
    /**
     * The session ended on its own (time limit, interruption, recoverable
     * error). `ranMs`: how long it ran after it began; 0 if it never began.
     */
    onEnd: (ranMs: number) => void;
    /** Live text is not possible on this phone or for this language. */
    onUnavailable: (reason: string) => void;
    /** Android 14+ with several languages: the language the recognizer hears (BCP-47), 0…1 sure. */
    onLanguage?: (language: string, confidence: number) => void;
}

export interface LiveSessionOptions {
    /**
     * The person's languages (codes). On Android 14+, when the phone has offline
     * models for two or more of them, the recognizer detects which one is spoken
     * and switches to it by itself.
     */
    switchLanguages?: string[];
}

export interface LiveSession {
    stop: () => void;
}

/** Asked once per app run; a refusal is re-read (not re-asked) later. */
let permissionAsked = false;
// Offline models live text is missing. Android asks before downloading with a
// system dialog, so it is offered after the recording, not over it, and once.
const ASKED_KEY = 'vaulto_speech_models_offered_v1';
/** Android's own download dialog waits until live words have been worth something to this person. */
const OFFER_FROM_RECORDING = 5;
const RECORDINGS_KEY = 'vaulto_live_recordings_without_model_v1';
const missingModels = new Set<string>();
const wantModel = (locale: string) => { missingModels.add(locale); };

/** After a recording: offer the missing offline speech models, each once ever, never after the first few. */
export const offerMissingSpeechModels = async (): Promise<void> => {
    const module = speechModule();
    if (!module || Platform.OS !== 'android' || !missingModels.size) return;
    const recordings = (Number(await AsyncStorage.getItem(RECORDINGS_KEY).catch(() => null)) || 0) + 1;
    await AsyncStorage.setItem(RECORDINGS_KEY, String(recordings)).catch(() => undefined);
    if (recordings < OFFER_FROM_RECORDING) {
        missingModels.clear();
        return;
    }
    let asked: string[] = [];
    try { asked = JSON.parse((await AsyncStorage.getItem(ASKED_KEY)) || '[]'); } catch { /* none */ }
    const locale = [...missingModels].find((tag) => !asked.includes(tag));
    missingModels.clear();
    if (!locale) return;
    await AsyncStorage.setItem(ASKED_KEY, JSON.stringify([...asked, locale])).catch(() => undefined);
    module.androidTriggerOfflineModelDownload({ locale }).catch(() => undefined);
};
/** A phone whose recognizer failed with language switching on: one language from then on. */
let languageSwitchBroken = false;

/**
 * The recognizer is one native object. A session that was just stopped still
 * reports its end a moment later; starting the next one before that would
 * mix the two sessions' events. Resolves once the last session has ended.
 */
let previousSessionEnded: Promise<void> = Promise.resolve();
let lastSessionEndedAt = 0;

/** Waits for the last session to end and the recognizer to settle. */
const waitForPreviousSession = async (): Promise<void> => {
    await previousSessionEnded;
    const settle = lastSessionEndedAt + SETTLE_AFTER_END_MS - Date.now();
    if (settle > 0) await new Promise((resolve) => setTimeout(resolve, settle));
};

const deviceLocales = (): string[] => {
    try {
        return Localization.getLocales().map((l) => l.languageTag).filter(Boolean);
    } catch {
        return [];
    }
};

const ensurePermission = async (module: SpeechModule): Promise<boolean> => {
    try {
        const current = await module.getPermissionsAsync();
        if (current.granted) return true;
        if (permissionAsked || current.canAskAgain === false) return false;
        permissionAsked = true;
        return (await module.requestPermissionsAsync()).granted;
    } catch {
        return false;
    }
};

/**
 * Resolves the recognizer locale, or null when the phone has no offline
 * recognition for it. On Android 14+ a missing offline language is downloaded
 * in the background once, so live text works from a later recording on.
 */
const resolveLocale = async (module: SpeechModule, language: string): Promise<string | null> => {
    const devices = deviceLocales();
    let supported: string[] = [];
    let installed: string[] = [];
    try {
        const result = await module.getSupportedLocales({});
        supported = result.locales ?? [];
        installed = result.installedLocales ?? [];
    } catch {
        // Unknown: let the recognizer decide.
    }

    if (Platform.OS === 'android') {
        const installedLocale = pickRecognizerLocale(language, devices, installed);
        if (installedLocale) return installedLocale;
        const offerable = pickRecognizerLocale(language, devices, supported);
        if (offerable && Number(Platform.Version) >= 34) wantModel(offerable);
        // Some phones report no lists at all: let the recognizer try; it
        // answers language-not-supported if it cannot.
        if (installed.length === 0 && supported.length === 0) {
            return pickRecognizerLocale(language, devices, []);
        }
        return null;
    }

    return pickRecognizerLocale(language, devices, supported);
};

/**
 * Android 14+: the offline locales to switch between, the session's own first.
 * Fewer than two means no switching. Missing offline models are downloaded in
 * the background once, so switching works from a later recording on.
 */
const switchLocales = async (module: SpeechModule, locale: string, languages: string[]): Promise<string[]> => {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 34 || languageSwitchBroken) return [];
    if (languages.length < 2) return [];
    let installed: string[] = [];
    let supported: string[] = [];
    try {
        const result = await module.getSupportedLocales({});
        installed = result.installedLocales ?? [];
        supported = result.locales ?? [];
    } catch {
        return [];
    }
    // No list means unknown: switching to a language without a model is an error.
    if (installed.length === 0) return [];
    const devices = deviceLocales();
    const out = [locale];
    for (const language of languages) {
        const tag = pickRecognizerLocale(language, devices, installed);
        if (tag) {
            if (!out.some((have) => have.toLowerCase() === tag.toLowerCase())) out.push(tag);
            continue;
        }
        const offerable = pickRecognizerLocale(language, devices, supported);
        if (offerable) wantModel(offerable);
    }
    return out.length >= 2 ? out : [];
};

/**
 * The audio session exactly as the recorder set it up. Handing the recognizer
 * anything else would reconfigure the session in the middle of a recording.
 */
const currentIosCategory = (module: SpeechModule): SetCategoryOptions => {
    try {
        const current = module.getAudioSessionCategoryAndOptionsIOS();
        if (current?.category === 'playAndRecord') return current;
    } catch {
        // Fall through to what expo-audio uses for recording.
    }
    return {
        category: 'playAndRecord',
        categoryOptions: ['mixWithOthers', 'defaultToSpeaker', 'allowBluetooth'],
        mode: 'default',
    };
};

/** Whether live text can be tried at all on this phone and app build. */
export const isLiveTranscriptionSupported = (): boolean => platformSupported() && speechModule() !== null;

/**
 * Asks for speech recognition before the recording starts (iOS shows its own
 * dialog the first time), so the question does not cover the recorder while
 * the user is already speaking. Never throws; answers whether it is allowed.
 */
export const prepareLiveTranscription = async (): Promise<boolean> => {
    const module = platformSupported() ? speechModule() : null;
    if (!module) return false;
    return ensurePermission(module);
};

/**
 * Starts one recognition session. Returns null when live text is not possible
 * (`onUnavailable` is then called) or when `cancelled()` turned true while it
 * was getting ready (nothing is called).
 */
export const startLiveSession = async (
    language: string,
    callbacks: LiveSessionCallbacks,
    cancelled: () => boolean = () => false,
    options: LiveSessionOptions = {},
): Promise<LiveSession | null> => {
    const module = platformSupported() ? speechModule() : null;
    if (!module) {
        callbacks.onUnavailable('unsupported');
        return null;
    }
    if (Platform.OS === 'android') {
        let onDevice = false;
        try { onDevice = module.supportsOnDeviceRecognition(); } catch { /* treated as no */ }
        if (!onDevice) {
            callbacks.onUnavailable('no-on-device-recognizer');
            return null;
        }
    }

    await waitForPreviousSession();
    if (cancelled()) return null;

    if (!(await ensurePermission(module))) {
        if (!cancelled()) callbacks.onUnavailable('not-allowed');
        return null;
    }
    if (cancelled()) return null;

    const locale = await resolveLocale(module, language);
    if (cancelled()) return null;
    if (!locale) {
        callbacks.onUnavailable('language-not-supported');
        return null;
    }

    if (__DEV__) {
        let onDevice: boolean | string = 'unknown';
        try { onDevice = module.supportsOnDeviceRecognition(); } catch { /* not available */ }
        console.log('[LiveTranscript] start', JSON.stringify({ language, locale, onDevice }));
    }
    const switching = await switchLocales(module, locale, options.switchLanguages ?? []);
    if (cancelled()) return null;

    // Wait again: another session may have been started and stopped meanwhile.
    await waitForPreviousSession();
    if (cancelled()) return null;

    let finished = false;
    let begun = false;
    let begunAt = 0;
    let fatal = false;
    // Stopped by us (or the start timeout) rather than ended by the recognizer.
    let stopRequested = false;
    let markEnded: () => void = () => undefined;
    previousSessionEnded = new Promise<void>((resolve) => {
        markEnded = () => {
            lastSessionEndedAt = Date.now();
            resolve();
        };
    });

    const subscriptions: { remove: () => void }[] = [];
    let startTimer: ReturnType<typeof setTimeout> | null = null;

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        if (startTimer) clearTimeout(startTimer);
        startTimer = null;
        while (subscriptions.length) subscriptions.pop()?.remove();
        markEnded();
    };

    subscriptions.push(
        module.addListener('start', () => {
            begun = true;
            begunAt = Date.now();
            if (startTimer) clearTimeout(startTimer);
            startTimer = null;
            // iOS starts and aborts in separate native tasks: a stop issued in the
            // first instant can run before the start, which would then leave the
            // microphone on with nobody listening. Abort it again.
            if (stopRequested) {
                try { module.abort(); } catch { /* already ended */ }
            }
        }),
        module.addListener('result', (event: ExpoSpeechRecognitionResultEvent) => {
            // Before this session's start, a result can only be a late one
            // from the session before it.
            if (finished || !begun) return;
            const transcript = event.results?.[0]?.transcript ?? '';
            callbacks.onResult(transcript, event.isFinal);
        }),
        module.addListener('languagedetection', (event: { detectedLanguage?: string; confidence?: number }) => {
            if (finished || !begun || !switching.length) return;
            if (event?.detectedLanguage) callbacks.onLanguage?.(event.detectedLanguage, event.confidence ?? 0);
        }),
        module.addListener('error', (event: ExpoSpeechRecognitionErrorEvent) => {
            if (finished) return;
            if (__DEV__) console.log('[LiveTranscript] error', event.error, event.message);
            if (switching.length && FATAL_ERRORS.has(event.error) && event.error !== 'not-allowed') {
                // Possibly the switching itself (a model it cannot load): this phone
                // goes on with one language. End like a recoverable error, so the
                // next session starts without it.
                languageSwitchBroken = true;
                return;
            }
            if (FATAL_ERRORS.has(event.error)) {
                fatal = true;
                finished = true;
                // Its end normally follows; if it never does, the next
                // recording must not wait for it forever.
                setTimeout(release, END_TIMEOUT_MS);
                callbacks.onUnavailable(event.error);
            }
        }),
        module.addListener('end', () => {
            const ownStop = finished;
            finished = true;
            // The end of an abort that overtook its start: the start may still
            // come (see above), so keep listening for it until the timeout.
            if (stopRequested && !begun && Platform.OS === 'ios') return;
            release();
            if (!ownStop && !fatal) callbacks.onEnd(begun ? Date.now() - begunAt : 0);
        }),
    );

    try {
        module.start({
            lang: locale,
            interimResults: true,
            continuous: true,
            requiresOnDeviceRecognition: true,
            addsPunctuation: true,
            maxAlternatives: 1,
            iosCategory: Platform.OS === 'ios' ? currentIosCategory(module) : undefined,
            ...(switching.length ? {
                androidIntentOptions: {
                    EXTRA_ENABLE_LANGUAGE_SWITCH: 'balanced' as const,
                    EXTRA_LANGUAGE_DETECTION_ALLOWED_LANGUAGES: switching,
                },
            } : {}),
        });
    } catch (error) {
        finished = true;
        release();
        callbacks.onUnavailable(error instanceof Error ? error.message : 'start-failed');
        return null;
    }

    // A start that never confirms: end this attempt so the caller can retry.
    startTimer = setTimeout(() => {
        if (begun || finished) return;
        finished = true;
        stopRequested = true;
        try { module.abort(); } catch { /* not running */ }
        // Its end may never come: do not hold up the next session for it.
        setTimeout(release, END_TIMEOUT_MS);
        callbacks.onEnd(0);
    }, START_TIMEOUT_MS);

    return {
        stop: () => {
            if (finished) return;
            finished = true;
            stopRequested = true;
            try {
                // abort, not stop: the words are already on screen, and stop
                // would wait for a final result the next session might receive.
                module.abort();
            } catch {
                // Already ended.
            }
            setTimeout(release, begun ? END_TIMEOUT_MS : START_TIMEOUT_MS);
        },
    };
};
