// A save reads back only the note it wrote; anything else written meanwhile reads the whole list.
const assert = require('node:assert/strict');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

const isWholeRead = (sql) => /FROM notes\b/.test(sql) && !/\b(id|n\.id) (=|IN)|note_id IN/.test(sql) && /SELECT \*/.test(sql);
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

const start = async () => {
    const reconciled = [];
    const a = phone({ extra: { 'services/notifications.ts': {
        reconcileReminders: async (_user, stateOf) => { reconciled.push(stateOf); },
        restoreNoteReminders: async () => {}, forgetNoteReminders: async () => {},
    } } });
    a.load('src/utils/firstScreen.ts').markFirstScreenReady();
    const first = await a.notes.createNote({ content: '<p>first</p>' });
    await later();
    const second = await a.notes.createNote({ content: '<p>second</p>' });
    await later();
    reconciled.length = 0;
    a.statements.length = 0;
    return { a, first, second, reconciled, wholeReads: () => a.statements.filter(isWholeRead).length };
};

test('saving one note reads back that note only, and the list is as a whole read gives it', async () => {
    const { a, first, second, reconciled, wholeReads } = await start();
    try {
        await a.notes.updateNote(first.id, { content: '<p>first, edited</p>' });
        assert.equal(wholeReads(), 0);
        const shown = await a.notes.getAllNotes();
        assert.deepEqual(shown.map((n) => [n.id, n.content]), [[first.id, '<p>first, edited</p>'], [second.id, '<p>second</p>']]);
        const stored = await a.db.getNotesLocal(USER);
        assert.deepEqual(shown.map((n) => [n.id, n.content, n.updated_at, n.content_updated_at]), stored.map((n) => [n.id, n.content, n.updated_at, n.content_updated_at]));
        // Its reminders are checked against the new text; the others are left as they are.
        assert.equal(reconciled.length, 1);
        assert.equal(reconciled[0](second.id).kind, 'unknown');
        assert.notEqual(reconciled[0](first.id).kind, 'unknown');
    } finally { a.close(); }
});

test('a version saved: its note only', async () => {
    const { a, first, wholeReads } = await start();
    try {
        const version = await a.notes.createImprovement(first.id, { content: 'summary' });
        await later();
        a.statements.length = 0;
        await a.notes.updateImprovement(first.id, version.id, { content: 'summary, edited' });
        assert.equal(wholeReads(), 0);
        const shown = (await a.notes.getAllNotes()).find((n) => n.id === first.id);
        assert.equal(shown.improvements[0].content, 'summary, edited');
    } finally { a.close(); }
});

test('another note written meanwhile (a sync): the whole list is read, and has both', async () => {
    const { a, first, second, wholeReads } = await start();
    try {
        const other = await a.db.getNoteById(USER, second.id);
        await a.db.saveNoteLocal(USER, { ...other, content: '<p>from the server</p>', updated_at: new Date().toISOString() });
        await a.notes.updateNote(first.id, { content: '<p>mine</p>' });
        assert.ok(wholeReads() > 0);
        assert.deepEqual((await a.notes.getAllNotes()).map((n) => n.content).sort(), ['<p>from the server</p>', '<p>mine</p>']);
    } finally { a.close(); }
});

test('two saves at once: both are in the list', async () => {
    const { a, first, second } = await start();
    try {
        await Promise.all([
            a.notes.updateNote(first.id, { content: '<p>one</p>' }),
            a.notes.updateNote(second.id, { content: '<p>two</p>' }),
        ]);
        await later();
        assert.deepEqual((await a.notes.getAllNotes()).map((n) => n.content).sort(), ['<p>one</p>', '<p>two</p>']);
        assert.equal(await a.text(first.id), '<p>one</p>');
        assert.equal(await a.text(second.id), '<p>two</p>');
    } finally { a.close(); }
});

test('a titled note emptied by hand is stored empty, not with its old text', async () => {
    const { a, first } = await start();
    try {
        await a.notes.updateNote(first.id, { title: 'Kept title', content: '' });
        assert.equal(await a.text(first.id), '');
        assert.equal((await a.db.getNoteById(USER, first.id)).title, 'Kept title');
    } finally { a.close(); }
});
