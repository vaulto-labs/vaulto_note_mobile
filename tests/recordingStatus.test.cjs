const test = require('node:test');
const assert = require('node:assert/strict');
const {
    noteRecordingStatuses,
    recordingStatusOf,
    recordingFailureFor,
    isRecordingFailure,
} = require('../.test-build/homeStatus/recordingStatus.js');

const env = (patch = {}) => ({
    activeRecordingIds: new Set(),
    offline: false,
    canTranscribeOnDevice: false,
    ...patch,
});
const job = (patch = {}) => ({ noteId: 'n1', recordingId: 'r1', ...patch });

test('a recording being transcribed says so, whatever happened before', () => {
    assert.equal(recordingStatusOf(job({ failure: 'error' }), env({ activeRecordingIds: new Set(['r1']) })), 'transcribing');
    assert.equal(recordingStatusOf(job({ failure: 'offline' }), env({ offline: true, activeRecordingIds: new Set(['r1']) })), 'transcribing');
});

test('offline without a speech model it waits for the network', () => {
    assert.equal(recordingStatusOf(job(), env({ offline: true })), 'waitingNetwork');
    assert.equal(recordingStatusOf(job({ failure: 'offline' }), env({ offline: true })), 'waitingNetwork');
    // An earlier server error is not the point while there is no internet at all.
    assert.equal(recordingStatusOf(job({ failure: 'error' }), env({ offline: true })), 'waitingNetwork');
});

test('offline with a ready model it is not "waiting for network"', () => {
    assert.equal(recordingStatusOf(job({ failure: 'offline' }), env({ offline: true, canTranscribeOnDevice: true })), 'queued');
});

test('back online, a recording saved offline is just queued (opening the note retries)', () => {
    assert.equal(recordingStatusOf(job({ failure: 'offline' }), env()), 'queued');
    assert.equal(recordingStatusOf(job({ failure: 'network' }), env()), 'queued');
});

test('an interrupted transcription (app closed mid-way) is queued, never stuck "in progress"', () => {
    // No failure recorded and nothing running in this session.
    assert.equal(recordingStatusOf(job(), env()), 'queued');
});

test('server errors and used-up minutes are failures', () => {
    assert.equal(recordingStatusOf(job({ failure: 'error' }), env()), 'failed');
    assert.equal(recordingStatusOf(job({ failure: 'limit' }), env()), 'failed');
});

test('a protected note without the model needs the model, online or not', () => {
    assert.equal(recordingStatusOf(job({ failure: 'model' }), env()), 'needsModel');
    assert.equal(recordingStatusOf(job({ failure: 'model' }), env({ offline: true })), 'needsModel');
});

test('one status per note: the most useful one wins', () => {
    const statuses = noteRecordingStatuses({
        ...env({ activeRecordingIds: new Set(['b2']) }),
        pending: [
            job({ noteId: 'a', recordingId: 'a1' }),
            job({ noteId: 'a', recordingId: 'a2', failure: 'error' }),
            job({ noteId: 'b', recordingId: 'b1', failure: 'error' }),
            job({ noteId: 'b', recordingId: 'b2' }),
            job({ noteId: 'c', recordingId: 'c1', failure: 'model' }),
        ],
    });
    assert.equal(statuses.get('a'), 'failed');
    assert.equal(statuses.get('b'), 'transcribing');
    assert.equal(statuses.get('c'), 'needsModel');
    assert.equal(statuses.has('d'), false);
    assert.equal(noteRecordingStatuses({ ...env(), pending: [] }).size, 0);
});

test('the failure remembered after an attempt', () => {
    const base = { offline: false, networkError: false, limitOrAuth: false, modelRequired: false };
    assert.equal(recordingFailureFor(base), 'error');
    assert.equal(recordingFailureFor({ ...base, limitOrAuth: true }), 'limit');
    assert.equal(recordingFailureFor({ ...base, networkError: true }), 'network');
    assert.equal(recordingFailureFor({ ...base, networkError: true, offline: true }), 'offline');
    assert.equal(recordingFailureFor({ ...base, offline: true, modelRequired: true }), 'model');
});

test('only known failures are accepted from storage', () => {
    for (const value of ['offline', 'network', 'limit', 'model', 'error']) assert.equal(isRecordingFailure(value), true);
    for (const value of [undefined, null, '', 'processing', 1]) assert.equal(isRecordingFailure(value), false);
});

test('a transcript kept for the note says the text is ready, online or not', () => {
    assert.equal(recordingStatusOf(job({ failure: 'awaitingNote' }), env()), 'awaitingNote');
    assert.equal(recordingStatusOf(job({ failure: 'awaitingNote' }), env({ offline: true })), 'awaitingNote');
    assert.equal(recordingStatusOf(job({ failure: 'awaitingNote' }), env({ activeRecordingIds: new Set(['r1']) })), 'transcribing');
    assert.equal(isRecordingFailure('awaitingNote'), true);
    // A failed recording in the same note is the more useful thing to say.
    const statuses = noteRecordingStatuses({ pending: [job({ failure: 'awaitingNote' }), job({ recordingId: 'r2', failure: 'error' })], ...env() });
    assert.equal(statuses.get('n1'), 'failed');
    const ready = noteRecordingStatuses({ pending: [job({ failure: 'awaitingNote' }), job({ recordingId: 'r2' })], ...env() });
    assert.equal(ready.get('n1'), 'awaitingNote');
});

test('a recording the open note is working on never reads "not ready · Retry"', () => {
    const { initialRecordingFailure } = require('../.test-build/homeStatus/recordingStatus.js');
    const held = env({ heldRecordingIds: new Set(['r1']) });
    // Saved, being sent, its text going in, or a Retry just tapped: the outcome comes by itself.
    assert.equal(recordingStatusOf(job(), held), 'transcribing');
    assert.equal(recordingStatusOf(job({ failure: 'network' }), held), 'transcribing');
    assert.equal(recordingStatusOf(job({ failure: 'error' }), held), 'transcribing');
    // Cloud AI off is known already: said at once, also while the flow still runs.
    assert.equal(recordingStatusOf(job({ failure: 'consent' }), { ...held, cloudAIEnabled: false }), 'audioOnly');
    // "Turn on cloud AI" tapped: held from the tap, so no "not ready" before its retry starts.
    assert.equal(recordingStatusOf(job({ failure: 'consent' }), { ...held, cloudAIEnabled: true }), 'transcribing');
    // Another recording of the note is not affected.
    assert.equal(recordingStatusOf(job({ recordingId: 'r2' }), held), 'queued');
    const statuses = noteRecordingStatuses({ ...held, pending: [job(), job({ noteId: 'n2', recordingId: 'r2', failure: 'error' })] });
    assert.equal(statuses.get('n1'), 'transcribing');
    assert.equal(statuses.get('n2'), 'failed');

    // Queued with cloud AI off (and no model): audio only from the first write.
    assert.equal(initialRecordingFailure({ cloudOff: true }), 'consent');
    assert.equal(initialRecordingFailure({ cloudOff: false }), undefined);
    // The phone was chosen and its model is still downloading: never taken for a cloud one.
    assert.equal(initialRecordingFailure({ cloudOff: false, modelMissing: true }), 'model');
    assert.equal(recordingStatusOf(job({ failure: initialRecordingFailure({ cloudOff: true }) }), env({ cloudAIEnabled: false })), 'audioOnly');
});
