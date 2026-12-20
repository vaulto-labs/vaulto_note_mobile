import { getAIProvider, getLocalModelsEnabled, getOnDeviceTranscription, storage } from '../utils/storage';
import { isDeviceOffline } from '../utils/connectivity';
import { LOCAL_MODELS_ENABLED } from '../utils/featureFlags';
import { getLocalLLMModelStatus, isLocalLLMRuntimeAvailable } from './LocalLLMService';
import { getCloudAIEnabled } from './cloudAIConsent';

type Provider = Awaited<ReturnType<typeof getAIProvider>>;

const LOCAL_PROVIDERS = new Set(['local', 'local_llm']);

/** Whether the on-device language model is downloaded, switched on and can run here. */
export const isLocalLLMReady = async (): Promise<boolean> => {
    if (!LOCAL_MODELS_ENABLED || !isLocalLLMRuntimeAvailable()) return false;
    if (!(await getLocalModelsEnabled())) return false;
    try {
        return (await getLocalLLMModelStatus()).isDownloaded;
    } catch {
        return false;
    }
};

/**
 * The provider that will actually answer right now. A cloud choice falls back
 * to the on-device model when there is no internet and the model is on the
 * phone, so editing, the notes chat and tasks keep working offline, and so
 * does a person who switched "Cloud AI" off in Settings.
 */
export const getEffectiveAIProvider = async (): Promise<Provider> => {
    const provider = await getAIProvider();
    if (provider && LOCAL_PROVIDERS.has(provider)) return provider;
    if (provider === 'local_whisper') return provider;
    // A phone-only choice stays local when AI becomes available again, including
    // after restored model files, even if the saved provider has not caught up.
    if (((await getOnDeviceTranscription()) || !(await getCloudAIEnabled()) || (await isDeviceOffline())) && (await isLocalLLMReady())) {
        return 'local' as Provider;
    }
    // Cloud AI needs an account. A guest who downloaded the model uses it without
    // a further switch: the text stays on the phone, and nothing goes anywhere
    // that a guest could have sent before. Speech routing is not affected.
    if (provider === 'vaulto_ai' && (await isGuestSession()) && (await isLocalLLMReady())) {
        return 'local' as Provider;
    }
    return provider;
};

/** Signed in without an account (an anonymous guest session). */
const isGuestSession = async (): Promise<boolean> => {
    try {
        const profile = await storage.getUserProfile();
        return !!profile && !profile.is_verified && profile.provider === 'anonymous';
    } catch {
        return false;
    }
};
