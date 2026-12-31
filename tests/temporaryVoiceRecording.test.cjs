const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const filename = path.resolve(__dirname, '../src/services/temporaryVoiceRecording.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = new Module(filename, module);
mod.filename = filename;
mod._compile(compiled, filename);
const { TemporaryVoiceRecording } = mod.exports;

test('discard waits for native start and discards only the owned recording once', async () => {
    let start;
    const ready = new Promise((resolve) => { start = resolve; });
    const own = { uri: 'scratch.m4a', duration: 5, mimeType: 'audio/m4a' };
    const unrelated = { uri: 'unfinished.m4a' };
    const discarded = [];
    let stops = 0;
    const mic = new TemporaryVoiceRecording({
        startRecording: () => ready,
        stopRecording: async () => { stops++; return own; },
        discardTemporaryRecording: async (recording) => { discarded.push(recording); },
    });
    const starting = mic.start(() => {});
    const dropping = mic.discard();
    assert.equal(mic.discard(), dropping);
    await Promise.resolve();
    assert.equal(stops, 0);
    start();
    await starting;
    await dropping;
    assert.equal(stops, 1);
    assert.deepEqual(discarded, [own]);
    assert.ok(!discarded.includes(unrelated));
    assert.equal(mic.active, false);
});

test('finishing for transcription retains the file until the caller discards it', async () => {
    const own = { uri: 'speech.m4a', duration: 2, mimeType: 'audio/m4a' };
    let discarded = 0;
    const mic = new TemporaryVoiceRecording({
        startRecording: async () => {},
        stopRecording: async () => own,
        discardTemporaryRecording: async () => { discarded++; },
    });
    await mic.start(() => {});
    const finished = mic.finish();
    assert.equal(mic.finish(), finished);
    assert.equal(await finished, own);
    assert.equal(discarded, 0);
});

test('a failed start never stops or discards another recording', async () => {
    let stops = 0;
    const discarded = [];
    const mic = new TemporaryVoiceRecording({
        startRecording: async () => { throw new Error('permission denied'); },
        stopRecording: async () => { stops++; return { uri: 'other.m4a' }; },
        discardTemporaryRecording: async (recording) => { discarded.push(recording); },
    });
    await assert.rejects(mic.start(() => {}));
    await mic.discard();
    assert.equal(stops, 0);
    assert.deepEqual(discarded, []);
});

test('reopening AI waits for the previous native stop, and stale cleanup cannot stop it', async () => {
    let finishStop;
    let enteredStop;
    const stopping = new Promise((resolve) => { finishStop = resolve; });
    const entered = new Promise((resolve) => { enteredStop = resolve; });
    const events = [];
    const first = new TemporaryVoiceRecording({
        startRecording: async () => { events.push('first start'); },
        stopRecording: async () => { events.push('first stop'); enteredStop(); await stopping; return { uri: 'first' }; },
        discardTemporaryRecording: async (recording) => { events.push('discard ' + recording.uri); },
    });
    const second = new TemporaryVoiceRecording({
        startRecording: async () => { events.push('second start'); },
        stopRecording: async () => { events.push('second stop'); return { uri: 'second' }; },
        discardTemporaryRecording: async () => {},
    });
    await first.start(() => {});
    const close = first.discard();
    await entered;
    const reopen = second.start(() => {});
    await Promise.resolve();
    assert.deepEqual(events, ['first start', 'first stop']);
    finishStop();
    await reopen;
    await close;
    await first.discard();
    assert.equal(events.filter((event) => event === 'first stop').length, 1);
    assert.equal(await second.finish().then((recording) => recording.uri), 'second');
    assert.equal(events.filter((event) => event === 'second stop').length, 1);
});

test('a rejected acquisition cannot release the current microphone owner', async () => {
    let stops = 0;
    const audio = {
        startRecording: async () => {},
        stopRecording: async () => { stops++; return { uri: 'owned' }; },
        discardTemporaryRecording: async () => {},
    };
    const first = new TemporaryVoiceRecording(audio);
    const second = new TemporaryVoiceRecording(audio);
    await first.start(() => {});
    await assert.rejects(second.start(() => {}));
    await second.discard();
    assert.equal(stops, 0);
    assert.equal((await first.finish()).uri, 'owned');
    assert.equal(stops, 1);
});
