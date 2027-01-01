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
    mod.require = (name) => {
        if (Object.hasOwn(mocks, name)) return mocks[name];
        throw new Error('Unexpected dependency: ' + name);
    };
    const js = ts.transpileModule(fs.readFileSync(full, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    mod._compile(js, full);
    return mod.exports;
}

const recovery = loadTs('src/utils/recordingRecovery.ts');
const clock = loadTs('src/utils/recordingClock.ts');
const background = loadTs('src/utils/backgroundRecording.ts');

function audioHarness({ os = 'android', nativeCrypto = true, stopError = false, prepareError = false,
    remuxError = false, splitError = false, joinError = false, duration = 600000 } = {}) {
    const events = [];
    const files = new Set();
    const recorders = [];
    class Recorder {
        constructor(options) {
            this.options = options;
            this.uri = 'file:///cache/Audio/recording-test' + (recorders.length || '') + (options.extension || '.m4a');
            this.isRecording = false;
            recorders.push(this);
        }
        async prepareToRecordAsync() {
            events.push('prepare');
            if (prepareError || micBusy) throw new Error('prepare failed');
            files.add(this.uri);
        }
        record() { events.push('record'); this.isRecording = true; }
        pause() { this.isRecording = false; }
        getStatus() { return { isRecording: this.isRecording, durationMillis: duration }; }
        async stop() {
            events.push('stop');
            if (stopError) throw new Error('stop failed');
            this.isRecording = false;
        }
        release() { events.push('release'); this.isRecording = false; }
    }
    const listeners = [];
    const joins = [];
    let micBusy = false;
    const native = {
        concatM4a: async (uris) => {
            if (joinError) throw new Error('join failed');
            joins.push([...uris]);
            return 'file:///cache/meeting_joined.m4a';
        },
        beginAdtsSync: (uri) => events.push(['begin', uri]),
        endAdtsSync: (uri) => events.push(['end', uri]),
        remuxAdts: async (uri) => {
            events.push(['remux', uri]);
            if (remuxError) throw new Error('remux failed');
            const result = uri.replace(/\.aac$/, '.m4a');
            files.add(result);
            return result;
        },
        splitAdts: async (uri, ms) => {
            events.push(['split', uri, ms]);
            if (splitError) throw new Error('split failed');
            return ['file:///cache/meeting_split_1.m4a', 'file:///cache/meeting_split_2.m4a'];
        },
    };
    const filesystem = {
        cacheDirectory: 'file:///cache/', documentDirectory: 'file:///docs/',
        getInfoAsync: async (uri) => ({ exists: files.has(uri) }),
        deleteAsync: async (uri) => { events.push(['delete', uri]); files.delete(uri); },
    };
    const journal = {
        noteRecordingPart: async (session, uri) => events.push(['part', uri, session.mode]),
        noteRecordingHandled: async (uris) => events.push(['handled', [...uris]]),
        noteRecordingJoin: async () => {},
        noteRecordingMode: async () => {},
        loadRecoveryState: async () => recovery.emptyRecoveryState(),
    };
    class TestClock extends clock.ActiveClock {
        start(now) { super.start(now); this.started = true; }
        elapsedMs() { return this.started ? duration : 0; }
        reset() { super.reset(); this.started = false; }
    }
    const noop = {};
    const { AudioService, MEETING_SEGMENT_MS } = loadTs('src/services/AudioService.ts', {
        'expo-audio': {
            AudioModule: { AudioRecorder: Recorder },
            RecordingPresets: { HIGH_QUALITY: {
                extension: '.m4a', sampleRate: 44100, numberOfChannels: 2, bitRate: 128000,
                android: { extension: '.m4a', outputFormat: 'mpeg4', audioEncoder: 'aac' },
                ios: { extension: '.m4a' },
            } },
            getRecordingPermissionsAsync: async () => ({ granted: true }),
            requestRecordingPermissionsAsync: async () => ({ granted: true }),
            setAudioModeAsync: async (options) => events.push(['mode', options]),
        },
        'expo-file-system/legacy': filesystem,
        'react-native': {
            Platform: { OS: os }, NativeModules: { AudioConcat: native, AudioInterruption: {} },
            AppState: { addEventListener: () => {} },
            NativeEventEmitter: class { addListener(_name, fn) { listeners.push(fn); } },
        },
        '../crypto/encryption': noop,
        '../crypto/e2ee': noop,
        '../crypto/nativeAudioFile': { nativeAudioFiles: async () => nativeCrypto ? {} : null },
        '../utils/audioFormat': noop,
        '../utils/containerPath': { inCurrentContainer: (uri) => uri },
        './syncSelection': noop,
        '../utils/audioSizeLimit': noop,
        'expo-crypto': noop,
        '../utils/recordingClock': { ...clock, ActiveClock: TestClock },
        '../utils/recordingRecovery': recovery,
        './recordingJournal': journal,
        '../utils/backgroundRecording': background,
        './exportTemp': noop,
        './audioShareFiles': noop,
        './temporaryFiles': noop,
    });
    return {
        audio: AudioService, events, files, recorders, native, segmentMs: MEETING_SEGMENT_MS, joins,
        interruption: (event) => listeners.forEach((fn) => fn(event)), busy: (value) => { micBusy = value; },
    };
}

test('Android ink uses one recoverable ADTS stream and remuxes the complete recording', async () => {
    const h = audioHarness();
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    assert.equal(h.audio.capturesContinuousInk, true);
    assert.equal(h.recorders.length, 1);
    assert.equal(h.recorders[0].options.extension, '.aac');
    assert.equal(h.recorders[0].options.outputFormat, 'aac_adts');
    assert.equal(h.recorders[0].options.numberOfChannels, 1);
    const source = h.recorders[0].uri;
    assert.ok(h.events.some((e) => Array.isArray(e) && e[0] === 'part' && e[1] === source.replace('.aac', '.m4a')));
    assert.ok(h.audio.getFilesRecordedThisRun().has('recording-test.aac'));
    const result = await h.audio.stopRecording();
    assert.equal(result.uri, source.replace('.aac', '.m4a'));
    assert.equal(result.duration, 600);
    assert.equal(result.segments.length, 2);
    assert.ok(h.events.some((e) => Array.isArray(e) && e[0] === 'split' && e[2] === h.segmentMs));
    assert.equal(h.files.has(source), false);
    assert.equal(h.files.has(result.uri), true);
    assert.equal(h.audio.capturesContinuousInk, false);
    assert.equal(h.audio.getRecordedMs(), 0);
});

test('short ink recordings do not make transcription segments', async () => {
    const h = audioHarness({ duration: 2000, nativeCrypto: false });
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    assert.equal(h.recorders[0].options.bitRate, 24000);
    assert.equal(h.recorders[0].options.sampleRate, 44100);
    const result = await h.audio.stopRecording();
    assert.equal(result.duration, 2);
    assert.equal(result.segments, undefined);
    assert.equal(h.events.some((e) => Array.isArray(e) && e[0] === 'split'), false);
});

test('ordinary Android recordings survive a power cut too: a stream, given back whole as an m4a', async () => {
    const normal = audioHarness({ duration: 3 * 3600 * 1000 });
    await normal.audio.startRecording(undefined, 'note', { permissionGranted: true });
    assert.equal(normal.recorders[0].options.extension, '.aac');
    assert.equal(normal.recorders[0].options.bitRate, 64000);
    assert.equal(normal.audio.capturesContinuousInk, false);
    const result = await normal.audio.stopRecording();
    assert.equal(result.uri, normal.recorders[0].uri.replace('.aac', '.m4a'));
    assert.equal(result.segments, undefined);
});

test('a meeting part is closed after the next one records; one that cannot be closed is kept', async () => {
    for (const remuxError of [false, true]) {
        const h = audioHarness({ remuxError });
        await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true });
        const source = h.recorders[0].uri;
        const part = await h.audio.rollSegment();
        assert.equal(part.restarted, true);
        assert.equal(h.recorders.length, 2);
        assert.equal(part.uri, remuxError ? null : source.replace('.aac', '.m4a'));
        if (remuxError) assert.equal(h.files.has(source), true);
    }
});

test('an old native build keeps m4a, and iOS ink uses the JS-safe bitrate', async () => {
    const normal = audioHarness();
    delete normal.native.remuxAdts;
    await normal.audio.startRecording(undefined, 'note', { permissionGranted: true });
    assert.equal(normal.recorders[0].options.extension, '.m4a');
    assert.equal((await normal.audio.stopRecording()).uri, normal.recorders[0].uri);
    const ios = audioHarness({ os: 'ios', nativeCrypto: false });
    await ios.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    assert.equal(ios.recorders[0].options.extension, '.m4a');
    assert.equal(ios.recorders[0].options.bitRate, 24000);
    assert.equal(ios.audio.capturesContinuousInk, false);
    await ios.audio.stopRecording();
});

test('a failed remux keeps the ADTS source for the next recovery attempt', async () => {
    const h = audioHarness({ remuxError: true });
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    const source = h.recorders[0].uri;
    await assert.rejects(h.audio.stopRecording(), /remux failed/);
    assert.equal(h.files.has(source), true);
    assert.ok(h.events.includes('release'));
    assert.equal(h.audio.getRecordedMs(), 0);
});

test('a failed split still returns the complete remuxed recording', async () => {
    const h = audioHarness({ splitError: true });
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    const result = await h.audio.stopRecording();
    assert.equal(h.files.has(result.uri), true);
    assert.equal(result.segments, undefined);
});

test('a failed native stop still salvages complete ADTS frames', async () => {
    const h = audioHarness({ stopError: true, duration: 2000 });
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    const result = await h.audio.stopRecording();
    assert.equal(h.files.has(result.uri), true);
    assert.ok(h.events.includes('release'));
});

test('a failed prepare releases the native recorder', async () => {
    const h = audioHarness({ prepareError: true });
    await assert.rejects(h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true }), /prepare failed/);
    assert.ok(h.events.includes('release'), 'native recorder must be released after preparation fails');
});

test('discard releases and removes the source even when native stop rejects', async () => {
    const h = audioHarness({ stopError: true });
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true });
    const source = h.recorders[0].uri;
    await h.audio.cancelRecording();
    assert.ok(h.events.includes('release'), 'native recorder must be released');
    assert.equal(h.files.has(source), false, 'discarded source must be removed');
    assert.ok(h.events.some((e) => Array.isArray(e) && e[0] === 'handled'), 'discard must be journaled');
});

const iosHarness = () => audioHarness({ os: 'ios', duration: 10000 });
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test('iOS: a call closes the part at once, the clock stands still and the recording goes on in a new part', async () => {
    const h = iosHarness();
    const told = [];
    h.audio.onInterruption((value) => told.push(value));
    await h.audio.startRecording(undefined, 'note', { permissionGranted: true });
    h.interruption({ began: true, at: Date.now() });
    assert.deepEqual(told, [true]);
    assert.equal(h.audio.getRecordedMs(), 10000);
    assert.equal((await h.audio.getRecordingStatus()).interrupted, true);
    // Still on the phone: the microphone is refused.
    h.busy(true);
    h.interruption({ began: false, shouldResume: true });
    await tick();
    assert.deepEqual(told, [true]);
    await assert.rejects(h.audio.resumeRecording(), /in use/);
    h.busy(false);
    h.interruption({ began: false, shouldResume: true });
    await tick();
    assert.deepEqual(told, [true, false]);
    assert.equal(h.audio.getRecordedMs(), 20000, 'both parts count');
    const result = await h.audio.stopRecording();
    assert.equal(result.uri, 'file:///cache/meeting_joined.m4a');
    assert.deepEqual(h.joins, [[h.recorders[0].uri, h.recorders.at(-1).uri]]);
    assert.equal(result.duration, 20);
    assert.equal(result.segments, undefined, 'an ordinary note stays one');
    assert.equal(h.audio.getRecordedMs(), 0);
});

test('iOS: Done during the call keeps what was said; a failed join names every part', async () => {
    const h = iosHarness();
    await h.audio.startRecording(undefined, 'note', { permissionGranted: true });
    h.interruption({ began: true });
    const only = await h.audio.stopRecording();
    assert.equal(only.uri, h.recorders[0].uri);
    assert.equal(only.duration, 10);
    const bad = audioHarness({ os: 'ios', joinError: true });
    await bad.audio.startRecording(undefined, 'note', { permissionGranted: true });
    bad.interruption({ began: true });
    bad.interruption({ began: false, shouldResume: true });
    await tick();
    const result = await bad.audio.stopRecording();
    assert.equal(result.segments.length, 2);
    assert.equal(result.meeting, true);
});

test('iOS: a user pause outlives the call, and a meeting hands on every part', async () => {
    const h = iosHarness();
    await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true });
    await h.audio.pauseRecording();
    h.interruption({ began: true });
    h.interruption({ began: false, shouldResume: true });
    await tick();
    assert.equal(h.recorders.length, 1, 'nothing records until the user says so');
    await h.audio.resumeRecording();
    assert.equal(h.recorders.length, 2);
    const rolled = await h.audio.rollSegment();
    assert.deepEqual([...rolled.earlier, rolled.uri], [h.recorders[0].uri, h.recorders[1].uri]);
    h.interruption({ began: true });
    h.interruption({ began: false, shouldResume: true });
    await tick();
    const last = await h.audio.stopRecording();
    assert.deepEqual(last.segments, [h.recorders[2].uri, h.recorders[3].uri]);
    assert.deepEqual(h.joins, [], 'the meeting joins them all once');
});

test('iOS: a recorder the system stopped without a word is noticed by the status check', async () => {
    const h = iosHarness();
    await h.audio.startRecording(undefined, 'note', { permissionGranted: true });
    h.recorders[0].isRecording = false;
    assert.equal((await h.audio.getRecordingStatus()).interrupted, true);
    await tick();
    assert.equal(h.recorders.length, 2);
    assert.equal((await h.audio.getRecordingStatus()).isRecording, true);
    await h.audio.cancelRecording();
    assert.equal(h.files.has(h.recorders[0].uri), false);
    assert.equal(h.files.has(h.recorders[1].uri), false);
    assert.equal(h.audio.getRecordedMs(), 0);
});

test('a part grown long with the screen off comes with its pieces: the last one if asked, a finished one by itself', async () => {
    const pieces = ['file:///cache/meeting_split_1.m4a', 'file:///cache/meeting_split_2.m4a'];
    const last = async (duration, cutOverSeconds) => {
        const h = audioHarness({ duration });
        await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true });
        const result = await h.audio.stopRecording(cutOverSeconds);
        assert.equal(result.uri, h.recorders[0].uri.replace('.aac', '.m4a'), 'the whole recording is what plays');
        assert.equal(result.segments, undefined);
        return result.pieces;
    };
    assert.deepEqual(await last(40 * 60_000, 540), pieces);
    assert.equal(await last(5 * 60_000, 540), undefined);
    for (const [minutes, expected] of [[40, pieces], [4.5, undefined]]) {
        const h = audioHarness({ duration: minutes * 60_000 });
        await h.audio.startRecording(undefined, 'meeting', { permissionGranted: true });
        const part = await h.audio.rollSegment();
        assert.deepEqual(part.pieces, expected);
        assert.equal(part.uri, h.recorders[0].uri.replace('.aac', '.m4a'));
    }
});

function recoveryHarness({ names, active = [], failed = [], sessionFiles = [], concatFails = false, saveFails = false, seconds = 6, drawingAudio = [], note = {}, mode = 'meeting', pieces = {} }) {
    const events = [];
    const now = Date.now();
    const dir = 'file:///cache/Audio/';
    const files = new Set(names);
    let state = recovery.emptyRecoveryState();
    for (const name of sessionFiles) {
        state = recovery.withSessionFile(state, { id: 'previous', startedAt: now - 10000, mode, ...(note ? { note } : {}) }, name);
    }
    const activeNames = new Set(active);
    const audio = {
        getFilesRecordedThisRun: () => new Set(activeNames),
        closeInkStream: async (uri, split) => {
            const name = uri.slice(dir.length);
            events.push(['remux', name]);
            if (failed.includes(name)) throw new Error('bad stream');
            const output = name.replace(/\.aac$/, '.m4a');
            files.add(output);
            files.delete(name);
            const cutUp = (typeof split === 'function' ? await split(dir + output) : split) && pieces[output];
            if (cutUp) events.push(['cut', output]);
            for (const piece of cutUp || []) files.add(piece.slice(dir.length));
            return { uri: dir + output, ...(cutUp ? { segments: cutUp } : {}) };
        },
        concatSegments: async (uris) => {
            events.push(['concat', ...uris]);
            if (concatFails) throw new Error('join failed');
            return 'file:///cache/meeting.m4a';
        },
    };
    const { useRecordingRecovery } = loadTs('src/services/recordingRecovery.ts', {
        react: { useEffect: (effect) => effect() },
        'react-native': { Platform: { OS: 'android' } },
        '@react-navigation/native': { StackActions: { push: (screen, params) => ({ screen, params }) } },
        'expo-file-system/legacy': {
            cacheDirectory: 'file:///cache/',
            getInfoAsync: async (uri) => uri === dir ? { exists: true } : {
                exists: files.has(uri.slice(dir.length)), modificationTime: (now - 1000) / 1000,
            },
            readDirectoryAsync: async () => [...files],
            deleteAsync: async (uri) => { files.delete(uri.slice(dir.length)); },
        },
        '../i18n': { language: 'en', t: (key, fallback) => typeof fallback === 'string' ? fallback : key },
        '../components/AppAlert': { appAlert: (_title, _message, buttons) => {
            events.push(['ask']);
            buttons.find((button) => button.onPress && !button.style).onPress();
        } },
        '../navigation/deepLinks': { navigationRef: {
            isReady: () => true, dispatch: (action) => events.push(['dispatch', action]),
        } },
        '../utils/dateFormat': { formatAppDate: () => 'today' },
        '../utils/audioSeek': { formatClock: () => '1:00' },
        '../utils/recordingRecovery': recovery,
        '../utils/recordingClock': clock,
        './AudioService': { AudioService: audio },
        './audioPlayback': { Sound: { createAsync: async () => ({
            sound: { unloadAsync: async () => {} }, status: { isLoaded: true, durationMillis: seconds * 1000 },
        }) } },
        './recordingJournal': {
            loadRecoveryState: async () => state,
            updateRecoveryState: async (fn) => { state = fn(state); },
        },
        './recordingIntake': { journaledIntakeSources: async () => new Set() },
        '../utils/localOwner': { currentLocalOwner: (id) => id },
        './drawingCheckpointStore': { listDrawingCheckpoints: async () => (drawingAudio.length ? [{}] : []) },
        './inkRecoveryLink': { sweepInkRecoveryLinks: async () => {} },
        './inkRecovery': {
            restoreInkDrawings: async () => { events.push(['drawings']); },
            unfinishedInkLinks: async () => drawingAudio.map((source) => ({ source })),
            storeRecoveredRecording: async (_ctx, recording) => {
                if (saveFails) throw new Error('disk full');
                events.push(['stored', recording]);
                return true;
            },
        },
    });
    return { events, files, sessions: () => state.sessions, handled: () => Object.keys(state.handled), run: () => useRecordingRecovery(true, { userId: 'user' }) };
}

test('the plain pieces of a recovered recording do not stay in the cache', async () => {
    const pieces = { 'recording-old.m4a': ['file:///cache/Audio/p1.m4a', 'file:///cache/Audio/p2.m4a'] };
    const left = (h) => [...h.files].filter((name) => /^p\d/.test(name));
    const base = { names: ['recording-old.aac'], sessionFiles: ['recording-old.m4a'], mode: 'note', pieces };
    // Short enough to go whole: not cut at all.
    const short = recoveryHarness({ ...base, seconds: 300 });
    short.run();
    await settled();
    assert.equal(short.events.some((event) => event[0] === 'cut'), false);
    // Ten minutes of a note: cut (a meeting would need it), sent whole, the pieces go.
    const middle = recoveryHarness({ ...base, seconds: 600 });
    middle.run();
    await settled();
    assert.ok(middle.events.some((event) => event[0] === 'cut'));
    assert.deepEqual(middle.events.find((event) => event[0] === 'stored')[1].parts, ['file:///cache/Audio/recording-old.m4a']);
    assert.deepEqual(left(middle), []);
    // A protected note that could not be stored: tried again next time, nothing plain is left meanwhile.
    const kept = recoveryHarness({ ...base, seconds: 40 * 60, saveFails: true, note: { protected: true } });
    kept.run();
    await settled();
    assert.deepEqual(left(kept), []);
    assert.ok(kept.files.has('recording-old.m4a'));
    // Handed to the editor: it needs them for the text.
    const handed = recoveryHarness({ ...base, seconds: 40 * 60, saveFails: true });
    handed.run();
    await settled();
    assert.deepEqual(handed.events.find((event) => event[0] === 'dispatch')[1].params.initialRecording.segments, pieces['recording-old.m4a']);
    assert.equal(left(handed).length, 2);
});

async function waitForEvent(events, type) {
    for (let i = 0; i < 100 && !events.some((event) => event[0] === type); i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(events.some((event) => event[0] === type), 'missing event: ' + type);
}

const settled = async () => { for (let i = 0; i < 100; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('startup recovers a fresh interrupted ADTS session but leaves active and failed streams alone', async () => {
    const h = recoveryHarness({
        names: ['recording-old.aac', 'recording-active.aac', 'recording-bad.aac'],
        active: ['recording-active.aac'], failed: ['recording-bad.aac'],
        sessionFiles: ['recording-old.m4a'],
    });
    h.run();
    await waitForEvent(h.events, 'stored');
    assert.deepEqual(h.events.filter((e) => e[0] === 'remux').map((e) => e[1]),
        ['recording-old.aac', 'recording-bad.aac']);
    const recording = h.events.find((e) => e[0] === 'stored')[1];
    assert.deepEqual(recording, {
        source: 'recording-old.m4a', uri: 'file:///cache/Audio/recording-old.m4a', duration: 6,
        parts: ['file:///cache/Audio/recording-old.m4a'], note: {},
    });
    await settled();
    assert.equal(h.events[0][0], 'drawings', 'drawings take their sound first');
    assert.equal(h.events.some((e) => e[0] === 'ask' || e[0] === 'dispatch'), false, 'no question, no screen');
    assert.deepEqual(h.handled(), ['recording-old.m4a']);
    assert.ok(h.files.has('recording-active.aac'));
    assert.ok(h.files.has('recording-bad.aac'));
});

test('killed after a long time with the screen off: the whole recording plays, its text comes in pieces', async () => {
    const pieces = ['file:///cache/meeting_split_1.m4a', 'file:///cache/meeting_split_2.m4a'];
    const whole = ['file:///cache/Audio/recording-old.m4a'];
    for (const [mode, minutes, parts] of [['meeting', 40, pieces], ['meeting', 8, whole], ['note', 40, pieces], ['note', 12, whole]]) {
        const h = recoveryHarness({
            names: ['recording-old.aac'], sessionFiles: ['recording-old.m4a'], mode, seconds: minutes * 60,
            pieces: { 'recording-old.m4a': pieces },
        });
        h.run();
        await waitForEvent(h.events, 'stored');
        const recording = h.events.find((e) => e[0] === 'stored')[1];
        assert.equal(recording.uri, whole[0]);
        assert.deepEqual(recording.parts, parts, `${mode}, ${minutes} min`);
    }
});

test('a failed join offers only the playable first source and leaves other parts undecided', async () => {
    const names = ['recording-a.m4a', 'recording-b.m4a'];
    const h = recoveryHarness({ names, sessionFiles: names, concatFails: true });
    h.run();
    await waitForEvent(h.events, 'dispatch');
    const recording = h.events.find((e) => e[0] === 'dispatch')[1].params.initialRecording;
    assert.deepEqual(recording.recoveredFrom, ['file:///cache/Audio/recording-a.m4a']);
    assert.equal(recording.meeting, undefined);
    assert.ok(h.files.has('recording-b.m4a'));
});

test('asks only when saving failed; too short a leftover is neither saved nor asked about', async () => {
    const failing = recoveryHarness({ names: ['recording-a.m4a'], sessionFiles: ['recording-a.m4a'], saveFails: true });
    failing.run();
    await waitForEvent(failing.events, 'ask');
    const short = recoveryHarness({ names: ['recording-a.m4a'], sessionFiles: ['recording-a.m4a'], seconds: 2 });
    short.run();
    await settled();
    assert.deepEqual(short.events, [['drawings']]);
    assert.deepEqual(short.handled(), ['recording-a.m4a']);
});

test('a recording from a protected note comes back protected, one from who knows where is asked about', async () => {
    const names = ['recording-a.m4a'];
    const note = { protected: true, scope: 'local_only', privacy: 'hidden' };
    const kept = recoveryHarness({ names, sessionFiles: names, note });
    kept.run();
    await waitForEvent(kept.events, 'stored');
    assert.deepEqual(kept.events.find((e) => e[0] === 'stored')[1].note, note);
    const failed = recoveryHarness({ names, sessionFiles: names, note, saveFails: true });
    failed.run();
    await settled();
    assert.equal(failed.events.some((e) => e[0] === 'ask' || e[0] === 'dispatch'), false, 'never offered as an ordinary note');
    assert.deepEqual(failed.handled(), []);
    const unknown = recoveryHarness({ names, sessionFiles: names, note: null });
    unknown.run();
    await waitForEvent(unknown.events, 'ask');
    assert.equal(unknown.events.some((e) => e[0] === 'stored'), false);
});

test('a recording that did not convert at one start comes back protected at the next', async () => {
    const note = { protected: true, scope: 'local_only', privacy: 'hidden' };
    const h = recoveryHarness({
        names: ['recording-a.aac', 'recording-b.aac'], sessionFiles: ['recording-a.m4a', 'recording-b.m4a'],
        failed: ['recording-b.aac'], note,
    });
    h.run();
    await waitForEvent(h.events, 'stored');
    await settled();
    assert.deepEqual(h.events.find((e) => e[0] === 'stored')[1].parts, ['file:///cache/Audio/recording-a.m4a']);
    assert.deepEqual(h.sessions().map((s) => [s.files, s.note]), [[['recording-b.m4a'], note]]);
    const [{ files, note: kept }] = h.sessions();
    const next = recoveryHarness({ names: [...h.files].filter((name) => name.endsWith('.aac')), sessionFiles: files, note: kept });
    next.run();
    await waitForEvent(next.events, 'stored');
    await settled();
    assert.deepEqual(next.events.find((e) => e[0] === 'stored')[1].note, note);
    assert.equal(next.events.some((e) => e[0] === 'ask' || e[0] === 'dispatch'), false, 'never offered as an ordinary note');
});

test('a recording started while the last one is looked for stays written down, and so does one waiting for its drawing', async () => {
    const note = { protected: true };
    // `names` is what the folder held when it was read: the second one started after that.
    for (const names of [['recording-now.aac'], []]) {
        const h = recoveryHarness({ names, active: ['recording-now.aac'], sessionFiles: ['recording-now.m4a'], note });
        h.run();
        await settled();
        assert.deepEqual(h.sessions().map((s) => [s.files, s.note]), [[['recording-now.m4a'], note]]);
    }
    const waiting = recoveryHarness({ names: ['recording-a.aac'], sessionFiles: ['recording-a.m4a'], drawingAudio: ['recording-a.m4a'], note });
    waiting.run();
    await settled();
    assert.deepEqual(waiting.sessions().map((s) => s.note), [note]);
    const gone = recoveryHarness({ names: [], sessionFiles: ['recording-a.m4a'], note });
    gone.run();
    await settled();
    assert.deepEqual(gone.sessions(), [], 'a file that is gone is forgotten, as before');
});

test('the sound of a drawing that still waits is not made a note of its own', async () => {
    const h = recoveryHarness({ names: ['recording-a.aac', 'recording-b.m4a'], sessionFiles: ['recording-b.m4a'], drawingAudio: ['recording-a.m4a'] });
    h.run();
    await waitForEvent(h.events, 'stored');
    await settled();
    assert.deepEqual(h.events.filter((e) => e[0] === 'stored').map((e) => e[1].source), ['recording-b.m4a']);
    assert.ok(h.files.has('recording-a.aac'));
});
