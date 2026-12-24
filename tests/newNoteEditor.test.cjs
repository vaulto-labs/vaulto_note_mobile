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

test('a drawing made before the page is up is in the note at once', async (t) => {
    const app = await openNewNote(t);
    await app.type('photo:');
    app.ref.current.blur();
    app.focus(null);
    await app.run(500);
    app.ref.current.applyDrawing({ id: 'd1', src: 'data:image/svg+xml,x#vaulto-drawing=1', atCaret: true });
    await app.run(100);
    // Back, or the app closed, before the page got ready.
    assert.match(app.saved(), /^<p>photo:<\/p><img[^>]*vaulto-drawing=1"/);
    assert.match(await app.ref.current.flushPendingChanges(), /vaulto-drawing=1/);
    await app.ready();
    await app.run(6000);
    assert.equal(app.page.text().split('\n').slice(0, 2).join('|'), 'photo:|#');
    assert.match(app.saved(), /vaulto-drawing=1/);
});

test('Enter in the title before the page is up: typing goes on in the text', async (t) => {
    const app = await openNewNote(t);
    await app.type('body');
    app.focus(app.title);
    await app.run(500);
    app.ref.current.focusBlockAt(0, 0);
    assert.equal(app.focused(), app.primer);
    // A key that still went to the title is moved over by the screen.
    app.ref.current.insertTextAtCaret('f');
    await app.type('irst ');
    await app.run(400);
    assert.equal(plain(app.saved()), 'first body');
    await app.ready();
    await app.run(3000);
    await app.type('and ');
    await app.run(2000);
    assert.equal(app.page.text(), 'first and body');
    assert.equal(plain(app.saved()), 'first and body');
});

test('the primer reports its last keys when the screen is about to build on the text', async (t) => {
    const app = await openNewNote(t);
    await app.type('call Ann', 10);
    app.ref.current.reportPrimerText();
    assert.equal(plain(app.saved()), 'call Ann');
});

test('all text deleted right after the handover: the empty note is reported', async (t) => {
    const app = await openNewNote(t);
    await app.type('oops');
    await app.run(400);
    await app.ready();
    await app.run(1000);
    app.ref.current.handleFormat('bold');
    await app.run(50);
    // Select all, delete, before the page was asked for its text again.
    app.page.load('');
    await app.run(3000);
    assert.equal(app.page.text(), '');
    assert.equal(plain(app.saved()), '');
});

test('the title tapped while the page takes over: the text no longer counts as being typed', async (t) => {
    const app = await openNewNote(t, { lag: 400 });
    await app.ready();
    await app.type('text');
    app.ref.current.handleFormat('bold');
    await app.run(100);
    app.focus(app.title);
    await app.run(4000);
    assert.equal(app.focused(), app.title);
    assert.equal(app.focusEvents.at(-1), 'blur');
    assert.equal(app.page.text(), 'text');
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
    // The page has started, its editor is not up yet.
    app.page.start();
    await app.load('<p>note </p><p>x</p><p>said aloud</p>');
    await app.run(500);
    await app.ready();
    await app.run(8000);
    assert.equal(app.page.text(), 'note\nx\nsaid aloud');
    // An older text reported now would be saved over the transcript.
    assert.deepEqual(app.reports.slice(before), []);
});

test('nothing runs after the note is closed', async (t) => {
    const app = await openNewNote(t);
    await app.ready();
    await app.type('bye');
    app.focus(null);
    app.unmount();
    const reports = app.reports.length;
    const scripts = app.page.scripts;
    await app.run(12000);
    assert.equal(app.reports.length, reports);
    assert.equal(app.page.scripts, scripts);
});

test('"- " and "1. " make lists, whatever the page takes and however the typing pauses', async (t) => {
    for (const lag of [5, 900, 3400]) {
        for (const gap of [20, 350, 700]) {
            const app = await openNewNote(t, { lag });
            await app.ready();
            await app.type('Shop\n', 40);
            await app.type('- milk one', gap);
            // Focus is on the page by now, or still waits for it to catch up.
            await app.run(3000 + lag * 12);
            await app.type(' two\neggs', gap);
            await app.run(2000 + lag * 40);
            assert.equal(app.focused(), 'page', `page ${lag}, keys ${gap}`);
            const list = '<p>Shop</p><ul><li><p>milk one two</p></li><li><p>eggs</p></li></ul>';
            assert.equal(app.page.html(), list, `page ${lag}, keys ${gap}`);
            assert.equal(app.saved(), list, `page ${lag}, keys ${gap}`);
            app.unmount();
            t.mock.timers.reset();
        }
    }
});

test('lists typed before the page is up become lists when it is', async (t) => {
    const app = await openNewNote(t);
    await app.type('- milk\n- eggs\n5-7 pm\n1. call');
    await app.run(400);
    assert.equal(plain(app.saved()), '- milk\n- eggs\n5-7 pm\n1. call');
    await app.ready();
    await app.run(1500);
    await app.type(' Ann');
    await app.run(1500);
    const lists = '<ul><li><p>milk</p></li><li><p>eggs</p></li></ul><p>5-7 pm</p><ol><li><p>call Ann</p></li></ol>';
    assert.equal(app.page.html(), lists);
    assert.equal(app.saved(), lists);
});

test('a word corrected and letters deleted in a new list item', async (t) => {
    const app = await openNewNote(t, { lag: 60 });
    await app.ready();
    await app.type('- mlik');
    // Still in the primer: the keyboard rewrites the word, then a backspace.
    await app.setPrimer('- milk');
    await app.setPrimer('- milk ');
    await app.setPrimer('- milk');
    await app.run(3000);
    assert.equal(app.page.html(), '<ul><li><p>milk</p></li></ul>');
});

test('text without a marker stays in the primer while it has the focus', async (t) => {
    const app = await openNewNote(t);
    await app.ready();
    await app.type('a - b 1. c #tag -5 ');
    await app.run(8000);
    assert.equal(app.focused(), app.primer);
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
