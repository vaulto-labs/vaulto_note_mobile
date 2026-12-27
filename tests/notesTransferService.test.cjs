// The export and import of src/services/notesTransfer.ts itself, with the file
// system, the native modules and the database faked: every recording is either in
// the archive or named to the user, a clean-up never takes a newer archive, and
// an import tells what it left out and deletes the picker's plaintext copies.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const JSZip = require('jszip');

const root = path.join(__dirname, '..');
const CACHE = 'file:///cache/';
const files = new Map(); // uri -> { size, data }
let voiceRows = [];
let voiceReadFails = false;
let picked = null;
let written = [];
let nativeRead = null;
let shared = [];
let appState = 'active';
let shareError = null;
const listeners = new Set();

const FileSystem = {
    cacheDirectory: CACHE,
    EncodingType: { Base64: 'base64' },
    getInfoAsync: async (uri) => (uri.endsWith('audio-share/') ? { exists: [...files.keys()].some((key) => key.startsWith(uri)), isDirectory: true } : files.has(uri) ? { exists: true, isDirectory: false, size: files.get(uri).size ?? 100 } : { exists: false }),
    deleteAsync: async (uri) => { for (const key of [...files.keys()]) if (key === uri || key.startsWith(uri.endsWith('/') ? uri : `${uri}/`)) files.delete(key); },
    makeDirectoryAsync: async () => undefined,
    readDirectoryAsync: async (dir) => [...new Set([...files.keys()].filter((uri) => uri.startsWith(dir)).map((uri) => uri.slice(dir.length).split('/')[0]))],
    moveAsync: async ({ from, to }) => { files.set(to, files.get(from)); files.delete(from); },
    getFreeDiskStorageAsync: async () => 1e12,
    writeAsStringAsync: async (uri, data) => { files.set(uri, { data }); },
    readAsStringAsync: async (uri) => {
        if (!files.has(uri)) throw new Error('ENOENT');
        return files.get(uri).data;
    },
};
const NativeModules = {
    VaultoZipWriter: {
        checkEncryptedAudio: async (uri) => {
            if (files.get(uri).damaged) throw Object.assign(new Error('Invalid ciphertext'), { code: 'BAD_TAG' });
            return { head: Buffer.from('....ftypM4A ').toString('base64'), size: 50, crc: 1 };
        },
        writeZip: async (uri, entries) => {
            written.push({ uri, entries });
            files.set(uri, { data: 'zip' });
            return 1000;
        },
    },
    VaultoZipReader: { readTextEntries: async (...args) => nativeRead(...args) },
};
const stubs = {
    'react-native': { NativeModules, Platform: { OS: 'android' }, AppState: { get currentState() { return appState; }, addEventListener: (_event, listener) => { listeners.add(listener); return { remove: () => listeners.delete(listener) }; } } },
    'expo-file-system/legacy': FileSystem,
    'expo-sharing': { shareAsync: async (uri) => { if (shareError) throw shareError; shared.push(uri); } },
    'expo-document-picker': { getDocumentAsync: async () => picked },
    './AudioService': {
        AudioService: {
            withNativeAudioKey: async (uri, run) => (files.get(`file://${uri}`)?.old ? null : run(`file://${uri}`, 'ab')),
            readAudioBase64: async (uri) => files.get(`file://${uri}`).old,
        },
    },
    './DatabaseService': {
        getVoiceRecordingsLocal: async (_user, id) => (voiceReadFails ? [] : voiceRows.filter((row) => row.note_id === id)),
        noteHasVoiceRecordings: async (_user, id) => voiceReadFails || voiceRows.some((row) => row.note_id === id),
    },
    '../utils/richContent': { richContentToMarkdown: (value) => value },
    '../utils/markdownUtils': { stripStoredTitleMarkdown: (value) => value },
    '../utils/audioEmbeds': { extractAudioEmbedPaths: (text) => [...text.matchAll(/!\[audio\]\(([^)]*)\)/g)].map((m) => m[1]) },
    '../drawing/drawingFormat': { DRAWING_MARKER: '#vaulto-drawing=', drawingHasContent: () => false, parseDrawingSrc: () => null, buildDrawingSvg: () => '' },
    '../drawing/paper': { DEFAULT_PAPER: {} },
    '../drawing/DrawingCanvas': { renderDrawingForExport: () => [] },
    '../i18n/variantLabels': { buildVariantDisplayLabels: () => ({}) },
};

// The service's own timers, moved by hand.
let now = 0;
let timers = [];
const realNow = Date.now;
Date.now = () => realNow() + now;
const setTimer = (run, ms) => {
    const timer = { run, at: now + ms };
    timers.push(timer);
    return timer;
};
const clearTimer = (timer) => { timers = timers.filter((other) => other !== timer); };
const tick = async (ms) => {
    now += ms;
    const due = timers.filter((timer) => timer.at <= now);
    timers = timers.filter((timer) => timer.at > now);
    due.forEach((timer) => timer.run());
    await new Promise((resolve) => setImmediate(resolve));
};

const loaded = new Map();
const load = (file) => {
    if (loaded.has(file)) return loaded.get(file).exports;
    const module = { exports: {} };
    loaded.set(file, module);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText;
    const native = Module.createRequire(file);
    const req = (name) => {
        if (stubs[name]) return stubs[name];
        if (name.startsWith('.')) return load(`${path.resolve(path.dirname(file), name)}.ts`);
        return native(name);
    };
    new Function('module', 'exports', 'require', 'setTimeout', 'clearTimeout', code)(module, module.exports, req, setTimer, clearTimer);
    return module.exports;
};
const service = load(path.join(root, 'src/services/notesTransfer.ts'));
const t = (_key, fallback, values = {}) => String(fallback).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values[name]));

console.warn = () => undefined;
test.beforeEach(() => {
    // An hour on: the service's sweep timer of the test before has run out.
    timers.forEach((timer) => timer.run());
    timers = [];
    shareError = null;
    appState = 'active';
    files.clear();
    voiceRows = [];
    voiceReadFails = false;
    written = [];
    shared = [];
});

const note = (id, extra = {}) => ({ id, title: id, content: '', created_at: '2026-12-24T10:00:00Z', ...extra });
const exporters = {
    zip: (notes) => service.exportNotesAsZip(notes, { includeAudio: true, userId: 'u' }),
    vault: (notes) => service.exportNotesAsVault(notes, { includeAudio: true, userId: 'u', t }),
};

for (const [kind, run] of Object.entries(exporters)) {
    test(`${kind}: every recording is in the archive or named with its reason`, async () => {
        files.set('file:///d/ok.m4a', {});
        files.set('file:///d/added.m4a', {});
        files.set('file:///d/damaged.m4a', { damaged: true });
        files.set('file:///d/old.m4a', { old: Buffer.from('....ftypM4A old').toString('base64') });
        files.set('file:///d/raw.m4a', { old: 'ftyp\u0000\ufffd not base64' });
        voiceRows = [{ note_id: 'Own', file_path: '/d/added.m4a' }, { note_id: 'Lost row', file_path: '/d/gone.m4a' }];
        const notes = [
            note('Own', { has_audio: true, audio_file_path: '/d/ok.m4a' }),
            note('Damaged', { has_audio: true, audio_file_path: '/d/damaged.m4a' }),
            note('Old format', { has_audio: true, audio_file_path: '/d/old.m4a' }),
            note('No format', { has_audio: true, audio_file_path: '/d/raw.m4a' }),
            note('Not downloaded', { has_audio: true, audio_remote: 1, audio_file_path: '' }),
            note('Lost row', { has_audio: true, audio_file_path: '' }),
            note('Text only', { content: 'text' }),
        ];
        const result = await run(notes);
        assert.equal(result.audioFiles, 3);
        assert.deepEqual(result.skippedAudio.map(({ note: name, reason }) => [name, reason]), [
            ['Damaged', 'unreadable'], ['No format', 'unreadable'], ['Not downloaded', 'notOnDevice'], ['Lost row', 'notOnDevice'],
        ]);
        assert.equal(result.exported, notes.length);
        const audio = written[0].entries.filter((entry) => entry.kind === 'encryptedAudio' || entry.kind === 'file');
        assert.deepEqual(audio.map((entry) => entry.kind), ['encryptedAudio', 'encryptedAudio', 'file']);
        // The decrypted copy of the old format went with the export.
        assert.deepEqual([...files.keys()].filter((uri) => uri.includes('export-tmp/')), []);
    });

    test(`${kind}: a database too busy to list the added recordings is told, not taken for none`, async () => {
        files.set('file:///d/ok.m4a', {});
        voiceReadFails = true;
        const result = await run([note('Own', { has_audio: true, audio_file_path: '/d/ok.m4a' })]);
        assert.equal(result.audioFiles, 1);
        assert.deepEqual(result.skippedAudio, [{ note: 'Own', reason: 'unreadable' }]);
    });

    test(`${kind}: the ZIP stays an hour for the app it was given to; a second export neither replaces it nor goes with it`, async () => {
        await run([note('A', { content: 'a' })]);
        await tick(50 * 60_000);
        assert.ok(files.has(shared[0]), 'a slow receiver still has it');
        await run([note('A', { content: 'a' })]);
        assert.equal(path.basename(shared[0]), path.basename(shared[1]));
        assert.notEqual(shared[0], shared[1]);
        await tick(11 * 60_000);
        assert.ok(!files.has(shared[0]), 'an hour is over');
        assert.ok(files.has(shared[1]));
        await tick(50 * 60_000);
        assert.ok(!files.has(shared[1]));
        assert.deepEqual([...files.keys()], []);
    });

    test(`${kind}: finished in the background, the share sheet waits for the app; one that does not open leaves nothing`, async () => {
        appState = 'background';
        const pending = run([note('A', { content: 'a' })]);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(shared.length, 0);
        appState = 'active';
        for (const listener of [...listeners]) listener('active');
        await pending;
        assert.equal(shared.length, 1);
        files.clear();
        shareError = new Error('Another share request is being processed now.');
        await assert.rejects(run([note('A', { content: 'a' })]), /Another share/);
        assert.deepEqual([...files.keys()], []);
    });
}

test('vault: a note with only a title, and a voice note whose recording is not here, are not dropped', async () => {
    const result = await service.exportNotesAsVault([note('Title only'), note('voice', { title: '', has_audio: true, audio_remote: 1 }), note('empty', { title: '' })], { t });
    assert.equal(result.exported, 2);
    const texts = written[0].entries.map((entry) => entry.data);
    assert.match(texts[0], /title: "Title only"/);
    assert.match(texts[1], /Recording \(kept in Vaulto\)/);
});

test('the plan counts recordings that are not on this device', async () => {
    files.set('file:///d/ok.m4a', { size: 800 });
    const plan = await service.planNotesAudio([
        note('here', { has_audio: true, audio_file_path: '/d/ok.m4a' }),
        note('remote', { has_audio: true, audio_remote: 1 }),
        note('protected', { has_audio: true, audio_remote: 1, is_protected: true }),
    ], 'u');
    assert.deepEqual(plan, { files: 1, bytes: 300, missing: 1, noteIds: ['here'] });
});

const pick = (...names) => {
    picked = { canceled: false, assets: names.map((name) => ({ name, uri: `${CACHE}DocumentPicker/${name}`, size: 10 })) };
    names.forEach((name) => files.set(`${CACHE}DocumentPicker/${name}`, { data: `text of ${name}` }));
};

test('import: more notes than fit at once are never dropped in silence', async () => {
    pick('Vaulto.zip', 'extra.md', 'other.md');
    nativeRead = async () => ({ entries: Array.from({ length: 1200 }, (_, i) => ({ name: `${i}.md`, text: `note ${i}` })), tooLarge: 0, unreadable: 0, truncated: false });
    const { notes, problems } = await service.pickNotesToImport();
    assert.equal(notes.length, 1000);
    assert.deepEqual(problems.truncatedArchives, ['Vaulto.zip']);
    assert.equal(problems.notImported, 2);
});

test('import: a damaged ZIP and damaged entries are named; exactly the limit is no problem', async () => {
    pick('Broken.zip', 'Partly.zip', 'ok.md');
    nativeRead = async (uri) => {
        if (uri.includes('Broken')) throw new Error('not a ZIP');
        return { entries: Array.from({ length: 999 }, (_, i) => ({ name: `${i}.md`, text: `note ${i}` })), tooLarge: 0, unreadable: 2, truncated: false };
    };
    const { notes, problems } = await service.pickNotesToImport();
    assert.equal(notes.length, 1000);
    assert.deepEqual(problems, { tooLargeArchives: [], tooLargeEntries: 0, truncatedArchives: [], unreadableFiles: ['Broken.zip'], notImported: 2 });
});

test('import: the picker\'s copies are deleted, files elsewhere are not; cancelling changes nothing', async () => {
    pick('a.md');
    files.set('file:///sdcard/b.md', { data: 'b' });
    picked.assets.push({ name: 'b.md', uri: 'file:///sdcard/b.md' });
    const { notes } = await service.pickNotesToImport();
    assert.equal(notes.length, 2);
    assert.deepEqual([...files.keys()], ['file:///sdcard/b.md']);
    picked = { canceled: true };
    assert.equal(await service.pickNotesToImport(), null);
});

test('without the native modules (iOS) the archive is built with JSZip, and the same reasons are given', async () => {
    const { VaultoZipWriter } = NativeModules;
    delete NativeModules.VaultoZipWriter;
    try {
        const audio = Buffer.from('....ftypM4A small').toString('base64');
        files.set('file:///d/ok.m4a', { old: audio });
        const result = await service.exportNotesAsZip([
            note('Own', { has_audio: true, audio_file_path: '/d/ok.m4a' }),
            note('Remote', { has_audio: true, audio_remote: 1 }),
        ], { includeAudio: true, userId: 'u' });
        assert.deepEqual(result.skippedAudio, [{ note: 'Remote', reason: 'notOnDevice' }]);
        const zip = await JSZip.loadAsync(files.get(shared[0]).data, { base64: true, checkCRC32: true });
        assert.equal(await zip.file('recordings/Own.m4a').async('base64'), audio);
        assert.deepEqual(Object.keys(zip.files).filter((name) => name.endsWith('.md')), ['Own.md', 'Remote.md']);
    } finally {
        NativeModules.VaultoZipWriter = VaultoZipWriter;
    }
});
