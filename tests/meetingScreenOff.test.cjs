const test = require('node:test');
const assert = require('node:assert/strict');
const { loader, microphone, settle, smallReact, stub } = require('./recorderScreen.cjs');

const MIN = 60_000;
const limits = { MAX_RECORDING_DURATION_MS: 5 * MIN, MAX_MEETING_DURATION_MS: 60 * MIN, MEETING_SEGMENT_MS: 4.5 * MIN };
const cut = (name, count) => Array.from({ length: count }, (_, i) => `file:///cache/${name}_part${i + 1}.m4a`);
const names = (uris) => uris.map((uri) => uri.split('/').pop());

/** The recorder panel, recording since 0:00; `switchTo('meeting')` as its switch does. */
const openRecorder = async (t, { meeting = true, playableMs = async () => 1000, purpose = 'note' } = {}) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
    const { React, mount } = smallReact();
    React.useContext = () => ({});
    // The Meeting switch is deep in the options panel: its state is set as the switch sets it.
    const setters = [];
    const { useState } = React;
    React.useState = (initial) => { const pair = useState(initial); setters.push(pair); return pair; };
    const mic = microphone();
    const shown = { finished: [], alerts: [], cancelled: 0 };
    const load = loader({
        React,
        real: ['utils/recordingClock.ts'],
        modules: {
            'services/AudioService.ts': { ...limits, AudioService: mic.service },
            'services/audioPlayback.ts': { playableMs },
            'components/AppAlert.tsx': { appAlert: (...args) => shown.alerts.push(args) },
            'utils/haptics.ts': { haptics: new Proxy({}, { get: () => () => {} }) },
            'utils/onDeviceOnly.ts': { isOnDeviceAIOnly: () => false },
            'utils/storage.ts': stub({ getAIProvider: async () => 'vaulto_ai', getTranscriptionEnabled: async () => true, getMicHintSeen: async () => true }),
            'utils/cloudMinutes.ts': { cloudMinutesNotice: () => null },
            'components/MicModeControls.tsx': stub({ micHintKind: () => null, routeLabel: () => null }),
        },
    });
    const { VoiceRecorder } = load('components/VoiceRecorder.tsx');
    const props = {
        visible: true, autoStart: true, purpose,
        onFinish: (recording, transcribe) => { shown.finished.push({ recording, transcribe }); props.visible = false; panel.update(); },
        onCancel: () => { shown.cancelled += 1; },
    };
    setters.length = 0;
    const panel = mount(() => VoiceRecorder(props));
    if (meeting) {
        // The only state between the warning's and the live text's (see the component).
        const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/components/VoiceRecorder.tsx'), 'utf8');
        const states = [...source.slice(source.indexOf('export const VoiceRecorder')).matchAll(/const \[(\w+), \w+\] = useState/g)].map((match) => match[1]);
        setters[states.indexOf('meetingModeChosen')][1](true);
    }
    await settle();
    assert.equal(mic.on(), true, 'recording');
    const wait = async (ms, step = 250) => { for (let at = 0; at < ms; at += step) { t.mock.timers.tick(step); await settle(); } };
    /** The clock goes on, no timer of ours fires; then the app is in front again. */
    const screenOff = async (ms) => { t.mock.timers.setTime(Date.now() + ms - 1); await settle(); };
    return { mic, shown, wait, screenOff };
};

test('an hour with the screen off: one stop, no new part started behind it, the long part cut up for its text', async (t) => {
    const { mic, shown, wait, screenOff } = await openRecorder(t);
    mic.splits['rec1.m4a'] = cut('meeting_2', 14);
    await screenOff(61 * MIN);
    await wait(1000);
    assert.deepEqual(mic.log, ['start', 'stop'], 'the limit stops it; no roll in the same pass');
    assert.equal(mic.on(), false);
    assert.equal(shown.finished.length, 1);
    const { recording, transcribe } = shown.finished[0];
    assert.equal(recording.uri, 'file:///cache/Audio/rec1.m4a', 'the whole recording is what plays');
    assert.equal(recording.meeting, true);
    assert.equal(recording.segments.length, 14);
    assert.equal(transcribe, true);
});

test('back after 40 minutes, then on: the long first part is cut, the next one kept as it is', async (t) => {
    const { mic, shown, wait, screenOff } = await openRecorder(t);
    mic.splits['rec1.m4a'] = cut('meeting_2', 9);
    await screenOff(40 * MIN);
    await wait(1000);
    assert.deepEqual(mic.log, ['start', 'roll']);
    await screenOff(21 * MIN);
    await wait(1000);
    assert.deepEqual(mic.log, ['start', 'roll', 'stop', 'join 2']);
    const { recording } = shown.finished[0];
    assert.equal(recording.uri, 'file:///cache/meeting_1.m4a');
    assert.deepEqual(names(recording.segments), [...names(cut('meeting_2', 9)), 'rec2.m4a']);
});

test('a note left recording with the screen off: past 20 minutes it is saved in parts, a shorter one as a note', async (t) => {
    for (const [minutes, meeting] of [[40, true], [12, undefined]]) {
        await t.test(`${minutes} min`, async (t2) => {
            const { mic, shown, wait, screenOff } = await openRecorder(t2, { meeting: false });
            mic.splits['rec1.m4a'] = cut('meeting_2', 9);
            await screenOff(minutes * MIN);
            await wait(1000);
            assert.deepEqual(mic.log, ['start', 'stop']);
            assert.equal(shown.finished[0].recording.meeting, meeting);
            assert.equal(shown.finished[0].recording.segments?.length, meeting && 9);
        });
    }
});

test('the recorder broke off: what it has is saved, a meeting and a note alike', async (t) => {
    await t.test('meeting', async (t2) => {
        const { mic, shown, wait, screenOff } = await openRecorder(t2, { playableMs: async () => 30 * MIN });
        await screenOff(3 * MIN);
        mic.broken = true;
        await wait(3000);
        assert.deepEqual(mic.log, ['start', 'stop'], 'stopped, not cancelled');
        assert.equal(shown.finished.length, 1);
        assert.equal(shown.finished[0].recording.meeting, true);
        assert.equal(shown.finished[0].recording.duration, 1800, 'the length of the file');
        assert.equal(shown.alerts.length, 1);
        assert.equal(shown.alerts[0][0], 'Recording interrupted');
    });
    await t.test('note', async (t2) => {
        const { mic, shown, wait } = await openRecorder(t2, { meeting: false, playableMs: async () => 2000 });
        mic.broken = true;
        await wait(4000);
        assert.deepEqual(mic.log, ['start', 'stop']);
        assert.equal(shown.finished.length, 1);
        assert.equal(shown.finished[0].recording.meeting, undefined);
    });
    await t.test('nothing that plays: Retry is offered as before', async (t2) => {
        const { mic, shown, wait } = await openRecorder(t2, { playableMs: async () => null });
        mic.broken = true;
        await wait(4000);
        assert.equal(shown.finished.length, 0);
        assert.equal(shown.alerts.length, 1);
        assert.equal(shown.alerts[0][2].length, 2);
    });
});
