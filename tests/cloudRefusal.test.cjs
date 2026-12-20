const test = require('node:test');
const assert = require('node:assert/strict');
const {
    isCloudOff,
    cloudWaitRetryRoute,
} = require('../.test-build/consentRefusal/utils/cloudRefusal.js');
const {
    recordingStatusOf,
    noteRecordingStatuses,
    recordingFailureFor,
    isRecordingFailure,
} = require('../.test-build/consentRefusal/utils/recordingStatus.js');
const {
    isBackgroundRetryable,
    selectBackgroundRetryJobs,
    nextPassDelay,
    backgroundRouteWithCloud,
    cloudWaitEnded,
    classifyAttempt,
} = require('../.test-build/consentRefusal/utils/pendingRetryPlan.js');

// Cloud AI is on by default and nothing is ever asked (owner's decision
// 2026-12-20). The only way a recording stays out of the cloud is the
// "Cloud AI" switch in Settings being off.

test('only cloud AI being off counts, never a real failure', () => {
    assert.equal(isCloudOff({ success: false, errorKind: 'cloudOff', error: 'Cloud AI is off in Settings.' }), true);
    assert.equal(isCloudOff({ success: false, errorKind: 'network' }), false);
    assert.equal(isCloudOff({ success: false, error: 'Usage limit reached' }), false);
    assert.equal(isCloudOff({ success: true, text: 'hi', errorKind: 'cloudOff' }), false);
});

test('cloud AI off is remembered as "consent" (waits for it), whatever else the attempt looked like', () => {
    const base = { offline: false, networkError: false, limitOrAuth: false, modelRequired: false };
    assert.equal(recordingFailureFor({ ...base, cloudOff: true }), 'consent');
    assert.equal(recordingFailureFor({ ...base, cloudOff: true, offline: true, networkError: true }), 'consent');
    // Without it nothing changes: a real error stays an error.
    assert.equal(recordingFailureFor(base), 'error');
    // "declined" is never written any more, but old queue entries still parse.
    assert.equal(isRecordingFailure('declined'), true);
    assert.equal(isRecordingFailure('consent'), true);
    // The background's own attempt that ran into cloud AI switched off meanwhile.
    assert.equal(classifyAttempt({ success: false, cloudOff: true, networkError: false, offline: false, limitOrAuth: false }).failure, 'consent');
});

test('a recording waiting for cloud AI (or a legacy "declined" one) shows as audio only', () => {
    const env = { activeRecordingIds: new Set(), offline: false, canTranscribeOnDevice: false };
    for (const failure of ['consent', 'declined']) {
        const item = { noteId: 'n1', recordingId: 'r1', failure };
        assert.equal(recordingStatusOf(item, env), 'audioOnly');
        assert.equal(recordingStatusOf(item, { ...env, offline: true }), 'audioOnly');
        assert.equal(recordingStatusOf(item, { ...env, activeRecordingIds: new Set(['r1']) }), 'transcribing');
    }
    // A real failure in the same note is what the card shows first.
    const statuses = noteRecordingStatuses({
        ...env,
        pending: [{ noteId: 'n1', recordingId: 'r1', failure: 'consent' }, { noteId: 'n1', recordingId: 'r2', failure: 'error' }, { noteId: 'n2', recordingId: 'r3', failure: 'declined' }, { noteId: 'n2', recordingId: 'r4' }],
    });
    assert.equal(statuses.get('n1'), 'failed');
    assert.equal(statuses.get('n2'), 'audioOnly');
});

test('with cloud AI off and no model, the background asks the server nothing', () => {
    assert.equal(backgroundRouteWithCloud({ route: 'cloud', cloudAllowed: false, localSpeechReady: false }), 'cloudOff');
    // Cloud AI on (the default): it goes.
    assert.equal(backgroundRouteWithCloud({ route: 'cloud', cloudAllowed: true, localSpeechReady: false }), 'cloud');
    // Off but the model is ready: the phone takes it, as the note falls back to it.
    assert.equal(backgroundRouteWithCloud({ route: 'cloud', cloudAllowed: false, localSpeechReady: true }), 'device');
    // Routes that never touch the cloud are not affected by the switch.
    assert.equal(backgroundRouteWithCloud({ route: 'device', cloudAllowed: false, localSpeechReady: false }), 'device');
    assert.equal(backgroundRouteWithCloud({ route: null, cloudAllowed: false, localSpeechReady: false }), null);
});

test('a waiting recording is not polled; once its mark goes it is polled like any queued one', () => {
    for (const failure of ['consent', 'declined']) {
        const waiting = { noteId: 'n1', recordingId: 'r1', variantId: 'original', failure };
        assert.equal(isBackgroundRetryable(waiting), false);
        assert.deepEqual(selectBackgroundRetryJobs([waiting], { now: 0, backoff: new Map(), busyRecordingIds: new Set(), openNoteIds: new Set() }), []);
        assert.equal(nextPassDelay([waiting], { backoff: new Map(), now: 0, pollStep: 0 }), null);
        const resumed = { ...waiting, failure: undefined };
        assert.equal(isBackgroundRetryable(resumed), true);
        assert.equal(typeof nextPassDelay([resumed], { backoff: new Map(), now: 0, pollStep: 0 }), 'number');
    }
});

test('the wait ends as soon as cloud AI is on (the default) or the model is ready', () => {
    assert.equal(cloudWaitEnded({ cloudAllowed: false, localSpeechReady: false }), false);
    assert.equal(cloudWaitEnded({ cloudAllowed: true, localSpeechReady: false }), true);
    assert.equal(cloudWaitEnded({ cloudAllowed: false, localSpeechReady: true }), true);
});

test('the note sends a waiting recording to the cloud when allowed, else to the phone, else nowhere', () => {
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: true, localSpeechReady: false }), 'cloud');
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: true, localSpeechReady: true }), 'cloud');
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: false, localSpeechReady: true }), 'device');
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: false, localSpeechReady: false }), null);
});
