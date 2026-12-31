const test = require('node:test');
const assert = require('node:assert/strict');
const { listChange, openingGroups, planScene, snapPan, zoomRepaintDue } = require('../.test-build/drawing/drawing/sceneCache');

const RATIO = 2;
const view = { width: 1000, height: 800, tx: 0, ty: 0, s: 1, fade: 1, version: 5, generation: 0 };
const painted = { ...view, cost: 40, at: 1000 };
const box = (minX, minY, maxX, maxY) => ({ minX, minY, maxX, maxY });
const plan = (next, changes = [], { zooming = false, now = 1010, from = painted } = {}) =>
    planScene(from, { ...view, ...next }, changes, RATIO, zooming, now);

test('an unchanged scene is kept; a new size, surface or unknown change draws all of it', () => {
    assert.deepEqual(plan({}), { kind: 'keep' });
    assert.deepEqual(plan({ version: 6 }, [{ version: 6, box: null, added: null }]), { kind: 'keep' });
    assert.deepEqual(plan({}, [], { from: null }), { kind: 'full' });
    assert.deepEqual(plan({ width: 900 }), { kind: 'full' });
    assert.deepEqual(plan({ generation: 1 }), { kind: 'full' });
    assert.deepEqual(plan({ version: 7 }, [{ version: 7, box: null, added: null }]), { kind: 'full' });
});

test('a new stroke is drawn on top, however large: nothing under it is drawn again', () => {
    const changes = [
        { version: 6, box: box(0, 0, 500, 400), added: 'a' },
        { version: 7, box: box(10, 10, 20, 20), added: 'b' },
    ];
    assert.deepEqual(plan({ version: 7 }, changes), { kind: 'add', added: ['a', 'b'] });
    // Only what came since the picture was drawn.
    assert.deepEqual(plan({ version: 7 }, changes, { from: { ...painted, version: 6 } }), { kind: 'add', added: ['b'] });
});

test('an erased stroke draws its own place again, in whole pixels', () => {
    const change = { version: 6, box: box(10.2, 20, 30, 40), added: null };
    assert.deepEqual(plan({ version: 6 }, [change]), { kind: 'paint', dx: 0, dy: 0, rects: [[18, 38, 45, 45]] });
    assert.deepEqual(plan({ version: 6 }, [{ ...change, box: box(0, 5000, 10, 5010) }]), { kind: 'keep' }, 'off the screen');
});

test('scrolling shifts the picture and draws each uncovered pixel once', () => {
    for (const [tx, ty] of [[0, -30], [0, 30], [12, 0], [-12, 25], [40.5, -60]]) {
        const { kind, dx, dy, rects } = plan({ tx, ty });
        assert.equal(kind, 'paint');
        assert.deepEqual([dx, dy], [tx * RATIO, ty * RATIO]);
        const area = rects.reduce((sum, [, , w, h]) => sum + w * h, 0);
        const covered = (view.width - Math.abs(dx)) * (view.height - Math.abs(dy));
        assert.equal(area, view.width * view.height - covered);
        for (const [left, top, w, h] of rects) {
            assert.ok(left >= 0 && top >= 0 && left + w <= view.width && top + h <= view.height);
            // No uncovered strip reaches into the shifted picture.
            assert.ok(left + w <= dx || left >= view.width + Math.min(0, dx) || top + h <= dy || top >= view.height + Math.min(0, dy));
        }
    }
    assert.deepEqual(plan({ ty: -500 }), { kind: 'full' }, 'nothing of the old picture is left');
});

test('a stroke that arrives while the page glides is drawn with its place, not on the old picture', () => {
    const { kind, rects } = plan({ ty: -30, version: 6 }, [{ version: 6, box: box(100, 100, 120, 120), added: 'a' }]);
    assert.equal(kind, 'paint');
    assert.deepEqual(rects, [[0, 740, 1000, 60], [198, 138, 45, 45]]);
});

test('a heavy page is stretched while zooming, now and then drawn exactly, and always at the end', () => {
    assert.deepEqual(plan({ s: 1.1 }, [], { zooming: true }), { kind: 'stretch' });
    assert.deepEqual(plan({ s: 1.1 }), { kind: 'full' }, 'the fingers lifted');
    assert.deepEqual(plan({ s: 1.1 }, [], { zooming: true, from: { ...painted, cost: 3 } }), { kind: 'full' }, 'a light page stays sharp');
    assert.deepEqual(plan({ s: 1.1 }, [], { zooming: true, now: 1240 }), { kind: 'full' }, 'due again');
    assert.deepEqual(plan({ s: 1.1, version: 6 }, [{ version: 6, box: box(0, 0, 1, 1), added: 'a' }], { zooming: true }), { kind: 'full' }, 'new ink is never left out');
    assert.equal(zoomRepaintDue(painted, 1239), false);
    assert.equal(zoomRepaintDue({ ...painted, cost: 10 }, 1149), false);
    assert.equal(zoomRepaintDue({ ...painted, cost: 10 }, 1150), true);
});

test('the pan lands on whole pixels', () => {
    for (const ratio of [1, 2, 2.625, 3.5]) {
        const pan = snapPan(-123.4567, ratio);
        assert.ok(Math.abs(pan * ratio - Math.round(pan * ratio)) < 1e-9);
        assert.ok(Math.abs(pan + 123.4567) <= 0.5 / ratio + 1e-9);
        assert.equal(snapPan(pan, ratio), pan);
    }
});

test('what an edit changed: added, erased, cut and replaced strokes', () => {
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    assert.deepEqual(listChange([a, b], [a, b, c]), { changed: [c], added: true });
    assert.deepEqual(listChange([], [a]), { changed: [a], added: true });
    assert.deepEqual(listChange([a, b], [a, b]), { changed: [], added: false });
    assert.deepEqual(listChange([a, b, c], [a, c]), { changed: [b], added: false });
    assert.deepEqual(listChange([a, b, c], [a, d, e, c]), { changed: [b, d, e], added: false });
    assert.deepEqual(listChange([a, c], [a, b, c]), { changed: [b], added: false }, 'back in the middle is not on top');
    assert.deepEqual(listChange([a, b], [a, c]), { changed: [b, c], added: false });
});

test('a large drawing opens from what is on screen, in whole groups', () => {
    const strokes = Array.from({ length: 10 }, (_, i) => i);
    assert.deepEqual(openingGroups(strokes, 5, 4), [[4, 5, 6, 7], [8, 9], [0, 1, 2, 3]]);
    assert.deepEqual(openingGroups(strokes, -1, 4), [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9]]);
    assert.deepEqual(openingGroups([], 0, 4), []);
});
