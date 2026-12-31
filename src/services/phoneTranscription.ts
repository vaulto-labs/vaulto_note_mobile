import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { LOCAL_WHISPER_ENABLED } from '../utils/featureFlags';
import { getAIProvider, getOnDeviceTranscription, setLocalModelsEnabled } from '../utils/storage';
import { getCloudAIEnabled, setCloudAIEnabled } from './cloudAIConsent';
import {
    applyPrivateMode,
    cancelOfflineDownload,
    downloadOfflineModels,
    getOfflineDownloadProgress,
    getOfflineStatus,
    getRunningOfflineDownload,
    OfflinePlan,
    planOfflineModels,
    planSpeechOnly,
    startPendingOfflineDownload,
    subscribeOfflineDownload,
} from './offlineMode';

/**
 * "Keep it on this phone instead" on the first screen (Android; iOS has no
 * outside cloud to leave): one tap downloads the speech model alone and
 * chooses "Only on this device", as Settings does.
 *
 * The choice holds from the tap, not from the end of the download. A recording
 * made meanwhile is saved without text ('model' in the queue) and transcribed
 * here once the model has arrived; it is never uploaded, because the person has
 * just said it should stay. For the same reason a download that stops by itself
 * (no space, an error, cancelled in the notification) does not bring the cloud
 * back: the screen says so and offers both ways. Only Cancel and "Use the
 * cloud" on that screen do.
 */
export type PhoneSwitch =
    | { kind: 'idle' }
    | { kind: 'downloading'; ai: boolean; loaded: number; total: number }
    | { kind: 'stopped'; noSpace: boolean }
    /** Done, until the person has read it. */
    | { kind: 'ready' };

/** Kept while the switch is under way, so a closed app comes back to it. */
const SWITCH_KEY = 'vaulto_phone_transcription_switch_v1';
const IDLE: PhoneSwitch = { kind: 'idle' };

let state: PhoneSwitch = IDLE;
const listeners = new Set<() => void>();
const setState = (next: PhoneSwitch) => {
    state = next;
    listeners.forEach((listener) => listener());
};

export const getPhoneSwitch = (): PhoneSwitch => state;
export const subscribePhoneSwitch = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

const available = (): boolean => Platform.OS === 'android' && LOCAL_WHISPER_ENABLED;

/** A model is on its way: a recording without text waits for it by itself. */
export const isPhoneModelComing = (): boolean => Platform.OS === 'android' && getOfflineDownloadProgress() !== null;

/** The speech model alone, the best one that runs and fits here; null: no room. */
export const planPhoneTranscription = async (): Promise<OfflinePlan | null> => planSpeechOnly(await planOfflineModels());

/**
 * What the first screen offers: null when recordings do not go to Vaulto's
 * cloud anyway. `plan` null: there is no room for a model.
 */
export const readPhoneOffer = async (): Promise<{ plan: OfflinePlan | null } | null> => {
    if (!available()) return null;
    if (await getAIProvider() !== 'vaulto_ai' || await getOnDeviceTranscription() || !(await getCloudAIEnabled())) return null;
    return { plan: await planPhoneTranscription() };
};

/** Ends the progress on the screen; the download itself may go on. */
let stopShowing: (() => void) | null = null;

const forget = async () => {
    stopShowing?.();
    await AsyncStorage.removeItem(SWITCH_KEY).catch(() => undefined);
    setState(IDLE);
};

/** What is true now, whatever ended the download: the settings and the files decide. */
const settle = async (): Promise<void> => {
    if (!(await AsyncStorage.getItem(SWITCH_KEY).catch(() => null))) {
        if (state.kind !== 'idle') setState(IDLE);
        return;
    }
    // The cloud was chosen in Settings (or in a note) meanwhile: nothing to finish.
    if (!(await getOnDeviceTranscription())) return forget();
    if ((await getOfflineStatus()).speechReady) {
        // The app may have been closed between the file and this switch.
        await setLocalModelsEnabled(true);
        if (state.kind !== 'ready') setState({ kind: 'ready' });
        return;
    }
    const noSpace = !(await planPhoneTranscription().catch(() => null));
    if (state.kind !== 'stopped' || state.noSpace !== noSpace) setState({ kind: 'stopped', noSpace });
};

let following: Promise<void> | null = null;
const follow = (run: Promise<void>, ai: boolean): Promise<void> => {
    stopShowing?.();
    const show = () => {
        const progress = getOfflineDownloadProgress();
        if (progress) setState({ kind: 'downloading', ai, ...progress });
    };
    const unsubscribe = subscribeOfflineDownload(show);
    stopShowing = () => { unsubscribe(); stopShowing = null; };
    show();
    following ??= run.catch((error) => {
        console.warn('[PhoneTranscription] The download stopped', error instanceof Error ? error.message : 'unknown');
    }).then(() => {
        stopShowing?.();
        return settle();
    }).finally(() => { following = null; });
    return following;
};

/** The tap. Resolves when transcription works on the phone, or the download has stopped. */
export const startPhoneTranscription = async (plan: OfflinePlan): Promise<void> => {
    if (!available()) return;
    await applyPrivateMode(true);
    await setCloudAIEnabled(false);
    // Last: a switch found without the choice made is dropped (settle).
    await AsyncStorage.setItem(SWITCH_KEY, 'true');
    if (plan.downloadBytes === 0) return settle();
    return follow(getRunningOfflineDownload() ?? downloadOfflineModels(plan), false);
};

/** Cancel, or "Use the cloud" after the download stopped: the cloud, as before the tap. */
export const backToCloudTranscription = async (): Promise<void> => {
    await applyPrivateMode(false);
    await setCloudAIEnabled(true);
    await forget();
    await cancelOfflineDownload();
};

/** The confirmation has been read. */
export const dismissPhoneReady = (): Promise<void> => forget();

/** "Download AI" in the confirmation: the same screen shows its progress. Rejects as the download does. */
export const startPhoneAI = async (plan: OfflinePlan): Promise<void> => {
    await forget();
    const run = getRunningOfflineDownload() ?? downloadOfflineModels(plan);
    void follow(run, true);
    return run;
};

/** On launch and whenever the first screen is shown: picks up a switch the app was closed during. */
export const refreshPhoneSwitch = async (): Promise<void> => {
    if (!available()) return;
    if (following) {
        if (state.kind === 'downloading' && !state.ai && !(await getOnDeviceTranscription())) await forget();
        return;
    }
    if (!(await AsyncStorage.getItem(SWITCH_KEY).catch(() => null))) return settle();
    // App.tsx resumes the download too; whichever comes first starts it.
    await startPendingOfflineDownload();
    const run = getRunningOfflineDownload();
    if (run && !(await getOfflineStatus()).speechReady) return follow(run, false);
    return settle();
};
