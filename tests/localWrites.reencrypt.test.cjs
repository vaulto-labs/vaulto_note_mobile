// Turning end-to-end encryption on re-encrypts every note in the background,
// while the person may go on writing.
const assert = require('node:assert/strict');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

const isReencryption = (sql, table) => new RegExp(`^\\s*UPDATE ${table} SET encrypted_title = \\?`).test(sql);

/** Runs `edit` once, just before the first note's re-encrypted text is stored. */
const duringFirstWrite = (a, edit) => {
    let done = false;
    a.hook.before = async (sql) => {
        if (done || !isReencryption(sql, 'notes')) return;
        done = true;
        await edit();
    };
    return () => done;
};

const edit = async (a, id, content) => a.db.saveNoteLocal(USER, {
    ...(await a.db.getNoteById(USER, id)), content, encrypted_content: undefined, updated_at: new Date().toISOString(), dirty: true,
});

test('text typed while the notes are re-encrypted is kept, under the new key', async () => {
    const a = phone();
    try {
        for (const id of ['n1', 'n2']) await a.db.saveNoteLocal(USER, { id, title: `title ${id}`, content: `text ${id}`, transcription: `voice ${id}`, synced: 1 });
        await a.db.saveImprovementLocal(USER, { id: 'v1', note_id: 'n1', encrypted_content: await a.load('src/crypto/encryption.ts').encrypt('version'), synced: 1 });
        a.turnOnE2EE();
        const { encrypt } = a.load('src/crypto/encryption.ts');
        const edited = duringFirstWrite(a, async () => {
            // The note being re-encrypted right now, another one, and a version.
            for (const id of ['n1', 'n2']) await edit(a, id, `text ${id}, and more`);
            await a.db.saveImprovementLocal(USER, { id: 'v1', note_id: 'n1', encrypted_content: await encrypt('version, and more'), dirty: true, synced: 0 });
        });
        const progress = [];
        assert.equal(await a.db.forceReencryptionLocal(USER, (p) => progress.push(p)), 2);
        a.hook.before = null;
        assert.ok(edited());
        for (const id of ['n1', 'n2']) {
            const note = await a.db.getNoteById(USER, id);
            assert.deepEqual([note.title, note.content, note.transcription], [`title ${id}`, `text ${id}, and more`, `voice ${id}`]);
        }
        assert.equal((await a.db.getAllImprovementsLocal(USER))[0].content, 'version, and more');
        const { c } = a.row("SELECT COUNT(*) c FROM notes WHERE encrypted_content LIKE 'v3m.%' AND encrypted_transcription LIKE 'v3m.%' AND dirty = 1");
        assert.equal(c, 2);
        assert.deepEqual(progress.at(-1), { completed: 3, total: 3 });
    } finally { a.close(); }
});

test('an ordinary run rewrites each note once and keeps an absent transcription absent', async () => {
    const a = phone();
    try {
        for (const id of ['n1', 'n2']) await a.db.saveNoteLocal(USER, { id, content: `text ${id}`, synced: 1 });
        a.turnOnE2EE();
        a.statements.length = 0;
        assert.equal(await a.db.forceReencryptionLocal(USER), 2);
        assert.equal(a.statements.filter((sql) => isReencryption(sql, 'notes')).length, 2);
        assert.equal(a.row("SELECT encrypted_transcription t FROM notes WHERE id = 'n1'").t, null);
        assert.equal(await a.text('n1'), 'text n1');
    } finally { a.close(); }
});

test('a note that never stops changing ends the attempts, with its latest text', async () => {
    const a = phone();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'text', synced: 1 });
        a.turnOnE2EE();
        let edits = 0;
        a.hook.before = async (sql) => { if (isReencryption(sql, 'notes')) await edit(a, 'n1', `edit ${++edits}`); };
        assert.equal(await a.db.forceReencryptionLocal(USER), 0);
        a.hook.before = null;
        assert.ok(edits > 1 && edits < 10);
        assert.equal(await a.text('n1'), `edit ${edits}`);
        assert.match(a.row('SELECT encrypted_content c FROM notes').c, /^v3m\./, 'the edit itself is under the new key');
    } finally { a.close(); }
});

test('a note deleted for good meanwhile does not come back', async () => {
    const a = phone();
    try {
        for (const id of ['n1', 'n2']) await a.db.saveNoteLocal(USER, { id, content: id, synced: 1 });
        a.turnOnE2EE();
        duringFirstWrite(a, () => a.db.hardDeleteNoteLocal(USER, 'n2'));
        assert.equal(await a.db.forceReencryptionLocal(USER), 1);
        assert.equal(a.row("SELECT COUNT(*) c FROM notes WHERE id = 'n2'").c, 0);
    } finally { a.close(); }
});
