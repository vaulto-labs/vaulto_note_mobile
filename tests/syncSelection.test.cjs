// Which rows a sync pass sends, merges or counts, decided from flags alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const sel = require(path.join(__dirname, '..', '.test-build', 'syncSelection', 'syncSelection.js'));

test('a protected note without end-to-end encryption: only its deletion goes up, and only lifted protection comes in', () => {
    const note = { id: 'p', is_protected: true, version: 3, synced: 1 };
    assert.equal(sel.noteNeedsPush({ ...note, dirty: true }, false), false);
    assert.equal(sel.noteNeedsPush({ ...note, deleted: true }, false), true);
    assert.equal(sel.noteNeedsPush({ ...note, deleted: true, version: 0 }, false), false, 'the server never had it');
    assert.equal(sel.noteNeedsPush({ ...note, deleted: true, storage_scope: 'local_only' }, false), false);
    assert.equal(sel.isProtectedOnServer(note), true);
    for (const other of [{ is_protected: false }, { storage_scope: 'local_only' }, { deleted: true }, { pending_server_delete: true }, { version: 0, synced: 0 }]) {
        assert.equal(sel.isProtectedOnServer({ ...note, ...other }), false, JSON.stringify(other));
    }
    const lifted = { version: 4, is_protected: false };
    assert.equal(sel.unprotectedElsewhere(note, lifted), true);
    for (const [here, there] of [[{ dirty: true }, {}], [{ synced: 0 }, {}], [{}, { deleted: true }], [{}, { is_protected: true }], [{}, { is_protected: undefined }], [{}, { version: 3 }]]) {
        assert.equal(sel.unprotectedElsewhere({ ...note, ...here }, { ...lifted, ...there }), false);
    }
});

test('syncable: device-only never, protected only with end-to-end encryption', () => {
    assert.equal(sel.isSyncableNote({}, false), true);
    assert.equal(sel.isSyncableNote({ storage_scope: 'local_only' }, true), false);
    assert.equal(sel.isSyncableNote({ is_protected: true }, false), false);
    assert.equal(sel.isSyncableNote({ is_protected: true }, true), true);
});

test('push: edits, deletions and server deletions of device-only notes', () => {
    assert.equal(sel.noteNeedsPush({ dirty: true }, false), true);
    assert.equal(sel.noteNeedsPush({ deleted: true }, false), true);
    assert.equal(sel.noteNeedsPush({}, false), false);
    assert.equal(sel.noteNeedsPush({ dirty: true, storage_scope: 'local_only' }, false), false);
    assert.equal(sel.noteNeedsPush({ storage_scope: 'local_only', pending_server_delete: true }, false), true);
    assert.equal(sel.improvementNeedsPush({ dirty: true }, undefined, false), false, 'no parent');
    assert.equal(sel.improvementNeedsPush({ dirty: true }, { pending_server_delete: true }, false), false);
    assert.equal(sel.improvementNeedsPush({ deleted: true }, {}, false), true);
    assert.equal(sel.improvementNeedsPush({ deleted: true, synced: 0 }, {}, false), true);
    assert.equal(sel.improvementNeedsPush({ deleted: true, synced: 1 }, {}, false), false, 'the server has the deletion');
    assert.equal(sel.improvementNeedsPush({ dirty: true }, { is_protected: true }, false), false);
});

test('audio: uploads only recordings not yet stored, never of deleted notes', () => {
    const rec = { has_audio: true, audio_file_path: 'f', audio_synced: 0 };
    assert.equal(sel.audioNeedsUpload(rec, false), true);
    assert.equal(sel.audioNeedsUpload({ ...rec, audio_synced: 1 }, false), false);
    assert.equal(sel.audioNeedsUpload({ ...rec, deleted: true }, false), false);
    assert.equal(sel.audioNeedsUpload({ ...rec, audio_file_path: '' }, false), false);
    assert.equal(sel.audioTransferable({ pending_server_delete: true }, false), false);
});

test('count: notes, recordings and versions together', () => {
    const notes = [
        { id: 'a', dirty: true },
        { id: 'b', has_audio: true, audio_file_path: 'f', audio_synced: 0 },
        { id: 'c', dirty: true, has_audio: true, audio_file_path: 'f', audio_synced: 0 },
        { id: 'p', is_protected: true, dirty: true },
    ];
    const imps = [{ id: 'i1', note_id: 'a', dirty: true }, { id: 'i2', note_id: 'p', dirty: true }, { id: 'i3', note_id: 'gone', dirty: true }];
    assert.equal(sel.countUnsynced(notes, imps, false), 5);
    assert.equal(sel.countUnsynced(notes, imps, true), 7);
});

test('incoming: the local text is read only for notes that are merged', () => {
    const e = { version: 2, deleted: false, dirty: false };
    assert.equal(sel.incomingNeedsLocalCopy(undefined, { version: 1 }, false, false), false, 'new note');
    assert.equal(sel.incomingNeedsLocalCopy(e, { version: 2, deleted: false }, false, false), false, 'unchanged');
    assert.equal(sel.incomingNeedsLocalCopy(e, { version: 3, deleted: false }, false, false), true);
    assert.equal(sel.incomingNeedsLocalCopy(e, { version: 3, deleted: true }, false, false), false, 'deleted there');
    assert.equal(sel.incomingNeedsLocalCopy({ ...e, dirty: true }, { version: 2 }, false, false), false, 'newer local edit');
    assert.equal(sel.incomingNeedsLocalCopy({ ...e, dirty: true }, { version: 3 }, false, false), true, 'behind the server');
    assert.equal(sel.incomingNeedsLocalCopy({ ...e, dirty: true }, { version: 1 }, true, false), true, 'pull-only keeps the edit');
    assert.equal(sel.incomingNeedsLocalCopy({ ...e, storage_scope: 'local_only' }, { version: 3 }, false, false), false);
    assert.equal(sel.incomingNeedsLocalCopy({ ...e, pending_server_delete: true }, { version: 3 }, false, false), false);
});

test('audio the server refused for its size is not sent again nor counted, until the limit grows', () => {
    const MiB = 1024 * 1024;
    const refused = { id: 'big', has_audio: true, audio_file_path: 'f', audio_synced: 0, audio_too_large: 100 * MiB + 32 };
    assert.equal(sel.audioSyncRefused(refused, 64 * MiB), true);
    assert.equal(sel.audioNeedsUpload(refused, true, 64 * MiB), false);
    // No limit known: the mark alone holds.
    assert.equal(sel.audioNeedsUpload(refused, true), false);
    // Not counted: "Found unsynced changes, syncing…" every 30 s came from this note.
    assert.equal(sel.countUnsynced([refused, { id: 'a', dirty: true }], [], true, 64 * MiB), 1);
    // A server that now takes 128 MiB gets it on the next pass.
    assert.equal(sel.audioNeedsUpload(refused, true, 128 * MiB), true);
    assert.equal(sel.audioNeedsUpload({ ...refused, audio_too_large: 0 }, true, 64 * MiB), true);
    // The note itself still syncs its text.
    assert.equal(sel.noteNeedsPush({ ...refused, dirty: true }, true), true);
});

// Д-2 review: a recording the server refused is not "unsynced", but only this
// phone has it, so sign-out (delete this device's data) must still warn.
test('countAudioKeptLocal counts refused recordings that exist only on this phone', () => {
    const { countAudioKeptLocal } = require('../.test-build/syncSelection/syncSelection.js');
    const base = { has_audio: 1, audio_file_path: 'a', audio_synced: 0, synced: 1, storage_scope: 'sync' };
    const notes = [
        { ...base, id: 'big', audio_too_large: 100 },
        { ...base, id: 'fits', audio_too_large: 10 },
        { ...base, id: 'synced', audio_too_large: 100, audio_synced: 1 },
        { ...base, id: 'none', audio_too_large: 0 },
    ];
    assert.equal(countAudioKeptLocal(notes, false, 50), 1);
    assert.equal(countAudioKeptLocal(notes, false, 200), 0);
});

test('audio sizes: base64 length, E2EE frame removed, stale only for a copy of server audio', () => {
    for (const n of [0, 1, 2, 3, 100, 101, 102]) {
        assert.equal(sel.base64ByteLength(Buffer.alloc(n).toString('base64')), n);
    }
    assert.equal(sel.serverAudioPlainSize(232, 'e2ee'), 200);
    assert.equal(sel.serverAudioPlainSize(200, 'none'), 200);
    assert.equal(sel.serverAudioPlainSize(10, 'e2ee'), null, 'not a VAE1 frame');
    assert.equal(sel.serverAudioPlainSize(null, 'none'), null);
    const copy = { audio_file_path: 'a.m4a', audio_synced: 1, audio_remote: 1, audio_local_size: 100, audio_server_size: 200 };
    assert.equal(sel.localAudioStale(copy), true);
    assert.equal(sel.localAudioStale({ ...copy, audio_server_size: 100 }), false);
    const again = { ...copy, audio_synced: 0, has_audio: true };
    assert.equal(sel.localAudioStale(again), true, 'a copy marked for upload again');
    assert.equal(sel.audioNeedsUpload(again, false), false, 'never sent over the newer recording');
    assert.equal(sel.audioNeedsUpload({ ...again, audio_server_size: 100 }, false), true, 'the same recording goes up again');
    const madeHere = { ...again, audio_local_size: null };
    assert.equal(sel.localAudioStale(madeHere), false, 'a recording made here wins');
    assert.equal(sel.isServerAudioCopy(madeHere), false);
    assert.equal(sel.audioNeedsUpload(madeHere, false), true);
    for (const size of [null, sel.AUDIO_COPY_UNMEASURED]) {
        const unmeasured = { ...copy, audio_local_size: size };
        assert.equal(sel.localAudioStale(unmeasured), false, 'unknown: not dropped');
        assert.equal(sel.audioCopyUnmeasured(unmeasured), true);
    }
    assert.equal(sel.audioCopyUnmeasured(copy), false);
    assert.equal(sel.localAudioStale({ ...copy, audio_remote: 0 }), false, 'nothing on the server to replace it');
    assert.equal(sel.localAudioStale({ ...copy, audio_file_path: '' }), false);
});

// A recording the server refused for its size never reached it (audio_synced=0):
// it is this phone's change, never a "stale" copy to replace, whatever size the
// server reports for the object it still holds.
test('a too-large local recording is never stale; a synced copy is stale only against a different server object', () => {
    const refused = { audio_file_path: 'big.m4a', audio_synced: 0, audio_too_large: 100, audio_local_size: null, audio_server_size: 40 };
    assert.equal(sel.localAudioStale(refused), false);
    assert.equal(sel.audioNeedsUpload({ ...refused, has_audio: 1, synced: 1, storage_scope: 'sync' }, false, 50), false);
    const copy = { audio_file_path: 'a.m4a', audio_synced: 1, audio_remote: 1, audio_too_large: 0, audio_local_size: 40, audio_server_size: 40 };
    assert.equal(sel.localAudioStale(copy), false, 'the same object');
    assert.equal(sel.localAudioStale({ ...copy, audio_server_size: 41 }), true, 'another object');
});

test('a deletion waits only for a recording the server has and this phone does not', () => {
    const trashed = { deleted: true, dirty: true, has_audio: true, audio_remote: 1, audio_file_path: null };
    assert.equal(sel.deletionAwaitsAudio(trashed, false), true, 'never downloaded');
    const copy = { audio_file_path: 'a.m4a', audio_synced: 1, audio_local_size: 100 };
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, ...copy, audio_server_size: 200 }, false), true, 'an older copy');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, ...copy, audio_server_size: 100 }, false), false, 'the same recording');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, audio_remote: 0 }, false), false, 'nothing on the server');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, has_audio: false }, false), false, 'released: deleted for good');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, deleted: false }, false), false, 'not deleted');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, pending_server_delete: true }, false), false, 'sync turned off for it');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, storage_scope: 'local_only' }, false), false);
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, is_protected: true }, false), false, 'does not sync without E2EE');
    assert.equal(sel.deletionAwaitsAudio({ ...trashed, is_protected: true }, true), true);
    // Still a change waiting to go up: counted, so sync keeps trying.
    assert.equal(sel.countUnsynced([{ id: 'n', synced: 0, ...trashed }], [], false), 1);
});
