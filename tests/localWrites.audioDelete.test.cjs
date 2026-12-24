// Deleting a recording on the server by its id: the production useNotes hook,
// SyncService, DatabaseService and api modules on real SQLite, against a fake
// server that has DELETE …/audio/object (as gateway 933ac8f) or predates it.
// Host tests, NOT Android/UI tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

/** `ids: false`: the server before the deletion by id (no field, no route). */
function fakeServer({ ids = true } = {}) {
    const notes = new Map();
    const uploads = new Map();
    const server = {
        ids, notes, deletes: [], pushes: [], fail: null, failSync: null, deletedBlobs: [],
        seq: 0, made: 0,
    };
    const answer = (status, detail) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: typeof detail === 'object' && detail?.raw ? detail.raw : { detail } } });
    const view = (n) => ({
        id: n.id, title: n.title, content_ciphertext: n.content, transcription_ciphertext: null, deleted: n.deleted,
        version: n.version, updated_at: n.updated_at, server_seq: n.seq, has_audio: n.has_audio, audio_duration: n.duration ?? null,
        audio_available: !!n.blob, audio_size_bytes: n.blob?.bytes.length ?? null, audio_sha256: null, audio_enc_scheme: n.blob ? 'none' : null,
        ...(server.ids ? { audio_object_id: n.blob?.id ?? null } : {}),
    });
    const drop = (n) => { if (n.blob) server.deletedBlobs.push(n.blob.bytes); n.blob = null; };
    const commit = (n, bytes, duration) => {
        drop(n);
        n.blob = { bytes, id: `object-${++server.made}` };
        Object.assign(n, { has_audio: true, duration: duration ?? n.duration, seq: ++server.seq });
        return n.blob.id;
    };
    server.commitFromElsewhere = (id, bytes, duration = 9) => commit(notes.get(id), bytes, duration);
    server.blob = (id) => notes.get(id)?.blob?.bytes ?? null;
    server.client = {
        post: async (url, body) => {
            if (url === '/sync/notes') {
                if (server.failSync) throw server.failSync;
                const updated = [];
                const conflicts = [];
                for (const change of body.changes) {
                    server.pushes.push({ ...change });
                    let n = notes.get(change.id);
                    if (n && change.client_updated_at < n.updated_at) {
                        conflicts.push({ id: change.id, error: 'stale_timestamp', server_updated_at: n.updated_at });
                        continue;
                    }
                    if (n && change.base_version !== n.version) {
                        conflicts.push({ id: change.id, error: 'version_conflict', server_version: n.version });
                        continue;
                    }
                    if (!n) notes.set(change.id, n = { id: change.id, version: 0, blob: null });
                    Object.assign(n, {
                        title: change.title, content: change.content_ciphertext, deleted: change.deleted, version: n.version + 1,
                        updated_at: change.client_updated_at, has_audio: !change.deleted && change.has_audio, duration: change.audio_duration, seq: ++server.seq,
                    });
                    if (change.deleted || !change.has_audio) drop(n);
                    updated.push(view(n));
                }
                return { data: {
                    updated, conflicts, server_changes: [...notes.values()].filter((n) => n.seq > (body.since_seq ?? 0)).map(view),
                    improvement_updates: [], improvement_changes: [], improvement_conflicts: [],
                    next_cursor: server.seq, enc_mode: 'off', key_epoch: 0, vault_generation: 0,
                } };
            }
            const [, id, what] = /^\/sync\/notes\/([^/]+)\/audio\/(.+)$/.exec(url);
            const n = notes.get(id);
            if (!n || n.deleted) throw answer(404, 'Note not found');
            if (what === 'upload-url') {
                const upload = `upload-${++server.made}`;
                return { data: { url: `put:${upload}`, headers: {}, upload_id: upload, max_size_bytes: 1e6, required_enc_scheme: 'none', key_epoch: 0, vault_generation: 0 } };
            }
            commit(n, uploads.get(`put:${body.upload_id}`), body.duration);
            return { data: view(n) };
        },
        get: async (url) => {
            const n = notes.get(/^\/sync\/notes\/([^/]+)\/audio\/download-url$/.exec(url)[1]);
            if (!n?.blob) throw answer(404, 'Note has no synced audio');
            const v = view(n);
            return { data: {
                url: `get:${n.id}`, enc_scheme: 'none', size_bytes: v.audio_size_bytes, sha256: null, duration: n.duration,
                ...(server.ids ? { audio_object_id: v.audio_object_id } : {}),
            } };
        },
        delete: async (url, { params }) => {
            const [, id] = /^\/sync\/notes\/([^/]+)\/audio\/object$/.exec(url);
            server.deletes.push(params.if_object);
            if (server.fail === 'lost answer') { server.fail = null; await server.client.delete(url, { params }); throw timeout(); }
            if (server.fail) throw server.fail;
            if (!server.ids) throw answer(404, 'Not Found');
            const n = notes.get(id);
            if (!n || n.deleted) throw answer(404, 'Note not found');
            if (!n.blob) return { data: view(n) };
            if (n.blob.id !== params.if_object) throw answer(409, { error: 'audio_object_mismatch', audio_object_id: n.blob.id });
            drop(n);
            n.seq = ++server.seq;
            return { data: view(n) };
        },
    };
    const timeout = () => Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED', request: {} });
    Object.assign(server, { answer, timeout, uploads });
    return server;
}

const open = new Set();
function device(server, { disk, files = new Map() } = {}) {
    let stored = 0;
    const AudioService = {
        deleteAudioFile: async (file) => { files.delete(file); },
        getFileSize: async (file) => (files.has(file) ? files.get(file).length : file.includes('audioup_') ? 1 : 0),
        storedAudioPlainSize: async (file) => files.get(file)?.length ?? null,
        syncUploadBytes: async () => null,
        canStoreAudio: async () => true,
        sweepAudioTransferLeftovers: async () => 0,
        prepareAudioUpload: async (file, temp) => {
            if (!files.has(file)) throw new Error('no such file');
            a.temp.set(temp, files.get(file));
            return { sha256: `sha:${files.get(file)}`, head: 'AAAA', size: files.get(file).length };
        },
        storeDownloadedAudio: async (temp) => {
            const file = `/audio/downloaded-${files.size}-${++stored}-${Math.random()}.m4a`;
            files.set(file, a.temp.get(temp));
            return { filePath: file, sha256: `sha:${a.temp.get(temp)}`, size: a.temp.get(temp).length };
        },
    };
    const a = phone({
        disk,
        extra: {
            'services/AudioService.ts': { AudioService },
            'api/notes.ts': null,
            'api/audio.ts': null,
            'api/client.ts': { default: server.client, __esModule: true },
            'services/audioTransfer.ts': {
                AudioTransferError: class extends Error {},
                cancelAudioTransfers: () => {},
                uploadAudio: async (url, temp) => { await a.duringUpload?.(); server.uploads.set(url, a.temp.get(temp)); return { status: 200 }; },
                downloadAudio: async (url, temp) => { a.downloads += 1; a.temp.set(temp, server.blob(url.slice(4))); return { status: 200 }; },
            },
            'expo-file-system/legacy': { cacheDirectory: '/cache/', deleteAsync: async () => {} },
        },
    });
    Object.assign(a, { temp: new Map(), files, downloads: 0 });
    Object.assign(a.syncService, { currentUserId: USER, isAuthenticated: true, syncEnabled: true });
    a.sync = async () => {
        await a.syncService.syncNow('auto');
        await new Promise((resolve) => setTimeout(resolve, 2));
        while (a.syncService.audioSyncInProgress) await new Promise((resolve) => setTimeout(resolve, 2));
        await a.notes.fetchNotes(); // the list reloads after a sync (an effect, not run here)
    };
    /** The pauses after a failure are over. */
    a.later = () => a.syncService.resetAudioRetries();
    a.state = (id) => a.row('SELECT * FROM notes WHERE id = ?', id);
    a.record = async (noteId, file, bytes, duration = 5) => {
        files.set(file, bytes);
        await a.db.saveVoiceRecordingLocal(USER, { id: `rec:${file}`, note_id: noteId, file_path: file, duration, created_at: new Date().toISOString() });
    };
    a.voiceNote = async (bytes = 'first') => {
        const file = `/audio/${bytes}.m4a`;
        files.set(file, bytes);
        const note = await a.notes.createNote({ title: 'Voice', content: 'words', audio: { filePath: file, duration: 5 } });
        await a.record(note.id, file, bytes);
        await a.sync();
        assert.equal(server.blob(note.id), bytes);
        return { id: note.id, file };
    };
    /** The database steps of NoteEditScreen.deleteRecordingNow, in its order (`until`: killed there). */
    a.deleteRecording = async (noteId, file, { until } = {}) => {
        const { noteAudioAfterRecordingDeleted } = a.load('src/utils/noteAudioLink.ts');
        await a.db.queueNoteAudioDelete?.(USER, noteId, file);
        await a.db.deleteVoiceRecordingLocal(USER, `rec:${file}`);
        files.delete(file);
        if (until === 'file') return;
        const left = await a.db.getVoiceRecordingsLocal(USER, noteId);
        const next = noteAudioAfterRecordingDeleted(await a.db.getNoteById(USER, noteId), file, left);
        if (next) await a.notes.updateNote(noteId, next);
    };
    a.stop = () => {
        a.syncService.resetAudioRetries();
        clearTimeout(a.syncService.syncTimeout);
        a.syncService.syncEnabled = false;
    };
    open.add(a);
    return a;
}
const relaunch = (a, server) => { a.stop(); return device(server, { disk: a.disk, files: a.files }); };
test.afterEach(() => { for (const a of open) a.stop(); open.clear(); });

test('the only recording deleted: gone from the server by its id, then from the other phone', async () => {
    const server = fakeServer();
    const a = device(server);
    const b = device(server);
    const { id, file } = await a.voiceNote();
    await b.sync();
    assert.equal(b.files.get(b.state(id).audio_file_path), 'first');
    const object = server.notes.get(id).blob.id;
    await a.deleteRecording(id, file);
    await a.sync();
    assert.deepEqual(server.deletes, [object]);
    assert.equal(server.blob(id), null);
    assert.equal(server.notes.get(id).has_audio, false);
    await b.sync();
    assert.equal(!!b.state(id).has_audio, false);
    assert.equal(b.files.size, 0);
    // Nothing left to repeat.
    await a.sync();
    assert.equal(server.deletes.length, 1);
    assert.equal(a.state(id).audio_delete_object_id, null);
    assert.equal(a.state(id).dirty, 0);
    assert.equal(a.downloads, 0);
});

test('another phone recorded anew meanwhile: its recording survives the deletion of the old one', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    server.commitFromElsewhere(id, 'newer one', 11);
    await a.deleteRecording(id, file);
    await a.sync();
    assert.equal(server.blob(id), 'newer one');
    assert.deepEqual(server.deletedBlobs, ['first'], 'only what that commit replaced');
    assert.equal(server.notes.get(id).has_audio, true);
    await a.sync();
    const state = a.state(id);
    assert.equal(a.files.get(state.audio_file_path), 'newer one', 'and arrives here');
    assert.equal(state.audio_duration, 11);
    assert.equal(state.audio_delete_object_id, null);
    assert.equal(server.deletes.length, 1, 'never repeated with the new id');
});

test('a newer recording this phone knows of, not yet downloaded: the deletion still names the old one', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    const old = server.notes.get(id).blob.id;
    server.commitFromElsewhere(id, 'newer one');
    // The pull reports it; the audio pass has not run.
    a.syncService.audioSyncInProgress = true;
    await a.syncService.syncNow('auto');
    a.syncService.audioSyncInProgress = false;
    await a.deleteRecording(id, file);
    await a.sync();
    assert.deepEqual(server.deletes, [old]);
    assert.equal(server.blob(id), 'newer one');
});

test('the main recording deleted while another remains: the other takes its place', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    await a.record(id, '/audio/second.m4a', 'second!');
    await a.deleteRecording(id, file);
    await a.sync();
    assert.equal(server.blob(id), 'second!');
    assert.equal(a.state(id).audio_object_id, server.notes.get(id).blob.id);
    assert.equal(a.state(id).audio_delete_object_id, null);
});

test('the remaining recording does not replace another phone\'s newer one, and stays in the note', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    await a.record(id, '/audio/second.m4a', 'second!');
    server.commitFromElsewhere(id, 'newer one');
    await a.deleteRecording(id, file);
    await a.sync();
    await a.sync();
    assert.equal(server.blob(id), 'newer one');
    assert.equal(a.files.get('/audio/second.m4a'), 'second!');
    assert.equal(a.files.get(a.state(id).audio_file_path), 'newer one');
    assert.equal((await a.db.getVoiceRecordingsLocal(USER, id)).length, 1);
});

for (const [name, failure] of Object.entries({
    'a timeout': (s) => s.timeout(),
    'a 503': (s) => s.answer(503, { error: 'audio_storage_unavailable' }),
    'a 500': (s) => s.answer(500, 'Internal Server Error'),
    'a 423': (s) => s.answer(423, { error: 'encryption_transition_in_progress' }),
    'a proxy\'s 404': (s) => s.answer(404, { raw: '<html>404</html>' }),
    'an empty 404': (s) => s.answer(404, undefined),
    'an unknown 409': (s) => s.answer(409, { error: 'something_new' }),
})) {
    test(`${name} is no answer: nothing is deleted, the text goes, the same id is sent after a restart`, async () => {
        const server = fakeServer();
        let a = device(server);
        const { id, file } = await a.voiceNote();
        const object = server.notes.get(id).blob.id;
        server.fail = failure(server);
        await a.deleteRecording(id, file);
        await a.notes.updateNote(id, { content: 'edited text' });
        await a.sync();
        assert.equal(server.blob(id), 'first');
        assert.equal(server.notes.get(id).content, 'edited text');
        assert.equal(a.state(id).audio_delete_object_id, object);
        // Not sent again at once, and the recording is not brought back.
        await a.sync();
        assert.equal(server.deletes.length, 1);
        assert.equal(a.downloads, 0);
        assert.equal(!!a.state(id).has_audio, false);

        a = relaunch(a, server);
        server.fail = null;
        await a.sync();
        assert.deepEqual(server.deletes, [object, object]);
        assert.equal(server.blob(id), null);
        assert.equal(server.notes.get(id).has_audio, false, 'the other phones learn that there is no audio');
        assert.equal(a.state(id).dirty, 0);
        assert.equal(a.downloads, 0);
    });
}

test('while the deletion waits, another phone\'s new recording is not dropped by the push', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    server.commitFromElsewhere(id, 'newer one');
    server.fail = server.answer(503, { error: 'audio_storage_unavailable' });
    await a.deleteRecording(id, file);
    await a.sync();
    assert.equal(server.blob(id), 'newer one');
    server.fail = null;
    a.later();
    await a.sync();
    await a.sync();
    assert.equal(server.blob(id), 'newer one');
    assert.equal(a.files.get(a.state(id).audio_file_path), 'newer one');
});

test('the answer lost after the server deleted it: the repeat is harmless', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    server.fail = 'lost answer';
    await a.deleteRecording(id, file);
    await a.sync();
    assert.equal(!!a.state(id).has_audio, false);
    a.later();
    await a.sync();
    assert.equal(server.notes.get(id).has_audio, false);
    assert.equal(a.state(id).audio_delete_object_id, null);
    assert.deepEqual(server.deletedBlobs, ['first']);
});

test('offline, then the app is killed: the deletion goes after the restart', async () => {
    const server = fakeServer();
    let a = device(server);
    const { id, file } = await a.voiceNote();
    server.fail = server.timeout();
    server.failSync = server.timeout();
    await a.deleteRecording(id, file);
    await a.sync();
    a = relaunch(a, server);
    server.fail = null;
    server.failSync = null;
    await a.sync();
    assert.equal(server.blob(id), null);
    assert.equal(server.notes.get(id).has_audio, false);
});

test('killed right after the file went, before the note was saved: the server copy still goes', async () => {
    const server = fakeServer();
    let a = device(server);
    const { id, file } = await a.voiceNote();
    await a.deleteRecording(id, file, { until: 'file' });
    a = relaunch(a, server);
    await a.sync();
    assert.equal(server.blob(id), null);
    assert.equal(a.downloads, 0);
});

test('killed in the middle of a deletion of a recording another phone had replaced: that one arrives', async () => {
    const server = fakeServer();
    let a = device(server);
    const { id, file } = await a.voiceNote();
    server.commitFromElsewhere(id, 'newer one');
    await a.deleteRecording(id, file, { until: 'file' });
    a = relaunch(a, server);
    await a.sync();
    await a.sync();
    assert.equal(server.blob(id), 'newer one');
    assert.equal(a.files.get(a.state(id).audio_file_path), 'newer one');
});

test('deleted while it was going up: the server does not keep it', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    await a.deleteRecording(id, file);
    await a.sync();
    await a.record(id, '/audio/again.m4a', 'again');
    await a.notes.updateNote(id, { has_audio: true, audio_file_path: '/audio/again.m4a', audio_duration: 3 });
// The deletion, and the text saying "no audio", go before the upload ends.
    a.duringUpload = async () => {
        a.duringUpload = null;
        await a.notes.fetchNotes();
        await a.deleteRecording(id, '/audio/again.m4a');
        await a.syncService.syncNow('auto');
        assert.equal(server.pushes.at(-1).has_audio, false);
        assert.equal(server.notes.get(id).has_audio, false);
    };
    await a.sync();
    a.later();
    await a.sync();
    assert.equal(server.blob(id), null);
    assert.equal(server.notes.get(id).has_audio, false);
    assert.equal(a.downloads, 0);
});

test('a server without ids: exactly the old requests, and no queue', async () => {
    const server = fakeServer({ ids: false });
    const a = device(server);
    const b = device(server);
    const { id, file } = await a.voiceNote();
    await b.sync();
    await a.deleteRecording(id, file);
    assert.equal(a.state(id).audio_remote, 1, 'as before');
    await a.sync();
    assert.deepEqual(server.deletes, []);
    assert.equal(server.pushes.at(-1).has_audio, false);
    assert.equal(server.blob(id), null);
    await b.sync();
    assert.equal(!!b.state(id).has_audio, false);
});

test('the server rolled back to one without the route: one question per run, then the old way', async () => {
    const server = fakeServer();
    const a = device(server);
    const first = await a.voiceNote('first');
    const second = await a.voiceNote('other');
    // Deleted while the server had no storage: the texts went, the deletions wait.
    server.fail = server.answer(503, { error: 'audio_storage_unavailable' });
    await a.deleteRecording(first.id, first.file);
    await a.deleteRecording(second.id, second.file);
    await a.sync();
    assert.equal(a.state(first.id).dirty, 0);
    server.fail = null;
    server.ids = false;
    server.deletes = [];
    a.later();
    await a.sync();
    await a.sync();
    await a.sync();
    assert.equal(server.deletes.length, 1);
    for (const { id } of [first, second]) {
        assert.equal(server.blob(id), null);
        assert.equal(server.notes.get(id).has_audio, false);
        assert.equal(a.state(id).audio_delete_object_id, null);
        assert.equal(a.state(id).dirty, 0);
    }
});

test('a recording made before the server had ids learns its id from a pull, a replaced one does not', async () => {
    const server = fakeServer({ ids: false });
    const a = device(server);
    const same = await a.voiceNote('first');
    const replaced = await a.voiceNote('other');
    server.ids = true;
    server.notes.get(same.id).seq = ++server.seq;
    server.commitFromElsewhere(replaced.id, 'a longer one');
    a.syncService.audioSyncInProgress = true;
    await a.syncService.syncNow('auto');
    a.syncService.audioSyncInProgress = false;
    assert.equal(a.state(same.id).audio_object_id, server.notes.get(same.id).blob.id);
    assert.equal(a.state(replaced.id).audio_object_id, null);
});

test('the trash: a restored note has its sound again, here and on the server', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id } = await a.voiceNote();
    await a.notes.deleteNote(id);
    await a.sync();
    assert.equal(server.blob(id), null);
    const restored = await a.notes.restoreFromTrash(id);
    await a.sync();
    assert.equal(a.files.get(a.state(restored).audio_file_path), 'first');
    assert.equal(server.blob(restored), 'first');
    assert.equal(server.deletes.length, 0);
});

test('the trash: the sound from another phone comes back beside a recording made here', async () => {
    const server = fakeServer();
    const a = device(server);
    const b = device(server);
    const { id } = await a.voiceNote();
    await b.sync();
    await b.record(id, '/audio/mine.m4a', 'mine');
    await b.notes.deleteNote(id);
    await b.sync();
    const restored = await b.notes.restoreFromTrash(id);
    await b.sync();
    assert.equal(b.files.get(b.state(restored).audio_file_path), 'first');
    assert.equal(server.blob(restored), 'first');
    assert.deepEqual((await b.db.getVoiceRecordingsLocal(USER, restored)).map((r) => b.files.get(r.file_path)), ['mine']);
});

test('an existing database gets the two columns without a pass over its notes, once', async () => {
    const server = fakeServer({ ids: false });
    let a = device(server);
    const { id } = await a.voiceNote();
    const database = a.disk.database;
    for (const column of ['audio_object_id', 'audio_delete_object_id']) database.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
    const before = a.state(id);
    a = relaunch(a, server);
    await a.db.getNoteAudioMark(USER, id);
    const about = a.statements.filter((sql) => /audio_(delete_)?object_id/.test(sql));
    assert.equal(about.length, 2);
    about.forEach((sql) => assert.match(sql, /^ALTER TABLE notes ADD COLUMN \w+ TEXT;$/));
    assert.ok(!a.statements.some((sql) => /^\s*UPDATE notes/.test(sql)));
    assert.deepEqual({ ...a.state(id) }, { ...before, audio_object_id: null, audio_delete_object_id: null });
    a = relaunch(a, server);
    await a.db.getNoteAudioMark(USER, id);
    assert.ok(!a.statements.some((sql) => /ALTER TABLE/.test(sql)));
});

test('what each answer means', () => {
    const { outcomeOfDeleteAnswer, outcomeOfDeleteError, audioObjectIdFrom } = phoneModule('src/utils/audioObjectDelete.ts');
    const of = (status, detail) => outcomeOfDeleteError({ response: { status, data: { detail } } });
    assert.equal(outcomeOfDeleteAnswer({ audio_available: false, audio_object_id: null }), 'deleted');
    for (const body of ['<html>', null, {}, { audio_available: true, audio_object_id: 'x' }]) assert.equal(outcomeOfDeleteAnswer(body), 'later');
    assert.equal(of(409, { error: 'audio_object_mismatch' }), 'replaced');
    assert.equal(of(409, { error: 'vault_generation_mismatch' }), 'obsolete');
    assert.equal(of(404, 'Note not found'), 'obsolete');
    assert.equal(of(404, 'Not Found'), 'unsupported');
    assert.equal(of(405, 'Method Not Allowed'), 'unsupported');
    for (const status of [401, 408, 423, 429, 500, 502, 503, 504]) assert.equal(of(status, 'x'), 'later');
    assert.equal(outcomeOfDeleteError(new Error('Network Error')), 'later');
    assert.equal(audioObjectIdFrom('a'.repeat(32)), 'a'.repeat(32));
    for (const value of [undefined, null, '', ' ', 'a'.repeat(65), 5]) assert.equal(audioObjectIdFrom(value), null);
});
const phoneModule = (file) => phone().load(file);

test('the editor queues the deletion before the recording and its file go', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    const body = source.slice(source.indexOf('const deleteRecordingNow'));
    const at = (text) => { const i = body.indexOf(text); assert.ok(i > 0, text); return i; };
    assert.ok(at('await queueNoteAudioDelete(userId, localNoteId, path)') < at('await deleteVoiceRecordingLocal(userId, id)'));
    assert.ok(at('await deleteVoiceRecordingLocal(userId, id)') < at('await AudioService.deleteAudioFile(path)'));
});
