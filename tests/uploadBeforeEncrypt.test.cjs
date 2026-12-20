const test = require('node:test');
const assert = require('node:assert/strict');
const {
    decideUploadBeforeEncrypt,
    startUploadThenSave,
    SAVE_WAIT_FOR_UPLOAD_MS,
    showsTextAtAnswer,
    whenAnswered,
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
    const checks = { onDevice: no, cloudAllowed: yes, offline: no };
    assert.equal(await decideUploadBeforeEncrypt(base, checks), true);
    assert.equal(await decideUploadBeforeEncrypt({ ...base, transcribe: false }, checks), false);
    assert.equal(await decideUploadBeforeEncrypt({ ...base, meeting: true }, checks), false);
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, onDevice: yes }), false);
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, cloudAllowed: no }), false);
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, offline: yes }), false);
    // A check that fails keeps the old, safe order.
    assert.equal(await decideUploadBeforeEncrypt(base, { ...checks, offline: async () => { throw new Error('probe'); } }), false);
});

test('a protected note is never asked about the cloud (its refusal would show)', async () => {
    const asked = [];
    const checks = {
        onDevice: async () => { asked.push('onDevice'); return false; },
        cloudAllowed: async () => { asked.push('consent'); return true; },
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

test('a new note\'s first recording shows its text at the answer, only on the upload-first route', () => {
    const base = { uploadedFirst: true, newNote: true, variantId: 'original', meeting: false };
    assert.equal(showsTextAtAnswer(base), true);
    assert.equal(showsTextAtAnswer({ ...base, uploadedFirst: false }), false, 'stored first: the old order');
    assert.equal(showsTextAtAnswer({ ...base, newNote: false }), false, 'an existing note keeps its order');
    assert.equal(showsTextAtAnswer({ ...base, variantId: 'imp-1' }), false, 'an improved version keeps its order');
    assert.equal(showsTextAtAnswer({ ...base, meeting: true }), false);
});

test('the text goes in at the answer, while the encrypted copy, the note and the queue are still being written', async () => {
    const upload = deferred();
    const copy = deferred();
    const timer = manualTimer();
    const events = [];
    const flow = startUploadThenSave({
        transcribe: (onSent) => { onSent(); return upload.promise; },
        save: () => copy.promise,
        onTranscriptionError: () => ({ success: false, text: '' }),
        timer,
    });
    const shown = whenAnswered(flow.transcription, async (answer) => {
        events.push(`shown:${answer.text}`);
        return { inserted: true };
    });
    // The bookkeeping that used to come first: copy, then note, row, queue.
    const bookkeeping = (async () => {
        await flow.saved;
        events.push('saved');
        events.push('queued');
        return flow.transcription;
    })();
    upload.resolve({ success: true, text: 'And so my fellow Americans' });
    await tick();
    assert.deepEqual(events, ['shown:And so my fellow Americans'], 'shown before the copy is done');
    assert.deepEqual(await shown, { inserted: true });
    copy.resolve('/enc/rec.m4a');
    const answer = await bookkeeping;
    assert.deepEqual(events, ['shown:And so my fellow Americans', 'saved', 'queued']);
    // The flow below still gets the same answer once the queue has it.
    assert.equal(answer.text, 'And so my fellow Americans');
});

test('a failed show is no rejection: the flow puts the text in the old way', async () => {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
        assert.equal(await whenAnswered(Promise.resolve({ text: 'x' }), async () => { throw new Error('editor gone'); }), null);
        assert.equal(await whenAnswered(Promise.reject(new Error('never')), async () => 'shown'), null);
    } finally {
        console.warn = warn;
    }
});
