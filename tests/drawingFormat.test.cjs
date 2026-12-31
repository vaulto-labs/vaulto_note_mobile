// richContent reaches react-native through the theme; stub it like the formatting tests do.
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
const { buildDrawingSrc, parseDrawingSrc, DRAWING_MARKER } = require('../.test-build/drawing/drawing/drawingFormat');
const {
    richContentToPlainText,
    richContentToPreviewText,
    richContentToAgentMarkdown,
} = require('../.test-build/drawing/utils/richContent');

test('a selection uses measured label sizes even when the preview estimate is wider', () => {
    const { drawingBounds } = require('../.test-build/drawing/drawing/drawingFormat');
    const label = { x: 10, y: 30, text: 'iiiiiiii', size: 20, color: '#111111' };
    assert.deepEqual(drawingBounds([], [label], [], [{ width: 31, height: 23 }]),
        { minX: 10, maxX: 41, minY: 30, maxY: 53 });
    assert.equal(drawingBounds([], [label]).maxX, 106);
});

test('an erased drawing returns to its original place after a background save', () => {
    const { drawingHtmlAnchor, upsertDrawingInHtml } = require('../.test-build/drawing/drawing/drawingFormat');
    const src = buildDrawingSrc({
        id: 'middle', width: 300,
        strokes: [{ tool: 'fountain', color: '#1D1D1F', size: 3, points: [10, 10, 0.5, 20, 20, 0.5] }],
    });
    const html = `<p>Before</p><img src="${src}"><p>After</p>`;
    const anchor = drawingHtmlAnchor(html, 'middle');
    assert.ok(anchor);
    for (const label of ['cost $$5', 'a$`b', "$'$&"]) {
        const priced = src.replace('charset=utf-8,', `charset=utf-8,${label}`);
        assert.ok(upsertDrawingInHtml(html, 'middle', priced).includes(priced), 'a dollar sign stays');
    }
    const erased = upsertDrawingInHtml(html, 'middle', null);
    assert.equal(erased, '<p>Before</p><p>After</p>');
    assert.equal(upsertDrawingInHtml(erased, 'middle', src, anchor), html);
    assert.equal(upsertDrawingInHtml(erased.replace('Before', 'Changed'), 'middle', src, anchor),
        html.replace('Before', 'Changed'));
    const repeated = '<p></p>'.repeat(50);
    const full = repeated + `<img src="${src}">` + repeated;
    assert.equal(upsertDrawingInHtml(repeated + repeated, 'middle', src, drawingHtmlAnchor(full, 'middle')), full);
});

test('removing a drawing leaves other drawings intact', () => {
    const { drawingHtmlAnchor, upsertDrawingInHtml } = require('../.test-build/drawing/drawing/drawingFormat');
    const make = (id) => buildDrawingSrc({
        id, width: 300,
        strokes: [{ tool: 'fountain', color: '#1D1D1F', size: 3, points: [10, 10, 0.5, 20, 20, 0.5] }],
    });
    const a = make('a');
    const b = make('b');
    const html = `<img src="${a}"><p>Between</p><img src="${b}">`;
    const anchor = drawingHtmlAnchor(html, 'a');
    const erased = upsertDrawingInHtml(html, 'a', null);
    assert.equal(upsertDrawingInHtml(erased, 'a', a, anchor), html);
});

// A page of handwriting: 300 short strokes of ~60 samples with varying pressure.
const handwritingPage = () => {
    const strokes = [];
    let seed = 7;
    const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
    };
    for (let s = 0; s < 300; s++) {
        const x0 = 20 + (s % 20) * 36;
        const y0 = 40 + Math.floor(s / 20) * 48;
        const points = [];
        for (let i = 0; i < 60; i++) {
            const t = i / 59;
            points.push(
                x0 + t * 28 + Math.sin(t * 9 + s) * 6 + rand() * 0.4,
                y0 + Math.cos(t * 7 + s) * 14 + rand() * 0.4,
                0.3 + 0.5 * Math.sin(t * Math.PI),
            );
        }
        strokes.push({ tool: ['fountain', 'ballpoint', 'pencil', 'brush', 'marker'][s % 5], color: '#1D1D1F', size: 3, points });
    }
    return { id: 'd1', width: 760, strokes };
};

test('strokes survive the round trip within the stored precision', () => {
    const doc = handwritingPage();
    const parsed = parseDrawingSrc(buildDrawingSrc(doc));
    assert.equal(parsed.id, 'd1');
    assert.equal(parsed.width, 760);
    assert.equal(parsed.strokes.length, doc.strokes.length);
    parsed.strokes.forEach((stroke, s) => {
        const original = doc.strokes[s];
        assert.equal(stroke.tool, original.tool);
        assert.equal(stroke.color, original.color);
        assert.equal(stroke.points.length, original.points.length);
        stroke.points.forEach((value, i) => {
            const tolerance = i % 3 === 2 ? 0.006 : 0.051;
            assert.ok(Math.abs(value - original.points[i]) <= tolerance, `stroke ${s} value ${i}`);
        });
    });
});

test('a full page of handwriting stays well under a megabyte', () => {
    const size = buildDrawingSrc(handwritingPage()).length;
    assert.ok(size < 1024 * 1024, `page is ${size} bytes`);
});

test('the src has nothing that breaks the data URI, the marker split or the HTML attribute', () => {
    const src = buildDrawingSrc(handwritingPage());
    const markerAt = src.indexOf(DRAWING_MARKER);
    assert.equal(src.indexOf('#'), markerAt);
    assert.equal(src.lastIndexOf('#'), markerAt);
    assert.ok(!/[<>"&]/.test(src));
});

test('drawings saved in the first prototype format still open', () => {
    const payload = { v: 1, id: 'old', w: 800, s: [[0, '#E53935', 26, 1000, 2000, 50, 10, -5, 60]] };
    const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg/>')}${DRAWING_MARKER}${encodeURIComponent(JSON.stringify(payload))}`;
    const parsed = parseDrawingSrc(src);
    assert.equal(parsed.id, 'old');
    assert.deepEqual(parsed.strokes[0].points, [100, 200, 0.5, 101, 199.5, 0.6]);
});

test('note text, previews and AI context ignore the drawing', () => {
    const src = buildDrawingSrc(handwritingPage());
    const html = `<p>Before</p><img src="${src}"><p>After</p>`;
    assert.equal(richContentToPlainText(html).replace(/\s+/g, ' ').trim(), 'Before After');
    assert.equal(richContentToPreviewText(html).replace(/\s+/g, ' ').trim(), 'Before After');
    assert.ok(!richContentToAgentMarkdown(html).includes('svg'));
});

test('typed labels and the paper survive the round trip and show in the preview', () => {
    const doc = {
        id: 't1',
        width: 760,
        strokes: [],
        texts: [{ x: 40.5, y: 100, text: 'Купить <молоко> & "хлеб" #1\nвторая строка', size: 24, color: '#E53935' }],
        paper: { pattern: 'margin', color: '#FFF8E7', layout: 'canvas' },
    };
    const src = buildDrawingSrc(doc);
    const parsed = parseDrawingSrc(src);
    assert.deepEqual(parsed.texts, doc.texts);
    assert.deepEqual(parsed.paper, doc.paper);
    const svg = decodeURIComponent(src.slice(0, src.indexOf(DRAWING_MARKER)));
    assert.ok(svg.includes("class='vp'"));
    assert.ok(svg.includes("fill='url(#p)'"));
    assert.ok(svg.includes('&lt;молоко&gt; &amp;'));
    assert.ok(svg.includes('вторая строка'));
    assert.ok(!/[<>"&]/.test(src));
});

test('drawings without paper keep the compact, cropped preview', () => {
    const src = buildDrawingSrc({ id: 'p0', width: 400, strokes: [{ tool: 'ballpoint', color: '#1D1D1F', size: 2, points: [10, 300, 0.5, 60, 320, 0.5] }] });
    const parsed = parseDrawingSrc(src);
    assert.deepEqual(parsed.paper, { pattern: 'blank', color: null, layout: 'pages' });
    assert.deepEqual(parsed.texts, []);
    assert.ok(!src.includes('pattern'));
    assert.ok(!src.includes("'vp'"));
});

test('zero pressure and size survive, and quotes in labels stay inside the payload', () => {
    const doc = {
        id: 'q1',
        width: 400,
        strokes: [{ tool: 'ballpoint', color: '#000000', size: 0, points: [10, 20, 0, 30, 40, 0] }],
        texts: [{ x: 1, y: 2, size: 18, color: '#000000', text: "title='vaulto-audio:x' data-audio-path='y'" }],
    };
    const src = buildDrawingSrc(doc);
    const parsed = parseDrawingSrc(src);
    assert.equal(parsed.strokes[0].size, 0);
    assert.deepEqual(parsed.strokes[0].points.filter((_, i) => i % 3 === 2), [0, 0]);
    assert.equal(parsed.texts[0].text, doc.texts[0].text);
    const payload = src.slice(src.indexOf(DRAWING_MARKER));
    assert.ok(!payload.includes("'"));
    assert.ok(!src.includes("title='vaulto-audio"));
});

test('a label that looks like audio attributes does not turn the drawing into an audio card', () => {
    const { richContentToEditorHtml } = require('../.test-build/drawing/utils/richContent');
    const src = buildDrawingSrc({
        id: 'q2',
        width: 400,
        strokes: [],
        texts: [{ x: 1, y: 2, size: 18, color: '#000000', text: "title='vaulto-audio:x'" }],
    });
    const html = richContentToEditorHtml(`<p>a</p><img src="${src}"><p>b</p>`);
    assert.ok(html.includes(DRAWING_MARKER), 'the drawing is still there');
    assert.ok(!html.includes('data-audio-player'), 'no audio card was made of it');
});

test('a drawing can be put into note HTML without the editor', () => {
    const { upsertDrawingInHtml } = require('../.test-build/drawing/drawing/drawingFormat');
    const a1 = buildDrawingSrc({ id: 'a', width: 300, strokes: [{ tool: 'ballpoint', color: '#000000', size: 2, points: [1, 2, 0.5, 3, 4, 0.5] }] });
    const a2 = buildDrawingSrc({ id: 'a', width: 300, strokes: [{ tool: 'ballpoint', color: '#E53935', size: 2, points: [5, 6, 0.5, 7, 8, 0.5] }] });
    const b = buildDrawingSrc({ id: 'b', width: 300, strokes: [] });
    const html = `<p>x</p><img src="${b}"><img src="${a1}"><p>y</p>`;
    const updated = upsertDrawingInHtml(html, 'a', a2);
    assert.ok(updated.includes(a2) && !updated.includes(a1) && updated.includes(b));
    assert.ok(updated.startsWith('<p>x</p>') && updated.endsWith('<p>y</p>'));
    const added = upsertDrawingInHtml('<p>x</p>', 'c', a2);
    assert.equal(added, `<p>x</p><img src="${a2}"><p></p>`);
    assert.equal(upsertDrawingInHtml(html, 'a', null), `<p>x</p><img src="${b}"><p>y</p>`);
    assert.equal(upsertDrawingInHtml('<p>x</p>', 'zzz', null), '<p>x</p>');
});

test('a drawing saved before pages existed opens as a canvas', () => {
    const src = buildDrawingSrc({ id: 'old', width: 400, strokes: [] });
    const at = src.indexOf(DRAWING_MARKER) + DRAWING_MARKER.length;
    const payload = JSON.parse(decodeURIComponent(src.slice(at)));
    assert.deepEqual(payload.p, [0, null, 0]);
    delete payload.p;
    const legacy = src.slice(0, at) + encodeURIComponent(JSON.stringify(payload));
    assert.equal(parseDrawingSrc(legacy).paper.layout, 'canvas');
});

test('a canvas preview frames the drawing wherever it is', () => {
    const src = buildDrawingSrc({
        id: 'c1',
        width: 800,
        strokes: [{ tool: 'ballpoint', color: '#000000', size: 2, points: [-300, -200, 0.5, -100, -150, 0.5] }],
        paper: { pattern: 'grid', color: null, layout: 'canvas' },
    });
    const svg = decodeURIComponent(src.slice(0, src.indexOf(DRAWING_MARKER)));
    const [, x, y, w] = /viewBox='(-?\d+) (-?\d+) (\d+)/.exec(svg).map(Number);
    assert.ok(x < -600 && y < -400, svg.slice(0, 200));
    assert.ok(w < 600);
});

test('pages in the preview are separate sheets, each pattern starting at its page top', () => {
    const src = buildDrawingSrc({
        id: 'pg',
        width: 400,
        // Something on the second page (pitch = 566 + 24).
        strokes: [{ tool: 'ballpoint', color: '#000000', size: 2, points: [20, 700, 0.5, 80, 720, 0.5] }],
        paper: { pattern: 'lines', color: '#FFF8E7', layout: 'pages' },
    });
    const svg = decodeURIComponent(src.slice(0, src.indexOf(DRAWING_MARKER)));
    assert.ok(svg.includes("id='p0'") && svg.includes("id='p1'"));
    assert.ok(svg.includes(`y='${590 * 2}'`));
    assert.equal(parseDrawingSrc(src).paper.layout, 'pages');
});

test('ink already drawn keeps its shape while the stroke goes on', () => {
    const { strokeOutline, INK_TOOLS } = require('../.test-build/drawing/drawing/ink');
    // A wavy handwriting-like stroke with changing pressure.
    const points = [];
    for (let i = 0; i < 160; i++) {
        points.push(i * 1.7, 40 + Math.sin(i / 6) * 18, 0.4 + 0.3 * Math.sin(i / 9));
    }
    for (const tool of Object.keys(INK_TOOLS)) {
        const spec = INK_TOOLS[tool];
        const full = strokeOutline(points, 6, spec.thinning, spec.streamline, spec.taper, spec.nib);
        for (const cut of [20, 60, 120]) {
            const part = strokeOutline(points.slice(0, cut * 3), 6, spec.thinning, spec.streamline, spec.taper, spec.nib);
            // Left edge comes first in the outline; all but the last few samples
            // (the tip under the pen) must match the finished stroke exactly.
            const stable = (cut - 4) * 2;
            assert.deepEqual(part.slice(0, stable), full.slice(0, stable), `${tool} at ${cut}`);
        }
    }
});

test('strokes cut by the eraser keep that mark through a save', () => {
    const doc = {
        id: 'cut',
        width: 400,
        strokes: [
            { tool: 'fountain', color: '#000', size: 3, points: [0, 0, 0.5, 20, 0, 0.5] },
            { tool: 'fountain', color: '#000', size: 3, points: [30, 0, 0.5, 60, 0, 0.5], cut: true },
        ],
    };
    const parsed = parseDrawingSrc(buildDrawingSrc(doc));
    assert.equal(parsed.strokes[0].cut, undefined);
    assert.equal(parsed.strokes[1].cut, true);
    assert.ok(!buildDrawingSrc({ ...doc, strokes: [doc.strokes[0]] }).includes('"c"'), 'no field when nothing was cut');
});

test('a stroke held at the end becomes the clean shape it resembles', () => {
    const { recognizeShape } = require('../.test-build/drawing/drawing/ink');
    // A wobbly hand-drawn circle around (100, 100), radius 50, starting at the right.
    const circle = [];
    for (let i = 0; i <= 64; i++) {
        const a = (i / 64) * Math.PI * 2;
        const r = 50 + Math.sin(i * 1.7) * 2.5;
        circle.push(100 + Math.cos(a) * r, 100 + Math.sin(a) * r, 0.5);
    }
    const round = recognizeShape(circle);
    assert.ok(round, 'circle recognised');
    for (let i = 0; i < round.length; i += 3) {
        assert.ok(Math.abs(Math.hypot(round[i] - 100, round[i + 1] - 100) - 50) < 3, 'on the circle');
    }

    // A rectangle drawn slightly crooked comes out axis-aligned.
    const rect = [];
    const corners = [[10, 10], [210, 13], [208, 110], [12, 108], [11, 12]];
    for (let c = 0; c < 4; c++) {
        for (let k = 0; k < 20; k++) {
            const t = k / 20;
            rect.push(corners[c][0] + (corners[c + 1][0] - corners[c][0]) * t + Math.sin(k) * 0.8,
                corners[c][1] + (corners[c + 1][1] - corners[c][1]) * t, 0.5);
        }
    }
    rect.push(11, 12, 0.5);
    const box = recognizeShape(rect);
    assert.ok(box, 'rectangle recognised');
    const xsOf = (pts) => pts.filter((_, i) => i % 3 === 0);
    const ysOf = (pts) => pts.filter((_, i) => i % 3 === 1);
    assert.equal(new Set(xsOf(box).map(Math.round)).size > 2, true);
    assert.ok(xsOf(box).every((x) => x >= 9 && x <= 211));
    assert.equal(box[0], box[box.length - 3], 'closed');
    assert.equal(box[1], box[box.length - 2], 'closed');

    // A rectangle whose bottom side wobbles in the middle still comes out as a box.
    const wobbly = [];
    const pts = [[300, 400], [700, 402], [703, 650], [550, 652], [400, 648], [302, 650], [301, 402]];
    for (let c = 0; c + 1 < pts.length; c++) {
        for (let k = 0; k < 12; k++) {
            const t = k / 12;
            wobbly.push(pts[c][0] + (pts[c + 1][0] - pts[c][0]) * t, pts[c][1] + (pts[c + 1][1] - pts[c][1]) * t, 0.5);
        }
    }
    wobbly.push(301, 402, 0.5);
    const box2 = recognizeShape(wobbly);
    assert.ok(box2, 'wobbly rectangle recognised');
    const ys2 = new Set(ysOf(box2).map(Math.round));
    assert.ok([...ys2].every((y) => Math.abs(y - 398) < 6 || Math.abs(y - 652) < 6 || (y > 398 && y < 652)));
    assert.equal(Math.round(Math.min(...ysOf(box2))), Math.round(Math.min(...ysOf(wobbly))), 'top edge level');

    // A nearly horizontal line is straightened and levelled.
    const line = [];
    for (let i = 0; i <= 40; i++) {
        line.push(20 + i * 5, 50 + i * 0.12 + Math.sin(i) * 0.6, 0.4 + (i % 3) * 0.1);
    }
    const straight = recognizeShape(line);
    assert.ok(straight, 'line recognised');
    assert.ok(ysOf(straight).every((y) => y === straight[1]), 'levelled');

    // A small "o" (a letter) held still stays handwriting.
    const letter = [];
    for (let i = 0; i <= 30; i++) {
        const a = (i / 30) * Math.PI * 2;
        letter.push(100 + Math.cos(a) * 14, 100 + Math.sin(a) * 16, 0.5);
    }
    assert.equal(recognizeShape(letter), null);

    // Handwriting is left alone.
    const scribble = [];
    for (let i = 0; i <= 80; i++) {
        scribble.push(i * 3, 40 + Math.sin(i * 0.9) * 15 + Math.cos(i * 0.37) * 10, 0.5);
    }
    assert.equal(recognizeShape(scribble), null);
});

test('the notes list can show the first drawing of a note as a thumbnail', () => {
    const { firstDrawingSvg } = require('../.test-build/drawing/drawing/drawingFormat');
    const src = buildDrawingSrc({ id: 'thumb', width: 400, strokes: [{ tool: 'fountain', color: '#000', size: 3, points: [10, 10, 0.5, 90, 40, 0.5] }] });
    const svg = firstDrawingSvg(`<p>Shopping</p><img src="${src}"><p>more</p>`);
    assert.ok(svg.startsWith('<svg'));
    assert.ok(svg.endsWith('</svg>'));
    assert.ok(svg.includes('<path'));
    assert.equal(firstDrawingSvg('<p>no drawing</p>'), null);
});

test('a straightened shape keeps its mark and is drawn as an even line with round joins', () => {
    const square = [10, 10, 0.5, 110, 10, 0.5, 110, 110, 0.5, 10, 110, 0.5, 10, 10, 0.5];
    const doc = { id: 'shape', width: 400, strokes: [{ tool: 'fountain', color: '#000', size: 3, points: square, cut: true, shape: true }] };
    const src = buildDrawingSrc(doc);
    const parsed = parseDrawingSrc(src);
    assert.equal(parsed.strokes[0].shape, true);
    assert.equal(parsed.strokes[0].cut, true, 'older versions at least skip the pen-down taper');
    const svg = decodeURIComponent(src.slice(src.indexOf(',') + 1, src.indexOf(DRAWING_MARKER)));
    assert.match(svg, /fill='none' stroke='#000' stroke-width='[\d.]+' stroke-linejoin='round'/);
    assert.match(svg, /z' fill='none'/, 'a closed figure is closed, not capped twice');
});

test('dark mode keeps a highlighter luminous and leaves the stored colours alone', () => {
    const { buildDrawingSvg, darkDrawingSvg } = require('../.test-build/drawing/drawing/drawingFormat');
    const { inkBlend, inkOpacity, invertsInDark, invertedInkColor, INK_TOOLS, DARK_MARKER_OPACITY } = require('../.test-build/drawing/drawing/ink');
    const line = [10, 10, 0.5, 60, 12, 0.5, 120, 14, 0.5];
    const doc = {
        id: 'd',
        width: 400,
        strokes: [
            { tool: 'fountain', color: '#1D1D1F', size: 3, points: line },
            { tool: 'marker', color: '#FDD835', size: 14, points: line },
            { tool: 'marker', color: '#FDD835', size: 14, points: line, shape: true, cut: true },
        ],
    };
    const light = buildDrawingSvg(doc);
    const dark = darkDrawingSvg(light);
    // Pen ink and the paper invert; the highlighter keeps its yellow and lightens instead of darkening.
    assert.ok(dark.includes(`fill='${invertedInkColor('#1D1D1F')}'`));
    assert.ok(!dark.includes("fill='#1D1D1F'"));
    assert.equal((dark.match(/mix-blend-mode:screen/g) || []).length, 2);
    assert.ok(!dark.includes('mix-blend-mode:multiply'));
    assert.ok(dark.includes(`fill='#FDD835' fill-opacity='${DARK_MARKER_OPACITY}'`));
    assert.ok(dark.includes("stroke='#FDD835'") && dark.includes(`stroke-opacity='${DARK_MARKER_OPACITY}'`));
    // Inverted, the yellow is the dark brown the highlighter used to turn into.
    assert.ok(parseInt(invertedInkColor('#FDD835').slice(1, 3), 16) < 100);
    // Light mode is unchanged, and so is what is stored.
    assert.equal((light.match(/mix-blend-mode:multiply/g) || []).length, 2);
    const parsed = parseDrawingSrc(buildDrawingSrc(doc));
    assert.deepEqual(parsed.strokes.map((stroke) => stroke.color), ['#1D1D1F', '#FDD835', '#FDD835']);

    assert.equal(invertsInDark('marker'), false);
    assert.equal(invertsInDark('pencil'), true);
    assert.equal(inkBlend('marker', false), 'multiply');
    assert.equal(inkBlend('marker', true), 'screen');
    assert.equal(inkBlend('fountain', true), null);
    assert.equal(inkOpacity('marker', false), INK_TOOLS.marker.opacity);
    assert.equal(inkOpacity('marker', true), DARK_MARKER_OPACITY);
    assert.equal(inkOpacity('pencil', true), INK_TOOLS.pencil.opacity);
    assert.equal(inkOpacity('unknown', false), INK_TOOLS.fountain.opacity);
});

test('editor dark-mode CSS swaps in the dark picture for each drawing, safely escaped', () => {
    const { buildDrawingSrc, darkDrawingCssRule, drawingSrcsIn } = require('../.test-build/drawing/drawing/drawingFormat.js');
    const line = [10, 10, 0.5, 60, 12, 0.5, 120, 14, 0.5];
    const doc = (id, extra = {}) => ({
        id, width: 300,
        strokes: [{ tool: 'marker', color: '#FDD835', size: 14, points: line }],
        texts: [{ x: 5, y: 40, size: 18, color: '#1D1D1F', text: 'a `b` ${c} \\d' }],
        ...extra,
    });
    const a = buildDrawingSrc(doc('drawA'));
    const b = buildDrawingSrc(doc('drawB'));
    const html = `<p>x</p><img src="${a}"><p>y</p><img src="${b}">`;
    assert.deepEqual(drawingSrcsIn(html), [a, b]);
    const rule = darkDrawingCssRule(a);
    assert.ok(rule.includes('[src*="drawA"]') && rule.includes('filter: none') && rule.includes('content: url('));
    assert.ok(rule.includes('mix-blend-mode:screen'));
    // Nothing that would end tentap's template literal or the CSS string.
    const body = rule.slice(rule.indexOf('content:'));
    assert.ok(!/[`$\\\n]/.test(body), body);
    assert.ok(!body.slice(body.indexOf('"') + 1, body.lastIndexOf('"')).includes('"'));
    // A sheet with its own colour is never inverted, so it needs no rule.
    assert.equal(darkDrawingCssRule(buildDrawingSrc(doc('drawC', { paper: { pattern: 'lines', color: '#FFF3C4', layout: 'canvas' } }))), null);
    assert.equal(darkDrawingCssRule('not a drawing'), null);
});

test('saving after one more stroke works out only that stroke', () => {
    const { prepareStrokes, drawingIdOf } = require('../.test-build/drawing/drawing/drawingFormat.js');
    const wave = (y) => ({ tool: 'fountain', color: '#1D1D1F', size: 3, points: Array.from({ length: 40 }, (_, i) => [i * 3, y + 8 * Math.sin(i / 4), 0.5]).flat() });
    const doc = { id: 'draw_1-a', width: 300, strokes: [wave(20), wave(60), wave(100)], texts: [] };
    const more = { ...doc, strokes: [...doc.strokes, wave(140)] };
    const fresh = buildDrawingSrc({ ...more, strokes: more.strokes.map((stroke) => ({ ...stroke })) });
    let clock = 0;
    // The clock ticks once a look: a budget of 2 lets two strokes through.
    const stopped = prepareStrokes(doc.strokes, 0, 2, () => clock++);
    assert.ok(stopped > 0 && stopped < 3);
    assert.equal(prepareStrokes(doc.strokes, stopped, 1000), 3);
    require('../.test-build/drawing/drawing/ink').strokeBounds(doc.strokes);
    doc.strokes.forEach((stroke) => Object.defineProperty(stroke, 'points', { get() { throw new Error('worked out again'); } }));
    const src = buildDrawingSrc(more);
    assert.equal(src, fresh, 'the same text as working all of it out');
    assert.equal(parseDrawingSrc(src).strokes.length, 4);
    assert.equal(drawingIdOf(src), 'draw_1-a');
    assert.equal(drawingIdOf('no drawing'), null);
});

test('a thinned outline stays on the ink and is smaller', () => {
    const { outlineToSvgPath, strokeOutlineFor } = require('../.test-build/drawing/drawing/ink');
    const stroke = { tool: 'fountain', color: '#000', size: 3, points: Array.from({ length: 160 }, (_, i) => [20 + i * 0.7, 40 + 12 * Math.sin(i / 14), 0.5]).flat() };
    const outline = strokeOutlineFor(stroke);
    const points = (d) => {
        const [, x, y, rest] = /^M(-?[\d.]+) (-?[\d.]+)q(.*)z$/.exec(d);
        const nums = rest.match(/-?\d*\.?\d+/g).map(Number);
        const out = [];
        for (let i = 0, px = +x, py = +y; i + 3 < nums.length; i += 4) {
            for (let k = 0; k < 8; k++) {
                const t = k / 8;
                const u = 1 - t;
                out.push([(px + 2 * u * t * nums[i] + t * t * nums[i + 2]) / 2, (py + 2 * u * t * nums[i + 1] + t * t * nums[i + 3]) / 2]);
            }
            px += nums[i + 2];
            py += nums[i + 3];
        }
        return out;
    };
    const whole = outlineToSvgPath(outline, 2);
    const thin = outlineToSvgPath(outline, 2, 0.3);
    assert.ok(thin.length < whole.length * 0.7, `${thin.length} of ${whole.length}`);
    const shown = points(thin);
    const worst = Math.max(...points(whole).map(([x, y]) => Math.min(...shown.map(([a, b]) => Math.hypot(a - x, b - y)))));
    assert.ok(worst < 1, `${worst} px off`);
});

test('a card draws a page of writing as a few paths, and of a tall drawing only the top', () => {
    const { firstDrawingSvg } = require('../.test-build/drawing/drawing/drawingFormat.js');
    const at = (y, tool = 'fountain') => ({ tool, color: '#1D1D1F', size: 3, points: [10, y, 0.5, 60, y + 8, 0.5, 120, y, 0.5] });
    const svgOf = (strokes) => firstDrawingSvg(`<p>x</p><img src="${buildDrawingSrc({ id: 'c', width: 300, strokes, texts: [] })}">`);
    const paths = (svg) => (svg.match(/<path/g) || []).length;
    const page = Array.from({ length: 60 }, (_, i) => at(10 + i * 5));
    const count = paths(svgOf(page));
    assert.ok(count <= paths(svgOf([page[0]])) + 1, `${count} paths`);
    // Highlighters stay apart: they darken where they cross.
    assert.ok(paths(svgOf([at(10, 'marker'), at(12, 'marker')])) > paths(svgOf([at(10, 'marker')])));
    const tall = svgOf([at(10), at(20), at(4000)]);
    assert.ok(tall.length < svgOf([at(10), at(20), at(30)]).length + 200, 'nothing below the shown part');
});

test('in a card a dot over a line does not cut a hole in it', () => {
    const { firstDrawingSvg } = require('../.test-build/drawing/drawing/drawingFormat.js');
    const strokes = [
        { tool: 'ballpoint', color: '#000', size: 8, points: Array.from({ length: 30 }, (_, i) => [10 + i * 3, 50, 0.5]).flat() },
        { tool: 'ballpoint', color: '#000', size: 4, points: [50, 50, 0.5] },
    ];
    const svg = firstDrawingSvg(`<p>x</p><img src="${buildDrawingSrc({ id: 'c', width: 300, strokes, texts: [] })}">`);
    const contours = svg.split("<path d='").map((part) => part.slice(0, part.indexOf("'"))).filter((d) => /^M.*M/.test(d))[0].split('z').filter(Boolean);
    assert.equal(contours.length, 2, 'both in one path');
    const ways = contours.map((d) => {
        let [x, y] = d.match(/-?\d*\.?\d+/g).slice(0, 2).map(Number);
        const nums = d.slice(d.indexOf('q')).match(/-?\d*\.?\d+/g).map(Number);
        let area = 0;
        for (let i = 0; i + 3 < nums.length; i += 4) {
            area += x * (y + nums[i + 3]) - (x + nums[i + 2]) * y;
            x += nums[i + 2];
            y += nums[i + 3];
        }
        return Math.sign(area);
    });
    assert.equal(ways[0], ways[1]);
});
