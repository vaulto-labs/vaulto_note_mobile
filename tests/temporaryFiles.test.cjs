// Decrypted temporary files: the production sweeps over a fake file system
// (names, times). On-device behaviour of the cache folder is checked in the APK.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const load = (file, imports = {}) => {
    const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)((name) => {
        assert.ok(name in imports, `Unexpected import ${name}`);
        return imports[name];
    }, module, module.exports);
    return module.exports;
};

const CACHE = 'file:///cache/';
const DOCS = 'file:///files/';
function phone(files) {
    const disk = new Map(Object.entries(files)); // decoded URI -> modified (ms)
    const expo = {
        cacheDirectory: CACHE, documentDirectory: DOCS,
        readDirectoryAsync: async (dir) => {
            const names = new Set([...disk.keys()].filter((uri) => uri.startsWith(dir)).map((uri) => uri.slice(dir.length).split('/')[0]));
            if (!names.size) throw new Error('no such directory');
            return [...names];
        },
        getInfoAsync: async (uri) => {
            const at = disk.get(decodeURIComponent(uri));
            return at === undefined ? { exists: false } : { exists: true, modificationTime: at / 1000 };
        },
        deleteAsync: async (uri) => {
            const name = decodeURIComponent(uri);
            for (const key of [...disk.keys()]) if (key === name || key.startsWith(`${name}/`)) disk.delete(key);
        },
    };
    const inUse = load('src/utils/filesInUse.ts', { 'expo-file-system/legacy': expo });
    const temp = load('src/services/temporaryFiles.ts', {
        'react-native': { Platform: { OS: 'android' } }, 'expo-file-system/legacy': expo, '../utils/filesInUse': inUse,
    });
    return { disk, expo, inUse, temp, left: () => [...disk.keys()].sort() };
}

const START = 1798064000000;
const HOUR = 3600_000;
const T = 1798063000000;
const DECRYPTED = [
    `preview_${T}_1.wav`, `phrase_${T}_2.m4a`, `inkplay_${T}_3.ogg`, `embed_${T}_4.mp3`, `temp_${T}_5.aac`,
    `transcription_1798abc-def_${T}_6.wav`, `preview_${T}_7.decrypting`, `preview_${T}.m4a`,
    'audioup_n1_1.bin', 'audiodl_n1.bin', 'temp_0b8f3c1e-1111-4222-8333-444455556666.pcm',
];

test('every name readAudioFile can give a decrypted copy is swept', () => {
    // A new caller with a new prefix is covered as long as the name keeps its shape.
    assert.match(read('src/services/AudioService.ts'), /const tempBase = `\$\{cacheDir\}\$\{sanitizedPrefix\}_\$\{Date\.now\(\)\}_\$\{\+\+this\.playbackCopySequence\}`/);
});

test('the start after a killed process removes its decrypted copies, not this run\'s', async () => {
    const own = CACHE + `preview_${START + 10}_1.wav`;
    const p = phone({
        ...Object.fromEntries(DECRYPTED.map((name) => [CACHE + name, START - 5000])),
        [`${CACHE}whisper-audio/tx-1.wav`]: START - 5000,
        [`${CACHE}ImageManipulator/a.jpg`]: START - 5000,
        [`${CACHE}pdf-pages/page-1-0.jpg`]: START - 5000,
        [`${CACHE}whisper-audio/tx-2.wav`]: START + 5000,
        [own]: START + 5000,
        [`${CACHE}http-cache`]: START - HOUR * 50,
        [`${CACHE}meeting_${T}.m4a`]: START - 5000,
        [`${CACHE}Audio/recording-1.m4a`]: START - 5000,
        [`${CACHE}Audio/recording-2.aac`]: START - 5000,
        [`${CACHE}Audio/.remux_12345.tmp`]: START - 5000, // closing a recording was cut off
        [`${CACHE}Audio/.remux_67890.tmp`]: START + 5000, // closing one now
        [`${CACHE}audio-share/1798063000000-1/a.wav`]: START - 5000,
        [`${DOCS}incoming/shared_1.wav`]: START - 5000,
    });
    await p.temp.sweepLeftoverFiles(START, START + 6000);
    assert.deepEqual(p.left(), [
        `${CACHE}Audio/recording-1.m4a`, `${CACHE}Audio/recording-2.aac`, `${CACHE}Audio/.remux_67890.tmp`, `${CACHE}audio-share/1798063000000-1/a.wav`, `${CACHE}http-cache`,
        `${CACHE}meeting_${T}.m4a`, own, `${CACHE}whisper-audio/tx-2.wav`, `${DOCS}incoming/shared_1.wav`,
    ].sort(), 'recordings to offer back, shared files and other sweeps\' folders stay');
});

test('a file given to another app stays for an hour, then goes', async () => {
    const names = [`${CACHE}мой_план_2026-12-24.md`, `${CACHE}Vaulto-notes-2026-12-24.zip`, `${CACHE}share/drawing-1.pdf`];
    const p = phone(Object.fromEntries(names.map((name) => [name, START - 1000])));
    await p.temp.sweepLeftoverFiles(START, START + 6000);
    assert.equal(p.disk.size, 3);
    await p.temp.sweepLeftoverFiles(START + 2 * HOUR, START + 2 * HOUR);
    assert.equal(p.disk.size, 0);
});

test('"Delete from device" takes everything at once; the copy being played goes when the player closes', async () => {
    const playing = `${CACHE}preview_${START}_9.wav`;
    const everything = [...DECRYPTED.map((n) => CACHE + n), `${CACHE}note_2026-12-24.md`, `${CACHE}Vaulto notes 2026.zip`, `${CACHE}meeting_${T}.m4a`,
        `${CACHE}share/d.png`, `${CACHE}shared/s.m4a`, `${CACHE}audio-share/1-1/a.wav`, `${CACHE}export-tmp/x.zip`, `${CACHE}Audio/r.m4a`,
        `${CACHE}DocumentPicker/n.zip`, `${DOCS}incoming/shared_1.wav`];
    const p = phone({ ...Object.fromEntries(everything.map((n) => [n, START])), [playing]: START, [`${CACHE}http-cache`]: 1, [`${DOCS}incoming/other.wav`]: 1 });
    const close = p.inUse.holdFile(playing);
    await p.temp.eraseTemporaryFiles({ keepIncoming: new Set(['other.wav']) });
    assert.deepEqual(p.left(), [`${CACHE}http-cache`, playing, `${DOCS}incoming/other.wav`].sort());
    close();
    await new Promise(setImmediate);
    assert.equal(p.disk.has(playing), false);
});

test('a running recorder keeps its file; two readers of one file both have to finish', async () => {
    const rec = `${CACHE}Audio/r.m4a`;
    const copy = `${CACHE}phrase_${START}_1.wav`;
    const p = phone({ [rec]: 1, [copy]: 1 });
    const [a, b] = [p.inUse.holdFile(copy), p.inUse.holdFile(copy)];
    await p.temp.eraseTemporaryFiles({ recording: true });
    a(); a();
    await new Promise(setImmediate);
    assert.deepEqual(p.left(), [rec, copy].sort());
    b();
    await new Promise(setImmediate);
    assert.deepEqual(p.left(), [rec]);
});

test('the player holds its file from loading to unloading, and the sweep is started after the first screen', () => {
    const sound = read('src/services/audioPlayback.ts');
    assert.match(sound, /sound\.releaseFile = holdFile\(source\.uri\)/);
    assert.match(sound, /this\.player\.remove\(\);[\s\S]{0,80}this\.releaseFile\?\.\(\)/);
    assert.match(read('src/services/TranscriptionService.ts'), /const release = holdFile\(audioUri\);\s*try \{[\s\S]{0,120}\} finally \{\s*release\(\);/);
    assert.match(read('App.tsx'), /afterFirstScreen\(\(\) => \{\s*void sweepLeftoverFiles\(startupStartedAt\(\)\)/);
});
