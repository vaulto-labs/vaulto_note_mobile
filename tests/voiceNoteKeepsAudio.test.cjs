// Host integration tests, NOT Android/UI tests. The production useNotes hook,
// SyncService and DatabaseService run against real SQLite; React, the server and
// the native modules are stubs. A voice note recorded on another phone has no
// voice_recordings row here: editing it must never send has_audio=false (the
// server then deletes its audio on every device), while deleting a recording must.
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

// Compiled once for all the phones below: that is most of what a test costs.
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

function phone() {
    const cache = new Map();
    const secrets = new Map();
    const values = new Map();
    const database = new DatabaseSync(':memory:');
    const sqlite = {
        runAsync: async (sql, params = []) => database.prepare(sql).run(...params),
        getAllAsync: async (sql, params = []) => database.prepare(sql).all(...params),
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
    const server = { requests: [], respond: async () => reply({}) };
    const src = (file) => path.join(root, 'src', file);
    const overrides = {
        react: {
            useRef: (current) => ({ current }),
            useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
            useCallback: (fn) => fn,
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
        [src('services/AudioService.ts')]: { AudioService: { deleteAudioFile: async () => {}, getFileSize: async () => 1, sweepAudioTransferLeftovers: async () => 0, canStoreAudio: async () => true } },
        [src('api/notes.ts')]: {
            notesApi: { sync: async (request) => { server.requests.push(request); return server.respond(request); } },
        },
        [src('api/audio.ts')]: { audioApi: { getDownloadUrl: async () => { throw new Error('Network request failed'); } } },
        [src('hooks/useAuth.ts')]: { useAuth: () => ({ userId: USER, isAuthenticated: true }) },
        [src('hooks/useAuth.tsx')]: { useAuth: () => ({ userId: USER, isAuthenticated: true }) },
        [src('services/notifications.ts')]: { reconcileReminders: async () => {}, restoreNoteReminders: async () => {}, forgetNoteReminders: async () => {} },
        [src('services/noteActivity.ts')]: { noteWritten: () => {} },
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
                    if (overrides[base + suffix]) return overrides[base + suffix];
                    if (fs.existsSync(base + suffix)) return load(base + suffix);
                }
            }
            return localRequire(request);
        };
        vm.runInThisContext(`(function(require, module, exports) { ${compiled(resolved)}\n})`, { filename: resolved })(requireApp, module, module.exports);
        return module.exports;
    }
    const db = load('src/services/DatabaseService.ts');
    const { syncService } = load('src/services/SyncService.ts');
    Object.assign(syncService, { currentUserId: USER, isAuthenticated: true, syncEnabled: true, lastSyncSeq: 10 });
    syncService.scheduleAutoSync = () => {};
    const notes = load('src/hooks/useNotes.ts').useNotes();
    const stored = (id) => database.prepare('SELECT * FROM notes WHERE id = ?').get(id);
    /** One pass; the has_audio it sent for the note (undefined: the note was not sent). */
    const push = async (id, respond) => {
        if (respond) server.respond = respond;
        const before = server.requests.length;
        await syncService.syncNow('auto');
        return server.requests.slice(before).flatMap((r) => r.changes).find((c) => c.id === id)?.has_audio;
    };
    const close = async () => {
        syncService.syncEnabled = false;
        clearTimeout(syncService.syncTimeout);
        await new Promise((resolve) => setTimeout(resolve, 50));
        database.close();
    };
    return { db, notes, server, stored, push, close };
}

const reply = (extra) => ({
    updated: [], server_changes: [], conflicts: [],
    improvement_updates: [], improvement_changes: [], improvement_conflicts: [],
    next_cursor: 20, enc_mode: 'off', key_epoch: 0, vault_generation: 0,
    ...extra,
});
const serverNote = (version, content, extra = {}) => ({
    id: 'v', version, content_ciphertext: content, title: '', deleted: false,
    updated_at: '2026-12-18T20:00:00.000Z', server_seq: 15, ...extra,
});
const withAudio = { has_audio: true, audio_available: true, audio_duration: 7, audio_sha256: 'abc' };
const local = (extra) => ({ id: 'v', title: '', content: 'Text', version: 1, updated_at: '2026-12-18T19:00:00.000Z', synced: 1, dirty: false, ...extra });
const phoneTest = (name, run) => test(name, async () => {
    const p = phone();
    try { await run(p); } finally { await p.close(); }
});

phoneTest('editing a voice note from another phone keeps has_audio, its audio downloaded or not', async (p) => {
    for (const available of [true, false]) {
        await p.push('v', async () => reply({ server_changes: [serverNote(available ? 2 : 4, 'Voice', { ...withAudio, audio_available: available })] }));
        assert.equal(await p.db.noteHasVoiceRecordings(USER, 'v'), false, 'no recording row on this phone');
        await p.notes.updateNote('v', { title: 'Edited', content: `Voice, edited ${available}` });
        const base = p.stored('v').version;
        assert.equal(await p.push('v', async () => reply({ updated: [serverNote(base + 1, 'Voice, edited', withAudio)] })), true);
    }
});

phoneTest('a save built on a copy read before the sync brought the audio keeps the audio', async (p) => {
    await p.db.saveNoteLocal(USER, local());
    await p.notes.fetchNotes();
    // Another phone recorded into the note; the list in memory is not read again yet.
    await p.db.saveNoteLocal(USER, local({ version: 2, has_audio: true, audio_remote: 1 }));
    assert.equal(p.notes.getAllNotes().find((n) => n.id === 'v').has_audio, false);
    await p.notes.updateNote('v', { content: 'Text, typed on' });
    assert.equal(p.stored('v').has_audio, 1);
    assert.equal(await p.push('v'), true);
});

phoneTest('a voice note without text is not deleted as empty', async (p) => {
    await p.db.saveNoteLocal(USER, local({ content: '', has_audio: true }));
    await p.notes.updateNote('v', { title: '', content: '' });
    assert.equal(p.stored('v').deleted, 0);
    assert.equal(p.stored('v').has_audio, 1);
});

phoneTest('a plain note never gets has_audio, and an emptied one is still deleted', async (p) => {
    await p.db.saveNoteLocal(USER, local());
    await p.notes.updateNote('v', { content: 'More text' });
    assert.equal(await p.push('v', async () => reply({ updated: [serverNote(2, 'More text', { has_audio: false, audio_available: false })] })), false);
    await p.notes.updateNote('v', { title: '', content: '' });
    assert.equal(p.stored('v').deleted, 1);
});

phoneTest('deleting the only recording reaches the server, also through a stale save and a conflict', async (p) => {
    await p.db.saveNoteLocal(USER, local({ has_audio: true, audio_file_path: 'file:///a.enc', audio_remote: 1, audio_synced: 1 }));
    await p.notes.fetchNotes();
    // What the editor writes when the last recording is deleted, and an autosave
    // queued with it: the list in memory still says the note has audio.
    await Promise.all([
        p.notes.updateNote('v', { has_audio: false, audio_file_path: '', audio_duration: 0 }),
        p.notes.updateNote('v', { content: 'Text left' }),
    ]);
    assert.equal(p.stored('v').has_audio, 0);
    // The other phone edited the text meanwhile: the retry still deletes the audio.
    assert.equal(await p.push('v', async () => reply({
        updated: [serverNote(3, 'Their text', withAudio)],
        conflicts: [{ id: 'v', error: 'version_conflict', server_version: 3 }],
    })), false);
    assert.equal(await p.push('v', async () => reply({ updated: [serverNote(4, 'Text left', { has_audio: false, audio_available: false })] })), false);
});

phoneTest('an edit that lost to a version with new audio does not delete that audio on its retry', async (p) => {
    await p.db.saveNoteLocal(USER, local({ content: 'Offline edit', synced: 0, dirty: true }));
    const conflict = async () => reply({
        updated: [serverNote(3, 'Text', withAudio)],
        conflicts: [{ id: 'v', error: 'version_conflict', server_version: 3 }],
    });
    assert.equal(await p.push('v', conflict), false, 'the first push cannot know, and the server refuses it');
    assert.equal(p.stored('v').audio_remote, 1, 'the audio will be downloaded');
    assert.equal(await p.push('v', async () => reply({ updated: [serverNote(4, 'Offline edit', withAudio)] })), true);
});

// Where the conflict retry meets the audio columns (audio_sha256 is always the
// hash of the file on this phone, audio_server_size what the server holds).
phoneTest('audio found in a conflict: its plaintext size is recorded, the server hash is not', async (p) => {
    for (const [scheme, bytes] of [['none', 500], ['e2ee', 532], [undefined, undefined]]) {
        await p.db.saveNoteLocal(USER, local({ content: 'Offline edit', synced: 0, dirty: true }));
        await p.db.setNoteAudioSyncState(USER, 'v', { audio_file_path: null, audio_remote: 0, has_audio: false, audio_server_size: null });
        await p.push('v', async () => reply({
            updated: [serverNote(3, 'Text', { ...withAudio, audio_size_bytes: bytes, audio_enc_scheme: scheme })],
            conflicts: [{ id: 'v', error: 'version_conflict', server_version: 3 }],
        }));
        const row = p.stored('v');
        assert.deepEqual(
            [row.has_audio, row.audio_remote, row.audio_synced, row.audio_duration, row.audio_sha256, row.audio_local_size, row.audio_server_size],
            [1, 1, 0, 7, null, null, bytes ? 500 : null],
        );
    }
});

// The audio pass writes the row beside the editor and reloads the list only at its end.
phoneTest('a text save from an older copy keeps the audio file and upload state stored meanwhile', async (p) => {
    const audioOf = (row) => [row.audio_file_path, row.audio_duration, row.audio_synced, row.audio_remote, row.audio_sha256, row.audio_local_size];
    await p.db.saveNoteLocal(USER, local({ has_audio: true, audio_file_path: 'file:///a.enc', audio_duration: 4 }));
    await p.notes.fetchNotes();
    await p.db.setNoteAudioSyncState(USER, 'v', { audio_synced: 1, audio_remote: 1, audio_sha256: 'hash-a', audio_local_size: 100, audio_server_size: 100 });
    await p.notes.updateNote('v', { content: 'Typed after the upload' });
    assert.deepEqual(audioOf(p.stored('v')), ['file:///a.enc', 4, 1, 1, 'hash-a', 100], 'not marked for upload again');
    // Another phone's recording took its place; the old file is gone.
    await p.notes.fetchNotes();
    await p.db.setNoteAudioSyncState(USER, 'v', { audio_file_path: 'file:///b.enc', audio_duration: 9, audio_sha256: 'hash-b', audio_local_size: 200, audio_server_size: 200 });
    await p.notes.updateNote('v', { content: 'Typed after the download' });
    assert.deepEqual(audioOf(p.stored('v')), ['file:///b.enc', 9, 1, 1, 'hash-b', 200]);
    assert.equal(p.stored('v').has_audio, 1);
});

phoneTest('a new recording is this phone\'s change, and what the server holds stays known', async (p) => {
    await p.db.saveNoteLocal(USER, local({ has_audio: true, audio_file_path: 'file:///a.enc' }));
    await p.notes.fetchNotes();
    await p.db.setNoteAudioSyncState(USER, 'v', { audio_synced: 1, audio_remote: 1, audio_sha256: 'hash-a', audio_local_size: 100, audio_server_size: 100 });
    await p.notes.updateNote('v', { audio: { filePath: 'file:///c.enc', duration: 3 } });
    const row = p.stored('v');
    assert.deepEqual([row.audio_file_path, row.audio_synced, row.audio_remote, row.audio_sha256, row.audio_local_size], ['file:///c.enc', 0, 1, null, null]);
    await p.notes.updateNote('v', { has_audio: false, audio_file_path: '', audio_duration: 0 });
    assert.deepEqual([p.stored('v').audio_file_path, p.stored('v').has_audio, p.stored('v').audio_remote], [null, 0, 1], 'the removal is known to be of server audio');
});

test('the editor save never says "no audio": only deleting a recording does', () => {
    const screen = fs.readFileSync(path.join(root, 'src/screens/NoteEditScreen.tsx'), 'utf8');
    const from = screen.indexOf('const saveNote = useCallback(async');
    const save = screen.slice(from, screen.indexOf('const handleDrawingAutosave', from));
    assert.ok(from > 0 && save.length > 1000);
    assert.doesNotMatch(save, /has_audio:(?!\s*true\b)/);
    assert.equal(save.match(/\.\.\.savedAudioMark,/g)?.length, 2);
    // The stored mark also keeps a voice note without text from the empty-note
    // deletion, read from the database: the screen's list may be narrowed by a search.
    const mark = save.indexOf('getNoteAudioMark(userId, noteId)');
    assert.ok(mark > 0 && mark < save.indexOf('await deleteNote(noteId, holdsOnlyWhatIsOpen)'));
    assert.equal(screen.match(/has_audio: false/g).length, 1);
});
