// Host integration tests, NOT Android/UI tests. The production EncryptionContext,
// SyncService, DatabaseService, AudioService and storage run against real SQLite,
// real files and real crypto; only the gateway, React and native modules are
// stand-ins. Each test takes the account's master key away (encryption turned off
// here or elsewhere, a new key generation, a reset, a sign-out) and checks that
// what was under it is still readable by a freshly started app without that key.
const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const at = (file) => path.join(root, file);
const USER = 'alice';
const DOC = 'file:///data/files/';
const AUDIO = `${DOC}audio/`;
const compiled = new Map();
if (!process.env.VERBOSE) for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const nodeGcm = (key, nonce, data) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
};
/** The text encrypt() writes, under any key and v3 prefix. */
const seal = (text, key, prefix = 'v3m.') => {
    const nonce = crypto.randomBytes(12);
    return `${prefix}${nonce.toString('hex')}.${nodeGcm(key, nonce, Buffer.from(text)).toString('hex')}`;
};

/** What outlives the app process: database, files, key store, settings, and the server. */
function phone() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyremoval-'));
    fs.mkdirSync(path.join(dir, 'data/files/audio'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
    const real = (uri) => path.join(dir, decodeURIComponent(uri.replace(/^file:\/\//, '')));
    return {
        dir, real, database: new DatabaseSync(':memory:'), secrets: new Map(), values: new Map(),
        server: gateway(), native: true,
        hook: { sql: null, native: null, write: null, secret: null },
        keyBackup: new Map(),
        nativeRuns: [],
        close() { this.database.close(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

/** End-to-end encrypted audio as it lies on the server. */
const isSealedAudio = (data) => data?.subarray(0, 4).toString() === 'VAE1';

/** The gateway's sync and encryption rules this flow depends on. */
function gateway() {
    const s = {
        notes: new Map(), improvements: new Map(), audio: new Map(), seq: 0, requests: [],
        mode: 'e2ee', epoch: 1, generation: 1, transition: null, token: null, bundle: null, log: [],
        state(token) {
            return {
                enc_mode: s.mode, key_epoch: s.epoch, vault_generation: s.generation,
                transition_state: s.transition, transition_owned: !!s.transition && token === s.token,
            };
        },
        sync(request) {
            if (s.offline) throw new Error('Network Error');
            s.requests.push(request);
            const out = { updated: [], conflicts: [], improvement_updates: [], improvement_conflicts: [] };
            const apply = (store, change, echo, conflicts) => {
                const before = store.get(change.id);
                const texts = [change.content_ciphertext, change.title, change.encrypted_title, change.transcription_ciphertext].filter(Boolean);
                if (!change.deleted && texts.some((text) => /^v[23]m?\./.test(text)) !== (s.mode === 'e2ee')) {
                    conflicts.push({ id: change.id, note_id: change.note_id, error: s.mode === 'e2ee' ? 'encryption_required' : 'encryption_disabled', server_enc_mode: s.mode, server_key_epoch: s.epoch });
                    return;
                }
                const guarded = change.note_id ? s.notes.get(change.note_id)?.is_protected : change.is_protected;
                if (guarded && !change.deleted && texts.some((text) => !/^v[23]m?\./.test(text))) {
                    conflicts.push({ id: change.id, note_id: change.note_id, error: 'protected_requires_encryption' });
                    return;
                }
                if (before && before.version !== change.base_version) {
                    conflicts.push({ id: change.id, note_id: change.note_id, error: 'version_conflict', server_version: before.version });
                    return;
                }
                const row = {
                    ...before, ...change, version: (before?.version ?? 0) + 1, server_seq: ++s.seq, updated_at: change.client_updated_at,
                    ...(change.deleted ? { content_ciphertext: '', title: null, encrypted_title: null } : {}),
                };
                store.set(change.id, row);
                // Deleting a note drops its recording, but not its versions: they are rows of their own.
                if (change.deleted) s.audio.delete(change.id);
                echo.push(row);
            };
            for (const change of request.changes) apply(s.notes, change, out.updated, out.conflicts);
            for (const change of request.improvement_changes) apply(s.improvements, change, out.improvement_updates, out.improvement_conflicts);
            const since = (store) => [...store.values()].filter((row) => row.server_seq > (request.since_seq ?? 0));
            return {
                ...out, server_changes: since(s.notes).map((n) => ({
                    ...n, audio_available: s.audio.has(n.id),
                    ...(s.audio.has(n.id) ? { audio_size_bytes: s.audio.get(n.id).length, audio_enc_scheme: isSealedAudio(s.audio.get(n.id)) ? 'e2ee' : 'none' } : {}),
                })),
                improvement_changes: since(s.improvements), next_cursor: s.seq, ...s.state(request.transition_token),
            };
        },
        encryptedLeft: () => [...s.notes.values(), ...s.improvements.values()].filter((row) => !row.deleted
            && ([row.content_ciphertext, row.title, row.encrypted_title, row.transcription_ciphertext].some((text) => /^v[23]m?\./.test(text ?? ''))
                || isSealedAudio(s.audio.get(row.id)))).map((row) => row.id),
    };
    return s;
}

/** One run of the app. A second one over the same phone is a restart: nothing in memory is left. */
function launch(p, { user = USER, signedIn = true } = {}) {
    const cache = new Map();
    const { server, hook, real, database } = p;
    let dead = false;
    /** After kill() nothing of this run reaches the phone any more. */
    const alive = async () => { if (dead) await new Promise(() => {}); };
    const sql = async (kind, text, params = []) => {
        await alive();
        if (hook.sql) await hook.sql(text, params);
        await alive();
        const statement = database.prepare(text);
        return kind === 'run' ? statement.run(...params) : kind === 'all' ? statement.all(...params) : statement.get(...params) ?? null;
    };
    const sqlite = {
        runAsync: (t, q) => sql('run', t, q), getAllAsync: (t, q) => sql('all', t, q), getFirstAsync: (t, q) => sql('get', t, q),
        withTransactionAsync: (task) => task(),
    };
    const enoent = (uri) => Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
    const FileSystem = {
        documentDirectory: DOC, cacheDirectory: 'file:///cache/',
        getInfoAsync: async (uri) => {
            await alive();
            if (!fs.existsSync(real(uri))) return { exists: false, isDirectory: false };
            const stat = fs.statSync(real(uri));
            return { exists: true, isDirectory: stat.isDirectory(), size: stat.size, modificationTime: stat.mtimeMs / 1000, uri };
        },
        makeDirectoryAsync: async (uri) => { fs.mkdirSync(real(uri), { recursive: true }); },
        readDirectoryAsync: async (uri) => fs.readdirSync(real(uri)),
        readAsStringAsync: async (uri, { encoding = 'utf8', position = 0, length } = {}) => {
            await alive();
            if (!fs.existsSync(real(uri))) throw enoent(uri);
            const data = fs.readFileSync(real(uri));
            return (length === undefined ? data : data.subarray(position, position + length)).toString(encoding);
        },
        writeAsStringAsync: async (uri, text, { encoding = 'utf8' } = {}) => {
            await alive();
            if (hook.write) hook.write(uri, text);
            fs.writeFileSync(real(uri), Buffer.from(text, encoding));
        },
        moveAsync: async ({ from, to }) => { await alive(); fs.renameSync(real(from), real(to)); },
        deleteAsync: async (uri, { idempotent } = {}) => {
            await alive();
            if (!fs.existsSync(real(uri)) && !idempotent) throw enoent(uri);
            fs.rmSync(real(uri), { force: true });
        },
        createUploadTask: (url, uri) => ({
            uploadAsync: async () => { await alive(); server.audio.set(url, fs.readFileSync(real(uri))); return { status: 200 }; },
            cancelAsync: async () => {},
        }),
        createDownloadResumable: (url, uri) => ({
            downloadAsync: async () => {
                await alive();
                if (server.offline || server.audioDown) throw new Error('Network Error');
                fs.writeFileSync(real(uri), server.audio.get(url));
                return { status: 200 };
            },
            cancelAsync: async () => {},
        }),
    };
    // AudioFileGcm.java's contract (its own bytes: tests/audioFileGcm.test.cjs).
    const failure = (code, message) => Object.assign(new Error(message), { code });
    const openFile = (src, keyHex) => {
        if (!fs.existsSync(real(src))) throw failure('FAILED', 'ENOENT (No such file or directory)');
        const match = /^v3[md]?\.([0-9a-f]{24})\.((?:[0-9a-f]{2}){16,})$/.exec(fs.readFileSync(real(src), 'utf8'));
        if (!match) throw failure('UNSUPPORTED', 'not v3');
        const data = Buffer.from(match[2], 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(match[1], 'hex'));
        decipher.setAuthTag(data.subarray(-16));
        try {
            return Buffer.from(Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString(), 'base64');
        } catch { throw failure('BAD_TAG', 'Invalid ciphertext'); }
    };
    const writeFile = async (dst, data, raw, op) => {
        fs.writeFileSync(`${real(dst)}.part`, String(data).slice(0, 40));
        try {
            if (hook.native) await hook.native(op, dst);
            await alive();
            fs.writeFileSync(`${real(dst)}.part`, data);
            fs.renameSync(`${real(dst)}.part`, real(dst));
        } catch (error) { fs.rmSync(`${real(dst)}.part`, { force: true }); throw error; }
        if (!dst.includes('afc_check_')) p.nativeRuns.push(`${op} ${path.basename(dst)}`);
        const base64 = raw.toString('base64');
        return { sha256: crypto.createHash('sha256').update(base64).digest('hex'), size: raw.length, head: base64.slice(0, 64) };
    };
    const localText = (raw, keyHex, prefix) => seal(raw.toString('base64'), Buffer.from(keyHex, 'hex'), prefix);
    const unseal = (data, master) => {
        if (!master || !isSealedAudio(data)) return data;
        const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(master, 'hex'), data.subarray(4, 16));
        decipher.setAuthTag(data.subarray(-16));
        return Buffer.concat([decipher.update(data.subarray(16, -16)), decipher.final()]);
    };
    const nativeAudio = {
        encryptFile: async (src, dst, key, prefix) => { const raw = fs.readFileSync(real(src)); return writeFile(dst, localText(raw, key, prefix), raw, 'encrypt'); },
        decryptFile: async (src, dst, key) => { const raw = openFile(src, key); return writeFile(dst, raw, raw, 'decrypt'); },
        toUpload: async (src, dst, key, master) => {
            const raw = openFile(src, key);
            const nonce = crypto.randomBytes(12);
            return writeFile(dst, master ? Buffer.concat([Buffer.from('VAE1'), nonce, nodeGcm(Buffer.from(master, 'hex'), nonce, raw)]) : raw, raw, 'upload');
        },
        fromDownload: async (src, dst, master, key, prefix) => { const raw = unseal(fs.readFileSync(real(src)), master); return writeFile(dst, localText(raw, key, prefix), raw, 'download'); },
        reencryptFile: async (src, dst, oldKey, newKey, prefix) => { const raw = openFile(src, oldKey); return writeFile(dst, localText(raw, newKey, prefix), raw, 'reencrypt'); },
    };

    p.modules = { VaultoAudioFileCrypto: nativeAudio };

    // React with real state, callbacks and memos between renders; effects run in render(), when their deps changed.
    const cells = [];
    let cursor = 0;
    let effects = [];
    const changed = (before, deps) => !before || !deps || deps.some((dep, i) => !Object.is(dep, before[i]));
    const cell = (init) => { const i = cursor++; if (!(i in cells)) cells[i] = init(); return i; };
    const react = {
        createContext: () => ({ Provider: 'Provider' }), createElement: (type, props) => ({ type, props }), useContext: () => ({}),
        useState: (initial) => {
            const i = cell(() => (typeof initial === 'function' ? initial() : initial));
            return [cells[i], (next) => { cells[i] = typeof next === 'function' ? next(cells[i]) : next; }];
        },
        useRef: (current) => cells[cell(() => ({ current }))],
        useEffect: (effect, deps) => {
            const own = cells[cell(() => ({}))];
            if (!own.ran || changed(own.deps, deps)) effects.push(() => { own.cleanup?.(); Object.assign(own, { ran: true, deps, cleanup: effect() }); });
        },
        useCallback: (fn, deps) => react.useMemo(() => fn, deps),
        useMemo: (make, deps) => {
            const own = cells[cell(() => ({}))];
            if (changed(own.deps, deps)) Object.assign(own, { deps, value: make() });
            return own.value;
        },
    };
    react.default = react;
    const overrides = {
        'react-native': {
            Platform: { OS: 'android' }, NativeModules: {
                ...(p.native ? { VaultoAudioFileCrypto: nativeAudio } : {}),
                KeyBackup: {
                    store: async (account, secret) => { p.keyBackup.set(account, secret); return { cloud: true }; },
                    retrieve: async (account) => p.keyBackup.get(account) ?? null, remove: async (account) => p.keyBackup.delete(account),
                },
            }, PermissionsAndroid: {},
            AppState: { addEventListener: () => ({ remove() {} }) }, InteractionManager: { runAfterInteractions: (fn) => fn() },
        },
        '@react-native-community/netinfo': { addEventListener: () => () => {}, fetch: async () => null },
        react, 'expo-audio': {}, 'expo-file-system/legacy': FileSystem, 'expo-sqlite': { openDatabaseAsync: async () => sqlite },
        'expo-crypto': {
            getRandomBytesAsync: async (n) => new Uint8Array(crypto.randomBytes(n)), randomUUID: () => crypto.randomUUID(),
            CryptoDigestAlgorithm: { SHA256: 'SHA256' },
            digestStringAsync: async (_algorithm, text) => crypto.createHash('sha256').update(text).digest('hex'),
        },
        'expo-secure-store': {
            getItemAsync: async (key) => { hook.secret?.('get', key); return p.secrets.get(key) ?? null; },
            // Like the Android store: a write the disk did not take is not an error.
            setItemAsync: async (key, value) => { await alive(); if (hook.secret?.('set', key) !== 'dropped') p.secrets.set(key, value); },
            deleteItemAsync: async (key) => { await alive(); if (hook.secret?.('delete', key) !== 'dropped') p.secrets.delete(key); },
        },
        '@react-native-async-storage/async-storage': {
            getItem: async (key) => p.values.get(key) ?? null,
            setItem: async (key, value) => { await alive(); p.values.set(key, value); },
            removeItem: async (key) => { await alive(); p.values.delete(key); },
            getAllKeys: async () => [...p.values.keys()],
            multiSet: async (pairs) => { await alive(); pairs.forEach(([key, value]) => p.values.set(key, value)); },
            multiRemove: async (keys) => { await alive(); keys.forEach((key) => p.values.delete(key)); },
        },
        [at('src/hooks/useAuth.ts')]: { useAuth: () => ({ userId: user, isGuest: false, isAuthenticated: signedIn }) },
        [at('src/api/notes.ts')]: { notesApi: { sync: async (request) => { await alive(); return server.sync(request); } } },
        [at('src/api/audio.ts')]: {
            audioApi: {
                getUploadUrl: async (id) => ({ url: id, upload_id: id, headers: {}, max_size_bytes: 64 * 1024 * 1024, required_enc_scheme: server.mode === 'e2ee' ? 'e2ee' : 'none', key_epoch: server.epoch, vault_generation: server.generation }),
                commit: async () => ({}),
                getDownloadUrl: async (id) => {
                    if (server.offline || server.audioDown) throw new Error('Network Error');
                    if (!server.audio.has(id)) throw Object.assign(new Error('404'), { response: { status: 404 } });
                    const data = server.audio.get(id);
                    return { url: id, size_bytes: data.length, enc_scheme: isSealedAudio(data) ? 'e2ee' : 'none' };
                },
            },
        },
        [at('src/api/e2ee.ts')]: {
            E2EEEnableConflictError: class extends Error {},
            e2eeApi: {
                fetchState: async (token) => { await alive(); if (server.offline) throw new Error('Network Error'); return server.state(token); },
                fetchKeyBundle: async () => server.bundle,
                setConfig: async () => {},
                enableWithBundle: async (bundle, _epoch, _seq, token) => {
                    await alive();
                    if (server.mode !== 'e2ee') Object.assign(server, { mode: 'e2ee', epoch: server.epoch + 1, transition: 'enabling_e2ee', token, bundle });
                    return server.state(token);
                },
                disableAtSnapshot: async (_epoch, seq, token) => {
                    await alive();
                    if (server.mode === 'e2ee' && seq !== server.seq) throw new Error('server_changed');
                    server.log.push('disable');
                    if (server.mode === 'e2ee') Object.assign(server, { mode: 'off', epoch: server.epoch + 1, transition: 'disabling_e2ee', token });
                    return server.state(token);
                },
                validateDataMode: async (mode) => {
                    await alive();
                    const encrypted = server.encryptedLeft();
                    const plain = [...server.notes.values()].filter((note) => !note.deleted && (!/^v[23]m?\./.test(note.content_ciphertext ?? '')
                        || (server.audio.has(note.id) && !isSealedAudio(server.audio.get(note.id)))));
                    if (mode === 'e2ee' ? plain.length : encrypted.length) throw new Error('data_mode_incomplete');
                    Object.assign(server, { transition: null, token: null });
                },
                deleteKeyBundle: async () => { await alive(); server.log.push('delete bundle'); server.bundle = null; return 'deleted'; },
                resetSyncData: async () => {
                    await alive();
                    for (const row of [...server.notes.values(), ...server.improvements.values()]) Object.assign(row, { deleted: true, version: row.version + 1, server_seq: ++server.seq, content_ciphertext: '' });
                    Object.assign(server, { mode: 'off', epoch: server.epoch + 1, generation: server.generation + 1, bundle: null });
                    return server.state();
                },
            },
        },
        [at('src/api/auth.ts')]: { authApi: { anonymousAuth: async () => { throw new Error('offline'); }, getProfile: async () => { throw new Error('Network Error'); } } },
        [at('src/api/tokenRefresh.ts')]: { freshAccessToken: async () => null },
        [at('src/utils/deviceIdentity.ts')]: { getDeviceId: async () => 'phone', getPlatformName: () => 'android' },
        [at('src/utils/authEvents.ts')]: { onUnauthorized: { subscribe: () => () => {} } },
        [at('src/services/guestAttestation.ts')]: { warmUpGuestAttestation: () => {} },
        [at('src/services/cloudAIConsent.ts')]: { prefetchCloudAIProvider: () => {} },
        [at('src/widgets/widgetBridge.ts')]: { clearWidgetSnapshots: async () => {} },
    };
    function load(file) {
        const resolved = path.resolve(root, file);
        if (overrides[resolved]) return overrides[resolved];
        if (cache.has(resolved)) return cache.get(resolved).exports;
        const module = { exports: {} };
        cache.set(resolved, module);
        const localRequire = createRequire(resolved);
        const requireApp = (request) => {
            if (overrides[request]) return overrides[request];
            if (request.startsWith('.')) {
                const base = path.resolve(path.dirname(resolved), request);
                for (const suffix of ['.ts', '.tsx']) if (overrides[base + suffix]) return overrides[base + suffix];
                for (const suffix of ['.ts', '.tsx', '/index.ts']) if (fs.existsSync(base + suffix)) return load(base + suffix);
            }
            return localRequire(request);
        };
        if (!compiled.has(resolved)) {
            compiled.set(resolved, ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
                fileName: resolved,
                compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
            }).outputText);
        }
        vm.runInThisContext(`(function(require, module, exports) { ${compiled.get(resolved)}\n})`, { filename: resolved })(requireApp, module, module.exports);
        return module.exports;
    }
    const { syncService } = load('src/services/SyncService.ts');
    Object.assign(syncService, { currentUserId: user, isAuthenticated: signedIn, currentKeyEpoch: server.epoch, currentVaultGeneration: server.generation });
    const app = {
        load, syncService,
        db: load('src/services/DatabaseService.ts'), crypto: load('src/crypto/encryption.ts'), e2ee: load('src/crypto/e2ee.ts'),
        audio: load('src/services/AudioService.ts').AudioService, queue: load('src/services/pendingTranscriptions.ts'),
        /** The context as the next render sees it. */
        get encryption() {
            cursor = 0;
            effects = [];
            return load('src/context/EncryptionContext.tsx').EncryptionProvider({ children: null }).props.value;
        },
        /** What the provider does when the app opens: load the encryption state. */
        async open() {
            const deadline = Date.now() + 60_000;
            while (app.render().status === 'loading') {
                if (Date.now() > deadline) throw new Error('the encryption state never loaded');
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            return app.render();
        },
        /** One render with its effects, as after a state change. */
        render() {
            const value = app.encryption;
            for (const effect of effects) effect();
            return value;
        },
        /** Another provider rendered once, its useState values given in order. */
        renderWith(states, render) {
            const { useState, useRef } = react;
            let i = 0;
            Object.assign(react, { useState: (initial) => [i < states.length ? states[i++] : initial, () => {}], useRef: (current) => ({ current }) });
            try { return render(); } finally { Object.assign(react, { useState, useRef }); }
        },
        async note(id) { return (await app.db.getNotesLocal(user)).find((note) => note.id === id); },
        async played(uri) { return Buffer.from(await app.audio.readAudioBase64(uri), 'base64').toString(); },
        /** The process dies: whatever is running never comes back. */
        kill() {
            dead = true; syncService.syncEnabled = false; clearTimeout(syncService.syncTimeout);
            // Whoever polled for a pass that died with the run would keep the test process alive.
            Object.assign(syncService, { isSyncing: false, audioSyncInProgress: false });
        },
    };
    apps.push(app);
    return app;
}
const apps = [];
test.afterEach(() => { while (apps.length) apps.pop().kill(); });

const secretOf = (p, part) => [...p.secrets.keys()].filter((key) => key.includes(part));
const row = (p, sql, ...params) => p.database.prepare(sql).get(...params);
const headOf = (p, uri) => fs.readFileSync(p.real(uri), 'utf8').slice(0, 4);

/** An encrypted account opened on this phone, its key kept here. */
async function encrypted(p, key = new Uint8Array(crypto.randomBytes(32)), options = {}) {
    const a = launch(p, options);
    const { storage } = a.load('src/utils/storage.ts');
    const bundle = await a.e2ee.wrapMasterKey(key, a.e2ee.recoveryCodeFromMasterKey(key), 'recovery_code');
    p.server.bundle = bundle;
    await storage.setKeyBundle(USER, bundle);
    await storage.setStoredMasterKey(USER, Buffer.from(key).toString('hex'));
    await storage.setCryptoMode('e2ee', USER);
    await storage.setSyncEnabled(true, USER);
    await storage.setKeyEpoch(USER, p.server.epoch);
    await storage.setVaultGeneration(USER, p.server.generation);
    a.e2ee.setMasterKey(key);
    a.crypto.setCryptoMode('e2ee');
    a.syncService.syncEnabled = true;
    a.key = key;
    return a;
}
const record = async (p, a, sound) => {
    // saveAudioFile names files by the millisecond.
    await new Promise((resolve) => setTimeout(resolve, 3));
    fs.mkdirSync(path.join(p.dir, 'cache/Audio'), { recursive: true });
    fs.writeFileSync(path.join(p.dir, 'cache/Audio/rec.m4a'), sound);
    return a.audio.saveAudioFile('file:///cache/Audio/rec.m4a');
};
/** One of everything the master key protects on a phone. */
async function fill(p, a) {
    const files = {};
    for (const name of ['synced', 'local', 'extra', 'trashed', 'part', 'unnamed']) files[name] = await record(p, a, `sound of ${name}`);
    for (const uri of Object.values(files)) assert.equal(headOf(p, uri), 'v3m.');
    const now = new Date().toISOString();
    await a.db.saveNoteLocal(USER, { id: 'n1', title: 'Synced', content: 'synced text', has_audio: true, audio_file_path: files.synced, synced: 0, dirty: true });
    await a.db.saveImprovementLocal(USER, { id: 'v1', note_id: 'n1', encrypted_content: await a.crypto.encrypt('summary'), synced: 0, dirty: true });
    await a.db.saveNoteLocal(USER, { id: 'l1', title: 'Local', content: 'never leaves this phone', storage_scope: 'local_only', has_audio: true, audio_file_path: files.local, synced: 0 });
    await a.db.saveVoiceRecordingLocal(USER, { id: 'r1', note_id: 'l1', file_path: files.extra, duration: 2, transcription: 'said here', created_at: now });
    await a.db.saveTrashEntry(USER, { id: 't1', title: 'Trashed', content: 'may come back', recordings: [{ file_path: files.trashed, duration: 1 }], deleted_at: now });
    await a.queue.enqueuePendingTranscription(USER, { noteId: 'l1', recordingId: 'r1', variantId: 'original', segments: [files.part], segmentsEncrypted: true });
    return files;
}
async function assertAllReadable(p, files) {
    assert.deepEqual(secretOf(p, 'master_key'), [], 'the master key is gone');
    assert.deepEqual(secretOf(p, 'key_bundle'), [], 'and its bundle');
    const a = launch(p);
    for (const [name, uri] of Object.entries(files)) assert.equal(await a.played(uri), `sound of ${name}`);
    assert.equal((await a.note('n1')).content, 'synced text');
    assert.equal((await a.note('n1')).improvements[0].content, 'summary');
    const local = await a.note('l1');
    assert.equal(local.content, 'never leaves this phone');
    assert.equal(local.storage_scope, 'local_only');
    assert.equal(local.voice_files[0].transcription, 'said here');
    assert.deepEqual((await a.db.getTrashEntries(USER)).map((entry) => entry.content), ['may come back']);
}
const assertNothingLocalSent = (p) => {
    const sent = JSON.stringify(p.server.requests);
    for (const text of ['never leaves', 'said here', 'may come back', '"l1"', '"t1"']) assert.ok(!sent.includes(text), text);
};
const incomplete = { name: 'EncryptionRescueIncompleteError' };
const noSpace = () => { throw Object.assign(new Error('write failed: ENOSPC (No space left on device)'), { code: 'FAILED' }); };

test('turning encryption off keeps recordings, the trash and local notes readable', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        const result = await a.encryption.resetEncryption();
        assert.deepEqual(result, { purged: true, syncSucceeded: true });
        assert.equal(p.server.notes.get('n1').content_ciphertext, 'synced text');
        assert.equal(p.server.audio.get('n1').toString(), 'sound of synced');
        assertNothingLocalSent(p);
        a.kill();
        await assertAllReadable(p, files);
        assert.deepEqual(fs.readdirSync(p.real(AUDIO)).filter((name) => name.endsWith('.part')), []);
    } finally { p.close(); }
});

test('no space for a recording: encryption stays on, the key stays, the next try goes on from there', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        let done = 0;
        p.hook.native = (op) => { if (op === 'reencrypt' && done++ === 2) noSpace(); };
        await assert.rejects(a.encryption.resetEncryption(), incomplete);
        assert.equal(p.server.mode, 'e2ee', 'nothing was changed on the server');
        assert.deepEqual(p.server.log, []);
        assert.equal(secretOf(p, 'master_key').length, 1);
        assert.equal(secretOf(p, 'key_bundle').length, 1);
        for (const [name, uri] of Object.entries(files)) assert.equal(await a.played(uri), `sound of ${name}`);
        const message = a.load('src/utils/errorMessage.ts').getErrorMessage(new Error('encryption_rescue_incomplete'));
        assert.match(message, /key was kept/);

        p.hook.native = null;
        const before = p.nativeRuns.filter((run) => run.startsWith('reencrypt'));
        assert.equal(before.length, 2);
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        const all = p.nativeRuns.filter((run) => run.startsWith('reencrypt'));
        assert.equal(all.length, new Set(all).size, 'no recording was done twice');
        a.kill();
        await assertAllReadable(p, files);
    } finally { p.close(); }
});

test('the app killed in the middle of turning encryption off finishes after a restart', async () => {
    for (const stage of ['a recording', 'a note after the server switched', 'the trash']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const files = await fill(p, a);
            const died = new Promise((resolve) => {
                const die = () => { a.kill(); resolve(); return new Promise(() => {}); };
                let recordings = 0;
                if (stage === 'a recording') p.hook.native = (op) => (op === 'reencrypt' && ++recordings === 3 ? die() : undefined);
                else p.hook.sql = (sql) => ((stage === 'the trash' ? /^UPDATE trash SET payload/ : /^\s*UPDATE note_improvements SET encrypted_title/).test(sql) ? die() : undefined);
            });
            await Promise.race([died, a.encryption.resetEncryption().catch(() => {})]);
            Object.assign(p.hook, { native: null, sql: null });
            assert.equal(secretOf(p, 'master_key').length, 1, `${stage}: the key is still here`);

            const b = launch(p);
            await b.open();
            for (let i = 0; i < 1500 && (secretOf(p, 'master_key').length || b.render().status !== 'uninitialized'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
            assert.deepEqual(p.server.encryptedLeft(), [], stage);
            assertNothingLocalSent(p);
            b.kill();
            await assertAllReadable(p, files);
        } finally { p.close(); }
    }
});

test('turning encryption off, interrupted while the recordings go up, sends only the rest after a restart', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
        for (const id of ids) {
            await a.db.saveNoteLocal(USER, { id, title: id, content: `text ${id}`, has_audio: true, audio_file_path: await record(p, a, `sound of ${id}`), synced: 0, dirty: true });
        }
        await a.syncService.syncNow('manual');
        await a.syncService.syncAudioNowAndWait();
        assert.equal(p.server.encryptedLeft().length, 5);
        const plain = () => ids.filter((id) => !isSealedAudio(p.server.audio.get(id)));
        await Promise.race([
            new Promise((resolve) => { p.hook.native = (op) => (op === 'upload' && plain().length === 3 ? (a.kill(), resolve(), new Promise(() => {})) : undefined); }),
            a.encryption.resetEncryption().catch(() => {}),
        ]);
        p.hook.native = null;
        const done = plain();
        assert.equal(done.length, 3);

        const sentBefore = p.nativeRuns.length;
        const b = launch(p);
        await b.open();
        for (let i = 0; i < 1500 && (secretOf(p, 'master_key').length || b.render().status !== 'uninitialized'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(p.server.encryptedLeft(), []);
        assert.deepEqual(secretOf(p, 'master_key'), [], 'it finished');
        const again = p.nativeRuns.slice(sentBefore).filter((run) => run.startsWith('upload'));
        for (const id of done) assert.ok(!again.some((run) => run.includes(`audioup_${id}_`)), `${id} was sent twice`);
        for (const id of ids) assert.equal(p.server.audio.get(id).toString(), `sound of ${id}`);
        b.kill();
    } finally { p.close(); }
});

test('turning encryption on, interrupted while the recordings go up, sends only the rest after a restart', async () => {
    const p = phone();
    try {
        const a = launch(p);
        const { storage } = a.load('src/utils/storage.ts');
        Object.assign(p.server, { mode: 'off', epoch: 0 });
        await storage.setCryptoMode('local', USER);
        await storage.setSyncEnabled(true, USER);
        a.crypto.setCryptoMode('local');
        Object.assign(a.syncService, { syncEnabled: true, currentKeyEpoch: 0 });
        const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
        for (const id of ids) {
            await a.db.saveNoteLocal(USER, { id, title: id, content: `text ${id}`, has_audio: true, audio_file_path: await record(p, a, `sound of ${id}`), synced: 0, dirty: true });
        }
        await a.syncService.syncNow('manual');
        await a.syncService.syncAudioNowAndWait();
        const sealed = () => ids.filter((id) => isSealedAudio(p.server.audio.get(id)));
        assert.equal(p.server.audio.size, 5);
        assert.deepEqual(sealed(), []);
        await Promise.race([
            new Promise((resolve) => { p.hook.native = (op) => (op === 'upload' && sealed().length === 3 ? (a.kill(), resolve(), new Promise(() => {})) : undefined); }),
            a.encryption.enableE2EEWithRecoveryKey().catch(() => {}),
        ]);
        p.hook.native = null;
        const done = sealed();
        assert.equal(done.length, 3);

        const sentBefore = p.nativeRuns.length;
        const b = launch(p);
        await b.open();
        for (let i = 0; i < 1500 && (p.server.transition || sealed().length < 5); i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(sealed().length, 5);
        assert.equal(p.server.transition, null, 'it finished');
        const again = p.nativeRuns.slice(sentBefore).filter((run) => run.startsWith('upload'));
        for (const id of done) assert.ok(!again.some((run) => run.includes(`audioup_${id}_`)), `${id} was sent twice`);
        b.kill();
    } finally { p.close(); }
});

test('a full pull is full also when another sync was running, and recordings already sent are not sent again', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const ids = ['m1', 'm2', 'm3'];
        for (const id of ids) {
            await a.db.saveNoteLocal(USER, { id, title: id, content: `text ${id}`, has_audio: true, audio_file_path: await record(p, a, `sound of ${id}`), synced: 0, dirty: true });
        }
        await a.syncService.syncNowAndWait('manual', true);
        await a.syncService.syncAudioNowAndWait();
        await a.syncService.syncNowAndWait('manual', true); // the cursor is past all of them
        // As after a restart: what the server has is known only from its answers.
        for (const id of ids) p.server.audio.set(id, Buffer.from(`sound of ${id}`));
        a.syncService.plainServerAudio.clear();

        const from = p.server.requests.length;
        // The other sync has read its cursor and waits for the answer.
        const { sync } = p.server;
        let pull;
        p.server.sync = (request) => {
            p.server.sync = sync;
            pull = a.syncService.pullAllFromServer(USER);
            return new Promise((resolve) => setTimeout(() => resolve(sync(request)), 300));
        };
        await a.syncService.syncNow('auto');
        await pull;
        const asked = p.server.requests.slice(from).map((request) => request.since_seq);
        assert.equal(asked.length, 2);
        assert.ok(asked[0] > 0, 'the running one goes on from its cursor');
        assert.equal(asked[1], 0, 'the pull starts from the beginning');

        await a.syncService.markAllLocalAudioForResync(USER, { keepPlain: true });
        const notes = await a.db.getNotesLocal(USER);
        for (const id of ids) assert.equal(notes.find((note) => note.id === id).audio_synced, 1, `${id} would be sent again`);
        a.kill();
    } finally { p.close(); }
});

test('an audio pass of many minutes is waited for while it moves, and not when it stands still', async () => {
    const p = phone();
    const realNow = Date.now;
    try {
        const a = await encrypted(p);
        const service = a.syncService;
        for (const moves of [true, false]) {
            let clock = realNow();
            const started = clock;
            Date.now = () => (clock += 20000);
            service.audioSyncInProgress = true;
            service.audioSyncProgressAt = clock;
            const pass = setInterval(() => {
                if (moves) service.audioSyncProgressAt = clock;
                if (moves && clock - started > 40 * 60000) service.audioSyncInProgress = false;
            }, 50);
            try {
                if (moves) await service.syncAudioNowAndWait();
                else await assert.rejects(service.syncAudioNowAndWait(), { name: 'SyncTimeoutError' });
            } finally { clearInterval(pass); Date.now = realNow; service.audioSyncInProgress = false; }
        }
        a.kill();
    } finally { Date.now = realNow; p.close(); }
});

test('time in the background, where timers stand still, is not counted as waiting for a sync', async () => {
    const p = phone();
    const realNow = Date.now;
    try {
        const a = await encrypted(p);
        const service = a.syncService;
        let away = 0;
        Date.now = () => realNow() + away;
        service.isSyncing = true;
        const waiting = service.syncNowAndWait('manual', true);
        setTimeout(() => { away = 10 * 60000; }, 250);
        setTimeout(() => { service.isSyncing = false; }, 700);
        await waiting;
        a.kill();
    } finally { Date.now = realNow; p.close(); }
});

test('turning encryption off that stopped with the app open goes on by itself', async () => {
    const p = phone();
    const realTimeout = global.setTimeout;
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        await Promise.race([
            new Promise((resolve) => { p.hook.native = (op) => (op === 'upload' && p.server.mode === 'off' ? (a.kill(), resolve(), new Promise(() => {})) : undefined); }),
            a.encryption.resetEncryption().catch(() => {}),
        ]);
        p.hook.native = null;
        assert.equal(p.server.transition, 'disabling_e2ee');

        // The first try after the restart finds no server; no app or network event follows.
        const retries = [];
        global.setTimeout = (fn, ms, ...rest) => (ms >= 30000 && ms <= 300000 ? (retries.push(ms), realTimeout(fn, 20, ...rest)) : realTimeout(fn, ms, ...rest));
        p.server.offline = true;
        const b = launch(p);
        await b.open();
        for (let i = 0; i < 500 && retries.length < 2; i++) await new Promise((resolve) => realTimeout(resolve, 20));
        assert.ok(retries.length >= 2, 'it tries again');
        assert.equal(p.server.transition, 'disabling_e2ee');
        p.server.offline = false;
        for (let i = 0; i < 1500 && (secretOf(p, 'master_key').length || p.server.transition); i++) await new Promise((resolve) => realTimeout(resolve, 20));
        assert.equal(p.server.transition, null, 'it finished');
        assert.deepEqual(secretOf(p, 'master_key'), []);
        b.kill();
        await assertAllReadable(p, files);
    } finally { global.setTimeout = realTimeout; p.close(); }
});

test('turning encryption off that is not finished is shown, and "Turn on" does not touch the key', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        await Promise.race([
            new Promise((resolve) => { p.hook.native = (op) => (op === 'upload' && p.server.mode === 'off' ? (a.kill(), resolve(), new Promise(() => {})) : undefined); }),
            a.encryption.resetEncryption().catch(() => {}),
        ]);
        p.hook.native = null;
        const keyBefore = p.secrets.get(secretOf(p, 'master_key')[0]);

        // Without a connection nothing can finish it, and nothing goes back to encrypting.
        p.server.offline = true;
        const b = launch(p);
        const { storage } = b.load('src/utils/storage.ts');
        await b.open();
        await assert.rejects(b.encryption.retryTurningOff());
        assert.equal(b.render().turningOff, true);
        assert.equal(b.render().mode, 'local');
        assert.equal(await storage.getCryptoMode(USER), 'local');

        await storage.setRecoveryKeySaved(USER, true);
        for (const offline of [true, false]) {
            p.server.offline = offline;
            await assert.rejects(b.encryption.enableE2EEWithRecoveryKey(), { name: 'EncryptionTurningOffError' });
        }
        assert.equal(p.secrets.get(secretOf(p, 'master_key')[0]), keyBefore, 'the key the notes wait for is still here');
        assert.equal(await storage.getCryptoMode(USER), 'local');
        assert.equal(await storage.getEncryptionMigrationState(USER), null);

        // One begun by the app itself may be running already.
        for (let i = 0; i < 500 && b.render().turningOff; i++) {
            await b.encryption.retryTurningOff().catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(b.render().turningOff, false);
        assert.deepEqual(p.server.encryptedLeft(), []);
        b.kill();
        await assertAllReadable(p, files);
    } finally { p.close(); }
});

test('a full database after the server switched keeps the key until the rest is moved', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        p.hook.sql = (sql) => { if (/^UPDATE trash SET payload/.test(sql)) throw new Error('database or disk is full'); };
        await assert.rejects(a.encryption.resetEncryption(), incomplete);
        assert.equal(p.server.mode, 'off');
        assert.equal(secretOf(p, 'master_key').length, 1);
        assert.ok(!p.server.log.includes('delete bundle'));
        p.hook.sql = null;
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        a.kill();
        await assertAllReadable(p, files);
    } finally { p.close(); }
});

test('missing and damaged recordings do not hold encryption on for ever', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        fs.rmSync(p.real(files.extra));
        const cut = fs.readFileSync(p.real(files.trashed), 'utf8').slice(0, 61);
        fs.writeFileSync(p.real(files.trashed), cut);
        const text = fs.readFileSync(p.real(files.part), 'utf8');
        const flipped = text.slice(0, 60) + (text[60] === '0' ? '1' : '0') + text.slice(61);
        fs.writeFileSync(p.real(files.part), flipped);
        fs.writeFileSync(p.real(`${AUDIO}empty.m4a`), '');
        p.database.prepare("UPDATE note_improvements SET encrypted_title = 'v3m.damaged' WHERE id = 'v1'").run();
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        assert.equal(fs.readFileSync(p.real(files.trashed), 'utf8'), cut, 'left as it was');
        assert.equal(fs.readFileSync(p.real(files.part), 'utf8'), flipped);
        a.kill();
        const { extra, trashed, part, ...whole } = files;
        const b = launch(p);
        for (const [name, uri] of Object.entries(whole)) assert.equal(await b.played(uri), `sound of ${name}`);
    } finally { p.close(); }
});

test('recordings of the oldest format, and a phone without the native module', async () => {
    const p = phone();
    p.native = false;
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        const { xchacha20poly1305 } = require('@noble/ciphers/chacha');
        const nonce = new Uint8Array(crypto.randomBytes(24));
        const sealed = xchacha20poly1305(a.key, nonce).encrypt(Buffer.from(Buffer.from('sound of local').toString('base64')));
        fs.writeFileSync(p.real(files.local), `v2m.${Buffer.from(nonce).toString('hex')}.${Buffer.from(sealed).toString('hex')}`);
        // Written aside first: a failed write leaves the old recording whole.
        p.hook.write = (uri) => { if (uri.endsWith('.part')) { fs.writeFileSync(p.real(uri), 'half'); noSpace(); } };
        await assert.rejects(a.encryption.resetEncryption(), incomplete);
        for (const [name, uri] of Object.entries(files)) assert.equal(await a.played(uri), `sound of ${name}`);
        p.hook.write = null;
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        a.kill();
        await assertAllReadable(p, files);
    } finally { p.close(); }
});

test('encryption turned off on another device: the key goes only after everything here is moved', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        await a.syncService.syncNowAndWait('manual', true);
        await a.syncService.syncAudioNowAndWait();
        a.kill();
        for (const store of [p.server.notes, p.server.improvements]) {
            for (const item of store.values()) Object.assign(item, { version: item.version + 1, server_seq: ++p.server.seq, content_ciphertext: item.id === 'n1' ? 'synced text' : 'summary', title: null });
        }
        Object.assign(p.server, { mode: 'off', epoch: 2, bundle: null });

        p.hook.native = (op) => { if (op === 'reencrypt') noSpace(); };
        const full = launch(p);
        await full.open();
        assert.equal(secretOf(p, 'master_key').length, 1, 'kept while something needs it');
        assert.equal(secretOf(p, 'key_bundle').length, 1);
        full.kill();
        p.hook.native = null;

        const b = launch(p);
        assert.equal((await b.open()).status, 'ready');
        assertNothingLocalSent(p);
        b.kill();
        await assertAllReadable(p, files);
    } finally { p.close(); }
});

test('a new key generation: recordings of the old one stay readable, also when its rescue at launch failed', async () => {
    for (const failAtLaunch of [false, true]) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const files = await fill(p, a);
            a.kill();
            const nextKey = new Uint8Array(crypto.randomBytes(32));
            p.server.bundle = await a.e2ee.wrapMasterKey(nextKey, a.e2ee.recoveryCodeFromMasterKey(nextKey), 'recovery_code');
            p.server.epoch = 2;
            if (failAtLaunch) p.hook.native = (op) => { if (op === 'reencrypt') noSpace(); };
            const b = launch(p);
            assert.equal((await b.open()).status, 'locked');
            assert.equal(secretOf(p, 'master_key').length, failAtLaunch ? 1 : 0);
            if (failAtLaunch) {
                // The new key must not take the old one's place yet.
                const old = p.secrets.get(secretOf(p, 'master_key')[0]);
                await assert.rejects(b.encryption.setupWithRecoveryCode(b.e2ee.recoveryCodeFromMasterKey(nextKey)), incomplete);
                await assert.rejects(b.encryption.unlock(b.e2ee.recoveryCodeFromMasterKey(nextKey)), incomplete);
                assert.equal(p.secrets.get(secretOf(p, 'master_key')[0]), old);
                p.hook.native = null;
            }
            await b.encryption.unlock(b.e2ee.recoveryCodeFromMasterKey(nextKey));
            assert.equal(p.secrets.get(secretOf(p, 'master_key')[0]), Buffer.from(nextKey).toString('hex'));
            for (const [name, uri] of Object.entries(files)) assert.equal(await b.played(uri), `sound of ${name}`);
            assert.equal((await b.note('l1')).content, 'never leaves this phone');
            assert.equal((await b.db.getTrashEntries(USER)).length, 1);
        } finally { p.close(); }
    }
});

test('a recording being saved or downloaded while the key goes is not left under it', async () => {
    for (const kind of ['encrypt', 'download']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            let release;
            const gate = new Promise((resolve) => { release = resolve; });
            let started;
            const storing = new Promise((resolve) => { started = resolve; });
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'x', synced: 1 });
            await record(p, a, 'warm-up: the self-check has run');
            p.hook.native = (op) => { if (op === kind) { started(); return gate; } };
            fs.writeFileSync(p.real('file:///cache/audiodl_n1.bin'), 'sound of late');
            const stored = kind === 'encrypt' ? record(p, a, 'sound of late')
                : a.audio.storeDownloadedAudio('file:///cache/audiodl_n1.bin', 'none').then((result) => result.filePath);
            await storing;
            a.crypto.setCryptoMode('local');
            const rescue = a.db.decryptAndRescueAllNotes(USER, false);
            setTimeout(release, 30);
            await rescue;
            assert.equal(headOf(p, await stored), 'v3d.', kind);
        } finally { p.close(); }
    }
});

test('an edit made while a note is being re-encrypted wins', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 1, updated_at: '2026-01-01T00:00:00.000Z' });
        a.crypto.setCryptoMode('local');
        let edited = false;
        p.hook.sql = async (sql) => {
            if (edited || !/^\s*UPDATE notes SET encrypted_title/.test(sql)) return;
            edited = true;
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text + typed', synced: 0, dirty: true });
        };
        await a.db.decryptAndRescueAllNotes(USER, true);
        assert.equal(edited, true);
        assert.equal((await a.note('n1')).content, 'text + typed');
    } finally { p.close(); }
});

test('deleted versions and local notes stay deleted, and the change still completes', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 0, dirty: true });
        const version = async (extra) => a.db.saveImprovementLocal(USER, { id: 'v1', note_id: 'n1', encrypted_content: await a.crypto.encrypt('deleted version'), ...extra });
        await version({ synced: 0, dirty: true });
        await a.syncService.syncNowAndWait('manual', true);
        await version({ version: 1, deleted: true, synced: 0, dirty: true, updated_at: new Date().toISOString() });
        await a.syncService.syncNowAndWait('manual', true);
        assert.equal(await a.syncService.hasUnsyncedChanges(USER), false, 'a deletion the server took is not waiting');
        // The same deleted version as an app without that knowledge left it, and deletions not sent yet.
        await a.db.saveNoteLocal(USER, { id: 'l1', content: 'deleted local', storage_scope: 'local_only', deleted: true, synced: 0 });
        await a.db.saveNoteLocal(USER, { id: 'n2', content: 'deleted here', deleted: true, synced: 0, dirty: true });
        assert.deepEqual(await a.encryption.resetEncryption(), { purged: true, syncSucceeded: true });
        assert.equal(row(p, "SELECT deleted FROM note_improvements WHERE id = 'v1'").deleted, 1);
        const local = row(p, "SELECT deleted, encrypted_content FROM notes WHERE id = 'l1'");
        assert.equal(local.deleted, 1);
        assert.ok(local.encrypted_content.startsWith('v3d.'));
        assert.equal(p.server.improvements.get('v1').deleted, true);
        assert.equal(p.server.notes.get('n2')?.deleted ?? true, true);
        const sent = JSON.stringify(p.server.requests);
        for (const text of ['deleted version', 'deleted local', 'deleted here']) assert.ok(!sent.includes(text), text);
        assert.equal((await a.note('n1')).improvements.length, 0);
    } finally { p.close(); }
});

test('a reset without the key keeps notes written here that never reached the server', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const synced = await record(p, a, 'sound of synced');
        await a.db.saveNoteLocal(USER, { id: 'old', content: 'on the server', has_audio: true, audio_file_path: synced, version: 3, synced: 1 });
        await a.db.saveNoteLocal(USER, { id: 'oldlocal', content: 'only the lost key opens it', storage_scope: 'local_only', synced: 0 });
        a.kill();
        p.secrets.delete(secretOf(p, 'master_key')[0]);

        const b = launch(p);
        assert.equal((await b.open()).status, 'locked');
        const mine = await record(p, b, 'sound of mine');
        await b.db.saveNoteLocal(USER, { id: 'new', content: 'written while locked', has_audio: true, audio_file_path: mine, synced: 0, dirty: true, version: 0 });
        await b.db.saveImprovementLocal(USER, { id: 'v', note_id: 'new', encrypted_content: await b.crypto.encrypt('its version'), synced: 0, dirty: true });
        await b.db.saveNoteLocal(USER, { id: 'gone', content: 'deleted while locked', deleted: true, synced: 0, dirty: true, version: 0 });
        p.server.requests.length = 0;
        assert.equal((await b.encryption.forceResetEncryption()).purged, true);
        assert.deepEqual(p.database.prepare('SELECT id FROM notes').all().map((n) => n.id), ['new']);
        assert.ok(!fs.existsSync(p.real(synced)));
        const kept = await b.note('new');
        assert.equal(kept.content, 'written while locked');
        assert.equal(kept.improvements[0].content, 'its version');
        assert.equal(await b.played(mine), 'sound of mine');
        assert.equal(b.syncService.syncEnabled, false, 'nothing goes up until the person turns sync on');
        assert.deepEqual(p.server.requests, []);
    } finally { p.close(); }
});

test('a reset with the key still here keeps unsent notes under it, or stops with the key kept', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const mine = await record(p, a, 'sound of mine');
        await a.db.saveNoteLocal(USER, { id: 'old', content: 'on the server', version: 3, synced: 1 });
        await a.db.saveNoteLocal(USER, { id: 'new', content: 'not sent yet', has_audio: true, audio_file_path: mine, synced: 0, dirty: true, version: 0 });
        p.hook.native = (op) => { if (op === 'reencrypt') noSpace(); };
        await assert.rejects(a.encryption.forceResetEncryption(), incomplete);
        assert.equal(secretOf(p, 'master_key').length, 1);
        a.kill();
        p.hook.native = null;
        const b = launch(p);
        await b.open(); // the journaled reset finishes
        assert.deepEqual(secretOf(p, 'master_key'), []);
        assert.deepEqual(p.database.prepare('SELECT id FROM notes').all().map((n) => n.id), ['new']);
        assert.equal((await b.note('new')).content, 'not sent yet');
        assert.equal(await b.played(mine), 'sound of mine');
    } finally { p.close(); }
});

test('signing out without deleting the notes does not delete the key that reads them', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        p.values.set('vaulto_user_id', USER);
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'unsent', synced: 0, dirty: true });
        const auth = a.load('src/context/AuthContext.tsx');
        const session = ['token', 'refresh', USER, { id: USER, provider: 'google' }, false, false];
        const provider = a.renderWith(session, () => auth.AuthProvider({ children: null }).props.value);
        await provider.signOut({ wipeLocal: false });
        assert.equal(secretOf(p, 'master_key').length, 1);
    } finally { p.close(); }
});

/** Waits until `check` holds, rendering the provider as the app does. */
const until = async (a, check, what) => {
    for (let i = 0; i < 1500; i++) {
        if (await check(a.render())) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`never: ${what}`);
};
const remotelyDisabled = (p) => Object.assign(p.server, { mode: 'off', epoch: p.server.epoch + 1, bundle: null });

test('a device key the key store did not keep: nothing is moved to it', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 1 });
        p.hook.secret = (op, key) => (op === 'set' && key.includes('device_key') ? 'dropped' : undefined);
        a.crypto.setCryptoMode('local');
        await assert.rejects(a.db.decryptAndRescueAllNotes(USER, false));
        assert.ok(row(p, "SELECT encrypted_content AS c FROM notes WHERE id = 'n1'").c.startsWith('v3m.'));
        p.hook.secret = null;
        await a.db.decryptAndRescueAllNotes(USER, false);
        // In memory only (the entry went missing): stored again before anything depends on it.
        const [name] = secretOf(p, 'device_key');
        const kept = p.secrets.get(name);
        p.secrets.delete(name);
        await a.db.decryptAndRescueAllNotes(USER, false);
        assert.equal(p.secrets.get(name), kept);
    } finally { p.close(); }
});

test('encryption is not turned on with a key the key store did not keep', async () => {
    const p = phone();
    try {
        const a = launch(p);
        Object.assign(p.server, { mode: 'off', epoch: 0 });
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 1 });
        p.hook.secret = (op, key) => (op === 'set' && key.includes('master_key') ? 'dropped' : undefined);
        await assert.rejects(a.encryption.enableE2EEWithRecoveryKey(), /local_save_failed/);
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.ok(row(p, "SELECT encrypted_content AS c FROM notes WHERE id = 'n1'").c.startsWith('v3d.'));
    } finally { p.close(); }
});

test('a text save that began before the key went does not land under it', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let waiting = 0;
        p.hook.sql = (sql) => (/^\s*INSERT (OR REPLACE )?INTO/.test(sql) ? (waiting++, gate) : undefined);
        const saves = [
            a.db.saveNoteLocal(USER, { id: 'n1', content: 'slow note', synced: 0, dirty: true }),
            a.db.saveTrashEntry(USER, { id: 't1', title: '', content: 'slow trash', recordings: [], deleted_at: new Date().toISOString() }),
        ];
        await until(a, () => waiting === 2, 'both saves reached the database');
        a.crypto.setCryptoMode('local');
        const rescue = a.db.decryptAndRescueAllNotes(USER, false);
        setTimeout(release, 50);
        await Promise.all([rescue, ...saves]);
        assert.ok(row(p, "SELECT encrypted_content AS c FROM notes WHERE id = 'n1'").c.startsWith('v3d.'));
        assert.ok(row(p, "SELECT payload AS c FROM trash WHERE id = 't1'").c.startsWith('v3d.'));
    } finally { p.close(); }
});

test('a version saved with the ciphertext read before the change does not bring the key back', async () => {
    for (const keyGone of [false, true]) {
        const p = phone();
        try {
            const a = await encrypted(p);
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 1 });
            const stale = { id: 'v1', note_id: 'n1', encrypted_content: await a.crypto.encrypt('summary'), content: 'summary', synced: 1 };
            await a.db.saveImprovementLocal(USER, stale);
            a.crypto.setCryptoMode('local');
            await a.db.decryptAndRescueAllNotes(USER, false);
            if (keyGone) a.e2ee.clearMasterKey();
            await a.db.saveImprovementLocal(USER, { ...stale, label: 'renamed' });
            a.e2ee.clearMasterKey();
            assert.equal((await a.note('n1')).improvements[0].content, 'summary');
            // Text nobody could read is not replaced by its placeholder.
            await a.db.saveImprovementLocal(USER, { ...stale, content: '[Encrypted]' });
            assert.equal(row(p, "SELECT encrypted_content AS c FROM note_improvements WHERE id = 'v1'").c, stale.encrypted_content);
        } finally { p.close(); }
    }
});

test('an old bundle that does not name its key: a damaged recording does not stop the change half-way', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const [name] = secretOf(p, 'key_bundle');
        const { key_id, ...unnamed } = JSON.parse(p.secrets.get(name));
        assert.ok(key_id);
        p.secrets.set(name, JSON.stringify(unnamed));
        p.server.bundle = unnamed;
        const files = await fill(p, a);
        fs.writeFileSync(p.real(files.extra), fs.readFileSync(p.real(files.extra), 'utf8').slice(0, 61));
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        assert.deepEqual(secretOf(p, 'master_key'), []);
    } finally { p.close(); }
});

test('a synced recording damaged on this phone is downloaded again before the key goes', async () => {
    for (const damage of ['cut', 'missing']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const file = await record(p, a, 'sound of synced');
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', has_audio: true, audio_file_path: file, synced: 0, dirty: true });
            await a.syncService.syncNowAndWait('manual', true);
            await a.syncService.syncAudioNowAndWait();
            assert.ok(p.server.audio.get('n1').toString('latin1').startsWith('VAE1'));
            if (damage === 'cut') fs.writeFileSync(p.real(file), fs.readFileSync(p.real(file), 'utf8').slice(0, 61));
            else fs.rmSync(p.real(file));
            assert.equal((await a.encryption.resetEncryption()).purged, true, damage);
            assert.equal(p.server.audio.get('n1').toString(), 'sound of synced');
            assert.equal(await a.played((await a.note('n1')).audio_file_path), 'sound of synced');
        } finally { p.close(); }
    }
});

test('a recording moved to the device key while it is being opened still opens', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const uri = await record(p, a, 'sound of busy');
        const native = p.modules.VaultoAudioFileCrypto;
        const decrypt = native.decryptFile;
        let moved = false;
        native.decryptFile = async (src, dst, key) => {
            if (!moved && src === uri) { moved = true; assert.equal(await a.audio.moveAudioFileToDeviceKey(uri, a.key), 'moved'); }
            return decrypt(src, dst, key);
        };
        const copy = await a.audio.readAudioFile(uri);
        assert.equal(moved, true);
        assert.equal(fs.readFileSync(p.real(copy), 'utf8'), 'sound of busy');
    } finally { p.close(); }
});

test('the platform copy of the key goes only when the key does', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await fill(p, a);
        p.keyBackup.set(USER, 'the recovery key');
        p.hook.native = (op) => { if (op === 'reencrypt') noSpace(); };
        await assert.rejects(a.encryption.resetEncryption(), incomplete);
        assert.equal(p.keyBackup.size, 1, 'encryption is still on');
        p.hook.native = null;
        await a.encryption.resetEncryption();
        assert.equal(p.keyBackup.size, 0);
    } finally { p.close(); }
});

test('a reset while the key store is busy does not take unsent notes for lost', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await a.db.saveNoteLocal(USER, { id: 'new', content: 'not sent yet', synced: 0, dirty: true, version: 0 });
        a.e2ee.clearMasterKey();
        let failures = 2;
        p.hook.secret = (op, key) => { if (op === 'get' && key.includes('master_key') && failures-- > 0) throw new Error('KeyStoreException: -49'); };
        assert.equal((await a.encryption.forceResetEncryption()).purged, true);
        assert.equal((await a.note('new')).content, 'not sent yet');
    } finally { p.close(); }
});

test('a reset keeps a note whose text is readable, without the part that is lost', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await a.db.saveNoteLocal(USER, { id: 'l1', title: 'Title', content: 'readable', transcription: 'said', storage_scope: 'local_only', synced: 0 });
        await a.db.saveNoteLocal(USER, { id: 'l2', content: 'damaged', storage_scope: 'local_only', synced: 0 });
        const voice = await record(p, a, 'sound of l3');
        await a.db.saveNoteLocal(USER, { id: 'l3', content: 'damaged', storage_scope: 'local_only', synced: 0, has_audio: true, audio_file_path: voice });
        p.database.prepare("UPDATE notes SET encrypted_content = 'v3m.damaged' WHERE id = 'l3'").run();
        p.database.prepare("UPDATE notes SET encrypted_transcription = 'v3m.damaged' WHERE id = 'l1'").run();
        p.database.prepare("UPDATE notes SET encrypted_content = 'v3m.damaged' WHERE id = 'l2'").run();
        await a.encryption.forceResetEncryption();
        assert.deepEqual(p.database.prepare('SELECT id FROM notes ORDER BY id').all().map((n) => n.id), ['l1', 'l3']);
        assert.equal(await a.played(voice), 'sound of l3');
        const note = await a.note('l1');
        assert.deepEqual([note.title, note.content, note.transcription || ''], ['Title', 'readable', '']);
    } finally { p.close(); }
});

test('an interrupted move goes on behind the list: notes and recordings open at once after a restart', async () => {
    for (const stage of ['killed', 'no space']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const files = await fill(p, a);
            a.kill();
            remotelyDisabled(p);
            const b = launch(p);
            if (stage === 'killed') {
                const died = new Promise((resolve) => { p.hook.native = (op) => { if (op !== 'reencrypt') return undefined; b.kill(); resolve(); return new Promise(() => {}); }; });
                b.render();
                await died;
            } else {
                p.hook.native = (op) => { if (op === 'reencrypt') noSpace(); };
                await b.open();
                b.kill();
            }
            let release;
            const gate = new Promise((resolve) => { release = resolve; });
            p.hook.native = (op) => (op === 'reencrypt' ? gate : undefined);
            const c = launch(p);
            await until(c, (value) => value.localReady, `${stage}: the list opens while recordings are re-encrypted`);
            assert.equal(c.render().status, 'loading');
            assert.equal((await c.note('l1')).content, 'never leaves this phone');
            assert.equal(await c.played(files.local), 'sound of local');
            release();
            await c.open();
            c.kill();
            assert.deepEqual(secretOf(p, 'master_key'), [], stage);
        } finally { p.close(); }
    }
});

test('encryption turned off elsewhere: a phone without the key asks for it only if something here needs it', async () => {
    for (const needs of [false, true]) {
        const p = phone();
        try {
            const a = await encrypted(p);
            if (needs) await a.db.saveNoteLocal(USER, { id: 'l1', content: 'under the old key', storage_scope: 'local_only', synced: 0 });
            a.kill();
            p.secrets.delete(secretOf(p, 'master_key')[0]);
            const locked = launch(p);
            await locked.open();
            await locked.db.saveNoteLocal(USER, { id: 'mine', content: 'written while locked', synced: 0, dirty: true });
            locked.kill();
            remotelyDisabled(p);
            const b = launch(p);
            assert.equal((await b.open()).status, needs ? 'locked' : 'ready');
            assert.equal(secretOf(p, 'key_bundle').length, needs ? 1 : 0, 'the bundle stays only while it can open something');
            assert.equal((await b.note('mine')).content, 'written while locked');
        } finally { p.close(); }
    }
});

/** A protected note with a version, a recording and a transcript, all on the server; and an ordinary one. */
async function withProtected(p, a) {
    const files = { secret: await record(p, a, 'sound of secret') };
    await a.db.saveNoteLocal(USER, { id: 'p1', title: 'Secret title', content: 'secret text', transcription: 'secret speech', is_protected: true, has_audio: true, audio_file_path: files.secret, synced: 0, dirty: true });
    await a.db.saveImprovementLocal(USER, { id: 'pv1', note_id: 'p1', encrypted_content: await a.crypto.encrypt('secret summary'), synced: 0, dirty: true });
    await a.db.saveNoteLocal(USER, { id: 'n1', content: 'synced text', synced: 0, dirty: true });
    await a.syncService.syncNowAndWait('manual', true);
    await a.syncService.syncAudioNowAndWait();
    assert.ok(p.server.notes.get('p1').is_protected && isSealedAudio(p.server.audio.get('p1')));
    p.server.requests.length = 0;
    return files;
}

const secretWords = ['Secret title', 'secret text', 'secret speech', 'secret summary'];
const assertSecretNeverSent = (p) => {
    const sent = JSON.stringify(p.server.requests);
    for (const text of secretWords) assert.ok(!sent.includes(text), text);
    const audio = p.server.audio.get('p1');
    assert.ok(!audio || isSealedAudio(audio), 'its recording neither');
};
/** The protected note as this phone shows it without the master key. */
async function assertSecretHere(p, { isProtected, scope }) {
    assert.deepEqual(secretOf(p, 'master_key'), [], 'the master key is gone');
    const a = launch(p);
    const note = await a.note('p1');
    assert.equal(note.title, 'Secret title');
    assert.equal(note.content, 'secret text');
    assert.equal(note.transcription, 'secret speech');
    assert.deepEqual(note.improvements.map((version) => version.content), ['secret summary']);
    assert.equal(await a.played(note.audio_file_path), 'sound of secret');
    assert.equal(note.is_protected, isProtected);
    assert.equal(note.storage_scope, scope);
    return a;
}
const needsDecision = (ids, disableStarted) => (error) => {
    assert.equal(error.name, 'ProtectedNotesDecisionNeededError');
    assert.deepEqual([error.question.ids, error.question.disableStarted], [ids, disableStarted]);
    return true;
};
const eventually = async (check) => {
    for (let i = 0; i < 1500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(check(), 'it never happened');
};

test('protected notes on the server: turning encryption off asks first, and "Cancel" changes nothing', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const { storage } = a.load('src/utils/storage.ts');
        const files = await withProtected(p, a);
        await storage.setSyncEnabled(false, USER);
        const before = JSON.stringify([...p.server.notes, ...p.server.improvements]);
        const local = JSON.stringify(row(p, "SELECT * FROM notes WHERE id = 'p1'"));
        await assert.rejects(a.encryption.resetEncryption(), needsDecision(['p1'], false));
        assert.equal(JSON.stringify([...p.server.notes, ...p.server.improvements]), before);
        assert.equal(JSON.stringify(row(p, "SELECT * FROM notes WHERE id = 'p1'")), local);
        assert.equal(headOf(p, files.secret), 'v3m.');
        assert.equal(p.server.mode, 'e2ee');
        assert.deepEqual(p.server.log, []);
        assert.equal(secretOf(p, 'master_key').length, 1);
        assert.equal(a.crypto.getCryptoMode(), 'e2ee');
        assert.equal(await storage.getSyncEnabled(USER), false, 'sync stays off');
        assert.equal(await storage.getAutoEncryptionOptOut(USER), false);
        assert.equal(await storage.getEncryptionTransitionToken(USER), null, 'nothing is left to resume');
        a.kill();
        const b = launch(p);
        await b.open();
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(b.render().protectedNotesQuestion, null);
        assert.equal(p.server.mode, 'e2ee');
        assertSecretNeverSent(p);
    } finally { p.close(); }
});

test('protected notes: with the protection taken off they go up as plain text and encryption goes off', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        assert.deepEqual(await a.encryption.resetEncryption({ choice: 'unprotect', ids: ['p1'] }), { purged: true, syncSucceeded: true });
        const sent = p.server.notes.get('p1');
        assert.equal(sent.content_ciphertext, 'secret text');
        assert.equal(sent.is_protected, false);
        assert.equal(p.server.improvements.get('pv1').content_ciphertext, 'secret summary');
        assert.equal(p.server.audio.get('p1').toString(), 'sound of secret');
        a.kill();
        await assertSecretHere(p, { isProtected: false, scope: 'sync' });
    } finally { p.close(); }
});

test('protected notes kept on this phone: the server copy goes with its versions, everything here stays', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await withProtected(p, a);
        await a.db.saveTrashEntry(USER, { id: 't1', title: 'Trashed', content: 'may come back', recordings: [], deleted_at: new Date().toISOString() });
        // The recording lies only on the server, as after signing in on a new phone.
        fs.rmSync(p.real(files.secret));
        p.database.prepare("UPDATE notes SET audio_file_path = '', audio_synced = 0, audio_local_size = NULL WHERE id = 'p1'").run();
        assert.deepEqual(await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] }), { purged: true, syncSucceeded: true });
        assert.equal(p.server.notes.get('p1').deleted, true);
        assert.equal(p.server.improvements.get('pv1').deleted, true);
        assert.equal(p.server.audio.has('p1'), false);
        assert.equal(p.server.notes.get('n1').content_ciphertext, 'synced text');
        a.kill();
        const b = await assertSecretHere(p, { isProtected: true, scope: 'local_only' });
        assert.equal((await b.db.getTrashEntries(USER)).length, 1);
        // Nor does a later full sync touch it.
        b.syncService.syncEnabled = true;
        await b.syncService.pullAllFromServer(USER);
        await b.syncService.syncNowAndWait('manual', true);
        assert.equal((await b.note('p1')).improvements.length, 1);
        assertSecretNeverSent(p);
    } finally { p.close(); }
});

test('a protected note whose copy here is not whole is not deleted from the server', async () => {
    for (const problem of ['recording only on the server', 'damaged recording', 'unreadable version']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const files = await withProtected(p, a);
            p.server.audioDown = true;
            if (problem === 'unreadable version') Object.assign(p.server.improvements.get('pv1'), { content_ciphertext: seal('x', crypto.randomBytes(32)), version: 2, server_seq: ++p.server.seq });
            else if (problem === 'damaged recording') fs.writeFileSync(p.real(files.secret), fs.readFileSync(p.real(files.secret), 'utf8').slice(0, 61));
            else p.database.prepare("UPDATE notes SET audio_file_path = '', audio_synced = 0, audio_local_size = NULL WHERE id = 'p1'").run();
            const decision = { choice: 'keep_local', ids: ['p1'] };
            const code = problem === 'unreadable version' ? 'protected_copy_incomplete' : 'audio_not_downloaded';
            await assert.rejects(a.encryption.resetEncryption(decision), { message: code }, problem);
            assert.equal(p.server.mode, 'e2ee', problem);
            assert.ok(!p.server.notes.get('p1').deleted && p.server.audio.has('p1'), problem);
            assert.equal(secretOf(p, 'master_key').length, 1);
            if (problem === 'unreadable version') continue;
            p.server.audioDown = false;
            assert.equal((await a.encryption.resetEncryption(decision)).purged, true, problem);
            a.kill();
            await assertSecretHere(p, { isProtected: true, scope: 'local_only' });
        } finally { p.close(); }
    }
});

test('the app killed after the answer about protected notes finishes with that answer', async () => {
    const stages = {
        'before the server switched': (p, die) => { p.hook.native = (op) => (op === 'reencrypt' ? die() : undefined); },
        'before the notes were marked': (p, die) => { p.hook.sql = (sql) => (/^UPDATE notes SET .*(is_protected|storage_scope) = \?/.test(sql) ? die() : undefined); },
        'before the server answered': (p, die) => {
            const { sync } = p.server;
            p.server.sync = (request) => {
                if (!request.changes.some((change) => change.id === 'p1')) return sync(request);
                p.server.sync = sync;
                sync(request);
                return die();
            };
        },
    };
    for (const choice of ['unprotect', 'keep_local']) {
        for (const [stage, arrange] of Object.entries(stages)) {
            const p = phone();
            try {
                const a = await encrypted(p);
                await withProtected(p, a);
                const died = new Promise((resolve) => arrange(p, () => { a.kill(); resolve(); return new Promise(() => {}); }));
                await Promise.race([died, a.encryption.resetEncryption({ choice, ids: ['p1'] }).catch(() => {})]);
                Object.assign(p.hook, { native: null, sql: null });
                assert.equal(secretOf(p, 'master_key').length, 1, stage);
                const b = launch(p);
                await b.open();
                await eventually(() => !secretOf(p, 'master_key').length || (b.render(), false));
                assert.deepEqual(p.server.encryptedLeft(), [], `${choice}, ${stage}`);
                assert.equal(!!p.server.notes.get('p1').deleted, choice === 'keep_local');
                if (choice === 'keep_local') assertSecretNeverSent(p);
                b.kill();
                await assertSecretHere(p, choice === 'unprotect' ? { isProtected: false, scope: 'sync' } : { isProtected: true, scope: 'local_only' });
            } finally { p.close(); }
        }
    }
});

test('a disable stuck on protected notes (1.0.129) asks after a restart, deletes nothing, and finishes with the answer', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const { storage } = a.load('src/utils/storage.ts');
        await withProtected(p, a);
        // Where the older version left it: switched on the server, waiting for ever.
        await storage.setEncryptionTransitionToken(USER, 'token');
        await storage.setEncryptionTransitionKind(USER, 'disable');
        await storage.setCryptoMode('local', USER);
        await storage.setAutoEncryptionOptOut(USER, true);
        Object.assign(p.server, { mode: 'off', epoch: 2, transition: 'disabling_e2ee', token: 'token' });
        a.kill();
        const b = launch(p);
        await b.open();
        await eventually(() => b.render().protectedNotesQuestion);
        assert.deepEqual(b.render().protectedNotesQuestion, { ids: ['p1'], disableStarted: true });
        assert.ok(!p.server.notes.get('p1').deleted);
        assertSecretNeverSent(p);
        await b.syncService.syncNowAndWait('manual', true);
        assertSecretNeverSent(p);
        assert.equal(secretOf(p, 'master_key').length, 1);
        await assert.rejects(b.encryption.resetEncryption(), needsDecision(['p1'], true));
        assert.equal((await b.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] })).purged, true);
        assert.equal(b.render().protectedNotesQuestion, null);
        assertSecretNeverSent(p);
        b.kill();
        await assertSecretHere(p, { isProtected: true, scope: 'local_only' });
    } finally { p.close(); }
});

test('an answer covers only the notes it was given for, also when another device protects one meanwhile', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        // Protected on another device; here it holds an edit from before, not sent yet.
        Object.assign(p.server.notes.get('n1'), { is_protected: true, version: 2, server_seq: ++p.server.seq });
        await a.db.saveNoteLocal(USER, { ...(await a.note('n1')), content: 'synced text, edited', synced: 0, dirty: true });
        await assert.rejects(a.encryption.resetEncryption({ choice: 'unprotect', ids: ['p1'] }), (error) => {
            assert.deepEqual([...error.question.ids].sort(), ['n1', 'p1']);
            return true;
        });
        assert.equal(p.server.mode, 'e2ee');
        assert.ok(!JSON.stringify(p.server.requests).includes('synced text'));
        assertSecretNeverSent(p);
    } finally { p.close(); }
});

test('no network after the answer: encryption stays on and nothing changes until it is back', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        for (const choice of ['unprotect', 'keep_local']) {
            p.server.offline = true;
            await assert.rejects(a.encryption.resetEncryption({ choice, ids: ['p1'] }));
            assert.equal(p.server.mode, 'e2ee');
            assert.equal(a.crypto.getCryptoMode(), 'e2ee');
            const note = row(p, "SELECT is_protected, storage_scope, pending_server_delete FROM notes WHERE id = 'p1'");
            assert.deepEqual({ ...note }, { is_protected: 1, storage_scope: 'sync', pending_server_delete: 0 });
        }
        p.server.offline = false;
        assert.equal((await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] })).purged, true);
        assertSecretNeverSent(p);
    } finally { p.close(); }
});

test('encryption turned off elsewhere: a protected note here follows the lifted protection, a deletion does not remove it', async () => {
    for (const choice of ['unprotect', 'keep_local']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            await withProtected(p, a);
            a.kill();
            const change = (store, id, values) => Object.assign(store.get(id), { version: store.get(id).version + 1, server_seq: ++p.server.seq, ...values });
            change(p.server.notes, 'n1', { content_ciphertext: 'synced text', title: null });
            if (choice === 'unprotect') {
                change(p.server.notes, 'p1', { is_protected: false, title: 'Secret title', content_ciphertext: 'secret text, edited there', transcription_ciphertext: 'secret speech' });
                change(p.server.improvements, 'pv1', { content_ciphertext: 'secret summary' });
            } else {
                change(p.server.notes, 'p1', { deleted: true, content_ciphertext: '', title: null, transcription_ciphertext: null });
                change(p.server.improvements, 'pv1', { deleted: true, content_ciphertext: '' });
            }
            p.server.audio.delete('p1');
            Object.assign(p.server, { mode: 'off', epoch: 2, bundle: null });
            const b = launch(p);
            await b.open();
            await eventually(() => !b.syncService.isSyncing && b.syncService.getServerSeqSnapshot() === p.server.seq);
            const note = await b.note('p1');
            assert.equal(note.content, choice === 'unprotect' ? 'secret text, edited there' : 'secret text');
            assert.equal(note.is_protected, choice !== 'unprotect');
            assert.equal(note.improvements.length, 1);
            assertSecretNeverSent(p);
        } finally { p.close(); }
    }
});

test('a deleted note takes its versions off the server, so encryption can go off', async () => {
    for (const isProtected of [false, true]) {
        const p = phone();
        try {
            const a = await encrypted(p);
            await withProtected(p, a);
            if (!isProtected) {
                await a.db.saveNoteLocal(USER, { ...(await a.note('p1')), is_protected: false, synced: 0, dirty: true });
                await a.syncService.syncNowAndWait('manual', true);
            }
            await a.db.saveNoteLocal(USER, { ...(await a.note('p1')), deleted: true, has_audio: false, audio_file_path: undefined, synced: 0, dirty: true });
            // The protected one is still waiting to go up when encryption is turned off.
            if (!isProtected) await a.syncService.syncNowAndWait('manual', true);
            assert.equal((await a.encryption.resetEncryption()).purged, true);
            assert.equal(p.server.notes.get('p1').deleted, true);
            assert.equal(p.server.improvements.get('pv1').deleted, true);
            assert.deepEqual(p.server.encryptedLeft(), []);
        } finally { p.close(); }
    }
});

/** Runs `before(change)` for every version deletion the gateway is about to judge; what it returns goes to `after`. */
const aroundVersionDeletions = (p, before, after = () => {}) => {
    const { sync } = p.server;
    p.server.sync = (request) => {
        const deletions = request.improvement_changes.filter((change) => change.deleted);
        for (const change of deletions) before(change, request);
        const answer = sync(request);
        for (const change of deletions) after(change, answer);
        return answer;
    };
};

test('the versions of a note stay on the server while it refuses the deletion of the note', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        // Another device goes on editing the note: every deletion from here is refused.
        const { sync } = p.server;
        p.server.sync = (request) => {
            if (request.changes.some((change) => change.id === 'p1')) {
                const note = p.server.notes.get('p1');
                Object.assign(note, { version: note.version + 1, server_seq: ++p.server.seq });
            }
            return sync(request);
        };
        await a.db.saveNoteLocal(USER, { ...(await a.note('p1')), deleted: true, has_audio: false, audio_file_path: undefined, synced: 0, dirty: true });
        await a.syncService.syncNowAndWait('manual', true);
        assert.ok(!p.server.notes.get('p1').deleted);
        assert.ok(!p.server.improvements.get('pv1').deleted, 'nor is its version deleted');
        // It stops: now the deletion goes through, and the version goes with it.
        p.server.sync = sync;
        await a.syncService.syncNowAndWait('manual', true);
        await eventually(() => p.server.improvements.get('pv1').deleted);
        assert.equal(p.server.notes.get('p1').deleted, true);
    } finally { p.close(); }
});

test('the connection lost between a note deletion and that of its versions: the versions go later', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        let lost = 0;
        aroundVersionDeletions(p, () => { if (!lost++) throw new Error('Network Error'); });
        await a.db.saveNoteLocal(USER, { ...(await a.note('p1')), deleted: true, has_audio: false, audio_file_path: undefined, synced: 0, dirty: true });
        await a.syncService.syncNowAndWait('manual', true);
        assert.equal(p.server.notes.get('p1').deleted, true);
        assert.ok(!p.server.improvements.get('pv1').deleted);
        assert.equal(row(p, "SELECT COUNT(*) AS count FROM note_improvements WHERE id = 'pv1'").count, 1, 'not forgotten here');
        await a.syncService.syncNowAndWait('manual', true);
        assert.equal(p.server.improvements.get('pv1').deleted, true);
        assert.equal(row(p, "SELECT COUNT(*) AS count FROM notes WHERE id = 'p1'").count, 0);
    } finally { p.close(); }
});

test('a note protected while the recordings are re-encrypted is asked about before the server switches', async () => {
    for (const choice of ['unprotect', 'keep_local']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            await withProtected(p, a);
            p.hook.native = (op) => {
                if (op === 'reencrypt') p.database.prepare("UPDATE notes SET is_protected = 1, dirty = 1, synced = 0 WHERE id = 'n1'").run();
            };
            await assert.rejects(a.encryption.resetEncryption({ choice, ids: ['p1'] }), (error) => {
                assert.equal(error.name, 'ProtectedNotesDecisionNeededError');
                assert.deepEqual([[...error.question.ids].sort(), error.question.disableStarted], [['n1', 'p1'], false]);
                return true;
            });
            p.hook.native = null;
            assert.equal(p.server.mode, 'e2ee', choice);
            assert.ok(!JSON.stringify(p.server.requests).includes('synced text'));
            assertSecretNeverSent(p);
            assert.equal((await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['n1', 'p1'] })).purged, true);
            assert.ok(!JSON.stringify(p.server.requests).includes('synced text'));
            assert.equal((await a.note('n1')).content, 'synced text');
        } finally { p.close(); }
    }
});

test('a protection taken off while the recordings are re-encrypted is respected', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        p.hook.native = (op) => {
            if (op === 'reencrypt') p.database.prepare("UPDATE notes SET is_protected = 0, dirty = 1, synced = 0 WHERE id = 'p1'").run();
        };
        assert.equal((await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] })).purged, true);
        assert.ok(!p.server.notes.get('p1').deleted, 'an ordinary note now: it syncs');
        assert.equal(row(p, "SELECT storage_scope FROM notes WHERE id = 'p1'").storage_scope, 'sync');
    } finally { p.close(); }
});

test('flags that cannot be read are not taken for "no protected notes"', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        p.hook.sql = (sql) => { if (/FROM notes/.test(sql)) throw new Error('disk I/O error'); };
        await assert.rejects(a.syncService.protectedNotesOnServer(USER), /disk I/);
        p.hook.sql = null;
        assert.deepEqual(await a.syncService.protectedNotesOnServer(USER), ['p1']);
    } finally { p.close(); }
});

const deviceKey = (p) => Buffer.from(p.secrets.get('vaulto_device_key_v1'), 'hex');
const sealForDevice = (p, sound) => seal(Buffer.from(sound).toString('base64'), deviceKey(p), 'v3d.');

test('a protected recording is whole only if it opens to the end and has the size the server names', async () => {
    for (const problem of ['damaged, size unchanged', 'cut short, size unknown to the server']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const files = await withProtected(p, a);
            await a.crypto.ensureDeviceKeyStored();
            // Already under the device key: re-encrypting does not open it any more.
            if (problem.startsWith('damaged')) {
                const text = sealForDevice(p, 'sound of secret');
                fs.writeFileSync(p.real(files.secret), text.slice(0, -40) + (text.at(-40) === '0' ? '1' : '0') + text.slice(-39));
            } else {
                fs.writeFileSync(p.real(files.secret), sealForDevice(p, 'sound'));
                p.database.prepare('UPDATE notes SET audio_server_size = NULL, audio_local_size = -1').run();
                const { sync } = p.server;
                p.server.sync = (request) => {
                    const answer = sync(request);
                    for (const note of answer.server_changes) { delete note.audio_size_bytes; delete note.audio_enc_scheme; }
                    return answer;
                };
            }
            assert.equal((await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] })).purged, true, problem);
            assert.equal(p.server.notes.get('p1').deleted, true);
            a.kill();
            await assertSecretHere(p, { isProtected: true, scope: 'local_only' });
        } finally { p.close(); }
    }
});

test('a protected recording that could not be checked is neither replaced nor deleted from the server', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await withProtected(p, a);
        p.hook.native = (op, dst) => { if (op === 'decrypt' && !dst.includes('afc_check_')) noSpace(); };
        await assert.rejects(a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] }), { message: 'protected_copy_incomplete' });
        p.hook.native = null;
        assert.equal(p.server.mode, 'e2ee');
        assert.ok(!p.server.notes.get('p1').deleted && p.server.audio.has('p1'));
        assert.equal(row(p, "SELECT audio_file_path FROM notes WHERE id = 'p1'").audio_file_path, files.secret);
        assert.deepEqual(fs.readdirSync(path.join(p.dir, 'cache')).filter((name) => name.startsWith('verify_')), []);
        assert.equal((await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] })).purged, true);
    } finally { p.close(); }
});

/** The recording of a note as another phone uploads it: a new object, the note's version does not move. */
const replacedElsewhere = (p, a, id, sound) => {
    const nonce = crypto.randomBytes(12);
    p.server.audio.set(id, Buffer.concat([Buffer.from('VAE1'), nonce, nodeGcm(a.key, nonce, Buffer.from(sound))]));
    p.server.notes.get(id).server_seq = ++p.server.seq;
};

test('a recording another phone replaces while the protected ones are checked is not deleted with the server copy', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        const second = await record(p, a, 'sound of another');
        await a.db.saveNoteLocal(USER, { id: 'p2', title: 'Another', content: 'another text', is_protected: true, has_audio: true, audio_file_path: second, synced: 0, dirty: true });
        await a.syncService.syncNowAndWait('manual', true);
        await a.syncService.syncAudioNowAndWait();
        const [checkedFirst] = await a.syncService.protectedNotesOnServer(USER);
        let opened = 0;
        p.hook.native = async (_op, dst) => {
            if (!dst.includes('verify_') || ++opened !== 2) return;
            // The first is checked, the second is being opened. A regular sync takes the
            // change in; the connection goes before the new recording is here.
            replacedElsewhere(p, a, checkedFirst, 'the new sound, longer');
            p.server.audioDown = true;
            await a.syncService.syncNow('auto');
        };
        const decision = { choice: 'keep_local', ids: ['p1', 'p2'] };
        await assert.rejects(a.encryption.resetEncryption(decision), { message: 'protected_copy_incomplete' });
        assert.ok(opened >= 2);
        assert.equal(p.server.mode, 'e2ee');
        assert.ok(!p.server.notes.get(checkedFirst).deleted && p.server.audio.has(checkedFirst));
        p.server.audioDown = false;
        assert.equal((await a.encryption.resetEncryption(decision)).purged, true);
        assert.equal(p.server.notes.get(checkedFirst).deleted, true);
        a.kill();
        const b = launch(p);
        assert.equal(await b.played((await b.note(checkedFirst)).audio_file_path), 'the new sound, longer');
    } finally { p.close(); }
});

for (const what of ['text', 'recording']) test(`a sync that began before encryption went off sends no protected ${what} in the clear`, async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        await withProtected(p, a);
        // Changed here and not sent yet.
        p.database.prepare(what === 'text'
            ? "UPDATE notes SET dirty = 1, synced = 0 WHERE id = 'p1'"
            : "UPDATE notes SET audio_synced = 0, audio_local_size = NULL, audio_sha256 = NULL WHERE id = 'p1'").run();
        const uploads = [];
        const { set } = p.server.audio;
        p.server.audio.set = (id, data) => { uploads.push([id, isSealedAudio(data)]); return set.call(p.server.audio, id, data); };
        const { e2eeApi } = a.load('src/api/e2ee.ts');
        const { disableAtSnapshot } = e2eeApi;
        let pass;
        e2eeApi.disableAtSnapshot = async (...args) => {
            const state = await disableAtSnapshot(...args);
            // While the answer is on its way a regular pass begins; it reads the notes slowly.
            let passDone = false;
            p.hook.sql = async (sql) => {
                const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10)); };
                if (/^\s*SELECT/.test(sql)) await until(() => a.crypto.getCryptoMode() === 'local');
                else if (/^UPDATE notes SET .*storage_scope = \?/.test(sql)) await until(() => passDone);
            };
            pass = (what === 'text' ? a.syncService.syncNow('auto') : a.syncService.syncAudioNowAndWait()).finally(() => { passDone = true; });
            return state;
        };
        assert.equal((await a.encryption.resetEncryption({ choice: 'keep_local', ids: ['p1'] })).purged, true, what);
        await pass;
        p.hook.sql = null;
        assertSecretNeverSent(p);
        assert.deepEqual(uploads.filter(([id, sealed]) => id === 'p1' && !sealed), [], what);
        a.kill();
        await assertSecretHere(p, { isProtected: true, scope: 'local_only' });
    } finally { p.close(); }
});

test('a note protected without encryption, so kept on this phone only, survives encryption turned on elsewhere', async () => {
    const p = phone();
    try {
        Object.assign(p.server, { mode: 'off' });
        const a = launch(p);
        const { storage } = a.load('src/utils/storage.ts');
        await storage.setCryptoMode('local', USER);
        await storage.setSyncEnabled(true, USER);
        await storage.setAutoEncryptionOptOut(USER, true);
        await storage.setKeyEpoch(USER, 1);
        await storage.setVaultGeneration(USER, 1);
        a.syncService.syncEnabled = true;
        await a.db.saveNoteLocal(USER, { id: 'p1', title: 'Secret title', content: 'synced before', synced: 0, dirty: true });
        await a.db.saveImprovementLocal(USER, { id: 'pv1', note_id: 'p1', encrypted_content: await a.crypto.encrypt('secret summary'), synced: 0, dirty: true });
        await a.syncService.syncNowAndWait('manual', true);
        // "Protect": it stays here until encryption is on, the server copy goes; then it is edited.
        await a.db.updateSyncStateLocal(USER, 'notes', 'p1', { is_protected: true, pending_server_delete: true, dirty: true, updated_at: new Date().toISOString() });
        await a.syncService.syncNowAndWait('manual', true);
        assert.equal(p.server.notes.get('p1').deleted, true);
        await a.db.saveNoteLocal(USER, { ...await a.note('p1'), content: 'secret text', encrypted_content: await a.crypto.encrypt('secret text'), updated_at: new Date().toISOString(), synced: 0, dirty: false });
        p.server.requests.length = 0;
        a.kill();
        // Another phone turns encryption on; here the account is unlocked.
        const key = new Uint8Array(crypto.randomBytes(32));
        const code = a.e2ee.recoveryCodeFromMasterKey(key);
        Object.assign(p.server, { mode: 'e2ee', epoch: 2, bundle: await a.e2ee.wrapMasterKey(key, code, 'recovery_code') });
        const b = launch(p);
        assert.equal((await b.open()).status, 'locked');
        await b.render().unlock(code);
        const here = await b.note('p1');
        assert.equal(here?.content, 'secret text');
        assert.deepEqual(here.improvements.map((version) => version.content), ['secret summary']);
        await b.syncService.syncNowAndWait('manual', true);
        const there = p.server.notes.get('p1');
        assert.ok(!there.deleted && /^v3m\./.test(there.content_ciphertext), 'and syncs, end-to-end encrypted');
        assert.ok(!p.server.improvements.get('pv1').deleted);
        assertSecretNeverSent(p);
    } finally { p.close(); }
});

/** What older apps left on the server: a deleted note whose versions are still there, encrypted. */
const orphaned = (p, a, note = 'd1', versions = ['dv1']) => {
    const now = new Date().toISOString();
    p.server.notes.set(note, { id: note, deleted: true, version: 2, server_seq: ++p.server.seq, content_ciphertext: '', title: null, updated_at: now });
    for (const id of versions) {
        p.server.improvements.set(id, { id, note_id: note, deleted: false, version: 1, server_seq: ++p.server.seq, content_ciphertext: seal(`text of ${id}`, a.key), encrypted_title: null, updated_at: now });
    }
};
const versionDeletionsSent = (p) => p.server.requests.flatMap((request) => request.improvement_changes.filter((change) => change.deleted).map((change) => change.id));

test('versions left behind by deleted notes are taken off the server, and encryption goes off', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const files = await fill(p, a);
        await a.syncService.syncNowAndWait('manual', true);
        await a.syncService.syncAudioNowAndWait();
        orphaned(p, a, 'd1', ['dv1', 'dv2']);
        // Never outside turning encryption off.
        await a.syncService.syncNowAndWait('manual', true);
        await a.syncService.pullAllFromServer(USER);
        assert.deepEqual(versionDeletionsSent(p), []);
        let modeAtDeletion = [];
        aroundVersionDeletions(p, (change, request) => {
            assert.equal(request.changes.length + request.improvement_changes.length, 1, 'one at a time');
            modeAtDeletion.push(p.server.mode);
        });
        assert.deepEqual(await a.encryption.resetEncryption(), { purged: true, syncSucceeded: true });
        assert.deepEqual(modeAtDeletion, ['e2ee', 'e2ee'], 'before the server switches');
        assert.deepEqual(versionDeletionsSent(p), ['dv1', 'dv2']);
        assert.equal(p.server.improvements.get('v1').content_ciphertext, 'summary', 'the version of a living note stays');
        assert.deepEqual(p.server.encryptedLeft(), []);
        a.kill();
        await assertAllReadable(p, files);
    } finally { p.close(); }
});

test('a version is left alone unless its note is certainly deleted, everywhere', async () => {
    const cases = {
        'the server does not name the note': (p) => p.server.notes.delete('d1'),
        'the server does not list all this phone has synced': (p) => {
            const { sync } = p.server;
            p.server.sync = (request) => {
                const answer = sync(request);
                if (request.since_seq === 0) answer.server_changes = answer.server_changes.filter((note) => note.id !== 'n1');
                return answer;
            };
        },
        'this phone cannot say what it holds': (p) => { p.hook.sql = (sql) => { if (/FROM trash WHERE id IN/.test(sql)) throw new Error('disk I/O error'); }; },
        'a recording here belongs to the note': (p) => {
            p.database.exec('PRAGMA foreign_keys = OFF');
            p.database.prepare("INSERT INTO voice_recordings (id, note_id, user_id, file_path, duration, created_at) VALUES ('r9', 'd1', 'other', 'file:///x', 1, '')").run();
        },
        'another device changed the version meanwhile': (p) => aroundVersionDeletions(p, (change) => { p.server.improvements.get(change.id).version++; }),
        'the connection is lost': (p) => aroundVersionDeletions(p, () => { throw new Error('Network Error'); }),
    };
    for (const [name, arrange] of Object.entries(cases)) {
        const p = phone();
        try {
            const a = await encrypted(p);
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'synced text', synced: 0, dirty: true });
            await a.syncService.syncNowAndWait('manual', true);
            orphaned(p, a);
            const text = p.server.improvements.get('dv1').content_ciphertext;
            arrange(p);
            await assert.rejects(a.encryption.resetEncryption(), undefined, name);
            assert.equal(p.server.improvements.get('dv1').content_ciphertext, text, name);
            assert.ok(!p.server.improvements.get('dv1').deleted, name);
            // Not deleted and put back: not touched at all, unless something changed after the check.
            assert.deepEqual(versionDeletionsSent(p), name.startsWith('another device') ? ['dv1'] : [], name);
            assert.equal(p.server.mode, 'e2ee', name);
            assert.equal(secretOf(p, 'master_key').length, 1, name);
        } finally { p.close(); }
    }
});

test('versions of a note in the trash wait for the person; once the trash is empty encryption goes off', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        orphaned(p, a);
        await a.db.saveTrashEntry(USER, { id: 'd1', title: 'Trashed', content: 'may come back', recordings: [], deleted_at: new Date().toISOString() });
        await assert.rejects(a.encryption.resetEncryption(), { message: 'versions_in_trash' });
        assert.deepEqual(versionDeletionsSent(p), []);
        assert.equal(p.server.mode, 'e2ee');
        assert.equal(await a.load('src/utils/storage.ts').storage.getEncryptionTransitionToken(USER), null, 'nothing goes on by itself');
        assert.equal(a.syncService.syncEnabled, true);
        assert.match(a.load('src/utils/errorMessage.ts').getErrorMessage(new Error('versions_in_trash')), /trash/);
        await a.db.removeTrashEntry(USER, 'd1');
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        assert.equal(p.server.improvements.get('dv1').deleted, true);
    } finally { p.close(); }
});

test('a note another phone brings back just before its version is deleted keeps the version', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        orphaned(p, a);
        let revived = false;
        aroundVersionDeletions(p, () => {
            if (revived) return;
            revived = true;
            Object.assign(p.server.notes.get('d1'), { deleted: false, version: 3, server_seq: ++p.server.seq, content_ciphertext: seal('back again', a.key), title: null });
        });
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        assert.ok(revived);
        assert.ok(!p.server.improvements.get('dv1').deleted);
        assert.equal(p.server.improvements.get('dv1').content_ciphertext, 'text of dv1');
        const note = await a.note('d1');
        assert.equal(note.content, 'back again');
        assert.deepEqual(note.improvements.map((version) => version.content), ['text of dv1']);
    } finally { p.close(); }
});

test('no space after encryption was turned off elsewhere: the notes stay open, no passphrase is asked for', async () => {
    for (const goesOn of ['by itself', 'at the next launch', 'when sync is turned on']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const files = await fill(p, a);
            a.kill();
            remotelyDisabled(p);
            p.hook.native = (op) => { if (op === 'reencrypt') noSpace(); };
            const b = launch(p);
            let value = await b.open();
            assert.equal(value.status, 'ready', 'not locked');
            assert.deepEqual([value.keyRescuePaused, value.mode, value.syncLocked, value.syncEnabled], [true, 'local', false, false]);
            assert.equal(secretOf(p, 'master_key').length, 1);
            assert.equal((await b.note('l1')).content, 'never leaves this phone');
            assert.equal(await b.played(files.local), 'sound of local');
            await assert.rejects(value.retryKeyRescue(), incomplete);
            await assert.rejects(value.setSyncEnabledPreference(true), incomplete);
            assert.equal(b.render().status, 'ready');
            assertNothingLocalSent(p);
            // Offline the next day: still open.
            b.kill();
            p.server.offline = true;
            const c = launch(p);
            value = await c.open();
            assert.deepEqual([value.status, value.syncEnabled], ['ready', false]);
            assert.equal(await c.played(files.local), 'sound of local');
            c.kill();
            p.server.offline = false;
            if (goesOn === 'at the next launch') p.hook.native = null;
            const d = launch(p);
            value = await d.open();
            if (goesOn !== 'at the next launch') {
                assert.equal(value.keyRescuePaused, true);
                p.hook.native = null;
                await (goesOn === 'by itself' ? value.retryKeyRescue() : value.setSyncEnabledPreference(true));
            }
            value = d.render();
            assert.deepEqual([value.status, value.keyRescuePaused, value.syncEnabled], ['ready', false, true], goesOn);
            d.kill();
            await assertAllReadable(p, files);
        } finally { p.close(); }
    }
});

test('turning encryption off to the end leaves no paused rescue behind', async () => {
    const p = phone();
    try {
        const a = await encrypted(p);
        const { storage } = a.load('src/utils/storage.ts');
        await storage.setRemoteDisableRescuePending(USER, true);
        assert.equal((await a.encryption.resetEncryption()).purged, true);
        assert.equal(await storage.getRemoteDisableRescuePending(USER), false);
    } finally { p.close(); }
});

test('a synced recording that can never be opened here is downloaded again when it is played', async () => {
    for (const cause of ['damaged', 'left under a key that is gone']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const file = await record(p, a, 'sound of synced');
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', has_audio: true, audio_file_path: file, synced: 0, dirty: true });
            await a.db.saveVoiceRecordingLocal(USER, { id: 'r1', note_id: 'n1', file_path: file, duration: 2, transcription: '', created_at: new Date().toISOString() });
            await a.syncService.syncNowAndWait('manual', true);
            await a.syncService.syncAudioNowAndWait();
            if (cause === 'damaged') fs.writeFileSync(p.real(file), fs.readFileSync(p.real(file), 'utf8').slice(0, 61));
            else {
                a.crypto.setCryptoMode('local');
                a.e2ee.clearMasterKey();
                p.server.audio.set('n1', Buffer.from('sound of synced'));
            }
            const { openRecording } = a.load('src/services/openRecording.ts');
            const heard = async () => fs.readFileSync(p.real(await openRecording(file, 'preview'))).toString();

            // Nothing to replace it with: the file stays as it is, the note keeps it.
            p.server.audioDown = true;
            await assert.rejects(heard());
            assert.ok(fs.existsSync(p.real(file)));
            assert.equal(row(p, "SELECT audio_file_path FROM notes WHERE id = 'n1'").audio_file_path, file);
            p.server.audioDown = false;

            assert.deepEqual(await Promise.all([heard(), heard()]), ['sound of synced', 'sound of synced'], cause);
            assert.equal(await heard(), 'sound of synced', 'the screen still asks for the old file');
            const now = row(p, "SELECT audio_file_path FROM notes WHERE id = 'n1'").audio_file_path;
            assert.notEqual(now, file);
            assert.equal(await a.played(now), 'sound of synced');
            assert.equal(row(p, "SELECT file_path FROM voice_recordings WHERE id = 'r1'").file_path, now);
            assert.equal(fs.existsSync(p.real(file)), false);
        } finally { p.close(); }
    }
});

test('a recording made here, or one the key may still open, is not replaced by the server\'s', async () => {
    for (const cause of ['not uploaded yet', 'the account is locked', 'the disk is full']) {
        const p = phone();
        try {
            const a = await encrypted(p);
            const file = await record(p, a, 'sound of synced');
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', has_audio: true, audio_file_path: file, synced: 0, dirty: true });
            await a.syncService.syncNowAndWait('manual', true);
            await a.syncService.syncAudioNowAndWait();
            if (cause === 'not uploaded yet') {
                p.database.prepare('UPDATE notes SET audio_synced = 0, audio_local_size = NULL').run();
                fs.writeFileSync(p.real(file), fs.readFileSync(p.real(file), 'utf8').slice(0, 61));
            } else if (cause === 'the account is locked') a.e2ee.clearMasterKey();
            else p.hook.native = (op) => { if (op === 'decrypt') noSpace(); };
            await assert.rejects(a.load('src/services/openRecording.ts').openRecording(file, 'preview'));
            assert.equal(row(p, "SELECT audio_file_path FROM notes WHERE id = 'n1'").audio_file_path, file, cause);
            assert.ok(fs.existsSync(p.real(file)));
            assert.ok(!p.nativeRuns.some((run) => run.startsWith('download')), cause);
        } finally { p.close(); }
    }
});

test('a key the key store does not delete at sign-out is tried again without a word, then reported', async () => {
    const signOut = async (a) => {
        const auth = a.load('src/context/AuthContext.tsx');
        const session = ['token', 'refresh', USER, { id: USER, provider: 'google' }, false, false];
        const provider = a.renderWith(session, () => auth.AuthProvider({ children: null }).props.value);
        return provider.signOut({ wipeLocal: true });
    };
    for (const refusals of [1, Infinity]) {
        const p = phone();
        try {
            const a = await encrypted(p);
            p.values.set('vaulto_user_id', USER);
            await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 0, dirty: true });
            let asked = 0;
            p.hook.secret = (op, key) => (op === 'delete' && key.includes('master_key') && asked++ < refusals ? 'dropped' : undefined);
            assert.deepEqual(await signOut(a), { keyLeftBehind: refusals > 1 });
            assert.equal(secretOf(p, 'master_key').length, refusals > 1 ? 1 : 0);
            assert.equal(row(p, 'SELECT COUNT(*) AS count FROM notes').count, 0);
            a.kill();
            if (refusals === 1) continue;

            // The key store works again at the next launch; the account may be back by then.
            p.hook.secret = null;
            const back = launch(p);
            const { finishForgettingMasterKey } = back.load('src/services/keyRemoval.ts');
            const mark = [...p.values].find(([, value]) => value === USER);
            const now = p.values.get('vaulto_user_id');
            p.values.set('vaulto_user_id', USER);
            await finishForgettingMasterKey();
            assert.equal(secretOf(p, 'master_key').length, 1, 'its own again');
            p.values.set(mark[0], mark[1]);
            p.values.set('vaulto_user_id', now);
            await back.db.saveNoteLocal(USER, { id: 'kept', content: 'x', synced: 1 });
            p.database.prepare("UPDATE notes SET encrypted_content = ? WHERE id = 'kept'").run(seal('kept', a.key));
            await finishForgettingMasterKey();
            assert.equal(secretOf(p, 'master_key').length, 1, 'a note here still needs it');
            p.database.prepare('DELETE FROM notes').run();
            p.values.set(mark[0], mark[1]);
            await finishForgettingMasterKey();
            assert.equal(secretOf(p, 'master_key').length, 0);
            assert.equal(p.values.has(mark[0]), false);
        } finally { p.close(); }
    }
});
