// Shared by tests/localWrites.*.test.cjs: the production useNotes hook, SyncService
// and DatabaseService on real SQLite; React, the server and the native modules are
// stubs. Host tests, NOT Android/UI tests.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomBytes } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const USER = 'alice';

const sources = new Map();
const compiled = (file) => {
    if (!sources.has(file)) {
        sources.set(file, ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            fileName: file,
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText);
    }
    return sources.get(file);
};

/**
 * `hook.before(sql, params)` runs ahead of every statement: it can wait (another
 * writer gets in) or throw (a full disk). `extra` replaces modules, by path under src
 * (null: the production module). `disk`: another phone()'s, for a relaunch.
 * `mountsHooks`: the caller runs the hooks itself, on a React of its own.
 * `native(name)` stands in for the React Native and Expo packages not listed here.
 */
function phone({ extra = {}, disk, mountsHooks = false, native = null } = {}) {
    const cache = new Map();
    const secrets = disk?.secrets ?? new Map();
    const values = disk?.values ?? new Map();
    const database = disk?.database ?? new DatabaseSync(':memory:');
    const hook = { before: null };
    const statements = [];
    const run = async (kind, sql, params = []) => {
        if (hook.before) await hook.before(sql, params);
        statements.push(sql);
        return database.prepare(sql)[kind](...params);
    };
    const sqlite = {
        runAsync: (sql, params) => run('run', sql, params),
        getAllAsync: (sql, params) => run('all', sql, params),
        getFirstAsync: async (sql, params) => (await run('get', sql, params)) ?? null,
        execAsync: async (sql) => { database.exec(sql); },
        // As in expo-sqlite (SQLiteDatabase.ts withTransactionAsync).
        withTransactionAsync: async (task) => {
            try {
                await sqlite.execAsync('BEGIN');
                await task();
                await sqlite.execAsync('COMMIT');
            } catch (error) {
                await sqlite.execAsync('ROLLBACK');
                throw error;
            }
        },
    };
    const storage = {
        getDeviceKey: async () => secrets.get('device') ?? null,
        setDeviceKey: async (key) => { secrets.set('device', key); },
        getEncryptionMigrationState: async () => null,
        clearEncryptionMigrationState: async () => {},
        getKeyEpoch: async () => 0,
        setKeyEpoch: async () => {},
        getVaultGeneration: async () => 0,
        setVaultGeneration: async () => {},
        getEncryptionTransitionToken: async () => null,
        getUserId: async () => USER,
    };
    const src = (file) => path.join(root, 'src', file);
    const overrides = {
        react: {
            useRef: (current) => ({ current }),
            useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
            useCallback: (fn) => fn,
            useMemo: (fn) => fn(),
            useEffect: () => {},
        },
        'react-native': {
            Platform: { OS: 'android' },
            NativeModules: {},
            PermissionsAndroid: {},
            AppState: { addEventListener: () => ({ remove() {} }) },
        },
        '@react-native-community/netinfo': { addEventListener: () => () => {} },
        'expo-crypto': {
            getRandomBytesAsync: async (n) => new Uint8Array(randomBytes(n)),
            CryptoDigestAlgorithm: { SHA256: 'SHA256' },
            digestStringAsync: async () => '0'.repeat(64),
        },
        'expo-sqlite': { openDatabaseAsync: async () => sqlite },
        'expo-file-system/legacy': {},
        '@react-native-async-storage/async-storage': {
            getItem: async (key) => values.get(key) ?? null,
            setItem: async (key, value) => { values.set(key, value); },
            removeItem: async (key) => { values.delete(key); },
            getAllKeys: async () => [...values.keys()],
            multiRemove: async (keys) => { keys.forEach((k) => values.delete(k)); },
        },
        [src('utils/storage.ts')]: {
            storage,
            hasPendingDecryptSync: async () => false,
            clearPendingDecryptSync: async () => {},
        },
        [src('services/AudioService.ts')]: { AudioService: { deleteAudioFile: async () => {}, getFileSize: async () => 1 } },
        [src('api/notes.ts')]: { notesApi: { sync: async () => { throw new Error('Network request failed'); } } },
        [src('api/audio.ts')]: { audioApi: {} },
        [src('hooks/useAuth.ts')]: { useAuth: () => ({ userId: USER, isAuthenticated: false }) },
        [src('hooks/useAuth.tsx')]: { useAuth: () => ({ userId: USER, isAuthenticated: false }) },
        [src('services/notifications.ts')]: { reconcileReminders: async () => {}, restoreNoteReminders: async () => {}, forgetNoteReminders: async () => {} },
        [src('services/noteActivity.ts')]: { noteWritten: () => {} },
    };
    for (const [name, exports] of Object.entries(extra)) {
        const key = fs.existsSync(src(name)) ? src(name) : name;
        if (exports === null) delete overrides[key];
        else overrides[key] = exports;
    }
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
                for (const suffix of ['.ts', '.tsx', '/index.ts']) {
                    if (overrides[base + suffix]) return overrides[base + suffix];
                    if (fs.existsSync(base + suffix)) return load(base + suffix);
                }
            }
            if (native && /^(expo|react-native|@expo|@shopify|@react-n)/.test(request)) return overrides[request] = native(request);
            return localRequire(request);
        };
        vm.runInThisContext(`(function(require, module, exports) { ${compiled(resolved)}\n})`, { filename: resolved })(requireApp, module, module.exports);
        return module.exports;
    }
    const db = load('src/services/DatabaseService.ts');
    const { syncService } = load('src/services/SyncService.ts');
    syncService.scheduleAutoSync = () => {};
    const notes = mountsHooks ? null : load('src/hooks/useNotes.ts').useNotes();
    /** End-to-end encryption on, with its key on this phone. */
    const turnOnE2EE = () => {
        load('src/crypto/e2ee.ts').setMasterKey(new Uint8Array(randomBytes(32)));
        load('src/crypto/encryption.ts').setCryptoMode('e2ee');
    };
    const row = (sql, ...params) => database.prepare(sql).get(...params);
    const change = (sql, ...params) => database.prepare(sql).run(...params);
    const text = async (id) => (await db.getNoteById(USER, id))?.content;
    return { db, notes, syncService, disk: { database, secrets, values }, load, hook, statements, row, change, text, turnOnE2EE, close: () => database.close() };
}

module.exports = { phone, USER };
