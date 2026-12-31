const test = require('node:test');
const assert = require('node:assert/strict');
const { drawingReducer, initialDrawingState, selectInLasso, layoutNeedsFit, openingCanvasView } = require('../.test-build/drawing/drawing/drawingModel');

test('opening a canvas shows negative and distant notes together without enlarging normal notes', () => {
    const view = { width: 1280, height: 640 };
    assert.equal(openingCanvasView({ minX: 18, minY: 50, maxX: 200, maxY: 120 }, view, 1, 12, 0.15), null);
    for (const base of [1, 0.5]) {
        const box = { minX: -1200, minY: -100, maxX: 2000, maxY: 860 };
        const { tx, ty, zoom } = openingCanvasView(box, view, base, 12, 0.15);
        assert.ok(zoom <= 1 && zoom >= 0.15);
        assert.ok(tx + box.minX * base * zoom >= 11.99 && tx + box.maxX * base * zoom <= 1268.01);
        assert.ok(ty + box.minY * base * zoom >= 11.99 && ty + box.maxY * base * zoom <= 628.01);
    }
});

const stroke = (y) => ({ tool: 'ballpoint', color: '#000', size: 2, points: [10, y, 0.5, 50, y, 0.5] });
const label = (text, y = 100) => ({ x: 20, y, text, size: 20, color: '#000' });
const run = (actions, state = initialDrawingState()) => actions.reduce(drawingReducer, state);

test('every stroke is one undo step and redo restores it', () => {
    let s = run([{ type: 'addStroke', stroke: stroke(10) }, { type: 'addStroke', stroke: stroke(20) }]);
    assert.equal(s.content.strokes.length, 2);
    s = drawingReducer(s, { type: 'undo' });
    assert.equal(s.content.strokes.length, 1);
    s = drawingReducer(s, { type: 'redo' });
    assert.equal(s.content.strokes.length, 2);
    s = run([{ type: 'undo' }, { type: 'addStroke', stroke: stroke(30) }], s);
    assert.equal(s.redo.length, 0, 'a new edit drops the redo branch');
});

test('one eraser drag in whole-stroke mode that removes several strokes and a label is one undo step', () => {
    let s = run([
        { type: 'addStroke', stroke: stroke(10) },
        { type: 'addStroke', stroke: stroke(40) },
        { type: 'addText', text: label('note', 70) },
    ]);
    const boxes = [{ width: 60, height: 25 }];
    s = run([
        { type: 'eraseAt', x: 30, y: 10, radius: 5, boxes, mode: 'stroke' },
        { type: 'eraseAt', x: 30, y: 40, radius: 5, boxes, mode: 'stroke' },
        { type: 'eraseAt', x: 30, y: 80, radius: 5, boxes, mode: 'stroke' },
        { type: 'eraseEnd' },
    ], s);
    assert.equal(s.content.strokes.length, 0);
    assert.equal(s.content.texts.length, 0);
    s = drawingReducer(s, { type: 'undo' });
    assert.equal(s.content.strokes.length, 2);
    assert.equal(s.content.texts.length, 1);
});

test('erasing empty space changes nothing and adds no undo step', () => {
    const s = run([{ type: 'addStroke', stroke: stroke(10) }]);
    const after = run([{ type: 'eraseAt', x: 500, y: 500, radius: 5, boxes: [] }, { type: 'eraseEnd' }], s);
    assert.equal(after.undo.length, s.undo.length);
    assert.equal(after.content, s.content);
});

test('labels: empty ones are not kept, edits and moves are undoable', () => {
    let s = run([{ type: 'addText', text: label('   ') }]);
    assert.equal(s.content.texts.length, 0);
    s = run([
        { type: 'addText', text: label('first') },
        { type: 'updateText', index: 0, patch: { x: 200, y: 300 } },
        { type: 'updateText', index: 0, patch: { text: 'second' } },
    ], s);
    assert.deepEqual(s.content.texts[0], { ...label('second'), x: 200, y: 300 });
    s = drawingReducer(s, { type: 'undo' });
    assert.equal(s.content.texts[0].text, 'first');
    s = drawingReducer(s, { type: 'updateText', index: 0, patch: { text: '' } });
    assert.equal(s.content.texts.length, 0, 'clearing a label removes it');
});

test('an update that changes nothing is not an undo step', () => {
    const s = run([{ type: 'addText', text: label('same') }]);
    assert.equal(drawingReducer(s, { type: 'updateText', index: 0, patch: { text: 'same' } }), s);
});

test('paper is part of the content and its change can be undone', () => {
    let s = run([{ type: 'setPaper', paper: { pattern: 'grid', color: '#FFF8E7', layout: 'pages' } }]);
    assert.deepEqual(s.content.paper, { pattern: 'grid', color: '#FFF8E7', layout: 'pages' });
    s = drawingReducer(s, { type: 'setPaper', paper: { pattern: 'grid', color: '#FFF8E7', layout: 'canvas' } });
    assert.equal(s.content.paper.layout, 'canvas');
    s = drawingReducer(s, { type: 'undo' });
    s = drawingReducer(s, { type: 'undo' });
    assert.deepEqual(s.content.paper, { pattern: 'blank', color: null, layout: 'pages' });
});

const canvasPaper = { pattern: 'grid', color: '#FFF8E7', layout: 'canvas' };
const pagesPaper = { ...canvasPaper, layout: 'pages' };

test('page conversion leaves objects on one or several valid sheets in place', () => {
    const content = {
        paper: canvasPaper,
        strokes: [{ tool: 'ballpoint', color: '#000', size: 2, points: [10, 10, 0.5, 80, 90, 0.5] }],
        texts: [{ x: 10, y: 170, text: 'label', size: 10, color: '#000' }],
        images: [{ x: 10, y: 340, width: 50, height: 50, data: 'a', thumb: 'b' }],
    };
    const boxes = [{ width: 30, height: 13 }];
    assert.equal(layoutNeedsFit(content, 100, boxes), false);
    const state = initialDrawingState(content);
    const changed = drawingReducer(state, { type: 'setPaper', paper: pagesPaper, docWidth: 100, boxes });
    assert.equal(changed.content.strokes, content.strokes);
    assert.equal(changed.content.texts, content.texts);
    assert.equal(changed.content.images, content.images);
    assert.equal(drawingReducer(changed, { type: 'undo' }).content, content);
});

test('page fit detects edges, gaps, text boxes and pictures independently', () => {
    const empty = { strokes: [], texts: [], paper: canvasPaper, images: [] };
    assert.equal(layoutNeedsFit(empty, 100), false);
    assert.equal(layoutNeedsFit({ ...empty, texts: [{ x: -5, y: -5, text: '  ', size: 10, color: '#000' }] }, 100), false);
    assert.equal(layoutNeedsFit({ ...empty, strokes: [{ tool: 'ballpoint', color: '#000', size: 2, points: [20, 130, 0.5, 20, 170, 0.5] }] }, 100), true);
    assert.equal(layoutNeedsFit({ ...empty, images: [{ x: 5, y: 145, width: 10, height: 5, data: '', thumb: '' }] }, 100), true);
    const text = { x: 75, y: 10, text: 'a', size: 10, color: '#000' };
    assert.equal(layoutNeedsFit({ ...empty, texts: [text] }, 100, [{ width: 30, height: 12 }]), true);
    assert.equal(layoutNeedsFit({ ...empty, texts: [text] }, 100, [{ width: 20, height: 12 }]), false);
    assert.equal(layoutNeedsFit({ ...empty, images: [{ x: 90, y: 10, width: 20, height: 10, data: '', thumb: '' }] }, 100), true);
    assert.equal(layoutNeedsFit({ ...empty, strokes: [{ tool: 'ballpoint', color: '#000', size: 2, points: [-5, 10, 0.5] }] }, 0), false);
});

test('fitting uses one uniform transform, preserves ink timing and is one undo step', () => {
    const original = {
        paper: canvasPaper,
        strokes: [{ tool: 'ballpoint', color: '#000', size: 4, points: [-100, -50, 0.3, 100, 50, 0.8], rec: 2, at: 1234 }],
        texts: [{ x: -50, y: 60, text: 'one\ntwo', size: 20, color: '#123' }],
        images: [{ x: 100, y: 70, width: 100, height: 100, data: 'image', thumb: 'thumb' }],
    };
    const state = initialDrawingState(original);
    const boxes = [{ width: 60, height: 50 }];
    const changed = drawingReducer(state, { type: 'setPaper', paper: pagesPaper, docWidth: 100, boxes });
    assert.equal(changed.undo.length, 1);
    assert.equal(changed.content.paper.layout, 'pages');
    const scale = changed.content.strokes[0].size / original.strokes[0].size;
    assert.ok(scale > 0 && scale < 1);
    assert.ok(Math.abs(changed.content.texts[0].size / 20 - scale) < 1e-9);
    assert.ok(Math.abs(changed.content.images[0].width / 100 - scale) < 1e-9);
    assert.equal(changed.content.strokes[0].rec, 2);
    assert.equal(changed.content.strokes[0].at, 1234);
    assert.equal(changed.content.strokes[0].points[2], 0.3);
    assert.equal(changed.content.strokes[0].points[5], 0.8);
    assert.equal(changed.content.images[0].data, 'image');
    const scaledBoxes = boxes.map(({ width, height }) => ({ width: width * scale, height: height * scale }));
    assert.equal(layoutNeedsFit(changed.content, 100, scaledBoxes), false);
    assert.equal(drawingReducer(changed, { type: 'undo' }).content, original);
    assert.equal(drawingReducer(drawingReducer(changed, { type: 'undo' }), { type: 'redo' }).content, changed.content);
});

test('the eraser rubs out only the ink under it and splits the stroke there', () => {
    const long = { tool: 'fountain', color: '#000', size: 2, points: [0, 10, 0.5, 100, 10, 0.5] };
    const kept = drawingReducer(run([{ type: 'addStroke', stroke: long }]), { type: 'eraseAt', x: 50, y: 10, radius: 5, boxes: [] });
    const [left, right] = kept.content.strokes;
    assert.equal(kept.content.strokes.length, 2);
    // Cut where the circle (grown by half the line width) meets the line, not at a sample.
    const round = (points) => points.map((value) => Math.round(value * 1000) / 1000);
    assert.deepEqual(round(left.points), [0, 10, 0.5, 44, 10, 0.5]);
    assert.deepEqual(round(right.points), [56, 10, 0.5, 100, 10, 0.5]);
    assert.equal(left.cut, undefined, 'the first piece keeps the pen-down start');
    assert.equal(right.cut, true, 'the cut end is not tapered like a pen-down');
});

test('partial erasing leaves untouched strokes as they were and removes covered ones', () => {
    const near = stroke(10);
    const far = stroke(200);
    const s = run([{ type: 'addStroke', stroke: near }, { type: 'addStroke', stroke: far }]);
    const dot = { tool: 'ballpoint', color: '#000', size: 2, points: [30, 10, 0.5] };
    const after = run([
        { type: 'addStroke', stroke: dot },
        { type: 'eraseAt', x: 30, y: 10, radius: 30, boxes: [] },
        { type: 'eraseEnd' },
    ], s);
    assert.deepEqual(after.content.strokes, [far]);
    assert.equal(after.content.strokes[0], far, 'same object, so its cached path is reused');
    assert.equal(drawingReducer(after, { type: 'undo' }).content.strokes.length, 3);
});

test('a fast eraser move erases along its whole path, not only where samples landed', () => {
    const across = { tool: 'ballpoint', color: '#000', size: 2, points: [0, 50, 0.5, 100, 50, 0.5] };
    const s = run([{ type: 'addStroke', stroke: across }]);
    const missed = drawingReducer(s, { type: 'eraseAt', x: 50, y: 0, radius: 5, boxes: [] });
    assert.equal(missed.content, s.content, 'one centre far from the line erases nothing');
    const swept = drawingReducer(s, { type: 'eraseAt', x: 50, y: 0, path: [50, 25, 50, 50, 50, 75, 50, 100], radius: 5, boxes: [] });
    assert.equal(swept.content.strokes.length, 2);
});

test('the lasso picks what it encloses; moving, copying, recolouring and deleting it are undoable', () => {
    let s = run([
        { type: 'addStroke', stroke: stroke(10) },
        { type: 'addStroke', stroke: stroke(200) },
        { type: 'addText', text: label('hi', 40) },
    ]);
    const boxes = [{ width: 30, height: 20 }];
    // A loop around the top: the first stroke and the label, not the stroke at y = 200.
    const loop = [0, 0, 100, 0, 100, 100, 0, 100];
    const picked = selectInLasso(s.content, boxes, loop);
    assert.deepEqual(picked, { strokes: [0], texts: [0], images: [] });
    // A loop that only crosses part of a stroke leaves it out.
    assert.deepEqual(selectInLasso(s.content, boxes, [0, 0, 20, 0, 20, 300, 0, 300]).strokes, []);

    s = drawingReducer(s, { type: 'moveSelection', selection: picked, dx: 5, dy: 7 });
    assert.deepEqual(s.content.strokes[0].points, [15, 17, 0.5, 55, 17, 0.5]);
    assert.equal(s.content.texts[0].y, 47);
    assert.equal(s.content.strokes[1], drawingReducer(s, { type: 'undo' }).content.strokes[1], 'others untouched');

    s = drawingReducer(s, { type: 'duplicateSelection', selection: picked, dx: 20, dy: 20 });
    assert.equal(s.content.strokes.length, 3);
    assert.deepEqual(s.content.strokes[2].points, [35, 37, 0.5, 75, 37, 0.5]);
    assert.equal(s.content.texts.length, 2);

    s = drawingReducer(s, { type: 'recolorSelection', selection: picked, color: '#E53935' });
    assert.equal(s.content.strokes[0].color, '#E53935');
    assert.equal(s.content.strokes[1].color, '#000');

    s = drawingReducer(s, { type: 'deleteSelection', selection: picked });
    assert.equal(s.content.strokes.length, 2);
    assert.equal(s.content.texts.length, 1);
    s = drawingReducer(s, { type: 'undo' });
    assert.equal(s.content.strokes.length, 3);
});

test('a lasso over a full page picks the right strokes without a long pause', () => {
    // 2000 handwritten strokes of 200 samples each, in rows across a page.
    const strokes = [];
    for (let row = 0; row < 40; row++) {
        for (let col = 0; col < 50; col++) {
            const points = [];
            for (let k = 0; k < 200; k++) {
                points.push(col * 20 + (k / 200) * 15, row * 30 + Math.sin(k / 10) * 5, 0.5);
            }
            strokes.push({ tool: 'ballpoint', color: '#000', size: 2, points });
        }
    }
    // A long, finely sampled loop (one point every few pixels) around rows 0-9, columns 0-24.
    const loop = [];
    const edge = (x0, y0, x1, y1) => {
        for (let t = 0; t < 1; t += 1 / 500) {
            loop.push(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
        }
    };
    edge(-5, -10, 495, -10);
    edge(495, -10, 495, 290);
    edge(495, 290, -5, 290);
    edge(-5, 290, -5, -10);
    const content = { strokes, texts: [], images: [] };
    const started = Date.now();
    const picked = selectInLasso(content, [], loop);
    const took = Date.now() - started;
    const expected = [];
    for (let row = 0; row < 10; row++) {
        for (let col = 0; col < 25; col++) {
            expected.push(row * 50 + col);
        }
    }
    assert.deepEqual(picked.strokes, expected);
    assert.ok(took < 150, `selection took ${took} ms`);
});

test('restore brings back the content and its undo history', () => {
    const before = run([{ type: 'addStroke', stroke: stroke(10) }, { type: 'addStroke', stroke: stroke(20) }, { type: 'undo' }]);
    let s = drawingReducer(initialDrawingState(), { type: 'restore', state: before });
    assert.equal(s.content.strokes.length, 1);
    assert.equal(s.undo.length, 1);
    assert.equal(s.redo.length, 1);
    s = drawingReducer(s, { type: 'redo' });
    assert.equal(s.content.strokes.length, 2);
});

test('a batched eraser path matches individual passes for both modes and undoes as one drag', () => {
    let seed = 12345;
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const strokes = Array.from({ length: 50 }, () => ({
        tool: 'fountain', color: '#000', size: 2,
        points: Array.from({ length: 20 }, () => [random() * 200, random() * 200, random()]).flat(),
    }));
    const original = initialDrawingState({
        strokes, texts: [label('one', 70), label('two', 150)],
        paper: { pattern: 'blank', color: null, layout: 'pages' },
    });
    const boxes = [{ width: 60, height: 25 }, { width: 60, height: 25 }];
    const path = [20, 70, 40, 80, 60, 90, 80, 100, 100, 110];
    for (const mode of ['partial', 'stroke']) {
        const action = { type: 'eraseAt', x: 10, y: 60, radius: 12, boxes, mode };
        const batched = drawingReducer(original, { ...action, path });
        let sequential = drawingReducer(original, action);
        for (let i = 0; i < path.length; i += 2) {
            sequential = drawingReducer(sequential, { ...action, x: path[i], y: path[i + 1] });
        }
        assert.deepEqual(batched.content, sequential.content);
        const ended = drawingReducer(batched, { type: 'eraseEnd' });
        assert.equal(ended.undo.length, 1);
        assert.equal(drawingReducer(ended, { type: 'undo' }).content, original.content);
        const undone = drawingReducer(ended, { type: 'undo' });
        assert.equal(drawingReducer(undone, { type: 'redo' }).content, batched.content);
    }
});

test('transformSelection scales a stroke about the pivot and widens its line, as one undo step', () => {
    let s = run([{ type: 'addStroke', stroke: stroke(10) }, { type: 'addStroke', stroke: stroke(40) }]);
    const picked = { strokes: [0], texts: [] };
    s = drawingReducer(s, { type: 'transformSelection', selection: picked, boxes: [], transform: { dx: 0, dy: 0, scale: 2, angle: 0, px: 10, py: 10 } });
    assert.deepEqual(s.content.strokes[0].points, [10, 10, 0.5, 90, 10, 0.5], 'pivot stays, the far end doubles its distance, pressure kept');
    assert.equal(s.content.strokes[0].size, 4);
    assert.deepEqual(s.content.strokes[1], stroke(40), 'unselected strokes are untouched');
    s = drawingReducer(s, { type: 'undo' });
    assert.deepEqual(s.content.strokes[0], stroke(10));
});

test('transformSelection turns strokes about the pivot and keeps labels upright around their centre', () => {
    let s = run([{ type: 'addStroke', stroke: stroke(10) }, { type: 'addText', text: label('hi', 100) }]);
    const boxes = [{ width: 40, height: 20 }];
    s = drawingReducer(s, {
        type: 'transformSelection', selection: { strokes: [0], texts: [0] }, boxes,
        transform: { dx: 0, dy: 0, scale: 1, angle: Math.PI / 2, px: 10, py: 10 },
    });
    const pts = s.content.strokes[0].points.map((v) => Math.round(v * 1000) / 1000);
    assert.deepEqual(pts, [10, 10, 0.5, 10, 50, 0.5], 'a quarter turn sends +x to +y');
    const t = s.content.texts[0];
    // Label centre (40, 110) turns about (10, 10) to (-90, 40); the box stays upright.
    assert.ok(Math.abs(t.x - (-90 - 20)) < 1e-9 && Math.abs(t.y - (40 - 10)) < 1e-9);
    assert.equal(t.size, 20);
});

test('transformSelection scales labels and clamps extreme scales; a no-op adds no undo step', () => {
    let s = run([{ type: 'addText', text: label('hi', 100) }]);
    const boxes = [{ width: 40, height: 20 }];
    const before = s.undo.length;
    s = drawingReducer(s, { type: 'transformSelection', selection: { strokes: [], texts: [0] }, boxes, transform: { dx: 0, dy: 0, scale: 1, angle: 0, px: 0, py: 0 } });
    assert.equal(s.undo.length, before);
    s = drawingReducer(s, { type: 'transformSelection', selection: { strokes: [], texts: [0] }, boxes, transform: { dx: 5, dy: 0, scale: 1000, angle: 0, px: 40, py: 110 } });
    assert.equal(s.content.texts[0].size, 200, 'scale is clamped to 10x');
    assert.equal(s.content.texts[0].x, 40 - 200 + 5, 'the centre stays (plus the move)');
});

test('paste adds copies on top as one undo step, without recording times', () => {
    let s = run([{ type: 'addStroke', stroke: stroke(10) }]);
    s = drawingReducer(s, {
        type: 'paste', dx: 24, dy: 0,
        strokes: [{ ...stroke(40), rec: 0, at: 500 }],
        texts: [label('copied', 60)],
    });
    assert.equal(s.content.strokes.length, 2);
    assert.deepEqual(s.content.strokes[1].points, [34, 40, 0.5, 74, 40, 0.5]);
    assert.equal(s.content.strokes[1].at, undefined);
    assert.equal(s.content.strokes[1].rec, undefined);
    assert.equal(s.content.texts[0].x, 44);
    s = drawingReducer(s, { type: 'undo' });
    assert.equal(s.content.strokes.length, 1);
    assert.equal(s.content.texts.length, 0);
});

test('lasso preserves corners when pointer samples are unevenly spaced', () => {
    const loop = [];
    for (let i = 0; i < 1000; i++) loop.push(i / 10, 0);
    loop.push(100, 0, 100, 100, 0, 100);
    const content = {
        strokes: [{ ...stroke(50), points: [20, 50, 0.5, 80, 50, 0.5] }],
        texts: [{ ...label('inside', 30), x: 30 }],
        images: [{ x: 40, y: 40, width: 10, height: 10 }],
        paper: canvasPaper,
    };
    assert.deepEqual(selectInLasso(content, [{ width: 20, height: 10 }], loop),
        { strokes: [0], texts: [0], images: [0] });
});

test('lasso votes cover the whole stroke without repeatedly sampling one phase', () => {
    const points = [];
    for (let i = 0; i < 96; i++) points.push(i % 2 ? 90 : 25, i % 2 ? 90 : 25, 0.5);
    const content = { strokes: [{ ...stroke(50), points }], texts: [], paper: canvasPaper };
    const loop = [0, 0, 100, 0, 0, 100];
    assert.deepEqual(selectInLasso(content, [], loop).strokes, [], 'half the samples are outside');
    points[3] = 25;
    points[4] = 25;
    points[9] = 25;
    points[10] = 25;
    assert.deepEqual(selectInLasso(content, [], loop).strokes, [0], 'a clear majority is inside');
});

test('lasso matches an even-odd ray test for crossing loops and points at different heights', () => {
    let seed = 42;
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    const contains = (x, y, loop) => {
        let result = false;
        for (let i = 0, j = loop.length - 2; i < loop.length; j = i, i += 2) {
            const ax = loop[i], ay = loop[i + 1], bx = loop[j], by = loop[j + 1];
            if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) result = !result;
        }
        return result;
    };
    for (let trial = 0; trial < 10; trial++) {
        const loop = Array.from({ length: 180 }, () => random() * 200 - 100);
        const texts = Array.from({ length: 150 }, () => ({ ...label('x'), x: random() * 240 - 120, y: random() * 240 - 120 }));
        const boxes = texts.map(() => ({ width: 2, height: 2 }));
        const expected = texts.flatMap((t, i) => contains(t.x + 1, t.y + 1, loop) ? [i] : []);
        assert.deepEqual(selectInLasso({ strokes: [], texts, paper: canvasPaper }, boxes, loop).texts, expected);
    }
});

test('incomplete, non-finite and flat lasso loops select nothing', () => {
    const content = { strokes: [stroke(10)], texts: [label('x')], paper: canvasPaper };
    for (const loop of [[0, 0, 100, 0, 100], [0, 0, 100, 0, 100, NaN], [0, 0, 50, 0, 100, 0]]) {
        assert.deepEqual(selectInLasso(content, [], loop), { strokes: [], texts: [], images: [] });
    }
});

test('a drag inside a tiny selection moves the ink at every zoom and leaves the handles usable', () => {
    const { selectionHandles, selectionActionAt } = require('../.test-build/drawing/drawing/drawingModel');
    const box = { minX: -2, minY: 78, maxX: 2, maxY: 82 };
    for (const zoom of [0.15, 1, 3, 8]) {
        const h = selectionHandles(box, zoom);
        assert.equal(selectionActionAt(box, zoom, 0, 80), 'move');
        assert.equal(selectionActionAt(box, zoom, 2, 82), 'move');
        assert.equal(selectionActionAt(box, zoom, h.scaleX, h.scaleY), 'scale');
        assert.equal(selectionActionAt(box, zoom, h.rotateX, h.rotateY), 'rotate');
        assert.equal(selectionActionAt(box, zoom, box.minX - 99 / zoom, 80), null);
    }
});

test('lasso and ink share the stopped viewport after a pan and zoom and preserve pen pressure', () => {
    const { remapNativePoints } = require('../.test-build/drawing/drawing/drawingModel');
    const from = [10, -15, 2], to = [-10, 5, 0.5];
    const loop = [5, 20, 15, 10, 25, 30];
    assert.deepEqual(remapNativePoints(loop, 2, from, to), [60, 40, 100, 0, 140, 80]);
    assert.deepEqual(remapNativePoints([5, 20, 0.8, 15, 10, 0.4], 3, from, to), [60, 40, 0.8, 100, 0, 0.4]);
    assert.equal(remapNativePoints(loop, 2, from, from), loop);
    assert.equal(remapNativePoints(loop, 2, undefined, to), loop);
    assert.deepEqual(loop, [5, 20, 15, 10, 25, 30]);
});

test('selection transforms use the lift point without accumulating the last MOVE twice', () => {
    const { IDENTITY_TRANSFORM, selectionDragAt } = require('../.test-build/drawing/drawing/drawingModel');
    const start = { ...IDENTITY_TRANSFORM, px: 10, py: 20, startX: 40, startY: 60, startAngle: 0 };
    const moved = selectionDragAt('move', start, 50, 65);
    assert.deepEqual(selectionDragAt('move', moved, 72, 59), { ...start, dx: 32, dy: -1 });
    assert.deepEqual(selectionDragAt('scale', start, 40, 60), start);
    const scaled = selectionDragAt('scale', start, 55, 80);
    assert.equal(scaled.scale, 1.5);
    assert.equal(selectionDragAt('scale', scaled, 70, 100).scale, 2);
    const turned = selectionDragAt('rotate', { ...start, startY: 20 }, 20, 30);
    assert.equal(turned.angle, Math.PI / 4);
    assert.equal(selectionDragAt('rotate', turned, 10.1, 40).angle, Math.PI / 2);
});

test('twice around one area cancels it, with a neighbouring single loop still selected', () => {
    const a = [0, 0, 60, 0, 60, 40, 0, 40, 0, 0];
    const b = [0, 60, 60, 60, 60, 100, 0, 100, 0, 60];
    const s = { strokes: [stroke(15), stroke(75)], texts: [], paper: canvasPaper };
    assert.deepEqual(selectInLasso(s, [], [...a, ...a, ...b]).strokes, [1]);
});

test('a distant page is skipped after rendering has cached its stroke bounds', () => {
    const { strokeBounds } = require('../.test-build/drawing/drawing/ink');
    const far = stroke(8000);
    strokeBounds([far]);
    Object.defineProperty(far, 'points', { get() { throw new Error('rescanned distant points'); } });
    const s = { strokes: [far, stroke(10)], texts: [], paper: canvasPaper };
    assert.deepEqual(selectInLasso(s, [], [0, 0, 100, 0, 100, 100, 0, 100]).strokes, [1]);
});

test('an eraser pass reads no samples of strokes it is nowhere near', () => {
    const { strokeBounds } = require('../.test-build/drawing/drawing/ink');
    const far = stroke(8000);
    strokeBounds([far]);
    const s = run([{ type: 'addStroke', stroke: far }, { type: 'addStroke', stroke: stroke(10) }]);
    Object.defineProperty(far, 'points', { get() { throw new Error('read distant points'); } });
    const erased = drawingReducer(s, { type: 'eraseAt', x: 10, y: 10, path: [20, 10, 30, 10, 40, 10, 50, 10], radius: 8, boxes: [], mode: 'partial' });
    assert.equal(erased.content.strokes[0], far, 'the far stroke is the same object');
    assert.ok(!erased.content.strokes.includes(s.content.strokes[1]));
});

test('a moved selection remembers what it was moved from, across moves; a scaled one does not', () => {
    const { isShifted, takeShift } = require('../.test-build/drawing/drawing/ink');
    const first = stroke(10);
    const selection = { strokes: [0], texts: [] };
    const move = (state, dx, dy, scale = 1) => drawingReducer(state, { type: 'transformSelection', selection, boxes: [], transform: { dx, dy, scale, angle: 0, px: 0, py: 0 } });
    const once = move(run([{ type: 'addStroke', stroke: first }]), 5, 7);
    const twice = move(once, 10, -2);
    const moved = twice.content.strokes[0];
    assert.deepEqual(moved.points, [25, 15, 0.5, 65, 15, 0.5]);
    assert.deepEqual(takeShift(moved), { from: first, dx: 15, dy: 5 });
    assert.equal(takeShift(moved), undefined, 'told once, then the old stroke can go');
    assert.equal(isShifted(move(twice, 0, 0, 2).content.strokes[0]), false);
});
