// Typing on a phone whose app is slower than the person: what the editor gave the screen comes
// back with a render seconds later and must not be loaded over the words typed since, while a
// text that is new to the editor still goes in. Production screen, editor, hook and database
// (tests/noteScreenApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const plain = (html) => (html ?? '').replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '').trim();
const WORDS = Array.from({ length: 16 }, (_, i) => ` p5w${i + 1}`);
/** ms before each key: words in one go, with a pause after them that is long enough for a report. */
const keysOf = (words) => words.flatMap((word, i) => [...word].map((key, at) => ({ key, wait: at === 0 ? 500 + (i * 370) % 900 : 40 })));

const openNote = async (t, { page, render, effects, write = 200 }, content = '<p>start</p>') => {
    const app = await openApp(t);
    app.newEditorEachRender = true;
    const { id } = await app.notes().createNote({ title: 'Plan', content });
    await app.run(300);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(1000);
    const loads = [];
    const { load, inject } = screen.page();
    screen.page().load = (html) => { loads.push(plain(html)); load(html); };
    // An Undo goes in as a change of the text (editorStep.ts).
    screen.page().inject = (js) => {
        inject(js);
        if (js.includes('vaultoStep')) loads.push(plain(screen.page().html()));
    };
    app.pageLag = page;
    app.reactLag = { render, effects };
    app.device.hook.before = async (sql) => {
        if (write > 0 && /INSERT INTO note|UPDATE note/.test(sql)) await new Promise((resolve) => { setTimeout(resolve, write); });
    };
    await screen.focus();
    return { app, id, screen, loads };
};
const typeKeys = async (app, screen, words) => {
    for (const { key, wait } of keysOf(words)) { await app.run(wait, 10); screen.page().type(key); await settle(); }
};
const leave = async (app, screen) => {
    await screen.back();
    for (let i = 0; i < 300 && !screen.left; i += 1) await app.run(100);
    assert.ok(screen.left, 'the note is closed');
    await app.run(8000);
};
/** [ms the page takes for a command, ms to a render, ms from it to its effects] */
const SPEEDS = [[20, 0, 0], [20, 3000, 3000], [20, 4500, 4500], [20, 5000, 5000], [300, 1500, 3000], [300, 3000, 3000], [300, 4500, 3000], [300, 4500, 5000], [700, 3000, 5000], [700, 5000, 5000]];

for (const [page, render, effects] of SPEEDS) {
    const speed = `page ${page} ms, render ${render} ms, effects ${effects} ms`;
    for (const wait of [300, 1800]) {
        test(`every typed word stays, Back ${wait} ms after the last key (${speed})`, async (t) => {
            const { app, id, screen, loads } = await openNote(t, { page, render, effects });
            await typeKeys(app, screen, WORDS);
            await app.run(wait, 10);
            const want = `start${WORDS.join('')}`;
            assert.equal(screen.text(), want, 'on screen');
            await leave(app, screen);
            assert.equal(plain(await app.stored(id)), want, 'saved');
            assert.deepEqual(loads, [], 'nothing was loaded into the page');
        });
    }
    test(`Undo between words is loaded once, the words after it stay (${speed})`, async (t) => {
        const { app, id, screen, loads } = await openNote(t, { page, render, effects });
        await typeKeys(app, screen, WORDS.slice(0, 5));
        let undo = null;
        for (let i = 0; i < 300 && !undo; i += 1) {
            await app.run(50);
            try { undo = screen.button('Undo'); } catch { undo = null; }
            if (undo?.disabled) undo = null;
        }
        undo.onPress();
        await settle();
        for (let i = 0; i < 100 && loads.length === 0; i += 1) await app.run(50);
        assert.equal(loads.length, 1, 'the text before is loaded');
        await typeKeys(app, screen, WORDS.slice(5));
        await app.run(1800, 10);
        const want = `${loads[0]}${WORDS.slice(5).join('')}`;
        assert.equal(screen.text(), want, 'on screen');
        await leave(app, screen);
        assert.equal(plain(await app.stored(id)), want, 'saved');
        assert.equal(loads.length, 1, 'loaded once');
    });
}

// The same screen goes on with another note: its text is loaded, also when it is one the
// editor had a moment ago.
for (const [name, text] of [['other text', 'milk'], ['the same text', 'start']]) {
    test(`another note opened in the same screen, ${name}`, async (t) => {
        const { app, screen } = await openNote(t, { page: 20, render: 0, effects: 0, write: 0 });
        const { navigation } = app.rendering;
        const other = await app.notes().createNote({ title: '', content: `<p>${text}</p>` });
        await screen.type('ZZ');
        await app.run(3000);
        assert.equal(screen.text(), 'startZZ');
        await screen.focus(false);
        for (const [noteId, shown] of [[other.id, text], [undefined, '']]) {
            navigation.dispatch({ type: 'SET_PARAMS', payload: { params: { noteId } } });
            await settle();
            await app.run(200);
            if (!screen.page().ready) await screen.ready();
            await app.run(3000);
            assert.equal(screen.text(), shown, 'the page shows the note of the route');
        }
    });
}

test('a new note after an empty one starts empty, before the render with the last words came', async (t) => {
    const { app, screen } = await openNote(t, { page: 20, render: 0, effects: 0, write: 0 }, '');
    const { navigation } = app.rendering;
    await screen.type('ZZ');
    await app.run(400, 10);
    app.reactLag = { render: 3000, effects: 0 };
    await app.run(1000, 10);
    navigation.dispatch({ type: 'SET_PARAMS', payload: { params: { noteId: undefined } } });
    await settle();
    await app.run(10000);
    assert.equal(screen.text(), '', 'nothing of the note before');
});

test('typing without a pause is saved on the way: a killed app loses the last 3.5 s at most', async (t) => {
    const { app, id, screen } = await openNote(t, { page: 20, render: 0, effects: 0 });
    for (let i = 1; i <= 50; i += 1) {
        await app.run(200, 10);
        screen.page().type(`-${i}`);
        await settle();
        if (i < 17) continue;
        const saved = Number(plain(await app.stored(id)).split('-').pop());
        assert.ok(saved >= i - 17, `after key ${i} the note has ${saved}`);
    }
});
