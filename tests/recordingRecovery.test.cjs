const test = require('node:test');
const assert = require('node:assert/strict');
const {
    RAW_AUDIO_MAX_AGE_MS,
    RECOVERY_MAX_AGE_MS,
    RECOVERY_SETTLE_MS,
    emptyRecoveryState,
    fileNameOf,
    findRecoveryGroups,
    parseRecoveryState,
    playableParts,
    pruneRecoveryState,
    shouldSweepRecorderOutput,
    withHandled,
    withJoin,
    withSessionFile,
    withSessionMode,
    withoutJournaledGroups,
} = require('../.test-build/recorderAudio/recordingRecovery.js');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

const meetingSession = { id: 'm1', startedAt: NOW - HOUR, mode: 'meeting' };

const meetingState = () => {
    let state = emptyRecoveryState();
    for (const name of ['recording-a.m4a', 'recording-b.m4a', 'recording-c.m4a']) {
        state = withSessionFile(state, meetingSession, name);
    }
    return state;
};

test('file name from a file:// uri', () => {
    assert.equal(fileNameOf('file:///data/user/0/app/cache/Audio/recording-1.m4a'), 'recording-1.m4a');
    assert.equal(fileNameOf('recording-2.m4a'), 'recording-2.m4a');
});

test('a killed meeting comes back as one group, parts in recording order', () => {
    const files = [
        { name: 'recording-c.m4a', modifiedMs: NOW - 40 * MIN },
        { name: 'recording-a.m4a', modifiedMs: NOW - 55 * MIN },
        { name: 'recording-b.m4a', modifiedMs: NOW - 50 * MIN },
    ];
    const groups = findRecoveryGroups(files, meetingState(), NOW);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].files, ['recording-a.m4a', 'recording-b.m4a', 'recording-c.m4a']);
    assert.equal(groups[0].meeting, true);
    assert.equal(groups[0].startedAt, meetingSession.startedAt);
});

test('files a note already holds are not offered', () => {
    const state = withHandled(meetingState(), ['recording-a.m4a', 'recording-b.m4a', 'recording-c.m4a'], NOW - 30 * MIN);
    assert.equal(state.sessions.length, 0, 'a fully stored session is forgotten');
    const files = [{ name: 'recording-a.m4a', modifiedMs: NOW - 55 * MIN }];
    assert.deepEqual(findRecoveryGroups(files, state, NOW), []);
});

test('files of unknown recordings (older versions) are offered one by one', () => {
    const files = [
        { name: 'recording-x.m4a', modifiedMs: NOW - 3 * HOUR },
        { name: 'recording-y.m4a', modifiedMs: NOW - 2 * HOUR },
        { name: 'notes.txt', modifiedMs: NOW - 2 * HOUR },
    ];
    const groups = findRecoveryGroups(files, emptyRecoveryState(), NOW);
    assert.deepEqual(groups.map((g) => g.files), [['recording-x.m4a'], ['recording-y.m4a']]);
    assert.ok(groups.every((g) => !g.meeting));
});

test('a file still being written, or one of this run, is not offered', () => {
    const files = [
        { name: 'recording-new.m4a', modifiedMs: NOW - RECOVERY_SETTLE_MS + 1000 },
        { name: 'recording-mine.m4a', modifiedMs: NOW - HOUR },
    ];
    assert.deepEqual(findRecoveryGroups(files, emptyRecoveryState(), NOW, new Set(['recording-mine.m4a'])), []);
});

test('a session with a part recorded in this run is the current one', () => {
    const files = [
        { name: 'recording-a.m4a', modifiedMs: NOW - 55 * MIN },
        { name: 'recording-b.m4a', modifiedMs: NOW - 50 * MIN },
    ];
    assert.deepEqual(findRecoveryGroups(files, meetingState(), NOW, new Set(['recording-c.m4a'])), []);
});

test('leftovers older than the weekly limit are no longer offered', () => {
    const files = [{ name: 'recording-old.m4a', modifiedMs: NOW - RECOVERY_MAX_AGE_MS - MIN }];
    assert.deepEqual(findRecoveryGroups(files, emptyRecoveryState(), NOW), []);
});

test('sweep keeps undecided recordings up to a week, decided ones a day', () => {
    const twoDaysOld = { name: 'recording-a.m4a', modifiedMs: NOW - 2 * DAY };
    assert.equal(shouldSweepRecorderOutput(twoDaysOld, false, NOW), false, 'the user has not seen it yet');
    assert.equal(shouldSweepRecorderOutput(twoDaysOld, true, NOW), true, 'already in a note');
    const weekOld = { name: 'recording-b.m4a', modifiedMs: NOW - RECOVERY_MAX_AGE_MS - MIN };
    assert.equal(shouldSweepRecorderOutput(weekOld, false, NOW), true);
    const fresh = { name: 'recording-c.m4a', modifiedMs: NOW - RAW_AUDIO_MAX_AGE_MS + MIN };
    assert.equal(shouldSweepRecorderOutput(fresh, true, NOW), false);
    assert.equal(shouldSweepRecorderOutput({ name: 'x.m4a', modifiedMs: 0 }, true, NOW), false, 'unknown age: kept');
});

test('only parts that play are saved; their lengths add up', () => {
    const result = playableParts(['a', 'b', 'c'], [270_000, 270_400, null]);
    assert.deepEqual(result.playable, ['a', 'b']);
    assert.deepEqual(result.broken, ['c']);
    assert.equal(result.seconds, 540);
    assert.deepEqual(playableParts(['only'], [0]).playable, []);
});

test('pruning forgets files that are gone and stale sessions', () => {
    let state = withHandled(meetingState(), ['recording-a.m4a'], NOW);
    state = withSessionFile(state, { id: 'old', startedAt: NOW - 30 * DAY, mode: 'note' }, 'recording-old.m4a');
    const pruned = pruneRecoveryState(state, new Set(['recording-b.m4a', 'recording-old.m4a']), NOW);
    assert.deepEqual(pruned.handled, {});
    assert.deepEqual(pruned.sessions.map((s) => [s.id, s.files]), [['m1', ['recording-b.m4a']]]);
});

test('stored state survives a round trip and junk is tolerated', () => {
    const state = withHandled(meetingState(), ['recording-a.m4a'], NOW);
    assert.deepEqual(parseRecoveryState(JSON.stringify(state)), state);
    assert.deepEqual(parseRecoveryState('{oops'), emptyRecoveryState());
    assert.deepEqual(parseRecoveryState(null), emptyRecoveryState());
    assert.deepEqual(parseRecoveryState('{"sessions":[{"id":1}],"handled":{"a":"x"}}'), emptyRecoveryState());
});

test('a part added twice is kept once', () => {
    let state = withSessionFile(emptyRecoveryState(), meetingSession, 'recording-a.m4a');
    state = withSessionFile(state, meetingSession, 'recording-a.m4a');
    assert.deepEqual(state.sessions[0].files, ['recording-a.m4a']);
});

// Recorded on 2026-12-18 (redroid): "Meeting" switched on during a note; after
// 4.5 min the first part closed; force-stop; "Save as note" stored the join,
// yet the same dialog came back on the next start.
const noteSession = { id: 'n1', startedAt: NOW - HOUR, mode: 'note' };
const twoParts = [
    { name: 'recording-p1.m4a', modifiedMs: NOW - 55 * MIN },
    { name: 'recording-p2.m4a', modifiedMs: NOW - 53 * MIN },
];
const switchedToMeeting = (updateMode = true) => {
    let state = withSessionFile(emptyRecoveryState(), noteSession, 'recording-p1.m4a');
    if (updateMode) state = withSessionMode(state, 'n1', 'meeting');
    return withSessionFile(state, noteSession, 'recording-p2.m4a');
};

test('a note switched to a meeting mid-recording is journalled as a meeting', () => {
    const state = switchedToMeeting();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].mode, 'meeting');
    assert.deepEqual(state.sessions[0].files, ['recording-p1.m4a', 'recording-p2.m4a']);
    assert.equal(withSessionMode(state, 'other', 'note'), state, 'another session: unchanged');
});

test('several parts are offered as a meeting even if the journal says note', () => {
    for (const updateMode of [true, false]) {
        const [group] = findRecoveryGroups(twoParts, switchedToMeeting(updateMode), NOW);
        assert.deepEqual(group.files, ['recording-p1.m4a', 'recording-p2.m4a']);
        assert.equal(group.meeting, true, `journal mode updated: ${updateMode}`);
    }
});

test('note -> meeting -> 2 parts -> saved: not offered again', () => {
    for (const updateMode of [true, false]) {
        // "Save as note": the parts are joined into meeting_*.m4a...
        let state = withJoin(switchedToMeeting(updateMode), 'meeting_1.m4a', ['recording-p1.m4a', 'recording-p2.m4a'], NOW);
        // ...and storing the join (AudioService.saveAudioFile) decides about the parts.
        state = withHandled(state, ['meeting_1.m4a'], NOW);
        assert.equal(state.sessions.length, 0);
        assert.ok(state.handled['recording-p1.m4a'] && state.handled['recording-p2.m4a']);
        // Next start: the join is outside cache/Audio, the parts are still there.
        state = pruneRecoveryState(parseRecoveryState(JSON.stringify(state)), new Set(twoParts.map((f) => f.name)), NOW);
        assert.deepEqual(findRecoveryGroups(twoParts, state, NOW), []);
    }
});

test('saved via the recovered source list alone: not offered again', () => {
    // NoteEditScreen marks recording.recoveredFrom whether or not it became a meeting.
    const state = withHandled(switchedToMeeting(false), ['meeting_1.m4a', 'recording-p1.m4a', 'recording-p2.m4a'], NOW);
    assert.deepEqual(findRecoveryGroups(twoParts, state, NOW), []);
});

test('a join that was stored before its parts were marked still hides them', () => {
    // handled holds the join; the parts are still in a session (written out of order).
    let state = withHandled(emptyRecoveryState(), ['meeting_1.m4a'], NOW);
    state = withJoin(state, 'meeting_1.m4a', ['recording-p1.m4a', 'recording-p2.m4a'], NOW);
    state = withSessionFile(state, noteSession, 'recording-p1.m4a');
    state = withSessionFile(state, noteSession, 'recording-p2.m4a');
    assert.deepEqual(findRecoveryGroups(twoParts, state, NOW), []);
});

test('only the undecided remainder of a partially stored session is offered', () => {
    const state = withSessionFile(withHandled(emptyRecoveryState(), ['recording-p1.m4a'], NOW), noteSession, 'recording-p1.m4a');
    const withSecond = withSessionFile(state, noteSession, 'recording-p2.m4a');
    const groups = findRecoveryGroups(twoParts, withSecond, NOW);
    assert.deepEqual(groups.map((g) => g.files), [['recording-p2.m4a']]);
    assert.deepEqual(findRecoveryGroups(twoParts, withHandled(withSecond, ['recording-p2.m4a'], NOW), NOW), []);
});

test('a stored join covers all its parts even after pruning its external output', () => {
    let state = withJoin(switchedToMeeting(), 'meeting_1.m4a', twoParts.map((f) => f.name), NOW);
    // Simulate a crash after marking the join but before marking its sources.
    state = { ...state, handled: { 'meeting_1.m4a': NOW } };
    state = pruneRecoveryState(parseRecoveryState(JSON.stringify(state)), new Set(twoParts.map((f) => f.name)), NOW);
    assert.equal(state.handled['meeting_1.m4a'], NOW);
    assert.deepEqual(findRecoveryGroups(twoParts, state, NOW), []);
});

test('a stored join covering only the prefix does not hide the unsaved tail', () => {
    let state = meetingState();
    state = withJoin(state, 'meeting_1.m4a', ['recording-a.m4a'], NOW);
    state = withHandled(state, ['meeting_1.m4a'], NOW);
    const files = ['recording-a.m4a', 'recording-b.m4a', 'recording-c.m4a'].map((name) => ({ name, modifiedMs: NOW - HOUR }));
    assert.deepEqual(findRecoveryGroups(files, state, NOW).map((g) => g.files), [['recording-b.m4a', 'recording-c.m4a']]);
});

test('note -> meeting -> 2 parts -> deleted: not offered again', () => {
    const [group] = findRecoveryGroups(twoParts, switchedToMeeting(false), NOW);
    const state = withHandled(switchedToMeeting(false), group.files, NOW);
    assert.equal(state.sessions.length, 0);
    assert.deepEqual(findRecoveryGroups(twoParts, state, NOW), []);
});

test('one part: a plain note, and once saved it is not offered again', () => {
    const one = [twoParts[0]];
    const state = withSessionFile(emptyRecoveryState(), noteSession, 'recording-p1.m4a');
    const [group] = findRecoveryGroups(one, state, NOW);
    assert.deepEqual(group.files, ['recording-p1.m4a']);
    assert.equal(group.meeting, false);
    assert.deepEqual(findRecoveryGroups(one, withHandled(state, ['recording-p1.m4a'], NOW), NOW), []);
});

test('joins survive a round trip and are pruned with their parts', () => {
    const state = withJoin(switchedToMeeting(), 'meeting_1.m4a', ['recording-p1.m4a', 'recording-p2.m4a'], NOW);
    assert.deepEqual(parseRecoveryState(JSON.stringify(state)), state);
    assert.deepEqual(pruneRecoveryState(state, new Set(), NOW).joins, {});
    assert.deepEqual(Object.keys(pruneRecoveryState(state, new Set(['recording-p2.m4a']), NOW).joins), ['meeting_1.m4a']);
    assert.deepEqual(pruneRecoveryState(state, new Set(['recording-p2.m4a']), NOW + 30 * DAY).joins, {});
});

test('a recording the intake journal names is left to it: never offered as a second note', () => {
    const one = [twoParts[0]];
    const state = withSessionFile(emptyRecoveryState(), noteSession, 'recording-p1.m4a');
    const groups = findRecoveryGroups(one, state, NOW);
    assert.equal(groups.length, 1);
    // Killed after the upload, before the encrypted copy: the journal has it under its id.
    assert.deepEqual(withoutJournaledGroups(groups, ['file:///data/cache/Audio/recording-p1.m4a']), []);
    // iOS: expo-audio records into cache/ExpoAudio.
    assert.deepEqual(withoutJournaledGroups(groups, ['file:///var/Library/Caches/ExpoAudio/recording-p1.m4a']), []);
    // Same name elsewhere (a shared file in incoming/) is not this recording.
    assert.deepEqual(withoutJournaledGroups(groups, ['file:///data/files/incoming/recording-p1.m4a']), groups);
    assert.deepEqual(withoutJournaledGroups(groups, []), groups);
    assert.deepEqual(withoutJournaledGroups(groups, new Set(['file:///data/cache/Audio/other.m4a'])), groups);
});

test('the recorder folder is the one expo-audio writes to on each platform', () => {
    const { recorderFolder } = require('../.test-build/recorderAudio/recordingRecovery.js');
    assert.equal(recorderFolder('ios'), 'ExpoAudio/');
    assert.equal(recorderFolder('android'), 'Audio/');
});

test('the journal keeps how private the note is, for every part', () => {
    const note = { protected: true, scope: 'local_only', privacy: 'hidden' };
    const session = { id: 's', startedAt: 1, mode: 'note', note };
    let state = withSessionFile(emptyRecoveryState(), session, 'recording-1.m4a');
    state = parseRecoveryState(JSON.stringify(withSessionFile(state, { ...session }, 'recording-2.m4a')));
    assert.deepEqual(state.sessions[0].note, note);
    const files = ['recording-1.m4a', 'recording-2.m4a'].map((name) => ({ name, modifiedMs: 1 }));
    assert.deepEqual(findRecoveryGroups(files, state, 60 * 60 * 1000)[0].note, note);
    assert.equal(parseRecoveryState('{"sessions":[{"id":"a","files":[]}]}').sessions[0].note, undefined);
});
