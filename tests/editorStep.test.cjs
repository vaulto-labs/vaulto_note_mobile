// Undo/Redo in the editor page (src/components/editorStep.ts), on the page's own schema and
// ProseMirror's own steps (tests/pageDocument.cjs), and from the note screen's buttons.
// Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { phone } = require('./localWritesApp.cjs');
const { runInPage } = require('./pageDocument.cjs');
const { openApp } = require('./noteScreenApp.cjs');

const p = (...lines) => lines.map((line) => `<p>${line}</p>`).join('');
const tasks = (...items) => `<ul data-type="taskList">${items.map(([text, done]) => `<li data-checked="${!!done}" data-type="taskItem"><label><input type="checkbox"${done ? ' checked="checked"' : ''}><span></span></label><div><p>${text}</p></div></li>`).join('')}</ul>`;

test('a step: the text is that of the step, the caret where it changed', () => {
    const device = phone();
    try {
        const { buildStepJs } = device.load('src/components/editorStep.ts');
        const step = (from, to, caret = 99) => runInPage(buildStepJs(to), { html: from, caret, memory: {}, post: () => {} });
        const lines = (change) => p(...Array.from({ length: 3000 }, (_, i) => `line ${i}${i === 79 ? change : ''}`));
        const undone = step(lines(' typed'), lines(''));
        assert.equal(undone.html, lines(''));
        assert.equal(undone.caret, 79, 'not the end of the note');
        for (const [from, to] of [
            [p('a', 'b'), p('a')], [p('a'), p('a', 'b')], [p(''), p('new')], [p('aaa'), p('aa')], [p('a', 'a', 'a'), p('a', 'a')],
            [p('a ', 'b'), p('a', 'b')], [p('a'), p('a ')], [tasks(['x'], ['y']), tasks(['x', true], ['y'])], [tasks(['x'], ['y']), tasks(['x'])],
            [p('x'), tasks(['x'])], [tasks(['x']), p('x')], [p('a', 'b'), `<ul><li><p>a</p></li><li><p>b</p></li></ul>`],
            ['<p>a <strong>b</strong></p>', p('a b')], ['<h1>T</h1><p>a</p>', '<h2>T</h2><p>a</p>'],
        ]) {
            assert.equal(step(from, to).html, to, `${from} -> ${to}`);
            assert.equal(step(to, from).html, from, `${to} -> ${from}`);
        }
    } finally { device.close(); }
});

test('Undo right after typing takes back only the last words, and Redo has them', async (t) => {
    const app = await openApp(t);
    const screen = await app.open();
    await screen.ready();
    await screen.type('first');
    await app.run(3000);
    await screen.type(' second');
    await app.run(3000);
    await screen.type(' third');
    // Not reported to the screen yet.
    screen.button('Undo').onPress();
    await app.run(3000);
    assert.equal(screen.text(), 'first second');
    screen.button('Redo').onPress();
    await app.run(3000);
    assert.equal(screen.text(), 'first second third');
    await screen.type(' fourth');
    await app.run(3000);
    assert.equal(screen.text(), 'first second third fourth');
    await screen.back();
    await app.run(3000);
    const [note] = app.list();
    assert.match(note.content, /first second third fourth/);
});

test('the text of a note follows the system text size, within limits', () => {
    const device = phone();
    try {
        const { editorTextSize } = device.load('src/utils/textScale.ts');
        assert.deepEqual([0.82, 1, 1.35, 2, 3.1].map((scale) => editorTextSize(16, scale)), [14, 16, 22, 32, 32]);
        assert.equal(editorTextSize(32, 3.1), 40);
        assert.equal(editorTextSize(12, 1), 12);
    } finally { device.close(); }
});
