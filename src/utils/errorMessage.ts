import { AUDIO_TOO_LONG_FOR_CLOUD } from './cloudAudioLimit';
import { AUDIO_UNREADABLE } from './audioRejected';

type Translate = (key: string, fallback: string) => string;
let translate: Translate = (_key, fallback) => fallback;

/** Lets the app localise the messages below without this file importing i18n. */
export const setErrorMessageTranslator = (fn: Translate) => {
    translate = fn;
};

/** Whether the device has a network: true, false, or null when unknown (see connectivity.ts). */
let networkKnown: () => boolean | null = () => null;
export const setNetworkStateSource = (fn: () => boolean | null) => {
    networkKnown = fn;
};

const NETWORK_PATTERN = /network error|network request failed|fetch failed|unknownhost|unable to resolve host|no address associated|enotfound|econnrefused|econnreset|failed to connect|internet connection appears to be offline/i;
const TIMEOUT_PATTERN = /timeout|timed out/i;
const SERVER_DOWN_PATTERN = /status code 50[234]|\b50[234]\b.*(bad gateway|unavailable|gateway timeout)/i;

const messageOf = (error: unknown): string => {
    if (typeof error === 'string') return error;
    const message = (error as any)?.message;
    return typeof message === 'string' ? message : '';
};

/** True when the request never reached the server (offline, DNS, refused). */
export const isNetworkError = (error: unknown): boolean => {
    if ((error as any)?.response) return false;
    return NETWORK_PATTERN.test(messageOf(error));
};

/** Plain-language text for transport-level failures, or null for anything else. */
const describeTransportFailure = (error: unknown): string | null => {
    const status = (error as any)?.response?.status;
    const message = messageOf(error);
    if (isNetworkError(error)) {
        // A request also breaks on the way with a working network (a dropped
        // connection, a weak signal): "no internet" only when there is none.
        return networkKnown() === true
            ? translate('errors.unreachable', 'Could not reach the server. Try again in a moment.')
            : translate('errors.offline', 'No internet connection. Check your network and try again.');
    }
    if (status === 502 || status === 503 || status === 504 || SERVER_DOWN_PATTERN.test(message)) {
        return translate('errors.serverUnavailable', 'The server is temporarily unavailable. Your notes are safe; try again in a minute.');
    }
    if (!(error as any)?.response && TIMEOUT_PATTERN.test(message) && !/\{/.test(message)) {
        return translate('errors.timeout', 'The request took too long. Check your connection and try again.');
    }
    return null;
};

const SESSION_EXPIRED_COPY = () =>
    translate('errors.sessionExpired', 'Your session has expired. Sign in again to continue.');

/** Our own services name the HTTP status of a failed request: "LLM API error: 500". */
const OWN_SERVICE_STATUS = /^(?:LLM API error|Agent request failed|Transcription request failed)\D{0,4}(\d{3})/i;

/**
 * Plain words for an HTTP status of our own API. The server's text is never
 * shown: it is English, technical, and sometimes says the opposite of what
 * the user sees ("Invalid credentials" while signed in).
 */
export const describeServerStatus = (status: number): string => {
    if (status === 401) return SESSION_EXPIRED_COPY();
    if (status === 408 || status === 504) {
        return translate('errors.timeout', 'The request took too long. Check your connection and try again.');
    }
    if (status === 403) {
        // Usage limits never get here: the limit sheet answers them (utils/usageLimitError).
        return translate('errors.forbidden', "This isn't available for your account. Check that you're signed in, or try again later.");
    }
    if (status === 413) {
        return translate('errors.tooLong', 'This is too long to send at once. Try a shorter part.');
    }
    if (status === 429) {
        return translate('errors.tooManyRequests', 'Too many requests right now. Try again in a minute.');
    }
    if (status >= 500) {
        return translate('errors.serverUnavailable', 'The server is temporarily unavailable. Your notes are safe; try again in a minute.');
    }
    return translate('errors.requestFailed', 'Something went wrong. Please try again.');
};

/** The coded errors SyncService throws when a screen waits for a sync (see syncError there). */
const SYNC_FAILURES: { code: string; name: string; key: string; fallback: string }[] = [
    {
        code: 'encryption_check_in_progress',
        name: 'EncryptionCheckInProgressError',
        key: 'errors.encryptionChecking',
        fallback: 'Your encryption key is still being checked. Sync will start by itself in a moment.',
    },
    {
        code: 'sync_in_progress',
        name: 'SyncInProgressError',
        key: 'errors.syncInProgress',
        fallback: 'Sync is already running. Try again in a moment.',
    },
    {
        code: 'sync_timeout',
        name: 'SyncTimeoutError',
        key: 'errors.syncTimeout',
        fallback: 'Sync is taking longer than usual. Your notes are safe on this phone; try again in a minute.',
    },
    {
        code: 'sync_sign_in_required',
        name: 'SyncSignInRequiredError',
        key: 'errors.syncSignIn',
        fallback: 'Sign in to sync your notes.',
    },
    {
        code: 'sync_disabled',
        name: 'SyncDisabledError',
        key: 'errors.syncDisabled',
        fallback: 'Sync is turned off. Turn it on in Settings and try again.',
    },
    {
        code: 'encryption_locked',
        name: 'EncryptionLockedError',
        key: 'errors.encryptionLocked',
        fallback: 'Encrypted sync is locked on this phone. Unlock it with your passphrase and try again.',
    },
    {
        code: 'encryption_setup_in_progress',
        name: 'EncryptionSetupInProgressError',
        key: 'errors.encryptionSettingUp',
        fallback: 'Encryption is still being set up for your account. Sync will start by itself shortly.',
    },
    {
        code: 'encryption_migration_pending',
        name: 'EncryptionMigrationPendingError',
        key: 'errors.encryptionMigrationPending',
        fallback: 'Your notes are still being encrypted. This continues by itself while the phone is online; try again when it is done.',
    },
    {
        code: 'encryption_changed',
        name: 'EncryptionChangedError',
        key: 'errors.encryptionChanged',
        fallback: 'Encryption settings for your account changed, perhaps on another device. Try again in a moment.',
    },
    {
        code: 'audio_not_downloaded',
        name: 'AudioNotDownloadedError',
        key: 'errors.audioNotDownloaded',
        fallback: 'Some recordings have not downloaded to this phone yet. Stay online and try again.',
    },
    {
        code: 'protected_copy_incomplete',
        name: 'ProtectedCopyIncompleteError',
        key: 'errors.protectedCopyIncomplete',
        fallback: 'This phone does not have a full copy of a protected note yet, so nothing was deleted from the server. Check your connection and free space, then try again.',
    },
];

/**
 * The coded errors EncryptionContext (and the e2ee API under it) throws to the
 * encryption screens (see encryptionError there). It also throws some of the
 * sync codes above: encryption_locked, encryption_migration_pending,
 * encryption_changed, sync_sign_in_required.
 */
const ENCRYPTION_FAILURES: { code: string; name: string; key: string; fallback: string }[] = [
    {
        code: 'encryption_sign_in_required',
        name: 'EncryptionSignInRequiredError',
        key: 'errors.encryptionSignIn',
        fallback: 'Sign in to your account to use encrypted sync.',
    },
    {
        code: 'encryption_already_on',
        name: 'EncryptionAlreadyOnError',
        key: 'errors.encryptionAlreadyOn',
        fallback: 'Encryption is already turned on for your account. Unlock it on this phone instead.',
    },
    {
        code: 'encryption_busy',
        name: 'EncryptionBusyError',
        key: 'errors.encryptionBusy',
        fallback: 'Encryption is already being changed on this phone. Wait for it to finish, then try again.',
    },
    {
        code: 'encryption_turning_off',
        name: 'EncryptionTurningOffError',
        key: 'errors.encryptionTurningOff',
        fallback: 'End-to-end encryption is still being turned off. This goes on by itself while the app is open and online.',
    },
    {
        code: 'encryption_busy_elsewhere',
        name: 'EncryptionBusyElsewhereError',
        key: 'errors.encryptionBusyElsewhere',
        fallback: 'Encryption is being changed on another device. Wait for it to finish there, then try again.',
    },
    {
        code: 'encryption_enabled_elsewhere',
        name: 'E2EEEnableConflictError',
        key: 'errors.encryptionEnabledElsewhere',
        fallback: 'Encryption was turned on for your account from another device at the same time. Unlock with the passphrase or recovery key set there.',
    },
    {
        code: 'encryption_server_failed',
        name: 'EncryptionServerError',
        key: 'errors.encryptionServer',
        fallback: 'Could not finish the encryption change with the server. Check your connection and try again.',
    },
    {
        code: 'encryption_rescue_incomplete',
        name: 'EncryptionRescueIncompleteError',
        key: 'errors.encryptionRescueIncomplete',
        fallback: 'Not all notes and recordings on this phone could be re-encrypted, so your encryption key was kept and nothing is lost. Free up some storage space and try again: it will continue where it stopped.',
    },
    {
        code: 'versions_in_trash',
        name: 'VersionsInTrashError',
        key: 'errors.versionsInTrash',
        fallback: 'Some deleted notes in the trash still have AI versions on the server. Restore those notes or empty the trash, then turn encryption off again. Nothing has changed yet.',
    },
    {
        code: 'wrong_passphrase',
        name: 'WrongPassphraseError',
        key: 'errors.wrongPassphrase',
        fallback: 'That passphrase didn’t match. Check it and try again.',
    },
    {
        code: 'wrong_recovery_key',
        name: 'WrongRecoveryKeyError',
        key: 'errors.wrongRecoveryKey',
        fallback: 'This recovery key does not match your account. Check it and try again.',
    },
    {
        code: 'unlock_failed',
        name: 'UnlockFailedError',
        key: 'errors.unlockFailed',
        fallback: 'Couldn’t unlock right now. Please try again.',
    },
    {
        code: 'reset_archive_choice_needed',
        name: 'ResetArchiveChoiceNeededError',
        key: 'errors.resetArchiveChoice',
        fallback: 'First choose in Settings what to do with the notes kept after the encryption reset, then turn on sync.',
    },
    {
        code: 'previous_key_needed',
        name: 'PreviousKeyNeededError',
        key: 'errors.previousKeyNeeded',
        fallback: 'Some notes on this phone are still locked with your previous passphrase. Unlock them first, then turn on sync.',
    },
];

/** A wrong passphrase or recovery key (EncryptionContext), as opposed to any other failure to unlock. */
export const isWrongSecretError = (error: unknown): boolean => {
    const name = (error as any)?.name;
    const message = messageOf(error);
    return name === 'WrongPassphraseError' || name === 'WrongRecoveryKeyError'
        || message === 'wrong_passphrase' || message === 'wrong_recovery_key';
};

/** Errors the app itself raises around a request, in plain words; null for others. */
const describeKnownFailure = (error: unknown): string | null => {
    const name = (error as any)?.name;
    const message = messageOf(error);
    if (name === 'SessionExpiredError' || message === 'session_expired' || message === 'Session expired. Please sign in again.') {
        return SESSION_EXPIRED_COPY();
    }
    // A new guest's session did not arrive in time (see utils/guestSession.ts).
    if (name === 'GuestSessionUnavailableError' || message === 'guest_session_unavailable') {
        return translate('errors.guestSessionUnavailable', "Couldn't connect to Vaulto yet. The audio is saved; try again in a moment.");
    }
    // A file over utils/audioSizeLimit, or a Java OutOfMemoryError that reached JS: never the raw text.
    if (message === 'audio_too_large') {
        return translate('errors.audioTooLarge', 'This audio file is too large for Vaulto to keep on this phone. Try a shorter file or split it into parts.');
    }
    if (/OutOfMemoryError|Failed to allocate a \d+ byte allocation/.test(message)) {
        return translate('errors.outOfMemory', 'There isn’t enough memory on this phone to process this audio file. Try a shorter file.');
    }
    // A note that did not reach the phone's database (utils/localSaveError).
    if (message === 'local_storage_full') {
        return translate('errors.storageFull', 'Not saved: there is no free space left on this phone. Free up some space and try again.');
    }
    if (message === 'local_save_failed') {
        return translate('errors.localSaveFailed', 'Not saved: this phone could not store the change. Try again in a moment.');
    }
    if (name === 'ServerUnreachableError' || message === 'server_unreachable') {
        return translate('errors.unreachable', 'Could not reach the server. Try again in a moment.');
    }
    if (name === 'AccountRequiredError' || message === 'account_required' || message === 'Sign in required to use Vaulto AI.') {
        return translate('errors.signInForAI', 'Sign in to use Vaulto AI.');
    }
    // A sync a screen waits for (manual sync, encryption changes) that could not run (SyncService).
    const syncFailure = SYNC_FAILURES.find((entry) => entry.name === name || entry.code === message);
    if (syncFailure) return translate(syncFailure.key, syncFailure.fallback);
    // Enabling, unlocking, changing or turning off encryption (EncryptionContext).
    const encryptionFailure = ENCRYPTION_FAILURES.find((entry) => entry.name === name || entry.code === message);
    if (encryptionFailure) return translate(encryptionFailure.key, encryptionFailure.fallback);
    if (message === 'LLM returned empty response') {
        return translate('errors.aiEmpty', 'The AI sent back nothing. Please try again.');
    }
    const ownStatus = OWN_SERVICE_STATUS.exec(message);
    if (ownStatus) return describeServerStatus(Number(ownStatus[1]));
    // An expired session on any API call (sign-in itself answers 401 for a wrong password).
    const response = (error as any)?.response;
    const url = String((error as any)?.config?.url ?? '');
    if (response?.status === 401 && !/\/auth\//.test(url)) return SESSION_EXPIRED_COPY();
    if (response?.status === 429) return describeServerStatus(429);
    return null;
};

/** A custom provider's refused transcription request (TranscriptionService): "API error: 400 - …". */
const CUSTOM_PROVIDER_REFUSAL = /^API error: (?:400|415|422)\b\s*-?\s*([\s\S]*)$/;

/** The provider's own short reason from its error body (OpenAI style or plain), if any. */
const providerDetail = (body: string): string => {
    let text = body.trim();
    try {
        const parsed = JSON.parse(text);
        const message = parsed?.error?.message ?? parsed?.message ?? parsed?.detail ?? (typeof parsed?.error === 'string' ? parsed.error : '');
        text = typeof message === 'string' ? message.trim() : '';
    } catch {
        // Not JSON: an HTML page says nothing useful; short plain text does.
        if (/^</.test(text)) text = '';
    }
    // Some providers quote the key or a token back: never show anything key-like.
    text = text
        .replace(/\b(?:sk|pk|rk|gsk|xai|key|api[_-]?key)[-_][A-Za-z0-9_\-*.]{6,}/gi, '…')
        .replace(/\bBearer\s+\S+/gi, 'Bearer …')
        .replace(/[A-Za-z0-9_\-]{32,}/g, '…');
    return text.length > 160 ? `${text.slice(0, 157)}…` : text;
};

export const getErrorMessage = (error: unknown, fallback = 'Something went wrong'): string => {
    const known = describeKnownFailure(error);
    if (known) return known;
    if (messageOf(error) === AUDIO_TOO_LONG_FOR_CLOUD) {
        return translate('errors.audioTooLongForCloud', 'This recording is too long for cloud transcription (over 30 minutes or 25 MB). Download the speech model to transcribe it on your phone.');
    }
    if (messageOf(error) === AUDIO_UNREADABLE) {
        return translate('errors.audioUnreadable', 'This file can’t be read as audio, so it can’t be transcribed. The recording is kept; tap Retry to try again.');
    }
    const customRefusal = CUSTOM_PROVIDER_REFUSAL.exec(messageOf(error));
    if (customRefusal) {
        // A custom (own-key) provider refused the request: usually its key, model or
        // address, which only the user can fix. Its own words help them find which.
        const detail = providerDetail(customRefusal[1]);
        const base = translate('errors.customProviderRefused', 'Your AI provider refused the request. Check the API key, model and server address in Settings, then tap Retry.');
        return detail ? `${base} (${detail})` : base;
    }
    if (messageOf(error) === 'transcription_provider_error') {
        return translate('errors.transcriptionProvider', 'Could not transcribe the audio. Please try again.');
    }
    if (/not enough memory for on-device AI/i.test(messageOf(error))) {
        return translate('errors.localAIMemory', 'Not enough memory for AI on this device. Choose a lighter model or cloud AI in Settings.');
    }
    const transport = describeTransportFailure(error);
    if (transport) return transport;

    if (typeof error === 'string') {
        // Check if error matches any specific patterns
        const parsed = parseStringError(error);
        // If parsed is same as error and we have a custom fallback that isn't default, maybe we should return fallback?
        // But parseStringError is designed to clean up the string. If it can't, it returns it.
        // Original logic passed fallback to parseStringError which ignored it.
        return parsed;
    }

    if (error && typeof error === 'object') {
        const maybeError = error as any;

        // generated by axios or similar
        const detail = maybeError?.response?.data?.detail;
        if (typeof detail === 'string' && detail.trim().length > 0) {
            return detail;
        }

        // generated by our AIService or standard Error
        if (typeof maybeError?.message === 'string' && maybeError.message.trim().length > 0) {
            return parseStringError(maybeError.message);
        }
    }

    return fallback;
};

const parseStringError = (msg: string): string => {
    // Check for "API Error: STATUS - JSON" format from AIService
    // Example: "API Error: 401 - { ... }"
    // or just raw JSON

    let jsonPart = msg;
    const jsonStart = msg.indexOf('{');
    const jsonEnd = msg.lastIndexOf('}');

    if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd > jsonStart) {
        jsonPart = msg.substring(jsonStart, jsonEnd + 1);
        try {
            const parsed = JSON.parse(jsonPart);

            // OpenAI Format: { "error": { "message": "...", "type": "...", ... } }
            if (parsed.error && parsed.error.message) {
                // Check for specific OpenAI keywords to make them friendlier
                if (parsed.error.code === 'insufficient_quota' || parsed.error.message.includes('quota')) {
                    return 'You have run out of credits or your trial has expired. Please check your plan.';
                }
                if (parsed.error.code === 'invalid_api_key' || parsed.error.message.includes('API key')) {
                    return 'The provided API Key is invalid. Please check your settings.';
                }
                return parsed.error.message;
            }

            // Common Backend Format: { "detail": "..." } or { "message": "..." }
            if (parsed.detail) return parsed.detail;
            if (parsed.message) return parsed.message;
            if (parsed.error) return parsed.error; // simpler format

        } catch (e) {
            // parsing failed, use original message but maybe clean it up?
            // If it starts with "API Error: ...", we might want to just show "Server Error" + status if we can't parse contents.
            // But for now, let's fall back to returning the full string if we can't parse it, 
            // OR if the user wants "Beautiful errors", maybe we shouldn't show raw JSON.
        }
    }

    // If we have a status code indicator but no clear JSON, clean it up
    if (msg.includes('API Error:')) {
        if (msg.includes('503') || msg.includes('ngrok')) {
            return 'Agent service is temporarily unavailable (Server 503). Your note is safe.';
        }
        // e.g. "API Error: 500 - Internal Server Error"
        return msg.replace('API Error:', 'Server Error').trim();
    }

    // Direct checks for ngrok
    if (msg.includes('ngrok') || msg.includes('limit_exceeded')) {
        return 'Server connection limit exceeded. Please try again later.';
    }

    if (msg.trim().toLowerCase() === 'network error') {
        return 'Cannot reach the server. Check internet connection and try again.';
    }

    if (msg.toLowerCase().includes('timeout') && msg.toLowerCase().includes('exceeded')) {
        return 'Request timed out. Please try again.';
    }

    return msg;
};
