const test = require('node:test');
const assert = require('node:assert/strict');
const {
    isCloudOff,
    cloudWaitRetryRoute,
    cloudOffBeforeTranscribing,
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
    modelWaitEnded,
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

test('"Cloud AI is off" is said only while it really is off, not for an old "declined" recording with cloud AI on', () => {
    const env = { activeRecordingIds: new Set(), offline: false, canTranscribeOnDevice: false };
    for (const failure of ['consent', 'declined']) {
        const item = { noteId: 'n1', recordingId: 'r1', failure };
        // Known off: audio only, as before.
        assert.equal(recordingStatusOf(item, { ...env, cloudAIEnabled: false }), 'audioOnly');
        // Known on: it waits for its turn (the background pass sends it), never "Cloud AI is off".
        assert.equal(recordingStatusOf(item, { ...env, cloudAIEnabled: true }), 'queued');
        assert.equal(recordingStatusOf(item, { ...env, cloudAIEnabled: true, offline: true }), 'waitingNetwork');
        assert.equal(recordingStatusOf(item, { ...env, cloudAIEnabled: true, activeRecordingIds: new Set(['r1']) }), 'transcribing');
    }
    const statuses = noteRecordingStatuses({ ...env, cloudAIEnabled: true, pending: [{ noteId: 'n1', recordingId: 'r1', failure: 'declined' }] });
    assert.equal(statuses.get('n1'), 'queued');
});

test('the note reads the Cloud AI switch for its banner and counts it as on until read', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    assert.match(source, /const \[cloudAIOn, setCloudAIOn\] = useState\(true\)/);
    assert.match(source, /cloudAIEnabled: isOnDeviceAIOnly\(\) \|\| cloudAIOn,/);
});

test('cloud AI off and no model on the phone is known before "Transcribing…" is shown', async () => {
    const yes = async () => true;
    const no = async () => false;
    const checks = { onDevice: no, cloudAllowed: no, localSpeechReady: no };
    const facts = { transcribe: true, protectedNote: false };
    assert.equal(await cloudOffBeforeTranscribing(facts, checks), true);
    // Cloud AI on: it is transcribed as usual.
    assert.equal(await cloudOffBeforeTranscribing(facts, { ...checks, cloudAllowed: yes }), false);
    // The phone's model takes it (downloaded, or chosen / offline): transcribed on the phone as before.
    assert.equal(await cloudOffBeforeTranscribing(facts, { ...checks, localSpeechReady: yes }), false);
    assert.equal(await cloudOffBeforeTranscribing(facts, { ...checks, onDevice: yes }), false);
    // "To text" off, or a protected note (its own model prompt): not this case.
    assert.equal(await cloudOffBeforeTranscribing({ ...facts, transcribe: false }, checks), false);
    assert.equal(await cloudOffBeforeTranscribing({ ...facts, protectedNote: true }, checks), false);
    // A failing check means "try as before", never a silent skip.
    const boom = async () => { throw new Error('storage'); };
    assert.equal(await cloudOffBeforeTranscribing(facts, { ...checks, cloudAllowed: boom }), false);
    assert.equal(await cloudOffBeforeTranscribing(facts, { ...checks, localSpeechReady: boom }), false);
    // Stops at the first "no": with cloud AI on the model is not even looked at.
    let modelAsked = false;
    await cloudOffBeforeTranscribing(facts, { ...checks, cloudAllowed: yes, localSpeechReady: async () => { modelAsked = true; return false; } });
    assert.equal(modelAsked, false);
});

test('a new recording with cloud AI off never shows "Transcribing…" and is queued as audio only', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    const start = source.indexOf('const handleRecordingFinish = async (');
    const flow = source.slice(start, source.indexOf('// 1. TRY TO TRANSCRIBE', start));
    const check = flow.indexOf('const cloudOffAtStart = await cloudOffBeforeTranscribing(');
    assert.ok(check > 0);
    // Checked before the early "Transcribing…" is decided and shown.
    assert.ok(check < flow.indexOf('const showsTranscribingEarly = transcribe && !cloudOffAtStart;'));
    assert.ok(check < flow.indexOf('setTrackedIsTranscribing(true)'));
    // Kept in the queue like an offline recording (marked 'consent' afterwards).
    assert.match(flow, /if \(skippedCloudOff\) shouldTranscribe = false;/);
    assert.match(flow, /const keptForLater = skippedOffline \|\| skippedCloudOff;/);
    assert.match(source, /transcription = skippedCloudOff\s*\? fromLiveWords\(\{ success: false, text: '', error: t\('cloudAI\.offError'[^}]*errorKind: 'cloudOff' \}\)/);
    // The retry checks it too, before decrypting the audio and saying "Transcribing…".
    const retry = source.slice(source.indexOf('const onDeviceOnly = !!options.onDevice'));
    assert.ok(retry.indexOf('cloudOffBeforeTranscribing(') < retry.indexOf("setRecordingOutcomeStatus(targetRecording.id, 'Transcribing...')"));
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

test('recordings waiting for the speech model go once it is ready, only where the phone transcribes', () => {
    assert.equal(modelWaitEnded({ route: 'device', localSpeechReady: true }), true);
    assert.equal(modelWaitEnded({ route: 'device', localSpeechReady: false }), false);
    // Too long for the cloud: it would be refused and marked again.
    assert.equal(modelWaitEnded({ route: 'cloud', localSpeechReady: true }), false);
    assert.equal(modelWaitEnded({ route: null, localSpeechReady: true }), false);
});

test('the note sends a waiting recording to the cloud when allowed, else to the phone, else nowhere', () => {
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: true, localSpeechReady: false }), 'cloud');
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: true, localSpeechReady: true }), 'cloud');
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: false, localSpeechReady: true }), 'device');
    assert.equal(cloudWaitRetryRoute({ cloudAllowed: false, localSpeechReady: false }), null);
});

test('the note banner and "Transcribing…" follow only this note\'s own recordings, at once', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    const start = source.indexOf('const handleRecordingFinish = async (');
    const end = source.indexOf('const handleInstructionRecordingFinish', start);
    const flow = source.slice(start, end);
    // Cloud AI off: queued as audio only from the first write, not "queued" until the flow marks it.
    assert.match(flow, /const queuedFailure = initialRecordingFailure\(\{ cloudOff: cloudOffAtStart, modelMissing: modelMissingAtStart \}\);/);
    assert.equal((flow.match(/\.\.\.\(queuedFailure \? \{ failure: queuedFailure \} : \{\}\)/g) || []).length, 2);
    // The new recording is held for the banner from its id to the end of the flow.
    assert.match(flow, /const releaseHeldInNote = holdRecordingInNote\(voiceId\);/);
    assert.match(flow.slice(flow.lastIndexOf('} finally {')), /releaseHeldInNote\(\);/);
    assert.match(source, /heldRecordingIds,\n\s*\}\)\.get\(localNoteId\)/);
    // A new note's first text goes in as soon as it arrives, before the row and the note are saved again.
    const early = flow.indexOf('|| instantList || newNoteTextFirst) {');
    assert.ok(early > 0);
    assert.ok(early < flow.indexOf('transcription: rawTranscript,'));

    // A Retry is held from the tap; "Transcribing…" ends when the text is in, not after the bookkeeping.
    const retry = source.slice(source.indexOf('const handleRetryTranscription = async ('), source.indexOf('const retryTranscriptionNow = async ('));
    assert.match(retry, /holdRecordingInNote\(recording\.id\)/);
    assert.match(retry, /finally \{\s*releaseHeldInNote\?\.\(\);/);
    const now = source.slice(source.indexOf('const retryTranscriptionNow = async ('));
    const ender = now.slice(now.indexOf('const endTranscribingHere = () => {'), now.indexOf('try {', now.indexOf('const endTranscribingHere = () => {')));
    assert.match(ender, /textLanded = true;\s*setTrackedIsTranscribing\(false, transcribingNoteId, \{ textShown: true \}\);\s*setTranscribingRecordingId\(\(current\) => \(current === targetRecording\.id \? null : current\)\);\s*\/\/[^\n]*\n\s*endActiveTranscription\(\);/);
    const landed = now.indexOf('if (insertedEarly) endTranscribingHere();');
    assert.ok(landed > 0);
    assert.ok(landed < now.indexOf('await saveVoiceRecordingLocal(userId, {'));
    // ...and not after the note's own save either: as soon as the text is in the editor.
    assert.match(now, /return applyPlainTextToVariant\(targetVariantId, noteText, endTranscribingHere\)/);
    const write = source.slice(source.indexOf('const setVariantContentWithOptions = useCallback('), source.indexOf('const resolvePendingInsertionContext = useCallback('));
    const shownCalls = [];
    for (let at = write.indexOf('options?.onShown?.();'); at >= 0; at = write.indexOf('options?.onShown?.();', at + 1)) shownCalls.push(at);
    assert.equal(shownCalls.length, 2);
    assert.ok(shownCalls[0] < write.indexOf('await countTextWrite(updateNote(noteId, { content: sanitizedText }, open));'));
    assert.ok(shownCalls[1] < write.indexOf('await countTextWrite(updateImprovement(noteId, variantId, { content: sanitizedText }, open));'));
    const plain = source.slice(source.indexOf('const applyPlainTextToVariant = useCallback('));
    assert.match(plain.slice(0, plain.indexOf('}, [')), /updateHistory: true,\s*onShown,/);
    assert.match(now, /if \(!textLanded\) setTrackedIsTranscribing\(false, transcribingNoteId\);/);
    // "Transcribing…" belongs to the recording's own note, never the note the screen moved to.
    assert.match(now, /const transcribingNoteId = targetRecording\.note_id \|\| localNoteIdRef\.current;\n\s*setTrackedIsTranscribing\(true, transcribingNoteId\);/);
    const tracked = source.slice(source.indexOf('const setTrackedIsTranscribing = useCallback('));
    assert.ok(tracked.indexOf('noteIdOverride === localNoteIdRef.current') < tracked.indexOf('setIsTranscribingState(value);'));
    const routeSwitch = source.slice(source.indexOf('localNoteIdRef.current = routeNoteId;'));
    assert.ok(routeSwitch.indexOf('setTranscribingRecordingId(null);') < routeSwitch.indexOf('if (!routeNoteId) {'));
    // "Turn on cloud AI" holds the recording before the switch flips.
    const allow = source.slice(source.indexOf('allowCloud: () => {'));
    assert.ok(allow.indexOf('holdRecordingInNote(bannerRecording.id)') < allow.indexOf('setCloudAIEnabled(true)'));
    // Voice recordings → Transcribe closes the sheet: the result is shown in the note.
    const chip = source.slice(source.indexOf("// shows in the note: under this sheet it looked like nothing happened."));
    assert.ok(chip.indexOf('closeRecordingsList();') < chip.indexOf('await handleRetryTranscription(rec, {'));
});

test('"Turn on cloud AI" with two recordings: the text comes at the answer, the pill and Improve follow it in the same frame', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    const now = source.slice(source.indexOf('const retryTranscriptionNow = async ('), source.indexOf('retryPendingTranscriptionsRef.current = async () => {'));
    // No storage or database read between the server's answer and the words going in
    // for the note on screen: the account and recording checks run beside it...
    const answered = now.indexOf('if (!transcription.success) {');
    const insert = now.indexOf("? await putIn()");
    assert.ok(answered > 0 && insert > answered);
    const between = now.slice(answered, insert);
    const tail = between.slice(between.indexOf('return false;\n            }\n\n'));
    assert.doesNotMatch(tail.replace(/const stillOurs = \(async \(\) => \{[\s\S]*?\}\)\(\)\.catch\(\(\) => false\);/, ''), /await (storage\.getUserId|getVoiceRecordingsLocal)\(/);
    assert.match(between, /const onScreenNow = isMounted\.current && localNoteIdRef\.current === targetRecording\.note_id\s*&& voiceRecordingsRef\.current\.some\(\(item\) => item\.id === targetRecording\.id\);/);
    assert.match(between, /if \(!onScreenNow && !\(await stillOurs\)\) return false;/);
    // ...and still gate everything that is stored afterwards.
    const gate = now.indexOf('if (!(await stillOurs)) return false;', insert);
    assert.ok(gate > insert && gate < now.indexOf('await saveVoiceRecordingLocal(userId, {'));

    // Improve (canUseAI) and the first-text actions read the plain text set in the same batch as the text.
    const write = source.slice(source.indexOf('const setVariantContentWithOptions = useCallback('), source.indexOf('const resolvePendingInsertionContext = useCallback('));
    assert.equal((write.match(/setContent\(sanitizedText\);\s*currentContentRef\.current = sanitizedText;\s*(\/\/[^\n]*\n\s*)*setVisualPlainText\(richContentToPlainText\(sanitizedText\)\);/g) || []).length, 2);

    // The pill goes with the text, without the settle timer.
    const indicator = fs.readFileSync(path.join(__dirname, '../src/components/AIProcessingIndicator.tsx'), 'utf8');
    assert.match(indicator, /if \(!shown \|\| suppressed \|\| \(!active && endedWithText\)\) return null;/);
    assert.match(source, /transcribing=\{isTranscribing\}\s*endedWithText=\{transcriptShown\}/);
    const tracked = source.slice(source.indexOf('const setTrackedIsTranscribing = useCallback('));
    assert.match(tracked.slice(0, tracked.indexOf('}, [')), /if \(value\) setTranscriptShown\(false\);\s*else if \(options\?\.textShown\) setTranscriptShown\(true\);/);

    // Busy and the banner count only a recording of this note.
    assert.match(source, /const transcribingHereId = transcribingRecordingId && voiceRecordings\.some\(\(rec\) => rec\.id === transcribingRecordingId\)/);
    assert.match(source, /busy=\{isTranscribing \|\| !!transcribingHereId \|\|/);
    assert.match(source, /offerActions=\{aiReady && /);
    assert.doesNotMatch(source, /!!transcribingRecordingId/);

    // The language check after the answer reads nothing from storage: read beside the request.
    const service = fs.readFileSync(path.join(__dirname, '../src/services/TranscriptionService.ts'), 'utf8');
    const transcribe = service.slice(service.indexOf('export async function transcribeAudio('), service.indexOf('async function transcribeAudioOnce('));
    assert.ok(transcribe.indexOf('loadMisheardContext()') < transcribe.indexOf('await transcribeAudioOnce(audioUri, language, options)'));
    assert.match(transcribe, /misheardRetryLanguage\(result\.text, misheardContext\)/);
});
