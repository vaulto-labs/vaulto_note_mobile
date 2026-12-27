/**
 * A recording the server refused for its audio (not readable as audio, empty,
 * a format it does not take): the same answer every time, so it is not sent
 * again on its own (background or note open); Retry in the note still sends
 * it. Transient failures (network, 5xx, 429, timeouts) go again as before.
 *
 * Build first: see "test:pending-retry" in package.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const build = '../.test-build/pendingRetry';
const { AUDIO_UNREADABLE, CUSTOM_PROVIDER_REFUSED, isAudioRejected } = require(`${build}/audioRejected.js`);
const { classifyAttempt, isBackgroundRetryable, retriedOnNoteOpen } = require(`${build}/pendingRetryPlan.js`);
const { recordingFailureFor, recordingStatusOf, isRecordingFailure } = require(`${build}/recordingStatus.js`);

const failed = (patch) => ({ success: false, text: '', ...patch });

test('the gateway refusing the audio itself is permanent', () => {
    // audio_probe: empty or undecodable file, a size that cannot match the length (422 + code).
    assert.equal(isAudioRejected(failed({ httpStatus: 422, errorCode: 'invalid_audio', error: 'Transcription request failed (422)' })), true);
    assert.equal(isAudioRejected(failed({ httpStatus: 422, errorCode: 'audio_duration_mismatch', error: 'Transcription request failed (422)' })), true);
    assert.equal(isAudioRejected(failed({ error: AUDIO_UNREADABLE, httpStatus: 422 })), true);
    // A bad request or a format the provider does not take, from our gateway.
    assert.equal(isAudioRejected(failed({ httpStatus: 400, error: 'Transcription request failed (400)' })), true);
    assert.equal(isAudioRejected(failed({ httpStatus: 415, error: 'Transcription request failed (415)' })), true);
    // An empty file on the phone: nothing to send, ever.
    assert.equal(isAudioRejected(failed({ error: AUDIO_UNREADABLE, errorCode: 'audio_empty' })), true);
});

test('a custom (own-key) provider refusing the request is a plain failure, not rejected', () => {
    // Usually a wrong key, model or address: the user fixes Settings and retries;
    // opening the note tries it again (failure 'error').
    for (const status of [400, 415, 422]) {
        assert.equal(isAudioRejected(failed({ error: `API error: ${status} - {"error":{"message":"Invalid model"}}`, errorCode: CUSTOM_PROVIDER_REFUSED })), false, `${status}`);
        // Also without the code (an older or thrown result) and even with a status.
        assert.equal(isAudioRejected(failed({ error: `API error: ${status} - bad request` })), false, `${status} plain`);
        assert.equal(isAudioRejected(failed({ error: `API error: ${status} - x`, httpStatus: status, errorCode: CUSTOM_PROVIDER_REFUSED })), false, `${status} status`);
    }
    const base = { offline: false, networkError: false, limitOrAuth: false, modelRequired: false };
    assert.equal(recordingFailureFor({ ...base, rejected: isAudioRejected(failed({ error: 'API error: 400 - x', errorCode: CUSTOM_PROVIDER_REFUSED })) }), 'error');
    assert.equal(retriedOnNoteOpen({ failure: 'error', transcriptKept: false, recordingHasText: false }), true);
});

test('transient failures, limits and the other refusals are not', () => {
    for (const status of [500, 502, 503, 504, 408, 429, 409, 412]) {
        assert.equal(isAudioRejected(failed({ httpStatus: status, error: `Transcription request failed (${status})` })), false, `${status}`);
    }
    assert.equal(isAudioRejected(failed({ error: 'API error: 503 - busy' })), false);
    assert.equal(isAudioRejected(failed({ error: 'Network request failed', errorKind: 'network' })), false);
    assert.equal(isAudioRejected(failed({ error: 'Transcription request timed out. Please try again.' })), false);
    // A 400-ish status that came with a network failure is still a network failure.
    assert.equal(isAudioRejected(failed({ httpStatus: 400, errorKind: 'network' })), false);
    assert.equal(isAudioRejected(failed({ error: 'Cloud AI is off', errorKind: 'cloudOff' })), false);
    // Limits and sign-in have their own kind ('limit'); too long has 'model'.
    assert.equal(isAudioRejected(failed({ httpStatus: 401 })), false);
    assert.equal(isAudioRejected(failed({ httpStatus: 403, error: 'Usage limit reached' })), false);
    assert.equal(isAudioRejected(failed({ httpStatus: 413, error: 'audio_too_long_for_cloud' })), false);
    // A missing file (still downloading from another device) may be there later.
    assert.equal(isAudioRejected(failed({ error: 'Audio file not found or empty' })), false);
    assert.equal(isAudioRejected({ success: true, text: 'hi', httpStatus: 400 }), false);
    assert.equal(isAudioRejected(null), false);
});

test('a refused file is remembered as rejected, shown as failed with Retry', () => {
    const base = { offline: false, networkError: false, limitOrAuth: false, modelRequired: false };
    assert.equal(recordingFailureFor({ ...base, rejected: true }), 'rejected');
    assert.equal(recordingFailureFor(base), 'error');
    // The other kinds keep their meaning.
    assert.equal(recordingFailureFor({ ...base, rejected: true, modelRequired: true }), 'model');
    assert.equal(recordingFailureFor({ ...base, rejected: true, cloudOff: true }), 'consent');
    assert.equal(isRecordingFailure('rejected'), true);
    const env = { activeRecordingIds: new Set(), offline: false, canTranscribeOnDevice: false };
    assert.equal(recordingStatusOf({ noteId: 'n', recordingId: 'r', failure: 'rejected' }, env), 'failed');
    // Offline does not make it "waiting for network": the network is not what it waits for.
    assert.equal(recordingStatusOf({ noteId: 'n', recordingId: 'r', failure: 'rejected' }, { ...env, offline: true }), 'failed');
    assert.equal(recordingStatusOf({ noteId: 'n', recordingId: 'r', failure: 'rejected' }, { ...env, activeRecordingIds: new Set(['r']) }), 'transcribing');
});

test('the background never sends a rejected recording; a background refusal marks it so', () => {
    assert.equal(isBackgroundRetryable({ noteId: 'n', recordingId: 'r', variantId: 'original', failure: 'rejected' }), false);
    assert.deepEqual(
        classifyAttempt({ success: false, networkError: false, offline: false, limitOrAuth: false, rejected: true }),
        { kind: 'failed', failure: 'rejected', stopPass: false },
    );
    // A server error stays 'error' (left for the note, which tries again when opened).
    assert.deepEqual(
        classifyAttempt({ success: false, networkError: false, offline: false, limitOrAuth: false }),
        { kind: 'failed', failure: 'error', stopPass: false },
    );
    // A network failure still waits for the network.
    assert.equal(classifyAttempt({ success: false, networkError: true, offline: false, limitOrAuth: false, rejected: false }).kind, 'later');
});

test('opening the note retries everything but a rejected recording', () => {
    const entry = (failure, patch = {}) => ({ failure, transcriptKept: false, recordingHasText: false, ...patch });
    for (const failure of [undefined, 'offline', 'network', 'limit', 'error', 'model', 'consent', 'awaitingNote']) {
        assert.equal(retriedOnNoteOpen(entry(failure)), true, String(failure));
    }
    assert.equal(retriedOnNoteOpen(entry('rejected')), false);
    // Words already got (kept for the note, or in the recording) still go in / leave the queue.
    assert.equal(retriedOnNoteOpen(entry('rejected', { transcriptKept: true })), true);
    assert.equal(retriedOnNoteOpen(entry('rejected', { recordingHasText: true })), true);
});
