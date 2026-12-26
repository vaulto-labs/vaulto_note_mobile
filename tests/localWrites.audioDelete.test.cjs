// Deleting a recording on the server by its id: the production useNotes hook,
// SyncService, DatabaseService and api modules on real SQLite, against a fake
// server that has DELETE …/audio/object (as gateway 933ac8f) or predates it.
// Host tests, NOT Android/UI tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { phone, USER, fakeServer, device, relaunch } = require('./localWritesAudio.cjs');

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

test('while the deletion waits, the recording left in the note does not replace another phone\'s new one', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    await a.record(id, '/audio/second.m4a', 'second!');
    server.commitFromElsewhere(id, 'newer one');
    server.fail = server.answer(503, { error: 'audio_storage_unavailable' });
    await a.deleteRecording(id, file);
    await a.sync();
    await a.sync();
    assert.equal(server.blob(id), 'newer one');
    assert.equal(a.files.get(a.state(id).audio_file_path), 'newer one');
    assert.deepEqual((await a.db.getVoiceRecordingsLocal(USER, id)).map((r) => a.files.get(r.file_path)), ['second!']);
});

test('while the deletion waits, the recording left in the note replaces the deleted one', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote();
    await a.record(id, '/audio/second.m4a', 'second!');
    server.fail = server.answer(503, { error: 'audio_storage_unavailable' });
    await a.deleteRecording(id, file);
    await a.sync();
    assert.equal(server.blob(id), 'second!');
    assert.equal(a.state(id).audio_delete_object_id, null);
});

test('a dead network: one deletion is asked per pause, not one per note before each text', async () => {
    const server = fakeServer();
    const a = device(server);
    const first = await a.voiceNote('first');
    const second = await a.voiceNote('other');
    server.fail = server.timeout();
    await a.deleteRecording(first.id, first.file);
    await a.deleteRecording(second.id, second.file);
    for (let pass = 0; pass < 3; pass++) await a.sync();
    assert.equal(server.deletes.length, 1);
    assert.ok(server.pushes.some((change) => change.id === second.id && change.has_audio), 'the texts went meanwhile');
    server.fail = null;
    a.later();
    await a.sync();
    assert.equal(server.blob(first.id), null);
    assert.equal(server.blob(second.id), null);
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

for (const restart of [false, true]) {
    test(`deleted on the server, but the text did not go: another phone's new recording stays${restart ? ', after a restart too' : ''}`, async () => {
        const server = fakeServer();
        let a = device(server);
        const { id, file } = await a.voiceNote();
        server.failSync = server.timeout();
        await a.deleteRecording(id, file);
        await a.sync();
        assert.deepEqual(server.deletedBlobs, ['first']);
        server.failSync = null;
        // Its text went before the deletion: only the recording is new, the note's version is not.
        server.commitFromElsewhere(id, 'newer one');
        if (restart) a = relaunch(a, server);
        await a.sync();
        await a.sync();
        assert.equal(server.blob(id), 'newer one');
        assert.equal(server.notes.get(id).has_audio, true);
        assert.equal(a.files.get(a.state(id).audio_file_path), 'newer one');
        assert.equal(a.state(id).audio_delete_object_id, null);
    });
}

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

test('closed right after the deletion was queued: the recording still in the note goes up again', async () => {
    const server = fakeServer();
    let a = device(server);
    const { id, file } = await a.voiceNote();
    await a.deleteRecording(id, file, { until: 'queue' });
    a = relaunch(a, server);
    await a.sync();
    await a.sync();
    // The note plays it, so it is no longer the only copy, nor taken for synced while it is.
    assert.equal(a.files.get(a.state(id).audio_file_path), 'first');
    assert.equal(server.blob(id), 'first');
    assert.equal(a.state(id).audio_synced, 1);
    assert.equal(a.state(id).audio_object_id, server.notes.get(id).blob.id);
    // Deleted again, it goes.
    await a.deleteRecording(id, file);
    await a.sync();
    assert.equal(server.blob(id), null);
    assert.equal(server.notes.get(id).has_audio, false);
});

test('while it is not up again, signing out counts it as at risk', async () => {
    const server = fakeServer();
    let a = device(server);
    const { id, file } = await a.voiceNote();
    await a.deleteRecording(id, file, { until: 'queue' });
    a = relaunch(a, server);
    a.syncService.audioSyncInProgress = true;
    await a.syncService.syncNow('auto');
    a.syncService.audioSyncInProgress = false;
    assert.equal(server.blob(id), null);
    assert.equal(await a.db.getSignOutDataAtRiskCount(USER), 1);
});

test('closed after the file went: the deletion is carried through, on the other phone too', async () => {
    const server = fakeServer();
    let a = device(server);
    const b = device(server);
    const { id, file } = await a.voiceNote();
    await b.sync();
    assert.equal(b.files.size, 1);
    await a.deleteRecording(id, file, { until: 'file' });
    a = relaunch(a, server);
    await a.sync();
    assert.equal(server.notes.get(id).has_audio, false);
    assert.equal(!!a.state(id).has_audio, false);
    assert.equal(a.state(id).audio_file_path, null);
    assert.equal(a.state(id).dirty, 0);
    await b.sync();
    assert.equal(!!b.state(id).has_audio, false);
    assert.equal(b.files.size, 0);
});

test('closed after the file went, another recording left: it becomes the note\'s audio and goes up', async () => {
    const server = fakeServer();
    let a = device(server);
    const { id, file } = await a.voiceNote();
    await a.record(id, '/audio/second.m4a', 'second!', 7);
    await a.deleteRecording(id, file, { until: 'file' });
    a = relaunch(a, server);
    await a.sync();
    await a.sync();
    assert.equal(a.state(id).audio_file_path, '/audio/second.m4a');
    assert.equal(a.state(id).audio_duration, 7);
    assert.equal(server.blob(id), 'second!');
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

for (const [name, learn] of Object.entries({
    'known here': async (a) => a.pull(),
    'not known here yet': async () => undefined,
})) {
    test(`a recording without an id deleted, another phone's newer one ${name}: that one stays`, async () => {
        const server = fakeServer({ ids: false });
        const a = device(server);
        const { id, file } = await a.voiceNote();
        server.ids = true;
        server.commitFromElsewhere(id, 'newer one', 11);
        await learn(a);
        if (name === 'not known here yet') server.notes.get(id).version += 1; // that phone's text went with it
        await a.deleteRecording(id, file);
        for (let pass = 0; pass < 3; pass++) await a.sync();
        assert.equal(server.blob(id), 'newer one');
        assert.equal(server.notes.get(id).has_audio, true);
        assert.equal(server.notes.get(id).duration, 11);
        assert.equal(a.files.get(a.state(id).audio_file_path), 'newer one');
        assert.equal(a.state(id).audio_duration, 11);
        assert.equal(a.state(id).dirty, 0);
        assert.equal(server.deletes.length, 0);
    });
}

test('a recording of the same size but another hash is another recording: its id is not taken', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id, file } = await a.voiceNote('first');
    server.commitFromElsewhere(id, 'FIRST');
    server.hash = (bytes) => `sha:${bytes}`;
    await a.sync();
    await a.deleteRecording(id, file);
    await a.sync();
    await a.sync();
    assert.equal(server.blob(id), 'FIRST');
    assert.equal(a.files.get(a.state(id).audio_file_path), 'FIRST');
});

test('sync turned off for a note and on again: its recording goes up anew', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id } = await a.voiceNote();
    await a.notes.updateNoteStorageScope(id, 'local_only');
    await a.sync();
    assert.equal(server.blob(id), null);
    assert.equal(a.files.get(a.state(id).audio_file_path), 'first');
    await a.notes.updateNoteStorageScope(id, 'sync');
    await a.pull();
    assert.equal(await a.db.getSignOutDataAtRiskCount(USER), 1, 'only here until then');
    await a.sync();
    await a.sync();
    assert.equal(server.blob(id), 'first');
    assert.equal(a.state(id).audio_object_id, server.notes.get(id).blob.id);
    assert.equal(await a.db.getSignOutDataAtRiskCount(USER), 0);
});

test('edited here while another phone deleted the note: it comes back there with its recording', async () => {
    const server = fakeServer();
    const a = device(server);
    const b = device(server);
    const { id } = await a.voiceNote();
    await b.sync();
    await b.notes.deleteNote(id);
    await b.sync();
    assert.equal(server.blob(id), null);
    await a.notes.updateNote(id, { content: 'edited here' });
    await a.pull(); // the conflict
    assert.deepEqual([a.state(id).audio_synced, a.state(id).audio_remote], [0, 0], 'the recording is only here');
    await a.sync();
    await a.sync();
    assert.equal(server.notes.get(id).deleted, false);
    assert.equal(server.blob(id), 'first');
    assert.equal(a.files.get(a.state(id).audio_file_path), 'first');
    assert.equal(await a.db.getSignOutDataAtRiskCount(USER), 0);
    await b.sync();
    assert.equal(b.files.get(b.state(id).audio_file_path), 'first');
});

test('a note kept on this phone only, deleted on the server by another phone: synced again, its recording goes up', async () => {
    const server = fakeServer();
    const a = device(server);
    const b = device(server);
    const { id, file } = await a.voiceNote();
    await b.sync();
    // Protected, the account's encryption went off elsewhere: it does not sync here now.
    a.disk.database.exec('UPDATE notes SET is_protected = 1, synced = 0');
    await b.notes.deleteNote(id);
    await b.sync();
    await a.sync();
    assert.equal(a.files.get(a.state(id).audio_file_path), 'first');
    assert.deepEqual([a.state(id).audio_synced, a.state(id).audio_remote, a.state(id).audio_object_id], [0, 0, null]);
    await a.notes.updateNoteProtection(id, { isProtected: false, sync: true });
    for (let pass = 0; pass < 3; pass++) await a.sync(); // conflicts with the deletion first
    assert.equal(server.notes.get(id).deleted, false);
    a.later();
    await a.sync();
    assert.equal(server.blob(id), 'first');
    // Its deletion by id is of the new copy.
    const copy = server.notes.get(id).blob.id;
    await a.deleteRecording(id, file);
    await a.sync();
    assert.deepEqual(server.deletes, [copy]);
    assert.equal(server.blob(id), null);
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
