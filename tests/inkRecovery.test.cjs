// Putting an unfinished drawing and its sound back into the note at start-up:
// the production recovery and drawing format over a fake phone (notes, rows,
// files) that can be cut off at any step.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

console.warn = () => {};
const src = path.resolve(__dirname, '../src');
const loader = (mocks) => {
    const cache = new Map();
    const load = (file) => {
        if (cache.has(file)) return cache.get(file).exports;
        const mod = new Module(file, module);
        cache.set(file, mod);
        mod.require = (name) => {
            const target = name.startsWith('.') ? path.join(path.dirname(file), name) : name;
            const key = path.relative(src, target);
            if (Object.hasOwn(mocks, key)) return mocks[key];
            if (Object.hasOwn(mocks, name)) return mocks[name];
            if (!name.startsWith('.')) throw new Error('Unexpected dependency: ' + name);
            return load([target + '.ts', target + '.tsx'].find((item) => fs.existsSync(item)));
        };
        mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.React },
            fileName: file,
        }).outputText, file);
        return mod.exports;
    };
    return (name) => load(path.join(src, name));
};

const UUID = '12345678-1234-1234-1234-123456789abc';
const SOURCE = `recording-${UUID}.m4a`;
const DIR = 'file:///cache/Audio/';
const stroke = (n, at) => ({ tool: 'ballpoint', color: '#123456', size: 2, points: [n + 0.123456, 0, 0.5, n + 9, 9, 0.5], ...(at === undefined ? {} : { rec: 0, at }) });

/** `phone.dieAt(n)`: the process ends at the n-th change of anything stored. */
function newPhone({ os = 'android', sessions: phoneSessions = [], modelMissing = false } = {}) {
    const notes = new Map(); const rows = new Map(); const queue = new Map();
    const files = new Set(); const checkpoints = new Map(); const links = new Map();
    const handled = new Set(); const joined = []; let saves = 0; let steps = 0; let dies = Infinity;
    const step = async () => { steps += 1; if (steps >= dies) throw new Error('killed'); };
    let audio;
    const load = loader({
        react: {}, 'react-native': { StyleSheet: { create: (styles) => styles }, Platform: { OS: os } },
        'expo-file-system/legacy': {
            cacheDirectory: 'file:///cache/',
            getInfoAsync: async (uri) => ({ exists: files.has(uri) }),
            deleteAsync: async (uri) => { files.delete(uri); },
        },
        'services/audioPlayback': { Sound: { createAsync: async ({ uri }) => {
            if (uri.includes('cut-off')) throw new Error('no index');
            return { sound: { unloadAsync: async () => {} }, status: { isLoaded: true, durationMillis: 61000 } };
        } } },
        'services/AudioService': { AudioService: audio = {
            closeInkStream: async (uri) => {
                await step();
                files.delete(uri); files.add(uri.replace('.aac', '.m4a'));
                return { uri: uri.replace('.aac', '.m4a') };
            },
            saveAudioFile: async () => { await step(); saves += 1; const stored = `file:///docs/audio_${saves}.m4a`; files.add(stored); return stored; },
            deleteAudioFile: async (uri) => { files.delete(uri); },
            concatSegments: async (uris) => { joined.push(uris); files.add('file:///cache/meeting_1.m4a'); return 'file:///cache/meeting_1.m4a'; },
        } },
        'services/DatabaseService': {
            getNoteById: async (_owner, id) => notes.get(id) ?? null,
            getVoiceRecordingsLocal: async (_owner, noteId) => (notes.has(noteId) ? [...rows.values()].filter((row) => row.note_id === noteId) : []),
            saveVoiceRecordingLocal: async (_owner, row) => { await step(); rows.set(row.id, row); },
        },
        'services/recordingJournal': { loadRecoveryState: async () => ({ sessions: phoneSessions, handled: {}, joins: {} }), noteRecordingHandled: async (names) => { await step(); names.forEach((name) => handled.add(name)); } },
        'services/meetingTranscription': { persistMeetingParts: async (parts) => parts },
        'services/pendingTranscriptions': {
            getPendingTranscriptions: async (_owner, noteId) => [...queue.values()].filter((job) => job.noteId === noteId),
            enqueuePendingTranscription: async (_owner, job) => { await step(); queue.set(job.recordingId, job); },
        },
        'services/TranscriptionService': { isSpeechModelMissing: async () => modelMissing },
        'services/drawingCheckpointStore': {
            drawingFingerprint: async (doc) => load('utils/drawingCheckpointRecovery.ts').drawingVersionText(doc),
            listDrawingCheckpoints: async () => [...checkpoints.values()],
            removeDrawingCheckpoint: async (_owner, id) => { await step(); checkpoints.delete(id); },
            saveDrawingCheckpoint: async (item) => { checkpoints.set(item.drawing.id, item); },
        },
        'services/inkRecoveryCleanup': { forgetInkRecovery: async (_owner, id) => {
            await step(); checkpoints.delete(id);
            for (const [name, link] of links) if (link.drawingId === id) links.delete(name);
        } },
        'services/inkRecoveryLink': {
            listInkRecoveryLinks: async (owner, drawingId) => [...links.values()].filter((link) => link.owner === owner && (!drawingId || link.drawingId === drawingId)),
            removeInkRecoveryLink: async (name) => { links.delete(name); },
            writeInkRecoveryLink: async (link) => { links.set(link.source, link); },
        },
        'utils/uuid': { generateUUID: async () => 'random-id' },
    });
    const api = load('services/inkRecovery.ts');
    const format = load('drawing/drawingFormat.ts');
    const ctx = {
        owner: 'owner',
        createNote: async ({ id, title, content, audio, ...flags }) => {
            await step();
            const note = { id, title, content, ...flags, ...(audio ? { audio_file_path: audio.filePath, has_audio: true } : {}) };
            notes.set(id, note);
            return note;
        },
        updateNoteWith: async (id, build) => {
            const changes = await build(notes.get(id));
            if (!changes) return null;
            await step();
            notes.set(id, { ...notes.get(id), ...changes });
            return notes.get(id);
        },
        updateImprovement: async () => { throw new Error('no versions here'); },
    };
    const drawings = (id = 'note') => format.drawingSrcsIn(notes.get(id)?.content ?? '').map(format.parseDrawingSrc);
    return { audio, api, format, ctx, notes, rows, queue, files, checkpoints, links, handled, joined, drawings,
        version: load('utils/drawingCheckpointRecovery.ts').drawingVersionText,
        saves: () => saves, dieAt: (n) => { steps = 0; dies = n; }, steps: () => steps };
}

const lecture = (phone, { strokes = [stroke(1, 1000), stroke(20, 2500), stroke(40, 60000)], raw = `recording-${UUID}.aac` } = {}) => {
    const checkpoint = {
        version: 1, owner: 'owner', noteId: 'note', variantId: 'original', sessionId: 'session',
        drawing: { id: 'drawing', width: 800, strokes, recordings: [{ path: '', duration: 0 }] },
        original: null, originalHadContent: false, updatedAt: 1_800_000_000_000,
        newNote: { title: 'Physics', content: '<p>typed</p>', storageScope: 'sync', privacy: 'normal', protected: false },
    };
    phone.checkpoints.set('drawing', checkpoint);
    phone.links.set(SOURCE, { owner: 'owner', noteId: 'note', drawingId: 'drawing', variantId: 'original', sessionId: 'session', index: 0, recordingId: '1800000000000abc', source: SOURCE });
    if (raw) phone.files.add(DIR + raw);
    return checkpoint;
};
const checkLecture = (phone) => {
    assert.equal(phone.notes.size, 1);
    assert.equal(phone.notes.get('note').title, 'Physics');
    assert.match(phone.notes.get('note').content, /typed/);
    const [drawing, ...others] = phone.drawings();
    assert.equal(others.length, 0);
    assert.deepEqual(drawing.strokes.map((item) => [item.rec, item.at]), [[0, 1000], [0, 2500], [0, 60000]]);
    assert.equal(phone.rows.size, 1);
    const [row] = phone.rows.values();
    assert.equal(drawing.recordings[0].path, row.file_path);
    assert.ok(phone.files.has(row.file_path));
    assert.equal(phone.notes.get('note').audio_file_path, row.file_path);
    assert.equal(phone.queue.size, 1);
    assert.ok(phone.handled.has(SOURCE));
    assert.equal(phone.checkpoints.size + phone.links.size, 0);
};

test('a new note comes back by itself: text, every stroke, its moment in the sound', async () => {
    const phone = newPhone();
    lecture(phone);
    await phone.api.restoreInkDrawings(phone.ctx);
    checkLecture(phone);
    await phone.api.restoreInkDrawings(phone.ctx);
    checkLecture(phone);
});

test('with "Only on this device" and no speech model its sound waits for the model, never for the cloud', async () => {
    const phone = newPhone({ modelMissing: true });
    lecture(phone);
    await phone.api.restoreInkDrawings(phone.ctx);
    assert.deepEqual([...phone.queue.values()].map((job) => job.failure), ['model']);
});

test('killed at any step of the recovery, the next start finishes it once', async () => {
    const whole = newPhone();
    lecture(whole);
    whole.dieAt(Infinity);
    await whole.api.restoreInkDrawings(whole.ctx);
    const steps = whole.steps();
    assert.ok(steps >= 8);
    for (let at = 1; at <= steps; at += 1) {
        const phone = newPhone();
        lecture(phone);
        phone.dieAt(at);
        // Everything after the cut fails as well: the process is gone.
        await phone.api.restoreInkDrawings(phone.ctx);
        phone.dieAt(Infinity);
        // What the cut left of the checkpoint decides the next start.
        await phone.api.restoreInkDrawings(phone.ctx);
        checkLecture(phone);
    }
});

test('sound stored by Done just before the kill is linked, not stored again', async () => {
    const phone = newPhone();
    lecture(phone);
    phone.notes.set('note', { id: 'note', title: 'Physics', content: '<p>typed</p>', audio_file_path: 'file:///docs/done.m4a' });
    phone.files.add('file:///docs/done.m4a');
    phone.rows.set('1800000000000abc', { id: '1800000000000abc', note_id: 'note', file_path: 'file:///docs/done.m4a', duration: 61 });
    await phone.api.restoreInkDrawings(phone.ctx);
    checkLecture(phone);
    assert.equal(phone.saves(), 0);
});

test('the drawing is in the note while its sound is still being closed; opening it waits for the sound', async () => {
    for (const existing of [false, true]) {
        const phone = newPhone();
        lecture(phone);
        if (existing) phone.notes.set('note', { id: 'note', title: 'Physics', content: '<p>typed</p>' });
        let close = null;
        phone.audio.closeInkStream = async (uri) => {
            await new Promise((resolve) => { close = resolve; });
            phone.files.delete(uri); phone.files.add(uri.replace('.aac', '.m4a'));
            return { uri: uri.replace('.aac', '.m4a') };
        };
        const run = phone.api.restoreInkDrawings(phone.ctx);
        for (let i = 0; i < 200 && !close; i += 1) await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(phone.drawings().map((doc) => doc.strokes.length), [3]);
        assert.equal(phone.api.inkRecoveryOf('another'), null);
        let opened = false;
        const opening = phone.api.inkRecoveryOf('drawing').then(() => { opened = true; });
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(opened, false);
        close();
        await Promise.all([run, opening]);
        checkLecture(phone);
        assert.equal(phone.api.inkRecoveryOf('drawing'), null);
    }
});

test('a drawing changed elsewhere and an unfinished one with sound: two drawings, killed at any step', async () => {
    for (let at = 1; at <= 12; at += 1) {
        const phone = newPhone();
        const checkpoint = lecture(phone);
        const other = phone.format.buildDrawingSrc({ ...checkpoint.drawing, recordings: undefined, strokes: [stroke(77)] });
        phone.notes.set('note', { id: 'note', title: '', content: `<img src="${other}">` });
        phone.dieAt(at);
        await phone.api.restoreInkDrawings(phone.ctx);
        phone.dieAt(Infinity);
        await phone.api.restoreInkDrawings(phone.ctx);
        assert.deepEqual(phone.drawings().map((doc) => doc.strokes.length), [1, 3], `cut at ${at}`);
        assert.deepEqual(phone.drawings()[1].strokes.map((item) => item.at), [1000, 2500, 60000]);
    }
});

test('a drawing the note already holds is only cleaned up', async () => {
    const phone = newPhone();
    const checkpoint = lecture(phone, { raw: null });
    checkpoint.drawing.recordings = [{ path: 'file:///docs/a.m4a', duration: 61 }];
    const content = `<p>typed</p><img src="${phone.format.buildDrawingSrc(checkpoint.drawing)}">`;
    phone.notes.set('note', { id: 'note', title: '', content });
    await phone.api.restoreInkDrawings(phone.ctx);
    assert.equal(phone.notes.get('note').content, content);
    assert.equal(phone.checkpoints.size, 0);
});

test('own background copy is replaced; a drawing changed elsewhere stays, the unfinished one goes beside it', async () => {
    for (const own of [true, false]) {
        const phone = newPhone();
        const checkpoint = lecture(phone, { raw: null });
        const stored = { ...checkpoint.drawing, recordings: undefined, strokes: [stroke(own ? 1 : 77)] };
        const src = phone.format.buildDrawingSrc(stored);
        phone.notes.set('note', { id: 'note', title: '', content: `<p>a</p><img src="${src}"><p>b</p>` });
        if (own) {
            checkpoint.noteVersions = [phone.version(phone.format.parseDrawingSrc(src))];
        }
        await phone.api.restoreInkDrawings(phone.ctx);
        const strokes = phone.drawings().map((doc) => doc.strokes.length);
        assert.deepEqual(strokes, own ? [3] : [1, 3]);
        assert.equal(new Set(phone.drawings().map((doc) => doc.id)).size, strokes.length);
        assert.equal(phone.checkpoints.size, 0);
    }
});

test('a note in the trash or locked keeps its unfinished drawing waiting', async () => {
    for (const state of [{ deleted: true }, { locked: true }]) {
        const phone = newPhone();
        lecture(phone);
        phone.notes.set('note', { id: 'note', title: '', content: '', ...state });
        await phone.api.restoreInkDrawings(phone.ctx);
        assert.equal(phone.checkpoints.size, 1);
        assert.equal(phone.saves(), 0);
    }
});

test('a recording from a protected note is stored in a protected note', async () => {
    const phone = newPhone();
    await phone.api.storeRecoveredRecording(phone.ctx, { source: SOURCE, uri: DIR + SOURCE, duration: 61, parts: [DIR + SOURCE],
        note: { protected: true, scope: 'local_only', privacy: 'hidden' } });
    const [note] = phone.notes.values();
    assert.equal(note.is_protected, true);
    assert.equal(note.storage_scope, 'local_only');
    assert.equal(note.privacy, 'hidden');
});

test('a plain recording whose note exists but is not finished is completed later, not asked about', async () => {
    const phone = newPhone();
    phone.dieAt(3);
    const recording = { source: SOURCE, uri: DIR + SOURCE, duration: 61, parts: [DIR + SOURCE] };
    assert.equal(await phone.api.storeRecoveredRecording(phone.ctx, recording), false);
    phone.dieAt(Infinity);
    assert.equal(await phone.api.storeRecoveredRecording(phone.ctx, recording), true);
    assert.equal(phone.notes.size, 1);
    assert.equal(phone.saves(), 1);
    phone.dieAt(1);
    const [note] = phone.notes.values();
    phone.notes.set(note.id, { ...note, deleted: true });
    assert.equal(await phone.api.storeRecoveredRecording(phone.ctx, recording), true, 'a note deleted since stays deleted');
});

test('a plain recording becomes one note even when the start is killed at any step', async () => {
    const recording = { source: SOURCE, uri: DIR + SOURCE, duration: 61, parts: [DIR + SOURCE] };
    for (let at = 1; at <= 5; at += 1) {
        const phone = newPhone();
        phone.dieAt(at);
        await phone.api.storeRecoveredRecording(phone.ctx, recording).catch(() => undefined);
        phone.dieAt(Infinity);
        await phone.api.storeRecoveredRecording(phone.ctx, recording);
        assert.equal(phone.notes.size, 1);
        assert.equal(phone.rows.size, 1);
        assert.equal(phone.queue.size, 1);
        const [row] = phone.rows.values();
        assert.equal([...phone.notes.values()][0].audio_file_path, row.file_path);
    }
});

test('iOS records in parts: the ones before the cut are joined, the cut one is left out', async () => {
    const second = 'recording-second.m4a'; const last = 'recording-cut-off.m4a';
    const phone = newPhone({ os: 'ios', sessions: [{ id: 's', startedAt: 1, mode: 'meeting', files: [SOURCE, second, last] }] });
    lecture(phone, { raw: null });
    const dir = 'file:///cache/ExpoAudio/';
    for (const name of [SOURCE, second, last]) phone.files.add(dir + name);
    await phone.api.restoreInkDrawings(phone.ctx);
    checkLecture(phone);
    assert.deepEqual(phone.joined, [[dir + SOURCE, dir + second]]);
    assert.equal([...phone.rows.values()][0].duration, 122);
    assert.deepEqual([...phone.handled].sort(), [SOURCE, second, last].sort(), 'no part comes back as a note of its own');
});
