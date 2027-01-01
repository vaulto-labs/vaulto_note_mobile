// An open drawing and the note it goes into: the account's id changing under it, an
// emptied note, the background, a theme switch. Production screen, hook and database
// (tests/noteScreenApp.cjs); the canvas is its props. Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const stroke = (x) => ({ tool: 'ballpoint', color: '#123456', size: 2, points: [x, 0, 0.5, x + 5, 9, 0.5] });

const findDrawing = (element) => {
    if (!element || typeof element !== 'object') return null;
    if (Array.isArray(element)) {
        for (const child of element) { const found = findDrawing(child); if (found) return found; }
        return null;
    }
    return element.type === 'DrawingEditor' ? element : findDrawing(element.children);
};

const start = async (t, modules = {}) => {
    const checkpoints = new Map();
    const app = await openApp(t, { modules: {
        'services/drawingCheckpointStore.ts': {
            drawingFingerprint: async (doc) => JSON.stringify(doc.strokes),
            saveDrawingCheckpoint: async (checkpoint) => { checkpoints.set(checkpoint.drawing.id, checkpoint); },
            removeDrawingCheckpoint: async (_owner, id) => { checkpoints.delete(id); },
            listDrawingCheckpoints: async () => [...checkpoints.values()],
        },
        'services/inkRecoveryLink.ts': { listInkRecoveryLinks: async () => [], readInkRecoveryLink: async () => null },
        ...modules,
    } });
    const { parseDrawingSrc, drawingSrcsIn } = app.device.load('src/drawing/drawingFormat.ts');
    const { noteLocalOwnerAdopted } = app.device.load('src/utils/localOwner.ts');
    const canvas = (screen) => findDrawing(screen.instance.output).props;
    const draw = async (screen) => {
        screen.navigate({ initialDrawing: true });
        for (let i = 0; i < 40 && !canvas(screen).document; i += 1) await app.run(50);
        assert.ok(canvas(screen).document, 'the canvas is open');
        return canvas(screen).document;
    };
    /** Strokes of each note in the list. */
    const inNotes = () => app.notes().notes.map((note) => drawingSrcsIn(note.content).map((src) => parseDrawingSrc(src).strokes.length));
    return { app, checkpoints, canvas, draw, inNotes, noteLocalOwnerAdopted };
};
const openBlank = async (app) => {
    const screen = await app.open({});
    screen.navigate = (params) => screen.setParams(params);
    await screen.ready();
    await app.run(300);
    return screen;
};

test('Done keeps the drawing when a guest session renamed the owner meanwhile', async (t) => {
    const { app, checkpoints, canvas, draw, inNotes, noteLocalOwnerAdopted } = await start(t);
    const screen = await openBlank(app);
    const doc = await draw(screen);
    noteLocalOwnerAdopted('alice', 'guest');
    await app.signedInAs('guest');
    await app.run(100);
    const drawn = { ...doc, strokes: [stroke(1), stroke(2)] };
    await canvas(screen).onCheckpoint(drawn, doc);
    assert.equal(checkpoints.get(doc.id).owner, 'guest');
    assert.equal(canvas(screen).onSave(drawn), true);
    await app.run(3000);
    assert.deepEqual(inNotes(), [[2]]);
    assert.equal(checkpoints.size, 0);
});

test('another account: the canvas stays open and says so', async (t) => {
    const { app, canvas, draw, inNotes } = await start(t);
    const screen = await openBlank(app);
    const doc = await draw(screen);
    await app.signedInAs('bob');
    await app.run(100);
    assert.equal(canvas(screen).onSave({ ...doc, strokes: [stroke(1)] }), false);
    await app.run(500);
    assert.equal(canvas(screen).document.id, doc.id);
    assert.equal(app.shown.alerts.length, 1);
    assert.deepEqual(inNotes(), []);
});

test('a drawing after its emptied note was deleted makes a note again', async (t) => {
    const { app, canvas, draw, inNotes } = await start(t);
    const screen = await openBlank(app);
    const first = await draw(screen);
    canvas(screen).onSave({ ...first, strokes: [stroke(1)] });
    await app.run(3000);
    assert.deepEqual(inNotes(), [[1]]);
    canvas(screen).onSave({ ...first, strokes: [] });
    await app.run(3000);
    assert.deepEqual(inNotes(), []);
    const second = await draw(screen);
    canvas(screen).onSave({ ...second, strokes: [stroke(3), stroke(4)] });
    await app.run(3000);
    assert.deepEqual(inNotes(), [[2]]);
});

test('a reserved id of a deleted note never counts as saved; a live one takes the text', async (t) => {
    const { app } = await start(t);
    const id = '11111111-1111-4111-8111-111111111111';
    await app.notes().createNote({ id, content: '<p>one</p>' });
    const again = await app.notes().createNote({ id, content: '<p>two</p>' });
    assert.equal(again.id, id);
    assert.match(await app.stored(id), /two/);
    await app.notes().deleteNote(id);
    await app.run(500);
    const fresh = await app.notes().createNote({ id, content: '<p>three</p>' });
    assert.notEqual(fresh.id, id);
    assert.match(await app.stored(fresh.id), /three/);
});

test('on the way to the background the note gets the drawing; its checkpoint knows that form', async (t) => {
    const { app, checkpoints, canvas, draw, inNotes } = await start(t);
    const screen = await openBlank(app);
    const doc = await draw(screen);
    const drawn = { ...doc, width: 800, strokes: [stroke(1)] };
    canvas(screen).onAutosave(drawn);
    await app.run(2000);
    assert.deepEqual(inNotes(), [[1]]);
    assert.equal(canvas(screen).document.id, doc.id, 'the canvas stays open');
    await canvas(screen).onCheckpoint({ ...drawn, strokes: [stroke(1), stroke(2)] }, doc);
    assert.equal(checkpoints.get(doc.id).noteVersions.length, 1);
    assert.equal(checkpoints.get(doc.id).noteId, app.notes().notes[0].id);
});

test('a screen remounted by a theme switch goes on with the same session and note', async (t) => {
    const { app, checkpoints, canvas, draw } = await start(t);
    const screen = await openBlank(app);
    const doc = await draw(screen);
    const drawn = { ...doc, strokes: [stroke(1)] };
    await canvas(screen).onCheckpoint(drawn, doc);
    const before = checkpoints.get(doc.id);
    screen.instance.unmount();
    const remounted = await openBlank(app);
    await canvas(remounted).onCheckpoint({ ...drawn, strokes: [stroke(1), stroke(2)] }, doc);
    const after = checkpoints.get(doc.id);
    assert.equal(after.noteId, before.noteId);
    assert.equal(after.sessionId, before.sessionId);
    await settle();
});

test('swiped away over the canvas and reopened: the page shows the note created meanwhile', async (t) => {
    const { app, canvas, draw, inNotes } = await start(t);
    const screen = await openBlank(app);
    const doc = await draw(screen);
    // The app is paused in the middle of the write that creates the note.
    let write = null;
    app.device.hook.before = async (sql) => { if (/INSERT INTO note/.test(sql) && !write) await new Promise((resolve) => { write = resolve; }); };
    canvas(screen).onAutosave({ ...doc, strokes: [stroke(1)] });
    for (let i = 0; i < 40 && !write; i += 1) await app.run(50);
    assert.ok(write, 'the note is being written');
    screen.instance.unmount();
    const reopened = await openBlank(app);
    write();
    await app.run(300);
    assert.equal(reopened.noteId(), app.notes().notes[0]?.id);
    await reopened.ready();
    await app.run(3000);
    assert.deepEqual(inNotes(), [[1]]);
    assert.match(reopened.page().html(), /<img/);
});

test('a checkpoint that comes after Done leaves nothing behind', async (t) => {
    const { app, checkpoints, canvas, draw } = await start(t);
    const screen = await openBlank(app);
    const doc = await draw(screen);
    const drawn = { ...doc, strokes: [stroke(1)] };
    const { onCheckpoint, onSave } = canvas(screen);
    onSave(drawn);
    await onCheckpoint(drawn, doc);
    await app.run(3000);
    assert.equal(checkpoints.size, 0);
});

for (const before of [1, 5]) {
    test(`a drawing tapped while it is being put back opens as it was put back (${before} of 5 strokes were in the note)`, async (t) => {
        let recovery = null;
        const { app, canvas } = await start(t, {
            'services/inkRecovery.ts': { inkRecoveryOf: () => recovery, bindInkRecording: async () => {} },
        });
        const { buildDrawingSrc, parseDrawingSrc, drawingSrcsIn, upsertDrawingInHtml } = app.device.load('src/drawing/drawingFormat.ts');
        const strokes = (n, timed) => Array.from({ length: n }, (_, i) => ({ ...stroke(i * 10), ...(timed ? { rec: 0, at: i * 1000 } : {}) }));
        const old = buildDrawingSrc({ id: 'd1', width: 800, strokes: strokes(before) });
        const note = await app.notes().createNote({ title: 'Lecture', content: `<p>typed</p><img src="${old}"><p></p>` });
        await app.run(200);
        const screen = await app.open({ noteId: note.id });
        await screen.ready();
        await app.run(1000);

        let finish;
        recovery = new Promise((resolve) => { finish = resolve; });
        screen.props.onDrawingOpen(parseDrawingSrc(old));
        await app.run(1000);
        assert.ok(!canvas(screen).document, 'waits');
        app.reactLag = { render: 16, effects: 16 };
        // The last step of restoreInkDrawing: the note gets all of it, then the wait is over.
        const whole = buildDrawingSrc({ id: 'd1', width: 800, strokes: strokes(5, true), recordings: [{ path: 'file:///docs/a.enc', duration: 60 }] });
        void app.notes().updateNoteWith(note.id, async (latest) => ({ content: upsertDrawingInHtml(latest.content, 'd1', whole) })).then(finish);
        for (let i = 0; i < 60 && !canvas(screen).document; i += 1) await app.run(20);

        const doc = canvas(screen).document;
        assert.equal(doc.strokes.length, 5);
        assert.equal(doc.recordings?.length, 1);
        canvas(screen).onSave({ ...doc, strokes: [...doc.strokes, stroke(200)] });
        await app.run(4000);
        const [saved] = drawingSrcsIn(await app.stored(note.id)).map(parseDrawingSrc);
        assert.equal(saved.strokes.length, 6);
        assert.equal(saved.strokes.filter((item) => item.at !== undefined).length, 5, 'still tied to the sound');
        assert.equal(saved.recordings?.length, 1);
    });
}
