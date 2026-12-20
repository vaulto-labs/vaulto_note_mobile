import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import { Platform } from 'react-native';
import { API_URL } from '../utils/env';
import { createCachedLookup } from '../utils/cachedLookup';

/**
 * Cloud AI (transcription and text features on Vaulto's servers, or on a
 * custom OpenAI-compatible server) is on by default for everyone: guests, free
 * and Pro. Nothing is ever asked before a recording or a note goes to the
 * cloud. The one switch is "Cloud AI" in Settings: off, nothing goes to the
 * cloud and the app uses the phone's models where it can, or says in one line
 * that cloud AI is off.
 *
 * Protected notes and end-to-end encryption are handled by their callers
 * (they never reach a request here). The file keeps its old name; nothing in
 * it asks for consent any more.
 */
const DISABLED_KEY = 'vaulto_cloud_ai_disabled_v1';
// The old "Allow cloud AI?" answers, no longer read: dropped when the setting is changed.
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

/** "Cloud AI" in Settings: on unless the person switched it off. */
export async function getCloudAIEnabled(): Promise<boolean> {
    if (disabledCache !== null) return !disabledCache;
    try {
        disabledCache = (await AsyncStorage.getItem(DISABLED_KEY)) === 'true';
    } catch {
        return true;
    }
    return !disabledCache;
}

export async function setCloudAIEnabled(enabled: boolean): Promise<void> {
    if (!enabled) generation += 1;
    disabledCache = !enabled;
    if (enabled) await AsyncStorage.removeItem(DISABLED_KEY);
    else await AsyncStorage.setItem(DISABLED_KEY, 'true');
    void AsyncStorage.removeItem(LEGACY_CONSENT_KEY).catch(() => undefined);
    if (enabled) {
        enabledListeners.forEach((listener) => {
            try { listener(); } catch { /* a listener's failure is not the setting's */ }
        });
    }
}

/**
 * Whether a cloud request may go now, read on the phone only (no dialog, no
 * request): cloud AI is on and, for a custom server, its address is usable.
 */
export async function isCloudAIAllowed(customBaseUrl?: string): Promise<boolean> {
    if (customBaseUrl && !customServerUsable(customBaseUrl)) return false;
    return getCloudAIEnabled();
}

/**
 * Throws CloudAIDisabled when nothing may go to the cloud. Never asks. The
 * returned check throws too if cloud AI was switched off meanwhile: call it
 * right before the request is sent.
 */
export async function requireCloudAI(customBaseUrl?: string): Promise<() => void> {
    if (customBaseUrl && !customServerUsable(customBaseUrl)) {
        throw new CloudAIDisabled(i18n.t('cloudAI.customUnusable', 'This server address cannot be used for cloud AI.'));
    }
    const requestGeneration = generation;
    if (!(await getCloudAIEnabled())) throw new CloudAIDisabled();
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
        const current = response.ok ? (await response.json()).provider : undefined;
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
