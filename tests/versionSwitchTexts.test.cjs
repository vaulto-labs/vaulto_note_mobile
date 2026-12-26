// The original and the versions of a note, switched faster than a busy phone follows: the text
// of one is never written into another, and typed words stay where they were typed.
// Production screen, editor, hook and database (tests/noteScreenApp.cjs). Host tests, NOT
// Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const plain = (html) => (html ?? '').replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '')
    .replace(/^\s*- \[[ x]\] /gm, '').replace(/&nbsp;/g, ' ').replace(/\n+/g, '\n').trim();
/** As Tiptap writes a checklist it is given. */
const rendered = (html) => html
    .replace(/<li\b[^>]*data-checked="(true|false)"[^>]*>(?:<label>.*?<\/label>)?(?:<div>)?/g,
        '<li data-checked="$1" data-type="taskItem"><label><input type="checkbox"><span></span></label><div>')
    .replace(/(<\/div>)?<\/li>/g, '</div></li>');

const TEXTS = ['<p>Buy milk tomorrow. Call the bank on Friday. v1 v2</p>', '- [ ] Checkmilk tomorrow\n- [ ] Checkbank on Friday', 'Shortmilk, shortbank'];
/** A word of each text that no other has. */
const MARKS = ['Buy milk', 'Checkmilk', 'Shortmilk'];
const WORD = ' ZZnew';

/**
 * Opens a note with `versions` texts at the one numbered `start` and goes through `steps`:
 * 'type' (WORD, key by key), 'done', '+' and '-' (a swipe to the next text or the one before),
 * 'home' (to the background and back), 'back', 'crash' (the page's renderer), { key, in: ms }
 * (a key that reaches the page then), a number (ms).
 */
const run = async (t, { versions = 2, start = 0, steps, pageLag = 20, effects = 0, render = 0, write = 0 }) => {
    const app = await openApp(t);
    app.newEditorEachRender = true;
    const { id } = await app.notes().createNote({ title: 'Plan', content: TEXTS[0] });
    const order = ['original'];
    for (const [i, label] of ['Checklist', 'Short'].slice(0, versions - 1).entries()) {
        order.push((await app.notes().createImprovement(id, { content: TEXTS[i + 1], title: label, label, optionId: 'agent' })).id);
        await app.run(50);
    }
    await app.notes().setActiveVariant(id, start === 0 ? null : order[start]);
    await app.run(500);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(500);

    let page = null;
    const takePage = () => {
        page = screen.page();
        const load = page.load;
        page.load = (html) => load(rendered(html));
    };
    takePage();
    const typeKey = (key) => page.edit(page.html().replace(/<\/p>(?![\s\S]*<\/p>)/, `${key}</p>`));
    const want = TEXTS.slice(0, versions).map(plain);
    const waitFor = async (what, isDone) => {
        for (let i = 0; i < 2000 && !isDone(); i += 1) await app.run(100);
        assert.ok(isDone(), what);
    };

    const next = (value) => (typeof value === 'function' ? value() : value);
    Object.defineProperty(app, 'pageLag', { get: () => next(pageLag) });
    app.reactLag = { render, get effects() { return next(effects); } };
    app.device.hook.before = async (sql) => {
        if (write > 0 && /INSERT INTO note|UPDATE note/.test(sql)) await new Promise((resolve) => { setTimeout(resolve, write); });
    };

    const doneButton = () => { try { return screen.button('Done editing'); } catch { return null; } };
    for (const step of steps) {
        if (typeof step === 'number') await app.run(step, 10);
        else if (typeof step === 'object') {
            setTimeout(() => {
                const shown = MARKS.findIndex((mark) => plain(page.html()).includes(mark));
                if (screen.left) return;
                want[shown] += step.key;
                typeKey(step.key);
            }, step.in);
        } else if (step === 'type') {
            await screen.focus();
            for (const key of WORD) { typeKey(key); await settle(); await app.run(50, 10); }
            want[start] += WORD;
        } else if (step === 'done') {
            await waitFor('Done editing is there', () => !!doneButton());
            doneButton().onPress();
            await settle();
            await screen.focus(false);
        } else if (step === '+' || step === '-') {
            screen.props.onHorizontalSwipe(step === '+' ? 1 : -1);
            await settle();
        } else if (step === 'home') {
            await app.appState('background');
            await app.run(300, 10);
            await app.appState('active');
        } else if (step === 'back') await screen.back();
        else if (step === 'crash') {
            const dead = page;
            dead.alive = false;
            const find = (element) => {
                if (!element || typeof element !== 'object') return null;
                if (Array.isArray(element)) return element.map(find).find(Boolean) ?? null;
                return element.type === 'RichText' ? element : find(element.children);
            };
            find(screen.editor.output).props.onRenderProcessGone({});
            await waitFor('a new page is mounted', () => screen.page() !== dead);
            takePage();
            const mounted = page;
            setTimeout(() => mounted.becomeReady(), 200);
        } else throw new Error(`no such step: ${step}`);
    }

    const stored = async () => {
        let note = null;
        void app.device.db.getNoteById('alice', id).then((found) => { note = found; });
        await waitFor('the note is read', () => note !== null);
        return [note.content, ...order.slice(1).map((version) => note.improvements.find((item) => item.id === version)?.content)].map(plain);
    };
    const quiet = async () => { await app.run(6000); await waitFor('the page has caught up', () => page.free <= Date.now()); };
    await quiet();
    await quiet();
    if (!screen.left && steps.at(-1) !== 'back') {
        assert.deepEqual(await stored(), want, 'every text is its own in the database');
        const shown = order.indexOf(screen.find('VersionsSheet').props.activeId);
        assert.equal(plain(page.html()), want[shown], 'the page shows the text its chip names');
        await screen.back();
    }
    await waitFor('the note is closed', () => screen.left);
    await app.run(3000);
    assert.deepEqual(await stored(), want, 'every text is its own after Back');
};

// The reported case: typed, Done, a swipe to Checklist and a swipe back while the chip was still
// busy. The chip said Original over the text of Checklist, and that was saved into the original.
// The screen's effects ran after the page's answer, with the version of the render before.
for (const gap of [1500, 1700, 1800, 1900, 2000, 2100, 2200, 2300]) {
    test(`Checklist and back after ${gap} ms, the effects of a render late`, (t) => run(t, {
        steps: ['type', 'done', 300, '+', gap, '-'], pageLag: 300, effects: 500, write: 400,
    }));
}

// A slow page: it still answers about the text it had before the switch.
for (const pageLag of [20, 300, 700, 1100, 1500, 2000]) {
    for (const gap of [0, 900, 1200, 2000]) {
        test(`Checklist and back after ${gap} ms, the page takes ${pageLag} ms`, (t) => run(t, {
            steps: ['type', 'done', 300, '+', gap, '-'], pageLag,
        }));
    }
    test(`the original and back to Checklist, the page takes ${pageLag} ms`, (t) => run(t, {
        start: 1, steps: ['type', 'done', 300, '-', 900, '+'], pageLag,
    }));
    test(`two quick swipes over three texts and back, the page takes ${pageLag} ms`, (t) => run(t, {
        versions: 3, steps: ['type', 'done', 100, '+', 50, '+', 900, '-', 50, '-'], pageLag,
    }));
    test(`keys the page gets after the swipe, the page takes ${pageLag} ms`, (t) => run(t, {
        steps: ['type', 'done', 300, { key: 'q', in: 250 }, { key: 'w', in: 600 }, '+', 1400, '-'], pageLag,
    }));
}

for (const last of ['back', 'home']) {
    test(`a swipe, a swipe back and ${last}, on a slow page`, (t) => run(t, {
        steps: ['type', 'done', 300, '+', 1200, '-', 200, last], pageLag: 700, effects: 300,
    }));
}

for (const wait of [0, 500, 1400]) {
    test(`the page dies ${wait} ms after a swipe`, (t) => run(t, {
        steps: ['type', 'done', 300, '+', wait, 'crash', 1400, '-', 900, '+'], pageLag: 600,
    }));
}

// Any order of the page's answers, the effects, the writes and the swipes.
const random = (seed) => {
    let state = seed;
    return () => {
        state = (state + 0x6D2B79F5) | 0;
        let x = Math.imul(state ^ (state >>> 15), 1 | state);
        x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
        return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
};
for (let seed = 1; seed <= 24; seed += 1) {
    const next = random(seed);
    const pick = (list) => list[Math.floor(next() * list.length)];
    const versions = pick([2, 2, 3]);
    const start = Math.floor(next() * versions);
    const base = pick([0, 200, 600, 1000]);
    const steps = ['type', 'done', pick([0, 100, 300, 600])];
    let at = start;
    for (let left = 2 + Math.floor(next() * 3); left > 0; left -= 1) {
        const swipe = at === 0 ? '+' : at === versions - 1 ? '-' : pick(['+', '-']);
        at += swipe === '+' ? 1 : -1;
        steps.push(swipe, pick([0, 50, 200, 500, 900, 1400, 2000, 3000]));
    }
    test(`random order ${seed}: ${versions} texts from ${start}, ${steps.join(' ')}`, (t) => run(t, {
        versions, start, steps,
        pageLag: () => base + Math.floor(next() * (next() < 0.3 ? 2000 : 300)),
        effects: seed % 2 ? 0 : () => Math.floor(next() * 700),
        render: seed % 2 ? 0 : pick([0, 50, 200]),
        write: pick([0, 200, 800]),
    }));
}
