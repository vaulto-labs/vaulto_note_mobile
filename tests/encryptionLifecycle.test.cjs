// Host integration tests, NOT Android/UI tests. Run the production TypeScript
// against real SQLite and crypto, replacing only native/runtime boundaries.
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

function app() {
    const cache = new Map();
    const secrets = new Map();
    const values = new Map();
    let deviceKeyWrites = 0;
    const database = new DatabaseSync(':memory:');
    const sqlite = {
        runAsync: async (sql, params = []) => database.prepare(sql).run(...params),
        getAllAsync: async (sql, params = []) => database.prepare(sql).all(...params),
        getFirstAsync: async (sql, params = []) => database.prepare(sql).get(...params) ?? null,
        withTransactionAsync: async (fn) => fn(),
    };
    const storage = {
        getDeviceKey: async () => secrets.get('device') ?? null,
        setDeviceKey: async (key) => { deviceKeyWrites++; secrets.set('device', key); },
        getStoredMasterKey: async (user) => secrets.get(`master:${user}`) ?? null,
        removeStoredMasterKey: async (user) => { secrets.delete(`master:${user}`); },
        forgetMasterKey: async (user) => { secrets.delete(`master:${user}`); return true; },
        getMasterKeyToForget: async () => null, setMasterKeyToForget: async () => {},
        getUserId: async () => values.get('userId') ?? null,
        setUserId: async (user) => { values.set('userId', user); },
        removeUserId: async () => { values.delete('userId'); },
        getProvisionalUserId: async () => values.get('provisionalUserId') ?? null,
        setProvisionalUserId: async (user) => { if (user) values.set('provisionalUserId', user); else values.delete('provisionalUserId'); },
        getPendingNotesMove: async () => values.get('pendingMove') ?? null,
        setPendingNotesMove: async (move) => { if (move) values.set('pendingMove', move); else values.delete('pendingMove'); },
        getExpiredSessionOwner: async () => values.get('expiredSessionOwner') ?? null,
        setExpiredSessionOwner: async (owner) => { if (owner) values.set('expiredSessionOwner', owner); else values.delete('expiredSessionOwner'); },
        getUserProfile: async () => values.get('profile') ?? null,
        getAutoEncryptionOptOut: async () => true,
        setRefreshToken: async () => {},
        setKeepLocalNotes: async (keep) => { values.set('keep', keep); },
        getKeepLocalNotes: async () => values.get('keep') ?? false,
        getSyncEnabled: async () => false,
        getCryptoMode: async () => 'e2ee',
        getToken: async () => null, setToken: async () => {}, removeToken: async () => {}, removeRefreshToken: async () => {},
        setUserProfile: async (profile) => { values.set('profile', profile); }, removeUserProfile: async () => { values.delete('profile'); },
    };
    const sync = {
        setCurrentUser: async () => {},
        setAuthenticated: () => {},
        clearLocalSyncCursor: async (user) => { values.delete(`seq:${user}`); },
        setSyncEnabled: (enabled) => { values.set('syncEnabled', enabled); },
        setEncryptionTransitionToken: () => {},
        registerEncryptionConflictHandler: () => {},
    };
    const hooks = {
        createContext: () => ({ Provider: 'Provider' }),
        useState: () => { throw new Error('Seed the auth session before rendering'); },
        useEffect: () => {}, useCallback: (fn) => fn, useRef: (current) => ({ current }), useMemo: (fn) => fn(),
        createElement: (type, props) => ({ type, props }),
    };
    const overrides = {
        'react-native': { Platform: { OS: 'android' }, NativeModules: {}, InteractionManager: { runAfterInteractions: (fn) => fn() } },
        '@react-native-community/netinfo': {},
        'react': hooks,
        'expo-crypto': { getRandomBytesAsync: async (n) => new Uint8Array(randomBytes(n)) },
        'expo-sqlite': { openDatabaseAsync: async () => sqlite },
        'expo-secure-store': {
            getItemAsync: async (key) => secrets.get(key) ?? null,
            setItemAsync: async (key, value) => { secrets.set(key, value); },
        },
        '@react-native-async-storage/async-storage': {
            getItem: async (key) => values.get(key) ?? null,
            setItem: async (key, value) => { values.set(key, value); },
            removeItem: async (key) => { values.delete(key); },
            getAllKeys: async () => [...values.keys()],
        },
        [path.join(root, 'src/utils/storage.ts')]: { storage, clearSyncLockBannerDismissed: async () => {} },
        [path.join(root, 'src/services/AudioService.ts')]: { AudioService: { deleteAudioFile: async () => {}, eraseLeftovers: async () => {}, storedAudioSettled: async () => {}, listStoredAudioFiles: async () => [], moveAudioFileToDeviceKey: async () => 'missing' } },
        [path.join(root, 'src/services/SyncService.ts')]: { syncService: sync },
        [path.join(root, 'src/utils/deviceIdentity.ts')]: { getDeviceId: async () => 'test-device', getPlatformName: () => 'android' },
        [path.join(root, 'src/utils/authEvents.ts')]: { onUnauthorized: { subscribe: () => () => {} } },
        [path.join(root, 'src/api/auth.ts')]: { authApi: { anonymousAuth: async () => ({ user_id: 'guest', access_token: 'test' }) } },
        [path.join(root, 'src/api/e2ee.ts')]: { e2eeApi: {} },
        [path.join(root, 'src/api/tokenRefresh.ts')]: { freshAccessToken: async () => null, RESUME_REFRESH_MARGIN_MS: 120000, REQUEST_REFRESH_MARGIN_MS: 60000 },
        [path.join(root, 'src/api/notes.ts')]: { notesApi: {} },
        [path.join(root, 'src/services/guestAttestation.ts')]: { warmUpGuestAttestation: () => {} },
        [path.join(root, 'src/services/cloudAIConsent.ts')]: { prefetchCloudAIProvider: () => {} },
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
    function auth(user = 'alice') {
        const session = ['token', 'refresh', user, { id: user, provider: 'google' }, false, false];
        let i = 0;
        hooks.useState = () => [session[i++], () => {}];
        return load('src/context/AuthContext.tsx').AuthProvider({ children: null }).props.value;
    }
    // Nobody signed in yet: `user` is a guest, a provisional id or a signed-out account.
    function signedOut(user, profile = null) {
        const session = [null, null, user, profile, !!profile, false];
        let i = 0;
        hooks.useState = () => [session[i++], () => {}];
        return load('src/context/AuthContext.tsx').AuthProvider({ children: null }).props.value;
    }
    async function mountRetainedGuestEncryption(userId) {
        const effects = [];
        hooks.useState = (initial) => [initial, () => {}];
        hooks.useEffect = (callback) => effects.push(callback);
        overrides[path.join(root, 'src/hooks/useAuth.ts')] = { useAuth: () => ({ userId, isGuest: true, isAuthenticated: false }) };
        load('src/context/EncryptionContext.tsx').EncryptionProvider({ children: null });
        for (const effect of effects) effect();
        await new Promise(setImmediate);
    }
    return { load, auth, signedOut, sync, mountRetainedGuestEncryption, database, secrets, values, storage, overrides, get deviceKeyWrites() { return deviceKeyWrites; }, restartCrypto() { cache.delete(path.join(root, 'src/crypto/encryption.ts')); return load('src/crypto/encryption.ts'); } };
}

test('parallel first saves all decrypt after a cold app restart', async () => {
    const a = app();
    try {
        const crypto = a.load('src/crypto/encryption.ts');
        const texts = ['Заголовок 🔒', 'Секретная заметка\n- [x] молоко', 'AI version', ''];
        const ciphertexts = await Promise.all(texts.map(crypto.encrypt));
        const restarted = a.restartCrypto();
        assert.deepEqual(await Promise.all(ciphertexts.map(restarted.decrypt)), texts);
        assert.equal(a.deviceKeyWrites, 1);
        assert.ok(ciphertexts[0].startsWith('v3d.'));
        assert.ok(!ciphertexts[1].includes('молоко'));
    } finally { a.database.close(); }
});

test('a failed device key write is retried instead of caching an unusable key', async () => {
    const a = app();
    try {
        const persist = a.storage.setDeviceKey;
        a.storage.setDeviceKey = async () => { throw new Error('Keystore unavailable'); };
        const crypto = a.load('src/crypto/encryption.ts');
        await assert.rejects(crypto.encrypt('first save'), /Keystore unavailable/);
        a.storage.setDeviceKey = persist;
        const ciphertext = await crypto.encrypt('retry');
        assert.equal(await a.restartCrypto().decrypt(ciphertext), 'retry');
    } finally { a.database.close(); }
});

test('keep-on-device sign-out retains the scoped key, notes, versions and trash', async () => {
    const a = app();
    try {
        const key = new Uint8Array(randomBytes(32));
        a.secrets.set('master:alice', Buffer.from(key).toString('hex'));
        a.secrets.set('master:bob', 'other account key');
        a.values.set('userId', 'alice');
        const e2ee = a.load('src/crypto/e2ee.ts');
        e2ee.setMasterKey(key);
        const crypto = a.load('src/crypto/encryption.ts');
        crypto.setCryptoMode('e2ee');
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('alice', { id: 'n1', title: 'Секрет', content: 'После выхода', synced: 1 });
        await db.saveImprovementLocal('alice', { id: 'v1', note_id: 'n1', encrypted_title: await crypto.encrypt('Версия'), encrypted_content: await crypto.encrypt('Чеклист'), synced: 1 });
        const trash = { id: 't1', title: 'Корзина', content: 'Можно восстановить', recordings: [], deleted_at: new Date().toISOString() };
        await db.saveTrashEntry('alice', trash);
        await a.auth().signOut({ keepLocalNotes: true, wipeLocal: false });
        assert.equal(a.values.get('userId'), 'alice');
        assert.equal(a.values.get('keep'), true);
        assert.equal(a.secrets.get('master:bob'), 'other account key');
        // Simulate process death: only the retained account's SecureStore key is available.
        e2ee.clearMasterKey();
        const retained = await a.storage.getStoredMasterKey('alice');
        assert.ok(retained, 'keeping ciphertext must keep its decryption key');
        await a.mountRetainedGuestEncryption('alice');
        assert.equal(a.values.get('syncEnabled'), false, 'retaining local access must not resume account sync');
        assert.equal((await db.getNotesLocal('alice'))[0].content, 'После выхода');
        assert.equal((await db.getAllImprovementsLocal('alice'))[0].content, 'Чеклист');
        assert.deepEqual(await db.getTrashEntries('alice'), [trash]);
    } finally { a.database.close(); }
});

test('delete-on-device sign-out removes the local key and data', async () => {
    const a = app();
    try {
        a.values.set('userId', 'alice');
        a.secrets.set('master:alice', 'key');
        a.values.set('seq:alice', 152);
        a.values.set('seq:bob', 93);
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('alice', { id: 'n1', title: 'Delete me', content: 'test', synced: 1 });
        await db.saveNoteLocal('bob', { id: 'b1', content: 'Keep another account', synced: 1 });
        await a.auth().signOut({ keepLocalNotes: false, wipeLocal: true });
        assert.equal(await a.storage.getStoredMasterKey('alice'), null);
        assert.deepEqual(await db.getNotesLocal('alice'), []);
        assert.equal(a.values.has('seq:alice'), false, 'the next sign-in must pull the full server history');
        assert.equal(a.values.get('seq:bob'), 93);
        assert.equal((await db.getNotesLocal('bob'))[0].content, 'Keep another account');
    } finally { a.database.close(); }
});

test('notes saved before the guest session exists move to the guest when it arrives', async () => {
    const a = app();
    try {
        let answer;
        const pending = new Promise((resolve) => { answer = resolve; });
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { anonymousAuth: () => pending } };
        a.values.set('userId', 'alice');
        const db = a.load('src/services/DatabaseService.ts');
        // Sign-out starts a new guest session; the server (or Google Play) is slow.
        const signingOut = a.auth().signOut({ keepLocalNotes: false, wipeLocal: true });
        let provisional = null;
        for (let i = 0; i < 200 && !provisional; i++) {
            await new Promise(setImmediate);
            provisional = a.values.get('provisionalUserId') ?? null;
        }
        assert.ok(provisional, 'a provisional id is given at once');
        assert.equal(a.values.get('userId'), provisional, 'notes can be saved right away');
        await db.saveNoteLocal(provisional, { id: 'early', title: 'Written while offline', content: 'milk', synced: 0 });
        answer({ user_id: 'guest-1', access_token: 'token' });
        await signingOut;
        assert.equal(a.values.get('userId'), 'guest-1');
        assert.equal(a.values.has('provisionalUserId'), false);
        assert.equal((await db.getNotesLocal('guest-1'))[0]?.title, 'Written while offline');
        assert.equal(a.database.prepare('SELECT COUNT(*) AS n FROM notes WHERE user_id = ?').get(provisional).n, 0);
        // A save still holding the old id (an editor opened before the move)
        // lands on the guest, not back under the provisional id.
        await db.saveNoteLocal(provisional, { id: 'early', title: 'Edited after the move', content: 'milk, bread', synced: 0 });
        assert.equal(a.database.prepare('SELECT COUNT(*) AS n FROM notes WHERE user_id = ?').get(provisional).n, 0);
        assert.equal((await db.getNotesLocal('guest-1'))[0]?.title, 'Edited after the move');
    } finally { a.database.close(); }
});

test('a shared recording saving while the guest session arrives stays findable (no "Note not found")', async () => {
    const a = app();
    try {
        let answer;
        const pending = new Promise((resolve) => { answer = resolve; });
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { anonymousAuth: () => pending } };
        // The note's encryption is still running when the session arrives
        // (share right after the first launch, on a slow phone).
        const crypto = a.load('src/crypto/encryption.ts');
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let reached;
        const encrypting = new Promise((resolve) => { reached = resolve; });
        a.overrides[path.join(root, 'src/crypto/encryption.ts')] = {
            ...crypto,
            encrypt: async (text) => {
                if (text === 'Voice recording') { reached(); await gate; }
                return crypto.encrypt(text);
            },
        };
        a.values.set('userId', 'alice');
        const db = a.load('src/services/DatabaseService.ts');
        const queue = a.load('src/services/pendingTranscriptions.ts');
        const signingOut = a.auth().signOut({ keepLocalNotes: false, wipeLocal: true });
        let provisional = null;
        for (let i = 0; i < 200 && !provisional; i++) {
            await new Promise(setImmediate);
            provisional = a.values.get('provisionalUserId') ?? null;
        }
        assert.ok(provisional);
        const saving = db.saveNoteLocal(provisional, { id: 'shared', title: '', content: 'Voice recording', has_audio: true, synced: 0 });
        await encrypting;
        answer({ user_id: 'guest-1', access_token: 'token' });
        await signingOut;
        release();
        await saving;
        const owners = a.database.prepare('SELECT user_id FROM notes WHERE id = ?').all('shared').map((row) => row.user_id);
        assert.deepEqual(owners, ['guest-1'], 'the late write lands on the guest, not under the provisional id');
        // The editor still holds the provisional id: it finds the note, its
        // recording and its place in the retry queue.
        assert.equal((await db.getNoteById(provisional, 'shared'))?.content, 'Voice recording');
        await db.saveVoiceRecordingLocal(provisional, { id: 'v1', note_id: 'shared', file_path: 'a.m4a', duration: 11, created_at: new Date().toISOString() });
        assert.deepEqual((await db.getVoiceRecordingsLocal('guest-1', 'shared')).map((r) => r.id), ['v1']);
        await queue.enqueuePendingTranscription(provisional, { noteId: 'shared', recordingId: 'v1', variantId: 'original' });
        assert.deepEqual((await queue.getPendingTranscriptions('guest-1', 'shared')).map((job) => job.recordingId), ['v1']);
        // A row that still ended up under the old id is moved when looked for.
        a.database.prepare('UPDATE notes SET user_id = ? WHERE id = ?').run(provisional, 'shared');
        assert.equal((await db.getNoteById('guest-1', 'shared'))?.content, 'Voice recording');
        assert.equal(a.database.prepare('SELECT user_id FROM notes WHERE id = ?').get('shared').user_id, 'guest-1');
    } finally { a.database.close(); }
});

test('SecureStore errors never masquerade as a missing or successfully saved device key', async () => {
    const a = app();
    try {
        delete a.overrides[path.join(root, 'src/utils/storage.ts')];
        const native = a.overrides['expo-secure-store'];
        native.getItemAsync = async () => { throw new Error('Keychain temporarily unavailable'); };
        native.setItemAsync = async () => { throw new Error('Keychain write failed'); };
        const { storage } = a.load('src/utils/storage.ts');
        await assert.rejects(storage.getDeviceKey(), /Keychain temporarily unavailable/);
        await assert.rejects(storage.setDeviceKey('ab'.repeat(32)), /Keychain write failed/);
    } finally { a.database.close(); }
});

test('deleting one account leaves the other account notes, versions and trash intact', async () => {
    const a = app();
    try {
        const db = a.load('src/services/DatabaseService.ts');
        const crypto = a.load('src/crypto/encryption.ts');
        for (const user of ['alice', 'bob']) {
            await db.saveNoteLocal(user, { id: `${user}-note`, content: `Note for ${user}` });
            await db.saveImprovementLocal(user, { id: `${user}-version`, note_id: `${user}-note`, encrypted_content: await crypto.encrypt(`Version for ${user}`) });
            await db.saveTrashEntry(user, { id: `${user}-trash`, title: user, content: 'trash', recordings: [], deleted_at: new Date().toISOString() });
        }
        const pending = a.load('src/services/pendingTranscriptions.ts');
        for (const user of ['alice', 'bob']) await pending.enqueuePendingTranscription(user, { noteId: `${user}-note`, recordingId: 'r', variantId: 'original' });
        await db.wipeLocalDatabase('alice');
        assert.equal((await pending.getPendingTranscriptions('alice', 'alice-note')).length, 0);
        assert.equal((await pending.getPendingTranscriptions('bob', 'bob-note')).length, 1);
        assert.deepEqual(await db.getNotesLocal('alice'), []);
        assert.deepEqual(await db.getAllImprovementsLocal('alice'), []);
        assert.deepEqual(await db.getTrashEntries('alice'), []);
        assert.equal((await db.getNotesLocal('bob'))[0].content, 'Note for bob');
        assert.equal((await db.getAllImprovementsLocal('bob'))[0].content, 'Version for bob');
        assert.equal((await db.getTrashEntries('bob'))[0].title, 'bob');
    } finally { a.database.close(); }
});

test('deleting from the device also erases recordings no row names, unless another account has data here', async () => {
    const a = app();
    try {
        const erased = [];
        a.overrides[path.join(root, 'src/services/AudioService.ts')].AudioService.eraseLeftovers = async (options) => {
            erased.push([options.storedRecordings, [...options.keepIncoming]]);
        };
        const db = a.load('src/services/DatabaseService.ts');
        const journal = 'vaulto_recording_intake_v1';
        const intake = (name, owner) => ({ sourceUri: `file:///files/incoming/${name}`, kind: 'shared', receivedAt: 1, ...(owner ? { owner } : {}) });
        const seed = async () => {
            await db.saveNoteLocal('alice', { id: 'an', content: 'A', audio_file_path: 'file:///files/audio/a.m4a' });
            // Her trash no longer decrypts: the file is named only inside it.
            a.database.prepare('INSERT OR REPLACE INTO trash (id, user_id, payload, deleted_at) VALUES (?, ?, ?, ?)').run('at', 'alice', 'v3m.unreadable', '2026-12-23');
            a.values.set(journal, JSON.stringify([intake('nobody.wav'), intake('alice.wav', 'alice')]));
        };
        await seed();
        await db.wipeLocalDatabase('alice');
        assert.deepEqual(erased.pop(), [true, []]);
        assert.equal(a.values.has(journal), false, 'no shared file of hers becomes the next account\'s note');

        await seed();
        await db.saveNoteLocal('bob', { id: 'bn', content: 'B' });
        await db.wipeLocalDatabase('alice');
        assert.deepEqual(erased.pop(), [false, []]);

        await seed();
        a.database.prepare('DELETE FROM notes').run();
        a.values.set(journal, JSON.stringify([intake('alice.wav', 'alice'), intake('bob.wav', 'bob')]));
        await db.wipeLocalDatabase('alice');
        assert.deepEqual(erased.pop(), [false, ['bob.wav']]);
    } finally { a.database.close(); }
});

test('sign-out warns about locked, local-only, changed-version and unsent audio notes', async () => {
    const a = app();
    try {
        const e2ee = a.load('src/crypto/e2ee.ts');
        e2ee.setMasterKey(new Uint8Array(randomBytes(32)));
        const crypto = a.load('src/crypto/encryption.ts');
        crypto.setCryptoMode('e2ee');
        const db = a.load('src/services/DatabaseService.ts');
        const notes = [
            { id: 'safe', synced: 1 },
            { id: 'edit', synced: 1, dirty: true },
            { id: 'local', synced: 1, storage_scope: 'local_only' },
            { id: 'version', synced: 1 },
            { id: 'audio', synced: 1, has_audio: true, audio_file_path: '/test.m4a', audio_synced: 0 },
            { id: 'new', synced: 0 },
            { id: 'deleted', synced: 0, deleted: true },
        ];
        for (const note of notes) await db.saveNoteLocal('alice', { title: note.id, content: 'encrypted', ...note });
        await db.saveImprovementLocal('alice', { id: 'v1', note_id: 'version', encrypted_content: await crypto.encrypt('unsent version'), dirty: true, synced: 0 });
        await db.saveImprovementLocal('alice', { id: 'v2', note_id: 'version', encrypted_content: await crypto.encrypt('another version'), dirty: true, synced: 0 });
        await db.saveNoteLocal('bob', { id: 'other', content: 'another account', dirty: true });
        e2ee.clearMasterKey();
        assert.equal(await db.getSignOutDataAtRiskCount('alice'), 5, 'count notes once, including unreadable ciphertext');
        assert.equal(await db.getSignOutDataAtRiskCount('bob'), 1);
    } finally { a.database.close(); }
});

test('a recovery key restores server ciphertext and audio on a clean installation', async () => {
    const a = app();
    try {
        const e2ee = a.load('src/crypto/e2ee.ts');
        const crypto = a.load('src/crypto/encryption.ts');
        const code = await e2ee.generateRecoveryCode();
        const master = e2ee.masterKeyFromRecoveryCode(code);
        const bundle = await e2ee.wrapMasterKey(master, code, 'recovery_code');
        e2ee.setMasterKey(master);
        crypto.setCryptoMode('e2ee');
        const content = 'Восстановление после переустановки 🔐\n- [x] Готово';
        const ciphertext = await crypto.encryptForSync(content);
        const audio = Buffer.from(randomBytes(128)).toString('base64');
        const audioCiphertext = await crypto.encryptAudioBase64ForSync(audio);
        e2ee.clearMasterKey();
        a.secrets.clear();
        const fresh = a.restartCrypto();
        fresh.setCryptoMode('e2ee');
        await assert.rejects(fresh.decrypt(ciphertext), /E2EE locked/);
        await assert.rejects(fresh.encryptForSync('local edit'), /E2EE locked/);
        e2ee.setMasterKey(await e2ee.unwrapMasterKeyAsync(bundle, code.toUpperCase().replace(/ /g, '\n')));
        assert.equal(await fresh.decryptFromSync(ciphertext), content);
        assert.equal(await fresh.decryptAudioBase64FromSync(audioCiphertext), audio);
        e2ee.setMasterKey(new Uint8Array(randomBytes(32)));
        await assert.rejects(fresh.decryptFromSync(ciphertext));
        await assert.rejects(fresh.decryptAudioBase64FromSync(audioCiphertext));
    } finally { a.database.close(); }
});


test('voice recording transcripts are encrypted in SQLite and hidden while their parent vault is locked', async () => {
    const a = app();
    try {
        const db = a.load('src/services/DatabaseService.ts');
        const crypto = a.load('src/crypto/encryption.ts');
        const e2ee = a.load('src/crypto/e2ee.ts');
        const key = new Uint8Array(randomBytes(32));
        e2ee.setMasterKey(key); crypto.setCryptoMode('e2ee');
        await db.saveNoteLocal('alice', { id: 'voice-note', title: 'Private dictation', content: '' });
        await db.saveVoiceRecordingLocal('alice', { id: 'recording', note_id: 'voice-note', file_path: '/encrypted.m4a', duration: 12, created_at: new Date().toISOString(), transcription: 'Call Alice on Friday' });
        const raw = a.database.prepare('SELECT transcription FROM voice_recordings WHERE id = ?').get('recording').transcription;
        assert.match(raw, /^v3d\./);
        assert.equal((await db.getVoiceRecordingsLocal('alice', 'voice-note'))[0].transcription, 'Call Alice on Friday');
        assert.equal((await db.getNotesLocal('alice'))[0].voice_files[0].transcription, 'Call Alice on Friday');
        e2ee.clearMasterKey();
        assert.equal((await db.getVoiceRecordingsLocal('alice', 'voice-note'))[0].transcription, undefined);
        e2ee.setMasterKey(key); crypto.setCryptoMode('local');
        await db.decryptAndRescueAllNotes('alice'); e2ee.clearMasterKey();
        assert.equal((await db.getVoiceRecordingsLocal('alice', 'voice-note'))[0].transcription, 'Call Alice on Friday');
    } finally { a.database.close(); }
});

test('reading a legacy plaintext voice transcript migrates it without rewriting other accounts', async () => {
    const a = app();
    try {
        const db = a.load('src/services/DatabaseService.ts');
        for (const user of ['alice', 'bob']) {
            await db.saveNoteLocal(user, { id: user+'-n', content: 'note' });
            await db.saveVoiceRecordingLocal(user, { id: user+'-r', note_id: user+'-n', file_path: '/encrypted.m4a', duration: 2, created_at: new Date().toISOString() });
            a.database.prepare('UPDATE voice_recordings SET transcription = ? WHERE id = ?').run('Legacy '+user, user+'-r');
        }
        assert.equal((await db.getVoiceRecordingsLocal('alice', 'alice-n'))[0].transcription, 'Legacy alice');
        assert.match(a.database.prepare('SELECT transcription FROM voice_recordings WHERE id = ?').get('alice-r').transcription, /^v3d\./);
        assert.equal(a.database.prepare('SELECT transcription FROM voice_recordings WHERE id = ?').get('bob-r').transcription, 'Legacy bob');
    } finally { a.database.close(); }
});

test('a failed note write is reported to sync, so its cursor does not skip the change', async () => {
    const a = app();
    try {
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('alice', { id: 'n1', title: 'First', content: 'stored', synced: 1 });
        const prepare = a.database.prepare.bind(a.database);
        a.database.prepare = (sql) => {
            if (/insert|update/i.test(sql) && /notes/i.test(sql)) {
                throw new Error('database is locked');
            }
            return prepare(sql);
        };
        // UI saves keep their old behaviour (logged, not thrown)...
        await db.saveNoteLocal('alice', { id: 'n2', content: 'ui save', synced: 0 });
        // ...but the sync engine learns the server change was not stored.
        await assert.rejects(
            db.saveNoteLocal('alice', { id: 'n3', content: 'from server', synced: 1 }, { throwOnError: true }),
            /database is locked/,
        );
    } finally { a.database.close(); }
});

const GOOGLE = { id: 'alice', provider: 'google' };
const ownerOf = (a, id) => a.database.prepare('SELECT user_id FROM notes WHERE id = ?').get(id)?.user_id;
// SyncService.setCurrentUser moves the guest's notes first.
const syncMoves = (a) => { a.sync.setCurrentUser = async (to, from) => { if (to && from) await a.load('src/services/DatabaseService.ts').migrateGuestData(from, to); }; };

test('401 guest recovery keeps the local owner across a cold start without moving notes', async () => {
    const a = app();
    try {
        let token = 'expired';
        a.storage.getToken = async () => token;
        a.storage.setToken = async (value) => { token = value; };
        a.storage.getRefreshToken = async () => null;
        let unauthorized;
        a.overrides[path.join(root, 'src/utils/authEvents.ts')] = {
            onUnauthorized: { subscribe: (listener) => { unauthorized = listener; return () => { unauthorized = null; }; } },
        };
        const guest = { id: 'guest', provider: 'anonymous', is_verified: false };
        a.overrides[path.join(root, 'src/api/auth.ts')] = {
            authApi: {
                anonymousAuth: async () => ({ user_id: guest.id, access_token: 'guest-token' }),
                getProfile: async () => guest,
            },
        };
        a.values.set('userId', 'alice');
        a.values.set('profile', GOOGLE);
        syncMoves(a);
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('alice', { id: 'drawing', title: 'Sketch', content: 'Stroke data', synced: 0 });

        function mount(seed, restore) {
            const effects = [];
            const state = [...seed];
            let index = 0;
            const react = a.overrides.react;
            react.useState = (initial) => {
                const i = index++;
                if (i >= state.length) state[i] = initial;
                return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
            };
            react.useEffect = (effect) => { effects.push(effect); };
            a.load('src/context/AuthContext.tsx').AuthProvider({ children: null });
            // Register the real unauthorized handler, and on restart run loadSession.
            const cleanup = [effects[2]()];
            if (restore) cleanup.push(effects[3]());
            return { state, close: () => cleanup.forEach((fn) => fn?.()) };
        }
        async function until(predicate, message) {
            for (let i = 0; i < 200; i++) {
                if (predicate()) return;
                await new Promise(setImmediate);
            }
            assert.fail(message);
        }
        const first = mount(['expired', null, 'alice', GOOGLE, false, false], false);
        unauthorized();
        await until(() => first.state[1] === null && first.state[0] === 'guest-token', 'guest session did not finish');
        assert.equal(first.state[2], 'alice');
        assert.equal(await a.storage.getUserId(), 'alice');
        assert.deepEqual(await a.storage.getExpiredSessionOwner(), { localId: 'alice', guestId: 'guest' });
        assert.equal(await a.storage.getKeepLocalNotes(), false);
        assert.equal((await db.getNotesLocal('alice'))[0]?.content, 'Stroke data');
        assert.deepEqual(await db.getNotesLocal('guest'), []);
        first.close();

        const restarted = mount([null, null, null, null, false, true], true);
        await until(() => restarted.state[3]?.id === 'guest' && restarted.state[5] === false, 'cached guest profile did not load');
        await new Promise(setImmediate); // Let the background profile refresh and sync finish.
        assert.equal(restarted.state[2], 'alice');
        assert.equal(await a.storage.getUserId(), 'alice');
        assert.equal(await a.storage.getKeepLocalNotes(), false);
        assert.equal((await db.getNotesLocal('alice'))[0]?.content, 'Stroke data');
        assert.deepEqual(await db.getNotesLocal('guest'), []);
        restarted.close();

        // A subsequent account sign-in must not claim the expired account's notes.
        a.overrides[path.join(root, 'src/api/auth.ts')].authApi.getProfile = async () => ({ id: 'bob', provider: 'google' });
        await a.signedOut('alice', guest).signIn('bob-token', 'refresh');
        assert.equal((await db.getNotesLocal('alice'))[0]?.content, 'Stroke data');
        assert.deepEqual(await db.getNotesLocal('bob'), []);
    } finally { a.database.close(); }
});

test('an expired session whose guest sign-up fails still shows the notes at the next launch', async () => {
    const a = app();
    try {
        let token = 'expired';
        a.storage.getToken = async () => token;
        a.storage.setToken = async (value) => { token = value; };
        a.storage.getRefreshToken = async () => null;
        let unauthorized;
        a.overrides[path.join(root, 'src/utils/authEvents.ts')] = {
            onUnauthorized: { subscribe: (listener) => { unauthorized = listener; return () => {}; } },
        };
        let online = false;
        const preserved = [];
        a.overrides[path.join(root, 'src/api/auth.ts')] = {
            authApi: {
                anonymousAuth: async () => {
                    preserved.push(await a.storage.getExpiredSessionOwner());
                    if (!online) throw Object.assign(new Error('refused'), { response: { status: 429 } });
                    return { user_id: 'guest', access_token: 'guest-token' };
                },
                getProfile: async () => ({ id: 'guest', provider: 'anonymous', is_verified: false }),
            },
        };
        a.values.set('userId', 'alice');
        a.values.set('profile', GOOGLE);
        syncMoves(a);
        const mount = (restore) => {
            const effects = [];
            const state = [];
            let index = 0;
            a.overrides.react.useState = (initial) => {
                const i = index++;
                state[i] = initial;
                return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
            };
            a.overrides.react.useEffect = (effect) => { effects.push(effect); };
            a.load('src/context/AuthContext.tsx').AuthProvider({ children: null });
            const cleanup = [effects[2]()];
            if (restore) cleanup.push(effects[3]());
            return { state, close: () => cleanup.forEach((fn) => fn?.()) };
        };
        const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(setImmediate); };

        const first = mount(false);
        unauthorized();
        await settle();
        first.close();
        assert.equal(first.state[2], 'alice');
        assert.deepEqual(preserved, [{ localId: 'alice', guestId: '' }], 'written down before the request');

        token = null; // the 401 dropped it
        online = true;
        const second = mount(true);
        await settle();
        second.close();
        assert.equal(second.state[2], 'alice', 'her notes stay on screen');
        assert.equal(await a.storage.getUserId(), 'alice');
        assert.deepEqual(await a.storage.getExpiredSessionOwner(), { localId: 'alice', guestId: 'guest' });
    } finally { a.database.close(); }
});

test('signing in before any guest session existed brings the notes along', async () => {
    const a = app();
    try {
        a.values.set('userId', 'prov-1');
        a.values.set('provisionalUserId', 'prov-1');
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { getProfile: async () => GOOGLE } };
        syncMoves(a);
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('prov-1', { id: 'first', content: 'First note', synced: 0 });
        await a.signedOut('prov-1').signIn('t', 'r');
        const [note] = await db.getNotesLocal('alice');
        assert.equal(note?.content, 'First note');
        assert.equal(note.dirty, true, 'and they go up');
        assert.equal(a.values.has('provisionalUserId'), false);
        assert.equal(a.values.has('pendingMove'), false);
        // An editor opened before the sign-in saves into the account.
        await db.saveNoteLocal('prov-1', { id: 'late', content: 'Late', synced: 0 });
        assert.equal(ownerOf(a, 'late'), 'alice');
    } finally { a.database.close(); }
});

test('notes kept from another account still do not move into the one signing in', async () => {
    const a = app();
    try {
        a.values.set('userId', 'bob');
        a.values.set('profile', { id: 'guest', provider: 'anonymous' });
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { getProfile: async () => GOOGLE } };
        syncMoves(a);
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('bob', { id: 'b1', content: 'Bob', synced: 1 });
        await a.signedOut('bob', a.values.get('profile')).signIn('t', 'r');
        assert.equal(ownerOf(a, 'b1'), 'bob');
    } finally { a.database.close(); }
});

test('a move of the guest notes that fails at sign-in stays written down', async () => {
    const a = app();
    try {
        const guest = { id: 'guest', provider: 'anonymous' };
        a.values.set('userId', 'guest');
        a.values.set('profile', guest);
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { getProfile: async () => GOOGLE } };
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('guest', { id: 'g1', content: 'Guest', synced: 0 });
        a.database.exec("CREATE TRIGGER full BEFORE UPDATE ON notes BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END");
        await a.signedOut('guest', guest).signIn('t', 'r');
        assert.equal(ownerOf(a, 'g1'), 'guest');
        assert.deepEqual(a.values.get('pendingMove'), { from: 'guest', to: 'alice' });
        a.database.exec('DROP TRIGGER full');
        assert.equal(await db.migrateGuestData('guest', 'alice'), true, 'what the next launch does');
        assert.equal(ownerOf(a, 'g1'), 'alice');
    } finally { a.database.close(); }
});

test('a sign-in that fails on the network keeps the notes in place and the key that reads them', async () => {
    const a = app();
    try {
        const key = new Uint8Array(randomBytes(32));
        a.secrets.set('master:alice', Buffer.from(key).toString('hex'));
        a.values.set('userId', 'alice'); // her session expired
        a.load('src/crypto/e2ee.ts').setMasterKey(key);
        a.load('src/crypto/encryption.ts').setCryptoMode('e2ee');
        const down = async () => { throw new Error('Network Error'); };
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { getProfile: down, anonymousAuth: down } };
        const db = a.load('src/services/DatabaseService.ts');
        await db.saveNoteLocal('alice', { id: 'n1', content: 'Not sent yet', synced: 0, dirty: true });
        await assert.rejects(a.signedOut('alice').signIn('t', 'r'), /Network Error/);
        assert.equal(a.values.get('userId'), 'alice');
        assert.ok(await a.storage.getStoredMasterKey('alice'));
        assert.equal((await db.getNotesLocal('alice'))[0].content, 'Not sent yet');
    } finally { a.database.close(); }
});

test('a guest session answered after the sign-in does not replace the account', async () => {
    const a = app();
    try {
        a.values.set('userId', 'prov-1');
        a.values.set('provisionalUserId', 'prov-1');
        let answer;
        const pending = new Promise((resolve) => { answer = resolve; });
        a.overrides[path.join(root, 'src/api/auth.ts')] = { authApi: { getProfile: async () => GOOGLE, anonymousAuth: () => pending } };
        a.overrides['@react-native-community/netinfo'] = { addEventListener: () => () => {}, fetch: async () => null };
        a.overrides['react-native'].AppState = { addEventListener: () => ({ remove() {} }) };
        syncMoves(a);
        const effects = [];
        const react = a.overrides.react;
        react.useEffect = (effect) => { effects.push(effect); };
        const session = a.signedOut('prov-1');
        const guest = a.load('src/utils/guestSession.ts');
        // The effect that registers how a guest session is made.
        effects[1]();
        const attempt = guest.ensureGuestSession();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await session.signIn('t', 'r');
        answer({ user_id: 'guest', access_token: 'guest-token' });
        await attempt;
        assert.equal(a.values.get('userId'), 'alice');
        assert.equal(a.values.get('profile').id, 'alice');
    } finally { a.database.close(); }
});

// What 1.0.133 left on the phone, opened by this version: it wrote down nobody
// as the owner of the notes after a 401 (getExpiredSessionOwner is new).
const GUEST = { id: 'guest', provider: 'anonymous', is_verified: false };
function afterUpdate({ userId, profile = GUEST, token = 'guest-token', provisional }) {
    const a = app();
    a.storage.getToken = async () => token;
    a.storage.setToken = async (value) => { token = value; };
    a.storage.getRefreshToken = async () => null;
    const server = { profile: GUEST };
    a.overrides[path.join(root, 'src/api/auth.ts')] = {
        authApi: { getProfile: async () => server.profile, anonymousAuth: async () => ({ user_id: 'guest', access_token: 'guest-token' }) },
    };
    a.values.set('userId', userId);
    if (profile) a.values.set('profile', profile);
    if (provisional) a.values.set('provisionalUserId', provisional);
    syncMoves(a);
    const db = a.load('src/services/DatabaseService.ts');
    /** One launch: the user whose notes are on screen, and those notes. */
    const launch = async () => {
        const effects = [];
        const state = [];
        let index = 0;
        a.overrides.react.useState = (initial) => {
            const i = index++;
            state[i] = initial;
            return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
        };
        a.overrides.react.useEffect = (effect) => { effects.push(effect); };
        a.load('src/context/AuthContext.tsx').AuthProvider({ children: null });
        const close = effects[3]();
        for (let i = 0; i < 100; i++) await new Promise(setImmediate);
        close();
        return { user: state[2], isGuest: state[4], notes: (await db.getNotesLocal(state[2])).map((note) => note.id).sort() };
    };
    return { a, db, server, launch };
}

for (const [name, seed] of Object.entries({
    'a guest session was there': {},
    'no guest session yet': { token: null, profile: GOOGLE },
    'cut off before the guest profile was written': { profile: GOOGLE },
})) test(`update from 1.0.133 with an expired account (${name}): its notes stay on screen and its own`, async () => {
    const { a, db, server, launch } = afterUpdate({ userId: 'alice', ...seed });
    try {
        await db.saveNoteLocal('alice', { id: 'n1', content: 'Sent', synced: 1 });
        await db.saveNoteLocal('alice', { id: 'n2', content: 'Not sent yet', synced: 0 });
        for (const time of ['first', 'second']) {
            assert.deepEqual(await launch(), { user: 'alice', isGuest: true, notes: ['n1', 'n2'] }, `${time} launch`);
            assert.equal(a.values.get('userId'), 'alice');
            assert.deepEqual(await db.getNotesLocal('guest'), [], 'nothing moved to the guest');
        }
        assert.deepEqual(await a.storage.getExpiredSessionOwner(), { localId: 'alice', guestId: 'guest' });
        // Back in the account: the same notes, each once.
        server.profile = GOOGLE;
        await a.signedOut('alice', GUEST).signIn('t', 'r');
        assert.equal(a.values.get('userId'), 'alice');
        assert.equal(await a.storage.getExpiredSessionOwner(), null);
        assert.deepEqual((await db.getNotesLocal('alice')).map((note) => note.id).sort(), ['n1', 'n2']);
    } finally { a.database.close(); }
});

test('update from 1.0.133 with a guest the server gave another id: the notes stay on screen', async () => {
    const { a, db, launch } = afterUpdate({ userId: 'guest-before' });
    try {
        await db.saveNoteLocal('guest-before', { id: 'n1', content: 'Mine', synced: 0 });
        for (let time = 0; time < 2; time++) assert.deepEqual((await launch()).notes, ['n1']);
    } finally { a.database.close(); }
});

test('a first guest session cut off before it took the notes over: they move to the guest', async () => {
    const { a, db, launch } = afterUpdate({ userId: 'prov-1', provisional: 'prov-1', profile: null });
    try {
        await db.saveNoteLocal('prov-1', { id: 'n1', content: 'First note', synced: 0 });
        for (let time = 0; time < 2; time++) assert.deepEqual(await launch(), { user: 'guest', isGuest: true, notes: ['n1'] });
        assert.equal(ownerOf(a, 'n1'), 'guest');
        assert.equal(a.values.has('pendingMove'), false);
        assert.equal(await a.storage.getExpiredSessionOwner(), null);
    } finally { a.database.close(); }
});

test('update from 1.0.133 with a live session: nothing changes', async () => {
    for (const profile of [GOOGLE, GUEST]) {
        const { a, db, server, launch } = afterUpdate({ userId: profile.id, profile });
        try {
            server.profile = profile;
            await db.saveNoteLocal(profile.id, { id: 'n1', content: 'Mine', synced: 0 });
            for (let time = 0; time < 2; time++) assert.deepEqual(await launch(), { user: profile.id, isGuest: profile === GUEST, notes: ['n1'] });
            assert.equal(await a.storage.getExpiredSessionOwner(), null);
        } finally { a.database.close(); }
    }
});

test('the id already replaced by an earlier build: signing in brings the account notes back, with what the guest wrote', async () => {
    const { a, db, server, launch } = afterUpdate({ userId: 'guest' });
    try {
        await db.saveNoteLocal('alice', { id: 'n1', content: 'Hidden', synced: 1 });
        await db.saveNoteLocal('guest', { id: 'g1', content: 'Written since', synced: 0 });
        // Nothing on the phone tells whose the other notes are: not shown to the guest.
        assert.deepEqual((await launch()).notes, ['g1']);
        server.profile = GOOGLE;
        await a.signedOut('guest', GUEST).signIn('t', 'r');
        assert.deepEqual((await db.getNotesLocal('alice')).map((note) => note.id).sort(), ['g1', 'n1']);
    } finally { a.database.close(); }
});
