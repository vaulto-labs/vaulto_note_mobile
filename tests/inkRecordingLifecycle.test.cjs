const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

function loadTs(filename, mocks = {}) {
    const full = path.resolve(__dirname, '..', filename);
    const mod = new Module(full, module);
    mod.filename = full;
    mod.require = (name) => Object.hasOwn(mocks, name) ? mocks[name] : require(name);
    const js = ts.transpileModule(fs.readFileSync(full, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    mod._compile(js, full);
    return mod.exports;
}

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

const capture = loadTs('src/services/temporaryVoiceRecording.ts');

function recorderHarness(audio, onStoppedByItself, deleted = [], player) {
    const slots = [];
    let cursor = 0;
    let effects = [];
    const react = {
        useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
        useState(value) {
            const i = cursor++;
            if (!(i in slots)) slots[i] = value;
            return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
        },
        useCallback(fn, deps) {
            const i = cursor++;
            const previous = slots[i];
            if (!previous || deps.some((dep, n) => dep !== previous.deps[n])) slots[i] = { fn, deps };
            return slots[i].fn;
        },
        useEffect(fn, deps) {
            const i = cursor++;
            const previous = slots[i];
            if (!previous || deps.some((dep, n) => dep !== previous.deps[n])) {
                effects.push(() => {
                    previous?.cleanup?.();
                    slots[i] = { deps, cleanup: fn() };
                });
            }
        },
    };
    const { useInkRecorder, useInkPlayer } = loadTs('src/drawing/useInkAudio.ts', {
        react,
        'react-native': { NativeModules: { AudioConcat: { concatM4a() {} } }, Platform: { OS: 'android' } },
        'expo-file-system/legacy': { deleteAsync: async (uri) => { deleted.push(uri); } },
        '../services/AudioService': { AudioService: audio, MAX_MEETING_DURATION_MS: 1000, MEETING_SEGMENT_MS: 500 },
        '../services/temporaryVoiceRecording': capture,
        '../services/audioPlayback': { Sound: player },
        '../services/openRecording': { openRecording: async (path) => path },
    });
    return {
        render() {
            cursor = 0;
            const result = player ? useInkPlayer() : useInkRecorder({ onStoppedByItself });
            const pending = effects;
            effects = [];
            pending.forEach((effect) => effect());
            return result;
        },
        unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
    };
}

test('a close in the same tick as a tap does not start audio behind the closed drawing', async () => {
    const played = [];
    const player = recorderHarness({}, null, [], {
        createAsync: async () => ({
            sound: { setPositionAsync: async () => {}, playAsync: async () => played.push('play'), unloadAsync: async () => {} },
            status: {},
        }),
    });
    const { playAt, close } = player.render();
    await Promise.all([playAt(0, 'lecture', 3900), close()]);
    assert.deepEqual(played, []);
    assert.equal(player.render().playback, null);
});

test('the last tapped recording wins even if unloading an earlier one takes time', async () => {
    const unloading = deferred();
    const played = [];
    const player = recorderHarness({}, null, [], {
        createAsync: async ({ uri }) => ({
            sound: {
                setPositionAsync: async () => {},
                playAsync: async () => played.push(uri),
                unloadAsync: async () => { if (uri === 'first') await unloading.promise; },
            },
            status: {},
        }),
    });
    const { playAt } = player.render();
    await playAt(0, 'first', 3000);
    const slow = playAt(1, 'second', 6000);
    await playAt(2, 'last', 40);
    unloading.resolve();
    await slow;
    assert.deepEqual(played, ['first', 'last']);
    assert.equal(player.render().playback.rec, 2);
});

test('a lecture waits for an AI microphone closing during native preparation', async () => {
    const preparing = deferred();
    const stopping = deferred();
    const stopEntered = deferred();
    const events = [];
    const ai = new capture.TemporaryVoiceRecording({
        startRecording: async () => { events.push('ai start'); await preparing.promise; },
        stopRecording: async () => { events.push('ai stop'); stopEntered.resolve(); await stopping.promise; return { uri: 'ai.m4a' }; },
        discardTemporaryRecording: async () => { events.push('ai discard'); },
    });
    const harness = recorderHarness({
        requestPermissions: async () => true,
        startRecording: async () => { events.push('lecture start'); },
        cancelRecording: async () => { events.push('lecture cancel'); },
    });
    const starting = ai.start(() => {});
    const closing = ai.discard();
    const lecture = harness.render();
    const lectureStart = lecture.start();
    await Promise.resolve();
    assert.deepEqual(events, ['ai start']);
    preparing.resolve();
    await starting;
    await stopEntered.promise;
    assert.deepEqual(events, ['ai start', 'ai stop']);
    stopping.resolve();
    await closing;
    assert.equal(await lectureStart, true);
    assert.ok(events.indexOf('ai stop') < events.indexOf('lecture start'));
    await lecture.cancel();
    harness.unmount();
});

test('Done callers share the entire stop and storage operation', async () => {
    const { SingleFlight } = loadTs('src/drawing/singleFlight.ts');
    const flight = new SingleFlight();
    const stop = deferred();
    const save = deferred();
    let stops = 0;
    let stored = false;
    const finish = () => flight.run(async () => {
        stops++;
        const recording = await stop.promise;
        assert.equal(recording, 'audio');
        await save.promise;
        stored = true;
    });
    const first = finish();
    assert.equal(finish(), first);
    stop.resolve('audio');
    await Promise.resolve();
    assert.equal(stored, false);
    assert.equal(finish(), first);
    save.resolve();
    await first;
    assert.equal(stored, true);
    assert.equal(stops, 1);
    assert.equal(flight.isRunning, false);
});

test('cancel waits for native start and then releases the recorder once', async () => {
    const start = deferred();
    let cancels = 0;
    const audio = {
        requestPermissions: async () => true,
        startRecording: () => start.promise,
        cancelRecording: async () => { cancels++; },
    };
    const harness = recorderHarness(audio);
    const recorder = harness.render();
    const starting = recorder.start();
    const cancel = recorder.cancel();
    assert.equal(recorder.cancel(), cancel);
    await Promise.resolve();
    assert.equal(cancels, 0);
    start.resolve();
    assert.equal(await starting, true);
    await cancel;
    assert.equal(cancels, 1);
    assert.equal(harness.render().state, 'idle');
    harness.unmount();
});

test('manual stop during timer stop shares the native result', async () => {
    const stop = deferred();
    const stopEntered = deferred();
    let stops = 0;
    const recording = { uri: 'recording.m4a', duration: 1 };
    const notified = [];
    const audio = {
        requestPermissions: async () => true,
        startRecording: async () => {},
        getRecordedMs: () => 1000,
        stopRecording: () => { stops++; stopEntered.resolve(); return stop.promise; },
    };
    let tick;
    const originalInterval = global.setInterval;
    const originalClear = global.clearInterval;
    global.setInterval = (fn) => { tick = fn; return 1; };
    global.clearInterval = () => {};
    try {
        const harness = recorderHarness(audio, (result) => notified.push(result));
        const recorder = harness.render();
        await recorder.start();
        harness.render();
        tick();
        const manual = recorder.stop();
        await stopEntered.promise;
        assert.equal(stops, 1);
        stop.resolve(recording);
        const result = await manual;
        assert.equal(result.uri, recording.uri);
        assert.equal(notified.length, 1);
        assert.equal(notified[0], result);
        harness.unmount();
    } finally {
        global.setInterval = originalInterval;
        global.clearInterval = originalClear;
    }
});

test('closing during automatic stop removes the finished temporary files', async () => {
    const stop = deferred();
    const deleted = [];
    let ms = 500;
    const audio = {
        requestPermissions: async () => true,
        startRecording: async () => {},
        getRecordedMs: () => ms,
        rollSegment: async () => ({ uri: 'a.m4a', restarted: true }),
        concatSegments: async () => 'joined.m4a',
        stopRecording: () => stop.promise,
    };
    let tick;
    const originalInterval = global.setInterval;
    const originalClear = global.clearInterval;
    global.setInterval = (fn) => { tick = fn; return 1; };
    global.clearInterval = () => {};
    try {
        const harness = recorderHarness(audio, undefined, deleted);
        const recorder = harness.render();
        await recorder.start();
        harness.render();
        tick();
        await Promise.resolve();
        ms = 1000;
        tick();
        const cancel = recorder.cancel();
        stop.resolve({ uri: 'b.m4a' });
        await cancel;
        assert.deepEqual(deleted, ['joined.m4a', 'a.m4a', 'b.m4a']);
        harness.unmount();
    } finally {
        global.setInterval = originalInterval;
        global.clearInterval = originalClear;
    }
});
