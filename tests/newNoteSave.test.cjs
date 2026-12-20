/**
 * Fast typing into a new note (smoke test of 1.0.126): text typed while the
 * note is being created is saved after the create, the latest text wins and
 * there is never a second note; the keyboard primer (a visible field over the
 * editor) hands over only after a pause in the typing, forwards text that
 * arrives later, and an editor page that does not hold its text yet cannot
 * replace it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createThenCatchUp, waitWhile } = require('../.test-build/newNoteSave/createThenCatchUp');
const {
    primerHandoffWait,
    primerTextAtWordBoundary,
    primerSettleWait,
    PRIMER_SETTLE_MIN_MS,
    PRIMER_SETTLE_QUIET_MS,
    PRIMER_SETTLE_MAX_MS,
    primerTextToForward,
    PRIMER_QUIET_MS,
    primerTextToHtml,
    editorTextCoversPrimer,
    editorFlushTimeoutMs,
    EDITOR_FLUSH_TIMEOUT_MS,
    primerHandoverLanded,
} = require('../.test-build/newNoteSave/keyboardPrimer');

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A model of NoteEditScreen's save path: an in-memory store, the screen's
 * latest text, the creation lock and the pending flag. Writes resolve only
 * when the test releases them, so typing can land at any point.
 */
const makeScreen = () => {
    const store = new Map();
    const writes = [];
    const gates = [];
    const screen = {
        text: '',
        noteId: undefined,
        creating: false,
        pending: false,
        lastSaved: undefined,
        creates: 0,
        store,
        writes,
    };
    const gate = () => new Promise((resolve) => gates.push(resolve));
    screen.release = async () => {
        while (gates.length === 0) await tick();
        gates.shift()();
        await tick();
    };
    screen.releaseAll = async () => {
        for (let i = 0; i < 50; i += 1) {
            if (gates.length) gates.shift()();
            await tick();
        }
    };
    screen.save = async () => {
        const latest = screen.text;
        if (screen.creating) {
            screen.pending = true;
            return;
        }
        if (screen.noteId) {
            if (latest === screen.lastSaved) return;
            writes.push(['update', latest]);
            await gate();
            store.set(screen.noteId, latest);
            screen.lastSaved = latest;
            return;
        }
        screen.creating = true;
        screen.pending = false;
        try {
            const { saved } = await createThenCatchUp({
                read: () => screen.text,
                same: (a, b) => a === b,
                create: async (snapshot) => {
                    writes.push(['create', snapshot]);
                    await gate();
                    screen.creates += 1;
                    const id = `note-${screen.creates}`;
                    store.set(id, snapshot);
                    return id;
                },
                afterCreate: async (id) => {
                    screen.noteId = id;
                    await gate();
                },
                update: async (id, snapshot) => {
                    writes.push(['update', snapshot]);
                    await gate();
                    store.set(id, snapshot);
                },
                takePending: () => {
                    const pending = screen.pending;
                    screen.pending = false;
                    return pending;
                },
            });
            screen.lastSaved = saved;
        } finally {
            screen.creating = false;
        }
    };
    screen.type = (text) => {
        screen.text = text;
        return screen.save();
    };
    return screen;
};

test('text typed while the note is created is saved after the create', async () => {
    const screen = makeScreen();
    const first = screen.type('Smoke126 quick typ');
    screen.type('Smoke126 quick type Kiwi');
    await screen.release(); // create
    await screen.release(); // afterCreate
    await screen.release(); // catch-up write
    await first;
    assert.equal(screen.creates, 1);
    assert.equal(screen.store.get('note-1'), 'Smoke126 quick type Kiwi');
    assert.equal(screen.lastSaved, 'Smoke126 quick type Kiwi');
});

test('a save skipped during the catch-up write is not dropped (1.0.126 regression)', async () => {
    const screen = makeScreen();
    const first = screen.type('Third new note Lemon');
    screen.type('Third new note Lemon Orange');
    await screen.release(); // create
    await screen.release(); // afterCreate
    // The catch-up write of "... Orange" is in flight; the user types on and
    // the debounced save runs while the lock is still held.
    while (screen.writes.length < 2) await tick();
    const late = screen.type('Third new note Lemon Orange Grape Melon');
    await late;
    assert.equal(screen.pending, true, 'the late save only marks a pending update');
    await screen.releaseAll();
    await first;
    assert.equal(screen.creates, 1, 'one note, no duplicate');
    assert.equal(screen.store.get('note-1'), 'Third new note Lemon Orange Grape Melon');
    assert.deepEqual(screen.writes.map(([kind]) => kind), ['create', 'update', 'update']);
});

test('the latest text wins over every earlier snapshot', async () => {
    const screen = makeScreen();
    const first = screen.type('a');
    for (const text of ['ab', 'abc', 'abcd', 'abcde']) {
        screen.type(text);
        await screen.releaseAll();
    }
    await first;
    assert.equal(screen.creates, 1);
    assert.equal(screen.store.get('note-1'), 'abcde');
    assert.equal(screen.lastSaved, 'abcde');
    assert.equal(screen.pending, false);
});

test('a pending save with no new text writes nothing', async () => {
    const screen = makeScreen();
    const first = screen.type('Hello');
    screen.save(); // same text, debounced again
    await screen.releaseAll();
    await first;
    assert.deepEqual(screen.writes, [['create', 'Hello']]);
    assert.equal(screen.pending, false);
});

test('saves after the create update the same note', async () => {
    const screen = makeScreen();
    const first = screen.type('One');
    await screen.releaseAll();
    await first;
    const second = screen.type('One two');
    await screen.releaseAll();
    await second;
    assert.equal(screen.creates, 1);
    assert.equal(screen.store.get('note-1'), 'One two');
});

test('a failed create leaves no note and keeps the text for the next save', async () => {
    let created = 0;
    await assert.rejects(createThenCatchUp({
        read: () => 'text',
        same: (a, b) => a === b,
        create: async () => { throw new Error('db'); },
        update: async () => { created += 1; },
        takePending: () => false,
    }), /db/);
    assert.equal(created, 0);
});

test('a writer that never settles stops after maxRounds', async () => {
    let n = 0;
    const result = await createThenCatchUp({
        read: () => `v${n++}`, // changes on every read
        same: (a, b) => a === b,
        create: async () => 'id',
        update: async () => {},
        takePending: () => true,
        maxRounds: 3,
    });
    assert.equal(result.rounds, 3);
});

// ---- Keyboard primer handover ----------------------------------------------

test('nothing typed, primer focused: it keeps the keyboard until something is typed (A1)', () => {
    // Redroid check of 6a974b4: the empty primer handed over when the page got
    // ready, just as typing began, and "r stone light moon" was lost.
    assert.equal(primerHandoffWait({ now: 1000, text: '', lastTypedAt: null }), null);
    assert.equal(primerHandoffWait({ now: 1000, text: '', lastTypedAt: null, primerFocused: true }), null);
    // Typed, then deleted: still the keyboard's field, still waiting.
    assert.equal(primerHandoffWait({ now: 1000, text: '', lastTypedAt: 990 }), null);
    // Ten seconds later, still nothing typed: still waiting (no timer moves focus).
    assert.equal(primerHandoffWait({ now: 11000, text: '', lastTypedAt: null }), null);
});

test('nothing typed, focus went nowhere: the empty primer hands over at once', () => {
    assert.equal(primerHandoffWait({ now: 1000, text: '', lastTypedAt: null, primerFocused: false }), 0);
});

test('the first keys typed as the page gets ready stay in the primer until a pause (A1)', () => {
    // Page ready at 1000, first key at 1000: the handover waits for the pause.
    assert.equal(primerHandoffWait({ now: 1000, text: 'A', lastTypedAt: 1000 }), null);
    assert.equal(primerHandoffWait({ now: 1500, text: 'Amber river ', lastTypedAt: 1500 }), PRIMER_QUIET_MS);
    assert.equal(primerHandoffWait({ now: 2700, text: 'Amber river ', lastTypedAt: 1500 }), 0);
});

test('typing in progress: the handover waits for a 1.2 s pause', () => {
    assert.equal(PRIMER_QUIET_MS, 1200);
    const now = 5000;
    // A key 100 ms ago: wait until the typing has been quiet long enough.
    assert.equal(primerHandoffWait({ now, text: 'Buy milk ', lastTypedAt: now - 100 }), PRIMER_QUIET_MS - 100);
    // Quiet for long enough: now.
    assert.equal(primerHandoffWait({ now, text: 'Buy milk ', lastTypedAt: now - PRIMER_QUIET_MS }), 0);
});

test('typing that never pauses keeps the primer: focus never moves mid-burst', () => {
    // Ten seconds of continuous typing: still waiting for a pause.
    const now = 11000;
    assert.equal(primerHandoffWait({ now, text: 'a b c d ', lastTypedAt: now - 1 }), PRIMER_QUIET_MS - 1);
});

test('short pauses between bursts (0.3 s, 0.8 s, 1.1 s) do not hand over; 1.2 s does', () => {
    const lastTypedAt = 3000;
    const text = 'Alpha bravo ';
    assert.ok(primerHandoffWait({ now: lastTypedAt + 300, text, lastTypedAt }) > 0);
    assert.ok(primerHandoffWait({ now: lastTypedAt + 800, text, lastTypedAt }) > 0);
    assert.ok(primerHandoffWait({ now: lastTypedAt + 1100, text, lastTypedAt }) > 0);
    assert.equal(primerHandoffWait({ now: lastTypedAt + 1200, text, lastTypedAt }), 0);
});

test('a pause in the middle of a word does not hand over (the keyboard is still composing it)', () => {
    const lastTypedAt = 3000;
    // "X" then a pause: handing over here doubled it ("XXray").
    assert.equal(primerHandoffWait({ now: lastTypedAt + 10000, text: 'X', lastTypedAt }), null);
    assert.equal(primerHandoffWait({ now: lastTypedAt + 10000, text: 'Buy mil', lastTypedAt }), null);
    // The word ended: a space, a line break or punctuation.
    assert.equal(primerHandoffWait({ now: lastTypedAt + 1500, text: 'Xray ', lastTypedAt }), 0);
    assert.equal(primerHandoffWait({ now: lastTypedAt + 1500, text: 'Xray\n', lastTypedAt }), 0);
    assert.equal(primerHandoffWait({ now: lastTypedAt + 1500, text: 'Done.', lastTypedAt }), 0);
});

test('word boundary detection', () => {
    assert.equal(primerTextAtWordBoundary(''), true);
    assert.equal(primerTextAtWordBoundary('word '), true);
    assert.equal(primerTextAtWordBoundary('word,'), true);
    assert.equal(primerTextAtWordBoundary('word?'), true);
    assert.equal(primerTextAtWordBoundary('word'), false);
    assert.equal(primerTextAtWordBoundary('слово'), false);
    assert.equal(primerTextAtWordBoundary('123'), false);
});

test('primer text becomes editor paragraphs, escaped', () => {
    assert.equal(primerTextToHtml(''), '<p></p>');
    assert.equal(primerTextToHtml('Buy milk'), '<p>Buy milk</p>');
    assert.equal(primerTextToHtml('a < b & c\n\nnext'), '<p>a &lt; b &amp; c</p><p></p><p>next</p>');
});

test('an editor report older than the primer text does not replace it', () => {
    // The empty page, or a page that loaded with the start of the text.
    assert.equal(editorTextCoversPrimer('', 'Quick brown fox'), false);
    assert.equal(editorTextCoversPrimer('Quick bro', 'Quick brown fox'), false);
    // The page holds the text (whitespace and line breaks aside), or more.
    assert.equal(editorTextCoversPrimer('Quick brown fox', 'Quick brown fox'), true);
    assert.equal(editorTextCoversPrimer('Quick\n\nbrown fox jumps', 'Quick\nbrown fox'), true);
    assert.equal(editorTextCoversPrimer('anything', ''), true);
});

test('primer text arriving after the handover is forwarded once', () => {
    let state = { forwarded: 'Smoke126 quick typ' };
    let step = primerTextToForward(state.forwarded, 'Smoke126 quick type');
    assert.deepEqual(step, { insert: 'e', forwarded: 'Smoke126 quick type' });
    step = primerTextToForward(step.forwarded, 'Smoke126 quick type Kiwi');
    assert.equal(step.insert, ' Kiwi');
    // The same text reported again types nothing.
    assert.equal(primerTextToForward(step.forwarded, step.forwarded).insert, '');
});

test('an autocorrected word is not typed twice', () => {
    const step = primerTextToForward('teh', 'the');
    assert.deepEqual(step, { insert: '', forwarded: 'the' });
    assert.equal(primerTextToForward(step.forwarded, 'the cat').insert, ' cat');
});

test('a save waits for the primer text to settle, within bounds', () => {
    const startedAt = 10000;
    // Nothing typed lately: the minimum wait.
    assert.equal(primerSettleWait({ now: startedAt, startedAt, lastTypedAt: null }), PRIMER_SETTLE_MIN_MS);
    assert.equal(primerSettleWait({ now: startedAt + PRIMER_SETTLE_MIN_MS, startedAt, lastTypedAt: 1000 }), 0);
    // A key arrived 50 ms ago, past the minimum: wait for the quiet time.
    const now = startedAt + 400;
    assert.equal(primerSettleWait({ now, startedAt, lastTypedAt: now - 50 }), PRIMER_SETTLE_QUIET_MS - 50);
    // Keys that keep coming: never past the maximum.
    assert.equal(primerSettleWait({ now: startedAt + PRIMER_SETTLE_MAX_MS - 20, startedAt, lastTypedAt: startedAt + PRIMER_SETTLE_MAX_MS - 21 }), 20);
    assert.equal(primerSettleWait({ now: startedAt + PRIMER_SETTLE_MAX_MS, startedAt, lastTypedAt: startedAt + PRIMER_SETTLE_MAX_MS }), 0);
});

// ---- After the handover / leaving ------------------------------------------

test('the page answering the handover makes its later reports the note (L6)', () => {
    // Redroid check of 6a974b4: words typed into the editor after the handover
    // were not saved. Once the page says it holds the primer text, the primer
    // owns nothing any more.
    assert.equal(primerHandoverLanded({ action: 'replace', before: 0, typed: 18, after: 18 }), true);
    assert.equal(primerHandoverLanded({ action: 'prepend' }), true);
    assert.equal(primerHandoverLanded({ action: 'none' }), true);
    // No editor yet, or a script error: the text is not in the page.
    assert.equal(primerHandoverLanded({ action: 'no-editor' }), false);
    assert.equal(primerHandoverLanded({ action: 'error', message: 'x' }), false);
    assert.equal(primerHandoverLanded(null), false);
    assert.equal(primerHandoverLanded('replace'), false);
});

test('a save waits longer while the primer settles than the plain WebView timeout (L2)', () => {
    assert.equal(editorFlushTimeoutMs(false), EDITOR_FLUSH_TIMEOUT_MS);
    // The settle wait (at most PRIMER_SETTLE_MAX_MS) fits inside the timeout,
    // with the plain WebView allowance on top.
    assert.ok(editorFlushTimeoutMs(true) >= PRIMER_SETTLE_MAX_MS + EDITOR_FLUSH_TIMEOUT_MS);
});

test('leaving waits for a running creation, within a bound', async () => {
    let busy = true;
    setTimeout(() => { busy = false; }, 30);
    const started = Date.now();
    assert.equal(await waitWhile(() => busy, 1000, 5), true);
    assert.ok(Date.now() - started < 1000);
    // A creation that never ends: gives up after the bound.
    const t0 = Date.now();
    assert.equal(await waitWhile(() => true, 60, 5), false);
    assert.ok(Date.now() - t0 >= 60);
    // Not busy: no wait.
    assert.equal(await waitWhile(() => false, 1000), true);
});

test('leaving during the creation: the note holds the full text when the screen goes (L2)', async () => {
    const screen = makeScreen();
    // The debounced save of "Plu" creates the note (slow under load)...
    const creating = screen.type('Plu');
    await tick();
    // ...the rest arrives and Back is pressed while it runs.
    screen.text = 'Plum pear quince';
    const leaving = (async () => {
        await screen.save();
        const done = await waitWhile(() => screen.creating, 1000, 1);
        return done;
    })();
    await screen.releaseAll();
    assert.equal(await leaving, true);
    await creating;
    assert.equal(screen.store.size, 1);
    assert.equal([...screen.store.values()][0], 'Plum pear quince');
});
