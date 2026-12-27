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

test('a crowd of reads, writes, transactions, failures and a lost connection: nothing hangs, nothing saved is lost', async () => {
    const a = phone();
    const quiet = [console.warn, console.error];
    console.warn = console.error = () => {};
    let watchdog;
    try {
        const NOTES = 12;
        for (let i = 0; i < NOTES; i++) {
            await a.db.saveNoteLocal(USER, { id: `n${i}`, content: 'start', synced: 1, is_active: true });
            await a.db.saveImprovementLocal(USER, version(`v${i}`, `n${i}`));
        }
        // The same run every time: a small generator instead of Math.random.
        let seed = 7;
        const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
        let statements = 0;
        a.hook.before = async (sql) => {
            const n = ++statements;
            await tick(random(3));
            if (/^SELECT 1/.test(sql)) return;
            if (n % 211 === 0) throw new Error('database is closed');
            if (n % 37 === 0) throw new Error('database or disk is full');
        };
        const lastSaved = new Map();
        let transactions = 0;
        const jobs = [];
        for (let round = 0; round < 20; round++) {
            for (let i = 0; i < NOTES; i++) {
                const id = `n${i}`;
                const kind = random(6);
                if (kind === 0 || kind === 2) transactions++;
                if (kind === 0) jobs.push(a.db.setActiveVariant(USER, id, random(2) ? `v${i}` : null));
                else if (kind === 1) jobs.push(a.db.getNoteById(USER, id));
                else if (kind === 2) jobs.push(a.db.migrateGuestData('guest', USER));
                else if (kind === 3) jobs.push(a.db.updateSyncStateLocal(USER, 'notes', id, { is_pinned: true }).catch(() => undefined));
                else {
                    // A row of its own, so "saved" can be checked after everything.
                    const own = `w${round}-${i}`;
                    jobs.push(a.db.saveNoteLocal(USER, { id: own, content: own, synced: 0 }).then((ok) => { if (ok) lastSaved.set(own, own); }));
                }
            }
            await tick(random(4));
        }
        const done = await Promise.race([
            Promise.all(jobs).then(() => 'done'),
            new Promise((resolve) => { watchdog = setTimeout(() => resolve('hung'), 60000); }),
        ]);
        assert.equal(done, 'done');
        a.hook.before = null;
        assert.ok(lastSaved.size > 40 && transactions > 40);
        for (const id of lastSaved.keys()) assert.equal(await a.text(id), id, `${id} was reported as saved`);
        // Every switch applied whole or not at all: one active text per note.
        for (let i = 0; i < NOTES; i++) {
            const active = a.row('SELECT (SELECT is_active FROM notes WHERE id = ?) + (SELECT is_active FROM note_improvements WHERE id = ?) c', `n${i}`, `v${i}`).c;
            assert.equal(active, 1);
        }
        // The gate is open again.
        await a.db.setActiveVariant(USER, 'n0', 'v0');
        assert.equal(a.row("SELECT is_active x FROM note_improvements WHERE id = 'v0'").x, 1);
    } finally {
        clearTimeout(watchdog);
        [console.warn, console.error] = quiet;
        a.close();
    }
});
