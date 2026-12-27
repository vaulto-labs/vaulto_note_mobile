const test = require('node:test');
const assert = require('node:assert/strict');
const {
    createTranscriptionKeepAlive,
    shouldKeepAliveForUpload,
    normalizePercent,
    shouldKeepAliveForRecording,
    shouldKeepAliveForSharedAudio,
    noteToResume,
    parseResumeMarker,
    TRANSCRIPTION_RESUME_MAX_AGE_MS,
    keepAliveCopy,
    createKeepAliveCopyState,
    cloudTranscribeTimeoutMs,
    CLOUD_TRANSCRIBE_BASE_TIMEOUT_MS,
    CLOUD_TRANSCRIBE_MAX_TIMEOUT_MS,
} = require('../.test-build/keepAlive/transcriptionKeepAlive.js');

const fakeNative = (options = {}) => {
    const log = [];
    const native = {
        start: async (progress) => {
            log.push(['start', progress]);
            if (options.startThrows) throw Error('ForegroundServiceStartNotAllowedException');
            return options.refuse ? false : true;
        },
        update: async (progress) => { log.push(['update', progress]); },
        stop: async () => { log.push(['stop']); },
    };
    return { native, log };
};

test('starts with the first holder, stops after the last', async () => {
    const { native, log } = fakeNative();
    const keepAlive = createTranscriptionKeepAlive(() => native);
    const a = keepAlive.acquire();
    const b = keepAlive.acquire();
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null]]);
    a.release();
    a.release(); // idempotent
    await keepAlive.settled();
    assert.equal(keepAlive.isRunning(), true, 'the second holder still needs it');
    b.release();
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null], ['stop']]);
    assert.equal(keepAlive.holders(), 0);
});

test('progress is whole percent, deduplicated, and stops after release', async () => {
    const { native, log } = fakeNative();
    const keepAlive = createTranscriptionKeepAlive(() => native);
    const hold = keepAlive.acquire();
    await keepAlive.settled();
    for (const p of [0.4, 1, 1.9, 2, 150, Number.NaN]) hold.progress(p);
    await keepAlive.settled();
    hold.release();
    hold.progress(7);
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null], ['update', 0], ['update', 1], ['update', 2], ['update', 100], ['stop']]);
});

test('run releases on success, failure and cancellation', async () => {
    const { native, log } = fakeNative();
    const keepAlive = createTranscriptionKeepAlive(() => native);
    const work = () => new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await keepAlive.run(async (progress) => { await work(); progress(30); return 'text'; }), 'text');
    await keepAlive.settled();
    await assert.rejects(keepAlive.run(async () => { await work(); throw Error('cancelled'); }), /cancelled/);
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null], ['update', 30], ['stop'], ['start', null], ['stop']]);
    assert.equal(keepAlive.isRunning(), false);
});

test('a refused or failing start never fails the transcription and is not stopped', async () => {
    for (const options of [{ refuse: true }, { startThrows: true }]) {
        const { native, log } = fakeNative(options);
        const keepAlive = createTranscriptionKeepAlive(() => native);
        assert.equal(await keepAlive.run(async (progress) => { await keepAlive.settled(); progress(10); return 1; }), 1);
        await keepAlive.settled();
        assert.deepEqual(log, [['start', null]]);
    }
});

test('no native module (iOS, old build): a no-op', async () => {
    const keepAlive = createTranscriptionKeepAlive(() => null);
    assert.equal(await keepAlive.run(async (progress) => { progress(50); return 'ok'; }), 'ok');
    await keepAlive.settled();
    assert.equal(keepAlive.isRunning(), false);
});

test('released before the start ran: nothing starts; re-acquired before the stop ran: nothing stops', async () => {
    const { native, log } = fakeNative();
    const keepAlive = createTranscriptionKeepAlive(() => native);
    keepAlive.acquire().release();
    await keepAlive.settled();
    assert.deepEqual(log, []);

    const first = keepAlive.acquire();
    await keepAlive.settled();
    first.release();
    const second = keepAlive.acquire(); // next queued recording
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null]]);
    assert.equal(keepAlive.isRunning(), true);
    second.release();
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null], ['stop']]);
});

test('only long uploads are held', () => {
    assert.equal(shouldKeepAliveForUpload(200_000), false);
    assert.equal(shouldKeepAliveForUpload(1_000_000), true);
    assert.equal(shouldKeepAliveForUpload(8_000_000), true);
    assert.equal(shouldKeepAliveForUpload(undefined), false);
    assert.equal(shouldKeepAliveForUpload(Number.NaN), false);
    assert.equal(normalizePercent(-3), 0);
});

test('refused in the background: listeners hear it, and the start is tried again back in front', async () => {
    const options = { refuse: true };
    const { native, log } = fakeNative(options);
    const keepAlive = createTranscriptionKeepAlive(() => native);
    const heard = [];
    const unsubscribe = keepAlive.onRefused(() => heard.push('early'));
    const shared = keepAlive.acquire(); // "Share -> Vaulto", app already left
    await keepAlive.settled();
    assert.equal(keepAlive.isRefused(), true);
    assert.deepEqual(heard, ['early']);

    // The note screen takes over and subscribes after the refusal: told at once.
    const screen = keepAlive.acquire();
    shared.release();
    const late = [];
    keepAlive.onRefused(() => late.push('late'));
    await keepAlive.settled();
    await Promise.resolve();
    assert.deepEqual(late, ['late']);
    screen.progress(40);
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null]], 'no update or stop for a service that never ran');

    // Back in front: allowed now, with the progress so far.
    options.refuse = false;
    await keepAlive.retryStart();
    assert.equal(keepAlive.isRunning(), true);
    assert.equal(keepAlive.isRefused(), false);
    await keepAlive.retryStart(); // nothing more to do
    screen.release();
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null], ['start', 40], ['stop']]);
    unsubscribe();
});

test('retryStart without a refusal or a holder does nothing; a throwing start counts as refused', async () => {
    const { native, log } = fakeNative();
    const keepAlive = createTranscriptionKeepAlive(() => native);
    await keepAlive.retryStart();
    const hold = keepAlive.acquire();
    await keepAlive.retryStart();
    hold.release();
    await keepAlive.settled();
    assert.deepEqual(log, [['start', null], ['stop']]);

    const failing = fakeNative({ startThrows: true });
    const other = createTranscriptionKeepAlive(() => failing.native);
    let refusals = 0;
    other.onRefused(() => { refusals += 1; });
    const h = other.acquire();
    await other.settled();
    assert.equal(refusals, 1);
    assert.equal(other.isRefused(), true);
    h.release();
    await other.settled();
    assert.equal(other.isRefused(), false, 'a finished job leaves no refusal behind');
    assert.deepEqual(failing.log, [['start', null]]);
});

test('recordings of 30 s or more are held from the start', () => {
    assert.equal(shouldKeepAliveForRecording(5), false);
    assert.equal(shouldKeepAliveForRecording(30), true);
    assert.equal(shouldKeepAliveForRecording(0), false);
    assert.equal(shouldKeepAliveForRecording(undefined), false);
});

test('shared audio: a short file lets go once its length is read, an unknown length keeps the hold', () => {
    assert.equal(shouldKeepAliveForSharedAudio(11), false);
    assert.equal(shouldKeepAliveForSharedAudio(29), false);
    assert.equal(shouldKeepAliveForSharedAudio(30), true);
    assert.equal(shouldKeepAliveForSharedAudio(257), true);
    for (const unknown of [0, -1, NaN, Infinity, undefined, null]) {
        assert.equal(shouldKeepAliveForSharedAudio(unknown), true, String(unknown));
    }
});

test('resume marker: parsed defensively', () => {
    assert.deepEqual(parseResumeMarker('{"userId":"u","noteId":"n","at":5}'), { userId: 'u', noteId: 'n', at: 5 });
    assert.equal(parseResumeMarker(null), null);
    assert.equal(parseResumeMarker('{'), null);
    assert.equal(parseResumeMarker('{"userId":"u"}'), null);
});

test('the interrupted note is reopened only when its work really died', () => {
    const now = 1_000_000_000;
    const marker = { userId: 'u', noteId: 'n', at: now - 60_000 };
    const base = { now, userId: 'u', workInFlight: false, hasPendingJob: true, note: { privacy: 'normal' }, openNoteId: null };
    assert.equal(noteToResume(marker, base), 'n');
    assert.equal(noteToResume(null, base), null);
    assert.equal(noteToResume(marker, { ...base, workInFlight: true }), null, 'still running in this process');
    assert.equal(noteToResume(marker, { ...base, hasPendingJob: false }), null, 'already transcribed');
    assert.equal(noteToResume(marker, { ...base, userId: 'other' }), null);
    assert.equal(noteToResume(marker, { ...base, userId: null }), null);
    assert.equal(noteToResume(marker, { ...base, note: undefined }), null);
    assert.equal(noteToResume(marker, { ...base, note: { deleted: true } }), null);
    assert.equal(noteToResume(marker, { ...base, note: { locked: true } }), null);
    assert.equal(noteToResume(marker, { ...base, note: { privacy: 'hidden' } }), null);
    assert.equal(noteToResume(marker, { ...base, openNoteId: 'n' }), null, 'already on screen');
    assert.equal(noteToResume({ ...marker, at: now - TRANSCRIPTION_RESUME_MAX_AGE_MS - 1 }, base), null, 'too old');
});

test('notification copy: "Saving recording…" when cloud AI is off and nothing transcribes', () => {
    assert.deepEqual(keepAliveCopy('saving', null).title, { key: 'voice.bgSaving', defaultValue: 'Saving recording…' });
    assert.equal(keepAliveCopy('saving', 40).text.key, 'voice.bgSavingHint');
    assert.equal(keepAliveCopy('transcribing', null).title.key, 'voice.bgTranscribing');
    assert.equal(keepAliveCopy('transcribing', null).text.key, 'voice.bgTranscribingHint');
    assert.deepEqual(keepAliveCopy('transcribing', 40).text, { key: 'voice.bgTranscribingProgress', defaultValue: '{{percent}}% done', percent: 40 });
});

test('copy state: cloud off says saving; real work, progress or a failing check say transcribing', async () => {
    const off = createKeepAliveCopyState(async () => true);
    assert.equal(await off.atStart(), 'saving');
    assert.equal(off.atUpdate(null), 'saving');
    assert.equal(off.atUpdate(12), 'transcribing', 'a percentage comes only from Whisper');

    const local = createKeepAliveCopyState(async () => true);
    await local.atStart();
    assert.equal(local.beginTranscribing(), true, 'the shown text must change');
    assert.equal(local.current(), 'transcribing');
    assert.equal(local.atUpdate(null), 'transcribing');
    local.endTranscribing();

    const already = createKeepAliveCopyState(async () => true);
    assert.equal(already.beginTranscribing(), false);
    assert.equal(await already.atStart(), 'transcribing', 'work already running: no check needed');

    const on = createKeepAliveCopyState(async () => false);
    assert.equal(await on.atStart(), 'transcribing');

    const broken = createKeepAliveCopyState(async () => { throw Error('storage'); });
    assert.equal(await broken.atStart(), 'transcribing', 'a failing check keeps the old text');

    let resolveCheck;
    const racing = createKeepAliveCopyState(() => new Promise((resolve) => { resolveCheck = resolve; }));
    const started = racing.atStart();
    racing.beginTranscribing();
    resolveCheck(true);
    assert.equal(await started, 'transcribing', 'work that began during the check wins');
});

test('refresh re-sends the current progress only while the service runs', async () => {
    const { native, log } = fakeNative();
    const keepAlive = createTranscriptionKeepAlive(() => native);
    await keepAlive.refresh();
    assert.deepEqual(log, []);
    const hold = keepAlive.acquire();
    await keepAlive.settled();
    hold.progress(30);
    await keepAlive.refresh();
    assert.deepEqual(log, [['start', null], ['update', 30], ['update', 30]]);
    hold.release();
    await keepAlive.settled();
    await keepAlive.refresh();
    assert.deepEqual(log.at(-1), ['stop']);
});

test('cloud transcription timeout grows with the file, never below the old 90 s', () => {
    for (const unknown of [undefined, null, 0, -1, NaN, Infinity]) {
        assert.equal(cloudTranscribeTimeoutMs(unknown), CLOUD_TRANSCRIBE_BASE_TIMEOUT_MS);
    }
    assert.equal(CLOUD_TRANSCRIBE_BASE_TIMEOUT_MS, 90_000);
    // A short note: hardly more than before.
    assert.ok(cloudTranscribeTimeoutMs(100_000) < 95_000);
    // Five minutes of speech (~5 MB m4a): the upload gets minutes, not what the speech model leaves.
    const fiveMinutes = cloudTranscribeTimeoutMs(5_000_000);
    assert.ok(fiveMinutes >= 4 * 60_000, `got ${fiveMinutes}`);
    assert.ok(cloudTranscribeTimeoutMs(2_000_000) < fiveMinutes);
    // The server's 25 MB limit is capped, so a dead connection still ends.
    assert.equal(cloudTranscribeTimeoutMs(25 * 1024 * 1024), CLOUD_TRANSCRIBE_MAX_TIMEOUT_MS);
    assert.equal(cloudTranscribeTimeoutMs(1e12), CLOUD_TRANSCRIBE_MAX_TIMEOUT_MS);
});
