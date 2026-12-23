/**
 * A transcription the server refused for the audio itself: the gateway could
 * not read it as audio (422 `invalid_audio`: an empty or undecodable file;
 * `audio_duration_mismatch`), a bad request or a format the provider does not
 * take (400, 415, 422 from our gateway), or an empty file on the phone. The same file gets the
 * same answer every time, so it is never sent again on its own (the background
 * or opening the note): it waits as 'rejected' with Retry in the note.
 *
 * Not here: network failures, timeouts, 429 and 5xx (they go again as
 * before), limits and sign-in (401/402/403: 'limit'), a file too long for the
 * cloud (413: 'model', utils/cloudAudioLimit), and a custom (own-key)
 * provider's 400/415/422: that is usually a wrong key, model or address in
 * Settings, which the user fixes and retries, not the audio itself
 * ('error', CUSTOM_PROVIDER_REFUSED). Pure: tested under node.
 */

/** The error of a recording the server (or the phone, for an empty file) cannot read as audio. */
export const AUDIO_UNREADABLE = 'audio_unreadable';

/** The errorCode of a custom provider's 400/415/422: the request was refused, not (known to be) the audio. */
export const CUSTOM_PROVIDER_REFUSED = 'custom_provider_refused';

/** The gateway's codes (audio_probe) for audio it will never take; 'audio_empty' is the phone's own. */
const UNREADABLE_CODES: ReadonlySet<string> = new Set(['invalid_audio', 'audio_duration_mismatch', 'audio_empty']);

/** The request itself is refused: sending the same file again changes nothing. */
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 415, 422]);

type FailedTranscription = {
    success?: boolean;
    error?: string;
    httpStatus?: number;
    errorCode?: string;
    errorKind?: string;
};

/** Whether this failed transcription would fail the same way if sent again. */
export const isAudioRejected = (result: FailedTranscription | null | undefined): boolean => {
    if (!result || result.success) return false;
    // Nothing reached the server, or cloud AI is off: not about the audio.
    if (result.errorKind === 'network' || result.errorKind === 'cloudOff') return false;
    // A custom provider ("API error: 400 - …"): a key, model or address to fix, not the audio.
    if (result.errorCode === CUSTOM_PROVIDER_REFUSED || /^API error: \d{3}\b/.test(result.error || '')) return false;
    if (result.error === AUDIO_UNREADABLE) return true;
    if (result.errorCode && UNREADABLE_CODES.has(result.errorCode)) return true;
    // Our gateway's bad request or a format its provider does not take.
    return typeof result.httpStatus === 'number' && REFUSED_STATUSES.has(result.httpStatus);
};
