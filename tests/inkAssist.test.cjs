const test = require('node:test');
const assert = require('node:assert/strict');
const {
    applyInkActions,
    describeInk,
    dominantColor,
    frameFor,
    parseInkActions,
    selectionArea,
    svgPathToPolylines,
} = require('../.test-build/drawing/drawing/inkAssist');
const { drawingReducer, initialDrawingState } = require('../.test-build/drawing/drawing/drawingModel');

const stroke = (x, y, color = '#1D1D1F') => ({ tool: 'fountain', color, size: 2, points: [x, y, 0.5, x + 40, y, 0.5] });
const label = (text, x, y) => ({ x, y, text, size: 20, color: '#1D1D1F' });
const content = (strokes, texts = []) => ({ strokes, texts, paper: { pattern: 'blank', color: null, layout: 'pages' }, images: [] });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test('a frame fits the picture into the size limit, never enlarging more than 2x', () => {
    const big = frameFor({ x: 0, y: 0, width: 2560, height: 1000 });
    assert.equal(big.width, 1280);
    assert.equal(big.scale, 0.5);
    const tiny = frameFor({ x: 0, y: 0, width: 100, height: 50 });
    assert.equal(tiny.scale, 2);
    assert.equal(tiny.width, 200);
});

test('the selection area is its box with room around it', () => {
    const c = content([stroke(100, 100), stroke(300, 200)], [label('hi', 50, 400)]);
    const area = selectionArea(c, [{ width: 30, height: 25 }], { strokes: [0, 1], texts: [0] });
    assert.deepEqual(area, { x: 50 - 48, y: 98 - 48, width: 342 - 50 + 96, height: 425 - 98 + 96 });
    assert.equal(selectionArea(c, [], { strokes: [], texts: [] }), null);
});

test('only ink in the area is described, in picture pixels, with ids the answer can use', () => {
    const c = content([stroke(10, 10), stroke(1000, 1000, '#E53935')], [label('note', 20, 50)]);
    const frame = { area: { x: 0, y: 0, width: 200, height: 100 }, scale: 2, width: 400, height: 200 };
    const { items, refs } = describeInk(c, [{ width: 40, height: 25 }], frame);
    assert.deepEqual(items.map((i) => i.id), ['s0', 't0']);
    assert.deepEqual(items[0].box, [16, 16, 88, 8]);
    assert.equal(items[1].text, 'note');
    assert.equal(refs.strokes.get('s0'), c.strokes[0]);
});

test('SVG paths become polylines: lines, relative moves, closing, curves and arcs', () => {
    assert.deepEqual(svgPathToPolylines('M 0 0 L 10 0 L 10 10 Z'), [[0, 0, 10, 0, 10, 10, 0, 0]]);
    assert.deepEqual(svgPathToPolylines('m5 5 h10 v10'), [[5, 5, 15, 5, 15, 15]]);
    assert.deepEqual(svgPathToPolylines('M0 0 10 0 10 10'), [[0, 0, 10, 0, 10, 10]], 'pairs after M are line-tos');
    const two = svgPathToPolylines('M0 0 L5 5 M20 20 L30 30');
    assert.equal(two.length, 2);
    const curve = svgPathToPolylines('M0 0 C 0 50 100 50 100 0')[0];
    assert.ok(curve.length > 8);
    near(curve[curve.length - 2], 100);
    near(curve[curve.length - 1], 0);
    const arc = svgPathToPolylines('M 0 50 A 50 50 0 0 1 100 50')[0];
    near(arc[arc.length - 2], 100);
    near(arc[arc.length - 1], 50);
    const top = Math.min(...arc.filter((_v, i) => i % 2 === 1));
    assert.ok(Math.abs(top - 0) < 1, 'a half circle through the top');
    assert.deepEqual(svgPathToPolylines('M 0 0 <bad>'), []);
    assert.deepEqual(svgPathToPolylines(''), []);
});

test('answers apply as one edit by identity, in document coordinates', () => {
    const a = stroke(10, 10);
    const b = stroke(100, 10);
    const t = label('x', 0, 0);
    const c = content([a, b], [t]);
    const frame = { area: { x: 100, y: 200, width: 400, height: 300 }, scale: 2, width: 800, height: 600 };
    const refs = { strokes: new Map([['s0', a], ['s1', b]]), texts: new Map([['t0', t]]) };
    // Ink drawn while the request ran sits before the referenced strokes now.
    const drawnMeanwhile = stroke(0, 0, '#000000');
    const now = { ...c, strokes: [drawnMeanwhile, a, b] };
    const result = applyInkActions(now, [
        { type: 'delete', ids: ['s0', 'ghost'] },
        { type: 'move', ids: ['s1', 't0'], dx: 20, dy: -10 },
        { type: 'recolor', ids: ['s1'], color: '#E53935' },
        { type: 'add_text', x: 40, y: 60, text: '= 42', size: 'l' },
        { type: 'add_paths', paths: [{ d: 'M 0 0 L 100 0', width: 'bold', color: '#43A047' }] },
        { type: 'write_note', markdown: '## Summary\n- one', mode: 'append' },
    ], frame, refs, '#123456');

    assert.equal(result.changed, true);
    const strokes = result.content.strokes;
    assert.equal(strokes[0], drawnMeanwhile, 'ink drawn meanwhile is kept');
    assert.equal(strokes.length, 3);
    assert.deepEqual(strokes[1].points, [110, 5, 0.5, 150, 5, 0.5], 'moved by half the picture pixels');
    assert.equal(strokes[1].color, '#E53935', 'recolor follows the moved stroke');
    assert.deepEqual(strokes[2].points, [100, 200, 0.5, 150, 200, 0.5]);
    assert.equal(strokes[2].shape, true);
    assert.equal(strokes[2].color, '#43A047');
    assert.deepEqual(result.content.texts[0], { ...t, x: 10, y: -5 });
    assert.deepEqual(result.content.texts[1], { x: 120, y: 230, text: '= 42', size: 28, color: '#123456' });
    assert.deepEqual(result.notes, [{ markdown: '## Summary\n- one', mode: 'append' }]);

    const s = drawingReducer(initialDrawingState(now), { type: 'replaceContent', content: result.content });
    assert.equal(s.undo.length, 1, 'one undo step');
    assert.equal(drawingReducer(s, { type: 'undo' }).content, now);
});

test('a reply-only answer leaves the drawing untouched', () => {
    const c = content([stroke(0, 0)]);
    const result = applyInkActions(c, [{ type: 'write_note', markdown: 'text' }], frameFor({ x: 0, y: 0, width: 10, height: 10 }), { strokes: new Map(), texts: new Map() }, '#000000');
    assert.equal(result.changed, false);
    assert.equal(result.content, c);
    const s = initialDrawingState(c);
    assert.equal(drawingReducer(s, { type: 'replaceContent', content: c }), s, 'no empty undo step');
});

test('corrections beside underlines stay on the sheet and below the handwriting', () => {
    // Tablet replay coordinates, with a representative handwritten term.
    const cases = [
        [530, 808, 364, 600, 368, '+12', 's'],
        [530, 808, 366, 806, 290, '+', 'm'],
        [532, 614, 334, 620, 302, '+', 'm'],
        [530, 810, 369, 838, 270, '+12', 'l'],
        [535, 805, 369, 832, 290, '+12', 'm'],
        [535, 808, 372, 832, 275, '+12', 'l'],
    ];
    for (const [x1, x2, y, x, ty, text, size] of cases) {
        const original = {
            tool: 'fountain', color: '#1D1D1F', size: 2,
            points: [x1 + 8, y - 90, 0.5, x1 + 8, y - 12, 0.5],
        };
        const c = content([original]);
        const frame = frameFor({ x: 0, y: 0, width: 1280, height: 640 });
        const result = applyInkActions(c, [
            { type: 'add_paths', paths: [{ d: `M ${x1} ${y} L ${x2} ${y}` }] },
            { type: 'add_text', x, y: ty, text, size },
        ], frame, { strokes: new Map([['s0', original]]), texts: new Map() }, '#e5484d', { docWidth: 820 });
        const label = result.content.texts[0];
        const line = result.added.strokes[0];
        const lineY = line.points[1];
        assert.equal(result.content.strokes[0], original, 'source ink remains untouched');
        assert.ok(label.x >= 0 && label.x + label.text.length * label.size * 0.8 <= 820);
        assert.ok(label.y >= lineY + line.size + Math.max(4, label.size * 0.25) - 1e-6);
        assert.ok(line.points[3] <= 820);
        assert.ok(Math.abs(label.x - (x1 + x2) / 2) < 65, 'label stays near the underline');
    }
});

test('a correction at the bottom of a page uses free space above the source', () => {
    const width = 400;
    const bottom = Math.round(width * Math.SQRT2);
    const source = { ...stroke(350, bottom - 12), size: 2 };
    const c = content([source]);
    const result = applyInkActions(c, [
        { type: 'add_paths', paths: [{ d: `M 350 ${bottom - 4} L 390 ${bottom - 4}` }] },
        { type: 'add_text', x: 420, y: bottom - 50, text: '+12' },
    ], { area: { x: 0, y: 0, width: 500, height: 600 }, scale: 1, width: 500, height: 600 },
    { strokes: new Map([['s0', source]]), texts: new Map() }, '#e5484d', { docWidth: width });
    const label = result.content.texts[0];
    assert.ok(label.x >= 0 && label.x + 48 <= width);
    assert.ok(label.y >= 0 && label.y + label.size * 1.25 <= bottom - 14);
});

test('annotations avoid other handwriting and map picture coordinates back to the page', () => {
    const source = { ...stroke(100, 100), size: 2, points: [100, 100, 0.5, 140, 120, 0.5] };
    const nextLine = { ...stroke(90, 135), size: 2, points: [90, 135, 0.5, 160, 160, 0.5] };
    const c = content([source, nextLine]);
    const frame = { area: { x: 80, y: 80, width: 100, height: 120 }, scale: 2, width: 200, height: 240 };
    const result = applyInkActions(c, [
        { type: 'add_paths', paths: [{ d: 'M 40 84 L 120 84' }] },
        { type: 'add_text', x: 195, y: 40, text: '+12' },
    ], frame, { strokes: new Map([['s0', source]]), texts: new Map() }, '#e5484d', { docWidth: 400 });
    const label = result.added.texts[0];
    assert.equal(result.content.strokes[0], source);
    assert.equal(result.content.strokes[1], nextLine);
    assert.ok(label.y + label.size * 1.25 <= 133 || label.y >= 162,
        'correction does not cover the next handwritten line');
    assert.ok(label.x >= 0 && label.x + 48 <= 400);
});

test('an underline with no room at the page edge is retained', () => {
    const width = 400;
    const bottom = Math.round(width * Math.SQRT2);
    const source = { ...stroke(100, bottom - 2), size: 2 };
    const result = applyInkActions(content([source]), [
        { type: 'add_paths', paths: [{ d: `M 100 ${bottom - 2} L 140 ${bottom - 2}` }] },
        { type: 'add_text', x: 120, y: bottom - 40, text: '+12' },
    ], { area: { x: 0, y: 0, width: 500, height: 600 }, scale: 1, width: 500, height: 600 },
    { strokes: new Map([['s0', source]]), texts: new Map() }, '#e5484d', { docWidth: width });
    assert.equal(result.added.strokes.length, 1);
    assert.equal(result.content.strokes[0], source);
    assert.ok(result.added.texts[0].y + 25 < bottom - 4);
});

test('ordinary text commands preserve positions and canvas coordinates may be negative', () => {
    const c = { ...content([]), paper: { pattern: 'blank', color: null, layout: 'canvas' } };
    const frame = { area: { x: 100, y: 200, width: 200, height: 100 }, scale: 2, width: 400, height: 200 };
    const result = applyInkActions(c, [{ type: 'add_text', x: -300, y: 30, text: 'Hello' }],
        frame, { strokes: new Map(), texts: new Map() }, '#000000', { docWidth: 400 });
    assert.deepEqual(result.content.texts[0], { x: -50, y: 215, text: 'Hello', size: 20, color: '#000000' });
    const empty = applyInkActions(c, [], frame, { strokes: new Map(), texts: new Map() }, '#000000', { docWidth: 400 });
    assert.equal(empty.content, c);
    assert.equal(empty.changed, false);
});

test('ordinary diagrams and unmatched red commands retain their coordinates', () => {
    const source = stroke(100, 100);
    const c = content([source]);
    const frame = { area: { x: 0, y: 0, width: 400, height: 500 }, scale: 1, width: 400, height: 500 };
    const refs = { strokes: new Map([['s0', source]]), texts: new Map() };
    const result = applyInkActions(c, [
        { type: 'add_paths', paths: [
            { d: 'M 100 104 L 140 104', color: '#123456' },
            { d: 'M 100 106 L 140 106', color: '#E5484D' },
            { d: 'M 200 200 L 220 220', color: '#E5484D' },
        ] },
        { type: 'add_text', x: 145, y: 90, text: 'Axis', color: '#123456' },
        { type: 'add_text', x: 380, y: 450, text: 'Unmatched', color: '#e5484d' },
    ], frame, refs, '#000000', { docWidth: 400 });
    assert.deepEqual(result.added.strokes.map((s) => s.points), [
        [100, 104, 0.5, 140, 104, 0.5],
        [100, 106, 0.5, 140, 106, 0.5],
        [200, 200, 0.5, 220, 220, 0.5],
    ]);
    assert.deepEqual(result.added.texts.map(({ x, y }) => [x, y]), [[145, 90], [380, 450]]);
});

test('mixed commands adjust only the paired red correction', () => {
    const source = stroke(100, 100);
    const result = applyInkActions(content([source]), [
        { type: 'add_paths', paths: [
            { d: 'M 100 104 L 140 104', color: '#e5484d' },
            { d: 'M 100 106 L 140 106', color: '#123456' },
        ] },
        { type: 'add_text', x: 145, y: 90, text: 'Axis', color: '#123456' },
        { type: 'add_text', x: 145, y: 90, text: '+12', color: '#E5484D' },
    ], { area: { x: 0, y: 0, width: 400, height: 500 }, scale: 1, width: 400, height: 500 },
    { strokes: new Map([['s0', source]]), texts: new Map() }, '#000000', { docWidth: 400 });
    assert.equal(result.content.strokes[0], source);
    assert.notEqual(result.added.strokes[0].points[1], 104);
    assert.deepEqual(result.added.strokes[1].points, [100, 106, 0.5, 140, 106, 0.5]);
    assert.deepEqual([result.added.texts[0].x, result.added.texts[0].y], [145, 90]);
    assert.notDeepEqual([result.added.texts[1].x, result.added.texts[1].y], [145, 90]);
});

test('unusable actions leave the selected ink unchanged', () => {
    const a = stroke(0, 0);
    const c = content([a]);
    const actions = parseInkActions([
        { type: 'add_text', x: 1, y: 2, text: '  ' },
        { type: 'delete', ids: ['missing'] },
        { type: 'move', ids: ['s0'], dx: 0, dy: 0 },
        { type: 'recolor', ids: ['s0'], color: '#1d1d1f' },
        { type: 'add_paths', paths: [{ d: 'invalid' }] },
        { type: 'write_note', markdown: '  ' },
    ]);
    const result = applyInkActions(c, actions, frameFor({ x: 0, y: 0, width: 10, height: 10 }),
        { strokes: new Map([['s0', a]]), texts: new Map() }, '#000000');
    assert.equal(result.changed, false);
    assert.equal(result.content, c);
    assert.deepEqual(result.notes, []);
});

test('server answers are checked again on the device', () => {
    const actions = parseInkActions([
        { type: 'add_text', x: 1, y: 2, text: 'a', size: 'xl', color: 'red' },
        { type: 'add_text', x: 'no', y: 2, text: 'a' },
        { type: 'add_paths', paths: [{ d: 'M0 0L1 1', width: 'huge' }, { nope: 1 }] },
        { type: 'recolor', ids: ['s1'], color: 'blue' },
        { type: 'move', ids: ['s1', 7], dx: 1, dy: 2 },
        { type: 'explode' },
        null,
    ]);
    assert.deepEqual(actions, [
        { type: 'add_text', x: 1, y: 2, text: 'a', size: 'm', color: undefined },
        { type: 'add_paths', paths: [{ d: 'M0 0L1 1', color: undefined, width: 'normal' }] },
        { type: 'move', ids: ['s1'], dx: 1, dy: 2 },
    ]);
    assert.deepEqual(parseInkActions('nope'), []);
});

test('new ink takes the colour the page is mostly written in', () => {
    const marker = { ...stroke(0, 0, '#FDD835'), tool: 'marker', points: new Array(300).fill(1) };
    assert.equal(dominantColor([stroke(0, 0, '#1E88E5'), stroke(0, 0, '#1E88E5'), stroke(0, 0, '#000000'), marker], '#1D1D1F'), '#1E88E5');
    assert.equal(dominantColor([], '#1D1D1F'), '#1D1D1F');
});
