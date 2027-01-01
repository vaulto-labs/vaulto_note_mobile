/**
 * The first seconds of a new note in the editor component itself: the primer,
 * a slow or dying page, a drawing, the title, a text loaded by the app.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openNewNote } = require('./editorComponent.cjs');

test('the theme changes in the middle of a word: the page stays, with its text, focus and undo, and gets the new colours', async (t) => {
    const app = await openNewNote(t);
    await app.type('one ');
    await app.ready();
    app.ref.current.handleFormat('bold');
    await app.type('two ');
    await app.run(3000);
    const page = app.page;
    const scripts = page.scripts;
    await app.type('thr');
    await app.setTheme('dark');
    await app.type('ee');
    await app.run(2000);
    assert.equal(app.page, page, 'the same page');
    assert.equal(app.focused(), 'page');
    assert.equal(app.page.text(), 'one two three');
    assert.equal(plain(app.saved()), 'one two three');
    assert.equal(page.scripts, scripts, 'nothing is loaded into it');
    assert.match(app.css['vaulto-editor-minimal-css'], /color: #eeeeee/);
    assert.match(app.css.vaultoDrawingBridge, /invert\(1\)/);
    await app.setTheme('light');
    assert.match(app.css['vaulto-editor-minimal-css'], /color: #000000/);
    assert.match(app.css.vaultoDrawingBridge, /filter: none/);
});

test('the theme changes while the field still has the words: they go to the page, which has the colours, and typing goes on', async (t) => {
    for (const ready of [true, false]) {
        const app = await openNewNote(t, { os: 'ios' });
        await app.type('one ');
        if (ready) await app.ready();
        await app.type('tw');
        await app.setTheme('dark');
        await app.type('o th');
        if (!ready) await app.ready();
        await app.run(2000);
        await app.type('ree');
        await app.run(3000);
        assert.equal(app.primerShown(), false);
        assert.equal(app.focused(), 'page');
        assert.equal(app.page.text(), 'one two three');
        assert.equal(plain(app.saved()), 'one two three');
        app.unmount();
        t.mock.timers.reset();
    }
});

test('iOS: what is typed before the page is up is kept, in order, and goes on', async (t) => {
    for (const readyAt of [0, 3, 40]) {
        const app = await openNewNote(t, { os: 'ios', saves: true });
        assert.equal(app.focused(), app.primer, 'a field has the keyboard at once');
        const text = 'The quick brown fox jumps over the lazy dog and keeps typing';
        await app.type(text.slice(0, readyAt), 20);
        await app.ready();
        await app.type(text.slice(readyAt), 20);
        await app.run(4000);
        app.ref.current.handleFormat('bold');
        await app.run(3000);
        await app.type('!');
        await app.run(3000);
        assert.equal(app.page.text(), `${text}!`);
        assert.equal(plain(app.saved()), `${text}!`);
        app.unmount();
        t.mock.timers.reset();
    }
});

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

test('a drawing closed with Done, unchanged, and then deleted in the text stays deleted', async (t) => {
    const src = (form) => `data:image/svg+xml,${form}#vaulto-drawing={%22v%22:1,%22id%22:%22d1%22,${form}`;
    for (const second of ['a', 'b']) {
        const app = await openNewNote(t);
        await app.type('text');
        await app.ready();
        await app.run(8000);
        // Done: the command, the page that takes it, and the screen that asks whether it did.
        const done = async (form) => {
            app.ref.current.applyDrawing({ id: 'd1', src: src(form) });
            app.page.load(`<p>text</p><img src="${src(form)}"><p></p>`);
            void app.ref.current.flushPendingChanges({ asInPage: true });
            await app.run(3000);
        };
        await done('a');
        await done(second);
        assert.ok(app.saved().includes(src(second)));
        app.page.load('<p>text</p><p></p>');
        await app.run(3000);
        assert.equal(app.saved(), '<p>text</p><p></p>');
        app.page.load('<p>text more</p><p></p>');
        await app.run(3000);
        assert.equal(app.saved(), '<p>text more</p><p></p>');
        close(t, app);
    }
});

test('a drawing the page has not taken yet is still in what the screen gets', async (t) => {
    const src = 'data:image/svg+xml,a#vaulto-drawing={%22v%22:1,%22id%22:%22d1%22,a';
    const app = await openNewNote(t);
    await app.type('text');
    await app.ready();
    await app.run(8000);
    app.ref.current.applyDrawing({ id: 'd1', src });
    app.page.load('<p>text more</p>');
    await app.run(3000);
    assert.ok(app.saved().includes(src));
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

test('Enter in the title of a note with text: keys the title passed on late stay before the ones typed in the page', async (t) => {
    const app = await openNewNote(t);
    await app.type(' end');
    await app.ready();
    app.focus(app.title);
    await app.run(3000);
    app.ref.current.focusBlockAt(0, 0);
    await app.run(500);
    assert.equal(app.focused(), 'page');
    // "b" went to the title, "o" already to the page: it was "obdy".
    await app.type('o');
    app.ref.current.insertTextAtCaret('b');
    await app.run(100);
    assert.equal(app.page.text(), 'bo end');
    await app.type('dy');
    assert.equal(app.page.text(), 'body end');
    // Several late keys in a row keep their own order too.
    app.ref.current.focusBlockAt(0, 0);
    await app.run(500);
    app.ref.current.insertTextAtCaret('o');
    await app.run(100);
    await app.type(' two ');
    app.ref.current.insertTextAtCaret('n');
    app.ref.current.insertTextAtCaret('e');
    app.ref.current.insertTextAtCaret('\n');
    await app.run(100);
    await app.type('and ');
    assert.equal(app.page.text(), 'one\n two and body end');
});

for (const early of [true, false]) {
    test(`title first, then Enter: the text is typed into the field, not the page (title tapped ${early ? 'before' : 'after'} the page is up)`, async (t) => {
        const app = await openNewNote(t);
        if (!early) await app.ready();
        app.focus(app.title);
        await app.run(500);
        if (early) await app.ready();
        await app.run(3000);
        // Back to the title once more, still without text.
        app.ref.current.focusBlockAt(0, 0);
        assert.equal(app.focused(), app.primer);
        app.focus(app.title);
        await app.run(3000);
        assert.equal(app.focused(), app.title);
        app.ref.current.focusBlockAt(0, 0);
        assert.equal(app.focused(), app.primer);
        await app.type('body ');
        await app.run(3000);
        assert.equal(app.focused(), app.primer);
        assert.equal(plain(app.saved()), 'body ');
        app.ref.current.handleFormat('bold');
        await app.type('one');
        await app.run(3000);
        assert.equal(app.focused(), 'page');
        await app.type(' two');
        await app.run(2000);
        assert.equal(app.page.text(), 'body one two');
        assert.equal(plain(app.saved()), 'body one two');
    });
}

test('title first, then Enter: a key the title passed on late comes first', async (t) => {
    const app = await openNewNote(t);
    await app.ready();
    app.focus(app.title);
    await app.run(3000);
    app.ref.current.focusBlockAt(0, 0);
    await app.type('o');
    app.ref.current.insertTextAtCaret('b');
    await app.type('dy one');
    await app.run(3000);
    await app.type(' two');
    await app.run(2000);
    assert.equal(app.page.text(), 'body one two');
    assert.equal(plain(app.saved()), 'body one two');
});

test('only the title written: a loaded text and leaving work as before', async (t) => {
    const app = await openNewNote(t);
    await app.ready();
    app.focus(app.title);
    await app.run(3000);
    const flushed = app.ref.current.flushPendingChanges();
    await app.run(2000);
    assert.equal(plain(await flushed), '');
    await app.load('<p>heard</p>');
    await app.run(3000);
    assert.equal(app.page.text(), 'heard');
    assert.equal(app.focused(), app.title);
    app.ref.current.focusBlockAt(0, 0);
    await app.run(500);
    await app.type('I ');
    await app.run(2000);
    assert.equal(app.page.text(), 'I heard');
    assert.equal(plain(app.saved()), 'I heard');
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

// ---- The screen saves while the page is busy (1.0.129, ec60c00: "[ ] milk", "eggs",
// "after" was left without "eggs", or as "miggs" with an "e" below "after").

const MARKED = [
    ['[ ] milk\neggs\n\nafter', '☐ milk|☐ eggs|after'],
    ['- milk\neggs\n\nafter', '• milk|• eggs|after'],
    ['1. one\ntwo\n\nafter', '1. one|2. two|after'],
    ['# Head\nbody text', '# Head|body text'],
    ['> said\nmore\n\nafter', '> said|> more|after'],
    ['[ ] молоко\nяйца\n\nпотом', '☐ молоко|☐ яйца|потом'],
];
const close = (t, app) => { app.unmount(); t.mock.timers.reset(); };

test('a save that does not wait for a busy page leaves the typing alone', async (t) => {
    for (const [text, lines] of MARKED) {
        for (const [lag, gap] of [[300, 150], [1100, 400]]) {
            const app = await openNewNote(t, { lag, saves: true });
            await app.ready();
            await app.type(text, gap);
            await app.run(4000 + lag * 40);
            const how = `${JSON.stringify(text)}, page ${lag}, keys ${gap}`;
            assert.ok(app.unanswered > 0, `the page is too slow for the save: ${how}`);
            assert.equal(app.page.lines(), lines, how);
            assert.equal(app.writtenLines(), lines, how);
            close(t, app);
        }
    }
});

test('a save on a busy page leaves alone what is typed into the page itself', async (t) => {
    for (const slow of [300, 700]) {
        let busy = false;
        const app = await openNewNote(t, { lag: () => (busy ? slow : 5), saves: true });
        await app.ready();
        await app.type('one ');
        app.ref.current.handleFormat('bold');
        await app.run(3000);
        assert.equal(app.focused(), 'page');
        busy = true;
        for (const word of ['two ', 'three ', 'four ', 'five ', 'six ', 'seven']) { await app.type(word, 200); await app.run(400); }
        await app.run(20_000);
        assert.ok(app.unanswered > 0, `page ${slow}`);
        assert.equal(app.page.text(), 'one two three four five six seven', `page ${slow}`);
        assert.equal(app.writtenLines(), 'one two three four five six seven', `page ${slow}`);
        close(t, app);
    }
});

test('a key that still reaches the field as focus moves goes in where the typing was', async (t) => {
    for (const lag of [150, 300, 450]) {
        for (const [gap, pause] of [[60, 900], [300, 500], [500, 1500]]) {
            const app = await openNewNote(t, { lag, saves: true, lateKeys: 1 });
            await app.ready();
            await app.type('[ ] milk', gap);
            await app.run(pause);
            await app.type('\n', 10);
            for (let i = 0; i < 1500 && app.focused() === app.primer; i += 1) await app.run(10);
            assert.equal(app.focused(), 'page');
            await app.type('eggs\n\nafter', gap);
            await app.run(3000 + lag * 40);
            assert.equal(app.page.lines(), '☐ milk|☐ eggs|after', `page ${lag}, keys ${gap}, pause ${pause}`);
            assert.equal(app.writtenLines(), '☐ milk|☐ eggs|after', `page ${lag}, keys ${gap}, pause ${pause}`);
            close(t, app);
        }
    }
});

test('focus moving at any place in a list: the key that still reaches the field is where it was typed', async (t) => {
    for (const [text, lines] of MARKED.filter(([text]) => /^(\[ \] м|1|#|>)/.test(text))) {
        const marker = text.indexOf(' ', 1) + (text.startsWith('[') ? 3 : 1);
        for (let at = marker; at < text.length - 1; at += 1) {
            // The slow page for one list only: it is minutes of the test's clock.
            for (const [lag, gap] of text.startsWith('1') ? [[5, 30], [250, 60]] : [[5, 30]]) {
                const app = await openNewNote(t, { lag, saves: true, lateKeys: 1 });
                await app.ready();
                await app.type(text.slice(0, at), 10);
                for (let i = 0; i < 1500 && app.focused() === app.primer; i += 1) await app.run(10);
                await app.type(text.slice(at), gap);
                // Every key is a command of its own to the page: its queue empties, then the save.
                await app.run(4000 + lag * 70);
                const how = `${JSON.stringify(text)}, focus moves after ${at} keys, page ${lag}`;
                // The first Enter of two came late, after the second: to the page that is
                // an empty item, not the end of the list. The words are all in place.
                const swapped = text.startsWith('\n\n', at) && app.page.lines() !== lines;
                const [before, last] = [lines.slice(0, lines.lastIndexOf('|')), lines.slice(lines.lastIndexOf('|') + 1)];
                const mark = before.slice(before.lastIndexOf('|') + 1).split(' ')[0].replace(/\d+/, (n) => String(Number(n) + 1));
                const next = mark.replace(/\d+/, (n) => String(Number(n) + 1));
                const expected = swapped ? `${before}|${mark} |${next} ${last}` : lines;
                assert.equal(app.page.lines(), expected, how);
                assert.equal(app.writtenLines(), expected, how);
                close(t, app);
            }
        }
    }
});

test('Enter goes on with a list, and twice ends it, wherever in the text the page comes up', async (t) => {
    for (const [text, lines] of [...MARKED, ['# Shop\n- milk\neggs\n\n1. one\ntwo', '# Shop|• milk|• eggs|1. one|2. two']]) {
        for (const readyAt of [0, 4, 8, 11, text.length]) {
            const app = await openNewNote(t, { lag: 60, saves: true });
            await app.type(text.slice(0, readyAt));
            await app.ready();
            await app.type(text.slice(readyAt));
            await app.run(4000);
            assert.equal(app.page.lines(), lines, `${JSON.stringify(text)}, page up after ${readyAt} keys`);
            assert.equal(app.writtenLines(), lines);
            close(t, app);
        }
    }
});

test('letters and a line taken back in a list the page has just made', async (t) => {
    for (const lag of [60, 600]) {
        const app = await openNewNote(t, { lag, saves: true });
        await app.ready();
        // Enter twice leaves the list on the page; in the field it is an empty line, taken back.
        await app.type('[ ] milkk\b\neggz\bs\n\n\btea', 60);
        await app.run(4000 + lag * 40);
        assert.equal(app.page.lines(), '☐ milk|☐ eggs|☐ tea', `page ${lag}`);
        assert.equal(app.writtenLines(), '☐ milk|☐ eggs|☐ tea');
        close(t, app);
    }
});

test('a text loaded while the field has the keyboard is not taken for lost words', async (t) => {
    const app = await openNewNote(t, { saves: true });
    await app.ready();
    await app.type('[ ] milk');
    // Undo, another version: the page no longer has what was typed, on purpose.
    await app.load('<p>something else</p>');
    await app.run(6000);
    assert.equal(app.focused(), 'page');
    assert.equal(app.page.lines(), 'something else');
});
