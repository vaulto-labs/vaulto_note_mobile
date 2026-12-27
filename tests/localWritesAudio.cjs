// Shared by the localWrites tests about audio: phones made of the production
// useNotes hook, SyncService, DatabaseService and api modules on real SQLite,
// against a fake server that has DELETE …/audio/object (as gateway 933ac8f) or
// predates it. Host tests, NOT Android/UI tests.
const assert = require('node:assert/strict');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

/** `ids: false`: the server before the deletion by id (no field, no route). */
function fakeServer({ ids = true } = {}) {
    const notes = new Map();
    const uploads = new Map();
    const server = {
        ids, notes, deletes: [], pushes: [], fail: null, failSync: null, deletedBlobs: [],
        seq: 0, made: 0, hash: null, // (bytes) => the checksum reported (none: as with E2EE)
    };
    const answer = (status, detail) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: typeof detail === 'object' && detail?.raw ? detail.raw : { detail } } });
    const view = (n) => ({
        id: n.id, title: n.title, content_ciphertext: n.content, transcription_ciphertext: null, deleted: n.deleted,
        version: n.version, updated_at: n.updated_at, server_seq: n.seq, has_audio: n.has_audio, audio_duration: n.duration ?? null,
        audio_available: !!n.blob, audio_size_bytes: n.blob?.bytes.length ?? null, audio_sha256: n.blob && server.hash ? server.hash(n.blob.bytes) : null, audio_enc_scheme: n.blob ? 'none' : null,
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
    server.down = false; // true: no connection at all
    server.edit = (id, content) => { const n = notes.get(id); Object.assign(n, { content, version: n.version + 1, seq: ++server.seq, updated_at: new Date(Date.now() + 1000).toISOString() }); };
    server.client = {
        post: async (url, body) => {
            if (server.down) throw timeout();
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
            if (server.down) throw timeout();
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
            if (server.down) throw timeout();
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
        canStoreAudio: async () => a.canStore !== false,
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
                downloadAudio: async (url, temp) => {
                    a.downloads += 1;
                    const bytes = server.blob(url.slice(4));
                    await a.duringDownload?.();
                    a.temp.set(temp, bytes);
                    return { status: 200 };
                },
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
    /** The text sync alone: the audio pass has not run yet. */
    a.pull = async () => {
        a.syncService.audioSyncInProgress = true;
        await a.syncService.syncNow('auto');
        a.syncService.audioSyncInProgress = false;
        await a.notes.fetchNotes();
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
        if (until === 'queue') return;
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

module.exports = { phone, USER, fakeServer, device, relaunch };
