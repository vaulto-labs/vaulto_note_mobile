/**
 * What the Vaulto server takes in one transcription request: at most 25 MB and
 * 30 minutes of audio (the gateway's TRANSCRIBE_MAX_UPLOAD_MB and
 * TRANSCRIBE_MAX_SECONDS); anything more is refused with 413. A long shared
 * file goes to the phone's speech model instead, or the person is told why and
 * offered the model. Never retried in the cloud: the answer would be the same.
 */

export const CLOUD_TRANSCRIBE_MAX_BYTES = 25 * 1024 * 1024;
export const CLOUD_TRANSCRIBE_MAX_SECONDS = 30 * 60;
/**
 * The server measures the length itself (header and decoded samples); the
 * phone's figure may be off by a little, so only a clearly longer recording
 * is kept from the upload. One just over still goes and its 413 is handled.
 */
const DURATION_MARGIN_SECONDS = 15;

/** The error of a transcription the cloud cannot take in one request. */
export const AUDIO_TOO_LONG_FOR_CLOUD = 'audio_too_long_for_cloud';

/** Known before the upload to be refused: bigger than 25 MB or clearly longer than 30 minutes. */
export const exceedsCloudAudioLimit = (audio: { sizeBytes?: number | null; durationSeconds?: number | null }): boolean => {
    const { sizeBytes, durationSeconds } = audio;
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > CLOUD_TRANSCRIBE_MAX_BYTES) return true;
    return typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)
        && durationSeconds > CLOUD_TRANSCRIBE_MAX_SECONDS + DURATION_MARGIN_SECONDS;
};

/**
 * A failed transcription the cloud refused for its size or length: our error,
 * the 413 of our server, or "API error: 413 - …" of a custom provider.
 */
export const isTooLongForCloud = (result: { httpStatus?: number; error?: string } | null | undefined): boolean => {
    if (!result) return false;
    if (result.error === AUDIO_TOO_LONG_FOR_CLOUD || result.httpStatus === 413) return true;
    return /^API error: 413\b/.test(result.error || '');
};
