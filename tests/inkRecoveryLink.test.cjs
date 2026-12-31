const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const source = 'recording-12345678-1234-1234-1234-123456789abc.m4a';
const other = 'recording-abcdef01-1234-1234-1234-123456789abc.m4a';
const root = 'file:///files/drawing-checkpoints-v1/.links/';
const file = (name) => root + name.replace(/\.(m4a|aac)$/, '.link');
const link = { owner: 'account', noteId: 'note', drawingId: 'drawing', variantId: 'variant', sessionId: 'session', index: 2, recordingId: 'rec', source };

function harness(platform = 'ios') {
    const files = new Map();
    const failures = {};
    const directories = new Set();
    const filesystem = {
        documentDirectory: 'file:///files/',
        async getInfoAsync(uri) {
            if (failures.info) throw new Error('access denied');
            if (directories.has(uri)) return { exists: true, isDirectory: true };
            const value = files.get(uri);
            return value ? { exists: true, modificationTime: value.modified } : { exists: false };
        },
        async makeDirectoryAsync(uri) { directories.add(uri); },
        async readAsStringAsync(uri) {
            if (failures.read) throw new Error('read denied');
            if (!files.has(uri)) throw new Error('missing');
            return files.get(uri).text;
        },
        async writeAsStringAsync(uri, text) { files.set(uri, { text, modified: Date.now() / 1000 }); },
        async readDirectoryAsync(uri) { return [...files.keys()].filter(k => k.startsWith(uri)).map(k => k.slice(uri.length)); },
        async deleteAsync(uri) { files.delete(uri); },
    };
    const crypto = {
        V3_DEVICE_PREFIX: 'v3d.',
        async encryptForDevice(text) { return 'v3d.' + Buffer.from(text).toString('base64'); },
        async decrypt(text) {
            if (!text.startsWith('v3d.') || failures.decrypt) throw new Error('decrypt failed');
            return Buffer.from(text.slice(4), 'base64').toString();
        },
    };
    let nativeWrites = 0;
    const mocks = {
        'expo-file-system/legacy': filesystem,
        'react-native': { Platform: { OS: platform } },
        'expo-modules-core': { requireOptionalNativeModule: () => ({
            async writeDrawingCheckpoint(uri, text) { nativeWrites++; await filesystem.writeAsStringAsync(uri, text); },
        }) },
        '../crypto/encryption': crypto,
    };
    const filename = path.resolve(__dirname, '../src/services/inkRecoveryLink.ts');
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.require = name => Object.hasOwn(mocks, name) ? mocks[name] : require(name);
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText, filename);
    return { api: mod.exports, files, failures, nativeWrites: () => nativeWrites };
}

test('encrypted owner binding is durable, idempotent and shared by AAC and M4A names', async () => {
    const { api, files, nativeWrites } = harness('android');
    assert.equal(await api.readInkRecoveryLink(source), null);
    await Promise.all([api.writeInkRecoveryLink(link), api.writeInkRecoveryLink(link)]);
    assert.equal(nativeWrites(), 1);
    assert.match(files.get(file(source)).text, /^v3d\./);
    assert.deepEqual(await api.readInkRecoveryLink(source.replace('.m4a', '.aac')), link);
    await assert.rejects(api.writeInkRecoveryLink({ ...link, owner: 'another' }), /already bound/);
    await assert.rejects(api.writeInkRecoveryLink({ ...link, sessionId: 'old-session' }), /already bound/);
    await api.removeInkRecoveryLink(source.replace('.m4a', '.aac'));
    assert.equal(await api.readInkRecoveryLink(source), null);
});

test('invalid paths and identities never become filenames', async () => {
    const { api, files } = harness();
    for (const name of ['../recording-x.m4a', 'file:///tmp/' + source, 'recording-secret.m4a', source + '/../x']) {
        await assert.rejects(api.readInkRecoveryLink(name), /Invalid/);
        await assert.rejects(api.removeInkRecoveryLink(name), /Invalid/);
    }
    await assert.rejects(api.writeInkRecoveryLink({ ...link, index: -1 }), /Invalid/);
    assert.equal(files.size, 0);
});

test('access, read, decryption, plaintext and wrong source failures propagate', async () => {
    const { api, files, failures } = harness();
    await api.writeInkRecoveryLink(link);
    for (const failure of ['info', 'read', 'decrypt']) {
        failures[failure] = true;
        await assert.rejects(api.readInkRecoveryLink(source));
        failures[failure] = false;
    }
    files.set(file(source), { text: JSON.stringify(link) });
    await assert.rejects(api.readInkRecoveryLink(source), /ciphertext/);
    files.set(file(source), { text: 'v3d.' + Buffer.from(JSON.stringify({ ...link, source: other })).toString('base64') });
    await assert.rejects(api.readInkRecoveryLink(source), /Invalid ink recovery link/);
});

test('sweep removes only old orphan links, retaining AAC counterparts and unknown files', async () => {
    const { api, files } = harness();
    await api.writeInkRecoveryLink(link);
    await api.writeInkRecoveryLink({ ...link, source: other });
    const old = Date.now() / 1000 - 8 * 86400;
    files.get(file(source)).modified = old;
    files.get(file(other)).modified = old;
    files.set(root + 'unrelated.link', { text: 'x', modified: old });
    await api.sweepInkRecoveryLinks(new Set([source.replace('.m4a', '.aac')]));
    assert.ok(files.has(file(source)));
    assert.ok(!files.has(file(other)));
    assert.ok(files.has(root + 'unrelated.link'));
});

test('links are listed by owner and drawing', async () => {
    const { api } = harness('android');
    await api.writeInkRecoveryLink(link);
    await api.writeInkRecoveryLink({ ...link, source: other, drawingId: 'second', recordingId: 'rec2' });
    assert.equal((await api.listInkRecoveryLinks('account')).length, 2);
    assert.deepEqual((await api.listInkRecoveryLinks('account', 'second')).map((item) => item.source), [other]);
    assert.deepEqual(await api.listInkRecoveryLinks('another'), []);
});

test('recovery copies follow the notes: moved with a guest, gone with a note or an account', async () => {
    const { api } = harness('android');
    const checkpoints = new Map();
    const key = (owner, id) => owner + '/' + id;
    const store = {
        listDrawingCheckpoints: async (owner) => [...checkpoints.values()].filter((item) => item.owner === owner),
        saveDrawingCheckpoint: async (item) => { checkpoints.set(key(item.owner, item.drawing.id), item); },
        removeDrawingCheckpoint: async (owner, id) => { checkpoints.delete(key(owner, id)); },
        eraseDrawingCheckpoints: async (owners) => { for (const [name, item] of checkpoints) if (!owners || owners.includes(item.owner)) checkpoints.delete(name); },
    };
    const filename = path.resolve(__dirname, '../src/services/inkRecoveryCleanup.ts');
    const mod = new Module(filename, module);
    mod.require = (name) => ({ 'react-native': { Platform: { OS: 'android' } }, './drawingCheckpointStore': store, './inkRecoveryLink': api })[name];
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText, filename);
    const cleanup = mod.exports;
    const put = async (owner, id, noteId, updatedAt, name) => {
        await store.saveDrawingCheckpoint({ owner, noteId, updatedAt, drawing: { id } });
        if (name) await api.writeInkRecoveryLink({ ...link, owner, noteId, drawingId: id, source: name });
    };
    await put('provisional', 'a', 'n1', 1, source);
    await put('provisional', 'b', 'n2', 1, other);
    await put('guest', 'b', 'n2', 2);
    await cleanup.moveInkRecovery('provisional', 'guest');
    assert.deepEqual([...checkpoints.values()].map((item) => [item.owner, item.drawing.id, item.updatedAt]).sort(), [['guest', 'a', 1], ['guest', 'b', 2]]);
    assert.equal((await api.listInkRecoveryLinks('guest')).length, 2);
    await cleanup.eraseInkRecoveryForNotes('guest', ['n1']);
    assert.deepEqual([...checkpoints.keys()], ['guest/b']);
    assert.deepEqual((await api.listInkRecoveryLinks('guest')).map((item) => item.noteId), ['n2']);
    await cleanup.eraseInkRecovery(['guest']);
    assert.equal(checkpoints.size + (await api.listInkRecoveryLinks('guest')).length, 0);
});
