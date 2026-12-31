// A stroke whose pen came down after the finger lifted from a tool's button is that
// tool's, however long the JS thread was busy in between. The production editor and
// canvas (tests/drawingEditorApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openEditor } = require('./drawingEditorApp.cjs');

const word = (x, y) => ({ tool: 'ballpoint', color: '#123456', size: 2, points: [x, y, 0.5, x + 40, y, 0.5] });
const LINE = [[100, 112], [200, 112], [300, 112]];
/** Around word(120, 200) on the canvas, whose top edge is 12 above the drawing. */
const LOOP = [[100, 180], [200, 180], [200, 240], [100, 240], [100, 182]];
const looks = (strokes) => strokes.map(({ tool, color }) => `${tool} ${color}`);
const BLACK = 'fountain #1D1D1F';

for (const os of ['ios', 'android']) {
    test(`${os}: a line drawn while the tap on the highlighter still waits is the highlighter's`, async () => {
        const app = await openEditor({ os });
        app.tap('marker');
        app.draw(LINE);
        await app.js();
        assert.deepEqual(looks(await app.done()), ['marker #FDD835']);
    });

    test(`${os}: every stroke of a long stall gets the tool picked before it`, async () => {
        const app = await openEditor({ os });
        app.draw(LINE);
        app.tap('marker');
        app.draw(LINE);
        app.tap('fountain');
        app.draw(LINE);
        app.tap('#E53935');
        app.tap('Size 5');
        app.draw(LINE);
        await app.js();
        const strokes = await app.done();
        assert.deepEqual(looks(strokes), [BLACK, 'marker #FDD835', BLACK, 'fountain #E53935']);
        assert.ok(strokes[3].size > strokes[0].size);
    });

    test(`${os}: a colour and a thickness are the canvas's before the editor renders again`, async () => {
        const app = await openEditor({ os });
        app.tap('#1E88E5');
        app.tap('Size 1');
        app.draw(LINE);
        await app.js();
        app.draw(LINE);
        await app.js();
        const strokes = await app.done();
        assert.deepEqual(looks(strokes), ['fountain #1E88E5', 'fountain #1E88E5']);
        assert.equal(strokes[0].size, strokes[1].size);
    });

    test(`${os}: a lasso drawn while its tap waits selects and never becomes ink`, async () => {
        const app = await openEditor({ os, strokes: [word(120, 200)] });
        app.tap('Lasso');
        app.draw(LOOP);
        await app.js();
        assert.equal(app.hasSelection(), true);
        assert.equal(app.layer.shown.size, 0, 'the native layer let go of the line');
        assert.equal((await app.done()).length, 1);
    });

    test(`${os}: Done pressed with the lasso line under way does not save it as ink`, async () => {
        const app = await openEditor({ os, strokes: [word(120, 200)] });
        app.tap('Lasso');
        app.down(LOOP);
        await app.js();
        assert.equal((await app.done()).length, 1);
    });

    test(`${os}: the eraser drawn while its tap waits erases as one step of undo`, async () => {
        const app = await openEditor({ os, strokes: [word(120, 200), word(120, 400)] });
        app.tap('Eraser');
        app.draw([[100, 212], [170, 212]]);
        await app.js();
        assert.equal(app.layer.shown.size, 0);
        await app.press('Undo');
        assert.equal((await app.done()).length, 2);
        const again = await openEditor({ os, strokes: [word(120, 200), word(120, 400)] });
        again.tap('Eraser');
        again.draw([[100, 212], [170, 212]]);
        await again.js();
        assert.deepEqual((await again.done()).map((stroke) => stroke.points[1]), [400]);
    });

    test(`${os}: back from the eraser, the lasso, text or an open palette the pen writes at once`, async () => {
        for (const label of ['Eraser', 'Lasso', 'Text', 'Palette']) {
            const app = await openEditor({ os, strokes: [word(120, 100)] });
            await app.press(label);
            app.tap('ballpoint');
            app.draw(LINE);
            await app.js();
            const strokes = await app.done();
            assert.equal(strokes.length, 2, label);
            assert.deepEqual([strokes[0].tool, strokes[1].tool, strokes[1].points.length], ['ballpoint', 'ballpoint', 9], label);
        }
    });

    test(`${os}: a pen written over a selection that was still there writes and moves nothing`, async () => {
        const app = await openEditor({ os, strokes: [word(120, 200)] });
        await app.press('Lasso');
        app.draw(LOOP);
        await app.js();
        assert.equal(app.hasSelection(), true);
        app.tap('fountain');
        app.draw([[130, 212], [150, 240], [170, 260]]);
        await app.js();
        const strokes = await app.done();
        assert.deepEqual(strokes[0].points, word(120, 200).points);
        assert.deepEqual(looks(strokes.slice(1)), [BLACK]);
    });

    test(`${os}: a tap made while the pen was already writing does not change that stroke`, async () => {
        const app = await openEditor({ os });
        const pen = app.down(LINE);
        app.tap('Lasso');
        pen.lift();
        await app.js();
        assert.deepEqual(looks(await app.done()), [BLACK]);
    });

    test(`${os}: undo after a recoloured stroke takes that stroke alone`, async () => {
        const app = await openEditor({ os });
        app.draw(LINE);
        app.tap('marker');
        app.draw(LINE);
        await app.js();
        await app.press('Undo');
        assert.deepEqual(looks(await app.done()), [BLACK]);
    });

    test(`${os}: two taps handled together leave the second tool in hand`, async () => {
        const app = await openEditor({ os });
        app.tapTogether(['Lasso', 'fountain']);
        await app.js();
        app.draw(LINE);
        await app.js();
        assert.equal(app.selected('fountain'), true);
        assert.deepEqual(looks(await app.done()), [BLACK]);
    });
}

test('ios: the line under the pen turns into the picked pen before it lifts', async () => {
    const app = await openEditor({ os: 'ios' });
    app.tap('marker');
    const pen = app.down(LINE);
    await app.js();
    assert.equal(app.liveColor(), '#FDD835');
    pen.lift();
    await app.js();
    assert.deepEqual(looks(await app.done()), ['marker #FDD835']);
});

test('the pen\'s own eraser erases whatever tool was just picked', async () => {
    const app = await openEditor({ os: 'android', strokes: [word(120, 200)] });
    app.tap('marker');
    app.draw([[100, 212], [170, 212]], { pressure: -2 });
    await app.js();
    assert.equal((await app.done()).length, 0);
});

test('android: the loop of a lasso dropped before its selection was rendered goes', async () => {
    const app = await openEditor({ os: 'android', strokes: [word(120, 200)] });
    await app.press('Lasso');
    app.draw(LOOP);
    app.tapTogether(['fountain'], { withPrevious: true });
    await app.js();
    assert.equal(app.hasSelection(), false);
    assert.equal(app.layer.loop, null);
});
