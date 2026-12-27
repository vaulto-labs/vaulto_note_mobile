// The script that puts a text from elsewhere into the page beside what is typed there
// (src/components/editorAdopt.ts), on the page's own schema and ProseMirror's own steps
// (tests/pageDocument.cjs), without a browser. Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { phone } = require('./localWritesApp.cjs');
const { loadedHtml, runInPage } = require('./pageDocument.cjs');

const device = phone();
test.after(() => device.close());
const { buildAdoptJs } = device.load('src/components/editorAdopt.ts');

const p = (...lines) => lines.map((line) => `<p>${line}</p>`).join('');
const list = (...items) => `<ul>${items.map((item) => `<li><p>${item}</p></li>`).join('')}</ul>`;
const tasks = (...items) => `<ul data-type="taskList">${items.map(([text, done]) => `<li data-checked="${!!done}" data-type="taskItem"><label><input type="checkbox"${done ? ' checked="checked"' : ''}><span></span></label><div><p>${text}</p></div></li>`).join('')}</ul>`;
const HEARD = 'and so my fellow americans';

const adopt = (base, next, page, { caret = 99, memory = {}, id = 1 } = {}) => {
    const answers = [];
    const { html, caret: at } = runInPage(buildAdoptJs({ id, base, next }), { html: page, caret, memory, post: ({ payload }) => answers.push(payload) });
    assert.equal(answers.length, 1, 'one answer');
    assert.equal(answers[0].error, undefined);
    assert.equal(answers[0].html, html, 'the answer is the page as it is now');
    return { html, caret: at, answers };
};
const merged = (...args) => adopt(...args).html;

test('a page nobody typed in gets the text as it is', () => {
    for (const [base, next] of [
        [p(''), p(HEARD)], [p(''), p('one', 'two')], [p('a'), p('a', HEARD)], [p('a', 'b', 'c'), p('a', 'c')], [p('a', 'b'), p('b')],
        [p('a'), p('new')], [p('a', 'b', 'c'), p('a1', 'b', 'c1', 'd')], [p('a'), list('x', 'y')], [list('x', 'y'), p('a')],
        [list('x', 'y'), list('x', 'z', 'y')], [list('x', 'y'), list('y')], [tasks(['x'], ['y']), tasks(['x', true], ['y'], ['z'])],
        ['<h1>T</h1><p>a <strong>b</strong></p>', '<h2>T</h2><p>a <strong>b</strong> c</p>'], [p('a', 'b'), p('')], [p('a', HEARD), p('a', HEARD, HEARD)],
    ]) assert.equal(merged(base, next, base), next, `${base} -> ${next}`);
});

test('typed words and the text that came are both there, once', () => {
    assert.equal(merged(p(''), p(HEARD), p('typed')), p('typed', HEARD));
    assert.equal(merged(p('a'), p('a', HEARD), p('a typed')), p('a typed', HEARD));
    assert.equal(merged(p('a t'), p('a t', HEARD), p('a typed', 'next line')), p('a typed', 'next line', HEARD));
    assert.equal(merged(p('a', 'b'), p('a', HEARD, 'b'), p('a', 'b typed')), p('a', HEARD, 'b typed'));
    assert.equal(merged(p('a', 'b'), p('a new', 'b'), p('a', 'b typed')), p('a new', 'b typed'));
    assert.equal(merged(p('a', 'b', 'c'), p('a', 'c'), p('a', 'b', 'c typed')), p('a', 'c typed'));
    assert.equal(merged(p('a', 'b'), p('a'), p('a', 'b typed')), p('a', 'b typed'), 'words typed into a removed line stay');
    assert.equal(merged(p('a'), p('a', HEARD), p('a', HEARD)), p('a', HEARD), 'the page has it already');
});

test('one paragraph changed on both sides', () => {
    assert.equal(merged(p('buy milk today'), p('buy oat milk today'), p('buy milk today and eggs')), p('buy oat milk today and eggs'));
    assert.equal(merged(p('buy milk today'), p('buy milk today, please'), p('do buy milk today')), p('do buy milk today, please'));
    assert.equal(merged(p('buy milk'), p('buy milk there'), p('buy milk here')), p('buy milk here there'));
    assert.equal(merged(p('buy milk'), p('sell milk'), p('get milk')), p('get milk', 'sell milk'), 'the same words: both stay');
});

test('lists and checklists take the change in their own items', () => {
    assert.equal(merged(list('x', 'y'), list('x', 'y', 'z'), list('x typed', 'y')), list('x typed', 'y', 'z'));
    assert.equal(merged(tasks(['x'], ['y']), tasks(['x', true], ['y']), tasks(['x'], ['y typed'])), tasks(['x', true], ['y typed']));
    assert.equal(merged(tasks(['x']), tasks(['x', true]), tasks(['x typed'])), tasks(['x typed', true]));
    assert.equal(merged(tasks(['x']), tasks(['x']) + p(HEARD), tasks(['x'], ['y'])), tasks(['x'], ['y']) + p(HEARD));
});

test('the caret stays where the typing is', () => {
    assert.equal(adopt(p('a'), p('a', HEARD), p('a typed')).caret, 0);
    assert.equal(adopt(p('a'), p(HEARD, 'a'), p('a typed')).caret, 1);
    assert.equal(adopt(p(''), p('one', 'two'), p('')).caret, 1, 'an empty note: the end of the text, as when it is loaded');
});

test('a text asked for again is not put in twice', () => {
    const memory = {};
    const first = merged(p('a'), p('a', HEARD), p('a typed'), { memory });
    assert.equal(merged(p('a'), p('a', HEARD), first, { memory }), first);
    assert.equal(merged(p('a', HEARD), p('a', HEARD, 'more'), first, { memory, id: 2 }), p('a typed', HEARD, 'more'));
});

test('a page without an editor answers nothing: it is asked again', () => {
    const said = [];
    new Function('window', 'document', buildAdoptJs({ id: 1, base: p('a'), next: p('b') }))(
        { ReactNativeWebView: { postMessage: (message) => said.push(message) } }, { querySelector: () => null });
    assert.deepEqual(said, []);
});

test('spaces the page dropped as it loaded the note are not typing', () => {
    for (const [base, next] of [
        [p('buy milk '), p('buy milk and eggs')], [p('buy milk '), p('buy milk, eggs')], [p('a', 'call mom ', 'z'), p('a', 'z')],
        [p('buy milk '), p('buy milk', 'eggs')], [p('buy milk '), p('buy milk ', 'eggs')], [p('buy  milk'), p('buy  milk and eggs')],
        [p('buy  milk'), p('buy milk and eggs')], [p('buy  milk'), p('buy  oat milk')], [p('one ', 'two '), p('one 1', 'two 2')],
        [p(' buy milk'), p('buy oat milk')], [p('x', 'ok '), p('x')], [p('x', ' ', 'y'), p('x', 'y')], [p('x '), p('')], [p('x '), p('new text')],
        [p('x ', 'x'), p('x')], [list('milk ', 'eggs '), list('milk 2l', 'eggs ')], [list('milk ', 'eggs '), list('eggs ')], [list('milk ') + p('z'), p('z')],
        [tasks(['milk ']), tasks(['milk ', true])], [tasks(['milk '], ['eggs']), tasks(['eggs'])], [p('a <strong>b </strong>'), p('a <strong>b </strong>c')],
        [p('buy milk '), list('buy milk ')], [p('a<br> b '), p('a<br> b c')],
    ]) assert.equal(loadedHtml(merged(base, next, loadedHtml(base))), loadedHtml(next), `${base} -> ${next}`);
});

test('words typed where the page dropped a space stay beside the change', () => {
    assert.equal(merged(p('buy milk '), p('buy milk and eggs'), p('buy milk, please')), p('buy milk, please and eggs'));
    assert.equal(merged(p('buy milk ', 'z'), p('buy milk ', 'z', HEARD), p('buy milk typed', 'z')), p('buy milk typed', 'z', HEARD));
    assert.equal(merged(p('a  b', 'z'), p('a  b more', 'z'), p('do a b', 'z')), p('do a b more', 'z'));
    assert.equal(merged(p('buy'), p('buy milk '), p('buy milk')), p('buy milk'), 'the page has it already');
});

test('a space that was just typed stays', () => {
    assert.equal(merged(p('hello'), p('hello', HEARD), p('hello ')), p('hello ', HEARD), 'the app has not heard of it');
    assert.equal(merged(p('hello '), p('hello ', HEARD), p('hello ')), p('hello ', HEARD));
    assert.equal(merged(p('hello '), p('hello', HEARD), p('hello ')), p('hello ', HEARD), 'the stored text came without it');
    assert.equal(merged(p('hello '), p('hello world'), p('hello ')), p('hello world'));
    assert.equal(merged(p('hello'), p('hello '), p('hello')), p('hello '), 'a load took it, it is given back');
    assert.equal(merged(p('a'), p('a', 'hello '), p('a')), p('a', 'hello '));
    assert.equal(merged(p('a', 'b'), p('b'), p('a ', 'b')), p('a ', 'b'), 'a line typed in is not removed');
    assert.equal(merged(p('a  b'), p('a  b', HEARD), p('a  b ')), p('a  b ', HEARD));
});

test('a paragraph with spaces the page dropped inside it, changed on both sides, is there once', () => {
    const was = p('Hi.  We meet at noon in the big hall');
    const theirs = p('Hi.  We meet at noon in the small hall');
    const want = 'Hi. We meet at noon in the small hall ok';
    assert.equal(loadedHtml(merged(was, theirs, p('Hi. We meet at noon in the big hall ok'))), p(want));
    const many = (line) => p('first', line, 'last');
    assert.equal(loadedHtml(merged(many('a  b  c  d  e  f big'), many('a  b  c  d  e  f small'), many('a b c d e f big ok'))), many('a b c d e f small ok'));
});

test('a very long note is there once and at once, changed at both ends on both sides', () => {
    const lines = (count, change, line = (i) => `line ${i} lorem ipsum`) => Array.from({ length: count }, (_, i) => `${line(i)}${change[i] ?? ''}`);
    const count = 2000;
    const [theirs, mine] = [{ 1: ' theirs', 1990: ' theirs' }, { 3: ' typed', 1980: ' typed' }];
    const started = Date.now();
    assert.equal(merged(p(...lines(count, {})), p(...lines(count, theirs)), p(...lines(count, mine))), p(...lines(count, { ...theirs, ...mine })));
    // Lines there are many of, empty ones too.
    const same = (i) => (i % 2 ? '' : `item ${i % 7}`);
    const [one, two] = [{ 2: ' theirs', 1990: ' theirs' }, { 4: ' typed', 1980: ' typed' }];
    assert.equal(merged(p(...lines(count, {}, same)), p(...lines(count, one, same)), p(...lines(count, two, same))), p(...lines(count, { ...one, ...two }, same)));
    // Every line with a space the page does not have.
    const spaced = (i) => `line ${i} lorem ipsum `;
    const base = p(...lines(count, {}, spaced));
    assert.equal(loadedHtml(merged(base, p(...lines(count, { 1: 'theirs', 1990: 'theirs' }, spaced)), loadedHtml(base))), p(...lines(count, theirs)));
    assert.equal(loadedHtml(merged(loadedHtml(base), base, p(...lines(count, mine)))), p(...lines(count, mine)));
    assert.ok(Date.now() - started < 60000, `${Date.now() - started} ms`);
});

test('random changes on both sides: every block of either side is there once', () => {
    let seed = 7;
    const next = (count) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * count); };
    for (let run = 0; run < 3000; run += 1) {
        const base = Array.from({ length: next(6) + 1 }, (_, i) => `base${i}x`);
        const change = (lines, name) => {
            const out = [];
            const gone = new Set();
            lines.forEach((line, i) => {
                if (next(5) === 0) out.push(`${name}${i}x`);
                if (next(6) === 0) gone.add(line);
                else out.push(line);
            });
            if (next(3) === 0 || !out.length) out.push(`${name}9x`);
            return { out, gone };
        };
        const [mine, theirs] = [change(base, 'mine'), change(base, 'their')];
        // Typing goes on in one line too.
        const typedAt = next(mine.out.length);
        const typed = mine.out.map((line, i) => (i === typedAt ? `${line} typed` : line));
        const html = merged(p(...base), p(...theirs.out), p(...typed));
        const said = html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean);
        // A line removed there and typed in here is taken for a changed one: its old words may go, the typed ones never.
        const either = theirs.gone.has(mine.out[typedAt]) ? mine.out[typedAt] : null;
        const want = [...base.filter((line) => !mine.gone.has(line) && !theirs.gone.has(line)),
            ...mine.out.filter((line) => line.startsWith('mine')), ...theirs.out.filter((line) => line.startsWith('their')), 'typed'];
        assert.deepEqual(said.filter((word) => word !== either).sort(), want.sort(), `run ${run}: ${base} | ${theirs.out} | ${typed} -> ${said}`);
    }
});
