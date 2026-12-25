// The page of the editor is seconds behind the app and typing goes on without a pause while a
// text comes to the open note (a transcript, another device): it is there once, every word is
// there once and in order, and the note is not sent to the page over and over. Production
// screen, editor, hook and database (tests/noteScreenApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const HEARD = 'And so, my fellow Americans, ask not what your country can do for you.';
const plain = (html) => (html ?? '').replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '').trim();
const RUNS = Number(process.env.ARRIVAL_RUNS || 30);

const random = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** `lag`, `heard`: ms from the app to the page and back; `at`: the key before which the text comes. */
const play = async (t, { from, original, lag, heard, every, at, pause = 100, early = false, words = 14, react = { render: 0, effects: 0 } }) => {
    const app = await openApp(t);
    app.newEditorEachRender = true;
    let id;
    let screen;
    if (from === 'a shared file') {
        screen = await app.share();
        if (!early) await screen.ready();
        for (let i = 0; i < 100 && !app.answer; i += 1) await app.run(100);
        assert.ok(app.answer, 'the recording was sent');
        if (!early) await app.run(1500);
        id = app.list()[0].id;
    } else {
        ({ id } = await app.notes().createNote({ title: 'Plan', content: original }));
        await app.run(300);
        screen = await app.open({ noteId: id });
        await screen.ready();
        await app.run(800);
        if (from === 'a transcript') {
            screen.find('VoiceRecorder').props.onFinish({ uri: 'file:///cache/voice.m4a', duration: 4 }, true);
            await app.run(1500);
        }
    }
    const page = screen.page();
    let loads = 0;
    const { load } = page;
    page.load = (html) => { loads += 1; load(html); };
    Object.assign(app, { pageLag: lag, reportLag: heard, reactLag: react });
    // The page is up, and is typed in before the app has heard of it.
    if (early) await screen.ready();
    await screen.focus();
    const typed = Array.from({ length: words }, (_, i) => `t2w${i + 1}`);
    const keys = [...(original ? ' ' : '') + typed.join(' ')];
    for (const [index, key] of keys.entries()) {
        if (index === at) {
            if (from === 'another device') void app.notes().updateNoteWith(id, (note) => ({ content: `${note.content}<p>${HEARD}</p>` }));
            else app.answer(HEARD);
            await settle();
        }
        // A text from another device waits for the keyboard to close: it does, and typing goes on.
        if (from === 'another device' && index === at + 3) {
            await screen.focus(false);
            await app.run(pause, 20);
            await screen.focus();
        }
        page.key(key);
        await settle();
        await app.run(typeof every === 'function' ? every() : every, 20);
    }
    await app.run(12000, 100);
    await screen.focus(false);
    // The page gets through all it was asked meanwhile.
    for (let i = 0; i < 600 && page.free > Date.now(); i += 1) await app.run(1000, 200);
    await app.run(20000, 100);
    const shown = screen.text();
    await screen.back();
    for (let i = 0; i < 300 && !screen.left; i += 1) await app.run(100);
    await app.run(8000, 100);
    return { shown, saved: plain(await app.stored(id)), loads, typed, adopts: page.adopts };
};

const problemsOf = ({ shown, saved, loads, typed }, original) => {
    const problems = [];
    for (const [where, text] of [['on screen', shown], ['saved', saved]]) {
        const all = text.match(/t2w\d*/g) ?? [];
        // The words in order; nothing else is made of their pieces.
        if (all.join(' ') !== typed.join(' ')) problems.push(`${where}, words: ${all.join(' ')}`);
        if (text.split(HEARD).length !== 2) problems.push(`${where}, the text that came: ${text}`);
        if (original && text.split('start').length !== 2) problems.push(`${where}, the note's own text: ${text}`);
        if (text.replace(HEARD, '').replace('start', '').replace(/t2w\d+/g, '').trim()) problems.push(`${where}, something else: ${text}`);
    }
    if (loads > 1) problems.push(`the note was loaded into the page ${loads} times`);
    return problems;
};

for (const from of ['a shared file', 'a transcript', 'another device']) for (const lag of [300, 1500, 4000]) {
    test(`typing without a pause while a text comes in: ${from}, page ${lag} ms behind`, async (t) => {
        const original = from === 'a shared file' ? '' : '<p>start</p>';
        const result = await play(t, { from, original, lag: lag / 3, heard: lag, every: 200, at: 6 });
        assert.deepEqual(problemsOf(result, original), []);
    });
}

test(`${RUNS} random orders of the page's lag, the arrival and the typing`, async (t) => {
    const failed = [];
    for (let seed = 1; seed <= RUNS; seed += 1) {
        await t.test(`order ${seed}`, async (sub) => {
            const next = random(seed);
            const pick = (list) => list[Math.floor(next() * list.length)];
            const from = pick(['a shared file', 'a transcript', 'another device']);
            const [lag, heard, pace] = [pick([20, 300, 1000, 4000]), pick([0, 300, 1000, 4000]), pick([40, 120, 300, 700])];
            const plan = {
                from,
                original: from === 'a shared file' ? '' : pick(['<p>start</p>', '<p>start</p>', '<p>start</p><p></p>']),
                lag: () => next() * lag, heard: () => next() * heard, every: () => 20 + next() * pace,
                at: Math.floor(next() * 40), words: 14, pause: pick([40, 400, 1500]), early: from === 'a shared file' && next() < 0.5,
                react: pick([{ render: 0, effects: 0 }, { render: 0, effects: 0 }, { render: 400, effects: 700 }]),
            };
            const problems = problemsOf(await play(sub, plan), plan.original);
            if (problems.length) failed.push(`${seed} (${from}, ${lag}/${heard}/${pace}, key ${plan.at}): ${problems.join('; ')}`);
        });
    }
    assert.deepEqual(failed, [], `${failed.length} of ${RUNS}`);
});
