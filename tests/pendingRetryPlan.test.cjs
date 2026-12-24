const test = require('node:test');
const assert = require('node:assert/strict');
const {
    isBackgroundRetryable,
    selectBackgroundRetryJobs,
    nextBackoff,
    clearOfflineBackoff,
    nextWakeDelay,
    classifyAttempt,
    createSingleFlight,
    createRecordingLocks,
    isLimitOrAuthFailure,
    isRateLimited,
    failureStatus,
    pendingEntryAction,
    bodyHasTranscript,
    transcriptDeliveryAfterLeaving,
    transcriptsToRestore,
    commitTranscript,
    backgroundMayWriteNote,
    backgroundInsertsDirectly,
    backgroundTranscriptionRoute,
    deviceAttemptAllowed,
    createDeviceRunCounter,
    yieldedBackoff,
    BACKGROUND_RETRY_DELAYS_MS,
    BACKGROUND_YIELD_PAUSE_MS,
    MAX_INTERRUPTED_DEVICE_ATTEMPTS,
    QUEUE_POLL_DELAYS_MS,
    queuePollDelay,
    nextPassDelay,
    mayPostponeNoteRetry,
    NOTE_RETRY_MAX_POSTPONES,
} = require('../.test-build/pendingRetry/pendingRetryPlan.js');
const { createWhisperPriority, awaitStoppableRun, LOCAL_WHISPER_YIELDED, isNearlyDone, wavSecondsFromBytes } = require('../.test-build/pendingRetry/whisperPriority.js');
const { createKeyedQueue, updateFromLatest, ReentrantNoteWriteError } = require('../.test-build/pendingRetry/noteWriteQueue.js');

const job = (patch = {}) => ({ noteId: 'n1', recordingId: 'r1', variantId: 'original', ...patch });
const state = (patch = {}) => ({
    now: 1000,
    backoff: new Map(),
    busyRecordingIds: new Set(),
    openNoteIds: new Set(),
    ...patch,
});

test('only recordings that waited for the network (or were never tried) go on their own', () => {
    assert.equal(isBackgroundRetryable(job()), true);
    assert.equal(isBackgroundRetryable(job({ failure: 'offline' })), true);
    assert.equal(isBackgroundRetryable(job({ failure: 'network' })), true);
    // Used-up minutes, a missing model and a server error wait for the person.
    assert.equal(isBackgroundRetryable(job({ failure: 'limit' })), false);
    assert.equal(isBackgroundRetryable(job({ failure: 'model' })), false);
    assert.equal(isBackgroundRetryable(job({ failure: 'error' })), false);
});

test('meetings are left to the note; a recording for another version is transcribed, the note inserts it', () => {
    assert.equal(isBackgroundRetryable(job({ segments: ['a', 'b'] })), false);
    assert.equal(isBackgroundRetryable(job({ segments: [] })), true);
    assert.equal(isBackgroundRetryable(job({ variantId: 'imp-1' })), true);
    assert.equal(backgroundInsertsDirectly(job()), true);
    assert.equal(backgroundInsertsDirectly(job({ variantId: 'imp-1' })), false);
});

const routeState = (patch = {}) => ({
    onDeviceSetting: false, protectedNote: false, provider: 'vaulto_ai',
    modelDownloaded: false, localSpeechReady: false, offline: false, ...patch,
});

test('route: the cloud by default, nothing offline without the model', () => {
    assert.equal(backgroundTranscriptionRoute(routeState()), 'cloud');
    assert.equal(backgroundTranscriptionRoute(routeState({ provider: 'openai' })), 'cloud');
    assert.equal(backgroundTranscriptionRoute(routeState({ offline: true })), null);
    // A downloaded model alone does not move a cloud user to the phone while online.
    assert.equal(backgroundTranscriptionRoute(routeState({ modelDownloaded: true, localSpeechReady: true })), 'cloud');
    // Offline with the model ready: the phone, as the note does.
    assert.equal(backgroundTranscriptionRoute(routeState({ offline: true, modelDownloaded: true, localSpeechReady: true })), 'device');
    // Local models switched off: no offline fallback.
    assert.equal(backgroundTranscriptionRoute(routeState({ offline: true, modelDownloaded: true })), null);
});

test('route: "on this phone", a local provider and a protected note use the phone, never the cloud', () => {
    for (const patch of [{ onDeviceSetting: true }, { protectedNote: true }, { provider: 'local_whisper' }, { provider: 'local_llm' }, { provider: 'local' }]) {
        for (const offline of [false, true]) {
            assert.equal(backgroundTranscriptionRoute(routeState({ ...patch, offline, modelDownloaded: true })), 'device', JSON.stringify(patch));
            // No model: waits for the person (the note asks for the download), never an upload.
            assert.equal(backgroundTranscriptionRoute(routeState({ ...patch, offline })), null, JSON.stringify(patch));
        }
    }
    // Local models switched off do not send a phone-only recording to the cloud.
    assert.equal(backgroundTranscriptionRoute(routeState({ onDeviceSetting: true, modelDownloaded: true, localSpeechReady: false })), 'device');
});

test('a run on the phone that died with the app is tried again a limited number of times', () => {
    assert.equal(deviceAttemptAllowed(undefined), true);
    assert.equal(deviceAttemptAllowed(0), true);
    assert.equal(deviceAttemptAllowed(MAX_INTERRUPTED_DEVICE_ATTEMPTS - 1), true);
    assert.equal(deviceAttemptAllowed(MAX_INTERRUPTED_DEVICE_ATTEMPTS), false);
});

test('leaving the app during a run on the phone is not counted as the app dying of it', async () => {
    const stored = new Map();
    const counter = createDeviceRunCounter((id, delta) => { stored.set(id, (stored.get(id) ?? 0) + delta); });
    counter.appState('active');
    await counter.begin('r1');
    assert.equal(stored.get('r1'), 1);
    // The person leaves (and may swipe the app away): nothing is left counted.
    counter.appState('background');
    assert.equal(stored.get('r1'), 0);
    counter.appState('background');
    assert.equal(stored.get('r1'), 0);
    // Back on screen while it still runs: counted again.
    counter.appState('active');
    assert.equal(stored.get('r1'), 1);
    counter.appState('unknown');
    assert.equal(stored.get('r1'), 1);
    await counter.end('r1');
    assert.equal(stored.get('r1'), 0);

    // Ended while away: nothing more to take off.
    await counter.begin('r2');
    counter.appState('background');
    await counter.end('r2');
    assert.equal(stored.get('r2'), 0);
    counter.appState('active');
    assert.equal(stored.get('r2'), 0);

    // Started while away (should not happen): never counted.
    counter.appState('background');
    await counter.begin('r3');
    assert.equal(stored.get('r3'), undefined);
    await counter.end('r3');
    assert.equal(stored.get('r3'), undefined);
});

test('giving the model to the person is a short pause, not a growing one', () => {
    const after = yieldedBackoff({ attempts: 3, nextAt: 0 }, 1000);
    assert.deepEqual(after, { attempts: 3, nextAt: 1000 + BACKGROUND_YIELD_PAUSE_MS });
    assert.deepEqual(yieldedBackoff(undefined, 0), { attempts: 0, nextAt: BACKGROUND_YIELD_PAUSE_MS });
    // It still wakes the pass.
    assert.equal(nextWakeDelay([job()], new Map([['r1', yieldedBackoff(undefined, 0)]]), 0), BACKGROUND_YIELD_PAUSE_MS);
});

test('whisper priority: a background job starts only on an idle model', () => {
    const priority = createWhisperPriority();
    const end = priority.beginForeground();
    assert.equal(priority.beginBackground(), null);
    end();
    end();
    const ticket = priority.beginBackground();
    assert.ok(ticket);
    assert.equal(priority.beginBackground(), null, 'one background job at a time');
    assert.equal(priority.busy(), true);
    ticket.end();
    assert.equal(priority.busy(), false);
});

test('whisper priority: the person\'s job stops a running background one', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginBackground();
    let stops = 0;
    ticket.setStop(() => { stops += 1; });
    const endForeground = priority.beginForeground();
    assert.equal(ticket.yielded(), true);
    assert.equal(stops, 1);
    // A second arrival does not stop it twice.
    const endSecond = priority.beginForeground();
    assert.equal(stops, 1);
    let gone = false;
    const waiting = priority.yieldBackground().then(() => { gone = true; });
    await Promise.resolve();
    assert.equal(gone, false, 'waits until the background job is really gone');
    ticket.end();
    await waiting;
    assert.equal(gone, true);
    endForeground();
    endSecond();
    assert.equal(priority.busy(), false);
});

test('whisper priority: asked to give way before Whisper started, the stop runs as soon as it is set', () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginBackground();
    const end = priority.beginForeground();
    let stops = 0;
    ticket.setStop(() => { stops += 1; throw new Error('already finished'); });
    assert.equal(stops, 1);
    ticket.setStop(null);
    ticket.end();
    end();
    assert.equal(priority.busy(), false);
});

test('whisper priority: a recording stops a transcription the person left, not one they watch', async () => {
    const priority = createWhisperPriority();
    let left = false;
    const watched = priority.beginUserJob(() => false);
    const leftBehind = priority.beginUserJob(() => left);
    let stops = 0;
    leftBehind.setStop(() => { stops += 1; });
    // The person's jobs keep the app's own ones out.
    assert.equal(priority.beginBackground(), null);
    assert.equal(priority.busy(), true);
    // Still in its note: a recording does not stop it.
    const endFirst = priority.claimForUser();
    assert.equal(leftBehind.yielded(), false);
    assert.equal(stops, 0);
    endFirst();
    // Left the note: the next recording takes the model back at once.
    left = true;
    const endRecording = priority.claimForUser();
    assert.equal(leftBehind.yielded(), true);
    assert.equal(stops, 1);
    assert.equal(watched.yielded(), false, 'a job the person watches is never stopped');
    leftBehind.end();
    watched.end();
    // While the person records, nothing of the app's own starts.
    assert.equal(priority.beginBackground(), null);
    endRecording();
    endRecording();
    assert.equal(priority.busy(), false);
    const ticket = priority.beginBackground();
    assert.ok(ticket);
    ticket.end();
});

test('whisper priority: a recording stops the background job too, without waiting for it', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginBackground();
    let stops = 0;
    ticket.setStop(() => { stops += 1; });
    const end = priority.claimForUser();
    assert.equal(ticket.yielded(), true);
    assert.equal(stops, 1);
    // claimForUser returned at once; the job ends when Whisper stops.
    let gone = false;
    const waiting = priority.yieldForUser().then(() => { gone = true; });
    await Promise.resolve();
    assert.equal(gone, false);
    ticket.end();
    await waiting;
    assert.equal(gone, true);
    end();
    assert.equal(priority.busy(), false);
});

test('whisper priority: a new job of the person stops one they left; a job asked before Whisper starts stops on set', () => {
    const priority = createWhisperPriority();
    const leftBehind = priority.beginUserJob(() => true);
    const end = priority.beginForeground();
    assert.equal(leftBehind.yielded(), true);
    let stops = 0;
    leftBehind.setStop(() => { stops += 1; });
    assert.equal(stops, 1);
    leftBehind.end();
    leftBehind.end();
    end();
    assert.equal(priority.busy(), false);
});

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

test('whisper run: a recording started mid-run stops Whisper at once', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginBackground();
    const native = deferred();
    let stops = 0;
    const waiting = awaitStoppableRun({ promise: native.promise, stop: async () => { stops += 1; } }, ticket);
    assert.equal(stops, 0);
    const endRecording = priority.claimForUser();
    assert.equal(stops, 1, 'the person\'s recording calls whisper.rn stop() right away');
    // whisper.rn rejects a run it cut short (Android: "Code: -999").
    native.reject(new Error('Failed to transcribe the file. Code: -999'));
    await assert.rejects(waiting, new RegExp(LOCAL_WHISPER_YIELDED));
    ticket.end();
    // The run is over: a later recording has nothing to stop.
    const again = priority.claimForUser();
    assert.equal(stops, 1);
    again();
    endRecording();
    assert.equal(priority.busy(), false);
});

test('whisper run: a text that came back whole is kept even though the person started recording', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginBackground();
    const native = deferred();
    let stops = 0;
    const waiting = awaitStoppableRun({ promise: native.promise, stop: () => { stops += 1; } }, ticket);
    const endRecording = priority.claimForUser();
    assert.equal(ticket.yielded(), true);
    assert.equal(stops, 1);
    // Whisper had already finished: the stop came too late to cut anything.
    native.resolve({ result: 'the whole 4-minute text', isAborted: false });
    assert.deepEqual(await waiting, { result: 'the whole 4-minute text', isAborted: false });
    ticket.end();
    endRecording();
});

test('whisper run: a run Whisper reports as cut short gives way; other failures stay what they are', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginUserJob(() => true);
    const end = priority.claimForUser();
    await assert.rejects(
        awaitStoppableRun({ promise: Promise.resolve({ result: 'half', isAborted: true }), stop: () => undefined }, ticket),
        new RegExp(LOCAL_WHISPER_YIELDED),
    );
    ticket.end();
    end();
    const watched = priority.beginUserJob(() => false);
    await assert.rejects(
        awaitStoppableRun({ promise: Promise.reject(new Error('Failed to transcribe the file. Code: -6')) }, watched),
        /Code: -6/,
    );
    watched.end();
    // No ticket (a foreground job): the text comes back as is.
    assert.deepEqual(await awaitStoppableRun({ promise: Promise.resolve(null) }), {});
});

test('selection skips busy recordings, open notes, paused and skipped ones, keeps queue order', () => {
    const jobs = [
        job({ recordingId: 'a' }),
        job({ recordingId: 'b', failure: 'limit' }),
        job({ recordingId: 'c' }),
        job({ recordingId: 'd', noteId: 'open' }),
        job({ recordingId: 'e' }),
        job({ recordingId: 'f' }),
        job({ recordingId: 'g' }),
        job({ recordingId: 'a', noteId: 'n2' }),
    ];
    const picked = selectBackgroundRetryJobs(jobs, state({
        busyRecordingIds: new Set(['c']),
        openNoteIds: new Set(['open']),
        backoff: new Map([['e', { attempts: 1, nextAt: 5000 }], ['f', { attempts: 1, nextAt: 1000 }]]),
        skippedRecordingIds: new Set(['g']),
    }));
    assert.deepEqual(picked.map((item) => item.recordingId), ['a', 'f']);
});

test('backoff grows and stops growing at the last step', () => {
    let entry;
    const seen = [];
    for (let i = 0; i < BACKGROUND_RETRY_DELAYS_MS.length + 2; i++) {
        entry = nextBackoff(entry, 0);
        seen.push(entry.nextAt);
    }
    assert.deepEqual(seen.slice(0, BACKGROUND_RETRY_DELAYS_MS.length), BACKGROUND_RETRY_DELAYS_MS);
    const last = BACKGROUND_RETRY_DELAYS_MS[BACKGROUND_RETRY_DELAYS_MS.length - 1];
    assert.equal(seen[seen.length - 1], last);
    assert.equal(entry.attempts, BACKGROUND_RETRY_DELAYS_MS.length + 2);
    for (let i = 1; i < BACKGROUND_RETRY_DELAYS_MS.length; i++) {
        assert.ok(BACKGROUND_RETRY_DELAYS_MS[i] > BACKGROUND_RETRY_DELAYS_MS[i - 1]);
    }
});

test('the network coming back lifts the pause of recordings that only waited for it', () => {
    const backoff = new Map([
        ['off', { attempts: 3, nextAt: 99999 }],
        ['net', { attempts: 3, nextAt: 99999 }],
        ['new', { attempts: 1, nextAt: 99999 }],
    ]);
    clearOfflineBackoff(backoff, [
        job({ recordingId: 'off', failure: 'offline' }),
        job({ recordingId: 'net', failure: 'network' }),
        job({ recordingId: 'new' }),
    ]);
    assert.deepEqual([...backoff.keys()], ['net']);
});

test('the next wake is the earliest pause of a recording that may still go', () => {
    const backoff = new Map([
        ['a', { attempts: 1, nextAt: 31000 }],
        ['b', { attempts: 2, nextAt: 121000 }],
        ['c', { attempts: 1, nextAt: 2000 }],
    ]);
    assert.equal(nextWakeDelay([job({ recordingId: 'a' }), job({ recordingId: 'b' })], backoff, 1000), 30000);
    // A recording that will not go on its own wakes nothing.
    assert.equal(nextWakeDelay([job({ recordingId: 'c', failure: 'limit' })], backoff, 1000), null);
    assert.equal(nextWakeDelay([job({ recordingId: 'zz' })], backoff, 1000), null);
});

test('an attempt: done, later (network), or left for the person', () => {
    const base = { success: false, networkError: false, offline: false, limitOrAuth: false };
    assert.deepEqual(classifyAttempt({ ...base, success: true }), { kind: 'done' });
    // Cloud AI switched off meanwhile: it waits as audio only, and the pass ends.
    assert.deepEqual(classifyAttempt({ ...base, cloudOff: true }), { kind: 'failed', failure: 'consent', stopPass: true });
    assert.deepEqual(classifyAttempt({ ...base, limitOrAuth: true }), { kind: 'failed', failure: 'limit', stopPass: true });
    assert.deepEqual(classifyAttempt({ ...base, networkError: true, offline: true }), { kind: 'later', failure: 'offline', stopPass: true });
    assert.deepEqual(classifyAttempt({ ...base, networkError: true }), { kind: 'later', failure: 'network', stopPass: true });
    // A server error on one recording does not stop the others.
    assert.deepEqual(classifyAttempt(base), { kind: 'failed', failure: 'error', stopPass: false });
});

test('single flight: calls during a run make exactly one more run, never two at once', async () => {
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    let release;
    const flight = createSingleFlight(async () => {
        runs++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (runs === 1) await new Promise((resolve) => { release = resolve; });
        active--;
    });
    const first = flight.run();
    assert.equal(flight.isRunning(), true);
    const second = flight.run();
    const third = flight.run();
    release();
    await Promise.all([first, second, third]);
    assert.equal(runs, 2);
    assert.equal(maxActive, 1);
    assert.equal(flight.isRunning(), false);
    await flight.run();
    assert.equal(runs, 3);
});

test('single flight survives a failing run', async () => {
    let runs = 0;
    const flight = createSingleFlight(async () => {
        runs++;
        throw new Error('boom');
    });
    await flight.run();
    await flight.run();
    assert.equal(runs, 2);
});

test('a recording has one holder at a time', () => {
    const locks = createRecordingLocks();
    const release = locks.tryLock('r1');
    assert.equal(typeof release, 'function');
    assert.equal(locks.tryLock('r1'), null);
    assert.equal(locks.isLocked('r1'), true);
    assert.ok(locks.tryLock('r2'));
    release();
    release(); // twice is harmless and does not free someone else's claim
    const again = locks.tryLock('r1');
    assert.ok(again);
    release();
    assert.equal(locks.isLocked('r1'), true);
    again();
    assert.equal(locks.isLocked('r1'), false);
});

test('a transcript kept for the note is never sent again by the background', () => {
    // "Make a list…" got its text once: the note runs it through its AI when opened.
    assert.equal(isBackgroundRetryable(job({ failure: 'awaitingNote', transcript: 'v3d.cipher' })), false);
    assert.equal(isBackgroundRetryable(job({ failure: 'awaitingNote' })), false);
    // Even if a later attempt in the note marked it otherwise, the kept text wins.
    assert.equal(isBackgroundRetryable(job({ failure: 'network', transcript: 'v3d.cipher' })), false);
    const picked = selectBackgroundRetryJobs([
        job({ recordingId: 'command', failure: 'awaitingNote', transcript: 'v3d.cipher' }),
        job({ recordingId: 'plain' }),
    ], state());
    assert.deepEqual(picked.map((item) => item.recordingId), ['plain']);
    assert.equal(nextWakeDelay([job({ recordingId: 'command', failure: 'awaitingNote', transcript: 'x' })],
        new Map([['command', { attempts: 1, nextAt: 5000 }]]), 1000), null);
    // After a cold start nothing about it is in memory: the entry itself says so.
    assert.equal(pendingEntryAction({ recordingHasText: false, transcriptKept: true }), 'leaveForNote');
    assert.equal(pendingEntryAction({ recordingHasText: false, transcriptKept: false }), 'transcribe');
    // A kept transcript means the note was never written: it still goes in.
    assert.equal(pendingEntryAction({ recordingHasText: true, transcriptKept: true }), 'leaveForNote');
    assert.equal(pendingEntryAction({ recordingHasText: true, transcriptKept: false }), 'drop');
});

test('limits and sign-in are known by status or exact error, not by a word in the message', () => {
    assert.equal(isLimitOrAuthFailure({ error: 'Usage limit reached', httpStatus: 403 }), true);
    assert.equal(isLimitOrAuthFailure({ error: 'Session expired. Please sign in again.', httpStatus: 401 }), true);
    assert.equal(isLimitOrAuthFailure({ error: 'Sign in required to use Vaulto AI.' }), true);
    assert.equal(isLimitOrAuthFailure({ error: 'API error: 401 - {"error":"invalid key"}' }), true);
    assert.equal(isLimitOrAuthFailure({ error: 'Transcription request failed (402)', httpStatus: 402 }), true);
    // Words that only look like it.
    assert.equal(isLimitOrAuthFailure({ error: 'Request body exceeds the size limit', httpStatus: 413 }), false);
    assert.equal(isLimitOrAuthFailure({ error: 'Transcription request failed (500)', httpStatus: 500 }), false);
    assert.equal(isLimitOrAuthFailure({ error: 'Author field missing' }), false);
    assert.equal(isLimitOrAuthFailure({ error: 'Transcription request failed (409)', httpStatus: 409 }), false);
    assert.equal(isLimitOrAuthFailure({}), false);
    // 429 is a pause, not "used up".
    assert.equal(isRateLimited({ error: 'API error: 429 - rate limited' }), true);
    assert.equal(isRateLimited({ httpStatus: 429 }), true);
    assert.equal(isLimitOrAuthFailure({ httpStatus: 429 }), false);
    assert.equal(failureStatus({ error: 'API error: 503 - down' }), 503);
    assert.equal(failureStatus({ error: 'Network request failed' }), undefined);
    const base = { success: false, networkError: false, offline: false, limitOrAuth: false };
    assert.deepEqual(classifyAttempt({ ...base, rateLimited: true }), { kind: 'later', failure: 'network', stopPass: true });
});

const commitSteps = (log, { insert = async () => true, crashAfter } = {}) => {
    const step = (name, fn = async () => undefined) => async () => {
        log.push(name);
        const value = await fn();
        if (crashAfter === name) throw new Error('crash');
        return value;
    };
    return {
        markTranscribed: step('markTranscribed'),
        insert: step('insert', insert),
        keepForNote: step('keepForNote'),
        unmarkTranscribed: step('unmarkTranscribed'),
        dequeue: step('dequeue'),
    };
};

test('the words are saved with the recording before they go into the note', async () => {
    const log = [];
    assert.equal(await commitTranscript(commitSteps(log)), 'inserted');
    assert.deepEqual(log, ['markTranscribed', 'insert', 'dequeue']);
});

test('a crash at any step never inserts the words twice', async () => {
    // Simulates the app dying after each step, then the next pass over the same entry.
    for (const crashAfter of ['markTranscribed', 'insert']) {
        const log = [];
        let recordingHasText = false;
        let inserts = 0;
        const steps = commitSteps(log, { crashAfter, insert: async () => { inserts++; return true; } });
        const mark = steps.markTranscribed;
        steps.markTranscribed = async () => { recordingHasText = true; await mark(); };
        await assert.rejects(commitTranscript(steps));
        // Next pass: the recording has its text, the entry is dropped, nothing inserted.
        assert.equal(pendingEntryAction({ recordingHasText, transcriptKept: false }), 'drop', crashAfter);
        assert.ok(inserts <= 1, crashAfter);
    }
});

test('a note that may not be written now gets the transcript kept, then the recording is put back', async () => {
    const log = [];
    assert.equal(await commitTranscript(commitSteps(log, { insert: async () => false })), 'keptForNote');
    assert.deepEqual(log, ['markTranscribed', 'insert', 'keepForNote', 'unmarkTranscribed']);
    // A failing write: same, and the error still reaches the caller.
    const failed = [];
    await assert.rejects(commitTranscript(commitSteps(failed, { insert: async () => { throw new Error('db busy'); } })), /db busy/);
    assert.deepEqual(failed, ['markTranscribed', 'insert', 'keepForNote', 'unmarkTranscribed']);
});

test('a crash between keeping the transcript and putting the recording back still inserts it once', async () => {
    let recordingHasText = false;
    let kept = false;
    let body = '';
    const words = 'Buy milk and bread';
    const steps = {
        markTranscribed: async () => { recordingHasText = true; },
        insert: async () => false,
        keepForNote: async () => { kept = true; },
        unmarkTranscribed: async () => { throw new Error('killed'); },
        dequeue: async () => undefined,
    };
    await assert.rejects(commitTranscript(steps), /killed/);
    // Next look at the entry: the words are with the recording AND kept: the note takes them.
    assert.equal(pendingEntryAction({ recordingHasText, transcriptKept: kept }), 'leaveForNote');
    // The note inserts unless its text already has them; a second open does nothing.
    for (let open = 0; open < 2; open++) {
        if (!bodyHasTranscript(body, words)) body = body ? `${body}\n${words}` : words;
    }
    assert.equal(body, words);
});

test('a transcript is in the note text across formatting, case and punctuation', () => {
    assert.equal(bodyHasTranscript('Intro\n\nAnd so, my fellow Americans: ask not!', 'and so my fellow americans ask not'), true);
    assert.equal(bodyHasTranscript('**And so** my fellow\nAmericans', 'And so my fellow Americans.'), true);
    assert.equal(bodyHasTranscript('Привет, мир!', 'привет мир'), true);
    assert.equal(bodyHasTranscript('', 'And so my fellow Americans'), false);
    assert.equal(bodyHasTranscript('And so my fellow', 'And so my fellow Americans'), false);
    // Nothing to look for is never "there" (an empty transcript is never inserted anyway).
    assert.equal(bodyHasTranscript('anything', '  ...  '), false);
});

test('a new recording whose words sit inside a longer word of the note still goes in', () => {
    // Letters inside another word are not the transcript: a one-word answer
    // dictated into a note that says "когда", or "art" into "restart", must not
    // be dropped as "already in the note".
    assert.equal(bodyHasTranscript('Когда встречаемся?', 'Да.'), false);
    assert.equal(bodyHasTranscript('Please restart the server', 'Art'), false);
    assert.equal(bodyHasTranscript('Buy milkshake powder', 'milk'), false);
    assert.equal(bodyHasTranscript('Notes 2026', '20'), false);
    // Whole words are still found, as the crash guard needs.
    assert.equal(bodyHasTranscript('Intro\n\nRestart the server.', 'restart the server'), true);
    assert.equal(bodyHasTranscript('Да', 'да'), true);
});

test('a transcript that came back after the note was left goes into the stored note, once', () => {
    // The person left before the words went in: written into the stored original.
    assert.equal(transcriptDeliveryAfterLeaving({ variantId: 'original', forNoteAI: false, textInBody: false }), 'write');
    // They went in before the person left: nothing more.
    assert.equal(transcriptDeliveryAfterLeaving({ variantId: 'original', forNoteAI: false, textInBody: true }), 'inBody');
    // A version only the note edits, or a request for the note's AI: kept for the note.
    assert.equal(transcriptDeliveryAfterLeaving({ variantId: 'imp-1', forNoteAI: false, textInBody: false }), 'keepForNote');
    assert.equal(transcriptDeliveryAfterLeaving({ variantId: 'original', forNoteAI: true, textInBody: false }), 'keepForNote');
    // Kept for the note: the next look at the entry leaves it for the note, never drops it,
    // although the note screen already saved the words with the recording.
    assert.equal(pendingEntryAction({ recordingHasText: true, transcriptKept: true }), 'leaveForNote');
});

test('opening an empty note whose recording kept its text puts the text in once, oldest first', () => {
    const recordings = [
        { id: 'r2', transcription: 'second', created_at: '2026-12-18T20:05:00Z' },
        { id: 'r1', transcription: 'first', created_at: '2026-12-18T20:00:00Z' },
        { id: 'r3', transcription: '   ', created_at: '2026-12-18T20:06:00Z' },
        { id: 'r4', transcription: undefined, created_at: '2026-12-18T20:07:00Z' },
    ];
    const base = { recordings, noteEmpty: true, hasVersions: false, queuedRecordingIds: new Set(), restoredRecordingIds: new Set() };
    assert.deepEqual(transcriptsToRestore(base).map((r) => r.id), ['r1', 'r2']);
    // The note has text (the person's, or the words already went in): nothing.
    assert.deepEqual(transcriptsToRestore({ ...base, noteEmpty: false }), []);
    // Versions may hold the words: nothing.
    assert.deepEqual(transcriptsToRestore({ ...base, hasVersions: true }), []);
    // Still queued: the queue inserts it.
    assert.deepEqual(transcriptsToRestore({ ...base, queuedRecordingIds: new Set(['r1']) }).map((r) => r.id), ['r2']);
    // Restored once and deleted again by the person: stays deleted.
    assert.deepEqual(transcriptsToRestore({ ...base, restoredRecordingIds: new Set(['r1', 'r2']) }), []);
    // A request the note's AI carried out ("rename the note…") left the text empty on purpose.
    assert.deepEqual(transcriptsToRestore({ ...base, isRequest: (words) => words === 'first' }).map((r) => r.id), ['r2']);
});

// A note store with one record, reads and writes that take a moment.
const noteStore = (initial) => {
    let note = { ...initial, rev: 0 };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
    return {
        read: async () => { await tick(); return note ? { ...note } : null; },
        write: async (latest, updates) => { await tick(); note = { ...latest, ...updates, rev: note.rev + 1 }; return { ...note }; },
        edit: (patch) => { note = { ...note, ...patch, rev: note.rev + 1 }; },
        get: () => note,
        same: (a, b) => a.rev === b.rev,
    };
};
const appendWith = (store, queue, words, hooks = {}) => queue.enqueue('n1', () => updateFromLatest({
    read: store.read,
    build: async (latest) => {
        await hooks.during?.();
        if (hooks.decline?.(latest)) return null;
        return { content: latest.content ? `${latest.content}\n${words}` : words };
    },
    write: store.write,
    same: store.same,
}));

test('two background inserts in a row both land, in order', async () => {
    const store = noteStore({ content: 'Shopping' });
    const queue = createKeyedQueue();
    await Promise.all([appendWith(store, queue, 'milk'), appendWith(store, queue, 'bread')]);
    assert.equal(store.get().content, 'Shopping\nmilk\nbread');
});

test('a change made while the insert was being built is not overwritten', async () => {
    const store = noteStore({ content: 'Draft' });
    const queue = createKeyedQueue();
    let once = true;
    const saved = await appendWith(store, queue, 'dictated', {
        // The person (or a sync) edits the note between the read and the write.
        during: async () => { if (once) { once = false; store.edit({ content: 'Draft, edited by hand' }); } },
    });
    assert.equal(saved.content, 'Draft, edited by hand\ndictated');
    assert.equal(store.get().content, 'Draft, edited by hand\ndictated');
});

test('a note that keeps changing, or a declining builder, is left untouched', async () => {
    const store = noteStore({ content: 'Busy' });
    const queue = createKeyedQueue();
    const result = await appendWith(store, queue, 'words', { during: async () => store.edit({ content: `${store.get().content}!` }) });
    assert.equal(result, null);
    assert.equal(store.get().content.includes('words'), false);
    const locked = noteStore({ content: '', locked: true });
    assert.equal(await appendWith(locked, queue, 'words', { decline: (latest) => latest.locked }), null);
    assert.equal(locked.get().rev, 0);
    const gone = { read: async () => null, write: async () => { throw new Error('must not write'); }, build: () => ({}), same: () => true };
    assert.equal(await updateFromLatest(gone), null);
});

test('writes to one note wait for each other, other notes do not, a failure does not block the queue', async () => {
    const queue = createKeyedQueue();
    const order = [];
    let release;
    const first = queue.enqueue('a', () => new Promise((resolve) => { release = () => { order.push('a1'); resolve(); }; }));
    const second = queue.enqueue('a', async () => { order.push('a2'); });
    await queue.enqueue('b', async () => { order.push('b1'); });
    assert.deepEqual(order, ['b1']);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['b1', 'a1', 'a2']);
    await assert.rejects(queue.enqueue('a', async () => { throw new Error('x'); }));
    assert.equal(await queue.enqueue('a', async () => 'next'), 'next');
});

test('the background never sends audio for, nor writes into, a note this phone cannot read', async () => {
    const readable = { title: 'Shopping', content: 'milk', storage_scope: 'sync', privacy: 'normal' };
    assert.equal(await backgroundMayWriteNote(readable), true);
    // Decrypted with the wrong key: the placeholder, while the real ciphertext is still in the database.
    assert.equal(await backgroundMayWriteNote({ ...readable, title: '[Encrypted]', content: '[Encrypted]' }), false);
    assert.equal(await backgroundMayWriteNote({ ...readable, content: '[Encrypted]' }), false);
    assert.equal(await backgroundMayWriteNote({ ...readable, title: '[Encrypted]' }), false);
    // The other checks stay.
    for (const patch of [{ deleted: true }, { locked: true }, { is_protected: true }, { privacy: 'hidden' }]) {
        assert.equal(await backgroundMayWriteNote({ ...readable, ...patch }), false, JSON.stringify(patch));
    }
    // On the phone: protected and private notes are fine (nothing leaves it)…
    assert.equal(await backgroundMayWriteNote({ ...readable, is_protected: true }, 'device'), true);
    assert.equal(await backgroundMayWriteNote({ ...readable, storage_scope: 'local_only' }, 'device'), true);
    // …never deleted, locked, hidden or unreadable ones.
    for (const patch of [{ deleted: true }, { locked: true }, { privacy: 'hidden' }, { content: '[Encrypted]' }]) {
        assert.equal(await backgroundMayWriteNote({ ...readable, ...patch }, 'device'), false, JSON.stringify(patch));
    }
    assert.equal(await backgroundMayWriteNote(null, 'device'), false);
    assert.equal(await backgroundMayWriteNote(null), false);
    // A private ("only on this device") note goes to the cloud like any other: nothing is asked.
    assert.equal(await backgroundMayWriteNote({ ...readable, storage_scope: 'local_only' }), true);
});

test('a write queued for a note from inside its own running write is refused, not stuck forever', async () => {
    const queue = createKeyedQueue();
    const nested = await queue.enqueue('a', async () => {
        // The inner write would wait for this one, which waits for it.
        const inner = queue.enqueue('a', async () => 'never');
        // Another note's write from inside is fine.
        const other = await queue.enqueue('b', async () => 'b done');
        return { inner: await inner.catch((error) => error), other };
    });
    assert.ok(nested.inner instanceof ReentrantNoteWriteError);
    assert.match(nested.inner.message, /a running write for the same note/);
    assert.equal(nested.other, 'b done');
    // The queue keeps working, and calls from outside still wait their turn.
    let release;
    const first = queue.enqueue('a', () => new Promise((resolve) => { release = () => resolve('first'); }));
    const second = queue.enqueue('a', async () => 'second');
    await new Promise((resolve) => setImmediate(resolve));
    release();
    assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
});

test('a failed background attempt waits 30 s, 1 min, 2 min, then every 5 min', () => {
    let entry;
    const seen = [];
    for (let i = 0; i < 7; i++) {
        entry = nextBackoff(entry, 0);
        seen.push(entry.nextAt);
    }
    assert.deepEqual(seen, [30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000]);
});

test('the queue poll: 30 s, 1 min, 2 min, 5 min, then 5 min for good', () => {
    assert.deepEqual(QUEUE_POLL_DELAYS_MS, [30_000, 60_000, 120_000, 300_000]);
    assert.deepEqual([0, 1, 2, 3, 4, 50].map(queuePollDelay), [30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
    assert.equal(queuePollDelay(-1), 30_000);
});

test('the next pass comes on its own while something waits, even with no failure in the background', () => {
    const base = { backoff: new Map(), now: 1000, pollStep: 0 };
    // Queued by the note ("Saved · text will appear later"): no pause known here, the poll wakes it.
    assert.equal(nextPassDelay([job({ failure: 'network' })], base), 30_000);
    assert.equal(nextPassDelay([job()], { ...base, pollStep: 2 }), 120_000);
    assert.equal(nextPassDelay([job()], { ...base, pollStep: 9 }), 300_000);
    // A paused recording that may go sooner wins over the poll.
    const backoff = new Map([['r1', { attempts: 1, nextAt: 11_000 }]]);
    assert.equal(nextPassDelay([job()], { ...base, backoff, pollStep: 3 }), 10_000);
    // ...and the poll caps a long pause (an old 60-min backoff never holds it longer).
    const long = new Map([['r1', { attempts: 9, nextAt: 1000 + 3_600_000 }]]);
    assert.equal(nextPassDelay([job()], { ...base, backoff: long, pollStep: 3 }), 300_000);
    // Nothing that may go on its own: no timer at all.
    assert.equal(nextPassDelay([], base), null);
    assert.equal(nextPassDelay([job({ failure: 'limit' }), job({ recordingId: 'm', failure: 'model' })], base), null);
    assert.equal(nextPassDelay([job({ transcript: 'x', failure: 'awaitingNote' })], base), null);
    assert.equal(nextPassDelay([job()], { ...base, skippedRecordingIds: new Set(['r1']) }), null);
});

test('a busy note postpones its quick retry only a bounded number of times', () => {
    let postponed = 0;
    while (mayPostponeNoteRetry(postponed)) postponed += 1;
    assert.equal(postponed, NOTE_RETRY_MAX_POSTPONES);
    assert.ok(NOTE_RETRY_MAX_POSTPONES > 0 && NOTE_RETRY_MAX_POSTPONES <= 20);
});

test('whisper priority: nearly done means the last window, or 90% of a file that is not long', () => {
    // Unknown length: by progress alone.
    assert.equal(isNearlyDone(89, null), false);
    assert.equal(isNearlyDone(90, null), true);
    assert.equal(isNearlyDone(0, null), false);
    // A 2-minute file reports 0, 20, 40, 58, 78, 100 (once per window, at its start):
    // at 78% the last window runs (26 s left at most), so it finishes...
    assert.equal(isNearlyDone(78, 120), true);
    assert.equal(isNearlyDone(80, 120), true);
    assert.equal(isNearlyDone(97, 120), true);
    // ...while at 58% two windows are left (50 s): it gives way.
    assert.equal(isNearlyDone(58, 120), false);
    assert.equal(isNearlyDone(40, 120), false);
    // A 3-minute file: the last window starts at ~84%.
    assert.equal(isNearlyDone(84, 180), true);
    assert.equal(isNearlyDone(67, 180), false);
    // A 4:17 file at 90% (26 s left) finishes; at 80% (51 s left) it gives way.
    assert.equal(isNearlyDone(90, 257), true);
    assert.equal(isNearlyDone(80, 257), false);
    // An hour-long file at 95% still has 3 minutes: it gives way...
    assert.equal(isNearlyDone(95, 3600), false);
    // ...but not with 14 s left.
    assert.equal(isNearlyDone(99.6, 3600), true);
    // A short clip is nearly done from the start of its progress; a clip of one
    // window is in its last window from the first report (0%).
    assert.equal(isNearlyDone(1, 10), true);
    assert.equal(isNearlyDone(0, 25), true);
    assert.equal(isNearlyDone(0, 60), false);
    assert.equal(isNearlyDone(-1, 10), false);
    assert.equal(isNearlyDone(Number.NaN, 10), false);
    // Canonical 16 kHz mono PCM16 WAV.
    assert.equal(wavSecondsFromBytes(44 + 32000 * 120), 120);
    assert.equal(wavSecondsFromBytes(44), null);
    assert.equal(wavSecondsFromBytes(Number.NaN), null);
});

test('whisper run: a recording at 97% lets Whisper finish and keeps the text', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginUserJob(() => true);
    ticket.setAudioSeconds(120);
    const native = deferred();
    let stops = 0;
    const waiting = awaitStoppableRun({ promise: native.promise, stop: () => { stops += 1; } }, ticket);
    ticket.setProgress(97);
    const endRecording = priority.claimForUser();
    assert.equal(ticket.yielded(), true, 'no new pass starts after it');
    assert.equal(stops, 0, 'Whisper is not stopped this close to the end');
    let gone = false;
    const waitingForModel = priority.yieldForUser().then(() => { gone = true; });
    native.resolve({ result: 'the whole text', isAborted: false });
    assert.deepEqual(await waiting, { result: 'the whole text', isAborted: false });
    await Promise.resolve();
    assert.equal(gone, false, 'the model is free only once the run has ended');
    ticket.end();
    await waitingForModel;
    endRecording();
    assert.equal(priority.busy(), false);
});

test('whisper run: far from the end a recording still stops Whisper; a new run starts from 0%', async () => {
    const priority = createWhisperPriority();
    const ticket = priority.beginBackground();
    ticket.setAudioSeconds(257);
    let stops = 0;
    // A finished first pass at 100%, then a language retry starts from 0.
    ticket.setStop(() => { stops += 1; });
    ticket.setProgress(100);
    ticket.setStop(null);
    const native = deferred();
    const waiting = awaitStoppableRun({ promise: native.promise, stop: () => { stops += 1; } }, ticket);
    ticket.setProgress(40);
    const endRecording = priority.claimForUser();
    assert.equal(stops, 1);
    native.reject(new Error('Failed to transcribe the file. Code: -999'));
    await assert.rejects(waiting, new RegExp(LOCAL_WHISPER_YIELDED));
    ticket.end();
    endRecording();
});

test('a transcription that failed on the network is queued so the timer retries it, whatever its words', () => {
    const { recordingFailureFor } = require('../.test-build/pendingRetry/recordingStatus.js');
    const { isTranscriptionTransportFailure } = require('../.test-build/pendingRetry/transportFailure.js');
    const failureOf = (result, offline = false) => recordingFailureFor({
        offline,
        networkError: isTranscriptionTransportFailure(result),
        limitOrAuth: false,
        modelRequired: false,
    });
    const job = (failure) => ({ noteId: 'n', recordingId: 'r', variantId: 'original', failure });
    // Wi-Fi without internet: the provider check fails; the text matches no network pattern.
    const providerUnavailable = { success: false, text: '', error: 'Could not verify the cloud AI provider. Try again later.', errorKind: 'network' };
    assert.equal(failureOf(providerUnavailable), 'network');
    assert.equal(isBackgroundRetryable(job(failureOf(providerUnavailable))), true);
    assert.equal(failureOf({ success: false, text: '', error: 'Не удалось проверить облачный ИИ.', errorKind: 'network' }), 'network');
    assert.equal(failureOf({ success: false, text: '', error: 'Network request failed' }), 'network');
    assert.equal(failureOf(providerUnavailable, true), 'offline');
    // A real server error still waits for the person (Retry in the note).
    const serverError = { success: false, text: '', error: 'Transcription request failed (500)', httpStatus: 500 };
    assert.equal(failureOf(serverError), 'error');
    assert.equal(isBackgroundRetryable(job(failureOf(serverError))), false);
    assert.equal(failureOf({ success: false, text: '', error: 'Cloud AI is off in Settings.', errorKind: 'cloudOff' }), 'error');
});

test('a gateway that is down for a moment (502/503/504, a proxy page) is retried in the background like a lost connection', () => {
    const { recordingFailureFor } = require('../.test-build/pendingRetry/recordingStatus.js');
    const { isTranscriptionTransportFailure, isServerUnavailable } = require('../.test-build/pendingRetry/transportFailure.js');
    const { isAudioRejected } = require('../.test-build/pendingRetry/audioRejected.js');
    const failureOf = (result) => {
        const networkError = isTranscriptionTransportFailure(result);
        return recordingFailureFor({
            offline: false,
            networkError,
            limitOrAuth: isLimitOrAuthFailure(result),
            modelRequired: false,
            rejected: !networkError && isAudioRejected(result),
        });
    };
    const job = (failure) => ({ noteId: 'n', recordingId: 'r', variantId: 'original', failure });
    for (const status of [502, 503, 504]) {
        const result = { success: false, text: '', error: `Transcription request failed (${status})`, httpStatus: status };
        assert.equal(isServerUnavailable(result), true, String(status));
        assert.equal(failureOf(result), 'network', String(status));
        assert.equal(isBackgroundRetryable(job(failureOf(result))), true, String(status));
        // The background pass: later, with the usual pause, and the pass stops (the server is down for all).
        assert.deepEqual(classifyAttempt({
            success: false, networkError: isServerUnavailable(result), offline: false,
            limitOrAuth: isLimitOrAuthFailure(result), rateLimited: isRateLimited(result),
            rejected: !isServerUnavailable(result) && isAudioRejected(result),
        }), { kind: 'later', failure: 'network', stopPass: true });
    }
    // A custom provider behind a proxy.
    assert.equal(isServerUnavailable({ error: 'API error: 503 - <html><head><title>503 Service Temporarily Unavailable</title></head></html>' }), true);
    // nginx's page without a status (read where JSON was expected).
    assert.equal(isServerUnavailable({ error: '<html>\r\n<head><title>502 Bad Gateway</title></head>' }), true);
    assert.equal(isServerUnavailable({ error: 'JSON Parse error: Unexpected character: <' }), true);
    assert.equal(failureOf({ success: false, text: '', error: 'JSON Parse error: Unexpected character: <' }), 'network');

    // Unchanged: a real server error waits for Retry; refused audio is 'rejected'; limits are 'limit'.
    assert.equal(isServerUnavailable({ error: 'Transcription request failed (500)', httpStatus: 500 }), false);
    assert.equal(failureOf({ success: false, text: '', error: 'Transcription request failed (500)', httpStatus: 500 }), 'error');
    assert.equal(failureOf({ success: false, text: '', error: 'Transcription request failed (400)', httpStatus: 400 }), 'rejected');
    // A custom provider's 422 (even with a proxy page) is a setting to fix, not unreadable audio: 'error' (Retry).
    assert.equal(failureOf({ success: false, text: '', error: 'API error: 422 - <html>bad gateway</html>' }), 'error');
    assert.equal(failureOf({ success: false, text: '', error: 'audio_unreadable', httpStatus: 422, errorCode: 'invalid_audio' }), 'rejected');
    assert.equal(failureOf({ success: false, text: '', error: 'Usage limit reached', httpStatus: 403 }), 'limit');
    assert.equal(isServerUnavailable({ error: 'Bad Gateway', errorKind: 'cloudOff' }), false);
    assert.equal(isBackgroundRetryable(job('error')), false);
    assert.equal(isBackgroundRetryable(job('rejected')), false);
});
