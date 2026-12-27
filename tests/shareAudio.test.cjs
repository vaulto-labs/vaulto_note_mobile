// "Send recording…" (notesTransfer.shareNoteAudio) with the real service code
// over a real folder. The device is the boundary: the share sheet, the native
// decryption and the ZIP writer are stand-ins (AudioFileGcm.java and
// ZipWriter.java have their own tests).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL, fileURLToPath } = require('node:url');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const compile = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;

const HOUR = 60 * 60 * 1000;
const WAV = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(64)]);
const M4A = Buffer.concat([Buffer.from('\0\0\0\x18ftypM4A '), Buffer.alloc(64)]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A fresh app: `src` modules compiled as they are, everything native replaced. */
const app = (t, { platform = 'android', free = 1e12 } = {}) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shareaudio-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const cache = `${pathToFileURL(path.join(home, 'cache')).href}/`;
    fs.mkdirSync(path.join(home, 'cache'));
    const p = (uri) => (uri.startsWith('file://') ? fileURLToPath(uri) : uri);
    const env = { shared: [], decrypted: 0, free, appState: 'active', listeners: new Set(), timers: [], cache: path.join(home, 'cache') };

    const FileSystem = {
        cacheDirectory: cache,
        EncodingType: { Base64: 'base64', UTF8: 'utf8' },
        getInfoAsync: async (uri) => {
            if (!fs.existsSync(p(uri))) return { exists: false };
            const stat = fs.statSync(p(uri));
            return { exists: true, isDirectory: stat.isDirectory(), size: env.sizes?.[uri] ?? stat.size, modificationTime: stat.mtimeMs / 1000 };
        },
        readDirectoryAsync: async (uri) => fs.readdirSync(p(uri)),
        makeDirectoryAsync: async (uri) => { fs.mkdirSync(p(uri), { recursive: true }); },
        deleteAsync: async (uri) => { fs.rmSync(p(uri), { recursive: true, force: true }); },
        moveAsync: async ({ from, to }) => { fs.renameSync(p(from), p(to)); },
        writeAsStringAsync: async (uri, data, { encoding }) => { fs.writeFileSync(p(uri), Buffer.from(data, encoding)); },
        getFreeDiskStorageAsync: async () => env.free,
    };
    // A stored recording is its plain bytes here; "locked"/"damaged" ones fail as the native code does.
    const readStored = (uri) => {
        const data = fs.readFileSync(p(uri));
        if (data.equals(Buffer.from('locked'))) throw new Error('E2EE locked');
        if (data.equals(Buffer.from('damaged'))) throw Object.assign(new Error('Invalid ciphertext'), { code: 'BAD_TAG' });
        return data;
    };
    const AudioService = {
        decryptAudioTo: async (uri, target) => {
            env.decrypted += 1;
            await env.gate;
            const data = readStored(uri);
            fs.writeFileSync(p(target), data);
            return data.subarray(0, 48).toString('base64');
        },
        withNativeAudioKey: async (uri, run) => { readStored(uri); return run(uri, 'key'); },
        readAudioBase64: async (uri) => readStored(uri).toString('base64'),
    };
    const VaultoZipWriter = {
        checkEncryptedAudio: async (uri) => ({ head: readStored(uri).subarray(0, 48).toString('base64'), size: 1, crc: 1 }),
        writeZip: async (dst, entries) => { fs.writeFileSync(p(dst), JSON.stringify(entries.map((e) => [e.path, e.kind]))); return 1; },
    };
    const stubs = {
        'react-native': {
            NativeModules: { VaultoZipWriter },
            Platform: { OS: platform },
            AppState: {
                get currentState() { return env.appState; },
                addEventListener: (_event, listener) => { env.listeners.add(listener); return { remove: () => env.listeners.delete(listener) }; },
            },
        },
        'expo-file-system/legacy': FileSystem,
        'expo-sharing': {
            shareAsync: async (uri, options) => {
                if (env.shareError) throw env.shareError;
                env.shared.push({ uri, name: path.basename(p(uri)), file: p(uri), data: fs.readFileSync(p(uri)), ...options });
            },
        },
        'expo-document-picker': {},
        './AudioService': { AudioService },
        './DatabaseService': {},
        '../drawing/DrawingCanvas': {},
        '../drawing/drawingFormat': {},
        '../drawing/paper': {},
        '../i18n/variantLabels': {},
        '../utils/richContent': {},
        '../utils/markdownUtils': {},
        '../utils/audioEmbeds': {},
    };
    const loaded = new Map();
    const load = (file) => {
        if (loaded.has(file)) return loaded.get(file).exports;
        const module = { exports: {} };
        loaded.set(file, module);
        const real = Module.createRequire(file);
        const requireFrom = (name) => {
            if (name in stubs) return stubs[name];
            return name.startsWith('.') ? load(path.join(path.dirname(file), `${name}.ts`)) : real(name);
        };
        const setTimer = (run, ms) => { env.timers.push({ run, ms }); return 0; };
        new Function('require', 'module', 'exports', 'setTimeout', compile(file))(requireFrom, module, module.exports, setTimer);
        return module.exports;
    };
    env.recording = (name, data) => {
        const file = path.join(home, name);
        fs.writeFileSync(file, data);
        return pathToFileURL(file).href;
    };
    env.inShareDir = () => { try { return fs.readdirSync(path.join(env.cache, 'audio-share')); } catch { return []; } };
    env.share = (input) => load(path.join(root, 'src/services/notesTransfer.ts')).shareNoteAudio({ title: 'Лекция: 1/2', createdAt: '2026-12-20T10:00:00', ...input });
    env.files = load(path.join(root, 'src/services/audioShareFiles.ts'));
    env.problem = load(path.join(root, 'src/utils/noteTransferFormat.ts')).shareAudioProblem;
    return env;
};

test('a recording goes out under a readable name with the extension and type of its contents', async (t) => {
    const env = app(t);
    const ready = [];
    const result = await env.share({ paths: [env.recording('a.m4a', WAV)], onPrepared: () => ready.push(env.shared.length) });
    assert.deepEqual(result, { status: 'shared', skipped: 0 });
    assert.equal(env.shared[0].name, 'Лекция 1 2 2026-12-20.wav');
    assert.equal(env.shared[0].mimeType, 'audio/wav');
    assert.ok(env.shared[0].data.equals(WAV));
    assert.deepEqual(ready, [0], 'progress ends before the sheet opens');
    assert.ok(!fs.existsSync(path.join(env.cache, 'export-tmp')), 'nothing decrypted is left in the temp folder');
});

test('the copy outlives the chooser and later shares; it goes an hour later', async (t) => {
    const env = app(t);
    const recording = env.recording('a.m4a', M4A);
    await env.share({ paths: [recording] });
    // The folder's time is some milliseconds before the timer was set.
    await settle();
    await env.share({ paths: [recording] });
    const [first, second] = env.shared;
    assert.equal(first.name, second.name);
    assert.notEqual(first.file, second.file);
    assert.ok(fs.existsSync(first.file) && fs.existsSync(second.file));
    assert.ok(env.timers.length === 1 && env.timers[0].ms > HOUR, 'one timer for the earliest copy');
    assert.equal(await env.files.sweepSharedAudio(Date.now() + HOUR - 5000), 0);
    assert.equal(await env.files.sweepSharedAudio(Date.now() + HOUR + 1), 2);
    assert.deepEqual(env.inShareDir(), []);
});

test('killed after a share: the next start sets the timer again for a copy not yet an hour old', async (t) => {
    const env = app(t);
    const dir = path.join(env.cache, 'audio-share');
    // Left by the killed process 50 minutes ago; no timer of ours knows about it.
    fs.mkdirSync(path.join(dir, `${Date.now() - 50 * 60_000}-1`), { recursive: true });
    assert.equal(await env.files.sweepSharedAudio(), 0);
    assert.equal(env.timers.length, 1);
    assert.ok(env.timers[0].ms > 9 * 60_000 && env.timers[0].ms <= 10 * 60_000 + 1000, String(env.timers[0].ms));
    const realNow = Date.now;
    Date.now = () => realNow() + env.timers[0].ms;
    t.after(() => { Date.now = realNow; });
    env.timers[0].run();
    await settle();
    assert.deepEqual(env.inShareDir(), []);
    assert.equal(env.timers.length, 1, 'nothing left: no more timers');
});

test('the sweep takes old files of earlier versions and folders dated in the future', async (t) => {
    const env = app(t);
    const dir = path.join(env.cache, 'audio-share');
    fs.mkdirSync(path.join(dir, `${Date.now() + 5 * HOUR}-1`), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Old call 100%.m4a'), 'x');
    fs.utimesSync(path.join(dir, 'Old call 100%.m4a'), new Date(), new Date(Date.now() - 2 * HOUR));
    fs.writeFileSync(path.join(dir, 'New call.m4a'), 'x');
    assert.equal(await env.files.sweepSharedAudio(), 2);
    assert.deepEqual(env.inShareDir(), ['New call.m4a']);
});

test('a second tap while one is prepared starts nothing; the next one after it works', async (t) => {
    const env = app(t);
    const recording = env.recording('a.m4a', M4A);
    let open;
    env.gate = new Promise((resolve) => { open = resolve; });
    const first = env.share({ paths: [recording] });
    assert.deepEqual(await env.share({ paths: [recording] }), { status: 'busy', skipped: 0 });
    open();
    assert.equal((await first).status, 'shared');
    assert.equal(env.decrypted, 1);
    assert.equal((await env.share({ paths: [recording] })).status, 'shared');
});

test('several recordings go out as one ZIP; an unreadable one is left out and counted', async (t) => {
    const env = app(t);
    const paths = [env.recording('a', WAV), env.recording('b', 'damaged'), env.recording('c', M4A)];
    assert.deepEqual(await env.share({ paths }), { status: 'shared', skipped: 1 });
    assert.equal(env.shared[0].name, 'Лекция 1 2 2026-12-20.zip');
    assert.equal(env.shared[0].mimeType, 'application/zip');
    assert.deepEqual(JSON.parse(env.shared[0].data), [
        ['Лекция 1 2 2026-12-20 - 1.wav', 'encryptedAudio'],
        ['Лекция 1 2 2026-12-20 - 2.m4a', 'encryptedAudio'],
    ]);
});

test('iOS: several recordings are zipped without the native writer', async (t) => {
    const env = app(t, { platform: 'ios' });
    await env.share({ paths: [env.recording('a', WAV), env.recording('b', M4A)] });
    const zip = await require('jszip').loadAsync(env.shared[0].data);
    const names = Object.keys(zip.files);
    assert.deepEqual(names, ['Лекция 1 2 2026-12-20 - 1.wav', 'Лекция 1 2 2026-12-20 - 2.m4a']);
    assert.ok((await zip.file(names[0]).async('nodebuffer')).equals(WAV));
});

test('what went wrong is told apart, and the next share still works', async (t) => {
    const env = app(t);
    const good = env.recording('good', M4A);
    const failure = (paths) => env.share({ paths }).then(() => assert.fail('shared'), (error) => env.problem(error));
    assert.deepEqual(await env.share({ paths: ['file:///nowhere/a.m4a'] }), { status: 'missing', skipped: 0 });
    assert.equal(await failure([env.recording('l', 'locked')]), 'locked');
    assert.equal(await failure([env.recording('d', 'damaged')]), 'unreadable');
    assert.equal(await failure([env.recording('l2', 'locked'), env.recording('l3', 'locked')]), 'locked');
    env.shareError = new Error('Another share request is being processed now.');
    assert.equal(await failure([good]), 'failed');
    env.shareError = null;
    assert.deepEqual(env.inShareDir(), [], 'a sheet that did not open leaves no copy');
    // 30 MB of audio, 20 MB free: refused before anything is decrypted.
    const before = env.decrypted;
    env.sizes = { [good]: 80 * 1024 * 1024 };
    env.free = 20 * 1024 * 1024;
    assert.equal(await failure([good]), 'noSpace');
    assert.equal(env.decrypted, before);
    // A short one still goes from the same phone.
    env.sizes = {};
    assert.equal((await env.share({ paths: [good] })).status, 'shared');
});

test('prepared in the background: the sheet waits for the app to come back', async (t) => {
    const env = app(t);
    env.appState = 'background';
    const pending = env.share({ paths: [env.recording('a', M4A)] });
    await settle();
    assert.equal(env.shared.length, 0);
    assert.equal(env.listeners.size, 1);
    for (const listener of env.listeners) listener('active');
    assert.equal((await pending).status, 'shared');
    assert.equal(env.listeners.size, 0);
});

test('decryptAudioTo: natively at any size; in JS within its limit; a locked key comes first', async () => {
    const source = fs.readFileSync(path.join(root, 'src/services/AudioService.ts'), 'utf8');
    const start = source.indexOf('    async decryptAudioTo(');
    const method = source.slice(start, source.indexOf('\n    }\n', start) + 6);
    const code = ts.transpileModule(`class Harness {\n${method}\n}\nreturn Harness;`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
    const make = ({ native, locked, writeFails }) => {
        const calls = [];
        const FileSystem = {
            writeAsStringAsync: async (uri, data) => { calls.push(['write', uri, data]); if (writeFails) throw new Error('write failed: ENOSPC (No space left on device)'); },
            deleteAsync: async (uri) => { calls.push(['delete', uri]); },
        };
        const Harness = new Function('Platform', 'AudioServiceClass', 'FileSystem', 'keyHex', 'v3DecryptionKey', 'readStoredHead', code)(
            { OS: 'android' }, { fileUri: (uri) => `file://${uri}` }, FileSystem, (key) => `hex-${key}`,
            async () => { if (locked) throw new Error('E2EE locked'); return null; }, async () => 'v3m.',
        );
        const service = new Harness();
        service.withStoredFile = async (_uri, run) => (native ? run({ decryptFile: async (...args) => { calls.push(['native', ...args]); return { head: 'HEAD' }; } }, 'k') : null);
        service.readAudioBase64 = async (uri) => { calls.push(['js', uri]); return 'A'.repeat(100); };
        return { service, calls };
    };
    const native = make({ native: true });
    assert.equal(await native.service.decryptAudioTo('/a', 't'), 'HEAD');
    assert.deepEqual(native.calls, [['native', 'file:///a', 't', 'hex-k']]);
    const js = make({});
    assert.equal(await js.service.decryptAudioTo('/a', 't'), 'A'.repeat(64));
    assert.deepEqual(js.calls.map(([name]) => name), ['js', 'write']);
    const locked = make({ locked: true });
    await assert.rejects(locked.service.decryptAudioTo('/a', 't'), /E2EE locked/);
    assert.deepEqual(locked.calls, []);
    const full = make({ writeFails: true });
    await assert.rejects(full.service.decryptAudioTo('/a', 't'), /ENOSPC/);
    assert.deepEqual(full.calls.at(-1), ['delete', 't']);
});

test('every locale has the messages of "Send recording…"', () => {
    const dir = path.join(root, 'src/i18n/locales');
    const locales = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
    assert.equal(locales.length, 10);
    const keys = ['audioMissing', 'audioFailed', 'audioPreparing', 'audioNoSpace', 'audioLocked', 'audioUnreadable', 'audioTooLarge', 'audioSkippedCount'];
    const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8')).edit.share;
    for (const name of locales) {
        const share = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).edit.share;
        for (const key of keys) {
            assert.ok(share[key], `${name} ${key}`);
            if (name !== 'en.json') assert.notEqual(share[key], en[key], `${name} ${key}`);
            assert.deepEqual(share[key].match(/\{\{\w+\}\}/g) || [], key === 'audioSkippedCount' ? ['{{count}}'] : [], `${name} ${key}`);
        }
    }
});
