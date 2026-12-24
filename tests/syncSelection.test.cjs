// Which rows a sync pass sends, merges or counts, decided from flags alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const sel = require(path.join(__dirname, '..', '.test-build', 'syncSelection', 'syncSelection.js'));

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

test('audio sizes: base64 length, E2EE frame removed, stale only for a synced copy', () => {
    for (const n of [0, 1, 2, 3, 100, 101, 102]) {
        assert.equal(sel.base64ByteLength(Buffer.alloc(n).toString('base64')), n);
    }
    assert.equal(sel.serverAudioPlainSize(232, 'e2ee'), 200);
    assert.equal(sel.serverAudioPlainSize(200, 'none'), 200);
    assert.equal(sel.serverAudioPlainSize(10, 'e2ee'), null, 'not a VAE1 frame');
    assert.equal(sel.serverAudioPlainSize(null, 'none'), null);
    const copy = { audio_file_path: 'a.m4a', audio_synced: 1, audio_local_size: 100, audio_server_size: 200 };
    assert.equal(sel.localAudioStale(copy), true);
    assert.equal(sel.localAudioStale({ ...copy, audio_server_size: 100 }), false);
    assert.equal(sel.localAudioStale({ ...copy, audio_synced: 0 }), false, 'a recording made here wins');
    assert.equal(sel.localAudioStale({ ...copy, audio_local_size: null }), false, 'unknown: not dropped');
    assert.equal(sel.localAudioStale({ ...copy, audio_file_path: '' }), false);
});
