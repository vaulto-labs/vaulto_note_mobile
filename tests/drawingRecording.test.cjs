const test = require('node:test');
const assert = require('node:assert/strict');
const { loader, microphone, find, settle, smallReact, stub } = require('./recorderScreen.cjs');

const MIN = 60_000;

/** The canvas, recording for 10 minutes; `ink`: something was drawn. */
const openCanvas = async (t, { ink = false } = {}) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
    const { React, mount } = smallReact();
    const mic = microphone();
    const shown = { finished: [], alerts: [], closed: 0, saved: 0 };
    const timers = { createDrawingCheckpointTimer: () => ({ schedule() {}, flush() {}, cancel() {} }) };
    const assistant = stub({ reset: () => {} });
    const pure = ['drawingFormat', 'drawingModel', 'ink', 'inkChunks', 'grain', 'grainTile', 'paper', 'inkAudio', 'inkSpeech', 'colorMath', 'handwriting', 'textLayout', 'drawingHeaderLayout', 'drawingToolRowLayout', 'useInkAudio', 'inkAnswer', 'inkAssist', 'drawingAutosave']
        .map((name) => `drawing/${name}.ts`);
    const load = loader({
        React, width: 1400,
        real: [...pure, 'utils/tabletWindow.ts', 'drawing/singleFlight.ts', 'services/temporaryVoiceRecording.ts'],
        modules: {
            'services/AudioService.ts': { MAX_MEETING_DURATION_MS: 60 * MIN, MEETING_SEGMENT_MS: 4.5 * MIN, AudioService: mic.service },
            'components/AppAlert.tsx': { appAlert: (...args) => shown.alerts.push(args) },
            'drawing/recognizer.ts': stub({ recognitionAvailable: () => false }),
            'drawing/useInkAssistant.ts': stub({ useInkAssistant: () => assistant }),
            'drawing/useColorLabel.ts': { useColorLabel: () => (color) => color },
            'utils/drawingCheckpointQueue.ts': timers,
            'theme/colors.ts': { colors: new Proxy({}, { get: () => '#000000' }), isDarkScheme: () => false, getColorScheme: () => 'light' },
        },
    });
    const { DrawingEditor } = load('drawing/DrawingEditor.tsx');
    const props = {
        visible: true, document: { id: 'd', width: 800, strokes: [], texts: [] },
        onSave: () => { shown.saved += 1; }, onAutosave: () => {}, onCheckpoint: async () => {}, onDiscard: () => {},
        onClose: () => { shown.closed += 1; },
        onRecordingFinish: async (recording) => { shown.finished.push(recording); return 'file:///docs/a.enc'; },
    };
    const canvas = mount(() => DrawingEditor(props));
    await settle();
    const button = (label) => find(canvas.output, (item) => item.props?.accessibilityLabel === label);
    const record = find(canvas.output, (item) => /record/i.test(item.props?.accessibilityLabel || ''));
    record.props.onPress();
    await settle();
    assert.equal(mic.on(), true, 'recording');
    if (ink) {
        find(canvas.output, (item) => typeof item.props?.onCommit === 'function')
            .props.onCommit({ tool: 'ballpoint', color: '#000', size: 2, points: [10, 10, 0.5, 60, 10, 0.5] });
        await settle();
    }
    t.mock.timers.setTime(Date.now() + 10 * MIN);
    await settle();
    mic.log.length = 0;
    const press = async (text) => { shown.alerts.at(-1)[2].find((item) => item.text === text).onPress?.(); await settle(); t.mock.timers.tick(100); await settle(); };
    return { mic, shown, press, close: async () => { button('Close').props.onPress(); await settle(); } };
};

test('closing a canvas without ink asks about its recording; Save keeps it', async (t) => {
    const { mic, shown, press, close } = await openCanvas(t);
    await close();
    assert.equal(shown.alerts.at(-1)[0], 'Keep this recording?');
    assert.deepEqual([mic.on(), shown.closed], [true, 0], 'nothing is touched before the answer');
    await press('Save');
    assert.equal(shown.finished.length, 1);
    assert.equal(shown.closed, 1);
    assert.ok(!mic.log.some((line) => /cancel|delete/.test(line)), mic.log.join());
});

test('"Continue recording" changes nothing; "Delete" deletes and closes', async (t) => {
    const { mic, shown, press, close } = await openCanvas(t);
    await close();
    await press('Continue recording');
    assert.deepEqual([mic.on(), shown.closed, shown.finished.length], [true, 0, 0]);
    await close();
    await press('common.delete');
    assert.deepEqual([mic.on(), shown.closed, shown.finished.length], [false, 1, 0]);
});

test('with ink on it: first the recording, then the drawing', async (t) => {
    const { mic, shown, press, close } = await openCanvas(t, { ink: true });
    await close();
    assert.equal(shown.alerts.at(-1)[0], 'Keep this recording?');
    await press('Save');
    assert.equal(shown.alerts.at(-1)[0], 'Discard changes?');
    assert.deepEqual([mic.on(), shown.closed, shown.finished.length], [false, 0, 1], 'the recording is safe whatever is answered now');
    await press('Discard');
    assert.equal(shown.closed, 1);
});

test('closing while the limit is stopping it asks too; Save keeps the hour', async (t) => {
    const { mic, shown, press, close } = await openCanvas(t);
    let finish;
    const { stopRecording } = mic.service;
    mic.service.stopRecording = () => new Promise((resolve) => { finish = () => stopRecording().then(resolve); });
    t.mock.timers.setTime(Date.now() + 51 * MIN);
    t.mock.timers.tick(500);
    await settle();
    assert.ok(finish, 'the limit is stopping it');
    await close();
    assert.equal(shown.alerts.at(-1)[0], 'Keep this recording?');
    await press('Save');
    await finish();
    await settle();
    assert.equal(shown.finished.length, 1, 'saved once');
    assert.equal(shown.closed, 1);
    assert.ok(!mic.log.some((line) => /cancel|delete/.test(line)), mic.log.join());
});
