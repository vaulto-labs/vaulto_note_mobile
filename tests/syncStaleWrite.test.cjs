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

function app(extraOverrides = {}) {
    const cache = new Map();
    const secrets = new Map();
    const values = new Map();
    const database = new DatabaseSync(':memory:');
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
    const server = { requests: [], respond: async () => ({}) };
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
        'expo-file-system/legacy': {},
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
        [path.join(root, 'src/services/AudioService.ts')]: { AudioService: { deleteAudioFile: async () => {} } },
        [path.join(root, 'src/api/notes.ts')]: {
            notesApi: {
                sync: async (request) => {
                    server.requests.push(request);
                    return server.respond(request);
                },
            },
        },
        [path.join(root, 'src/api/audio.ts')]: { audioApi: {} },
        ...extraOverrides,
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
    const close = async () => {
        syncService.syncEnabled = false;
        clearTimeout(syncService.syncTimeout);
        // Let the audio pass that follows every sync finish on the open database.
        await new Promise((resolve) => setTimeout(resolve, 50));
        database.close();
    };
    return { db, syncService, server, values, storage, note, editLocally, close, load, reads };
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

// Audio another device replaced (re-recorded, or a deleted recording whose
// next one took its place). The server raises server_seq but not the note
// version, and E2EE notes carry no hash: the size tells the recordings apart.
function audioApp() {
    const files = new Map();
    const deleted = [];
    const downloads = [];
    const fsCalls = [];
    let nextFile = 0;
    const blob = { base64: Buffer.alloc(200, 7).toString('base64') };
    const audio = {
        AudioService: {
            readAudioBase64: async (uri) => {
                if (!files.has(uri)) throw new Error('ENOENT ' + uri);
                return files.get(uri);
            },
            writeAudioBase64: async (base64) => {
                const uri = `file:///audio/dl_${++nextFile}.m4a`;
                files.set(uri, base64);
                return uri;
            },
            deleteAudioFile: async (uri) => { deleted.push(uri); files.delete(uri); },
        },
    };
    const target = { url: 'https://qa.invalid/b', enc_scheme: 'e2ee', enc_epoch: 1, size_bytes: 232, sha256: null, duration: 9 };
    const audioApi = {
        getDownloadUrl: async (id) => { downloads.push(id); if (blob.before) await blob.before(); return { ...target }; },
        getUploadUrl: async () => { throw new Error('nothing may be uploaded in these tests'); },
        commit: async () => { throw new Error('nothing may be committed in these tests'); },
    };
    const fileSystem = {
        cacheDirectory: 'file:///cache/',
        downloadAsync: async (...args) => { fsCalls.push(args); return { status: 200 }; },
        readAsStringAsync: async () => 'ciphertext',
        deleteAsync: async () => {},
    };
    const a = app({
        [path.join(root, 'src/services/AudioService.ts')]: audio,
        [path.join(root, 'src/api/audio.ts')]: { audioApi },
        'expo-file-system/legacy': fileSystem,
    });
    // The download is E2EE: decrypting yields the 200 bytes of recording B.
    const crypto = a.load('src/crypto/encryption.ts');
    crypto.decryptAudioBase64FromSync = async () => blob.base64;
    a.load('src/crypto/e2ee.ts').hasMasterKey = () => true; // unlocked
    return { ...a, files, deleted, downloads, blob, target };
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
        assert.equal(stored.audio_sha256, null, 'no hash is kept for a file this device has not hashed');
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
        let stored = await a.note('v1');
        assert.equal(stored.audio_local_size, null);
        assert.equal(stored.audio_server_size, 200);
        await a.syncService.ensureAllRemoteAudioAvailable(USER);
        stored = await a.note('v1');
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

test('an audio removal not yet sent is not undone by the server audio', async () => {
    const a = audioApp();
    try {
        await seedSyncedCopy(a);
        const current = await a.note('v1');
        await a.db.saveNoteLocal(USER, {
            ...current, has_audio: false, audio_file_path: undefined, dirty: true, synced: 0,
            updated_at: '2026-12-18T19:05:00.000Z',
        });
        a.server.respond = async () => response({ server_changes: [replacedOnServer()] });
        await a.syncService.syncNow('auto', false, false);
        const stored = await a.note('v1');
        assert.ok(!stored.has_audio, 'the removal still goes up');
        assert.ok(!stored.audio_file_path);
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
