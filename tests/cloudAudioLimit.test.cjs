/**
 * A shared file over the cloud's 25 MB / 30 minutes (the gateway answers 413):
 * known before the upload when the size or length says so, recognised after,
 * and never treated as something to send again.
 *
 * Build first: see "test:pending-retry" in package.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const build = '../.test-build/pendingRetry';
const {
    AUDIO_TOO_LONG_FOR_CLOUD,
    CLOUD_TRANSCRIBE_MAX_BYTES,
    CLOUD_TRANSCRIBE_MAX_SECONDS,
    exceedsCloudAudioLimit,
    isTooLongForCloud,
} = require(`${build}/cloudAudioLimit.js`);
const { classifyAttempt, isBackgroundRetryable } = require(`${build}/pendingRetryPlan.js`);
const { recordingFailureFor } = require(`${build}/recordingStatus.js`);

test('the limits match the gateway (25 MiB, 30 minutes)', () => {
    assert.equal(CLOUD_TRANSCRIBE_MAX_BYTES, 25 * 1024 * 1024);
    assert.equal(CLOUD_TRANSCRIBE_MAX_SECONDS, 1800);
});

test('a file bigger than 25 MB is not uploaded', () => {
    assert.equal(exceedsCloudAudioLimit({ sizeBytes: CLOUD_TRANSCRIBE_MAX_BYTES + 1 }), true);
    assert.equal(exceedsCloudAudioLimit({ sizeBytes: CLOUD_TRANSCRIBE_MAX_BYTES }), false);
    assert.equal(exceedsCloudAudioLimit({ sizeBytes: 4_800_000, durationSeconds: 300 }), false);
});

test('only a clearly longer recording is kept from the upload: the server measures itself', () => {
    assert.equal(exceedsCloudAudioLimit({ durationSeconds: 45 * 60 }), true);
    assert.equal(exceedsCloudAudioLimit({ durationSeconds: 1800 }), false);
    // A few seconds over by the phone's count still go; a 413 then is handled.
    assert.equal(exceedsCloudAudioLimit({ durationSeconds: 1805 }), false);
});

test('unknown size and length never block an upload', () => {
    assert.equal(exceedsCloudAudioLimit({}), false);
    assert.equal(exceedsCloudAudioLimit({ sizeBytes: 0, durationSeconds: 0 }), false);
    assert.equal(exceedsCloudAudioLimit({ sizeBytes: Number.NaN, durationSeconds: Infinity }), false);
    assert.equal(exceedsCloudAudioLimit({ sizeBytes: null, durationSeconds: null }), false);
});

test('the 413 of our server, our own error and a custom provider\'s 413 are "too long"', () => {
    assert.equal(isTooLongForCloud({ httpStatus: 413, error: 'Transcription request failed (413)' }), true);
    assert.equal(isTooLongForCloud({ error: AUDIO_TOO_LONG_FOR_CLOUD }), true);
    assert.equal(isTooLongForCloud({ error: 'API error: 413 - Maximum content size limit exceeded' }), true);
    assert.equal(isTooLongForCloud({ httpStatus: 403, error: 'Usage limit reached' }), false);
    assert.equal(isTooLongForCloud({ error: 'API error: 4130' }), false);
    assert.equal(isTooLongForCloud({ error: 'Network request failed' }), false);
    assert.equal(isTooLongForCloud(null), false);
});

test('a recording too long for the cloud waits for the model, never retried on its own', () => {
    const failure = recordingFailureFor({ offline: false, networkError: false, limitOrAuth: false, modelRequired: true });
    assert.equal(failure, 'model');
    assert.equal(isBackgroundRetryable({ noteId: 'n', recordingId: 'r', failure }), false);
    // Even classified as a plain failure (an older build), it is left for the person.
    const outcome = classifyAttempt({ success: false, networkError: false, offline: false, limitOrAuth: false });
    assert.equal(outcome.kind, 'failed');
});
