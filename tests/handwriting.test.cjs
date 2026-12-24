const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'react-native') {
        return {
            Text: () => null,
            StyleSheet: { flatten: (style) => style, create: (styles) => styles },
            Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove() {} }) },
        };
    }
    if (request === 'react') {
        return { createElement: (...args) => ({ args }) };
    }
    return originalLoad.apply(this, arguments);
};

const test = require('node:test');
const assert = require('node:assert/strict');
const hw = require('../.test-build/drawing/drawing/handwriting');
const { buildDrawingSrc, parseDrawingSrc } = require('../.test-build/drawing/drawing/drawingFormat');
const { richContentToAgentMarkdown, drawingWordsIn } = require('../.test-build/drawing/utils/richContent');

// A "letter": a short zig-zag stroke in the box (x, y, w, h).
const letter = (x, y, w = 20, h = 30, extra = {}) => ({
    tool: 'ballpoint', color: '#111111', size: 2,
    points: [x, y + h, 0.5, x + w / 2, y, 0.5, x + w, y + h, 0.5],
    ...extra,
});
const dot = (x, y) => ({ tool: 'ballpoint', color: '#111111', size: 2, points: [x, y, 0.5, x + 1, y + 1, 0.5] });

test('writing splits into lines top to bottom, strokes kept in drawing order', () => {
    const strokes = [
        letter(10, 100), letter(35, 102), // line 2 (drawn first)
        letter(10, 20), letter(36, 18), letter(60, 21), // line 1
        dot(45, 92), // i-dot just above line 2
    ];
    const lines = hw.groupIntoLines(strokes);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0].strokes, [2, 3, 4]);
    assert.deepEqual(lines[1].strokes, [0, 1, 5], 'the dot joins the line under it');
});

test('a second column far to the side is a line of its own; markers and shapes are not writing', () => {
    const strokes = [
        letter(10, 20), letter(35, 20),
        letter(600, 22),
        letter(60, 20, 20, 30, { tool: 'marker' }),
        letter(85, 20, 20, 30, { shape: true }),
    ];
    const lines = hw.groupIntoLines(strokes);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((l) => l.strokes), [[0, 1], [2]]);
});

test('only the picked strokes are grouped (lasso → text)', () => {
    const strokes = [letter(10, 20), letter(35, 20), letter(10, 200)];
    const lines = hw.groupIntoLines(strokes, [2]);
    assert.deepEqual(lines.map((l) => l.strokes), [[2]]);
});

test('recognizer input starts at the line origin and its times increase', () => {
    const strokes = [letter(10, 20), letter(35, 22)];
    const [line] = hw.groupIntoLines(strokes);
    const input = hw.toRecognizerLine(strokes, line);
    assert.equal(input.strokes.length, 2);
    assert.deepEqual(input.strokes[0].slice(0, 2), [0, 30]);
    const times = input.strokes.flatMap((s) => s.filter((_v, i) => i % 3 === 2));
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] > times[i - 1]);
    assert.ok(input.width > 0 && input.height > 0);
});

test('the ink signature changes with the writing but not with highlighters', () => {
    const base = [letter(10, 20), letter(35, 20)];
    const sig = hw.inkSignature(base);
    assert.equal(hw.inkSignature([...base, letter(60, 20, 20, 30, { tool: 'marker' })]), sig);
    assert.notEqual(hw.inkSignature([...base, letter(60, 20)]), sig);
    assert.notEqual(hw.inkSignature([letter(10, 20), letter(36, 20)]), sig);
});

test('a label for recognized text sits at the writing, sized to its lines', () => {
    const strokes = [letter(10, 20, 20, 40, { color: '#E53935' }), letter(35, 20, 20, 40)];
    const lines = hw.groupIntoLines(strokes);
    const label = hw.labelForRecognized(strokes, lines, 'hi');
    assert.deepEqual(label, { x: 10, y: 20, text: 'hi', size: 30, color: '#E53935' });
    assert.equal(hw.labelForRecognized(strokes, lines, '  '), null);
    assert.equal(hw.joinRecognized([' a ', '', 'b']), 'a\nb');
});

test('recognized text is stored with the drawing and reaches search and the AI', () => {
    const doc = {
        id: 'd1', width: 800, strokes: [letter(10, 20)],
        texts: [{ x: 0, y: 0, size: 18, color: '#000', text: 'Label' }],
        recognized: { sig: '1:abc', text: 'buy milk\ncall Ann' },
    };
    const src = buildDrawingSrc(doc);
    assert.deepEqual(parseDrawingSrc(src).recognized, doc.recognized);
    const html = `<p>Intro</p><img src="${src}"><p></p>`;
    assert.equal(drawingWordsIn(html), 'Label\nbuy milk\ncall Ann');
    const md = richContentToAgentMarkdown(html);
    assert.match(md, /\[Handwritten: Label \/ buy milk \/ call Ann\]/);
    assert.doesNotMatch(md, /vaulto-drawing/);
    // A drawing without recognized text keeps the old payload (no `r`).
    assert.equal(parseDrawingSrc(buildDrawingSrc({ ...doc, recognized: undefined })).recognized, undefined);
});

test('the language of a reading is stored without disturbing older drawings or versions', () => {
    const doc = { id: 'd1', width: 800, strokes: [letter(10, 20)], recognized: { sig: '1:abc', text: 'milk' } };
    const payload = (src) => JSON.parse(decodeURIComponent(src.slice(src.indexOf('#vaulto-drawing=') + '#vaulto-drawing='.length)));
    const oldSrc = buildDrawingSrc(doc);
    assert.deepEqual(payload(oldSrc).r, ['1:abc', 'milk']);
    // Opened and saved untouched, a drawing from an older version stays byte for byte the same.
    assert.equal(buildDrawingSrc(parseDrawingSrc(oldSrc)), oldSrc);
    const src = buildDrawingSrc({ ...doc, recognized: { ...doc.recognized, lang: 'en-US' } });
    // Older versions take the first two entries: signature and text are where they were.
    assert.deepEqual(payload(src).r, ['1:abc', 'milk', 'en-US']);
    assert.deepEqual(parseDrawingSrc(src).recognized, { sig: '1:abc', text: 'milk', lang: 'en-US' });
    assert.equal(drawingWordsIn(`<img src="${src}">`), 'milk');
});
