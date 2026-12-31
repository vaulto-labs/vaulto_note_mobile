const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function load(name) {
    const source = fs.readFileSync(path.join(__dirname, '../src/utils', name + '.ts'), 'utf8');
    const code = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const out = {};
    new Function('exports', code)(out);
    return out;
}
const { drawingCheckpointDelta, applyDrawingCheckpointDelta } = load('drawingCheckpointDelta');
const { createDrawingCheckpointQueue, createDrawingCheckpointTimer } = load('drawingCheckpointQueue');
const { sameDrawingVersion } = load('drawingCheckpointRecovery');

const stroke = n => ({ tool: 'ballpoint', color: '#123456', size: 2, points: [n, 0, 0.5, n, 1, 0.5] });
const make = strokes => ({
    version: 1, owner: 'owner', noteId: 'note', variantId: 'original',
    drawing: { id: 'drawing', width: 100, strokes, images: [{ data: 'x'.repeat(100000) }] },
    original: null, updatedAt: 1,
});
const roundTrip = (before, after) => applyDrawingCheckpointDelta(before, JSON.parse(JSON.stringify(drawingCheckpointDelta(before, after))));

test('one stroke does not serialize old ink or imported pages', () => {
    const before = make(Array.from({ length: 5000 }, (_, i) => stroke(i)));
    const after = { ...before, drawing: { ...before.drawing, strokes: [...before.drawing.strokes, stroke(5001)] }, updatedAt: 2 };
    const delta = drawingCheckpointDelta(before, after);
    assert.ok(JSON.stringify(delta).length < 500);
    assert.deepEqual(roundTrip(before, after), after);
});

test('erase, move, undo and text removal replay correctly', () => {
    const a = stroke(1), b = stroke(2), c = stroke(3);
    const before = { ...make([a, b, c]), drawing: { ...make([a, b, c]).drawing, texts: [{ text: 'hello' }] } };
    const after = { ...before, noteId: 'other', drawing: { ...before.drawing, strokes: [a, stroke(9), c], texts: undefined }, updatedAt: 2 };
    assert.deepEqual(roundTrip(before, after).drawing.strokes, after.drawing.strokes);
    assert.equal(roundTrip(before, after).drawing.texts, undefined);
    assert.equal(roundTrip(before, after).noteId, 'other');
    const undo = { ...after, drawing: { ...after.drawing, strokes: [a, c] }, updatedAt: 3 };
    assert.deepEqual(roundTrip(after, undo).drawing.strokes, undo.drawing.strokes);
});

test('the copies written to the note survive a patch, and a patch without them keeps the old ones', () => {
    const before = make([stroke(1)]);
    const after = { ...before, noteVersions: ['v1'], updatedAt: 2 };
    assert.deepEqual(roundTrip(before, after), after);
    const later = { ...after, noteVersions: ['v1', 'v2'], updatedAt: 3 };
    assert.deepEqual(roundTrip(after, later), later);
    assert.deepEqual(roundTrip(later, { ...later, updatedAt: 4 }).noteVersions, ['v1', 'v2']);
});

test('invalid patch is rejected', () => {
    assert.throws(() => applyDrawingCheckpointDelta(make([]), {
        fields: {}, strokes: { start: 5, remove: 0, insert: [] }, updatedAt: 1,
    }));
});

test('writes and deletion are ordered even after an error', async () => {
    const enqueue = createDrawingCheckpointQueue();
    const events = [];
    const first = enqueue(async () => { await new Promise(r => setTimeout(r, 15)); events.push('write'); throw Error('disk'); });
    const second = enqueue(async () => { events.push('delete'); });
    await assert.rejects(first);
    await second;
    assert.deepEqual(events, ['write', 'delete']);
});

test('continuous edits flush at maximum wait and cancellation drops the timer', async () => {
    let count = 0;
    const timer = createDrawingCheckpointTimer(() => count++, 25, 55);
    for (let i = 0; i < 6; i++) {
        timer.schedule();
        await new Promise(r => setTimeout(r, 12));
    }
    assert.ok(count >= 1);
    timer.cancel();
    const stopped = count;
    await new Promise(r => setTimeout(r, 35));
    assert.equal(count, stopped);
});

test('recovery checks drawing content while ignoring position and recognition', () => {
    const doc = make([stroke(1)]).drawing;
    assert.equal(sameDrawingVersion(doc, { ...doc, pos: 9, recognized: { sig: 'x', text: 'a' } }), true);
    assert.equal(sameDrawingVersion(doc, { ...doc, strokes: [stroke(2)] }), false);
});

/** The production store over files; `restart()`: the same files in a new process. */
const storeOver = (files) => {
    const uriDir = 'file:///files/';
    const mocks = {
        'expo-file-system/legacy': {
            documentDirectory: uriDir,
            getInfoAsync: async (uri) => ({ exists: uri.endsWith('/') ? [...files.keys()].some((name) => name.startsWith(uri)) : files.has(uri) }),
            makeDirectoryAsync: async () => {},
            readAsStringAsync: async (uri) => files.get(uri),
            readDirectoryAsync: async (uri) => [...files.keys()].filter((name) => name.startsWith(uri)).map((name) => name.slice(uri.length)),
            writeAsStringAsync: async (uri, text) => { files.set(uri, text); },
            deleteAsync: async (uri) => { for (const name of files.keys()) if (name === uri || name.startsWith(uri.replace(/\/?$/, '/'))) files.delete(name); },
        },
        'react-native': { Platform: { OS: 'ios' } },
        'expo-modules-core': { requireOptionalNativeModule: () => null },
        'expo-crypto': { CryptoDigestAlgorithm: { SHA256: 'x' }, digestStringAsync: async (_a, text) => String(text.length) },
        '../crypto/encryption': {
            encryptForDevice: async (text) => 'v3d.' + Buffer.from(text).toString('base64'),
            decrypt: async (text) => { if (!text.startsWith('v3d.')) throw new Error('bad'); return Buffer.from(text.slice(4), 'base64').toString(); },
        },
        '../utils/drawingCheckpointRecovery': load('drawingCheckpointRecovery'),
        '../utils/drawingCheckpointQueue': { createDrawingCheckpointQueue },
        '../utils/drawingCheckpointDelta': { drawingCheckpointDelta, applyDrawingCheckpointDelta },
    };
    const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/services/drawingCheckpointStore.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const out = {};
    new Function('exports', 'require', code)(out, (name) => { if (!mocks[name]) throw new Error('Unexpected ' + name); return mocks[name]; });
    return out;
};

test('a long lecture comes back whole after a restart at any point of the patch chain', async () => {
    const files = new Map();
    const store = storeOver(files);
    let last = make([]);
    for (let i = 1; i <= 600; i += 1) {
        last = { ...last, drawing: { ...last.drawing, strokes: [...last.drawing.strokes, stroke(i)] }, updatedAt: i };
        await store.saveDrawingCheckpoint(last);
        if (![1, 128, 129, 200, 256, 257, 258, 513, 600].includes(i)) continue;
        const [found] = await storeOver(files).listDrawingCheckpoints('owner');
        assert.equal(found.drawing.strokes.length, i);
        assert.equal(found.updatedAt, i);
    }
    // The last write was cut off: only that one is missing.
    const newest = [...files.keys()].filter((name) => /\.p3\.\d+$/.test(name)).sort((a, b) => a.split('.').pop() - b.split('.').pop()).pop();
    files.set(newest, files.get(newest).slice(0, 40));
    assert.equal((await storeOver(files).listDrawingCheckpoints('owner'))[0].drawing.strokes.length, 599);
    assert.ok([...files.values()].every((text) => text.startsWith('v3d.')), 'nothing readable on disk');
    await store.eraseDrawingCheckpoints(['owner']);
    assert.equal(files.size, 0);
});
