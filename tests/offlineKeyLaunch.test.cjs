// Host integration tests for the encryption state loaded at launch. They run the
// production EncryptionContext, DatabaseService and crypto against real SQLite and
// replace only the server, secure storage and React. Not Android/UI tests.
//
// The defect: a signed-in E2EE account opened from a cold start without a network
// listed only voice cards and unencrypted notes. The key kept on the device was
// only restored after /e2ee/state and /e2ee/master-key had failed (seconds on a
// dead network), so encrypted notes were read as locked and hidden until then.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomBytes } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const USER = 'alice';
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const deferred = () => {
    let resolve; let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};
const tick = () => new Promise(setImmediate);

function app() {
    const cache = new Map();
    const secrets = new Map();
    const values = new Map();
    const database = new DatabaseSync(':memory:');
    const sqlite = {
        runAsync: async (sql, params = []) => database.prepare(sql).run(...params),
        getAllAsync: async (sql, params = []) => database.prepare(sql).all(...params),
        getFirstAsync: async (sql, params = []) => database.prepare(sql).get(...params) ?? null,
        withTransactionAsync: async (fn) => fn(),
        execAsync: async (sql) => database.exec(sql),
    };
    const known = {
        getDeviceKey: async () => secrets.get('device') ?? null,
        setDeviceKey: async (key) => { secrets.set('device', key); },
        getStoredMasterKey: async (user) => secrets.get(`master:${user}`) ?? null,
        setStoredMasterKey: async (user, key) => { secrets.set(`master:${user}`, key); },
        removeStoredMasterKey: async (user) => { secrets.delete(`master:${user}`); },
        getKeyBundle: async (user) => values.get(`bundle:${user}`) ?? null,
        setKeyBundle: async (user, bundle) => { values.set(`bundle:${user}`, bundle); },
        removeKeyBundle: async (user) => { values.delete(`bundle:${user}`); },
        getCryptoMode: async (user) => values.get(`mode:${user}`) ?? 'local',
        setCryptoMode: async (mode, user) => { values.set(`mode:${user}`, mode); },
        getSyncEnabled: async () => true,
        getKeyEpoch: async (user) => values.get(`epoch:${user}`) ?? 0,
        setKeyEpoch: async (user, epoch) => { values.set(`epoch:${user}`, epoch); },
        getVaultGeneration: async (user) => values.get(`generation:${user}`) ?? 0,
        setVaultGeneration: async (user, generation) => { values.set(`generation:${user}`, generation); },
        getSyncResetBlocked: async () => false,
        getResetRecoveryPending: async () => false,
        getRemoteDisableRescuePending: async (user) => values.get(`rescue:${user}`) ?? false,
        setRemoteDisableRescuePending: async (user, pending) => { values.set(`rescue:${user}`, pending); },
        getKeepLocalNotes: async () => false,
        getAutoEncryptionOptOut: async (user) => values.get(`optout:${user}`) ?? false,
    };
    // Anything else the code asks for: nothing stored, writes accepted.
    const storage = new Proxy(known, {
        get: (target, name) => target[name] ?? (String(name).startsWith('get') ? async () => null : async () => {}),
    });
    const syncLog = [];
    const appStateListeners = [];
    const netInfoListeners = [];
    const sync = {
        holds: 0,
        holdForKeyCheck() {
            sync.holds++;
            let released = false;
            return () => { if (!released) { released = true; sync.holds--; } };
        },
        setSyncEnabled: (enabled) => { values.set('syncEnabled', enabled); syncLog.push(`enabled:${enabled}`); },
        setEncryptionTransitionToken: () => {},
        setKeyEpoch: () => {}, setVaultGeneration: () => {},
        registerEncryptionConflictHandler: () => {},
        holdForEncryptionSetup: (ms) => { syncLog.push(`setup-hold:${ms}`); },
        releaseEncryptionHold: () => { syncLog.push('setup-release'); },
        pullAllFromServer: async () => { syncLog.push('pull'); },
    };
    const server = {
        state: deferred(),
        bundle: deferred(),
        stateCalls: 0,
        bundleCalls: 0,
    };
    const e2eeApi = {
        fetchState: () => { server.stateCalls++; return server.state.promise; },
        fetchKeyBundle: () => { server.bundleCalls++; return server.bundle.promise; },
    };
    const hooks = {
        createContext: () => ({ Provider: 'Provider' }),
        useContext: () => undefined,
        useState: (initial) => [initial, () => {}],
        useEffect: () => {}, useCallback: (fn) => fn, useRef: (current) => ({ current }), useMemo: (fn) => fn(),
        createElement: (type, props) => ({ type, props }),
    };
    const overrides = {
        'react-native': {
            Platform: { OS: 'android' }, NativeModules: {},
            InteractionManager: { runAfterInteractions: (fn) => fn() },
            AppState: {
                addEventListener: (event, listener) => {
                    appStateListeners.push(listener);
                    return { remove() { appStateListeners.splice(appStateListeners.indexOf(listener), 1); } };
                },
                currentState: 'active',
            },
        },
        '@react-native-community/netinfo': {
            addEventListener: (listener) => {
                netInfoListeners.push(listener);
                return () => { netInfoListeners.splice(netInfoListeners.indexOf(listener), 1); };
            },
            fetch: async () => ({ isConnected: false }),
        },
        'react': hooks,
        'expo-crypto': { getRandomBytesAsync: async (n) => new Uint8Array(randomBytes(n)) },
        'expo-sqlite': { openDatabaseAsync: async () => sqlite },
        '@react-native-async-storage/async-storage': {
            getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, getAllKeys: async () => [], multiSet: async () => {}, multiRemove: async () => {},
        },
        [path.join(root, 'src/utils/storage.ts')]: {
            storage, setPendingDecryptSync: async () => {}, clearPendingDecryptSync: async () => {},
            clearSyncLockBannerDismissed: async () => {},
        },
        [path.join(root, 'src/services/AudioService.ts')]: { AudioService: { deleteAudioFile: async () => {}, eraseLeftovers: async () => {}, storedAudioSettled: async () => {}, listStoredAudioFiles: async () => [], moveAudioFileToDeviceKey: async () => 'missing' } },
        [path.join(root, 'src/services/SyncService.ts')]: { syncService: sync },
        [path.join(root, 'src/services/keyBackup.ts')]: { backupKey: async () => null, removeKeyBackup: async () => {}, restoreKey: async () => null },
        [path.join(root, 'src/widgets/widgetBridge.ts')]: { clearWidgetSnapshots: async () => {} },
        [path.join(root, 'src/api/e2ee.ts')]: { e2eeApi, E2EEEnableConflictError: class extends Error {} },
        [path.join(root, 'src/api/notes.ts')]: { notesApi: {} },
        [path.join(root, 'src/hooks/useAuth.ts')]: { useAuth: () => ({ userId: USER, isGuest: false, isAuthenticated: true }) },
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
                if (overrides[base + '.ts']) return overrides[base + '.ts'];
                for (const suffix of ['.ts', '.tsx']) {
                    if (fs.existsSync(base + suffix)) return load(base + suffix);
                }
            }
            return localRequire(request);
        };
        const source = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
            fileName: resolved,
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText;
        vm.runInThisContext(`(function(require, module, exports) { ${source}\n})`, { filename: resolved })(requireApp, module, module.exports);
        return module.exports;
    }

    const e2ee = load('src/crypto/e2ee.ts');
    const crypto = load('src/crypto/encryption.ts');
    const db = load('src/services/DatabaseService.ts');

    // The state of a phone that used this account online before: its key and the
    // bundle it was unlocked with are kept, notes are encrypted with that key.
    async function seedDevice({ key = new Uint8Array(randomBytes(32)), epoch = 3 } = {}) {
        const bundle = bundleFor(key);
        secrets.set(`master:${USER}`, hex(key));
        values.set(`bundle:${USER}`, bundle);
        values.set(`mode:${USER}`, 'e2ee');
        values.set(`epoch:${USER}`, epoch);
        values.set(`generation:${USER}`, 1);
        e2ee.setMasterKey(key);
        crypto.setCryptoMode('e2ee');
        await db.saveNoteLocal(USER, { id: 'text', title: 'Встреча', content: 'Позвонить стоматологу', synced: 1 });
        await db.saveNoteLocal(USER, { id: 'voice', title: '', content: '', has_audio: true, audio_file_path: 'a.m4a', synced: 1 });
        // Process death: nothing is left in memory.
        e2ee.clearMasterKey();
        crypto.setCryptoMode('local');
        return { key, bundle };
    }

    // Renders EncryptionProvider once and starts its launch effect (loadState).
    function launch() {
        const effects = [];
        const setters = [];
        hooks.useState = (initial) => {
            const index = setters.length;
            const log = [];
            setters.push(log);
            return [initial, (value) => { log.push(value); }];
        };
        hooks.useEffect = (callback) => effects.push(callback);
        load('src/context/EncryptionContext.tsx').EncryptionProvider({ children: null });
        effects[0](); // setStatusKey + loadState
        const last = (index) => setters[index][setters[index].length - 1];
        return {
            status: () => last(0),
            recoveryCode: () => last(6),
            loaded: () => setters[10].includes(USER),
            async finished() {
                for (let i = 0; i < 500 && !setters[10].includes(USER); i++) await tick();
                assert.ok(setters[10].includes(USER), 'loadState did not finish');
            },
        };
    }

    const visibleTitles = async () => (await db.getNotesLocal(USER))
        .filter((n) => !n.locked && !n.deleted)
        .map((n) => n.title || (n.has_audio ? '(voice)' : ''))
        .sort();

    // What the app does on coming back to the front / to the network.
    const foreground = () => [...appStateListeners].forEach((listener) => listener('active'));
    const network = (isConnected) => [...netInfoListeners].forEach((listener) => listener({ isConnected, isInternetReachable: isConnected }));

    return {
        e2ee, crypto, db, secrets, values, server, sync, syncLog, seedDevice, launch, visibleTitles,
        foreground, network, appStateListeners, netInfoListeners, close: () => database.close(),
    };
}

function bundleFor(key) {
    // Shape only: these tests never unwrap it; key_id ties it to its master key.
    const { createHash } = require('node:crypto');
    return {
        version: 2,
        kdf: { name: 'PBKDF2-HMAC-SHA256', iterations: 1, salt: '00' },
        wrap: { name: 'AES-256-GCM', nonce: '00' },
        wrapped_key: '00',
        created_at: new Date().toISOString(),
        secret_mode: 'recovery_code',
        key_id: createHash('sha256').update(key).digest('hex'),
    };
}

const offline = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });

test('cold start without network: encrypted notes are readable before the server answers', async () => {
    const a = app();
    try {
        const { key } = await a.seedDevice();
        const ui = a.launch();
        for (let i = 0; i < 20; i++) await tick();
        assert.equal(a.server.stateCalls, 1, 'the server is still asked');
        assert.equal(ui.loaded(), false, 'still waiting for the server');
        assert.ok(a.e2ee.hasMasterKey(), 'the key kept on this device is open while the requests hang');
        assert.deepEqual(a.e2ee.getMasterKey(), key);
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
        assert.equal(a.sync.holds, 1, 'uploads wait for the server check');

        a.server.state.reject(offline());
        a.server.bundle.reject(offline());
        await ui.finished();
        assert.equal(ui.status(), 'ready');
        assert.ok(a.e2ee.hasMasterKey());
        assert.ok(ui.recoveryCode(), 'the key is shown and backed up as before');
        assert.equal(a.sync.holds, 0, 'sync resumes once the state is settled');
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
    } finally { a.close(); }
});

test('online: the same key confirmed by the server stays open', async () => {
    const a = app();
    try {
        const { bundle } = await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        assert.ok(a.e2ee.hasMasterKey());
        a.server.state.resolve({ enc_mode: 'e2ee', key_epoch: 3, vault_generation: 1, transition_state: null });
        a.server.bundle.resolve(bundle);
        await ui.finished();
        assert.equal(ui.status(), 'ready');
        assert.ok(a.e2ee.hasMasterKey());
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
        assert.equal(a.sync.holds, 0);
    } finally { a.close(); }
});

test('online: notes read before the server answers are not decrypted again after it', async () => {
    const a = app();
    const marks = [];
    const log = console.log;
    console.log = (...args) => { marks.push(args.join(' ')); };
    try {
        const { bundle } = await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        const opened = a.e2ee.getMasterKey();
        await a.db.getNotesLocal(USER);
        a.server.state.resolve({ enc_mode: 'e2ee', key_epoch: 3, vault_generation: 1, transition_state: null });
        a.server.bundle.resolve(bundle);
        await ui.finished();
        assert.equal(a.e2ee.getMasterKey(), opened, 'the confirmed key is the one already open');
        await a.db.getNotesLocal(USER);
        const second = marks.find((line) => line.includes('notes_read_second'));
        // Both texts of the one encrypted note come from the first read.
        assert.match(second, / native=0 cached=2 /);
    } finally { console.log = log; a.close(); }
});

test('key replaced on another device: local notes are kept, the old key is dropped and the app locks', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        assert.ok(a.e2ee.hasMasterKey(), 'offline view before the answer');
        const newKey = new Uint8Array(randomBytes(32));
        a.server.state.resolve({ enc_mode: 'e2ee', key_epoch: 4, vault_generation: 1, transition_state: null });
        a.server.bundle.resolve(bundleFor(newKey));
        await ui.finished();
        assert.equal(ui.status(), 'locked');
        assert.equal(a.e2ee.hasMasterKey(), false, 'the old key is not kept in memory');
        assert.equal(a.secrets.has(`master:${USER}`), false, 'nor on the device');
        assert.equal(a.values.get(`bundle:${USER}`).key_id, bundleFor(newKey).key_id, 'the new bundle waits for its key');
        // Rows were re-wrapped with the device key before the old key went away.
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
        assert.equal(a.sync.holds, 0);
    } finally { a.close(); }
});

test('same epoch but a different server key: nothing is decrypted with the wrong key, rows are kept', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        const otherKey = new Uint8Array(randomBytes(32));
        a.server.state.resolve({ enc_mode: 'e2ee', key_epoch: 3, vault_generation: 1, transition_state: null });
        a.server.bundle.resolve(bundleFor(otherKey));
        await ui.finished();
        assert.equal(ui.status(), 'locked');
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.equal(a.secrets.has(`master:${USER}`), false);
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
    } finally { a.close(); }
});

test('encryption turned off on another device: rows are rescued to the device key, the master key is dropped', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve({ enc_mode: 'off', key_epoch: 4, vault_generation: 1, transition_state: null });
        a.server.bundle.resolve(null);
        await ui.finished();
        assert.equal(ui.status(), 'ready');
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.equal(a.secrets.has(`master:${USER}`), false);
        assert.equal(a.values.get(`mode:${USER}`), 'local');
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
        const raw = await a.db.getNotesLocal(USER);
        assert.ok(raw.every((n) => !n.encrypted_content || !a.crypto.isMasterCiphertext(n.encrypted_content)));
    } finally { a.close(); }
});

const STATE_3 = { enc_mode: 'e2ee', key_epoch: 3, vault_generation: 1, transition_state: null };
const timeout = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
const until = async (check, what) => {
    for (let i = 0; i < 500 && !check(); i++) await tick();
    assert.ok(check(), what);
};

// The server answered the state with the generation this device holds the key
// of, but the bundle request was lost (timeout, 5xx, a token not renewed in time).
test('state answered, bundle request lost, same epoch: the device key stays, uploads wait, nothing is locked', async () => {
    const a = app();
    try {
        const { key, bundle } = await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve(STATE_3);
        a.server.bundle.reject(timeout());
        await ui.finished();
        assert.equal(ui.status(), 'ready', 'not locked for a lost request');
        assert.deepEqual(a.e2ee.getMasterKey(), key);
        assert.ok(a.secrets.has(`master:${USER}`));
        assert.equal(a.values.get(`bundle:${USER}`).key_id, bundle.key_id);
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
        assert.equal(a.sync.holds, 1, 'uploads wait for the deferred check');
        assert.equal(a.appStateListeners.length, 1, 'checks again on coming back to the app');

        // Coming back to the app: the server confirms the same key.
        a.server.state = deferred(); a.server.bundle = deferred();
        a.server.state.resolve(STATE_3);
        a.server.bundle.resolve(bundle);
        a.foreground();
        await until(() => a.sync.holds === 0, 'uploads resume once the key is confirmed');
        assert.equal(ui.status(), 'ready');
        assert.deepEqual(a.e2ee.getMasterKey(), key);
        assert.equal(a.appStateListeners.length, 0, 'the check is over');
        assert.equal(a.netInfoListeners.length, 0);
    } finally { a.close(); }
});

test('deferred check retries on its own after a short wait', async () => {
    const a = app();
    try {
        const { bundle } = await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve(STATE_3);
        a.server.bundle.reject(Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } }));
        await ui.finished();
        assert.equal(a.sync.holds, 1);
        a.server.state = deferred(); a.server.bundle = deferred();
        a.server.state.resolve(STATE_3);
        a.server.bundle.resolve(bundle);
        const started = Date.now();
        for (let i = 0; i < 400 && a.sync.holds !== 0; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(a.sync.holds, 0, 'the first retry confirmed the key');
        assert.ok(Date.now() - started < 3000);
        assert.equal(ui.status(), 'ready');
    } finally { a.close(); }
});

test('deferred check keeps waiting while requests fail, and checks again when the network comes back', async () => {
    const a = app();
    try {
        const { bundle } = await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve(STATE_3);
        a.server.bundle.reject(timeout());
        await ui.finished();

        a.server.state = deferred(); a.server.bundle = deferred();
        a.server.state.reject(offline());
        a.server.bundle.reject(offline());
        const calls = a.server.bundleCalls;
        a.foreground();
        await until(() => a.server.bundleCalls === calls + 1, 'asked again');
        for (let i = 0; i < 20; i++) await tick();
        assert.equal(ui.status(), 'ready');
        assert.ok(a.e2ee.hasMasterKey());
        assert.equal(a.sync.holds, 1, 'still waiting');

        a.server.state = deferred(); a.server.bundle = deferred();
        a.server.state.resolve(STATE_3);
        a.server.bundle.resolve(bundle);
        a.network(false);
        a.network(true);
        await until(() => a.sync.holds === 0, 'confirmed once the network came back');
    } finally { a.close(); }
});

test('deferred check that finds another key: the full check runs, rows are kept, the app locks', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve(STATE_3);
        a.server.bundle.reject(timeout());
        await ui.finished();
        assert.equal(ui.status(), 'ready');

        const otherKey = new Uint8Array(randomBytes(32));
        a.server.state = deferred(); a.server.bundle = deferred();
        a.server.state.resolve(STATE_3);
        a.server.bundle.resolve(bundleFor(otherKey));
        a.foreground();
        await until(() => ui.status() === 'locked' && a.sync.holds === 0, 'the full check locks');
        assert.equal(a.e2ee.hasMasterKey(), false, 'the old key is not kept in memory');
        assert.equal(a.secrets.has(`master:${USER}`), false);
        assert.deepEqual(await a.visibleTitles(), ['(voice)', 'Встреча']);
    } finally { a.close(); }
});

test('bundle request lost but the server is at another epoch: locked as before, the key is closed', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve({ ...STATE_3, key_epoch: 4 });
        a.server.bundle.reject(timeout());
        await ui.finished();
        assert.equal(ui.status(), 'locked');
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.equal(a.sync.holds, 0);
        assert.equal(a.appStateListeners.length, 0, 'no deferred check');
    } finally { a.close(); }
});

test('server answers "no bundle" for an E2EE account: locked as before', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve(STATE_3);
        a.server.bundle.resolve(null);
        await ui.finished();
        assert.equal(ui.status(), 'locked');
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.ok(a.secrets.has(`master:${USER}`), 'the kept key is not deleted');
        assert.equal(a.sync.holds, 0);
    } finally { a.close(); }
});

test('bundle request lost during a transition started elsewhere: locked as before', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        const ui = a.launch();
        await tick();
        a.server.state.resolve({ ...STATE_3, transition_state: 'disabling', transition_owned: false });
        a.server.bundle.reject(timeout());
        await ui.finished();
        assert.equal(ui.status(), 'locked');
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.equal(a.sync.holds, 0);
    } finally { a.close(); }
});

test('bundle request lost and the kept bundle has no key id to check the key by: locked as before', async () => {
    const a = app();
    try {
        const { bundle } = await a.seedDevice({ epoch: 3 });
        const { key_id: _unused, ...legacy } = bundle;
        a.values.set(`bundle:${USER}`, legacy);
        const ui = a.launch();
        await tick();
        a.server.state.resolve(STATE_3);
        a.server.bundle.reject(timeout());
        await ui.finished();
        assert.equal(ui.status(), 'locked');
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.equal(a.sync.holds, 0);
    } finally { a.close(); }
});

test('a kept key that does not belong to the kept bundle is never opened early', async () => {
    const a = app();
    try {
        await a.seedDevice({ epoch: 3 });
        a.values.set(`bundle:${USER}`, bundleFor(new Uint8Array(randomBytes(32))));
        const ui = a.launch();
        for (let i = 0; i < 20; i++) await tick();
        assert.equal(a.e2ee.hasMasterKey(), false);
        assert.equal(a.sync.holds, 0);
        a.server.state.reject(offline());
        a.server.bundle.reject(offline());
        await ui.finished();
    } finally { a.close(); }
});

// A key kept in local mode: moving everything off it was cut short. It opens what
// is still under it, and changes nothing else.
test('an account in local mode stays local: a kept key only reads', async () => {
    const a = app();
    try {
        await a.seedDevice();
        a.values.set(`mode:${USER}`, 'local');
        const ui = a.launch();
        for (let i = 0; i < 20; i++) await tick();
        assert.equal(a.e2ee.hasMasterKey(), true, 'what is still under the key opens without the server');
        assert.equal(a.crypto.getCryptoMode(), 'local');
        assert.equal(a.crypto.isMasterCiphertext(await a.crypto.encrypt('new')), false, 'nothing new goes under it');
        a.server.state.reject(offline());
        a.server.bundle.reject(offline());
        await ui.finished();
        assert.equal(a.sync.holds, 0, 'uploads are not left on hold');
        assert.equal(a.values.get(`mode:${USER}`), 'local');
        assert.equal(a.crypto.getCryptoMode(), 'local');
    } finally { a.close(); }
});

// Signed in, syncing, never encrypted: automatic end-to-end setup runs after the
// load. Until it decides, uploads are held without a time limit: before, the
// launch let note text and audio go up in plain text if the setup failed.
test('an unencrypted syncing account holds uploads for automatic setup before sync is turned on', async () => {
    const a = app();
    try {
        a.values.set(`mode:${USER}`, 'local');
        const ui = a.launch();
        for (let i = 0; i < 20; i++) await tick();
        const hold = a.syncLog.indexOf('setup-hold:Infinity');
        assert.ok(hold >= 0, `uploads are held for automatic setup: ${a.syncLog.join(', ')}`);
        assert.ok(hold < a.syncLog.indexOf('enabled:true'), 'held before sync is turned on');
        assert.equal(a.syncLog.includes('setup-release'), false, 'the load itself never releases it');
        a.server.state.reject(offline());
        a.server.bundle.reject(offline());
        await ui.finished();
        assert.equal(a.syncLog.includes('setup-release'), false, 'a failed state request keeps it');
    } finally { a.close(); }
});

test('an account that turned encryption off is not held', async () => {
    const a = app();
    try {
        a.values.set(`mode:${USER}`, 'local');
        a.values.set(`optout:${USER}`, true);
        const ui = a.launch();
        a.server.state.resolve({ enc_mode: 'off', key_epoch: 2, vault_generation: 1, transition_state: null });
        a.server.bundle.resolve(null);
        await ui.finished();
        assert.equal(a.syncLog.some((e) => e.startsWith('setup-hold')), false);
    } finally { a.close(); }
});
