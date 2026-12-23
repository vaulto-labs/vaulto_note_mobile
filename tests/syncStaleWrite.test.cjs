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
                prepareAudioUpload: async () => ({ sha256: '0'.repeat(64), head: 'AAAA' }),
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
        assert.deepEqual(await a.syncService.getSyncStatus(USER), { unsyncedCount: 4 });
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
        assert.deepEqual(await a.syncService.getSyncStatus(USER), { unsyncedCount: 0 },
            'otherwise an encryption change waiting for nothing unsynced never finishes');
        assert.equal(await a.syncService.hasUnsyncedChanges(USER), false);
        await a.db.saveImprovementLocal(USER, { id: 'ok', note_id: 's1', encrypted_content: good, dirty: true, synced: 0 });
        assert.deepEqual(await a.syncService.getSyncStatus(USER), { unsyncedCount: 1 });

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
    await a.db.saveNoteLocal(USER, { id: 'n1', title: 'Meeting', content: 'Original', version: 1, updated_at: '2026-12-18T18:00:00.000Z', synced: 1, dirty: false });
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

test('under E2EE a pull keeps the local audio hash and ignores one the server sends; a plain account takes it', async () => {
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
            const expected = mode === 'e2ee' ? 'a'.repeat(64) : 'b'.repeat(64);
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
