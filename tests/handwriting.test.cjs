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

/** Writing scattered over a page: letters, dots, dashes, two columns. */
const page = (count) => {
    let seed = 11;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    return Array.from({ length: count }, (_, i) => {
        const x = random() * 1600 - 200;
        const y = Math.floor(random() * 40) * 45 + random() * 14 - 100;
        const w = 2 + random() * 40;
        const h = i % 5 ? 4 + random() * 30 : random() * 3;
        return { tool: 'ballpoint', color: '#111111', size: 2, points: [x, y, 0.5, x + w / 2, y + h, 0.5, x + w, y, 0.5] };
    });
};

test('lines looked up by their place on the page are the ones a search through all of them finds', () => {
    // As it was written first: every stroke against every line.
    const plain = (strokes) => {
        const lines = [];
        const order = strokes.map((stroke, index) => {
            const xs = stroke.points.filter((_v, i) => i % 3 === 0);
            const ys = stroke.points.filter((_v, i) => i % 3 === 1);
            return { index, box: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) } };
        }).sort((a, b) => (b.box.maxY - b.box.minY) - (a.box.maxY - a.box.minY));
        for (const { index, box } of order) {
            const midY = (box.minY + box.maxY) / 2;
            const home = lines.find((line) => {
                const height = Math.max(8, line.maxY - line.minY);
                return midY >= line.minY - height * 0.35 && midY <= line.maxY + height * 0.15
                    && Math.max(line.minX - box.maxX, box.minX - line.maxX, 0) <= height * 4;
            });
            if (!home) {
                lines.push({ strokes: [index], ...box });
                continue;
            }
            home.strokes.push(index);
            home.minX = Math.min(home.minX, box.minX);
            home.maxX = Math.max(home.maxX, box.maxX);
            if (box.maxY - box.minY >= (home.maxY - home.minY) * 0.3) {
                home.minY = Math.min(home.minY, box.minY);
                home.maxY = Math.max(home.maxY, box.maxY);
            }
        }
        lines.forEach((line) => line.strokes.sort((a, b) => a - b));
        return lines.sort((a, b) => (Math.abs(a.minY - b.minY) < 1e-6 ? a.minX - b.minX : (a.minY + a.maxY) / 2 - (b.minY + b.maxY) / 2));
    };
    for (const count of [30, 300, 1500]) {
        const strokes = page(count);
        assert.deepEqual(hw.groupIntoLines(strokes), plain(strokes));
    }
});

test('the fingerprint after an edit is that of the whole writing, reading only what is new', () => {
    const copy = (strokes) => strokes.map((stroke) => ({ ...stroke }));
    const strokes = page(50);
    const before = hw.inkSignature(strokes);
    assert.equal(before, hw.inkSignature(copy(strokes)));
    const more = [...strokes, letter(10, 20)];
    const full = hw.inkSignature(copy(more));
    strokes.forEach((stroke) => {
        const { points } = stroke;
        // Its length tells writing from a stray mark; the samples are not read again.
        Object.defineProperty(stroke, 'points', { get: () => new Proxy(points, {
            get(target, key) {
                if (key === 'length') return target.length;
                throw new Error('read an old stroke again');
            },
        }) });
    });
    assert.equal(hw.inkSignature(more), full);
    const less = page(50).slice(1);
    assert.equal(hw.inkSignature(less), hw.inkSignature(copy(less)));
    assert.notEqual(hw.inkSignature(less), before);
});

test('only lines that changed are read again, with the line before them as context', () => {
    assert.deepEqual(hw.readingRuns(['a', null, 'c', 'd', null, null]), [
        { from: 0, to: 2, context: true }, { from: 3, to: 6, context: true },
    ]);
    assert.deepEqual(hw.readingRuns([null, 'b']), [{ from: 0, to: 1, context: false }]);
    assert.deepEqual(hw.readingRuns(['a', '']), []);
    const many = hw.readingRuns(Array(20).fill(null));
    assert.deepEqual(many.map(({ from, to, context }) => to - from - (context ? 1 : 0)), [8, 8, 4]);

    const readings = hw.createLineReadings();
    const strokes = [letter(10, 20), letter(35, 20)];
    const [line] = hw.groupIntoLines(strokes);
    assert.equal(readings.known(strokes, line, 'ru'), null);
    readings.keep(strokes, line, 'ru', 'да');
    assert.equal(readings.known(strokes, line, 'ru'), 'да');
    assert.equal(readings.known(strokes, line, 'en-US'), null, 'another language is another reading');
    const longer = [...strokes, letter(60, 20)];
    assert.equal(readings.known(longer, hw.groupIntoLines(longer)[0], 'ru'), null);
    // An empty answer may be a failure: asked once more, then left.
    readings.keep(longer, hw.groupIntoLines(longer)[0], 'ru', '');
    assert.equal(readings.known(longer, hw.groupIntoLines(longer)[0], 'ru'), null);
    readings.keep(longer, hw.groupIntoLines(longer)[0], 'ru', '');
    assert.equal(readings.known(longer, hw.groupIntoLines(longer)[0], 'ru'), '');
    const sketch = { strokes: Array(hw.LINE_MAX_STROKES + 1).fill(0), minX: 0, minY: 0, maxX: 1, maxY: 1 };
    assert.equal(readings.known(strokes, sketch, 'ru'), '', 'a sketch is not read as a line');
});
