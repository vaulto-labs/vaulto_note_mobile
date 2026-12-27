// The list in memory can be older than the database (words the background just
// put in, a sync). A pin, a lock or a rename must not put the old text back.
const assert = require('node:assert/strict');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

const OLD_AUDIO = 'file:///doc/audio/old.m4a';
const NEW_AUDIO = 'file:///doc/audio/new.m4a';

/** A note the list knows with its first text, while the database already has a newer one. */
const staleList = async (a) => {
    const note = await a.notes.createNote({ content: 'first words', audio: { filePath: OLD_AUDIO, duration: 1 } });
    const version = await a.notes.createImprovement(note.id, { content: 'first version' });
    await a.notes.fetchNotes();
    const stored = await a.db.getNoteById(USER, note.id);
    await a.db.saveNoteLocal(USER, { ...stored, content: 'newer words', audio_file_path: NEW_AUDIO, audio_duration: 9, updated_at: new Date().toISOString() });
    const storedVersion = stored.improvements.find((imp) => imp.id === version.id);
    await a.db.saveImprovementLocal(USER, { ...storedVersion, encrypted_content: await a.load('src/crypto/encryption.ts').encrypt('newer version'), updated_at: new Date().toISOString() });
    return { id: note.id, versionId: version.id };
};

const assertNewer = async (a, { id, versionId }) => {
    const stored = await a.db.getNoteById(USER, id);
    assert.equal(stored.content, 'newer words');
    assert.equal(stored.audio_file_path, NEW_AUDIO);
    assert.equal(stored.audio_duration, 9);
    assert.equal(stored.improvements.find((imp) => imp.id === versionId).content, 'newer version');
    return stored;
};

const CHANGES = {
    'a pin': [(n, id) => n.pinNote(id), (s) => assert.equal(!!s.is_pinned, true)],
    'an unpin': [(n, id) => n.unpinNote(id), (s) => assert.equal(!!s.is_pinned, false)],
    'a pin of several': [(n, id) => n.batchPinNotes([id, 'gone']), (s) => assert.equal(!!s.is_pinned, true)],
    'an unpin of several': [(n, id) => n.batchUnpinNotes([id, 'gone']), (s) => assert.equal(!!s.is_pinned, false)],
    'keeping it on this phone only': [(n, id) => n.updateNoteStorageScope(id, 'local_only'), (s) => assert.equal(s.storage_scope, 'local_only')],
    'the lock': [(n, id) => n.updateNoteProtection(id, { isProtected: true, sync: false }), (s) => {
        assert.equal(!!s.is_protected, true);
        assert.equal(s.storage_scope, 'local_only');
    }],
    'the privacy': [(n, id) => n.updateNotePrivacy(id, 'private'), () => {}],
    'a version added': [(n, id) => n.createImprovement(id, { content: 'another' }), (s) => assert.equal(s.improvements.length, 2)],
    'a version renamed': [(n, id, versionId) => n.updateImprovement(id, versionId, { title: 'Name' }), (s) => assert.equal(s.improvements[0].title, 'Name')],
};

for (const [name, [change, check]] of Object.entries(CHANGES)) {
    test(`${name} keeps the newer text and recording`, async () => {
        const a = phone();
        try {
            const ids = await staleList(a);
            const before = a.row('SELECT updated_at, encrypted_content FROM notes WHERE id = ?', ids.id);
            await new Promise((resolve) => setTimeout(resolve, 5));
            await change(a.notes, ids.id, ids.versionId);
            check(await assertNewer(a, ids));
            const after = a.row('SELECT updated_at, encrypted_content, synced FROM notes WHERE id = ?', ids.id);
            assert.equal(after.encrypted_content, before.encrypted_content, 'the text is not written at all');
            assert.notEqual(after.updated_at, before.updated_at, 'the change goes to sync');
            assert.equal(after.synced, 0);
        } finally { a.close(); }
    });
}

test('a pin waits for the text being written to the same note, and keeps it', async () => {
    const a = phone();
    try {
        const note = await a.notes.createNote({ content: 'first' });
        await a.notes.fetchNotes();
        await Promise.all([a.notes.updateNote(note.id, { content: 'second' }), a.notes.pinNote(note.id)]);
        const stored = await a.db.getNoteById(USER, note.id);
        assert.equal(stored.content, 'second');
        assert.equal(!!stored.is_pinned, true);
    } finally { a.close(); }
});

test('several notes deleted together go to the trash with their newest text', async () => {
    const a = phone();
    try {
        const { id } = await staleList(a);
        await a.notes.batchDeleteNotes([id]);
        const [entry] = await a.notes.listTrash();
        assert.equal(entry.content, 'newer words');
        assert.equal(entry.audio_file_path, NEW_AUDIO);
        const restored = await a.notes.restoreFromTrash(id);
        assert.equal(await a.text(restored), 'newer words');
    } finally { a.close(); }
});

test('a pin the phone could not store is an error, and a deleted note does not come back by it', async () => {
    const a = phone();
    try {
        const note = await a.notes.createNote({ content: 'text' });
        await a.notes.fetchNotes();
        a.hook.before = async (sql) => { if (/^\s*UPDATE notes SET .*is_pinned/s.test(sql)) throw new Error('database or disk is full'); };
        await assert.rejects(a.notes.pinNote(note.id), { name: 'LocalSaveError', message: 'local_storage_full' });
        a.hook.before = null;
        a.row('UPDATE notes SET deleted = 1 WHERE id = ? RETURNING id', note.id);
        await assert.rejects(a.notes.pinNote(note.id), /Note not found/);
        assert.equal(a.row('SELECT deleted FROM notes WHERE id = ?', note.id).deleted, 1);
    } finally { a.close(); }
});
