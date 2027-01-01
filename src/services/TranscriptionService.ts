import { authorizeVaultoAIRequest, CloudAIDisabled, CloudAIProviderUnavailable, forgetCloudAIProvider, isCloudAIAllowed, requireCloudAI } from './cloudAIConsent';
/**
 * Transcription service for sending audio to OpenAI Whisper API.
 */
import axios from 'axios';
import * as FileSystem from 'expo-file-system/legacy';
import { File as ExpoFile } from 'expo-file-system';
import { AppState, Platform } from 'react-native';
import { API_URL } from '../utils/env';
import {
    storage,
    getAIProvider,
    getOpenAIApiKey,
    getOpenAIBaseUrl,
    getTranscriptionLanguage,
    getSpeechVocabulary,
    getOnDeviceTranscription,
    getLocalModelsEnabled,
    getDictationCleanupEnabledCached,
} from '../utils/storage';
import { isLocalAIProvider, LOCAL_WHISPER_ENABLED } from '../utils/featureFlags';
import { buildOpenAICompatibleUrl, DEFAULT_OPENAI_BASE_URL, speechModelFields } from '../utils/openaiCompat';
import { isRichHtmlContent, richContentToAgentMarkdown } from '../utils/richContent';
import { generateUUID } from '../utils/uuid';
import { onUnauthorized } from '../utils/authEvents';
import { freshAccessToken, refreshSession, renewGuestToken, REQUEST_REFRESH_MARGIN_MS } from '../api/tokenRefresh';
import { isAccountRequiredResponse } from '../utils/sessionErrors';
import { GuestSessionUnavailableError, isGuestSessionUnavailable, waitForGuestSession } from '../utils/guestSession';
import { holdFile } from '../utils/filesInUse';
import { getLocalWhisperModelStatus, prepareAudioForLocalWhisper, transcribeWithLocalWhisperTimed } from './LocalWhisperService';
import type { TimedSegment, TimingSource } from '../utils/phraseTiming';
import { isDeviceOffline } from '../utils/connectivity';
import { recordLocalTranscription } from './localSpeechSpeed';
import { shouldKeepAliveForUpload, withTranscriptionKeepAlive } from './transcriptionForeground';
import { cloudTranscribeTimeoutMs } from '../utils/transcriptionKeepAlive';
import { getHeardLanguages, noteHeardSpeech, phoneLocaleTags } from './heardLanguages';
import { knownLanguages, misheardLanguage, retryLanguage } from '../utils/speechLanguage';
import { normalizeVocabulary, stripPromptEcho, stripWhisperHallucinations, toWhisperLanguages, vocabularyPrompt } from '../utils/whisperText';
import { getLocales } from 'expo-localization';
import { clearAiLimit, isLlmLimitReason, markAiLimitReached } from '../utils/aiLimitState';
import { cleanChecklistMarkdown } from '../utils/checklistCleanup';
import { AUDIO_TOO_LONG_FOR_CLOUD, exceedsCloudAudioLimit, isTooLongForCloud } from '../utils/cloudAudioLimit';
import { AUDIO_UNREADABLE, CUSTOM_PROVIDER_REFUSED } from '../utils/audioRejected';
import { cloudRetryPause, isServerUnavailable, pauseBeforeCloudRetry } from '../utils/transportFailure';
import type { SpokenReminder } from '../utils/spokenReminder';

const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 2000; // 2 seconds
const BACKEND_TRANSCRIBE_PATH = '/ai/transcribe';
const BACKEND_TRANSCRIBE_URL = `${API_URL}${BACKEND_TRANSCRIBE_PATH}`;
const BACKEND_PROCESS_NOTE_PATH = '/ai/agent';
const BACKEND_PROCESS_NOTE_URL = `${API_URL}${BACKEND_PROCESS_NOTE_PATH}`;
// The agent may chain a checklist pass before the main pass, each with its own
// upstream budget, so the client deadline has to sit above the server's worst case.
const BACKEND_AGENT_TIMEOUT_MS = 150000;
const BACKEND_AGENT_MAX_ATTEMPTS = 2;
const BACKEND_AGENT_RETRY_DELAY_MS = 1500;

export interface TranscriptionResult {
    text: string;
    success: boolean;
    error?: string;
    /** A transport failure can use a downloaded speech model without changing settings. 'cloudOff': "Cloud AI" is off in Settings, nothing was sent. */
    errorKind?: 'network' | 'cloudOff';
    /** The HTTP status of a refused request to Vaulto AI (a failed attempt only). */
    httpStatus?: number;
    /** The server's machine-readable reason for it (`code`), e.g. idempotency_request_in_progress. */
    errorCode?: string;
    /**
     * When each part of the audio was said, if the transcriber told us
     * (on-device whisper always, the server when it supports timestamps).
     * Seconds from the start of this file.
     */
    segments?: TimedSegment[];
    /** device: whisper on the phone; cloud: same pass as the text; aligned: a separate timing pass. */
    segmentsSource?: TimingSource;
    /** Length of the transcribed file, when known (meeting parts add up). */
    durationSeconds?: number;
    /** The language the transcriber heard (or was given), when it says: 'ru', or a name like 'russian'. */
    language?: string;
}

/** Server segments are plain JSON from the network: keep only well-formed ones. */
const parseServerSegments = (value: unknown): TimedSegment[] => (Array.isArray(value) ? value : [])
    .map((item) => item as { start?: unknown; end?: unknown; text?: unknown })
    .filter((item) => typeof item?.text === 'string' && typeof item.start === 'number' && typeof item.end === 'number'
        && Number.isFinite(item.start) && Number.isFinite(item.end))
    .map((item) => ({ text: item.text as string, start: item.start as number, end: item.end as number }));

/** How the returned content relates to the note it was built from. */
export type AgentContentAction = 'append' | 'replace' | 'none';

/** Machine-readable reason for a confirmation, so the UI can localize the prompt. */
export type AgentConfirmationKind =
    | 'clear_content'
    | 'replace_content'
    | 'remove_items'
    | 'checklist_update'
    | '';

const AGENT_CONFIRMATION_KINDS: AgentConfirmationKind[] = [
    'clear_content',
    'replace_content',
    'remove_items',
    'checklist_update',
];

export interface VoiceNoteResult {
    originalText: string;
    processedText?: string | null;
    hasInstruction: boolean;
    instruction?: string | null;
    mode?: string | null;
    /** Server-decided append-vs-replace. Never infer this from content length. */
    contentAction?: AgentContentAction;
    needsConfirmation?: boolean;
    confirmationKind?: AgentConfirmationKind;
    confirmationMessage?: string | null;
    titleAction?: 'set' | 'none';
    titleValue?: string | null;
    suggestedTitle?: string | null;
    /** Topic tags the cloud agent suggests for the whole note (no '#'); empty when none fit. */
    tags?: string[];
    /**
     * Plain dictation as the cloud agent cleaned it (fillers out, self-corrections
     * resolved, punctuation), checked on the server to keep the speaker's words.
     * Empty for requests, lists, older servers and the on-device agent.
     */
    cleanText?: string;
    /**
     * What the phone's model understood, for the note to carry out with the code the
     * rules use: the list changed as on hearing `phrase`, a task with its reminder, or
     * (`insert`) `processedText` put where the words would go.
     */
    onPhone?: { phrase: string; ticked: boolean } | { reminder: SpokenReminder } | { insert: true };
    success: boolean;
    error?: string;
    /** The server's code when it refused for a usage limit (e.g. `llm_tokens_exhausted`). */
    limitReason?: string;
    /** Why the cloud gave no answer, for isCloudFailure (./aiFallback): may the phone answer instead. */
    failure?: unknown;
}

const parseContentAction = (value: unknown): AgentContentAction => {
    if (value === 'append' || value === 'replace' || value === 'none') {
        return value;
    }
    return 'none';
};

const parseConfirmationKind = (value: unknown): AgentConfirmationKind => {
    if (typeof value === 'string' && (AGENT_CONFIRMATION_KINDS as string[]).includes(value)) {
        return value as AgentConfirmationKind;
    }
    return '';
};

const normalizeAgentContextContent = (content?: string): string | undefined => {
    if (!content) {
        return undefined;
    }

    const normalized = isRichHtmlContent(content)
        ? richContentToAgentMarkdown(content)
        : content;

    const trimmed = normalized.trim();
    return trimmed || undefined;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let transcriptionUnauthorizedEmitted = false;

const extractErrorText = (payload: unknown): string | undefined => {
    if (!payload || typeof payload !== 'object') {
        return undefined;
    }

    const data = payload as Record<string, unknown>;
    const candidates = [data.detail, data.message, data.error];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }

    return undefined;
};

const emitTranscriptionUnauthorizedOnce = async () => {
    if (transcriptionUnauthorizedEmitted) {
        return;
    }
    transcriptionUnauthorizedEmitted = true;
    await storage.removeToken();
    await storage.removeRefreshToken();
    onUnauthorized.emit();
};

// A guest session has no refresh token: its short-lived access token is
// renewed by signing in anonymously again with the same device id, which
// returns the same guest (and its remaining free minutes). Shared with the
// other request paths: one renewal at a time.
const renewGuestAccessToken = (): Promise<string | null> => renewGuestToken();

/**
 * The access token, waiting briefly while a guest session is being created:
 * on first launch (the server asks the app to confirm itself with Google Play,
 * which can take seconds) or when an expired guest token is replaced. A
 * recording finished in that window used to fail with "Sign in" although the
 * session was a moment away.
 *
 * The wait joins the attempt already on its way (or starts one) instead of
 * polling, and gives up as soon as it fails. A guest still without a session
 * then gets GuestSessionUnavailableError (the audio is kept and tried again),
 * never the silent "Sign in required" of a signed-out account.
 */
export const GUEST_SESSION_WAIT_MS = 20000;
const waitForAccessToken = async (): Promise<string | null> => {
    const startedAt = Date.now();
    for (;;) {
        // Renewed first when about to expire, so the upload does not go out only to come back 401.
        const token = await freshAccessToken(REQUEST_REFRESH_MARGIN_MS, 10000);
        if (token) return token;
        // A guest session is (re)created on its own: first launch, or an expired
        // guest token replaced after a 401 elsewhere. A signed-in account whose
        // session ended does not wait: it has to sign in again.
        const profile = await storage.getUserProfile();
        if (profile && profile.provider !== 'anonymous') return null;
        const left = GUEST_SESSION_WAIT_MS - (Date.now() - startedAt);
        if (left <= 0 || !(await waitForGuestSession(left))) {
            // A session may still have come another way in the meantime.
            const late = await storage.getToken();
            if (late) return late;
            throw new GuestSessionUnavailableError();
        }
    }
};

/**
 * The access token and the AI provider for one request, asked for together:
 * the provider lookup no longer waits for a guest session that is still being
 * created.
 */
async function authorizeBackendCall(): Promise<{
    accessToken: string;
    providerHeaders: () => Record<string, string>;
}> {
    const [token, provider] = await Promise.allSettled([
        waitForAccessToken(),
        authorizeVaultoAIRequest(),
    ]);
    // Cloud AI off and the provider first: they say more than a missing session.
    if (provider.status === 'rejected') throw provider.reason;
    if (token.status === 'rejected') throw token.reason;
    if (!token.value) {
        await emitTranscriptionUnauthorizedOnce();
        throw new Error('Sign in required to use Vaulto AI.');
    }
    transcriptionUnauthorizedEmitted = false;
    return { accessToken: token.value, providerHeaders: provider.value };
}

const refreshTranscriptionAccessToken = async (): Promise<string | null> => {
    // Shared with the API clients: refresh tokens are single-use.
    const result = await refreshSession();
    if (result.kind === 'success') {
        transcriptionUnauthorizedEmitted = false;
        return result.accessToken;
    }
    if (result.kind === 'invalid_refresh') {
        const guestToken = await renewGuestAccessToken();
        if (guestToken) {
            transcriptionUnauthorizedEmitted = false;
            return guestToken;
        }
        await emitTranscriptionUnauthorizedOnce();
    }
    return null;
};

const isAbortError = (error: unknown): boolean => {
    return error instanceof Error && error.name === 'AbortError';
};

const isNetworkRequestError = (error: unknown): boolean => {
    if (!(error instanceof Error)) {
        return false;
    }

    if (isAbortError(error)) {
        return true;
    }

    if (error instanceof TypeError) {
        return true;
    }

    const normalizedMessage = error.message.trim().toLowerCase();
    return normalizedMessage === 'network error' || normalizedMessage === 'network request failed';
};

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        return await fetch(url, {
            ...init,
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * Tells when the request is on its way (utils/uploadBeforeEncrypt). expo/fetch
 * reads the part's bytes, then builds the body and hands it to the native
 * request in the same run of JS (microtasks only); a timer set when the bytes
 * arrive fires after that. From then on the upload needs no JS.
 */
class AudioPartWithSentSignal extends ExpoFile {
    onSent: (() => void) | null = null;

    override async bytes(): Promise<Awaited<ReturnType<ExpoFile['bytes']>>> {
        const bytes = await super.bytes();
        const onSent = this.onSent;
        this.onSent = null;
        if (onSent) setTimeout(onSent, 0);
        return bytes;
    }
}

/**
 * Since SDK 57 the global fetch is expo/fetch, which cannot serialise React
 * Native's `{ uri, name, type }` file parts and rejects the whole request with
 * "Unsupported FormDataPart implementation". A File from expo-file-system
 * exposes `bytes()`, which it can stream as a proper multipart part.
 */
const appendAudioFilePart = (formData: FormData, audioUri: string, onSent?: () => void) => {
    let file: ExpoFile;
    if (onSent) {
        const part = new AudioPartWithSentSignal(audioUri);
        part.onSent = onSent;
        file = part;
    } else {
        file = new ExpoFile(audioUri);
    }
    formData.append('file', file as unknown as Blob, file.name);
};

const buildBackendTranscriptionFormData = (audioUri: string, language?: string, prompt?: string, onSent?: () => void): FormData => {
    const formData = new FormData();
    appendAudioFilePart(formData, audioUri, onSent);
    if (language) {
        formData.append('language', language);
    }
    // "Words to recognize" as Whisper's initial prompt; servers that do not pass it on ignore it.
    if (prompt) {
        formData.append('prompt', prompt);
    }
    // Opt-in: servers that know it add phrase timestamps; older ones ignore it.
    formData.append('timestamps', 'segment');
    return formData;
};

async function performBackendTranscriptionRequest(
    audioUri: string,
    providerHeaders: Record<string, string>,
    idempotencyKey: string,
    accessToken: string,
    language?: string,
    prompt?: string,
    onSent?: () => void,
    sizeBytes?: number,
): Promise<Response> {
    // Use fetch for native multipart audio uploads to avoid Axios adapter issues and the shared 30s client timeout.
    return fetchWithTimeout(
        BACKEND_TRANSCRIBE_URL,
        {
            method: 'POST',
            headers: {
                ...providerHeaders,
                Authorization: `Bearer ${accessToken}`,
                'Idempotency-Key': idempotencyKey,
            },
            body: buildBackendTranscriptionFormData(audioUri, language, prompt, onSent),
        },
        // Long files get time for the upload too (a cut-off upload is sent again).
        cloudTranscribeTimeoutMs(sizeBytes),
    );
}

async function fetchBackendTranscriptionWithAuth(
    audioUri: string,
    idempotencyKey: string,
    language?: string,
    prompt?: string,
    onSent?: () => void,
    sizeBytes?: number,
): Promise<Response> {
    const authorized = await authorizeBackendCall();
    const { accessToken } = authorized;
    let { providerHeaders } = authorized;
    let initialResponse = await performBackendTranscriptionRequest(
        audioUri,
        providerHeaders(),
        idempotencyKey,
        accessToken,
        language,
        prompt,
        onSent,
        sizeBytes,
    );

    // The server switched AI providers after we asked (412, nothing was
    // processed): ask again and send once more.
    if (initialResponse.status === 412) {
        forgetCloudAIProvider();
        providerHeaders = await authorizeVaultoAIRequest();
        initialResponse = await performBackendTranscriptionRequest(
            audioUri,
            providerHeaders(),
            idempotencyKey,
            accessToken,
            language,
            prompt,
            undefined,
            sizeBytes,
        );
    }

    if (initialResponse.status !== 401) {
        return initialResponse;
    }

    const refreshedAccessToken = await refreshTranscriptionAccessToken();
    if (!refreshedAccessToken) {
        return initialResponse;
    }

    return performBackendTranscriptionRequest(
        audioUri,
        providerHeaders(),
        idempotencyKey,
        refreshedAccessToken,
        language,
        prompt,
        undefined,
        sizeBytes,
    );
}

/** The refusal's text and, from the gateway, its machine-readable `code`. */
async function readResponseError(response: Response): Promise<{ detail?: string; code?: string }> {
    const contentType = response.headers.get('content-type') ?? '';

    try {
        if (contentType.includes('application/json')) {
            const json = await response.json();
            const code = json && typeof json === 'object' && typeof json.code === 'string' && json.code ? json.code : undefined;
            return { detail: extractErrorText(json), code };
        }
        const text = (await response.text()).trim();
        return text ? { detail: text } : {};
    } catch {
        return {};
    }
}

async function extractResponseMessage(response: Response): Promise<string | undefined> {
    return (await readResponseError(response)).detail;
}

// Marks a key made for a request the original key no longer fits (below).
const REKEYED = ':rekey:';

const buildBackendAgentFormData = (
    transcript: string,
    currentContent?: string,
    recentMessages: string[] = [],
    existingTags: string[] = [],
): FormData => {
    const formData = new FormData();
    formData.append('transcript', transcript);
    if (currentContent) {
        formData.append('current_content', currentContent);
    }

    if (recentMessages.length > 0) {
        formData.append('recent_messages', JSON.stringify(recentMessages.slice(-5)));
    }

    // The user's own tags, so a suggested tag reuses one instead of a near-duplicate.
    // Plain dictation comes back cleaned ("clean_text"): fillers, slips, punctuation.
    if (getDictationCleanupEnabledCached()) {
        formData.append('cleanup', '1');
    }

    if (existingTags.length > 0) {
        formData.append('existing_tags', JSON.stringify(existingTags.slice(0, 60)));
    }

    return formData;
};

async function performBackendAgentRequest(
    transcript: string,
    providerHeaders: Record<string, string>,
    accessToken: string,
    idempotencyKey: string,
    currentContent?: string,
    recentMessages: string[] = [],
    existingTags: string[] = [],
): Promise<Response> {
    return fetchWithTimeout(
        BACKEND_PROCESS_NOTE_URL,
        {
            method: 'POST',
            headers: {
                ...providerHeaders,
                Authorization: `Bearer ${accessToken}`,
                // Retries below must never bill the user twice for the same command.
                'Idempotency-Key': idempotencyKey,
            },
            body: buildBackendAgentFormData(transcript, currentContent, recentMessages, existingTags),
        },
        BACKEND_AGENT_TIMEOUT_MS,
    );
}

async function fetchBackendAgentWithAuth(
    transcript: string,
    idempotencyKey: string,
    currentContent?: string,
    recentMessages: string[] = [],
    existingTags: string[] = [],
): Promise<Response> {
    const { accessToken, providerHeaders } = await authorizeBackendCall();
    const initialResponse = await performBackendAgentRequest(
        transcript,
        providerHeaders(),
        accessToken,
        idempotencyKey,
        currentContent,
        recentMessages,
        existingTags,
    );

    // The server switched AI providers since we asked: ask again next time.
    if (initialResponse.status === 412) forgetCloudAIProvider();
    if (initialResponse.status !== 401) {
        return initialResponse;
    }
    // A guest refused the cloud agent: the token is fine, nothing to renew.
    if (await isAccountRequiredResponse(initialResponse)) {
        return initialResponse;
    }

    const refreshedAccessToken = await refreshTranscriptionAccessToken();
    if (!refreshedAccessToken) {
        return initialResponse;
    }

    return performBackendAgentRequest(
        transcript,
        providerHeaders(),
        refreshedAccessToken,
        idempotencyKey,
        currentContent,
        recentMessages,
        existingTags,
    );
}

const isRetryableAgentStatus = (status?: number): boolean => {
    // 409: the same idempotency key is still being processed; retrying it is safe.
    return status === 408 || status === 409 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
};

const isRetryableAgentError = (error: unknown): boolean => {
    if (isNetworkRequestError(error)) {
        return true;
    }

    if (!axios.isAxiosError(error)) {
        return false;
    }

    if (!error.response) {
        return true;
    }

    return isRetryableAgentStatus(error.response.status);
};

const formatAgentRequestError = (error: unknown): string => {
    if (isAbortError(error)) {
        return 'Agent request timed out. Please try again.';
    }

    if (axios.isAxiosError(error)) {
        const detail = extractErrorText(error.response?.data);
        if (detail) {
            return detail;
        }

        if (error.code === 'ECONNABORTED') {
            return 'Agent request timed out. Please try again.';
        }

        if (!error.response) {
            return 'Cannot reach the agent service. Check internet connection and try again.';
        }

        if (error.response.status >= 500) {
            return `Agent service error (${error.response.status}). Please try again.`;
        }
    }

    if (isNetworkRequestError(error)) {
        return 'Cannot reach the agent service. Check internet connection and try again.';
    }

    if (error instanceof Error && error.message.trim()) {
        return error.message;
    }

    return 'Failed to process agent request';
};

/**
 * The speech model is on the phone and local models are switched on. Switched
 * off, the files stay but recordings go to the server only (protected notes,
 * which never leave the phone, still use the model).
 */
export async function isLocalSpeechReady(): Promise<boolean> {
    if (!LOCAL_WHISPER_ENABLED || Platform.OS === 'web') return false;
    if (!(await getLocalModelsEnabled())) return false;
    try {
        return (await getLocalWhisperModelStatus()).isDownloaded;
    } catch {
        return false;
    }
}

/**
 * Cloud transcription may go now ("Cloud AI" on in Settings and, for a custom
 * server, a usable address), read on the phone only: no dialog, no request.
 * False means a cloud transcription would surely be refused (services/cloudAIConsent).
 */
export async function isCloudTranscriptionAllowed(): Promise<boolean> {
    const provider = await getAIProvider();
    if (provider === 'vaulto_ai') return isCloudAIAllowed();
    return isCloudAIAllowed((await getOpenAIBaseUrl()) || DEFAULT_OPENAI_BASE_URL);
}

/**
 * The speech model's file is on the phone (whether local models are switched on
 * or not): what "Transcribe on this phone" and protected notes need.
 */
export async function isLocalSpeechModelDownloaded(): Promise<boolean> {
    if (!LOCAL_WHISPER_ENABLED || Platform.OS === 'web') return false;
    try {
        return (await getLocalWhisperModelStatus()).isDownloaded;
    } catch {
        return false;
    }
}

/**
 * Recordings are to be transcribed on this phone only and there is no speech
 * model for it: they are queued as waiting for the model ('model') from the
 * first write, so that none is ever taken for one waiting for the cloud, also
 * when the cloud is chosen later.
 */
export async function isSpeechModelMissing(): Promise<boolean> {
    if (!(await getOnDeviceTranscription()) && !isLocalAIProvider(await getAIProvider())) return false;
    return !(await isLocalSpeechModelDownloaded());
}

/**
 * Whether the next transcription runs on this phone: the user turned it on, or
 * there is no internet (airplane mode included) and the speech model is ready
 * (so a recording made offline is still transcribed instead of waiting for a server).
 */
export async function isOnDeviceTranscriptionActive(): Promise<boolean> {
    if (!(await isLocalSpeechReady())) return false;
    return (await getOnDeviceTranscription()) || (await isDeviceOffline());
}

/**
 * Transcribe audio file using OpenAI Whisper API
 */
export const ON_DEVICE_MODEL_REQUIRED = 'on_device_model_required';
/** Longer than the cloud takes in one request (25 MB / 30 min) and no speech model on the phone (utils/cloudAudioLimit). */
export { AUDIO_TOO_LONG_FOR_CLOUD };

/** With "auto": the language to ask for again when the text came back in one the person does not speak. */
type MisheardContext = { auto: boolean; history: Awaited<ReturnType<typeof getHeardLanguages>> };

/** Read while the audio is on its way: after the answer nothing waits for storage. */
async function loadMisheardContext(): Promise<MisheardContext> {
    const [language, history] = await Promise.all([
        getTranscriptionLanguage().catch(() => 'auto'),
        getHeardLanguages(),
    ]);
    return { auto: language === 'auto', history };
}

async function misheardRetryLanguage(text: string, context: Promise<MisheardContext>): Promise<string> {
    const { auto, history } = await context;
    if (!auto) return '';
    const known = knownLanguages(phoneLocaleTags(), history);
    const misheard = misheardLanguage(text, known);
    return misheard ? retryLanguage(misheard, known, history) : '';
}

/**
 * Transcribes a recording (cloud or on-device, see transcribeAudioOnce) and
 * remembers the language it was spoken in, for the next live text.
 */
export async function transcribeAudio(
    audioUri: string,
    language?: string,
    options: Parameters<typeof transcribeAudioOnce>[2] = {},
): Promise<TranscriptionResult> {
    // The decrypted copy being sent or read by the model is not swept meanwhile.
    const release = holdFile(audioUri);
    try {
        return await transcribeAudioChecked(audioUri, language, options);
    } finally {
        release();
    }
}

async function transcribeAudioChecked(
    audioUri: string,
    language?: string,
    options: Parameters<typeof transcribeAudioOnce>[2] = {},
): Promise<TranscriptionResult> {
    // Settings and the languages heard before are read beside the request: two
    // storage reads after the answer waited behind other writes on a busy phone.
    const misheardContext = language ? null : loadMisheardContext();
    misheardContext?.catch(() => undefined);
    let result = await transcribeAudioOnce(audioUri, language, options);
    // "Auto" sometimes mishears the language (Russian written out as Polish or
    // Czech). Text in a language this person never speaks is asked for once more
    // in their own language.
    if (result.success && result.text && misheardContext) {
        const retry = await misheardRetryLanguage(result.text, misheardContext).catch(() => '');
        if (retry) {
            console.warn('[Transcription] misheard language, retrying as', retry);
            const again = await transcribeAudioOnce(audioUri, retry, {
                ...options,
                idempotencyKey: options.idempotencyKey ? `${options.idempotencyKey}-${retry}` : undefined,
            });
            if (again.success && again.text.trim()) result = { ...again, language: again.language || retry };
        }
    }
    if (result.success && result.text) {
        void noteHeardSpeech(result.text, result.language).catch(() => undefined);
    }
    return result;
}

async function transcribeAudioOnce(
    audioUri: string,
    language?: string,
    options: {
        onDeviceOnly?: boolean; idempotencyKey?: string; onMode?: (mode: 'device' | 'cloud') => void;
        /**
         * Never the speech model on the phone, not even as a fallback (the
         * background retry of queued recordings: a heavy local run is the
         * person's choice, not something to start on its own).
         */
        cloudOnly?: boolean;
        /**
         * Started by the app on its own (the background retry): the phone's
         * model is used only when idle and gives way to anything else that
         * wants it (the result's error is then LOCAL_WHISPER_YIELDED).
         */
        background?: boolean;
        /**
         * A run the person started but no longer watches (they left the note):
         * while this answers true, a recording they start gives the phone's model
         * precedence and this run stops (error LOCAL_WHISPER_YIELDED; the recording
         * stays queued for the background retry).
         */
        yieldWhen?: () => boolean;
        /**
         * The recording's length in seconds, when known: one clearly over the
         * cloud's 30 minutes is not uploaded only to be refused.
         */
        durationSeconds?: number;
        /**
         * The cloud request has been handed to the network layer (the upload
         * goes on natively): heavy JS work may start (utils/uploadBeforeEncrypt).
         * Not called for the phone's model or when nothing is sent.
         */
        onSent?: () => void;
    } = {},
): Promise<TranscriptionResult> {
    const selectedLanguage = language || await resolvePreferredTranscriptionLanguage();
    const vocabulary = await loadSpeechVocabulary();
    const local = () => {
        options.onMode?.('device');
        return transcribeViaLocalWhisper(audioUri, selectedLanguage, !!options.background, options.yieldWhen, vocabulary);
    };
    const localReadyForFallback = async () => !options.cloudOnly && await isLocalSpeechReady();
    // Too long for the cloud in one request: the model on the phone, if its file
    // is there (switched off or not: the server cannot take it), else an error
    // that offers the model. Never another upload of the same file.
    const tooLongForCloud = async (): Promise<TranscriptionResult> => {
        if (!options.cloudOnly && await isLocalSpeechModelDownloaded()) {
            console.warn('[Transcription] too long for the cloud; transcribing on this phone');
            return local();
        }
        return { text: '', success: false, error: AUDIO_TOO_LONG_FOR_CLOUD, httpStatus: 413 };
    };
    if (options.cloudOnly && (options.onDeviceOnly || await getOnDeviceTranscription() || await isOnDeviceTranscriptionActive())) {
        // The phone is where this goes: the caller leaves it for the note.
        return { text: '', success: false, error: ON_DEVICE_MODEL_REQUIRED };
    }
    if (options.onDeviceOnly || await getOnDeviceTranscription()) {
        // Privacy is a routing restriction, independent of model availability.
        // A missing model must ask for a download, never turn into an upload.
        const status = await getLocalWhisperModelStatus().catch(() => null);
        if (!LOCAL_WHISPER_ENABLED || Platform.OS === 'web' || !status?.isDownloaded) {
            options.onMode?.('device');
            return { text: '', success: false, error: ON_DEVICE_MODEL_REQUIRED };
        }
        return local();
    }
    if (await isOnDeviceTranscriptionActive()) {
        return local();
    }
    const provider = await getAIProvider();
    if (provider === 'vaulto_ai') {
        options.onMode?.('cloud');
        // A downloaded model handles exhausted minutes or a lost connection.
        // Keep the cloud preference for the next request after reconnection.
        const localReady = await localReadyForFallback();
        // One key for both tries: the gateway answers a repeat from its record
        // (or "still running"), so a second try never charges twice.
        const idempotencyKey = options.idempotencyKey || await generateUUID();
        const send = async () => {
            const attempt: BackendAttempt = { sizeBytes: 0, transient: false };
            const started = Date.now();
            const result = await transcribeViaBackend(audioUri, selectedLanguage, { announceLimit: !localReady, idempotencyKey, vocabulary, onSent: options.onSent, durationSeconds: options.durationSeconds, attempt });
            return { result, attempt, elapsedMs: Date.now() - started };
        };
        const first = await send();
        let cloud = first.result;
        // The gateway restarting (a deploy) is gone in a few seconds: one more
        // try before the phone's slow model or the background queue. Not for the
        // queue's own runs (it tries again on its own schedule), nor when the app
        // is in the background or the phone is offline.
        const pause = cloud.success || options.cloudOnly || options.background
            ? null
            : cloudRetryPause({ ...first.attempt, elapsedMs: first.elapsedMs });
        if (pause !== null && await mayRetryCloudNow()) {
            console.warn('[Transcription] gateway unavailable; one more try in', pause, 'ms', { status: cloud.httpStatus });
            await pauseBeforeCloudRetry(pause);
            if (await mayRetryCloudNow()) {
                const again = (await send()).result;
                // "Still running": the first request reached the gateway and is
                // being worked on there (the connection dropped while it waited,
                // or the gateway was killed mid-request and its claim waits out its
                // TTL). Not a refusal: the first failure stays the answer, so the
                // phone's model or the queue takes over as before, and the queue's
                // later try gets the stored text under the same key.
                if (again.success || again.errorCode !== 'idempotency_request_in_progress') cloud = again;
            }
        }
        if (!cloud.success && isTooLongForCloud(cloud)) return tooLongForCloud();
        // The gateway down for a moment (502/503/504) counts as a lost connection.
        if (localReady && (cloud.error === USAGE_LIMIT_REACHED || cloud.errorKind === 'network' || cloud.errorKind === 'cloudOff' || isServerUnavailable(cloud))) {
            return local();
        }
        return cloud;
    }
    if (provider === 'local_whisper' || provider === 'local_llm' || provider === 'local') {
        if (options.cloudOnly) return { text: '', success: false, error: ON_DEVICE_MODEL_REQUIRED };
        return local();
    }
    options.onMode?.('cloud');

    let lastError: Error | null = null;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        try {
            // Get API key from storage
            const apiKey = await getOpenAIApiKey();
            if (!apiKey) {
                return {
                    text: '',
                    success: false,
                    error: 'Please check your Custom AI configuration in settings.',
                };
            }



            // Read audio file info
            if (Platform.OS !== 'web') {
                const fileInfo = await FileSystem.getInfoAsync(audioUri);
                if (!fileInfo.exists) {
                    return {
                        text: '',
                        success: false,
                        error: 'Audio file not found',
                    };
                }

                if (fileInfo.size === 0) {
                    return {
                        text: '',
                        success: false,
                        error: 'Audio file is empty',
                    };
                }
            }

            // Create form data
            const formData = new FormData();

            appendAudioFilePart(formData, audioUri, options.onSent);
            const baseUrl = await getOpenAIBaseUrl();
            for (const [name, value] of speechModelFields(baseUrl || DEFAULT_OPENAI_BASE_URL, selectedLanguage)) {
                formData.append(name, value);
            }
            const prompt = vocabularyPrompt(vocabulary);
            if (prompt) {
                formData.append('prompt', prompt);
            }

            const whisperUrl = buildOpenAICompatibleUrl(baseUrl || DEFAULT_OPENAI_BASE_URL, '/audio/transcriptions');

            // Send request
            const assertCloud = await requireCloudAI(baseUrl || DEFAULT_OPENAI_BASE_URL);
            assertCloud();
            const response = await fetch(whisperUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                },
                body: formData,
            });

            if (response.status === 413) {
                // The provider's own size limit (OpenAI: 25 MB): the same answer every time.
                console.warn('[Transcription] custom provider refused the file as too large (413)');
                return tooLongForCloud();
            }
            if (response.status === 400 || response.status === 415 || response.status === 422) {
                // The provider refused the request: the same answer on every attempt, so
                // not repeated three times. Usually a wrong key, model or address rather
                // than the audio, so it stays a plain failure the user can retry after
                // fixing Settings, not 'rejected' (utils/audioRejected).
                const errorText = await response.text().catch(() => '');
                console.warn('[Transcription] custom provider refused the request', response.status);
                return { text: '', success: false, error: `API error: ${response.status} - ${errorText}`, errorCode: CUSTOM_PROVIDER_REFUSED };
            }
            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`API error: ${response.status} - ${errorText}`);
            }

            const result = await response.json();
            return {
                text: stripPromptEcho(stripWhisperHallucinations(result.text || ''), vocabulary),
                success: true,
            };
        } catch (error) {
            if (error instanceof CloudAIDisabled) {
                if (await localReadyForFallback()) return local();
                return { text: '', success: false, error: error.message, errorKind: 'cloudOff' };
            }
            lastError = error as Error;
            console.error(`Transcription attempt ${attempt + 1} failed:`, error);

            // Connectivity may disappear after the initial check (or a Wi-Fi
            // network may have no internet). Keep the stored cloud choice so
            // the next recording uses it again when the connection returns.
            if (isNetworkRequestError(error) && await localReadyForFallback()) {
                return local();
            }

            // Wait before retrying (exponential backoff)
            if (attempt < MAX_RETRIES - 1) {
                const delay = INITIAL_RETRY_DELAY * Math.pow(2, attempt);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }

    return {
        text: '',
        success: false,
        error: lastError?.message || 'Transcription failed. If using Custom AI, please check your Base URL settings and ensure the provider supports the Whisper API.',
    };
}

/** The phone's languages, as Whisper codes: what "auto" should expect to hear. */
function deviceSpeechLanguages(): string[] {
    try {
        return toWhisperLanguages(getLocales().map((locale) => locale.languageCode));
    } catch {
        return [];
    }
}

/** The user's "Words to recognize", cleaned; empty when none are set. */
async function loadSpeechVocabulary(): Promise<string[]> {
    return normalizeVocabulary(await getSpeechVocabulary().catch(() => ''));
}

async function resolvePreferredTranscriptionLanguage(): Promise<string | undefined> {
    const language = await getTranscriptionLanguage();
    return language === 'auto' ? undefined : language;
}

async function resolvePreferredLocalWhisperLanguage(language?: string): Promise<string> {
    if (language) {
        return language;
    }

    const storedLanguage = await getTranscriptionLanguage();
    return storedLanguage === 'auto' ? 'auto' : storedLanguage;
}

const WAV_HEADER_BYTES = 44;
const WAV_BYTES_PER_MS = 32;

/**
 * Minutes on the phone's CPU for a long recording: held in a foreground service
 * (Android) so leaving the app does not get the work killed or frozen. Covers the
 * conversion to WAV too, which alone takes a while on a slow phone.
 */
function transcribeViaLocalWhisper(audioUri: string, language?: string, background = false, yieldWhen?: () => boolean, vocabulary: string[] = []): Promise<TranscriptionResult> {
    return withTranscriptionKeepAlive((onProgress) => transcribeViaLocalWhisperInner(audioUri, language, onProgress, background, yieldWhen, vocabulary));
}

async function transcribeViaLocalWhisperInner(
    audioUri: string,
    language: string | undefined,
    onProgress: (percent: number) => void,
    background: boolean,
    yieldWhen?: () => boolean,
    vocabulary: string[] = [],
): Promise<TranscriptionResult> {
    let preparedAudioUri: string | null = null;
    try {
        if (Platform.OS === 'web') {
            return {
                text: '',
                success: false,
                error: 'The speech model is not supported in the browser',
            };
        }

        const fileInfo = await FileSystem.getInfoAsync(audioUri);
        if (!fileInfo.exists || fileInfo.size === 0) {
            return {
                text: '',
                success: false,
                error: 'Audio file not found or empty',
            };
        }

        const startedAt = Date.now();
        preparedAudioUri = await prepareAudioForLocalWhisper(audioUri);
        const resolvedLanguage = await resolvePreferredLocalWhisperLanguage(language);
        const { text, segments, language: heardLanguage } = await transcribeWithLocalWhisperTimed(preparedAudioUri, {
            language: resolvedLanguage,
            userLanguages: deviceSpeechLanguages(),
            onProgress,
            ...(background ? { background: true } : {}),
            ...(yieldWhen && !background ? { yieldWhen } : {}),
            vocabulary,
        });
        let durationSeconds: number | undefined;
        if (preparedAudioUri !== audioUri) {
            // The converted file is 16 kHz mono 16-bit PCM: its size gives the length.
            const wavInfo = await FileSystem.getInfoAsync(preparedAudioUri).catch(() => null);
            const audioMs = wavInfo?.exists ? Math.max(0, wavInfo.size - WAV_HEADER_BYTES) / WAV_BYTES_PER_MS : 0;
            if (audioMs > 0) durationSeconds = audioMs / 1000;
            await recordLocalTranscription(Date.now() - startedAt, audioMs);
        }
        return {
            text,
            success: true,
            ...(segments.length ? { segments, segmentsSource: 'device' as const } : {}),
            ...(durationSeconds ? { durationSeconds } : {}),
            ...(heardLanguage ? { language: heardLanguage } : {}),
        };
    } catch (error) {
        console.error('[Transcription] Local Whisper failed', error);
        return {
            text: '',
            success: false,
            error: error instanceof Error ? error.message : 'Transcription on this device failed',
        };
    } finally {
        if (preparedAudioUri && preparedAudioUri !== audioUri && preparedAudioUri.startsWith('file://')) {
            await FileSystem.deleteAsync(preparedAudioUri, { idempotent: true }).catch(() => undefined);
        }
    }
}

const USAGE_LIMIT_REACHED = 'Usage limit reached';

/** What one cloud try learned, for the decision to try once more (utils/transportFailure). */
type BackendAttempt = { sizeBytes: number; transient: boolean; retryAfter?: string | null };

/** In the foreground and online: a second try now is worth it. */
const mayRetryCloudNow = async (): Promise<boolean> =>
    AppState?.currentState === 'active' && !(await isDeviceOffline().catch(() => false));

async function transcribeViaBackend(
    audioUri: string,
    language?: string,
    options: { announceLimit?: boolean; idempotencyKey?: string; vocabulary?: string[]; onSent?: () => void; durationSeconds?: number; attempt?: BackendAttempt } = {},
): Promise<TranscriptionResult> {
    const vocabulary = options.vocabulary ?? [];
    const idempotencyKey = options.idempotencyKey || await generateUUID();

    try {
        let sizeBytes = 0;
        if (Platform.OS !== 'web') {
            const fileInfo = await FileSystem.getInfoAsync(audioUri);
            // Zero bytes: nothing to send, now or later (utils/audioRejected).
            if (fileInfo.exists && fileInfo.size === 0) {
                return { text: '', success: false, error: AUDIO_UNREADABLE, errorCode: 'audio_empty' };
            }
            if (!fileInfo.exists) {
                return {
                    text: '',
                    success: false,
                    error: 'Audio file not found or empty',
                };
            }
            sizeBytes = fileInfo.size;
            if (options.attempt) options.attempt.sizeBytes = sizeBytes;
        }
        // The server would refuse it (413) after the whole upload: nothing is sent.
        if (exceedsCloudAudioLimit({ sizeBytes, durationSeconds: options.durationSeconds })) {
            console.warn('[Transcription] too long for one cloud request', { sizeBytes, durationSeconds: options.durationSeconds });
            return { text: '', success: false, error: AUDIO_TOO_LONG_FOR_CLOUD, httpStatus: 413, errorCode: 'audio_too_long' };
        }

        // A long recording's upload and the server's work take long enough for a
        // backgrounded app to be killed meanwhile.
        const request = () => fetchBackendTranscriptionWithAuth(audioUri, idempotencyKey, language, vocabularyPrompt(vocabulary), options.onSent, sizeBytes);
        const response = shouldKeepAliveForUpload(sizeBytes)
            ? await withTranscriptionKeepAlive(request)
            : await request();

        if (response.status === 403) {
            if (options.announceLimit !== false) {
                // The figures tell "used up" from "longer than what is left" (LimitModal).
                const { onLimitReached, limitDetailOf } = await import('../utils/limitEvents');
                const detail = await limitDetailOf(response);
                onLimitReached.emit(detail.reason, detail);
            }
            return {
                text: '',
                success: false,
                error: USAGE_LIMIT_REACHED,
                httpStatus: 403,
            };
        }

        if (response.status === 413) {
            const { detail, code } = await readResponseError(response);
            if (detail) console.warn('[Transcription] backend refused as too long', detail);
            return { text: '', success: false, error: AUDIO_TOO_LONG_FOR_CLOUD, httpStatus: 413, ...(code ? { errorCode: code } : {}) };
        }

        if (!response.ok) {
            const { detail, code } = await readResponseError(response);
            // The recording's key was already used with a different request (the
            // language changed since, or its answer can no longer be read): the
            // server never runs that key again, so the recording would stay
            // without text for good. A key made for this request (recording +
            // language) goes once; it is charged once and its retries replay.
            if (response.status === 409 && code === 'idempotency_key_reused'
                && options.idempotencyKey && !options.idempotencyKey.includes(REKEYED)) {
                console.warn('[Transcription] idempotency key reused for another request; retrying with a key for this one');
                return transcribeViaBackend(audioUri, language, {
                    ...options,
                    idempotencyKey: `${options.idempotencyKey}${REKEYED}${language || 'auto'}`,
                });
            }
            const error =
                response.status === 401
                    ? 'Session expired. Please sign in again.'
                    // The gateway could not read the file as audio (audio_probe).
                    : code === 'invalid_audio' || code === 'audio_duration_mismatch'
                        ? AUDIO_UNREADABLE
                    : /^external provider error\.?$/i.test(detail?.trim() ?? '')
                        ? 'transcription_provider_error'
                        // The server's own words stay in the log; the user gets plain
                        // copy for the status (utils/errorMessage).
                        : `Transcription request failed (${response.status})`;
            if (detail) console.warn('[Transcription] backend refused', response.status, detail);
            const failed: TranscriptionResult = {
                text: '',
                success: false,
                error,
                httpStatus: response.status,
                ...(code ? { errorCode: code } : {}),
            };
            if (options.attempt && isServerUnavailable(failed)) {
                options.attempt.transient = true;
                options.attempt.retryAfter = response.headers.get('retry-after');
            }
            return failed;
        }

        const result = await response.json();
        // Cloud models loop and invent subtitle credits too, only less often.
        const text = stripPromptEcho(stripWhisperHallucinations(result.text || ''), vocabulary);
        // Nothing left once the read-back hint is gone: its timestamps are of silence.
        const segments = text ? parseServerSegments(result?.segments) : [];
        const duration = typeof result?.duration === 'number' && Number.isFinite(result.duration) && result.duration > 0
            ? result.duration
            : undefined;
        return {
            text,
            success: true,
            ...(segments.length ? { segments, segmentsSource: result?.segments_source === 'aligned' ? 'aligned' as const : 'cloud' as const } : {}),
            ...(duration ? { durationSeconds: duration } : {}),
            ...(typeof result?.language === 'string' && result.language ? { language: result.language } : {}),
        };
    } catch (error) {
        if (error instanceof CloudAIDisabled) {
            return { text: '', success: false, error: error.message, errorKind: 'cloudOff' };
        }
        if (error instanceof CloudAIProviderUnavailable) {
            // Like a lost connection: a downloaded speech model takes over.
            console.warn('[Transcription] cloud AI provider unavailable');
            if (options.attempt) options.attempt.transient = true;
            return { text: '', success: false, error: error.message, errorKind: 'network' };
        }
        if (isGuestSessionUnavailable(error)) {
            // A new guest whose session did not arrive in time (slow Google Play,
            // a server hiccup): nothing was sent. Like a lost connection, the
            // recording waits and is tried again, or a downloaded model takes over.
            console.warn('[Transcription] no guest session yet');
            return { text: '', success: false, error: (error as Error).message, errorKind: 'network' };
        }
        console.error('[Transcription] Backend call failed', error);
        const message = isAbortError(error)
            ? 'Transcription request timed out. Please try again.'
            : error instanceof Error
                ? error.message
                : 'Failed to get transcription from server';
        // A dropped connection or a proxy's page instead of JSON: the gateway
        // for a moment. A timeout is not (a second try would wait as long).
        if (options.attempt && !isAbortError(error) && (isNetworkRequestError(error) || isServerUnavailable({ error: message }))) {
            options.attempt.transient = true;
        }
        return { text: '', success: false, error: message, ...(isNetworkRequestError(error) ? { errorKind: 'network' as const } : {}) };
    }
}

/**
 * Test connection to OpenAI API
 */
export async function testOpenAIConnection(options?: { baseUrl?: string; apiKey?: string }): Promise<boolean> {
    try {
        const apiKey = options?.apiKey ?? await getOpenAIApiKey();
        if (!apiKey) {
            return false;
        }

        const storedBaseUrl = options?.baseUrl ?? await getOpenAIBaseUrl();
        const modelsUrl = buildOpenAICompatibleUrl(storedBaseUrl || DEFAULT_OPENAI_BASE_URL, '/models');

        const response = await fetch(modelsUrl, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
            },
        });

        return response.ok;
    } catch (error) {
        console.error('OpenAI connection test failed:', error);
        return false;
    }
}



/**
 * Process voice note using the Smart Agent backend
 */
export async function processVoiceNote(
    audioUri: string,
    language?: string,
    currentContent?: string,
    preTranscribedText?: string,
    recentMessages: string[] = [],
    options: { onDevice?: boolean; existingTags?: string[]; saidAt?: Date; signal?: AbortSignal; /** The phone's model takes over: no limit sheet. */ quietLimit?: boolean } = {},
): Promise<VoiceNoteResult> {
    // There is no agent switch: the caller already chose cloud or device
    // (see resolveVoiceAgentRoute); the on-device agent never sends anything.
    if (options.onDevice) {
        let text = preTranscribedText || '';
        if (!text) {
            const transResult = await transcribeAudio(audioUri, language, { onDeviceOnly: true });
            if (!transResult.success || !transResult.text) {
                return { originalText: '', success: false, error: transResult.error, hasInstruction: false };
            }
            text = transResult.text;
        }
        const { processVoiceNoteOnDevice } = await import('./voiceAgent');
        return processVoiceNoteOnDevice(text, normalizeAgentContextContent(currentContent) || '', { saidAt: options.saidAt, signal: options.signal });
    }

    console.log('[VoiceAgent] Request URL:', BACKEND_PROCESS_NOTE_URL);
    const normalizedCurrentContent = normalizeAgentContextContent(currentContent);

    // Agent endpoint accepts only transcript text.
    // If text was not provided, transcribe first via standard transcription flow.
    // One key per logical command: retries below reuse it so quota is charged once.
    const agentIdempotencyKey = await generateUUID();

    let transcriptText = preTranscribedText || '';
    if (!transcriptText) {
        const transResult = await transcribeAudio(audioUri, language);
        if (!transResult.success || !transResult.text) {
            return {
                originalText: '',
                success: false,
                error: transResult.error || 'Failed to transcribe audio before agent processing',
                hasInstruction: false
            };
        }
        transcriptText = transResult.text;
    }

    for (let attempt = 1; attempt <= BACKEND_AGENT_MAX_ATTEMPTS; attempt += 1) {
        try {
            const response = await fetchBackendAgentWithAuth(
                transcriptText,
                agentIdempotencyKey,
                normalizedCurrentContent,
                recentMessages,
                options.existingTags ?? [],
            );

            if (await isAccountRequiredResponse(response)) {
                // The cloud agent needs an account (a guest): not a limit and not
                // an expired session. The transcript is kept as it is.
                return {
                    originalText: transcriptText,
                    processedText: null,
                    hasInstruction: false,
                    success: false,
                    error: 'Sign in required to use Vaulto AI.',
                };
            }

            if (response.status === 403) {
                const { onLimitReached, limitReasonOf } = await import('../utils/limitEvents');
                const limitReason = await limitReasonOf(response);
                // The agent spends AI tokens only: remember it so the next
                // dictations skip it quietly instead of asking again.
                if (isLlmLimitReason(limitReason, true)) markAiLimitReached();
                if (!options.quietLimit) onLimitReached.emit(limitReason);
                return {
                    originalText: transcriptText,
                    processedText: null,
                    hasInstruction: false,
                    success: false,
                    error: 'Usage limit reached',
                    limitReason,
                    failure: { name: 'UsageLimitError' },
                };
            }

            // Fallback checks
            if (response.status === 404) {
                return {
                    originalText: transcriptText,
                    processedText: null,
                    hasInstruction: false,
                    success: true,
                    error: 'Backend endpoint not found, using local transcript'
                };
            }

            if (!response.ok) {
                if (attempt < BACKEND_AGENT_MAX_ATTEMPTS && isRetryableAgentStatus(response.status)) {
                    await sleep(BACKEND_AGENT_RETRY_DELAY_MS * attempt);
                    continue;
                }

                const detail = await extractResponseMessage(response);
                if (detail) console.warn('[Agent] backend refused', response.status, detail);
                return {
                    originalText: transcriptText || preTranscribedText || '',
                    success: false,
                    error: response.status === 401
                        ? 'Session expired. Please sign in again.'
                        : `Agent request failed (${response.status})`,
                    failure: { status: response.status },
                    hasInstruction: false
                };
            }

            const result = await response.json();
            clearAiLimit();
            // Backend returns: { mode, raw_note, improved_markdown, has_instruction,
            //   content_action, needs_confirmation, confirmation_kind, confirmation_message,
            //   title_action, title_value, suggested_title, tags }

            return {
                originalText: result.raw_note || transcriptText || '',
                // A list the agent made may repeat items; it can also be a plan the
                // user asked it to invent, so only repeats and empty items go here.
                processedText: (result.mode === 'todo' || result.mode === 'list') && typeof result.improved_markdown === 'string'
                    ? cleanChecklistMarkdown(result.improved_markdown, { mode: 'plan' })
                    : result.improved_markdown,
                hasInstruction: typeof result.has_instruction === 'boolean' ? result.has_instruction : (result.mode !== "none"),
                instruction: null,
                mode: result.mode,
                contentAction: parseContentAction(result.content_action),
                needsConfirmation: typeof result.needs_confirmation === 'boolean' ? result.needs_confirmation : false,
                confirmationKind: parseConfirmationKind(result.confirmation_kind),
                confirmationMessage: typeof result.confirmation_message === 'string' ? result.confirmation_message : null,
                titleAction: result.title_action === 'set' ? 'set' : 'none',
                titleValue: typeof result.title_value === 'string' ? result.title_value : null,
                suggestedTitle: typeof result.suggested_title === 'string' ? result.suggested_title : null,
                // A server older than tags sends none.
                tags: Array.isArray(result.tags) ? result.tags.filter((tag: unknown): tag is string => typeof tag === 'string') : [],
                cleanText: typeof result.clean_text === 'string' ? result.clean_text.trim() : '',
                success: true
            };
        } catch (error) {
            if (error instanceof CloudAIDisabled) {
                return { originalText: transcriptText, success: false, error: error.message, failure: error, hasInstruction: false };
            }
            const formattedError = formatAgentRequestError(error);
            const shouldRetry = attempt < BACKEND_AGENT_MAX_ATTEMPTS && isRetryableAgentError(error);

            console.warn(
                `[VoiceAgent] Processing attempt ${attempt} failed:`,
                error instanceof Error ? error.message : error,
            );

            if (shouldRetry) {
                await sleep(BACKEND_AGENT_RETRY_DELAY_MS * attempt);
                continue;
            }

            return {
                originalText: transcriptText || preTranscribedText || '',
                success: false,
                error: formattedError,
                failure: error,
                hasInstruction: false
            };
        }
    }

    return {
        originalText: transcriptText || preTranscribedText || '',
        success: false,
        error: 'Failed to process agent request',
        hasInstruction: false
    };
}
