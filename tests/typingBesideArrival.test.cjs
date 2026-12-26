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

const NEWS = 'Dinner is at eight.';
/**
 * The text is on the page; the person types in it or deletes a part of it while the database is
 * still busy with it. `write`: ms a write takes; `wait`: ms from the text to the first key;
 * `place`: where in the text; `act`: 'type', 'delete'; `news`: another device adds a new text
 * meanwhile; `leaves`: Back right after the last key.
 */
const playInside = async (t, { from, write, wait, place, act, news, leaves, lag = 100, every = 200 }) => {
    const app = await openApp(t);
    app.newEditorEachRender = true;
    let id;
    let screen;
    const slow = () => {
        app.device.hook.before = async (sql) => {
            const ms = typeof write === 'function' ? write() : write;
            if (ms > 0 && /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) await new Promise((resolve) => { setTimeout(resolve, ms); });
        };
    };
    if (from === 'a shared file') {
        slow();
        screen = await app.share();
        await screen.ready();
        for (let i = 0; i < 600 && !app.answer; i += 1) await app.run(100);
        assert.ok(app.answer, 'the recording was sent');
    } else {
        ({ id } = await app.notes().createNote({ title: 'Plan', content: '<p>start</p>' }));
        await app.run(300);
        screen = await app.open({ noteId: id });
        await screen.ready();
        await app.run(800);
        slow();
        if (from === 'a transcript') {
            screen.find('VoiceRecorder').props.onFinish({ uri: 'file:///cache/voice.m4a', duration: 4 }, true);
            for (let i = 0; i < 600 && !app.answer; i += 1) await app.run(100);
        }
    }
    app.pageLag = lag;
    app.reportLag = lag;
    if (from === 'another device') void app.notes().updateNoteWith(id, (note) => ({ content: `${note.content}<p>${HEARD}</p>` }));
    else app.answer(HEARD);
    for (let i = 0; i < 3000 && !screen.text().includes(HEARD); i += 1) await app.run(100, 50);
    assert.ok(screen.text().includes(HEARD), 'the text came');
    await app.run(wait, 50);
    const page = screen.page();
    await screen.focus();
    const own = from === 'a shared file' ? '' : 'start\n';
    let now = HEARD;
    const change = (next) => { page.edit(page.html().replace(now, next)); now = next; };
    const steps = act === 'delete' ? 8 : 30;
    const typed = Array.from({ length: 10 }, (_, i) => `k${i}`).join(' ').slice(0, steps);
    // Another device has the note only once it is stored here.
    let isSent = !news;
    const sendNews = () => {
        if (isSent || !app.list()[0]) return;
        isSent = true;
        void app.notes().updateNoteWith(app.list()[0].id, (note) => ({ content: `${note.content}<p>${NEWS}</p>` }));
    };
    for (let i = 0; i < steps; i += 1) {
        if (i >= 4) sendNews();
        change(act === 'delete' ? now.slice(0, place) + now.slice(place + 1) : now.slice(0, place + i) + (typed[i] ?? '.') + now.slice(place + i));
        await settle();
        await app.run(every, 50);
    }
    for (let i = 0; i < 600 && !isSent; i += 1) { await app.run(100); sendNews(); }
    let shown = null;
    if (!leaves) {
        await app.run(3000, 100);
        await screen.focus(false);
        await app.run(150000, 250);
        shown = screen.text();
    }
    await screen.back();
    for (let i = 0; i < 1200 && !screen.left; i += 1) await app.run(100);
    assert.ok(screen.left, 'the note is closed');
    await app.run(150000, 250);
    const saved = plain(await app.stored(app.list()[0].id));
    const problems = [];
    for (const [where, text] of [...(shown === null ? [] : [['on screen', shown]]), ['saved', saved]]) {
        const rest = news ? text.replace(NEWS, '').trim() : text;
        if (rest !== `${own}${now}`.trim()) problems.push(`${where}: ${JSON.stringify(text)}, not ${JSON.stringify(now)}`);
        if (news && text.split(NEWS).length !== 2) problems.push(`${where}, the new text: ${JSON.stringify(text)}`);
    }
    return problems;
};

for (const from of ['a shared file', 'a transcript', 'another device']) for (const act of ['type', 'delete']) for (const leaves of [false, true]) {
    test(`the text that came is changed inside while it is still being saved: ${from}, ${act}${leaves ? ', then Back' : ''}`, async (t) => {
        assert.deepEqual(await playInside(t, { from, act, leaves, write: 1500, wait: 200, place: 30 }), []);
    });
}

for (const from of ['a shared file', 'another device']) {
    test(`a new text from another device stays beside words typed inside the one before: ${from}`, async (t) => {
        assert.deepEqual(await playInside(t, { from, act: 'type', news: true, leaves: false, write: 600, wait: 200, place: 30 }), []);
    });
}

test(`${RUNS} random orders of the save, the place in the text and the typing`, async (t) => {
    const failed = [];
    for (let seed = 1; seed <= RUNS; seed += 1) {
        await t.test(`order ${seed}`, async (sub) => {
            const next = random(seed + 5000);
            const pick = (list) => list[Math.floor(next() * list.length)];
            const slowest = pick([300, 2000, 6000, 6000]);
            const act = pick(['type', 'type', 'delete']);
            const plan = {
                from: pick(['a shared file', 'a shared file', 'a transcript', 'another device']), act,
                write: () => next() * slowest, wait: pick([0, 0, 300, 2000]),
                place: Math.floor(next() * (HEARD.length - 10)) + 1,
                news: act === 'type' && next() < 0.25, leaves: false, lag: pick([20, 300, 1000]), every: pick([60, 200, 600]),
            };
            plan.leaves = !plan.news && next() < 0.4;
            const problems = await playInside(sub, plan).catch((error) => [String(error.message)]);
            if (problems.length) failed.push(`${seed} (${plan.from}, ${act}, writes to ${slowest} ms, first key after ${plan.wait} ms, at ${plan.place}${plan.news ? ', a new text' : ''}${plan.leaves ? ', Back' : ''}): ${problems.join('; ')}`);
        });
    }
    assert.deepEqual(failed, [], `${failed.length} of ${RUNS}`);
});

/** Nobody types: the note is what the other device sent. A load drops the space at the end of a line. */
for (const [stored, sent, want] of [
    ['<p>buy milk </p>', '<p>buy milk and eggs</p>', 'buy milk and eggs'],
    ['<p>buy milk </p>', '<p>buy milk, eggs</p>', 'buy milk, eggs'],
    ['<p>a</p><p>call mom </p><p>z</p>', '<p>a</p><p>z</p>', 'a\nz'],
]) for (const wait of [null, 0, 200, 500, 900]) {
    test(`a line with a space at its end, changed on another device ${wait === null ? 'before the page is up' : `${wait} ms after`}: ${stored} -> ${sent}`, async (t) => {
        const app = await openApp(t);
        app.newEditorEachRender = true;
        const { id } = await app.notes().createNote({ title: 'Plan', content: stored });
        await app.run(300);
        const screen = await app.open({ noteId: id });
        const send = () => { void app.notes().updateNoteWith(id, () => ({ content: sent })); };
        if (wait === null) { send(); await app.run(300); }
        await screen.ready();
        if (wait !== null) { await app.run(wait, 20); send(); }
        await app.run(15000, 100);
        const shown = screen.text();
        await screen.back();
        await app.run(8000, 100);
        assert.deepEqual({ shown, saved: plain(await app.stored(id)) }, { shown: want, saved: want });
    });
}

/** The original, a version, the original again; the text comes while the page is still on its way back. Each message of the page is a task of its own (steps of 1 ms). */
for (const from of ['a transcript', 'another device']) for (const lag of [300, 1000]) for (const isTyping of [false, true]) {
    test(`a text that comes right after a look at a version stays out of it: ${from}, page ${lag} ms behind${isTyping ? ', typing' : ''}`, async (t) => {
        const app = await openApp(t);
        app.newEditorEachRender = true;
        const { id } = await app.notes().createNote({ title: 'Plan', content: '<p>start</p>' });
        await app.notes().createImprovement(id, { content: '<p>Short</p>', title: 'Short', label: 'Short', optionId: 'agent' });
        await app.notes().setActiveVariant(id, null);
        await app.run(300);
        const screen = await app.open({ noteId: id });
        await screen.ready();
        await app.run(3000);
        if (from === 'a transcript') {
            screen.find('VoiceRecorder').props.onFinish({ uri: 'file:///cache/voice.m4a', duration: 4 }, true);
            await app.run(1500);
        }
        Object.assign(app, { pageLag: lag, reportLag: 1000 });
        const typed = { start: '', Short: '' };
        let count = 0;
        const key = async () => {
            if (!isTyping) return;
            const word = ` k${count}q`;
            count += 1;
            typed[screen.page().html().includes('start') ? 'start' : 'Short'] += word;
            screen.page().type(word, 0);
            await settle();
        };
        for (const step of [1, -1]) {
            await key();
            screen.props.onHorizontalSwipe(step);
            await settle();
            await app.run(1000, 1);
        }
        if (from === 'a transcript') app.answer(HEARD);
        else void app.notes().updateNoteWith(id, (note) => ({ content: `${note.content}<p>${HEARD}</p>` }));
        await settle();
        await app.run(1000, 1);
        for (let i = 0; i < 5; i += 1) { await key(); await app.run(200, 1); }
        await app.run(30000, 100);
        await screen.back();
        await app.run(15000, 100);
        const note = await app.device.db.getNoteById('alice', id);
        // Keys of the first look at the original may follow the ones after it.
        const words = (text) => text.split('\n').map((line) => (line === HEARD ? line : line.split(' ').sort().join(' ')));
        assert.deepEqual([words(plain(note.content)), words(plain(note.improvements[0].content))],
            [[...words(`start${typed.start}`), HEARD], words(`Short${typed.Short}`)]);
    });
}
