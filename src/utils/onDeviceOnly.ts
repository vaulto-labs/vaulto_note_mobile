import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

/**
 * iOS uses no outside AI company. "Vaulto AI" there is the models on the device
 * or, once Vaulto's server runs its own models, that server. The server says so
 * itself (GET /ai/provider, services/cloudAIConsent), and every iOS request
 * demands those models, so it is refused rather than passed to another provider.
 *
 * Until the server has said yes, iOS is on the device only: no cloud choice in
 * the interface, no request. The last answer is kept for the next launch.
 * utils/storage reads the same key.
 */
const OWN_SERVER_KEY = 'vaulto_own_ai_server_v1';
const LOCAL_MODELS_ENABLED_KEY = 'vaulto_local_models_enabled_v1';
const ON_DEVICE_TRANSCRIPTION_KEY = 'vaulto_on_device_transcription';

const ios = Platform.OS === 'ios';
let ownServer = false;
const listeners = new Set<() => void>();

const apply = (available: boolean) => {
    if (ownServer === available) return;
    ownServer = available;
    listeners.forEach((listener) => listener());
};

const loaded: Promise<void> = ios
    ? AsyncStorage.getItem(OWN_SERVER_KEY).then((value) => apply(value === 'true')).catch(() => undefined)
    : Promise.resolve();

/** iOS with no Vaulto models on the server: AI runs on this device or not at all. */
export const isOnDeviceAIOnly = (): boolean => ios && !ownServer;

/** The same, once the answer kept from the last launch has been read. */
export const onDeviceAIOnlyReady = async (): Promise<boolean> => {
    await loaded;
    return isOnDeviceAIOnly();
};

/** The same for a screen: draws it again when the server's answer changes. */
export const useOnDeviceAIOnly = (): boolean => useSyncExternalStore(
    (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    },
    isOnDeviceAIOnly,
);

/** What the server answered (iOS). Returns whether its models have just become available. */
export const setOwnAIServer = async (available: boolean): Promise<boolean> => {
    if (!ios) return false;
    await loaded;
    if (available === ownServer) return false;
    if (available && (await AsyncStorage.getItem(LOCAL_MODELS_ENABLED_KEY)) === 'true') {
        // Someone with models downloaded was told that they run on this device:
        // "Only on this device" goes on, so voice (and text, if its model is here
        // too, see services/effectiveProvider) stays until they switch it off.
        await AsyncStorage.setItem(ON_DEVICE_TRANSCRIPTION_KEY, 'true');
    }
    await AsyncStorage.setItem(OWN_SERVER_KEY, String(available));
    apply(available);
    return available;
};
