// A note deleted before its recording was downloaded here (or with an older
// copy of it): the server erases the recording with the note, so the deletion
// waits until the recording is in the trash. The production hook, sync and
// database on real SQLite, against a fake server (localWritesAudio.cjs).
// Host tests, NOT Android/UI tests.
const assert = require('node:assert/strict');
const test = require('node:test');
const { USER, fakeServer, device, relaunch } = require('./localWritesAudio.cjs');

/** A note recorded on `a`; `b` has its text, not its recording yet. */
async function notDownloaded(server) {
    const a = device(server);
    const b = device(server);
    const { id } = await a.voiceNote();
    await b.pull();
    assert.equal(b.state(id).audio_file_path, null);
    assert.equal(b.files.size, 0);
    return { a, b, id };
}
const sound = (phone, id) => phone.files.get(phone.state(id)?.audio_file_path) ?? null;
/** Until nothing is left to send. */
const settle = async (phone) => { for (let pass = 0; pass < 3; pass++) await phone.sync(); };

test('deleted before the recording came: it comes into the trash, then the server copy goes', async () => {
    const server = fakeServer();
    const { a, b, id } = await notDownloaded(server);
    await b.notes.deleteNote(id);
    assert.ok(!b.notes.getAllNotes().some((note) => note.id === id && !note.deleted), 'gone from the list at once');
    await b.sync();
    const [entry] = await b.notes.listTrash();
    assert.equal(b.files.get(entry.audio_file_path), 'first');
    assert.equal(entry.audio_duration, 5);
    await settle(b);
    assert.equal(server.notes.get(id).deleted, true);
    assert.equal(server.blob(id), null);
    assert.equal(b.state(id), undefined);
    await a.sync();
    assert.equal(a.state(id), undefined);
    const restored = await b.notes.restoreFromTrash(id);
    await settle(b);
    assert.equal(sound(b, restored), 'first');
    assert.equal(server.blob(restored), 'first');
    assert.equal(b.downloads, 1);
});

test('deleted with an older copy here: the trash gets the newer recording, the old file goes', async () => {
    const server = fakeServer();
    const a = device(server);
    const b = device(server);
    const { id } = await a.voiceNote();
    await b.sync();
    const old = b.state(id).audio_file_path;
    server.commitFromElsewhere(id, 'newer one', 11);
    await b.pull();
    await b.notes.deleteNote(id);
    await settle(b);
    assert.equal(server.blob(id), null);
    assert.equal(b.files.has(old), false);
    const restored = await b.notes.restoreFromTrash(id);
    assert.equal(sound(b, restored), 'newer one');
    assert.equal(b.state(restored).audio_duration, 11);
});

test('an older copy that is a recording made here stays in the trash beside the newer one', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id } = await a.voiceNote();
    server.commitFromElsewhere(id, 'newer one');
    await a.pull();
    await a.notes.deleteNote(id);
    await settle(a);
    assert.equal(server.blob(id), null);
    const restored = await a.notes.restoreFromTrash(id);
    assert.equal(sound(a, restored), 'newer one');
    assert.deepEqual((await a.db.getVoiceRecordingsLocal(USER, restored)).map((r) => a.files.get(r.file_path)), ['first']);
});

test('a recording that is here: the deletion goes with the first sync, nothing is downloaded', async () => {
    const server = fakeServer();
    const a = device(server);
    const { id } = await a.voiceNote();
    await a.notes.deleteNote(id);
    await a.sync();
    assert.equal(server.notes.get(id).deleted, true);
    assert.equal(server.blob(id), null);
    assert.equal(a.downloads, 0);
});

test('deleted offline and the app closed: the recording and the deletion follow once online', async () => {
    const server = fakeServer();
    let { b, id } = await notDownloaded(server);
    server.down = true;
    await b.notes.deleteNote(id);
    await b.sync();
    b = relaunch(b, server);
    await b.sync();
    assert.equal((await b.notes.listTrash()).length, 1);
    server.down = false;
    b = relaunch(b, server);
    await settle(b);
    assert.equal(server.notes.get(id).deleted, true);
    assert.equal(server.blob(id), null);
    assert.equal(sound(b, await b.notes.restoreFromTrash(id)), 'first');
});

test('restored offline before the recording came: the same note, and its recording after it', async () => {
    const server = fakeServer();
    const { a, b, id } = await notDownloaded(server);
    await b.record(id, '/audio/mine.m4a', 'mine');
    await b.notes.createImprovement(id, { content: 'short version', title: 'Short' });
    server.down = true;
    await b.notes.deleteNote(id);
    await b.sync();
    assert.equal(await b.notes.restoreFromTrash(id), id);
    assert.deepEqual(await b.notes.listTrash(), []);
    assert.equal((await b.db.getNoteById(USER, id)).content, 'words');
    assert.equal((await b.db.getNoteById(USER, id)).improvements.filter((version) => !version.deleted).length, 1);
    assert.deepEqual((await b.db.getVoiceRecordingsLocal(USER, id)).map((r) => b.files.get(r.file_path)), ['mine']);
    server.down = false;
    b.later();
    await settle(b);
    assert.equal(sound(b, id), 'first');
    assert.equal(server.notes.get(id).deleted, false);
    assert.equal(server.blob(id), 'first');
    await a.sync();
    assert.equal(sound(a, id), 'first');
});

test('deleted for good before the recording came: the server copy goes, nothing is downloaded', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    await b.notes.deleteNote(id);
    assert.equal(await b.notes.deleteFromTrash([id]), 1);
    await settle(b);
    assert.equal(server.notes.get(id).deleted, true);
    assert.equal(server.blob(id), null);
    assert.equal(b.downloads, 0);
    assert.equal(b.files.size, 0);
});

for (const readable of [true, false]) {
    test(`30 days in the trash without the recording${readable ? '' : ', the entry unreadable'}: the server copy goes`, async () => {
        const server = fakeServer();
        const { b, id } = await notDownloaded(server);
        server.down = true;
        await b.notes.deleteNote(id);
        const [entry] = await b.notes.listTrash();
        const long = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
        await b.db.saveTrashEntry(USER, { ...entry, deleted_at: long });
        if (!readable) b.row("UPDATE trash SET payload = 'v3d.broken' WHERE id = ? RETURNING id", id);
        await b.db.purgeTrash(USER, { olderThanDays: 30 });
        server.down = false;
        await settle(b);
        assert.equal(b.row('SELECT COUNT(*) AS n FROM trash').n, 0);
        assert.equal(server.notes.get(id).deleted, true);
        assert.equal(server.blob(id), null);
        assert.equal(b.files.size, 0);
    });
}

test('deleted for good while the recording is coming: no file is left, the server copy goes', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    await b.notes.deleteNote(id);
    b.duringDownload = async () => { b.duringDownload = null; await b.notes.deleteFromTrash(); };
    await settle(b);
    assert.equal(b.downloads, 1);
    assert.equal(b.files.size, 0);
    assert.equal(server.blob(id), null);
    assert.equal(server.notes.get(id).deleted, true);
});

test('deleted while the recording is coming: that download goes into the trash', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    b.duringDownload = async () => { b.duringDownload = null; await b.notes.deleteNote(id); };
    await settle(b);
    assert.equal(b.downloads, 1);
    assert.equal(b.files.size, 1);
    assert.equal(server.blob(id), null);
    assert.equal(sound(b, await b.notes.restoreFromTrash(id)), 'first');
});

test('the recording stored between the snapshot and the deletion: the trash has it', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    b.hook.before = async (sql) => {
        if (!/INTO trash/.test(sql)) return;
        b.hook.before = null;
        await b.sync();
        assert.equal(sound(b, id), 'first');
    };
    await b.notes.deleteNote(id);
    assert.equal(b.hook.before, null);
    await settle(b);
    assert.equal(b.downloads, 1);
    assert.equal(server.blob(id), null);
    assert.equal(sound(b, await b.notes.restoreFromTrash(id)), 'first');
});

test('restored while the recording is coming: one note, with its sound', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    await b.notes.deleteNote(id);
    let restored;
    b.duringDownload = async () => { b.duringDownload = null; restored = await b.notes.restoreFromTrash(id); };
    await settle(b);
    assert.equal(restored, id);
    assert.equal(sound(b, id), 'first');
    assert.equal(b.files.size, 1);
    assert.equal(server.blob(id), 'first');
    assert.equal(server.notes.get(id).deleted, false);
    assert.equal(b.row('SELECT COUNT(*) AS n FROM notes WHERE deleted = 0').n, 1);
});

test('edited on another phone meanwhile: the note does not come back here, restored it has that edit too', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    await b.notes.deleteNote(id);
    server.edit(id, 'words from the other phone');
    await b.pull();
    await b.pull();
    assert.equal(b.state(id).deleted, 1);
    assert.equal(server.blob(id), 'first');
    assert.equal((await b.notes.listTrash()).length, 1);
    await b.notes.restoreFromTrash(id);
    await settle(b);
    const texts = [...server.notes.values()].filter((n) => !n.deleted).length;
    assert.ok(texts >= 1);
    assert.equal(sound(b, id), 'first');
    const all = b.disk.database.prepare('SELECT id FROM notes WHERE deleted = 0').all();
    const contents = await Promise.all(all.map(async (row) => (await b.db.getNoteById(USER, row.id)).content));
    assert.ok(contents.includes('words from the other phone'), JSON.stringify(contents));
});

test('deleted or left without its recording on another phone meanwhile: nothing waits', async () => {
    for (const what of ['recording', 'note']) {
        const server = fakeServer();
        const { a, b, id } = await notDownloaded(server);
        await b.notes.deleteNote(id);
        if (what === 'note') await a.notes.deleteNote(id);
        else await a.deleteRecording(id, a.state(id).audio_file_path);
        await settle(a);
        assert.equal(server.blob(id), null);
        await settle(b);
        assert.equal(b.state(id), undefined, what);
        assert.equal(server.notes.get(id).deleted, true);
        assert.equal((await b.notes.listTrash()).length, 1);
    }
});

test('a tombstone with no trash entry (an older version, a failed purge) does not wait', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    await b.db.deleteNoteLocal(USER, id);
    await settle(b);
    assert.equal(b.downloads, 0);
    assert.equal(server.notes.get(id).deleted, true);
    assert.equal(server.blob(id), null);
});

test('a recording this phone cannot store does not hold the deletion', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    b.canStore = false;
    await b.notes.deleteNote(id);
    await settle(b);
    assert.equal(server.notes.get(id).deleted, true);
    assert.equal(server.blob(id), null);
});

test('an encryption change waits for the recording of a note in the trash, then its deletion goes', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    await b.notes.deleteNote(id);
    await b.syncService.ensureAllRemoteAudioAvailable(USER);
    const [entry] = await b.notes.listTrash();
    assert.equal(b.files.get(entry.audio_file_path), 'first');
    await settle(b);
    assert.equal(server.blob(id), null);
});

test('a note whose only content is a recording on the server goes to the trash too', async () => {
    const server = fakeServer();
    const { b, id } = await notDownloaded(server);
    b.row("UPDATE notes SET encrypted_title = '', encrypted_content = '' WHERE id = ? RETURNING id", id);
    await b.notes.deleteNote(id);
    await settle(b);
    assert.equal(sound(b, await b.notes.restoreFromTrash(id)), 'first');
});
