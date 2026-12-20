const test = require('node:test');
const assert = require('node:assert/strict');
const {
    decideUploadBeforeEncrypt,
    startUploadThenSave,
    SAVE_WAIT_FOR_UPLOAD_MS,
} = require('../.test-build/pendingRetry/uploadBeforeEncrypt.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A promise settled from outside. */
const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

/** A timer run by hand. */
const manualTimer = () => {
    const timers = new Map();
    let next = 1;
    return {
        set: (run, ms) => { const id = next++; timers.set(id, { run, ms }); return id; },
        clear: (id) => { timers.delete(id); },
        fire: () => { for (const [id, t] of [...timers]) { timers.delete(id); t.run(); } },
        pending: () => [...timers.values()].map((t) => t.ms),
    };
};

const yes = async () => true;
const no = async () => false;

test('uploads first only for cloud text that asks nothing on the way', async () => {
    const base = { transcribe: true, meeting: false, protectedNote: false };
    const checks = { onDevice: no, consentWithoutPrompt: yes, offline: no };
    assert.equal(await decideUploadBeforeEncrypt(base, checks), true);
    assert.equal(await decideUploadBeforeEncrypt({ ...base, transcribe: false }, checks), false);
    assert.equal(await decideUploadBeforeEncrypt({ ...base, meeting: true }, checks), false);
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, onDevice: yes }), false);
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, consentWithoutPrompt: no }), false);
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, offline: yes }), false);
    // A check that fails keeps the old, safe order.
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, offline: async () => { throw new Error('probe'); } }), false);
});

test('a protected note is never asked about the cloud (its refusal would show)', async () => {
    const asked = [];
    const checks = {
        onDevice: async () => { asked.push('onDevice'); return false; },
        consentWithoutPrompt: async () => { asked.push('consent'); return true; },
        offline: async () => { asked.push('offline'); return false; },
    };
    assert.equal(await decideUploadBeforeEncrypt({ transcribe: true, meeting: false, protectedNote: true }, checks), false);
    assert.deepEqual(asked, []);
    // On the phone: consent is not looked at either.
    assert.equal(await decideUploadBeforeEncrypt({ transcribe: true, meeting: false, protectedNote: false }, { ...checks, onDevice: async () => { asked.push('onDevice'); return true; } }), false);
    assert.deepEqual(asked, ['onDevice']);
});

test('the encrypted copy starts only once the request has gone', async () => {
    const order = [];
    const timer = manualTimer();
    const answer = deferred();
    let sent;
    const run = startUploadThenSave({
        transcribe: (onSent) => { order.push('transcribe'); sent = onSent; return answer.promise; },
        save: async () => { order.push('save'); return 'file:///audio/a.m4a'; },
        onTranscriptionError: () => ({ success: false }),
        timer,
    });
    await tick();
    assert.deepEqual(order, ['transcribe'], 'not encrypting while the request is being prepared');
    assert.deepEqual(timer.pending(), [SAVE_WAIT_FOR_UPLOAD_MS]);
    sent();
    sent(); // a second request (a refreshed sign-in) starts nothing more
    assert.equal(await run.saved, 'file:///audio/a.m4a');
    assert.deepEqual(order, ['transcribe', 'save']);
    assert.deepEqual(timer.pending(), [], 'the fallback timer is cleared');
    answer.resolve({ success: true, text: 'hi' });
    assert.deepEqual(await run.transcription, { success: true, text: 'hi' });
    assert.deepEqual(await run.settled, { saved: true });
});

test('never sent (another route, an early refusal): stored once the transcription is over', async () => {
    const order = [];
    const timer = manualTimer();
    const run = startUploadThenSave({
        transcribe: async () => { order.push('transcribe'); return { success: false, error: 'limit' }; },
        save: async () => { order.push('save'); return 'saved'; },
        onTranscriptionError: () => ({ success: false }),
        timer,
    });
    assert.equal(await run.saved, 'saved');
    assert.deepEqual(order, ['transcribe', 'save']);
    assert.deepEqual(await run.transcription, { success: false, error: 'limit' });
});

test('a request that hangs before going out holds the copy back only so long', async () => {
    const timer = manualTimer();
    let saves = 0;
    const answer = deferred();
    const run = startUploadThenSave({
        transcribe: () => answer.promise,
        save: async () => { saves += 1; return 'saved'; },
        onTranscriptionError: () => ({ success: false }),
        timer,
    });
    await tick();
    assert.equal(saves, 0);
    timer.fire();
    assert.equal(await run.saved, 'saved');
    answer.resolve({ success: true, text: 'late' });
    await run.settled;
    assert.equal(saves, 1, 'saved once');
});

test('the real fallback timer starts the copy by itself', async () => {
    const run = startUploadThenSave({
        transcribe: () => new Promise(() => {}),
        save: async () => 'saved',
        onTranscriptionError: () => ({ success: false }),
        maxWaitMs: 5,
    });
    assert.equal(await run.saved, 'saved');
});

test('a transcription that throws becomes a result, and the copy is still made', async () => {
    const thrown = startUploadThenSave({
        transcribe: () => { throw new Error('sync'); },
        save: async () => 'saved',
        onTranscriptionError: (error) => ({ success: false, error: error.message }),
        timer: manualTimer(),
    });
    assert.deepEqual(await thrown.transcription, { success: false, error: 'sync' });
    assert.equal(await thrown.saved, 'saved');
    const rejected = startUploadThenSave({
        transcribe: async () => { throw new Error('async'); },
        save: async () => 'saved',
        onTranscriptionError: (error) => ({ success: false, error: error.message }),
        timer: manualTimer(),
    });
    assert.deepEqual(await rejected.transcription, { success: false, error: 'async' });
    assert.deepEqual(await rejected.settled, { saved: true });
});

test('settled waits for both; a failed copy keeps the plain file (all that is left)', async () => {
    const answer = deferred();
    const save = deferred();
    let sent;
    const run = startUploadThenSave({
        transcribe: (onSent) => { sent = onSent; return answer.promise; },
        save: () => save.promise,
        onTranscriptionError: () => ({ success: false }),
        timer: manualTimer(),
    });
    let settled = null;
    run.settled.then((value) => { settled = value; });
    sent();
    save.reject(new Error('disk full'));
    await assert.rejects(run.saved, /disk full/);
    await tick();
    assert.equal(settled, null, 'the upload is still going: not settled');
    answer.resolve({ success: true, text: 'x' });
    assert.deepEqual(await run.settled, { saved: false });
});

test('a failed copy is no unhandled rejection while nobody awaits it yet', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
        const run = startUploadThenSave({
            transcribe: async (onSent) => { onSent(); return { success: true }; },
            save: async () => { throw new Error('nope'); },
            onTranscriptionError: () => ({ success: false }),
            timer: manualTimer(),
        });
        await run.settled;
        await tick();
        assert.deepEqual(unhandled, []);
        await assert.rejects(run.saved, /nope/);
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});
