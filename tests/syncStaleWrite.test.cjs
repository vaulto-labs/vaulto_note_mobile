// Host integration tests, NOT Android/UI tests. The production SyncService and
// DatabaseService run against real SQLite; only the server and native modules
// are stubs. Each test edits a note while the sync request is in flight (the
// person typing, a transcript arriving) and checks that the edit survives the
// write-back of that pass and goes up with the next one.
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

// Each app() loads the modules anew; their sources are compiled once.
const sources = new Map();
function transpiled(file) {
    if (!sources.has(file)) {
        sources.set(file, ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            fileName: file,
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText);
    }
    return sources.get(file);
}

function app(options = {}) {
    const cache = new Map();
    const secrets = options.secrets ?? new Map();
    const values = options.values ?? new Map();
    // A database from an earlier app() is a relaunch: the modules load anew
    // and open it again, migrations included.
    const database = options.database ?? new DatabaseSync(':memory:');
    // Every read, so a test can tell which rows a pass read in full.
    const reads = [];
    const sqlite = {
        runAsync: async (sql, params = []) => database.prepare(sql).run(...params),
        getAllAsync: async (sql, params = []) => { reads.push({ sql, params }); return database.prepare(sql).all(...params); },
        getFirstAsync: async (sql, params = []) => database.prepare(sql).get(...params) ?? null,
        withTransactionAsync: async (fn) => fn(),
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
    };
    const server = { requests: [], audio: [], respond: async () => ({}) };
    const overrides = {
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
        // The upload's temporary file (written by AudioService.prepareAudioUpload) lives here.
        'expo-file-system/legacy': { cacheDirectory: 'file:///cache/', deleteAsync: async () => {} },
        '@react-native-async-storage/async-storage': {
            getItem: async (key) => values.get(key) ?? null,
            setItem: async (key, value) => { values.set(key, value); },
            removeItem: async (key) => { values.delete(key); },
            getAllKeys: async () => [...values.keys()],
            multiRemove: async (keys) => { keys.forEach((k) => values.delete(k)); },
        },
        [path.join(root, 'src/utils/storage.ts')]: {
            storage,
            hasPendingDecryptSync: async () => false,
            clearPendingDecryptSync: async () => {},
        },
        [path.join(root, 'src/services/AudioService.ts')]: {
            AudioService: {
                deleteAudioFile: async () => {},
                readAudioBase64: async () => 'AAAA',
                prepareAudioUpload: async () => ({ sha256: '0'.repeat(64), head: 'AAAA', size: 3 }),
                storedAudioPlainSize: async () => null,
                syncUploadBytes: async () => null,
                getFileSize: async () => 35,
                sweepAudioTransferLeftovers: async () => 0,
            },
        },
        [path.join(root, 'src/api/notes.ts')]: {
            notesApi: {
                sync: async (request) => {
                    server.requests.push(request);
                    return server.respond(request);
                },
            },
        },
        // Every audio call is recorded; a test that expects none fails on any.
        [path.join(root, 'src/api/audio.ts')]: {
            audioApi: new Proxy({}, {
                get: (_, name) => async (...args) => {
                    server.audio.push({ name, args });
                    throw new Error(`audio ${String(name)} is not served in this test`);
                },
            }),
        },
        ...(options.overrides || {}),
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
        const source = transpiled(resolved);
        vm.runInThisContext(`(function(require, module, exports) { ${source}\n})`, { filename: resolved })(requireApp, module, module.exports);
        return module.exports;
    }
    const db = load('src/services/DatabaseService.ts');
    const { syncService } = load('src/services/SyncService.ts');
    // Signed in, sync on; set directly so no bootstrap sync races the test.
    Object.assign(syncService, { currentUserId: USER, isAuthenticated: true, syncEnabled: true, lastSyncSeq: 10 });
    const note = async (id) => (await db.getNotesLocal(USER)).find((n) => n.id === id);
    // What the editor does: read the stored note, write it back changed.
    const editLocally = async (id, content) => {
        const current = await note(id);
        await db.saveNoteLocal(USER, {
            ...current,
            content,
            encrypted_content: undefined,
            updated_at: new Date(Date.now() + 1000).toISOString(),
            synced: 0,
            dirty: true,
        });
    };
    const close = async ({ keepDatabase = false } = {}) => {
        syncService.syncEnabled = false;
        clearTimeout(syncService.syncTimeout);
        // Let the audio pass that follows every sync finish on the open database.
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!keepDatabase) database.close();
    };
    return { db, syncService, server, values, storage, note, editLocally, close, load, reads, database, secrets };
}

const response = (extra) => ({
    updated: [],
    server_changes: [],
    conflicts: [],
    improvement_updates: [],
    improvement_changes: [],
    improvement_conflicts: [],
    next_cursor: 20,
    enc_mode: 'off',
    key_epoch: 0,
    vault_generation: 0,
    ...extra,
});

const serverNote = (id, version, content, extra = {}) => ({
    id,
    version,
    content_ciphertext: content,
    title: '',
    deleted: false,
    updated_at: '2026-12-18T20:00:00.000Z',
    server_seq: 15,
    ...extra,
});

test('a push ack does not put back the copy the pass sent over a newer local edit', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Audio note', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async (request) => {
            assert.equal(request.changes[0].content_ciphertext, 'Audio note');
            // The transcript lands while the server is answering.
            await a.editLocally('n1', 'Audio note\nAnd what the person said');
            return response({ updated: [serverNote('n1', 2, 'Audio note')] });
        };
        await a.syncService.syncNow('auto');

        const stored = await a.note('n1');
        assert.equal(stored.content, 'Audio note\nAnd what the person said');
        assert.equal(stored.dirty, true, 'the newer edit must stay queued for upload');
        assert.equal(stored.version, 2, 'the accepted push is the base of the next one');

        a.server.respond = async () => response({ updated: [serverNote('n1', 3, 'Audio note\nAnd what the person said')] });
        await a.syncService.syncNow('auto');
        const pushed = a.server.requests[1].changes.find((c) => c.id === 'n1');
        assert.equal(pushed.content_ciphertext, 'Audio note\nAnd what the person said');
        assert.equal(pushed.base_version, 2);
        const final = await a.note('n1');
        assert.equal(final.dirty, false);
        assert.equal(final.content, 'Audio note\nAnd what the person said');
    } finally { await a.close(); }
});

test('an accepted push with no edit in between is still marked synced', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Typed', version: 4, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({ updated: [serverNote('n1', 5, 'Typed')] });
        await a.syncService.syncNow('auto');
        const stored = await a.note('n1');
        assert.equal(stored.dirty, false);
        assert.equal(stored.version, 5);
        assert.equal(stored.content, 'Typed');
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '20');
    } finally { await a.close(); }
});

test('a version conflict rebase keeps an edit made during the pass', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Offline edit', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => {
            await a.editLocally('n1', 'Offline edit, then more typing');
            return response({
                updated: [serverNote('n1', 7, 'Re-encrypted elsewhere')],
                conflicts: [{ id: 'n1', error: 'version_conflict', server_version: 7, server_updated_at: '2026-12-18T20:00:00.000Z' }],
            });
        };
        await a.syncService.syncNow('auto');
        const stored = await a.note('n1');
        assert.equal(stored.content, 'Offline edit, then more typing');
        assert.equal(stored.dirty, true);
        const copy = (await a.db.getNotesLocal(USER)).find(n => n.id !== 'n1');
        assert.equal(copy.content, 'Re-encrypted elsewhere');
        assert.equal(copy.storage_scope, 'local_only');
        assert.equal(copy.dirty, false);
        assert.match(copy.title, /^↔ Version from another device, .+/);
        assert.doesNotMatch(copy.title, /2026-12-18T|20:00:00/, 'no raw server timestamp in the title');
        assert.equal(stored.version, 7);
        assert.ok(stored.updated_at > '2026-12-18T20:00:00.000Z', 'the retry must pass the server replay guard');
    } finally { await a.close(); }
});

const versionConflict = (version) => [{ id: 'n1', error: 'version_conflict', server_version: version }];
const otherNotes = async (a) => (await a.db.getNotesLocal(USER)).filter((n) => n.id !== 'n1');

test('a lost reply and more typing leave no conflict copy of this device\'s own text', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Hello', version: 1, updated_at: '2026-12-18T19:00:00.000Z', content_updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => { throw new Error('Network request failed'); };
        await a.syncService.syncNow('auto');
        await a.db.saveNoteLocal(USER, { ...(await a.note('n1')), content: 'Hello world', encrypted_content: undefined, updated_at: '2026-12-18T19:05:00.000Z', content_updated_at: '2026-12-18T19:05:00.000Z', dirty: true });

        // The first push did arrive, and an audio upload moved the version since.
        a.server.respond = async () => response({
            updated: [serverNote('n1', 3, 'Hello', { content_updated_at: '2026-12-18T19:00:00+00:00' })],
            conflicts: versionConflict(3),
        });
        await a.syncService.syncNow('auto');
        assert.deepEqual(await otherNotes(a), []);
        const stored = await a.note('n1');
        assert.equal(stored.content, 'Hello world');
        assert.equal(stored.version, 3, 'the retry goes on top of it');

        // Another device's text is still kept.
        a.server.respond = async () => response({
            updated: [serverNote('n1', 4, 'From the laptop', { content_updated_at: '2026-12-18T19:06:00+00:00' })],
            conflicts: versionConflict(4),
        });
        await a.syncService.syncNow('auto');
        assert.deepEqual((await otherNotes(a)).map((n) => n.content), ['From the laptop']);
    } finally { await a.close(); }
});

test('a stale timestamp conflict (another device\'s clock ahead) is retried, not stuck dirty', async () => {
    const a = app();
    try {
        // Pulled from a device whose clock runs ahead, then edited here: the
        // local stamp is older than the server's, the version is current.
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Edited here', version: 3, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({
            conflicts: [{ id: 'n1', error: 'stale_timestamp', server_updated_at: '2026-12-18T19:10:00+00:00', client_updated_at: '2026-12-18T19:00:00+00:00' }],
        });
        await a.syncService.syncNow('auto');
        const stored = await a.note('n1');
        assert.equal(stored.content, 'Edited here');
        assert.equal(stored.dirty, true);
        assert.equal(stored.version, 3, 'the base version did not move');
        assert.deepEqual(await otherNotes(a), [], 'nothing from another device to keep');

        a.server.respond = async () => response({ updated: [serverNote('n1', 4, 'Edited here')] });
        await a.syncService.syncNow('auto');
        const retry = a.server.requests[1].changes.find((c) => c.id === 'n1');
        assert.ok(retry.client_updated_at > '2026-12-18T19:10:00.000Z', 'the retry must pass the server replay guard');
        assert.equal(retry.base_version, 3);
    } finally { await a.close(); }
});

test('a conflicting server text that cannot be decrypted does not stop the pass', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Mine', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        const { encrypt } = a.load('src/crypto/encryption.ts');
        const good = await encrypt('Theirs');
        const damaged = good.slice(0, -6) + (good.slice(-6, -5) === '0' ? '1' : '0') + good.slice(-5);
        a.server.respond = async () => response({ updated: [serverNote('n1', 2, damaged)], conflicts: versionConflict(2) });
        await a.syncService.syncNow('auto', true);
        assert.deepEqual(await otherNotes(a), []);
        const stored = await a.note('n1');
        assert.equal(stored.content, 'Mine');
        assert.equal(stored.version, 2);
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '20', 'the cursor moves on');
    } finally { await a.close(); }
});

test('sent texts: bounded, clamped like the server does, safe on damaged storage', () => {
    const a = app();
    const { withSentTexts, isOwnSentText, parseSentTexts } = a.load('src/services/sentTexts.ts');
    const at = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
    let sent = {};
    for (let i = 0; i < 400; i++) sent = withSentTexts(sent, [{ id: `n${i}`, client_updated_at: at(1) }]);
    assert.equal(Object.keys(sent).length, 300);
    assert.equal(isOwnSentText(sent, { id: 'n399', content_updated_at: at(1) }), true);
    assert.equal(isOwnSentText(sent, { id: 'n0', content_updated_at: at(1) }), false);
    sent = withSentTexts({}, [{ id: 'n', client_updated_at: at(5), content_updated_at: at(9) }]);
    assert.equal(isOwnSentText(sent, { id: 'n', content_updated_at: at(5) }), true);
    assert.equal(isOwnSentText(sent, { id: 'n' }), false, 'a server without the date: keep the copy');
    for (const raw of [null, '', '{', '[]', 'null', '{"n":5}']) assert.deepEqual(parseSentTexts(raw), {});
});

test('a server change does not replace a local edit made during the pass, and is pulled again', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Synced text', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false });
        a.server.respond = async (request) => {
            assert.equal(request.changes.length, 0);
            await a.editLocally('n1', 'Synced text and a new line');
            return response({ server_changes: [serverNote('n1', 2, 'Changed on the laptop', { server_seq: 15 })] });
        };
        await a.syncService.syncNow('auto');
        const stored = await a.note('n1');
        assert.equal(stored.content, 'Synced text and a new line');
        assert.equal(stored.dirty, true);
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '14', 'the cursor stays before the change it did not apply');
    } finally { await a.close(); }
});

test('a server change for a note nobody touched is applied as before', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Synced text', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false });
        a.server.respond = async () => response({ server_changes: [serverNote('n1', 2, 'Changed on the laptop')] });
        await a.syncService.syncNow('auto');
        const stored = await a.note('n1');
        assert.equal(stored.content, 'Changed on the laptop');
        assert.equal(stored.dirty, false);
        assert.equal(stored.version, 2);
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '20');
    } finally { await a.close(); }
});

test('two sync calls in the same tick run one pass; a call during the pass gets one follow-up', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Typed', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({ updated: [serverNote('n1', 2, 'Typed')] });
        await Promise.all([
            a.syncService.syncNow('auto'),
            a.syncService.syncNow('resume'),
            a.syncService.syncNow('auto'),
        ]);
        assert.equal(a.server.requests.length, 1, 'only one pass may read and write the notes at a time');
        assert.equal(a.syncService.syncTimeout, null, 'calls made before the pass read the notes are covered by it');
        assert.equal(a.syncService.isSyncing, false);

        a.server.respond = async () => {
            // Asked for while the request is in flight, twice.
            await a.syncService.syncNow('auto');
            await a.syncService.syncNow('manual');
            return response({});
        };
        await a.syncService.syncNow('auto');
        assert.equal(a.server.requests.length, 2);
        assert.ok(a.syncService.syncTimeout, 'one more pass is scheduled for them');
    } finally { await a.close(); }
});

test('a sync skipped for a pending encryption migration releases the lock', async () => {
    const a = app();
    try {
        a.storage.getEncryptionMigrationState = async () => 'local';
        await a.syncService.syncNow('auto');
        assert.equal(a.syncService.isSyncing, false);
        assert.equal(a.server.requests.length, 0);
    } finally { await a.close(); }
});

test('saveNoteLocal with an expected stamp does not overwrite a row edited since', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Old', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1 });
        await a.editLocally('n1', 'Newer local text');
        const stored = await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Server copy', version: 2, updated_at: '2026-12-18T20:00:00.000Z', synced: 1 }, { expectedUpdatedAt: '2026-12-18T19:00:00.000Z' });
        assert.equal(stored, false);
        assert.equal((await a.note('n1')).content, 'Newer local text');
        const current = (await a.note('n1')).updated_at;
        assert.equal(await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Server copy', version: 2, updated_at: '2026-12-18T20:00:00.000Z', synced: 1 }, { expectedUpdatedAt: current }), true);
        assert.equal((await a.note('n1')).content, 'Server copy');
        assert.equal(await a.db.saveNoteLocal(USER, { id: 'n2', title: '', content: 'New', updated_at: '2026-12-18T20:00:00.000Z' }, { expectedUpdatedAt: 'x' }), true, 'a missing row is inserted');
    } finally { await a.close(); }
});

// ---------------------------------------------------------------------------
// A pass reads the sync flags of every note, but the texts only of the notes
// it sends or merges; counting unsent changes reads no texts at all.
// ---------------------------------------------------------------------------

const FULL_NOTES_READ = /^SELECT \* FROM notes WHERE user_id = \? ORDER BY/;
const BY_ID_READ = /^SELECT \* FROM notes WHERE user_id = \? AND id IN/;
const TEXT_READ = /encrypted_(content|title|transcription)|SELECT \*/;
const fullReads = (reads) => reads.filter((r) => FULL_NOTES_READ.test(r.sql)).length;
const idsReadInFull = (reads) => reads.filter((r) => BY_ID_READ.test(r.sql)).flatMap((r) => r.params.slice(1));
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const seedSynced = async (a, count) => {
    for (let i = 0; i < count; i++) {
        await a.db.saveNoteLocal(USER, { id: `s${i}`, title: `T${i}`, content: `Synced ${i}`, version: 1, updated_at: '2026-12-18T18:00:00.000Z', synced: 1, dirty: false });
    }
};

test('a pass with one edit reads only that note in full; the audio pass reads none', async () => {
    const a = app();
    try {
        await seedSynced(a, 6);
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Typed', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({ updated: [serverNote('n1', 2, 'Typed')] });
        a.reads.length = 0;
        await a.syncService.syncNow('auto');
        await settle();
        assert.equal(fullReads(a.reads), 0, 'no read of every note with its texts');
        assert.deepEqual(idsReadInFull(a.reads), ['n1']);
        assert.equal(a.server.requests[0].changes.length, 1);
        assert.equal(a.server.requests[0].changes[0].content_ciphertext, 'Typed');
        assert.equal((await a.note('n1')).dirty, false);

        // Nothing changed since: the next pass reads no text at all.
        a.server.respond = async () => response({});
        a.reads.length = 0;
        await a.syncService.syncNow('auto');
        await settle();
        assert.equal(a.reads.filter((r) => TEXT_READ.test(r.sql)).length, 0, a.reads.map((r) => r.sql).join('\n'));
        assert.equal(a.server.requests[1].changes.length, 0);
    } finally { await a.close(); }
});

test('a change from another device reads only the note it is merged into, and keeps its transcript', async () => {
    const a = app();
    try {
        await seedSynced(a, 5);
        await a.db.saveNoteLocal(USER, { id: 'v1', title: 'Voice', content: 'Old text', transcription: 'What was said', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false });
        a.server.respond = async () => response({
            server_changes: [
                serverNote('v1', 2, 'Edited on the laptop'),
                serverNote('s1', 1, 'Synced 1'), // the same version: skipped, never read
                serverNote('new', 1, 'Created on the laptop'),
            ],
        });
        a.reads.length = 0;
        await a.syncService.syncNow('auto');
        await settle();
        assert.equal(fullReads(a.reads), 0);
        assert.deepEqual(idsReadInFull(a.reads), ['v1']);
        const merged = await a.note('v1');
        assert.equal(merged.content, 'Edited on the laptop');
        assert.equal(merged.transcription, 'What was said', 'the local transcript stays when the server sends none');
        assert.equal(merged.version, 2);
        assert.equal((await a.note('new')).content, 'Created on the laptop');
        assert.equal((await a.note('s1')).content, 'Synced 1');
    } finally { await a.close(); }
});

test('a dirty note behind a newer server version is merged from its full copy; a pull-only pass keeps the edit', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'd1', title: 'Mine', content: 'Local edit', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({ server_changes: [serverNote('d1', 3, 'Server text')] });
        a.reads.length = 0;
        await a.syncService.syncNow('e2ee_migration', false, false);
        await settle();
        assert.equal(a.server.requests[0].changes.length, 0, 'pull only');
        assert.deepEqual(idsReadInFull(a.reads), ['d1']);
        const kept = await a.note('d1');
        assert.equal(kept.content, 'Local edit');
        assert.equal(kept.title, 'Mine');
        assert.equal(kept.dirty, true);
        assert.equal(kept.version, 3, 'rebased onto the server version');
    } finally { await a.close(); }
});

test('the unsynced count comes from the flags and matches every kind of pending change', async () => {
    const a = app();
    try {
        const { encrypt } = a.load('src/crypto/encryption.ts');
        await seedSynced(a, 3);
        await a.db.saveNoteLocal(USER, { id: 'dirty', title: '', content: 'Edit', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        await a.db.saveNoteLocal(USER, { id: 'local', title: '', content: 'Device only', storage_scope: 'local_only', dirty: true, synced: 0 });
        await a.db.saveNoteLocal(USER, { id: 'prot', title: '', content: 'Protected', is_protected: true, dirty: true, synced: 0 });
        await a.db.saveNoteLocal(USER, { id: 'rec', title: '', content: 'Voice', has_audio: true, audio_file_path: 'file:///a.m4a', audio_synced: 0, synced: 1, dirty: false });
        await a.db.saveImprovementLocal(USER, { id: 'imp1', note_id: 's0', encrypted_content: await encrypt('A version'), dirty: true, synced: 0 });
        await a.db.saveImprovementLocal(USER, { id: 'imp2', note_id: 'local', encrypted_content: await encrypt('Not synced'), dirty: true, synced: 0 });
        await a.db.deleteNoteLocal(USER, 's2');
        a.reads.length = 0;
        // dirty + deleted s2 + recording + imp1 (protected and device-only notes stay here without E2EE)
        assert.deepEqual(await a.syncService.getSyncStatus(USER), { unsyncedCount: 4, audioKeptLocalCount: 0 });
        assert.equal(await a.syncService.hasUnsyncedChanges(USER), true);
        const noteTextReads = a.reads.filter((r) => TEXT_READ.test(r.sql) && !/FROM note_improvements WHERE user_id = \? AND id IN/.test(r.sql));
        assert.equal(noteTextReads.length, 0, 'no note texts are read to count');
        assert.deepEqual(
            [...new Set(a.reads.filter((r) => /FROM note_improvements WHERE user_id = \? AND id IN/.test(r.sql)).flatMap((r) => r.params.slice(1)))],
            ['imp1'],
            'only the pending versions are read, to tell whether they can be sent',
        );
    } finally { await a.close(); }
});

test('a pending version that cannot be decrypted is not counted, as it is never sent', async () => {
    const a = app();
    try {
        const { encrypt } = a.load('src/crypto/encryption.ts');
        await seedSynced(a, 2);
        const good = await encrypt('A version');
        // Damaged (or another key's) ciphertext: the tag check fails.
        const damaged = good.slice(0, -6) + (good.slice(-6, -5) === '0' ? '1' : '0') + good.slice(-5);
        await a.db.saveImprovementLocal(USER, { id: 'bad', note_id: 's0', encrypted_content: damaged, dirty: true, synced: 0 });
        assert.deepEqual(await a.syncService.getSyncStatus(USER), { unsyncedCount: 0, audioKeptLocalCount: 0 },
            'otherwise an encryption change waiting for nothing unsynced never finishes');
        assert.equal(await a.syncService.hasUnsyncedChanges(USER), false);
        await a.db.saveImprovementLocal(USER, { id: 'ok', note_id: 's1', encrypted_content: good, dirty: true, synced: 0 });
        assert.deepEqual(await a.syncService.getSyncStatus(USER), { unsyncedCount: 1, audioKeptLocalCount: 0 });

        a.server.respond = async () => response({});
        await a.syncService.syncNow('auto');
        const sent = a.server.requests[0].improvement_changes.map((c) => c.id);
        assert.deepEqual(sent, ['ok'], 'the unreadable version is not sent either');
    } finally { await a.close(); }
});

test('a conflict copy of a titled note keeps the title; an untitled one never shows the raw server time', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: 'Groceries', content: 'Milk', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        await a.db.saveNoteLocal(USER, { id: 'n2', title: '', content: 'Draft', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({
            updated: [
                serverNote('n1', 3, 'Milk and bread'),
                // What the server really sends: microseconds and an offset.
                serverNote('n2', 3, 'Draft from the tablet', { updated_at: '2026-12-23T10:14:24.860000+00:00' }),
            ],
            conflicts: [
                { id: 'n1', error: 'version_conflict', server_version: 3 },
                { id: 'n2', error: 'version_conflict', server_version: 3 },
            ],
        });
        await a.syncService.syncNow('auto');
        const copies = (await a.db.getNotesLocal(USER)).filter((n) => n.id !== 'n1' && n.id !== 'n2');
        const titled = copies.find((n) => n.content === 'Milk and bread');
        const untitled = copies.find((n) => n.content === 'Draft from the tablet');
        assert.equal(titled.title, '↔ Groceries');
        assert.match(untitled.title, /^↔ Version from another device, December 23, /);
        assert.doesNotMatch(untitled.title, /T10:14|\+00:00|860000/);
    } finally { await a.close(); }
});

test('a conflict copy stays unprotected after the app is opened again', async () => {
    const first = app();
    let copyId;
    try {
        await first.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Mine', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        first.server.respond = async () => response({
            updated: [serverNote('n1', 4, 'Theirs')],
            conflicts: versionConflict(4),
        });
        await first.syncService.syncNow('auto');
        const copy = (await otherNotes(first))[0];
        assert.equal(copy.storage_scope, 'local_only');
        assert.equal(!!copy.is_protected, false);
        copyId = copy.id;
    } finally { await first.close({ keepDatabase: true }); }
    const relaunched = app({ database: first.database, secrets: first.secrets, values: first.values });
    try {
        const copy = await relaunched.note(copyId);
        assert.equal(copy.content, 'Theirs');
        assert.equal(!!copy.is_protected, false, 'a relaunch must not protect a note kept on this phone');
        const row = first.database.prepare('SELECT is_protected FROM notes WHERE id = ?').get(copyId);
        assert.equal(row.is_protected, 0);
    } finally { await relaunched.close(); }
});

test('local-only notes from before protected notes still become protected once', async () => {
    const first = app();
    try {
        await first.db.getNotesLocal(USER);
    } finally { await first.close({ keepDatabase: true }); }
    const database = first.database;
    // The schema of an app from before is_protected, with a local-only note.
    database.exec('ALTER TABLE notes DROP COLUMN is_protected');
    database.prepare(
        "INSERT INTO notes (id, user_id, encrypted_title, encrypted_content, created_at, updated_at, storage_scope) VALUES ('old', ?, '', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'local_only')"
    ).run(USER);
    const upgraded = app({ database });
    try {
        await upgraded.db.getNotesLocal(USER);
        assert.equal(database.prepare("SELECT is_protected FROM notes WHERE id = 'old'").get().is_protected, 1);
    } finally { await upgraded.close(); }
});

// An AI version of n1 that this device edited offline, on base version 1.
const seedVersion = async (a, content, extra = {}) => {
    const { encrypt } = a.load('src/crypto/encryption.ts');
    await a.db.saveNoteLocal(USER, { id: extra.note_id ?? 'n1', title: 'Meeting', content: 'Original', version: 1, updated_at: '2026-12-18T18:00:00.000Z', synced: 1, dirty: false });
    await a.db.saveImprovementLocal(USER, {
        id: 'v1', note_id: 'n1', encrypted_content: await encrypt(content), label: 'Summary',
        version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true, ...extra,
    });
};
const serverVersion = (version, content, extra = {}) => ({
    id: 'v1', note_id: 'n1', content_ciphertext: content, deleted: false, version,
    updated_at: '2026-12-18T20:00:00.000000+00:00', server_seq: 16, ...extra,
});
const versionConflictOn = (version) => [{ id: 'v1', note_id: 'n1', error: 'version_conflict', server_version: version }];
const storedVersion = async (a) => (await a.db.getAllImprovementsLocal(USER)).find((v) => v.id === 'v1');

test('a version conflict on an AI version keeps the other device\'s text as a note on this phone', async () => {
    const a = app();
    try {
        await seedVersion(a, 'My summary');
        a.server.respond = async () => response({
            improvement_changes: [serverVersion(3, 'Summary from the laptop')],
            improvement_conflicts: versionConflictOn(3),
        });
        await a.syncService.syncNow('auto');
        const copies = await otherNotes(a);
        assert.equal(copies.length, 1);
        assert.equal(copies[0].content, 'Summary from the laptop');
        assert.equal(copies[0].storage_scope, 'local_only');
        assert.equal(copies[0].dirty, false);
        assert.equal(copies[0].title, '↔ Summary');
        const stored = await storedVersion(a);
        assert.equal(stored.content, 'My summary', 'this device\'s version is what the retry carries');
        assert.equal(stored.version, 3);
        assert.equal(stored.dirty, true);

        a.server.respond = async () => response({});
        await a.syncService.syncNow('auto');
        const retry = a.server.requests[1];
        assert.deepEqual(retry.improvement_changes.map((c) => [c.id, c.content_ciphertext, c.base_version]), [['v1', 'My summary', 3]]);
        assert.deepEqual(retry.changes.map((c) => c.id), [], 'the copy never goes up');
        assert.equal((await otherNotes(a)).length, 1);
    } finally { await a.close(); }
});

test('a lost reply and more editing leave no conflict copy of this device\'s own AI version', async () => {
    const a = app();
    try {
        await seedVersion(a, 'My summary');
        a.server.respond = async () => { throw new Error('Network request failed'); };
        await a.syncService.syncNow('auto');
        const { encrypt } = a.load('src/crypto/encryption.ts');
        await a.db.saveImprovementLocal(USER, { ...(await storedVersion(a)), encrypted_content: await encrypt('My summary, edited'), content: undefined, updated_at: '2026-12-18T19:05:00.000Z', dirty: true });

        // The first push did arrive: the server kept our client_updated_at.
        a.server.respond = async () => response({
            improvement_changes: [serverVersion(2, 'My summary', { updated_at: '2026-12-18T19:00:00+00:00' })],
            improvement_conflicts: versionConflictOn(2),
        });
        await a.syncService.syncNow('auto');
        assert.deepEqual(await otherNotes(a), []);
        const stored = await storedVersion(a);
        assert.equal(stored.content, 'My summary, edited');
        assert.equal(stored.version, 2);
    } finally { await a.close(); }
});

test('a conflicting AI version that cannot be decrypted does not stop the pass', async () => {
    const a = app();
    try {
        await seedVersion(a, 'My summary');
        const { encrypt } = a.load('src/crypto/encryption.ts');
        const good = await encrypt('Theirs');
        const damaged = good.slice(0, -6) + (good.slice(-6, -5) === '0' ? '1' : '0') + good.slice(-5);
        a.server.respond = async () => response({
            improvement_changes: [serverVersion(2, damaged)],
            improvement_conflicts: versionConflictOn(2),
        });
        await a.syncService.syncNow('auto', true);
        assert.deepEqual(await otherNotes(a), []);
        const stored = await storedVersion(a);
        assert.equal(stored.content, 'My summary');
        assert.equal(stored.version, 2);
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '20', 'the cursor moves on');
    } finally { await a.close(); }
});

test('sent AI versions are listed apart from notes, so many of them cannot push a note out', async () => {
    const a = app();
    try {
        await seedVersion(a, 'My summary');
        // A note's own earlier text is on the list; 300 versions were sent since.
        const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`v-old-${i}`, [i]]));
        a.values.set(`vaulto_sync_sent_texts_${USER}`, JSON.stringify({ n1: [Date.parse('2026-12-18T18:00:00.000Z')] }));
        a.values.set(`vaulto_sync_sent_texts_versions_${USER}`, JSON.stringify(many));
        a.server.respond = async () => response({});
        await a.syncService.syncNow('auto');
        const notes = JSON.parse(a.values.get(`vaulto_sync_sent_texts_${USER}`));
        assert.deepEqual(Object.keys(notes), ['n1'], 'the notes list is untouched by versions');
        const versions = JSON.parse(a.values.get(`vaulto_sync_sent_texts_versions_${USER}`));
        assert.equal(Object.keys(versions).length, 300);
        assert.deepEqual(versions.v1, [Date.parse('2026-12-18T19:00:00.000Z')]);
    } finally { await a.close(); }
});

test('automatic encryption setup hold: nothing goes up until it is released, a shorter hold does not cut it', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Private text', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async () => response({ updated: [serverNote('n1', 2, 'Private text')] });
        a.syncService.holdForEncryptionSetup(Number.POSITIVE_INFINITY);
        // A bounded hold (the sign-in's) arriving after the launch set the
        // open-ended one, and running out: the open-ended one still holds.
        a.syncService.holdForEncryptionSetup(1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        await a.syncService.syncNow('auto');
        await a.syncService.syncNow('resume');
        assert.ok(a.server.requests.every((r) => r.changes.length === 0), 'no plain-text upload while the setup is undecided');
        await assert.rejects(a.syncService.syncNow('manual', true), (e) => e.message === 'encryption_setup_in_progress');
        const held = a.server.requests.length;
        a.syncService.releaseEncryptionHold();
        for (let i = 0; i < 50 && a.server.requests.length === held; i++) await new Promise(setImmediate);
        assert.equal(a.server.requests.length, held + 1, 'released: the pass runs');
        assert.equal(a.server.requests[held].changes[0].id, 'n1');
    } finally { await a.close(); }
});

const waitFor = async (check) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

test('during the encryption setup hold, notes from other devices still arrive and nothing is written to the server', async () => {
    const a = app();
    const crypto = a.load('src/crypto/encryption.ts');
    const e2ee = a.load('src/crypto/e2ee.ts');
    try {
        crypto.setCryptoMode('local');
        // A local edit and a recording not yet uploaded: both must wait.
        await a.db.saveNoteLocal(USER, { id: 'mine', title: 'Mine', content: 'Private text', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        await a.db.saveNoteLocal(USER, { id: 'rec', title: '', content: 'Recorded', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false, has_audio: true, audio_file_path: 'file:///rec.m4a' });
        await a.db.saveNoteLocal(USER, { id: 'old', title: '', content: 'Before', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false });
        a.syncService.holdForEncryptionSetup(Number.POSITIVE_INFINITY);
        a.server.respond = async () => response({
            server_changes: [
                serverNote('laptop', 3, 'Written on the laptop'),
                serverNote('old', 2, 'Edited on the laptop', { server_seq: 16 }),
            ],
        });

        await a.syncService.syncNow('auto');
        await waitFor(() => !a.syncService.audioSyncInProgress);

        assert.equal(a.server.requests.length, 1, 'the pull runs during the hold');
        assert.deepEqual(a.server.requests[0].changes, []);
        assert.deepEqual(a.server.requests[0].improvement_changes, []);
        assert.deepEqual(a.server.audio, [], 'no audio upload, commit or delete while held');
        assert.equal((await a.note('laptop')).content, 'Written on the laptop');
        assert.equal((await a.note('old')).content, 'Edited on the laptop');
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '20');
        const mine = await a.note('mine');
        assert.equal(mine.dirty, true, 'the held edit stays queued');
        assert.equal(mine.content, 'Private text');

        // "Sync now" pulls too, and still says the upload waits.
        a.server.respond = async () => response({});
        await assert.rejects(a.syncService.syncNow('manual', true), (e) => e.message === 'encryption_setup_in_progress');
        assert.equal(a.server.requests.length, 2);
        assert.deepEqual(a.server.requests[1].changes, []);
        assert.deepEqual(a.server.audio, []);

        // The setup turns on encryption and lets go: the held edit goes up
        // at once, encrypted, without waiting for the next poll.
        e2ee.setMasterKey(new Uint8Array(randomBytes(32)));
        crypto.setCryptoMode('e2ee');
        a.server.respond = async (request) => response({
            enc_mode: 'e2ee',
            updated: request.changes.map((c) => serverNote(c.id, 2, c.content_ciphertext)),
        });
        a.syncService.releaseEncryptionHold();
        await waitFor(() => a.server.requests.length > 2 && !a.syncService.isSyncing);
        assert.equal(a.server.requests.length, 3);
        const pushed = a.server.requests[2].changes.find((c) => c.id === 'mine');
        assert.ok(pushed, 'the held note is sent after the release');
        assert.ok(pushed.content_ciphertext.startsWith(crypto.V3_MASTER_PREFIX), 'sent encrypted');
        assert.ok(!pushed.content_ciphertext.includes('Private text'));
        assert.ok(!pushed.title.includes('Mine'));
        await waitFor(() => a.server.audio.length > 0);
        assert.equal(a.server.audio[0]?.name, 'getUploadUrl', 'the held recording is offered for upload now');
        await waitFor(() => !a.syncService.isSyncing);
        assert.equal((await a.note('mine')).dirty, false);
    } finally {
        e2ee.clearMasterKey();
        crypto.setCryptoMode('local');
        await a.close();
    }
});

test('a pull that is running when the hold ends is followed by the upload at once', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Typed', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.syncService.holdForEncryptionSetup(Number.POSITIVE_INFINITY);
        a.server.respond = async () => {
            a.syncService.releaseEncryptionHold();
            a.server.respond = async () => response({ updated: [serverNote('n1', 2, 'Typed')] });
            return response({});
        };
        await a.syncService.syncNow('auto');
        await waitFor(() => a.server.requests.length > 1 && !a.syncService.isSyncing);
        assert.equal(a.server.requests.length, 2, 'not left to the debounce or the poll');
        assert.deepEqual(a.server.requests[0].changes, []);
        assert.equal(a.server.requests[1].changes[0].id, 'n1');
    } finally { await a.close(); }
});

test('the bounded sign-in hold pulls while it lasts and uploads when it runs out', async () => {
    const a = app();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', title: '', content: 'Typed', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true });
        a.server.respond = async (request) => response({ updated: request.changes.map((c) => serverNote(c.id, 2, c.content_ciphertext)) });
        a.syncService.holdForEncryptionSetup(40);
        await a.syncService.syncNow('app_start');
        assert.equal(a.server.requests.length, 1);
        assert.deepEqual(a.server.requests[0].changes, []);
        await waitFor(() => a.server.requests.length > 1 && !a.syncService.isSyncing);
        assert.equal(a.server.requests.length, 2, 'the end of the hold starts the upload');
        assert.equal(a.server.requests[1].changes[0].id, 'n1');
    } finally { await a.close(); }
});

// A pull that sends nothing puts the edit made here on the server's newer
// version, so the edit later goes up without a conflict: what another device
// wrote must be kept by the pull itself, once.
const holdSetup = (a) => a.syncService.holdForEncryptionSetup(Number.POSITIVE_INFINITY);
const seedEdited = (a, extra = {}) => a.db.saveNoteLocal(USER, {
    id: 'n1', title: 'Plan', content: 'Edited here', version: 1,
    updated_at: '2026-12-18T19:00:00.000Z', content_updated_at: '2026-12-18T19:00:00.000Z', synced: 0, dirty: true, ...extra,
});
const fromLaptop = (extra = {}) => serverNote('n1', 2, 'Edited on the laptop', { title: 'Plan', ...extra });

test('hold: a note edited here and on another device keeps both texts, with one copy however often it is pulled', async () => {
    const a = app();
    try {
        await seedEdited(a);
        holdSetup(a);
        a.server.respond = async () => response({ server_changes: [fromLaptop()] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncNow('auto');

        const copies = await otherNotes(a);
        assert.deepEqual(copies.map((n) => [n.title, n.content, n.storage_scope, n.dirty]), [['↔ Plan', 'Edited on the laptop', 'local_only', false]]);
        const kept = await a.note('n1');
        assert.deepEqual([kept.content, kept.dirty, kept.version], ['Edited here', true, 2]);
        assert.ok(a.server.requests.every((r) => r.changes.length === 0), 'nothing went up during the hold');

        // The laptop writes again: that text is another one.
        a.server.respond = async () => response({ server_changes: [fromLaptop({ version: 3, content_ciphertext: 'The laptop again' })] });
        await a.syncService.syncNow('auto');
        assert.deepEqual((await otherNotes(a)).map((n) => n.content).sort(), ['Edited on the laptop', 'The laptop again']);

        // The server's stamp is later than the edit's: the first push is refused, the retry goes in.
        a.server.respond = async (request) => (request.changes.length === 0 ? response({}) : response({
            conflicts: [{ id: 'n1', error: 'stale_timestamp', server_updated_at: '2026-12-18T20:00:00+00:00' }],
            server_changes: [fromLaptop({ version: 3, content_ciphertext: 'The laptop again' })],
        }));
        a.syncService.releaseEncryptionHold();
        await waitFor(() => a.server.requests.some((r) => r.changes.length > 0) && !a.syncService.isSyncing);
        a.server.respond = async (request) => response({ updated: request.changes.map((c) => serverNote(c.id, 4, c.content_ciphertext, { title: c.title })) });
        await a.syncService.syncNow('auto');
        const pushed = a.server.requests.at(-1).changes;
        assert.deepEqual(pushed.map((c) => [c.id, c.content_ciphertext, c.base_version]), [['n1', 'Edited here', 3]], 'the copies never go up');
        assert.equal((await a.note('n1')).dirty, false);
        assert.equal((await otherNotes(a)).length, 2, 'the push makes no copy of its own');
    } finally { await a.close(); }
});

test('hold: no copy of the same text, of this device\'s own text or of a deleted note', async () => {
    const cases = {
        'the same text, encrypted anew': [{}, async (a) => fromLaptop({ content_ciphertext: await a.load('src/crypto/encryption.ts').encrypt('Edited here') })],
        'its own earlier text, the reply was lost': [{}, async (a) => {
            a.values.set(`vaulto_sync_sent_texts_${USER}`, JSON.stringify({ n1: [Date.parse('2026-12-18T18:00:00.000Z')] }));
            return fromLaptop({ content_ciphertext: 'Edited he', content_updated_at: '2026-12-18T18:00:00+00:00' });
        }],
        'deleted there, edited here': [{}, async () => fromLaptop({ deleted: true, content_ciphertext: '', title: null })],
        'deleted here, edited there': [{ deleted: true, pending_delete: true }, async () => fromLaptop()],
    };
    for (const [name, [local, server]] of Object.entries(cases)) {
        const a = app();
        try {
            await seedEdited(a, local);
            holdSetup(a);
            const change = await server(a);
            a.server.respond = async () => response({ server_changes: [change] });
            await a.syncService.syncNow('auto', true).catch((e) => assert.equal(e.message, 'encryption_setup_in_progress'));
            assert.deepEqual((await otherNotes(a)).map((n) => n.content), [], name);
            const row = a.database.prepare('SELECT dirty, deleted, version FROM notes WHERE id = ?').get('n1');
            assert.deepEqual({ ...row }, { dirty: 1, deleted: local.deleted ? 1 : 0, version: 2 }, `${name}: the change made here still goes up`);
            if (!local.deleted) assert.equal((await a.note('n1')).content, 'Edited here', name);
        } finally { await a.close(); }
    }
});

test('hold: a server text that cannot be read makes no copy and does not stop the pass', async () => {
    const a = app();
    try {
        await seedEdited(a);
        await seedVersion(a, 'My summary', { note_id: 'n2' });
        holdSetup(a);
        // Written with a key this phone does not have, and a damaged one.
        const other = app();
        const foreign = await other.load('src/crypto/encryption.ts').encrypt('Theirs');
        await other.close();
        const locked = `${a.load('src/crypto/encryption.ts').V3_MASTER_PREFIX}${foreign.split('.').slice(1).join('.')}`;
        a.server.respond = async () => response({
            server_changes: [fromLaptop({ content_ciphertext: locked }), serverNote('n3', 1, 'New on the laptop')],
            improvement_changes: [serverVersion(2, foreign, { note_id: 'n2' })],
        });
        await a.syncService.syncNow('auto');
        assert.deepEqual((await a.db.getNotesLocal(USER)).map((n) => n.content).sort(), ['Edited here', 'New on the laptop', 'Original']);
        const version = await storedVersion(a);
        assert.deepEqual([version.content, version.dirty], ['My summary', true]);
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), '20', 'the cursor moves on');
    } finally { await a.close(); }
});

test('hold: typing while the pull is answered puts the copy off to the next pull, which makes one', async () => {
    const a = app();
    try {
        await seedEdited(a);
        await seedVersion(a, 'My summary', { note_id: 'n2' });
        const { encrypt } = a.load('src/crypto/encryption.ts');
        holdSetup(a);
        const changes = { server_changes: [fromLaptop()], improvement_changes: [serverVersion(2, 'Summary from the laptop', { note_id: 'n2' })] };
        // The version is read when it is merged: its edit lands right after that.
        const { saveImprovementLocal } = a.db;
        a.server.respond = async () => { await a.editLocally('n1', 'Edited here, and more'); return response(changes); };
        a.db.saveImprovementLocal = async (user, row, options) => {
            a.db.saveImprovementLocal = saveImprovementLocal;
            await saveImprovementLocal(user, { ...(await storedVersion(a)), encrypted_content: await encrypt('My summary, and more'), updated_at: '2026-12-18T19:05:00.000Z', dirty: true });
            return saveImprovementLocal(user, row, options);
        };
        await a.syncService.syncNow('auto');
        const own = (n) => !['n1', 'n2'].includes(n.id);
        assert.deepEqual((await a.db.getNotesLocal(USER)).filter(own).map((n) => n.content), [], 'nothing was replaced yet');
        assert.equal((await a.note('n1')).version, 1);
        assert.equal((await storedVersion(a)).version, 1);

        a.server.respond = async () => response(changes);
        await a.syncService.syncNow('auto');
        await a.syncService.syncNow('auto');
        assert.deepEqual((await a.db.getNotesLocal(USER)).filter(own).map((n) => n.content).sort(), ['Edited on the laptop', 'Summary from the laptop']);
        assert.equal((await a.note('n1')).content, 'Edited here, and more');
        assert.equal((await storedVersion(a)).content, 'My summary, and more');
    } finally { await a.close(); }
});

test('hold: when the copy cannot be stored, the edit stays on its old version and the next pull keeps both', async () => {
    const a = app();
    try {
        await seedEdited(a);
        holdSetup(a);
        a.server.respond = async () => response({ server_changes: [fromLaptop()] });
        a.database.exec("CREATE TRIGGER full BEFORE INSERT ON notes WHEN NEW.storage_scope = 'local_only' BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
        await a.syncService.syncNow('auto');
        const waiting = await a.note('n1');
        assert.deepEqual([waiting.content, waiting.dirty, waiting.version], ['Edited here', true, 1]);
        assert.equal(a.values.get(`vaulto_last_sync_seq_${USER}`), undefined, 'the change is pulled again');

        a.database.exec('DROP TRIGGER full');
        await a.syncService.syncNow('auto');
        assert.deepEqual((await otherNotes(a)).map((n) => n.content), ['Edited on the laptop']);
        assert.equal((await a.note('n1')).version, 2);
    } finally { await a.close(); }
});

test('hold: an AI version changed here and on another device keeps both texts, with one copy', async () => {
    const a = app();
    try {
        await seedVersion(a, 'My summary');
        holdSetup(a);
        a.server.respond = async () => response({ improvement_changes: [serverVersion(3, 'Summary from the laptop')] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncNow('auto');
        assert.deepEqual((await otherNotes(a)).map((n) => [n.title, n.content, n.storage_scope]), [['↔ Summary', 'Summary from the laptop', 'local_only']]);
        const stored = await storedVersion(a);
        assert.deepEqual([stored.content, stored.dirty, stored.version], ['My summary', true, 3]);

        a.server.respond = async () => response({ improvement_changes: [serverVersion(4, 'My summary')] });
        await a.syncService.syncNow('auto');
        a.server.respond = async () => response({ improvement_changes: [serverVersion(5, '', { deleted: true })] });
        await a.syncService.syncNow('auto');
        assert.equal((await otherNotes(a)).length, 1, 'no copy of the same text, nor of a deleted version');
        assert.equal((await storedVersion(a)).content, 'My summary');
    } finally { await a.close(); }
});

test('the pull before encryption is turned on keeps the other device\'s texts, and they stay on this phone', async () => {
    const a = app();
    const crypto = a.load('src/crypto/encryption.ts');
    const e2ee = a.load('src/crypto/e2ee.ts');
    try {
        crypto.setCryptoMode('local');
        await seedEdited(a);
        await seedVersion(a, 'My summary', { note_id: 'n2' });
        a.server.respond = async () => response({
            server_changes: [fromLaptop({ has_audio: true, audio_available: true, audio_duration: 7 })],
            improvement_changes: [serverVersion(3, 'Summary from the laptop', { note_id: 'n2' })],
        });
        // An interrupted setup starts with the same pull again.
        await a.syncService.pullAllFromServer(USER, 'e2ee_migration');
        await a.syncService.pullAllFromServer(USER, 'e2ee_migration');
        await waitFor(() => !a.syncService.audioSyncInProgress);
        assert.deepEqual(a.server.requests.map((r) => [r.since_seq, r.changes.length, r.improvement_changes.length]), [[0, 0, 0], [0, 0, 0]]);
        const edited = await a.note('n1');
        assert.deepEqual([edited.content, edited.dirty, edited.version], ['Edited here', true, 2]);
        assert.deepEqual([!!edited.has_audio, edited.audio_remote, edited.audio_duration], [true, 1, 7], 'the recording added there is still learned');

        e2ee.setMasterKey(new Uint8Array(randomBytes(32)));
        crypto.setCryptoMode('e2ee');
        await a.db.forceReencryptionLocal(USER);
        await a.syncService.resetSyncState(USER);
        a.server.respond = async () => response({ enc_mode: 'e2ee' });
        await a.syncService.syncNow('e2ee_migration');
        const copies = (await a.db.getNotesLocal(USER)).filter((n) => !['n1', 'n2'].includes(n.id));
        assert.deepEqual(copies.map((n) => [n.content, n.storage_scope]).sort(), [
            ['Edited on the laptop', 'local_only'], ['Summary from the laptop', 'local_only'],
        ]);
        assert.deepEqual(a.server.requests.at(-1).changes.map((c) => c.id).sort(), ['n1', 'n2'], 'the copies do not go up');
    } finally {
        e2ee.clearMasterKey();
        crypto.setCryptoMode('local');
        await a.close();
    }
});

test('a pull keeps the local audio hash and ignores one the server sends, with and without E2EE', async () => {
    for (const mode of ['e2ee', 'local']) {
        const a = app();
        const crypto = a.load('src/crypto/encryption.ts');
        const e2ee = a.load('src/crypto/e2ee.ts');
        try {
            if (mode === 'e2ee') e2ee.setMasterKey(new Uint8Array(randomBytes(32)));
            crypto.setCryptoMode(mode);
            const base = { title: '', content: 'Recorded', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false, has_audio: true, audio_file_path: 'file:///rec.m4a', audio_remote: 1, audio_synced: 1, audio_sha256: 'a'.repeat(64) };
            await a.db.saveNoteLocal(USER, { id: 'rec', ...base });
            await a.db.saveNoteLocal(USER, { id: 'dirty', ...base, dirty: true, synced: 0 });
            const text = mode === 'e2ee' ? await crypto.encryptForSync('Renamed elsewhere') : 'Renamed elsewhere';
            const audio = { has_audio: true, audio_available: true, audio_sha256: 'b'.repeat(64) };
            a.server.respond = async () => response({
                enc_mode: mode === 'e2ee' ? 'e2ee' : 'off',
                server_changes: [serverNote('rec', 2, text, audio), serverNote('dirty', 2, text, { ...audio, server_seq: 16 })],
            });
            // The pull-only migration preflight path (keeps dirty notes) and the regular merge.
            await a.syncService.syncNow('e2ee_migration', false, false);
            await waitFor(() => !a.syncService.audioSyncInProgress);
            const expected = 'a'.repeat(64); // of the file on this phone
            assert.equal((await a.note('rec')).content, 'Renamed elsewhere');
            assert.equal((await a.note('rec')).audio_sha256, expected, `${mode}: merged note`);
            assert.equal((await a.note('dirty')).audio_sha256, expected, `${mode}: rebased dirty note`);
        } finally {
            e2ee.clearMasterKey();
            crypto.setCryptoMode('local');
            await a.close();
        }
    }
});

// Audio another device replaced (re-recorded, or a deleted recording whose
// next one took its place). The server raises server_seq but not the note
// version, and E2EE notes carry no hash: the size tells the recordings apart.
function audioApp() {
    const files = new Map();
    const deleted = [];
    const downloads = [];
    const uploadUrls = [];
    const fsCalls = [];
    const cancelled = [];
    let nextFile = 0;
    const blob = { base64: Buffer.alloc(200, 7).toString('base64') };
    // The native audio path (AudioService): a download is decrypted and stored
    // file to file, its size and hash counted on the way; a stored file is
    // measured from its length, never read or decrypted whole in JS.
    const measured = [];
    const audio = {
        AudioService: {
            readAudioBase64: async (uri) => { throw new Error('no file is read whole in JS: ' + uri); },
            storeDownloadedAudio: async (uri, scheme) => {
                assert.equal(scheme, 'e2ee');
                if (blob.reject) throw blob.reject;
                const uriOut = `file:///audio/dl_${++nextFile}.m4a`;
                files.set(uriOut, blob.base64);
                return { filePath: uriOut, sha256: 'h:' + blob.base64.slice(0, 8), size: Buffer.from(blob.base64, 'base64').length };
            },
            storedAudioPlainSize: async (uri) => {
                measured.push(uri);
                if (!files.has(uri)) throw new Error('ENOENT ' + uri);
                return Buffer.from(files.get(uri), 'base64').length;
            },
            deleteAudioFile: async (uri) => { deleted.push(uri); files.delete(uri); },
            sweepAudioTransferLeftovers: async () => 0,
            syncUploadBytes: async () => null,
            canStoreAudio: async () => true,
            getFileSize: async (uri) => files.get(uri)?.length ?? 0,
            prepareAudioUpload: async (uri) => ({
                sha256: 'a'.repeat(64), head: 'AAAA', size: Buffer.from(files.get(uri), 'base64').length,
            }),
        },
    };
    const target = { url: 'https://qa.invalid/b', enc_scheme: 'e2ee', enc_epoch: 1, size_bytes: 232, sha256: null, duration: 9 };
    const audioApi = {
        getDownloadUrl: async (id) => { downloads.push(id); if (blob.before) await blob.before(id); return { ...target }; },
        getUploadUrl: async (id) => { uploadUrls.push(id); throw new Error('nothing may be uploaded in these tests'); },
        commit: async () => { throw new Error('nothing may be committed in these tests'); },
    };
    const fileSystem = {
        cacheDirectory: 'file:///cache/',
        // blob.transfer: what the storage does (nothing for a dead connection).
        createDownloadResumable: (url, uri) => ({
            downloadAsync: async () => { fsCalls.push([url, uri]); return blob.transfer ? blob.transfer(uri) : { status: 200 }; },
            cancelAsync: async () => { cancelled.push(uri); },
        }),
        readAsStringAsync: async () => 'ciphertext',
        deleteAsync: async () => {},
    };
    const a = app({ overrides: {
        [path.join(root, 'src/services/AudioService.ts')]: audio,
        [path.join(root, 'src/api/audio.ts')]: { audioApi },
        'expo-file-system/legacy': fileSystem,
    } });
    // The download is E2EE: storing it yields the 200 bytes of recording B.
    a.load('src/crypto/e2ee.ts').hasMasterKey = () => true; // unlocked
    return { ...a, files, deleted, downloads, uploadUrls, blob, target, measured, audio: audio.AudioService, fsCalls, cancelled };
}

const A_PATH = 'file:///audio/recording_a.m4a';
const recordingA = Buffer.alloc(100, 1).toString('base64');

// Device 2 holds A, downloaded earlier and in sync (100 plaintext bytes).
async function seedSyncedCopy(a, extra = {}) {
    a.files.set(A_PATH, recordingA);
    await a.db.saveNoteLocal(USER, {
        id: 'v1', title: '', content: 'Voice note', version: 3,
        updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false,
        has_audio: true, audio_file_path: A_PATH, audio_duration: 4,
        audio_synced: 1, audio_remote: 1, audio_sha256: 'a'.repeat(64),
        ...extra,
    });
    await a.db.setNoteAudioSyncState(USER, 'v1', { audio_local_size: 100, audio_server_size: 100 });
}

// The same note, same version; the server now holds B (E2EE: 200 + 32 bytes, no hash).
const replacedOnServer = (extra = {}) => serverNote('v1', 3, 'Voice note', {
    has_audio: true, audio_available: true, audio_enc_scheme: 'e2ee', audio_enc_epoch: 1,
    audio_size_bytes: 232, audio_sha256: null, audio_duration: 9, server_seq: 16, ...extra,
});

test('audio replaced on another device: the copy here is downloaded again, the old file removed', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(false);
        const stored = await a.note('v1');
        assert.deepEqual(a.downloads, ['v1'], 'the unchanged version did not hide the new recording');
        assert.notEqual(stored.audio_file_path, A_PATH);
        assert.equal(a.files.get(stored.audio_file_path), a.blob.base64, 'the note now plays recording B');
        assert.deepEqual(a.deleted, [A_PATH]);
        assert.equal(stored.audio_synced, 1);
        assert.equal(stored.audio_local_size, 200);
        assert.equal(stored.audio_server_size, 200);
        assert.equal(stored.audio_sha256, 'h:' + a.blob.base64.slice(0, 8), 'the hash of the file stored here, never the server\'s');
    } finally { await a.close(); }
});

test('a stale copy is never uploaded again by an encryption change, even before it is replaced', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.blob.before = () => { throw Object.assign(new Error('offline'), {}); };
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(false);
        let stored = await a.note('v1');
        assert.equal(stored.audio_file_path, A_PATH, 'kept until recording B is in hand');
        assert.equal(stored.audio_server_size, 200);
        assert.equal(stored.audio_sha256, 'a'.repeat(64), 'the hash stays the one of the file held here');

        await a.syncService.markAllLocalAudioForResync(USER);
        stored = await a.note('v1');
        assert.equal(stored.audio_synced, 1, 'not marked for upload: it would replace B everywhere');
        await assert.rejects(a.syncService.ensureAllRemoteAudioAvailable(USER), /audio_not_downloaded|AudioNotDownloaded/i,
            'a transition waits for recording B');
    } finally { await a.close(); }
});

test('a recording made here and not yet uploaded is never replaced by the server audio', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a, { audio_synced: 0, audio_sha256: null });
        await a.db.setNoteAudioSyncState(USER, 'v1', { audio_local_size: null }); // never on the server
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        await a.syncService.syncAudioNowAndWait(false);
        const stored = await a.note('v1');
        assert.equal(stored.audio_file_path, A_PATH);
        assert.equal(stored.audio_synced, 0, 'still waits to go up');
        assert.deepEqual(a.downloads, []);
        assert.deepEqual(a.deleted, []);
    } finally { await a.close(); }
});

test('a recording made during the download is kept and the downloaded file dropped', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.blob.before = async () => {
            a.files.set('file:///audio/new_take.m4a', recordingA);
            const current = await a.note('v1');
            await a.db.saveNoteLocal(USER, { ...current, audio_file_path: 'file:///audio/new_take.m4a' });
        };
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        await a.syncService.syncAudioNowAndWait(false);
        const stored = await a.note('v1');
        assert.equal(stored.audio_file_path, 'file:///audio/new_take.m4a');
        assert.equal(stored.audio_synced, 0);
        assert.deepEqual(a.deleted, ['file:///audio/dl_1.m4a']);
    } finally { await a.close(); }
});

test('the same recording re-encrypted on another device is not downloaded again', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        // A, now E2EE under a new key: 100 + 32 bytes.
        a.server.respond = async () => response({ server_changes: [replacedOnServer({ audio_size_bytes: 132, audio_enc_epoch: 2 })] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(false);
        const stored = await a.note('v1');
        assert.equal(stored.audio_file_path, A_PATH);
        assert.deepEqual(a.downloads, []);
        await a.syncService.markAllLocalAudioForResync(USER);
        assert.equal((await a.note('v1')).audio_synced, 0, 'an encryption change re-uploads it as before');
    } finally { await a.close(); }
});

test('a copy kept before sizes were stored is measured before a transition re-uploads it', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        // As left by older versions: no local size, and the hash of B recorded for file A.
        await a.db.setNoteAudioSyncState(USER, 'v1', { audio_local_size: null, audio_server_size: null });
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        assert.deepEqual(a.measured, [A_PATH], 'measured once, when the server names its size');
        await a.syncService.ensureAllRemoteAudioAvailable(USER);
        const stored = await a.note('v1');
        assert.equal(a.files.get(stored.audio_file_path), a.blob.base64, 'recording B was fetched first');
        assert.deepEqual(a.deleted, [A_PATH]);
    } finally { await a.close(); }
});

test('an encryption change marking everything dirty does not re-upload a stale copy', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.blob.before = () => { throw new Error('offline'); };
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(false);
        assert.equal((await a.note('v1')).audio_server_size, 200);
        await a.db.markAllDirty(USER); // resetSyncState after a key or mode change
        const stored = await a.note('v1');
        assert.equal(stored.audio_synced, 1, 'still a stale copy: downloaded again, never uploaded');
        assert.equal(stored.audio_file_path, A_PATH);
    } finally { await a.close(); }
});

test('a replaced copy that is one of the recordings made here keeps its file', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        await a.db.saveVoiceRecordingLocal(USER, {
            id: 'r1', note_id: 'v1', file_path: A_PATH, duration: 4, transcription: 'A',
            created_at: '2026-12-18T19:00:00.000Z',
        });
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(false);
        const stored = await a.note('v1');
        assert.equal(a.files.get(stored.audio_file_path), a.blob.base64, 'the note now plays recording B');
        assert.deepEqual(a.deleted, [], 'recording r1 still plays its own file');
    } finally { await a.close(); }
});

// What this phone held when the audio was removed here, the removal not sent yet.
async function removeSyncedCopy(a) {
    await seedSyncedCopy(a);
    const current = await a.note('v1');
    await a.db.saveNoteLocal(USER, {
        ...current, has_audio: false, audio_file_path: undefined, dirty: true, synced: 0,
        updated_at: '2026-12-18T19:05:00.000Z',
    });
}

test('an audio removal not yet sent is not undone by the server audio', async () => {
    const a = audioApp();
    try {
        await removeSyncedCopy(a);
        // The server still has A, the recording removed here.
        a.server.respond = async () => response({ server_changes: [replacedOnServer({ audio_size_bytes: 132, audio_duration: 4 })] });
        await a.syncService.syncNow('auto', false, false);
        const stored = await a.note('v1');
        assert.ok(!stored.has_audio, 'the removal still goes up');
        assert.ok(!stored.audio_file_path);
    } finally { await a.close(); }
});

test('an audio removal not yet sent does not delete the recording another device put there since', async () => {
    const a = audioApp();
    try {
        await removeSyncedCopy(a);
        // B: "no audio" would drop it from the server, and from the device that made it.
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        const stored = await a.note('v1');
        assert.ok(stored.has_audio, 'the next push must not remove B');
        assert.ok(!stored.audio_file_path);
        assert.equal(stored.audio_duration, 9);
    } finally { await a.close(); }
});

test('a note edited here keeps the audio another device just added to it', async () => {
    const a = audioApp();
    try {
        await a.db.saveNoteLocal(USER, {
            id: 'v1', title: '', content: 'Edited here', version: 3,
            updated_at: '2026-12-18T19:05:00.000Z', synced: 0, dirty: true,
            has_audio: false, audio_remote: 0, audio_synced: 0,
        });
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        const stored = await a.note('v1');
        assert.ok(stored.has_audio, 'the next push must not remove the new recording');
        assert.equal(stored.audio_remote, 1);
    } finally { await a.close(); }
});

// Where the replaced-audio rules meet the size limit, the E2EE frame check and
// the native file path.
const BIG_PATH = 'file:///audio/big_take.m4a';
const MiB = 1024 * 1024;

// Recording C, made here over the synced A, larger than the server stores.
async function seedTooLargeTake(a) {
    await seedSyncedCopy(a);
    a.files.set(BIG_PATH, recordingA);
    const current = await a.note('v1');
    await a.db.saveNoteLocal(USER, { ...current, audio_file_path: BIG_PATH, audio_synced: 0 });
    await a.db.setNoteAudioSyncState(USER, 'v1', { audio_too_large: 100 * MiB });
    a.syncService.audioSyncLimitBytes = 64 * MiB;
    a.syncService.audioSyncLimitKnown = true;
}

test('too large here, replaced there: the take on this phone is kept, neither sent nor downloaded over', async () => {
    const a = audioApp();
    try {
        await seedTooLargeTake(a);
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(true); // an upload would throw and be asked for again
        await a.db.markAllDirty(USER);
        await a.syncService.markAllLocalAudioForResync(USER);
        await a.syncService.syncAudioNowAndWait(true);
        const stored = await a.note('v1');
        assert.equal(stored.audio_file_path, BIG_PATH);
        assert.equal(stored.audio_synced, 0);
        assert.equal(stored.audio_too_large, 100 * MiB);
        assert.equal(stored.audio_server_size, 200, 'what the server holds is known all the same');
        assert.deepEqual([a.downloads, a.uploadUrls, a.deleted], [[], [], []]);
        assert.equal((await a.syncService.getSyncStatus(USER)).audioKeptLocalCount, 1, 'signing out still warns');
    } finally { await a.close(); }
});

test('audio removed on another device: a synced copy goes, a take too large for the server stays', async () => {
    for (const tooLarge of [true, false]) {
        const a = audioApp();
        try {
            await (tooLarge ? seedTooLargeTake(a) : seedSyncedCopy(a));
            a.server.respond = async () => response({ server_changes: [
                serverNote('v1', 4, 'Voice note', { has_audio: false, audio_available: false, server_seq: 17 }),
            ] });
            await a.syncService.syncNow('auto', false, false);
            const stored = await a.note('v1');
            assert.deepEqual(a.deleted, tooLarge ? [] : [A_PATH]);
            assert.equal(stored.audio_file_path || '', tooLarge ? BIG_PATH : '');
            assert.equal(!!stored.has_audio, tooLarge);
        } finally { await a.close(); }
    }
});

test('replaced by audio without the E2EE frame: the copy here stays and it is not fetched every pass', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.blob.reject = Object.assign(new Error('not VAE1'), { code: 'NOT_E2EE' });
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        for (let pass = 0; pass < 3; pass++) await a.syncService.syncAudioNowAndWait(false);
        const stored = await a.note('v1');
        assert.deepEqual(a.downloads, ['v1'], 'once, not every pass');
        assert.equal(stored.audio_file_path, A_PATH);
        assert.deepEqual(a.deleted, []);
        assert.equal(stored.audio_remote, 0);
        assert.equal(stored.audio_server_size, null);
    } finally { await a.close(); }
});

// Upgrading from 1.0.128 and older: no sizes, and the row may carry the
// server's hash of recording B beside file A.
async function seedUpgradedCopy(a, extra) {
    await seedSyncedCopy(a, extra);
    await a.db.setNoteAudioSyncState(USER, 'v1', { audio_local_size: null, audio_server_size: null });
}

test('upgrade: the hash of B kept beside file A does not hide that A was replaced', async () => {
    const a = audioApp();
    try {
        await seedUpgradedCopy(a, { audio_sha256: 'b'.repeat(64) });
        a.server.respond = async () => response({ server_changes: [replacedOnServer({ audio_sha256: 'b'.repeat(64) })] });
        await a.syncService.syncNow('auto', false, false);
        await a.db.markAllDirty(USER);
        await a.syncService.syncAudioNowAndWait(true);
        const stored = await a.note('v1');
        assert.equal(a.files.get(stored.audio_file_path), a.blob.base64, 'recording B');
        assert.deepEqual(a.uploadUrls, [], 'A never goes up over it');
    } finally { await a.close(); }
});

test('upgrade: a replacement the old version passed over is found before the copy goes up again', async () => {
    for (const server of ['replaced', 'same', 'gone']) {
        const a = audioApp();
        try {
            await seedUpgradedCopy(a, { audio_sha256: 'b'.repeat(64) });
            if (server === 'same') a.target.size_bytes = 132;
            if (server === 'gone') a.blob.before = () => { throw Object.assign(new Error('404'), { response: { status: 404 } }); };
            await a.db.markAllDirty(USER);
            await a.syncService.syncAudioNowAndWait(true);
            const stored = await a.note('v1');
            assert.equal(a.files.get(stored.audio_file_path), server === 'replaced' ? a.blob.base64 : recordingA, server);
            assert.deepEqual(a.uploadUrls, server === 'replaced' ? [] : ['v1'], server);
        } finally { await a.close(); }
    }
});

test('upgrade: hundreds of synced notes are not measured, downloaded or sent by a sync that brings none of them', async () => {
    const a = audioApp();
    try {
        a.files.set(A_PATH, recordingA);
        for (let i = 0; i < 300; i++) {
            await a.db.saveNoteLocal(USER, {
                id: `v${i}`, title: '', content: 'x', version: 3, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false,
                has_audio: true, audio_file_path: A_PATH, audio_synced: 1, audio_remote: 1, audio_sha256: 'a'.repeat(64),
            });
        }
        a.server.respond = async () => response({});
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(true);
        assert.deepEqual([a.measured, a.downloads, a.uploadUrls, a.fsCalls], [[], [], [], []]);
        // A full pull (signing in again) names every note: each file is measured once, nothing is transferred.
        a.server.respond = async () => response({ server_changes: Array.from({ length: 300 }, (_, i) => (
            { ...replacedOnServer({ audio_size_bytes: 132 }), id: `v${i}` })) });
        for (let pull = 0; pull < 2; pull++) await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(true);
        assert.equal(a.measured.length, 300);
        assert.deepEqual([a.downloads, a.uploadUrls, a.fsCalls], [[], [], []]);
    } finally { await a.close(); }
});

test('a replacement learned only after everything was marked dirty: the copy is replaced, not sent', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        await a.db.markAllDirty(USER);
        assert.equal((await a.note('v1')).audio_synced, 0);
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        await a.syncService.syncAudioNowAndWait(true);
        assert.equal(a.files.get((await a.note('v1')).audio_file_path), a.blob.base64);
        assert.deepEqual(a.uploadUrls, []);
    } finally { await a.close(); }
});

test('a replacement seen in a version conflict is known before the next audio pass', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a, { dirty: true, synced: 0, audio_synced: 0 });
        a.server.respond = async () => response({
            updated: [replacedOnServer({ version: 4 })],
            conflicts: [{ id: 'v1', error: 'version_conflict', server_version: 4 }],
        });
        await a.syncService.syncNow('auto');
        await a.syncService.syncAudioNowAndWait(true);
        const stored = await a.note('v1');
        assert.equal(a.files.get(stored.audio_file_path), a.blob.base64);
        assert.ok(stored.dirty, 'the text retry is still to go');
        assert.deepEqual(a.uploadUrls, []);
    } finally { await a.close(); }
});

test('a replacement learned while a long audio pass runs is seen when the pass reaches the note', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a, { audio_synced: 0 });
        await a.db.saveNoteLocal(USER, {
            id: 'a0', title: '', content: 'First', version: 1, updated_at: '2026-12-19T19:00:00.000Z', synced: 1, dirty: false,
            has_audio: true, audio_remote: 1,
        });
        a.blob.before = async (id) => {
            if (id === 'a0') await a.db.setNoteAudioSyncState(USER, 'v1', { audio_server_size: 200 });
        };
        // The order of the list is the database's: the first note must be read first.
        a.database.exec("CREATE TABLE t AS SELECT * FROM notes ORDER BY id; DELETE FROM notes; INSERT INTO notes SELECT * FROM t; DROP TABLE t");
        await a.syncService.syncAudioNowAndWait(true);
        assert.deepEqual(a.downloads, ['a0', 'v1']);
        assert.deepEqual(a.uploadUrls, []);
    } finally { await a.close(); }
});

const removedOnServer = () => serverNote('v1', 4, 'Voice note', { has_audio: false, audio_available: false, server_seq: 17 });

test('audio removed on another device: a recording that never went up stays and is sent', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.files.set('file:///audio/take_c.m4a', recordingA);
        await a.db.saveNoteLocal(USER, { ...await a.note('v1'), audio_file_path: 'file:///audio/take_c.m4a' });
        a.server.respond = async () => response({ server_changes: [removedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        const stored = await a.note('v1');
        assert.equal(stored.audio_file_path, 'file:///audio/take_c.m4a');
        assert.ok(stored.has_audio);
        assert.deepEqual(a.deleted, []);
        await a.syncService.syncAudioNowAndWait(true);
        assert.deepEqual(a.uploadUrls, ['v1'], 'the only copy goes up');
    } finally { await a.close(); }
});

test('audio removed on another device: a copy marked for upload again goes too', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a, { audio_synced: 0 });
        a.server.respond = async () => response({ server_changes: [removedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        assert.ok(!(await a.note('v1')).has_audio);
        assert.deepEqual(a.deleted, [A_PATH]);
    } finally { await a.close(); }
});

test('audio removed on another device: the file of a recording made here stays', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        await a.db.saveVoiceRecordingLocal(USER, {
            id: 'r1', note_id: 'v1', file_path: A_PATH, duration: 4, transcription: 'A', created_at: '2026-12-18T19:00:00.000Z',
        });
        a.server.respond = async () => response({ server_changes: [removedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        assert.ok(!(await a.note('v1')).audio_file_path, 'the note has no audio of its own any more');
        assert.deepEqual(a.deleted, [], 'recording r1 still plays');
    } finally { await a.close(); }
});

test('audio removed on another device while the note is edited here: the file is not deleted under the note', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        a.server.respond = async () => {
            await a.editLocally('v1', 'Typed meanwhile');
            return response({ server_changes: [removedOnServer()] });
        };
        await a.syncService.syncNow('auto');
        const stored = await a.note('v1');
        assert.equal(stored.content, 'Typed meanwhile');
        assert.equal(stored.audio_file_path, A_PATH);
        assert.deepEqual(a.deleted, []);
    } finally { await a.close(); }
});

test('a text merge does not put back the file the audio pass replaced meanwhile', async () => {
    const a = audioApp();
    try {
        await seedUpgradedCopy(a);
        const measure = a.audio.storedAudioPlainSize;
        a.audio.storedAudioPlainSize = async (uri) => {
            // The audio pass stores recording B while this merge is under way.
            await a.db.setNoteAudioSyncState(USER, 'v1', { audio_file_path: 'file:///audio/b.m4a', audio_synced: 1, audio_local_size: 200, audio_server_size: 200 });
            return measure(uri);
        };
        a.server.respond = async () => response({ server_changes: [replacedOnServer({ version: 4, content_ciphertext: 'New text' })] });
        await a.syncService.syncNow('auto', false, false);
        assert.equal((await a.note('v1')).audio_file_path, 'file:///audio/b.m4a');
        assert.ok(a.syncService.lastSyncSeq < 16, 'the text is pulled again');
        await a.syncService.syncNow('auto', false, false);
        const stored = await a.note('v1');
        assert.deepEqual([stored.content, stored.audio_file_path], ['New text', 'file:///audio/b.m4a']);
    } finally { await a.close(); }
});

test('a text merge does not mark a recording unsent that went up meanwhile', async () => {
    for (const dirty of [false, true]) {
        const a = audioApp();
        try {
            await seedUpgradedCopy(a);
            await a.db.markAllDirty(USER); // an encryption change: it goes up again
            if (!dirty) await a.db.updateSyncStateLocal(USER, 'notes', 'v1', { dirty: false, synced: 1 });
            const before = await a.note('v1');
            assert.equal(before.audio_synced, 0);
            const measure = a.audio.storedAudioPlainSize;
            let size;
            a.audio.storedAudioPlainSize = async (uri) => {
                size = await measure(uri);
                // The audio pass sends this very file while the merge is under way.
                await a.db.setNoteAudioSyncState(USER, 'v1', { audio_synced: 1, audio_sha256: 'sent' }, before.audio_file_path);
                return size;
            };
            const { audio_size_bytes: _other, ...note } = replacedOnServer({ version: 4, content_ciphertext: 'New text' });
            a.server.respond = async () => response({ server_changes: [{ ...note, audio_size_bytes: await measure(before.audio_file_path) + 32 }] });
            await a.syncService.syncNow('auto', false, false);
            assert.ok(size, 'the merge was reached');
            const stored = await a.note('v1');
            assert.deepEqual([stored.audio_file_path, stored.audio_synced, stored.audio_sha256], [before.audio_file_path, 1, 'sent'], dirty ? 'edited here' : 'as synced');
        } finally { await a.close(); }
    }
});

test('recordings recovered after an encryption reset go up again: the reset erased them on the server', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        await a.db.archiveSyncedNotesAfterReset(USER);
        await a.db.promoteResetArchiveToSync(USER);
        const stored = await a.note('v1');
        assert.deepEqual([stored.audio_file_path, stored.audio_remote, stored.audio_local_size], [A_PATH, 0, null]);
        await a.syncService.syncAudioNowAndWait(true);
        assert.deepEqual(a.uploadUrls, ['v1'], 'not skipped as already there');
    } finally { await a.close(); }
});

/** The real AudioService over a file system in memory, the native module played by OpenSSL. */
function nativeAudioApp({ nativeFiles = true } = {}) {
    const nodeCrypto = require('node:crypto');
    const files = new Map();
    const wholeReads = [];
    const native = [];
    const sha = (raw) => nodeCrypto.createHash('sha256').update(raw.toString('base64')).digest('hex');
    const result = (raw) => ({ sha256: sha(raw), size: raw.length, head: raw.subarray(0, 48).toString('base64') });
    const seal = (key, nonce, data) => {
        const c = nodeCrypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
        return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
    };
    const open = (key, nonce, data) => {
        const d = nodeCrypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
        d.setAuthTag(data.subarray(-16));
        return Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
    };
    const toStored = (raw, key, prefix) => {
        const nonce = randomBytes(12);
        return Buffer.from(`${prefix}${nonce.toString('hex')}.${seal(key, nonce, Buffer.from(raw.toString('base64'))).toString('hex')}`);
    };
    const fromStored = (text, key) => {
        const [, nonce, data] = text.toString().split('.');
        return Buffer.from(open(key, Buffer.from(nonce, 'hex'), Buffer.from(data, 'hex')).toString(), 'base64');
    };
    const toVae1 = (raw, key) => { const n = randomBytes(12); return Buffer.concat([Buffer.from('VAE1'), n, seal(key, n, raw)]); };
    const module = {
        encryptFile: async (src, dst, key, prefix) => { const raw = files.get(src); files.set(dst, toStored(raw, key, prefix)); return result(raw); },
        decryptFile: async (src, dst, key) => { const raw = fromStored(files.get(src), key); files.set(dst, raw); return result(raw); },
        toUpload: async (src, dst, key, master) => {
            native.push('toUpload');
            const raw = fromStored(files.get(src), key);
            files.set(dst, master ? toVae1(raw, master) : raw);
            return result(raw);
        },
        fromDownload: async (src, dst, master, key, prefix) => {
            native.push('fromDownload');
            let raw = files.get(src);
            if (master) {
                if (raw.subarray(0, 4).toString() !== 'VAE1') throw Object.assign(new Error('no frame'), { code: 'NOT_E2EE' });
                raw = open(master, raw.subarray(4, 16), raw.subarray(16));
            }
            files.set(dst, toStored(raw, key, prefix));
            return result(raw);
        },
        reencryptFile: async () => { throw new Error('not used'); },
    };
    const remote = { blob: null, uploads: 0 };
    const describe = () => ({ audio_size_bytes: remote.blob.length, audio_enc_scheme: 'e2ee' });
    const a = app({ overrides: {
        'react-native': {
            Platform: { OS: 'android' }, NativeModules: nativeFiles ? { VaultoAudioFileCrypto: module } : {}, PermissionsAndroid: {},
            AppState: { addEventListener: () => ({ remove() {} }) },
        },
        'expo-audio': {},
        'expo-crypto': {
            getRandomBytesAsync: async (n) => new Uint8Array(randomBytes(n)),
            CryptoDigestAlgorithm: { SHA256: 'SHA256' },
            digestStringAsync: async (_algorithm, text) => nodeCrypto.createHash('sha256').update(text).digest('hex'),
        },
        'expo-file-system/legacy': {
            documentDirectory: 'file:///docs/', cacheDirectory: 'file:///cache/',
            getInfoAsync: async (uri) => (files.has(uri) ? { exists: true, size: files.get(uri).length } : { exists: uri.endsWith('/') }),
            makeDirectoryAsync: async () => {},
            readDirectoryAsync: async () => [],
            moveAsync: async ({ from, to }) => { files.set(to, files.get(from)); files.delete(from); },
            deleteAsync: async (uri) => { files.delete(uri); },
            writeAsStringAsync: async (uri, value, { encoding }) => { files.set(uri, Buffer.from(value, encoding)); },
            readAsStringAsync: async (uri, { encoding, position, length }) => {
                if (length === undefined && !uri.includes('afc_check_')) wholeReads.push(uri);
                const data = files.get(uri);
                return (length === undefined ? data : data.subarray(position, position + length)).toString(encoding);
            },
            createDownloadResumable: (_url, uri) => ({
                downloadAsync: async () => { files.set(uri, remote.blob); return { status: 200 }; }, cancelAsync: async () => {},
            }),
            createUploadTask: (_url, uri) => ({
                uploadAsync: async () => { remote.pending = files.get(uri); return { status: 200 }; }, cancelAsync: async () => {},
            }),
        },
        [path.join(root, 'src/services/AudioService.ts')]: undefined, // the real one
        [path.join(root, 'src/api/audio.ts')]: { audioApi: {
            getDownloadUrl: async () => ({ url: 'https://qa.invalid/b', enc_scheme: 'e2ee', enc_epoch: 0, size_bytes: remote.blob.length, sha256: null, duration: 9 }),
            getUploadUrl: async () => ({ url: 'https://qa.invalid/u', headers: {}, upload_id: 'u', max_size_bytes: 64 * MiB, required_enc_scheme: 'e2ee', key_epoch: 0, vault_generation: 0 }),
            commit: async (_id, body) => {
                assert.ok(!('sha256' in body), 'no plaintext hash under E2EE');
                remote.blob = remote.pending; remote.uploads++;
                return describe();
            },
        } },
    } });
    const master = new Uint8Array(randomBytes(32));
    a.load('src/crypto/e2ee.ts').setMasterKey(master);
    const crypto = a.load('src/crypto/encryption.ts');
    crypto.setCryptoMode('e2ee');
    const { AudioService } = a.load('src/services/AudioService.ts');
    const masterHex = Buffer.from(master).toString('hex');
    return { ...a, files, wholeReads, native, remote, describe, crypto, AudioService, toVae1: (raw) => toVae1(raw, masterHex), fromStored: (uri) => fromStored(files.get(uri), masterHex) };
}

test('replaced + E2EE + native files: sizes are exact, B is fetched, A never goes back, nothing is read whole in JS', async () => {
    const a = nativeAudioApp();
    const pull = async () => {
        a.server.respond = async () => response({ enc_mode: 'e2ee', server_changes: [serverNote('v1', 3, await a.crypto.encryptForSync('Voice note'), {
            has_audio: true, audio_available: true, audio_sha256: null, server_seq: 16, ...a.describe(),
        })] });
        await a.syncService.syncNow('auto', false, false);
    };
    try {
        // A, recorded here and uploaded under E2EE.
        const rawA = randomBytes(50_000);
        a.files.set('file:///rec/a.m4a', rawA);
        const pathA = await a.AudioService.saveAudioFile('file:///rec/a.m4a');
        await a.db.saveNoteLocal(USER, {
            id: 'v1', title: '', content: 'Voice note', version: 3, updated_at: '2026-12-18T19:00:00.000Z',
            synced: 1, dirty: false, has_audio: true, audio_file_path: pathA, audio_duration: 4, audio_synced: 0,
        });
        await a.syncService.syncAudioNowAndWait(true);
        let stored = await a.note('v1');
        assert.equal(a.remote.uploads, 1);
        assert.deepEqual([stored.audio_synced, stored.audio_local_size, stored.audio_server_size], [1, 50_000, 50_000], 'the frame is not counted');

        // Its own upload coming back is not a replacement.
        await pull();
        await a.syncService.syncAudioNowAndWait(true);
        assert.ok(!a.native.includes('fromDownload'));

        // B, one byte longer, from another device; this copy's size not yet known (an older version stored it).
        const rawB = randomBytes(50_001);
        a.remote.blob = a.toVae1(rawB);
        await a.db.setNoteAudioSyncState(USER, 'v1', { audio_local_size: null });
        await pull();
        await a.syncService.ensureAllRemoteAudioAvailable(USER);
        await a.db.markAllDirty(USER);
        stored = await a.note('v1');
        assert.notEqual(stored.audio_file_path, pathA);
        assert.deepEqual(a.fromStored(stored.audio_file_path), rawB);
        assert.deepEqual([stored.audio_local_size, stored.audio_server_size], [50_001, 50_001]);
        assert.ok(!a.files.has(pathA), 'the replaced file is gone');

        // The re-upload after the key change sends nothing: the bytes are the same.
        await a.syncService.syncAudioNowAndWait(true);
        assert.equal(a.remote.uploads, 1, 'A was never sent back');
        assert.equal((await a.note('v1')).audio_synced, 1);
        assert.deepEqual(a.wholeReads, []);
    } finally { await a.close(); }
});

test('what this phone can store: 12 MB without the native module, long recordings with it', async () => {
    for (const nativeFiles of [true, false]) {
        const a = nativeAudioApp({ nativeFiles });
        try {
            assert.equal(await a.AudioService.canStoreAudio(12 * MiB), true);
            assert.equal(await a.AudioService.canStoreAudio(12 * MiB + 1), nativeFiles);
        } finally { await a.close(); }
    }
});

test('audio columns are added to a database from either branch, and opening it again changes nothing', async () => {
    const AUDIO = ['audio_too_large', 'audio_local_size', 'audio_server_size'];
    for (const missing of [AUDIO, ['audio_local_size', 'audio_server_size'], ['audio_too_large'], []]) {
        const first = app();
        await first.db.saveNoteLocal(USER, {
            id: 'v1', title: '', content: 'Voice note', version: 3, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false,
            has_audio: true, audio_file_path: A_PATH, audio_synced: 1, audio_remote: 1, audio_sha256: 'a'.repeat(64),
        });
        await first.db.setNoteAudioSyncState(USER, 'v1', { audio_local_size: 7, audio_server_size: 7, audio_too_large: 9 });
        await first.close({ keepDatabase: true });
        for (const column of missing) first.database.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
        let last;
        for (let launch = 0; launch < 2; launch++) {
            last = app({ database: first.database, secrets: first.secrets, values: first.values });
            const stored = await last.note('v1');
            assert.equal(stored.audio_file_path, A_PATH);
            assert.equal(stored.audio_synced, 1);
            assert.equal(stored.audio_too_large, missing.includes('audio_too_large') ? 0 : 9);
            assert.equal(stored.audio_local_size, missing.includes('audio_local_size') ? null : 7);
            assert.equal(stored.audio_server_size, missing.includes('audio_server_size') ? null : 7);
            await last.close({ keepDatabase: true });
        }
        const names = first.database.prepare('PRAGMA table_info(notes)').all().map((c) => c.name);
        for (const column of AUDIO) assert.equal(names.filter((n) => n === column).length, 1);
        first.database.close();
    }
});

const serverVersionOf = (version, content, extra = {}) => ({
    id: 'v1', note_id: 'n1', version, content_ciphertext: content, deleted: false,
    updated_at: '2026-12-18T20:00:00+00:00', server_seq: 16, ...extra,
});

test('a version edited while its push is answered keeps the edit and sends it next', async () => {
    const a = app();
    try {
        const { encrypt } = a.load('src/crypto/encryption.ts');
        const save = async (content, updated_at) => a.db.saveImprovementLocal(USER, {
            id: 'v1', note_id: 'n1', encrypted_content: await encrypt(content), version: 1, updated_at, synced: 0, dirty: true,
        });
        const stored = async () => (await a.db.getAllImprovementsLocal(USER))[0];
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'Original', version: 1, synced: 1 });
        await save('Summary', '2026-12-18T19:00:00.000Z');

        a.server.respond = async () => {
            await save('Summary, and what was typed', '2026-12-18T19:00:05.000Z');
            return response({ improvement_updates: [serverVersionOf(2, 'Summary')] });
        };
        await a.syncService.syncNow('auto');
        const edited = await stored();
        assert.equal(edited.content, 'Summary, and what was typed');
        assert.equal(!!edited.dirty, true, 'the edit stays queued');
        assert.equal(edited.version, 2, 'on top of the accepted push');
        assert.ok(Number(a.values.get(`vaulto_last_sync_seq_${USER}`)) < 16, 'the skipped server copy is pulled again');

        a.server.respond = async (request) => {
            const [sent] = request.improvement_changes;
            assert.equal(sent.content_ciphertext, 'Summary, and what was typed');
            assert.equal(sent.base_version, 2);
            return response({ improvement_updates: [serverVersionOf(3, sent.content_ciphertext)] });
        };
        await a.syncService.syncNow('auto');
        const final = await stored();
        assert.equal(final.content, 'Summary, and what was typed');
        assert.equal(!!final.dirty, false);
        assert.equal(final.version, 3);
        assert.equal(a.server.requests.length, 2);
    } finally { await a.close(); }
});

test('a version changed on another device still replaces an untouched one, also in a pull-only pass', async () => {
    const a = app();
    try {
        const { encrypt } = a.load('src/crypto/encryption.ts');
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'Original', version: 1, synced: 1 });
        await a.db.saveImprovementLocal(USER, { id: 'v1', note_id: 'n1', encrypted_content: await encrypt('Old'), version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1 });
        a.server.respond = async () => response({ improvement_changes: [serverVersionOf(2, 'From the laptop'), serverVersionOf(1, 'New here', { id: 'v2' })] });
        await a.syncService.syncNow('auto');
        assert.deepEqual((await a.db.getAllImprovementsLocal(USER)).map((v) => v.content).sort(), ['From the laptop', 'New here']);
        a.server.respond = async () => response({ improvement_changes: [serverVersionOf(3, 'Laptop again')] });
        await a.syncService.syncNow('auto', false, false);
        assert.ok((await a.db.getAllImprovementsLocal(USER)).some((v) => v.content === 'Laptop again'));
    } finally { await a.close(); }
});

// One dead transfer used to hold audioSyncInProgress until the app was restarted.
const flush = async () => { for (let i = 0; i < 200; i += 1) await new Promise(setImmediate); };
const pass5s = async (t, ms) => { for (let at = 0; at < ms; at += 5000) { t.mock.timers.tick(5000); await flush(); } };
async function seedRemoteAudio(a, ids) {
    for (const id of ids) {
        await a.db.saveNoteLocal(USER, {
            id, title: '', content: 'Voice note', version: 3, updated_at: '2026-12-18T19:00:00.000Z',
            synced: 1, dirty: false, has_audio: true, audio_remote: 1,
        });
    }
}

test('a download that hangs is dropped after 90 quiet seconds: the other recordings arrive, it is tried again by itself', async (t) => {
    const a = audioApp();
    try {
        await seedRemoteAudio(a, ['s1', 's2', 's3']);
        t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });
        let first = null;
        a.blob.transfer = (uri) => (first === null && ((first = uri), true) ? new Promise(() => {}) : { status: 200 });
        void a.syncService.syncNow('auto');
        await flush();
        assert.equal(a.downloads.length, 1);
        await pass5s(t, 95_000);
        assert.deepEqual(a.cancelled.filter((uri) => uri === first).length, 1);
        assert.deepEqual([...a.downloads].sort(), ['s1', 's2', 's3'], 'the others were not held back');
        const stuck = a.downloads[0];
        assert.ok(!(await a.note(stuck)).audio_file_path);
        // A new sync within the pause does not send the same request again.
        await a.syncService.syncNow('auto');
        await flush();
        assert.equal(a.downloads.length, 3);
        await pass5s(t, 65_000);
        assert.equal(a.downloads.length, 4, 'one retry, a minute later, with nobody asking');
        assert.ok((await a.note(stuck)).audio_file_path);
        await pass5s(t, 600_000);
        assert.equal(a.downloads.length, 4, 'and nothing after it succeeded');
    } finally { t.mock.timers.reset(); await a.close(); }
});

test('a dead network ends the pass instead of failing every recording in turn; reconnecting starts it at once', async (t) => {
    const a = audioApp();
    try {
        await seedRemoteAudio(a, ['s1', 's2', 's3', 's4', 's5']);
        t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });
        let down = true;
        a.blob.before = () => { if (down) throw Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }); };
        await a.syncService.syncNow('auto');
        await flush();
        assert.equal(a.downloads.length, 2);
        await a.syncService.syncNow('auto');
        await flush();
        assert.equal(a.downloads.length, 2, 'the pause holds');
        down = false;
        await a.syncService.handleNetworkChange(false);
        await a.syncService.handleNetworkChange(true);
        await pass5s(t, 10_000);
        assert.equal(a.downloads.length, 7);
        for (const id of ['s1', 's2', 's3', 's4', 's5']) assert.ok((await a.note(id)).audio_file_path, id);
    } finally { t.mock.timers.reset(); await a.close(); }
});

test('signing out stops the running transfer; its late answer writes nothing', async () => {
    const a = audioApp();
    try {
        await seedRemoteAudio(a, ['s1', 's2']);
        let answer;
        a.blob.transfer = () => new Promise((resolve) => { answer = resolve; });
        await a.syncService.syncNow('auto');
        await flush();
        assert.equal(a.downloads.length, 1);
        await a.syncService.setCurrentUser(null);
        await flush();
        assert.equal(a.cancelled.length, 1);
        answer({ status: 200 });
        await flush();
        assert.equal(a.files.size, 0);
        assert.equal(a.downloads.length, 1, 'the pass ended with the account');
        assert.equal(a.syncService.audioSyncInProgress, false);
    } finally { await a.close(); }
});
