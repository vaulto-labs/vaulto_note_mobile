// The production transfer and retry code against a fake of expo-file-system's
// native tasks. What the native side really does on a dead connection (a promise
// that never settles) is taken from its source and a device log, not run here.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');

const load = (file, imports = {}) => {
    const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)((name) => {
        assert.ok(name in imports, `Unexpected import ${name}`);
        return imports[name];
    }, module, module.exports);
    return module.exports;
};

function native() {
    const files = new Set();
    const tasks = [];
    const make = (kind) => (url, file, options, onProgress) => {
        const task = { kind, url, file, options, cancelled: 0 };
        task.promise = new Promise((resolve, reject) => { task.resolve = resolve; task.reject = reject; });
        task.progress = (done, total) => onProgress(kind === 'download'
            ? { totalBytesWritten: done, totalBytesExpectedToWrite: total }
            : { totalBytesSent: done, totalBytesExpectedToSend: total });
        task.start = () => { if (kind === 'download') files.add(file); return task.promise; };
        task.downloadAsync = task.start;
        task.uploadAsync = task.start;
        task.cancelAsync = async () => { task.cancelled += 1; };
        tasks.push(task);
        return task;
    };
    const transfer = load('src/services/audioTransfer.ts', { 'expo-file-system/legacy': {
        createDownloadResumable: make('download'),
        createUploadTask: make('upload'),
        deleteAsync: async (uri) => { files.delete(uri); },
    } });
    return { ...transfer, files, tasks };
}
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
/** Minutes pass, 5 s at a time, with the promises of each step run. */
const pass = async (t, ms) => { for (let at = 0; at < ms; at += 5000) { t.mock.timers.tick(5000); await settle(); } };
const outcome = (promise) => { const o = { state: 'pending' }; promise.then((value) => Object.assign(o, { state: 'done', value }), (error) => Object.assign(o, { state: 'failed', error })); return o; };

for (const kind of ['download', 'upload']) {
    const begin = (n) => (kind === 'download' ? n.downloadAudio('https://s/x', 'cache/a.bin') : n.uploadAudio('https://s/x', 'cache/a.bin', { A: 'b' }));

    test(`${kind}: a transfer that never answers is cancelled and fails`, async (t) => {
        t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
        const n = native();
        n.files.add('cache/a.bin');
        const o = outcome(begin(n));
        await settle();
        n.tasks[0].progress(500, 1000);
        await pass(t, 80_000);
        assert.equal(o.state, 'pending');
        await pass(t, 20_000);
        assert.equal(o.state, 'failed');
        assert.ok(o.error instanceof n.AudioTransferError);
        assert.equal(o.error.sentAll, false);
        assert.equal(n.tasks[0].cancelled, 1, 'the native request is really stopped');
        assert.equal(n.files.has('cache/a.bin'), kind === 'upload', 'the partial download is gone; the file to upload is the caller\'s');
    });

    test(`${kind}: a slow one that keeps moving is never cut off`, async (t) => {
        t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
        const n = native();
        const o = outcome(begin(n));
        await settle();
        for (let i = 1; i <= 60; i += 1) { n.tasks[0].progress(i * 1024, 60 * 1024); await pass(t, 60_000); }
        assert.equal(o.state, 'pending', 'an hour at 17 bytes a second');
        assert.equal(n.tasks[0].cancelled, 0);
        n.tasks[0].resolve({ status: 200 });
        await settle();
        assert.equal(o.value.status, 200);
    });

    test(`${kind}: sign-out stops it at once; an answer after that changes nothing`, async (t) => {
        t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
        const n = native();
        const o = outcome(begin(n));
        await settle();
        n.cancelAudioTransfers();
        await settle();
        assert.equal(o.state, 'failed');
        if (kind === 'download') n.files.add('cache/a.bin'); // the native side was still writing
        n.tasks[0].resolve({ status: 200 });
        await settle();
        assert.equal(o.state, 'failed');
        if (kind === 'download') assert.equal(n.files.has('cache/a.bin'), false, 'what it wrote late is removed');
    });
}

test('an upload that sent every byte and then went quiet says so', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    const n = native();
    const o = outcome(n.uploadAudio('https://s/x', 'cache/a.bin', {}));
    await settle();
    n.tasks[0].progress(1000, 1000);
    await pass(t, 100_000);
    assert.equal(o.error.sentAll, true);
});

test('time the app spent frozen in the background is not silence', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const n = native();
    const o = outcome(n.downloadAudio('https://s/x', 'cache/a.bin'));
    await settle();
    // Frozen for ten minutes: the clock moved, the timers did not.
    t.mock.timers.setTime(Date.now() + 600_000);
    await settle();
    assert.equal(o.state, 'pending');
});

const MIN = 60_000;
test('a recording that fails waits longer each time; the others and a new recording do not wait', () => {
    const plan = new (load('src/utils/audioRetryPlan.ts').AudioRetryPlan)();
    let now = 0;
    const pauses = [];
    for (let i = 0; i < 7; i += 1) {
        plan.passStarted();
        assert.equal(plan.failed('a', 'v1', false, now), false);
        const at = plan.nextAt(now);
        pauses.push((at - now) / MIN);
        assert.equal(plan.waits('a', 'v1', at - 1), true);
        assert.equal(plan.waits('a', 'v1', at), false);
        now = at;
    }
    assert.deepEqual(pauses, [1, 2, 4, 8, 16, 30, 30]);
    plan.failed('a', 'v1', false, now);
    assert.equal(plan.waits('b', 'v1', now), false);
    assert.equal(plan.waits('a', 'v2', now), false);
    plan.succeeded('a');
    assert.equal(plan.waits('a', 'v1', now), false);
});

test('two transport failures in a row end the pass; one stuck recording does not', () => {
    const plan = new (load('src/utils/audioRetryPlan.ts').AudioRetryPlan)();
    plan.passStarted();
    assert.equal(plan.failed('a', '', true, 0), false);
    plan.succeeded('b');
    assert.equal(plan.failed('c', '', true, 0), false);
    assert.equal(plan.paused(1), false);
    assert.equal(plan.failed('d', '', true, 0), true);
    assert.equal(plan.paused(29_999), true);
    assert.equal(plan.paused(30_000), false);
    plan.reset();
    assert.equal(plan.paused(1), false);
    assert.equal(plan.nextAt(1), null);
});
