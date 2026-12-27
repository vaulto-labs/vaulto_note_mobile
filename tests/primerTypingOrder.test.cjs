/**
 * Typing into a new note while its editor page loads and takes over (redroid
 * check of 5b2e018, D-1): "ZZtyp one two three" was saved as "ne otwo three
 * ZZtyp". A model of the phone moves every key against every stage of the
 * handover, with a slow page and a slow app; the scripts sent to the page run
 * on a real ProseMirror document. The note must hold exactly what was typed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EditorState, TextSelection } = require('prosemirror-state');
const { schema } = require('prosemirror-schema-basic');
const { splitBlock, toggleMark } = require('prosemirror-commands');
const primer = require('../.test-build/newNoteSave/keyboardPrimer');

/** An editor page: ProseMirror's document without a DOM. */
const makePage = (paragraphs = ['']) => {
    const node = (text) => schema.nodes.paragraph.create(null, text ? schema.text(text) : null);
    let state = EditorState.create({ doc: schema.nodes.doc.create(null, paragraphs.map(node)) });
    let focused = false;
    const messages = [];
    const view = {
        get state() { return state; },
        dispatch: (tr) => { state = state.apply(tr); },
        focus: () => { focused = true; },
        hasFocus: () => focused,
    };
    const run = (command) => command(state, view.dispatch);
    const editor = { view, commands: { splitBlock: () => run(splitBlock) } };
    const window = { ReactNativeWebView: { postMessage: (data) => messages.push(JSON.parse(data)) } };
    const document = { querySelector: () => ({ editor }) };
    return {
        view,
        messages,
        run,
        js: (code) => new Function('window', 'document', code)(window, document),
        text: () => state.doc.textBetween(0, state.doc.content.size, '\n'),
        caret: () => state.doc.textBetween(0, state.selection.head, '\n').length,
        // A key from the keyboard once Android focus is on the page.
        key: (key) => {
            if (!focused) return;
            if (key === '\b') {
                const { $head, head } = state.selection;
                if ($head.parentOffset > 0) view.dispatch(state.tr.delete(head - 1, head));
                else if ($head.before() > 0) view.dispatch(state.tr.join($head.before()));
            } else if (key === '\n') run(splitBlock);
            else view.dispatch(state.tr.insertText(key));
        },
    };
};

const apply = (text, key) => (key === '\b' ? text.slice(0, -1) : text + key);
const typedText = (keys) => keys.reduce((text, { key }) => apply(text, key), '');

/** Words typed with `gap` ms between them and 40 ms between their keys. */
const words = (list, gap, from = 0) => {
    const keys = [];
    let at = from;
    for (const word of list) {
        for (const key of [...word, ' ']) {
            keys.push({ at, key });
            at += 40;
        }
        at += gap;
    }
    return keys;
};

/**
 * The phone. Keys go to whatever holds Android focus. The app's thread and the
 * page each work through their own queue, the page taking `pageLag` ms for the
 * handover. `wait` decides about a handover by itself; `commandAt` is a toolbar
 * button. `pageFirst` false is the order up to 1.0.128: focus moves at once and
 * a key that comes before the page set its caret is lost.
 */
const typeOnPhone = ({ keys, readyAt, pageLag, jsLag = 5, wait, commandAt = null, command = null, pageFirst = true }) => {
    const page = makePage();
    const events = [];
    let order = 0;
    const at = (time, run) => { events.push({ time, order: order += 1, run }); };
    let clock = 0;
    let jsFree = 0;
    let pageFree = 0;
    const js = (time, run) => {
        jsFree = Math.max(jsFree, time) + jsLag;
        at(jsFree, run);
    };
    const toPage = (run, lag = 5) => {
        pageFree = Math.max(pageFree, clock) + lag;
        at(pageFree, run);
    };
    let nativeText = '';
    let androidFocus = 'primer';
    let text = '';
    let forwarded = null;
    let lastTypedAt = null;
    let ready = false;
    let landed = false;
    let moved = false;
    let mark = 'none';
    let token = 0;
    const moveFocus = () => {
        if (moved) return;
        const left = primer.primerFocusMoveWait({ landed, lastTypedAt, now: clock });
        if (left === null) return;
        if (left > 0) { at(clock + left, () => js(clock, moveFocus)); return; }
        if (mark === 'none') {
            mark = 'asked';
            const asked = token += 1;
            toPage(() => {
                page.js(primer.buildPrimerMarkJs(asked));
                js(clock, () => { if (mark === 'asked' && asked === token) { mark = 'answered'; moveFocus(); } });
            });
            return;
        }
        if (mark !== 'answered') return;
        moved = true;
        androidFocus = 'page';
    };
    const handOver = () => {
        if (forwarded !== null || !ready) return;
        forwarded = text;
        const script = primer.buildPrimerHandoverJs({ token: 1, text, focus: true, selection: { start: text.length, end: text.length } });
        toPage(() => {
            page.js(script);
            const action = page.messages.at(-1).payload;
            js(clock, () => { landed = primer.primerHandoverLanded(action); moveFocus(); });
        }, pageLag);
        if (!pageFirst) { moved = true; androidFocus = 'page'; }
    };
    const check = () => {
        if (forwarded !== null || !ready) return;
        const left = wait({ now: clock, text, lastTypedAt, primerFocused: true });
        if (left === null) return;
        if (left > 0) at(clock + left, () => js(clock, check));
        else handOver();
    };
    for (const { at: time, key } of keys) {
        at(time, () => {
            // The page takes keys ahead of the scripts waiting for it.
            if (androidFocus === 'page') { at(clock + 2, () => page.key(key)); return; }
            nativeText = apply(nativeText, key);
            const seen = nativeText;
            js(clock, () => {
                text = seen;
                lastTypedAt = clock;
                if (forwarded === null) { check(); return; }
                const edit = primer.primerEdit(forwarded, text);
                forwarded = text;
                const late = moved;
                mark = 'none';
                if (edit) toPage(() => page.js(primer.buildPrimerEditJs(edit, late)));
                moveFocus();
            });
        });
    }
    at(readyAt, () => js(clock, () => { ready = true; check(); }));
    if (commandAt !== null) {
        at(commandAt, () => js(clock, () => {
            handOver();
            if (command) toPage(() => page.run(command));
        }));
    }
    while (events.length) {
        events.sort((a, b) => a.time - b.time || a.order - b.order);
        const next = events.shift();
        clock = next.time;
        next.run();
    }
    return { note: forwarded === null ? text : page.text(), moved, page };
};

const LIST = ['ZZtyp', 'one', 'two', 'three', 'four', 'five'];

/** Every pause, page start and page delay; returns the notes that differ. */
const pauseSweep = (wait, pageFirst) => {
    let runs = 0;
    const wrong = [];
    for (const gap of [0, 300, 700, 1000, 1200, 1300, 1600, 2000, 3000]) {
        for (let readyAt = 0; readyAt <= 6000; readyAt += 500) {
            for (const pageLag of [20, 300, 900, 1900, 3400]) {
                const keys = words(LIST, gap);
                const { note } = typeOnPhone({ keys, readyAt, pageLag, wait, pageFirst });
                runs += 1;
                if (note !== typedText(keys)) wrong.push({ gap, readyAt, pageLag, note });
            }
        }
    }
    return { runs, wrong };
};

/** The rule up to 1.0.128: 1.2 s of quiet at the end of a word. */
const waitUntil128 = ({ now, text, lastTypedAt }) => {
    if (!text || !/\s$/.test(text)) return null;
    return Math.max(0, lastTypedAt + 1200 - now);
};

test('typing with pauses of 0 to 3 s: the note is what was typed, whenever the page gets ready', () => {
    // The order of the handover does not matter here: with the focus on the
    // primer there is none. (Up to 1.0.128 this rule let one start.)
    const { runs, wrong } = pauseSweep(primer.primerHandoffWait, false);
    assert.equal(runs, 585);
    assert.deepEqual(wrong.slice(0, 3), [], `${wrong.length} of ${runs} notes differ`);
});

test('the model shows the defect with the rule up to 1.0.128', () => {
    const { wrong } = pauseSweep(waitUntil128, false);
    assert.ok(wrong.length > 100, `only ${wrong.length} notes differ`);
});

test('a toolbar button at any moment of the typing: nothing lost, nothing moved', () => {
    let runs = 0;
    let moves = 0;
    const samples = {
        words: words(LIST, 350),
        'long pauses': words(LIST.slice(0, 4), 1500),
        deleting: [...words(['alpha', 'bravo'], 200), ...[...'\b\b\b\bxy\b\bz '].map((key, i) => ({ at: 1400 + i * 90, key }))],
        lines: [...'ab\ncd\n\nef\b\b\bgh'].map((key, i) => ({ at: i * 130, key })),
        'right to left': words(['שלום', 'עולם', 'מה'], 400),
    };
    for (const [name, keys] of Object.entries(samples)) {
        const end = keys.at(-1).at + 400;
        for (let commandAt = 0; commandAt <= end; commandAt += 95) {
            for (const pageLag of [5, 250, 900, 3400]) {
                for (const jsLag of [1, 25]) {
                    const run = typeOnPhone({
                        keys, readyAt: 0, pageLag, jsLag, wait: primer.primerHandoffWait, commandAt, command: toggleMark(schema.marks.strong),
                    });
                    runs += 1;
                    moves += run.moved ? 1 : 0;
                    assert.equal(run.note, typedText(keys), `${name}: button at ${commandAt}, page ${pageLag}, app ${jsLag}`);
                    assert.equal(run.page.caret(), run.note.length, 'the caret is after the last typed character');
                }
            }
        }
    }
    assert.ok(runs > 1000);
    assert.equal(moves, runs, 'focus reaches the page in the end');
});

test('focus moves only after the page answered and the keys are quiet', () => {
    assert.equal(primer.primerFocusMoveWait({ landed: false, lastTypedAt: null, now: 9000 }), null);
    assert.equal(primer.primerFocusMoveWait({ landed: true, lastTypedAt: null, now: 9000 }), 0);
    assert.equal(primer.primerFocusMoveWait({ landed: true, lastTypedAt: 8900, now: 9000 }), primer.PRIMER_FOCUS_QUIET_MS - 100);
    assert.equal(primer.primerFocusMoveWait({ landed: true, lastTypedAt: 8000, now: 9000 }), 0);
});

// ---- Edits repeated in the page ----------------------------------------------

const handedOver = (text, selection) => {
    const page = makePage();
    page.js(primer.buildPrimerHandoverJs({ token: 1, text, focus: true, selection }));
    return page;
};
const repeat = (page, before, after) => {
    const edit = primer.primerEdit(before, after);
    if (edit) page.js(primer.buildPrimerEditJs(edit));
};

test('autocorrect, composing, paste and edits in the middle arrive as one edit', () => {
    const steps = [
        'teh', 'teh ', 'the ', 'the ca', 'the cat', 'the cats ', 'the cat ', 'the big cat ', 'the big cat\nsat on\na mat',
        'the big cat\nsat on a mat', 'the cat\nsat on a mat', 'the cat sat\n\non a mat', '', 'да', 'да 👍', 'да 👋', 'да ', 'مرحبا بك', 'مرحبا يا بك', 'aa', 'aaa', 'aa', 'a',
    ];
    const page = handedOver(steps[0], null);
    for (let i = 1; i < steps.length; i += 1) {
        repeat(page, steps[i - 1], steps[i]);
        assert.equal(page.text(), steps[i]);
    }
});

test('an edit never cuts an emoji in half', () => {
    const edit = primer.primerEdit('a👍', 'a👋');
    assert.deepEqual([edit.removed, edit.inserted], ['👍', '👋']);
    assert.equal(primer.primerEdit('same', 'same'), null);
});

test('random edits after the handover keep both texts equal', () => {
    let seed = 7;
    const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const pieces = ['a', 'b ', 'слово ', '\n', '👍', 'אב', 'a\nb', ' '];
    let text = 'start here';
    const page = handedOver(text, null);
    for (let i = 0; i < 3000; i += 1) {
        const from = random(text.length + 1);
        const to = Math.min(text.length, from + (random(3) === 0 ? random(6) : 0));
        const next = text.slice(0, from) + (random(4) === 0 ? '' : pieces[random(pieces.length)]) + text.slice(to);
        if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(next)) continue;
        repeat(page, text, next);
        text = next;
        assert.equal(page.text(), text, `step ${i}`);
    }
});

test('typing after an inserted line goes in at the caret, and so does its deletion', () => {
    const page = handedOver('photo:', null);
    // The command put a line of its own after the text, the caret below it.
    page.run(splitBlock);
    page.key('#');
    page.run(splitBlock);
    repeat(page, 'photo:', 'photo:x');
    repeat(page, 'photo:x', 'photo:xy');
    repeat(page, 'photo:xy', 'photo:x');
    assert.equal(page.text(), 'photo:\n#\nx');
});

test('a key that reached the primer as focus moved goes before the keys typed into the page', () => {
    const cases = [
        ['one t', 'one tw', 'o ', 'one two '],
        ['one ', 'one\u0020', 'two', 'one two'],
        ['one tt', 'one t', 'wo', 'one two'],
        ['one', 'one\n', 'two', 'one\ntwo'],
        ['teh ', 'the ', 'cat', 'the cat'],
        ['one tq', 'one tw', 'o', 'one two'],
    ];
    for (const [before, after, keys, expected] of cases) {
        const page = handedOver(before, null);
        page.js(primer.buildPrimerMarkJs(1));
        [...keys].forEach(page.key);
        const edit = primer.primerEdit(before, after);
        if (edit) page.js(primer.buildPrimerEditJs(edit, true));
        assert.equal(page.text(), expected);
        assert.equal(page.caret(), expected.length);
    }
});

test('the caret and the selection go over from the primer', () => {
    assert.equal(handedOver('one two\nthree', { start: 3, end: 3 }).caret(), 3);
    assert.equal(handedOver('one two\nthree', { start: 9, end: 9 }).caret(), 9);
    assert.equal(handedOver('one two\nthree', null).caret(), 13);
    // Out of date (longer text a moment ago): the end.
    assert.equal(handedOver('one', { start: 9, end: 9 }).caret(), 3);
    const page = handedOver('one two', { start: 4, end: 7 });
    page.run(toggleMark(schema.marks.strong));
    assert.equal(page.view.state.doc.toString(), 'doc(paragraph("one ", strong("two")))');
    // Typed in the middle after the handover: the caret stays there.
    const middle = handedOver('one two', { start: 3, end: 3 });
    repeat(middle, 'one two', 'oneX two');
    assert.equal(middle.text(), 'oneX two');
    assert.equal(middle.caret(), 4);
    assert.ok(middle.view.state.selection instanceof TextSelection);
});

test('bold switched on before the next word applies to the keys repeated after it', () => {
    const page = handedOver('one ', null);
    page.run(toggleMark(schema.marks.strong));
    repeat(page, 'one ', 'one t');
    repeat(page, 'one t', 'one tw');
    assert.equal(page.view.state.doc.toString(), 'doc(paragraph("one ", strong("tw")))');
});

test('the handover is idempotent and never overwrites what the page has', () => {
    const page = handedOver('one two', null);
    page.js(primer.buildPrimerHandoverJs({ token: 1, text: 'one two', focus: false }));
    assert.equal(page.text(), 'one two');
    page.js(primer.buildPrimerHandoverJs({ token: 2, text: 'one two', focus: false }));
    assert.equal(page.text(), 'one two');
    const other = makePage(['typed there']);
    other.js(primer.buildPrimerHandoverJs({ token: 1, text: 'one', focus: false }));
    assert.equal(other.text(), 'one\ntyped there');
});

test('the page as it was before the handover, looked at again after it, is not an edit', () => {
    const gate = { before: '<p></p>' };
    // Every render until the page is asked again (755662c: the note was deleted).
    assert.equal(primer.isReportFromBeforeHandover(gate, '<p></p>'), true);
    assert.equal(primer.isReportFromBeforeHandover(gate, '<p></p>'), true);
    assert.equal(primer.isReportFromBeforeHandover(gate, '<p>one two</p>'), false);
    // From then on an empty page is the user's deletion.
    assert.equal(primer.isReportFromBeforeHandover(gate, '<p></p>'), false);
    assert.equal(primer.isReportFromBeforeHandover({ before: null }, '<p></p>'), false);
});

// ---- Lists, and the check before focus moves ----------------------------------

test('the lines after a marker go on with it until an empty one', () => {
    const lists = (text) => primer.primerLists(text, primer.primerMarkers(text)).map(({ line, items, ends }) => [line, items, ends]);
    assert.deepEqual(lists('- milk'), [[0, 0, false]]);
    assert.deepEqual(lists('- milk\neggs\n\nafter'), [[0, 1, true]]);
    // The caret waits in the next, still empty item.
    assert.deepEqual(lists('Shop\n1. one\n'), [[1, 1, false]]);
    // Marked by hand: only those lines.
    assert.deepEqual(lists('- milk\n- eggs\n5-7 pm'), [[0, 0, false], [1, 0, false]]);
    // The empty line is gone when the next list is made.
    assert.deepEqual(lists('# Head\n- a\n\n[ ] b\nc'), [[0, 0, false], [1, 0, true], [2, 1, false]]);
    // Lines that stood below when the marker was typed are not its items.
    assert.deepEqual(primer.primerLists('- a\nb\nold', [{ line: 0, below: 1 }]), [{ line: 0, items: 1, ends: false }]);
});

test('before focus moves the page is checked for the words typed', () => {
    const mark = (page, text) => { page.js(primer.buildPrimerMarkJs(1, text)); return page.messages.at(-1).payload; };
    const page = handedOver('one two', null);
    assert.deepEqual(mark(page, 'one two'), { action: 'mark', token: 1 });
    // More than was typed (a transcript) is not a loss.
    page.view.dispatch(page.view.state.tr.insertText('said ', 1));
    assert.equal(mark(page, 'one two').restored, undefined);
    assert.equal(page.text(), 'said one two');
    // A word is missing: the typed text is the note.
    const short = handedOver('one two', null);
    assert.equal(mark(short, 'one two\nthree four').restored, true);
    assert.equal(short.text(), 'one two\nthree four');
    assert.equal(short.caret(), short.text().length);
    // Not asked to check: only the mark.
    const other = handedOver('one two', null);
    assert.equal(mark(other, null).restored, undefined);
    assert.equal(other.text(), 'one two');
});

test('a late key does not go to a mark that is no longer where the typing ended', () => {
    const page = handedOver('one\ntwo', null);
    page.js(primer.buildPrimerMarkJs(1));
    // Another text since: the mark is some place in it, the caret at its end.
    const { state } = page.view;
    page.view.dispatch(state.tr.insertText('longer ', 1));
    page.js(primer.buildPrimerEditJs(primer.primerEdit('one\ntwo', 'one\ntwo!'), true));
    assert.equal(page.text(), 'longer one\ntwo!');
});

// ---- A text loaded by the app -------------------------------------------------

test('the screen echoing the primer is told from a text loaded by the app', () => {
    const now = '<p>one two three</p>';
    const reported = ['<p>one</p>', '<p>one twoo</p>'];
    // The same text, an older report, the start of it, the blank start.
    assert.equal(primer.isPrimerEcho('<p>one two three </p>', now, reported), true);
    assert.equal(primer.isPrimerEcho('<p>one twoo</p>', now, reported), true);
    assert.equal(primer.isPrimerEcho('<p>one two</p>', now, reported), true);
    assert.equal(primer.isPrimerEcho('<p></p>', now, []), true);
    // A transcript, a version, formatting, a drawing.
    assert.equal(primer.isPrimerEcho('<p>one two three</p><p>said aloud</p>', now, reported), false);
    assert.equal(primer.isPrimerEcho('<ul><li><p>one two three</p></li></ul>', now, reported), false);
    assert.equal(primer.isPrimerEcho('<p>one two three</p><img src="x">', now, reported), false);
    // Undo asks for an older text on purpose.
    assert.equal(primer.isPrimerEcho('<p>one</p>', now), false);
    assert.equal(primer.isPrimerEcho('<p></p>', now), false);
});
