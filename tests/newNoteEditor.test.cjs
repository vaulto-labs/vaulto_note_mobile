/**
 * The first seconds of a new note in the editor component itself: the primer,
 * a slow or dying page, a drawing, the title, a text loaded by the app.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openNewNote } = require('./editorComponent.cjs');

const plain = (html) => html.replace(/<\/p><p>/g, '\n').replace(/<\/?p>/g, '');

test('typing, then Bold with the page ready: the text goes over once and typing goes on there', async (t) => {
    const app = await openNewNote(t);
    await app.type('one ');
    await app.ready();
    await app.type('two ');
    app.ref.current.handleFormat('bold');
    await app.type('three');
    await app.run(3000);
    assert.equal(app.focused(), 'page');
    await app.type(' four');
    await app.run(2000);
    assert.equal(app.page.text(), 'one two three four');
    assert.equal(plain(app.saved()), 'one two three four');
});

test('a page that starts late starts blank, not with an older copy of the typed text', async (t) => {
    const app = await openNewNote(t);
    // A space before the line break: the page's own copy of the text loses it.
    await app.type('milk \neggs');
    await app.run(600);
    await app.killPage();
    await app.run(100);
    await app.type(' tea');
    await app.ready();
    app.ref.current.handleFormat('bold');
    await app.run(3000);
    assert.equal(app.page.text(), 'milk \neggs tea');
});

test('a page that takes 7 s for the handover: focus waits for it, nothing is lost or doubled', async (t) => {
    let busy = false;
    const app = await openNewNote(t, { lag: () => { const cost = busy ? 7000 : 5; busy = false; return cost; } });
    await app.ready();
    await app.type('one ');
    busy = true;
    app.ref.current.handleFormat('bold');
    await app.type('two ');
    // A pause longer than any wait of the app, still before the page answers.
    await app.run(5500);
    assert.equal(app.focused(), app.primer);
    await app.type('three ');
    await app.run(9000);
    await app.type('four');
    await app.run(2000);
    assert.equal(app.page.text(), 'one two three four');
    assert.equal(app.focused(), 'page');
});

test('a page busy after the handover: focus waits until it caught up with the keys', async (t) => {
    let busy = false;
    const app = await openNewNote(t, { lag: () => (busy ? 2500 : 5) });
    await app.ready();
    await app.type('one ');
    app.ref.current.handleFormat('bold');
    await app.run(100);
    busy = true;
    await app.type('two ', 10);
    busy = false;
    await app.run(1600);
    await app.type('three');
    await app.run(12000);
    assert.equal(app.page.text(), 'one two three');
});

test('the page dies before it took the text: the primer keeps the note and the new keys', async (t) => {
    const app = await openNewNote(t, { lag: 900 });
    await app.ready();
    await app.type('one ');
    app.ref.current.handleFormat('bold');
    await app.type('two ');
    await app.killPage();
    await app.type('three ');
    await app.ready();
    await app.type('four');
    await app.run(8000);
    assert.equal(plain(app.saved()), 'one two three four');
    app.ref.current.handleFormat('bold');
    await app.run(9000);
    assert.equal(app.page.text(), 'one two three four');
});

test('a transcript loaded before the page is up is shown and kept', async (t) => {
    const app = await openNewNote(t);
    await app.type('note \nx');
    await app.run(600);
    const before = app.reports.length;
    await app.load('<p>note </p><p>x</p><p>said aloud</p>');
    await app.run(500);
    await app.ready();
    await app.run(8000);
    assert.equal(app.page.text(), 'note\nx\nsaid aloud');
    // An older text reported now would be saved over the transcript.
    assert.deepEqual(app.reports.slice(before), []);
});

test('a page that stops answering: the note stays in the primer and is saved from there', async (t) => {
    const app = await openNewNote(t, { lag: 600_000 });
    await app.ready();
    await app.type('one ');
    app.ref.current.handleFormat('bold');
    await app.run(45_000);
    await app.type('two');
    await app.run(500);
    assert.equal(app.focused(), app.primer);
    assert.equal(plain(app.saved()), 'one two');
});
