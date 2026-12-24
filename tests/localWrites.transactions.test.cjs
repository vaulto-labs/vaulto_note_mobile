// A transaction on the app's one connection must not take other writes with it.
const assert = require('node:assert/strict');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const version = (id, noteId, extra = {}) => ({ id, note_id: noteId, encrypted_content: 'plain', synced: 1, ...extra });

test('two version switches at once: both apply, and a note saved meanwhile stays saved', async () => {
    const a = phone();
    try {
        for (const id of ['n1', 'n2']) await a.db.saveNoteLocal(USER, { id, content: id, synced: 1, is_active: true });
        await a.db.saveImprovementLocal(USER, version('v1', 'n1'));
        await a.db.saveImprovementLocal(USER, version('v2', 'n2'));
        // Every statement on the versions takes a while, as on a phone.
        a.hook.before = async (sql) => { if (/^UPDATE note_improvements/.test(sql)) await tick(20); };
        const switches = [a.db.setActiveVariant(USER, 'n1', 'v1'), a.db.setActiveVariant(USER, 'n2', 'v2')];
        await tick(5);
        const saved = await a.db.saveNoteLocal(USER, { id: 'n3', content: 'typed meanwhile', synced: 0 });
        await Promise.all(switches);
        assert.equal(saved, true);
        assert.equal(await a.text('n3'), 'typed meanwhile');
        for (const id of ['n1', 'n2']) assert.equal(a.row('SELECT is_active x FROM notes WHERE id = ?', id).x, 0);
        for (const id of ['v1', 'v2']) assert.equal(a.row('SELECT is_active x FROM note_improvements WHERE id = ?', id).x, 1);
    } finally { a.close(); }
});

test('a guest move that fails halfway rolls back itself only', async () => {
    const a = phone();
    try {
        await a.db.saveNoteLocal('guest', { id: 'g1', content: 'guest note', synced: 0 });
        a.hook.before = async (sql) => {
            if (!/^UPDATE trash SET user_id/.test(sql)) return;
            await tick(20);
            throw new Error('database or disk is full');
        };
        const move = a.db.migrateGuestData('guest', USER);
        await tick(5);
        const saved = await a.db.saveNoteLocal(USER, { id: 'n1', content: 'typed meanwhile', synced: 0 });
        await move;
        a.hook.before = null;
        assert.equal(saved, true);
        assert.equal(await a.text('n1'), 'typed meanwhile');
        assert.equal(a.row("SELECT user_id u FROM notes WHERE id = 'g1'").u, 'guest', 'moved whole or not at all');
        await a.db.migrateGuestData('guest', USER);
        assert.equal(await a.text('g1'), 'guest note');
    } finally { a.close(); }
});

test('switching versions and back marks exactly one text active', async () => {
    const a = phone();
    try {
        await a.db.saveNoteLocal(USER, { id: 'n1', content: 'x', synced: 1, is_active: true });
        await a.db.saveImprovementLocal(USER, version('v1', 'n1'));
        await a.db.saveImprovementLocal(USER, version('v2', 'n1'));
        const active = () => ['n1', 'v1', 'v2'].filter((id) => (
            a.row('SELECT is_active x FROM notes WHERE id = ? UNION ALL SELECT is_active FROM note_improvements WHERE id = ?', id, id).x
        ));
        for (const id of ['v1', 'v2', null, 'v1']) {
            await a.db.setActiveVariant(USER, 'n1', id);
            assert.deepEqual(active(), [id ?? 'n1']);
        }
        assert.equal(a.row("SELECT dirty x FROM note_improvements WHERE id = 'v2'").x, 1);
    } finally { a.close(); }
});

test('the gate: transactions wait for running work, new work waits for them, failures release it', async () => {
    const { createTransactionGate } = phone().load('src/utils/transactionGate.ts');
    const gate = createTransactionGate();
    const log = [];
    const work = (name, ms) => async () => { log.push(`${name}+`); await tick(ms); log.push(`${name}-`); };
    const all = [
        gate.shared(work('a', 10)), gate.shared(work('b', 15)),
        gate.exclusive(work('T', 5)), gate.exclusive(async () => { log.push('U'); throw new Error('no'); }).catch(() => undefined),
        gate.shared(work('c', 1)), gate.shared(async () => { log.push('d'); throw new Error('no'); }).catch(() => undefined),
    ];
    await Promise.all(all);
    assert.deepEqual(log.slice(0, 6), ['a+', 'b+', 'a-', 'b-', 'T+', 'T-']);
    assert.ok(log.includes('U') && log.includes('c-') && log.includes('d'));
    assert.equal(await gate.exclusive(async () => 1), 1);
    assert.equal(await gate.shared(async () => 2), 2);
});
