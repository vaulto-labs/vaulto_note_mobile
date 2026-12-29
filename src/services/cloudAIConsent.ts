import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import { Platform } from 'react-native';
import { API_URL } from '../utils/env';
import { createCachedLookup } from '../utils/cachedLookup';
import { onDeviceAIOnlyReady, setOwnAIServer } from '../utils/onDeviceOnly';

/**
 * Cloud AI (transcription and text features on Vaulto's servers, or on a
 * custom OpenAI-compatible server, Android only) is on by default for
 * everyone: guests, free and Pro. The one switch is "Cloud AI" in Settings:
 * off, nothing goes to the cloud and the app uses the phone's models where it
 * can, or says in one line that cloud AI is off. Nothing is ever asked.
 *
 * iOS never uses an outside AI company: a request goes only to Vaulto's own
 * models on its server, and only after the server said it runs them. Every
 * request names them ("vaulto_local"), so the server refuses it (412) instead
 * of passing it on. Until then iOS is on the device only (utils/onDeviceOnly)
 * and everything is refused here. That is why there is no third-party AI
 * consent question (guideline 5.1.2(i)): bringing an outside provider back to
 * iOS means bringing the question back first.
 *
 * Protected notes and end-to-end encryption are handled by their callers
 * (they never reach a request here).
 */
const DISABLED_KEY = 'vaulto_cloud_ai_disabled_v1';
// The old "Allow cloud AI?" answers, no longer read (their text did not name
// OpenAI): dropped when the setting is changed.
const LEGACY_CONSENT_KEY = 'vaulto_cloud_ai_consent_v2';
const PROVIDER_HEADER = 'X-Vaulto-AI-Provider';

type VaultoAIProvider = 'vaulto_local' | 'openai';
// Bumped when cloud AI is switched off: a request already past its check is
// refused before it sends anything (the assert returned by requireCloudAI).
let generation = 0;
let disabledCache: boolean | null = null;

/** Cloud AI is switched off in Settings (or the custom server cannot be used): nothing was sent. */
export class CloudAIDisabled extends Error {
    constructor(message?: string) {
        super(message || i18n.t('cloudAI.offError', 'Cloud AI is off in Settings.'));
        this.name = 'CloudAIDisabled';
    }
}

/** The server could not be asked which AI it uses (offline, timeout, an unknown answer): nothing was sent. */
export class CloudAIProviderUnavailable extends Error {
    constructor() {
        super(i18n.t('cloudAI.unavailable', 'Could not verify the cloud AI provider. Try again later.'));
        this.name = 'CloudAIProviderUnavailable';
    }
}

// Told when cloud AI is switched back on (services/pendingTranscriptionRetry:
// the recordings that waited for it go at once).
const enabledListeners = new Set<() => void>();
export function subscribeCloudAIEnabled(listener: () => void): () => void {
    enabledListeners.add(listener);
    return () => { enabledListeners.delete(listener); };
}

/** Whether this custom server address may receive anything at all (never on iOS, only plain http(s) origins). */
function customServerUsable(customBaseUrl: string): boolean {
    if (Platform.OS === 'ios') return false;
    let customUrl: URL;
    try {
        customUrl = new URL(customBaseUrl);
    } catch {
        return false;
    }
    return ['https:', 'http:'].includes(customUrl.protocol) && !!customUrl.host && !customUrl.username && !customUrl.password;
}

/** "Cloud AI" in Settings: on unless the person switched it off. Off on iOS while the server has no models of its own. */
export async function getCloudAIEnabled(): Promise<boolean> {
    if (await onDeviceAIOnlyReady()) return false;
    if (disabledCache !== null) return !disabledCache;
    try {
        disabledCache = (await AsyncStorage.getItem(DISABLED_KEY)) === 'true';
    } catch {
        return true;
    }
    return !disabledCache;
}

const announceEnabled = () => {
    enabledListeners.forEach((listener) => {
        try { listener(); } catch { /* a listener's failure is not the setting's */ }
    });
};

/** The switch. Returns whether cloud AI is on afterwards. */
export async function setCloudAIEnabled(enabled: boolean): Promise<boolean> {
    if (await onDeviceAIOnlyReady()) return false;
    if (!enabled) generation += 1;
    disabledCache = !enabled;
    if (enabled) await AsyncStorage.removeItem(DISABLED_KEY);
    else await AsyncStorage.setItem(DISABLED_KEY, 'true');
    void AsyncStorage.removeItem(LEGACY_CONSENT_KEY).catch(() => undefined);
    if (enabled) announceEnabled();
    return enabled;
}

/**
 * Whether a cloud request may go now, read on the phone only (no request):
 * cloud AI is on and, for a custom server, its address is usable.
 */
export async function isCloudAIAllowed(customBaseUrl?: string): Promise<boolean> {
    if (customBaseUrl && !customServerUsable(customBaseUrl)) return false;
    return getCloudAIEnabled();
}

/**
 * Throws CloudAIDisabled when nothing may go to the cloud. The returned check
 * throws too if cloud AI was switched off meanwhile: call it right before the
 * request is sent.
 */
export async function requireCloudAI(customBaseUrl?: string): Promise<() => void> {
    const requestGeneration = generation;
    if (!(await getCloudAIEnabled())) throw new CloudAIDisabled();
    if (customBaseUrl && !customServerUsable(customBaseUrl)) {
        throw new CloudAIDisabled(i18n.t('cloudAI.customUnusable', 'This server address cannot be used for cloud AI.'));
    }
    const assertCurrent = () => {
        if (requestGeneration !== generation) throw new CloudAIDisabled();
    };
    assertCurrent();
    return assertCurrent;
}

const PROVIDER_TIMEOUT_MS = 5000;
// The provider changes only with a server rollout; a request sent with an
// outdated one is refused with 412 before anything is processed (and the
// cache is dropped, see forgetCloudAIProvider).
const PROVIDER_TTL_MS = 10 * 60_000;

const fetchProvider = async (): Promise<VaultoAIProvider> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
    try {
        const response = await fetch(`${API_URL}/ai/provider`, {
            cache: 'no-store',
            signal: controller.signal,
        });
        const answer = response.ok ? await response.json() : {};
        if (Platform.OS === 'ios' && answer.provider) {
            // Vaulto's own models or nothing, whatever the server uses for others.
            const own = answer.vaulto_local === true || answer.provider === 'vaulto_local';
            // Recordings that waited for a model may go now.
            if (await setOwnAIServer(own)) announceEnabled();
            if (!own) throw new Error('Vaulto models are not running on the server');
            return 'vaulto_local';
        }
        const current = answer.provider;
        // The header below ties each request to this provider (the server refuses another).
        if (current !== 'vaulto_local' && current !== 'openai') {
            throw new Error('Unrecognized cloud AI provider');
        }
        return current;
    } finally {
        clearTimeout(timeout);
    }
};

const providerLookup = createCachedLookup(fetchProvider, PROVIDER_TTL_MS);

/**
 * Asks the server which AI it uses ahead of time (app start, network back), so
 * the first recording does not wait up to 5 s for it after "Stop". Never throws.
 */
export function prefetchCloudAIProvider(): void {
    providerLookup.prefetch();
}

/** The server refused the provider a request named (412): ask again next time. */
export function forgetCloudAIProvider(): void {
    providerLookup.invalidate();
}

/**
 * Checks that cloud AI is on, then asks the server which AI it uses (cached):
 * the request names it in a header, and the server refuses a request naming
 * another one (412, nothing processed).
 */
export async function authorizeVaultoAIRequest(): Promise<() => Record<string, string>> {
    const assertEnabled = await requireCloudAI();
    let provider: VaultoAIProvider;
    try {
        provider = await providerLookup.get();
    } catch {
        throw new CloudAIProviderUnavailable();
    }
    return () => {
        assertEnabled();
        return { [PROVIDER_HEADER]: provider };
    };
}
