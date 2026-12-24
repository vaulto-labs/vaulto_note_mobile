const test = require('node:test');
const assert = require('node:assert/strict');
const {
    AUDIO_MAX_BYTES,
    JS_AUDIO_MAX_BYTES,
    AudioTooLargeError,
    audioSizeLimit,
    checkAudioSize,
    isAudioTooLarge,
    isOutOfMemory,
    storedAudioBytes,
    megabytes,
} = require('../.test-build/audioSize/audioSizeLimit.js');

const MB = 1024 * 1024;

test('the WAV of the report (28.8 MB) is taken natively and refused in words without the native module', () => {
    const wav = 28_800_044;
    assert.doesNotThrow(() => checkAudioSize(wav, true));
    assert.throws(() => checkAudioSize(wav, false), (error) => {
        assert.ok(error instanceof AudioTooLargeError);
        assert.ok(isAudioTooLarge(error));
        assert.equal(error.sizeBytes, wav);
        assert.equal(error.limitBytes, JS_AUDIO_MAX_BYTES);
        return true;
    });
    // 7.6 MB worked in JS on the same phone.
    assert.doesNotThrow(() => checkAudioSize(7_600_044, false));
});

test('a 100 MB file is taken natively; the native cap is for storage', () => {
    assert.doesNotThrow(() => checkAudioSize(100 * MB, true));
    assert.equal(audioSizeLimit(true), AUDIO_MAX_BYTES);
    assert.throws(() => checkAudioSize(AUDIO_MAX_BYTES + 1, true), AudioTooLargeError);
    assert.doesNotThrow(() => checkAudioSize(AUDIO_MAX_BYTES, true));
});

test('an unknown size is let through (the save itself is the check)', () => {
    for (const size of [undefined, null, 0, NaN, Infinity]) assert.doesNotThrow(() => checkAudioSize(size, false));
});

test('the code survives the bridge: told apart by code or message', () => {
    assert.ok(isAudioTooLarge({ code: 'audio_too_large' }));
    assert.ok(isAudioTooLarge(new Error('audio_too_large')));
    assert.ok(!isAudioTooLarge(new Error('Invalid ciphertext')));
    assert.ok(!isAudioTooLarge(null));
});

test('the Java OutOfMemoryError of the report is recognised, other errors are not', () => {
    const report = "Call to function 'ExponentFileSystem.writeAsStringAsync' has been rejected.\n→ Caused by: java.lang.OutOfMemoryError: Failed to allocate a 153600376 byte allocation with 25165824 free bytes";
    assert.ok(isOutOfMemory(new Error(report)));
    assert.ok(isOutOfMemory('Out of memory'));
    assert.ok(!isOutOfMemory(new Error('Network request failed')));
    assert.ok(!isOutOfMemory(undefined));
});

test('the audio inside a stored file is estimated from its length', () => {
    // `v3m.` + 24 hex + '.' + hex(GCM(base64)) : what encrypt() writes.
    for (const size of [1, 2, 3, 1000, 28_800_044]) {
        const base64 = Math.ceil(size / 3) * 4;
        const stored = 4 + 24 + 1 + 2 * (base64 + 16);
        const estimate = storedAudioBytes(stored);
        assert.ok(Math.abs(estimate - size) <= 2, `${size}: ${estimate}`);
    }
    assert.equal(storedAudioBytes(0), 0);
});

test('megabytes for the message', () => {
    assert.equal(megabytes(28_800_044), 27);
    assert.equal(megabytes(300 * MB), 300);
    assert.equal(megabytes(10), 1);
});

const { AUDIO_SYNC_MAX_BYTES, VAE1_OVERHEAD_BYTES, storedAudioUploadBytes, audioSyncLimitFrom } = require('../.test-build/audioSize/audioSizeLimit.js');

test('upload size from the stored file alone: the files of the 24.12 report', () => {
    // 100 MB WAV (104 864 044 bytes) was stored as 279 637 517 bytes of v3m text.
    assert.equal(storedAudioUploadBytes(279_637_517, 'v3m.', false), 104_864_044);
    assert.equal(storedAudioUploadBytes(279_637_517, 'v3m.', true), 104_864_044 + 32);
    assert.ok(storedAudioUploadBytes(279_637_517, 'v3m.', true) > AUDIO_SYNC_MAX_BYTES);
    // 28.8 MB WAV: the server stored 28 800 076 bytes (VAE1 = audio + 32). One
    // byte of base64 padding is not told from the length: the least it can be.
    const known = storedAudioUploadBytes(76_800_181, 'v3m.', true);
    assert.ok(known <= 28_800_076 && known >= 28_800_076 - 2, String(known));
    assert.equal(VAE1_OVERHEAD_BYTES, 32);
});

test('upload size is never above the real one (base64 padding hides up to 2 bytes)', () => {
    for (const audio of [1, 2, 3, 4, 5, 1000, 1001, 1002, 64 * MB - 1, 64 * MB, 64 * MB + 1]) {
        const base64 = Math.ceil(audio / 3) * 4;
        for (const prefix of ['v3m.', 'v3d.', 'v3.']) {
            const stored = prefix.length + 24 + 1 + (base64 + 16) * 2;
            const known = storedAudioUploadBytes(stored, prefix, false);
            assert.ok(known <= audio && known >= audio - 2, `${prefix} ${audio}: ${known}`);
        }
    }
});

test('no upload size for other formats or damaged lengths', () => {
    assert.equal(storedAudioUploadBytes(1000, 'v2d.', false), null);
    assert.equal(storedAudioUploadBytes(1000, 'RIFF', false), null);
    assert.equal(storedAudioUploadBytes(30, 'v3m.', false), null);
    assert.equal(storedAudioUploadBytes(279_637_518, 'v3m.', false), null);
    assert.equal(storedAudioUploadBytes(NaN, 'v3m.', false), null);
});

test('the server limit from upload-url and from a 413', () => {
    assert.equal(AUDIO_SYNC_MAX_BYTES, 64 * MB);
    assert.equal(audioSyncLimitFrom(67_108_864), 67_108_864);
    assert.equal(audioSyncLimitFrom('Uploaded audio exceeds the 67108864 byte limit.'), 67_108_864);
    assert.equal(audioSyncLimitFrom('Audio exceeds the 1000 byte limit.'), 1000);
    for (const value of [undefined, null, 0, -1, NaN, 'Note not found', {}]) assert.equal(audioSyncLimitFrom(value), null);
});
