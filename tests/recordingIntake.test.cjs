const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    parseIntakeJournal,
    withIntake,
    withoutIntake,
    intakeRecoverySteps,
    intakesToRecover,
    staleIncomingFiles,
    MAX_RECOVERY_SAVE_ATTEMPTS,
} = require('../.test-build/pendingRetry/recordingIntake.js');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const shared = (patch = {}) => ({
    sourceUri: 'file:///files/incoming/shared_1.wav',
    kind: 'shared',
    receivedAt: 1000,
    variantId: 'original',
    micMode: 'force_text',
    transcribe: true,
    ...patch,
});
const facts = (patch = {}) => ({
    currentOwner: 'u1',
    sourceExists: true,
    savedExists: false,
    noteId: null,
    recordingExists: false,
    recordingHasText: false,
    queued: false,
    ...patch,
});

test('the journal survives a restart and drops what it cannot read', () => {
    let entries = withIntake([], shared());
    entries = withIntake(entries, { sourceUri: shared().sourceUri, savedPath: 'file:///files/audio/a.m4a', duration: 120, owner: 'u1' });
    // A patch never clears what an earlier step wrote.
    entries = withIntake(entries, { sourceUri: shared().sourceUri, noteId: 'n1', savedPath: undefined });
    assert.equal(entries.length, 1);
    const back = parseIntakeJournal(JSON.stringify(entries));
    assert.deepEqual(back, [{
        ...shared(),
        savedPath: 'file:///files/audio/a.m4a',
        duration: 120,
        owner: 'u1',
        noteId: 'n1',
        mimeType: undefined,
        recordingId: undefined,
        storageScope: undefined,
        isProtected: undefined,
        saveAttempts: undefined,
    }]);
    // A patch for an unknown source without a kind adds nothing.
    assert.equal(withIntake(entries, { sourceUri: 'file:///other', noteId: 'x' }).length, 1);
    assert.deepEqual(withoutIntake(entries, shared().sourceUri), []);
    assert.deepEqual(parseIntakeJournal('not json'), []);
    assert.deepEqual(parseIntakeJournal('{"a":1}'), []);
    assert.deepEqual(parseIntakeJournal(JSON.stringify([{ sourceUri: 'x', kind: 'nope' }, null, { kind: 'shared' }])), []);
});

test('killed right after "Share" (still copying): the file is stored, a note made, the recording queued', () => {
    assert.deepEqual(intakeRecoverySteps(shared(), facts()), { kind: 'finish', steps: ['save', 'createNote', 'saveRecording', 'enqueue'] });
    // Never asked to transcribe: stored, not queued.
    assert.deepEqual(intakeRecoverySteps(shared({ transcribe: false }), facts()), { kind: 'finish', steps: ['save', 'createNote', 'saveRecording'] });
    // The source is gone too (cleared by hand): nothing left to save.
    assert.deepEqual(intakeRecoverySteps(shared(), facts({ sourceExists: false })), { kind: 'drop', reason: 'lost' });
});

test('killed after the encrypted copy, before the journal heard of the note: the note found by its audio is reused', () => {
    const entry = shared({ savedPath: 'file:///files/audio/a.m4a' });
    // No note yet: one is made.
    assert.deepEqual(intakeRecoverySteps(entry, facts({ savedExists: true })), { kind: 'finish', steps: ['createNote', 'saveRecording', 'enqueue'] });
    // A note with that audio exists (created right before the kill): no second note.
    assert.deepEqual(intakeRecoverySteps(entry, facts({ savedExists: true, noteId: 'n1' })), { kind: 'finish', steps: ['saveRecording', 'enqueue'] });
    // The copy was lost but the source is there: stored again.
    assert.deepEqual(intakeRecoverySteps(entry, facts({ savedExists: false })).steps.slice(0, 1), ['save']);
});

test('killed seconds after the recording was saved, before it was queued: it is queued, nothing duplicated', () => {
    const entry = shared({ savedPath: 'file:///files/audio/a.m4a', noteId: 'n1', recordingId: 'r1' });
    assert.deepEqual(intakeRecoverySteps(entry, facts({ savedExists: true, noteId: 'n1', recordingExists: true })), { kind: 'finish', steps: ['enqueue'] });
    // Already queued, or already transcribed: nothing to do.
    assert.deepEqual(intakeRecoverySteps(entry, facts({ savedExists: true, noteId: 'n1', recordingExists: true, queued: true })), { kind: 'drop', reason: 'done' });
    assert.deepEqual(intakeRecoverySteps(entry, facts({ savedExists: true, noteId: 'n1', recordingExists: true, recordingHasText: true })), { kind: 'drop', reason: 'done' });
});

test('a recording into an existing note goes back into that note', () => {
    const entry = { ...shared({ kind: 'recording', noteId: 'n7', recordingId: 'r7' }) };
    assert.deepEqual(intakeRecoverySteps(entry, facts({ noteId: 'n7' })), { kind: 'finish', steps: ['save', 'saveRecording', 'enqueue'] });
});

test('another account\'s entry, or none signed in, waits; entries handled in this process are left alone', () => {
    assert.deepEqual(intakeRecoverySteps(shared({ owner: 'u2' }), facts()), { kind: 'wait' });
    assert.deepEqual(intakeRecoverySteps(shared(), facts({ currentOwner: null })), { kind: 'wait' });
    const a = shared();
    const b = shared({ sourceUri: 'file:///files/incoming/b.wav' });
    assert.deepEqual(intakesToRecover([a, b], new Set([a.sourceUri])), [b]);
});

test('uploaded first, killed before the encrypted copy: stored and queued from the journal, once', () => {
    // The entry written before the request: the recording's id, no copy yet.
    const entry = {
        sourceUri: 'file:///data/cache/Audio/recording-1.m4a',
        kind: 'recording',
        receivedAt: 1000,
        owner: 'u1',
        recordingId: 'voice-1',
        variantId: 'original',
        micMode: 'agent',
        transcribe: true,
        duration: 600,
    };
    const [parsed] = parseIntakeJournal(JSON.stringify(withIntake([], entry)));
    assert.equal(parsed.recordingId, 'voice-1', 'the id survives the restart (the retry sends it as Idempotency-Key)');
    assert.equal(parsed.savedPath, undefined);
    assert.deepEqual(intakeRecoverySteps(parsed, facts()), { kind: 'finish', steps: ['save', 'createNote', 'saveRecording', 'enqueue'] });
    // Into the note it was recorded in, when that one exists.
    assert.deepEqual(intakeRecoverySteps({ ...parsed, noteId: 'n1' }, facts({ noteId: 'n1' })), { kind: 'finish', steps: ['save', 'saveRecording', 'enqueue'] });
    // Killed later, once the row is queued but before the entry went: nothing done twice.
    const stored = withIntake([parsed], { sourceUri: parsed.sourceUri, savedPath: 'file:///files/audio/a.m4a', noteId: 'n1' })[0];
    assert.deepEqual(intakeRecoverySteps(stored, facts({ savedExists: true, noteId: 'n1', recordingExists: true, queued: true })), { kind: 'drop', reason: 'done' });
    // Its text already came back: not queued again.
    assert.deepEqual(intakeRecoverySteps(stored, facts({ savedExists: true, noteId: 'n1', recordingExists: true, recordingHasText: true })), { kind: 'drop', reason: 'done' });
});

test('raw copies nobody names any more are swept after a day, named ones never', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 10 * day;
    const files = [
        { uri: 'file:///in/old.wav', modifiedMs: now - 2 * day },
        { uri: 'file:///in/new.wav', modifiedMs: now - 1000 },
        { uri: 'file:///in/named.wav', modifiedMs: now - 5 * day },
        { uri: 'file:///in/unknown-age.wav', modifiedMs: 0 },
    ];
    assert.deepEqual(staleIncomingFiles(files, [shared({ sourceUri: 'file:///in/named.wav' })], now, day), ['file:///in/old.wav']);
});

/** The body of `const name = async (...) => {...}` in a source file, for order checks. */
const bodyOf = (source, signature, end) => {
    const start = source.indexOf(signature);
    assert.ok(start >= 0, `${signature} not found`);
    const stop = source.indexOf(end, start);
    assert.ok(stop > start, `end of ${signature} not found`);
    return source.slice(start, stop);
};
const before = (body, first, second, why) => {
    const a = body.indexOf(first);
    const b = body.indexOf(second);
    assert.ok(a >= 0, `${first} not found`);
    assert.ok(b >= 0, `${second} not found`);
    assert.ok(a < b, why);
};

test('order in the recording flow: written down, stored, saved, queued, and only then the slow or asking steps', () => {
    const screen = read('src/screens/NoteEditScreen.tsx');
    const flow = bodyOf(screen, 'const handleRecordingFinish = async (', 'const handleInstructionRecordingFinish');
    before(flow, 'tryLockRecording(voiceId)', 'enqueuePendingTranscription(', 'locked before it is queued: the background retry never takes it from under the flow');
    before(flow, 'isIntakeInFlight(intakeKey)', 'AudioService.saveAudioFile(', 'a shared file\'s destination is written down before the slow encrypted copy');
    before(flow, 'AudioService.saveAudioFile(', "kind: 'recording', receivedAt: Date.now(), ...intakeDetails, savedPath", 'a recording is journalled with its encrypted copy');
    before(flow, 'saveVoiceRecordingLocal(userId, voiceRecording)', 'enqueuePendingTranscription(', 'queued once its row exists');
    const queued = flow.indexOf('enqueuePendingTranscription(');
    // The slow steps come after the queue. Nothing in the flow asks about the cloud.
    assert.doesNotMatch(flow, /requestPrivateAIConsent|askCloudConsent|shouldAskCloudConsentEarly/);
    for (const later of ['await writeBesideText(', 'await isDeviceOffline()', 'await transcribeRecording(protectedNote)', 'persistMeetingParts(']) {
        const at = flow.indexOf(later);
        assert.ok(at > queued, `queued before ${later}`);
    }
    // The one exception (utils/uploadBeforeEncrypt): plain cloud text goes out
    // before the encrypted copy, decided from the Cloud AI switch alone.
    const decide = bodyOf(flow, 'await decideUploadBeforeEncrypt(', 'const early =');
    assert.match(decide, /cloudAllowed: \(\) => isCloudTranscriptionAllowed\(\)/);
    before(flow, 'await decideUploadBeforeEncrypt(', 'startUploadThenSave<', 'started only once decided');
    assert.match(flow, /const early = uploadFirst \? startUploadThenSave/);
    assert.match(flow, /early \? await early\.saved : await AudioService\.saveAudioFile\(/);
    // The queue and the row learn of its answer only after the note, the row and
    // the queue entry exist.
    before(flow, 'enqueuePendingTranscription(', 'await early.transcription', 'the early answer waits for the stored recording');
    // But a new note's first text is shown the moment the server answers, not
    // after the encrypted copy, the note and the queue (minutes on a busy phone).
    assert.match(flow, /const textAtAnswer = early && showsTextAtAnswer\(\{[\s\S]*?\}\) \? whenAnswered\(early\.transcription, async \(answer\) => \{/);
    before(flow, 'const textAtAnswer = early', 'early ? await early.saved', 'the text waits for nothing that is written after the answer');
    before(flow, 'whenAnswered(early.transcription', 'await createNote(', 'not after the note is created');
    const atAnswer = bodyOf(flow, 'whenAnswered(early.transcription', ') : null;');
    assert.doesNotMatch(atAnswer, /saveVoiceRecordingLocal|enqueuePendingTranscription|removePendingTranscription|recordIntake|finishIntake/, 'the bookkeeping keeps its order');
    assert.match(atAnswer, /await applyPlainTextToVariant\(targetVariantId, noteText[,)]/);
    assert.match(flow, /if \(atAnswer\?\.inserted\) \{/, 'not put in a second time below');
    assert.match(flow, /if \(!textShownAtAnswer\) \{\s*setTrackedIsTranscribing\(true\);/, 'no "Transcribing…" again after its text is in');
    // Whichever save creates the note names it in the journal (a kill then finishes
    // into that note, not a second one).
    assert.match(flow, /if \(intakeKey && wasNewNoteCreation\) intakeAwaitingNoteRef\.current = intakeKey;/);
    assert.match(screen, /const intake = intakeAwaitingNoteRef\.current;\s*if \(intake\) \{\s*intakeAwaitingNoteRef\.current = null;\s*void recordIntake\(\{ sourceUri: intake, noteId \}\);/);
    // Sent again after a kill: the same words are not added twice.
    const retry = read('src/services/pendingTranscriptionRetry.ts');
    assert.match(retry, /const body = richContentToPlainText\(latest\.content \|\| ''\);\s*const inBody = bodyHasTranscript\(body, words\) \|\| bodyHasTranscript\(body, noteWords\);\s*return \{\s*\.\.\.\(inBody \? \{\} : \{ content: contentWithDictation/);
    // Already sent: not dropped as offline.
    assert.match(flow, /shouldTranscribe && !early && !onDeviceTranscription && !protectedNote\) \{\s*if \(await isDeviceOffline\(\)\)/);
    // Uploaded first: journalled with its id before the request goes out, so a kill
    // before the encrypted copy is finished from the journal under the same
    // Idempotency-Key (not offered back as a new recording, charged again).
    assert.match(flow, /if \(uploadFirst && intakeKey && intakeDetails\) \{\s*await recordIntake\(\{ sourceUri: intakeKey, kind: 'recording', receivedAt: Date\.now\(\), \.\.\.intakeDetails \}\);/);
    assert.match(read('src/screens/NoteEditScreen.tsx'), /recordingId: voiceId,/, 'the journal carries the id the request is sent with');
    assert.match(flow, /idempotencyKey: voiceId,/);
    before(flow, 'if (uploadFirst && intakeKey && intakeDetails)', 'const early = uploadFirst ? startUploadThenSave', 'written down before the upload starts');
    // The old order is untouched: nothing written before its encrypted copy.
    assert.equal(flow.split("kind: 'recording'").length - 1, 2, 'one early entry (upload first only) and the usual one after the copy');
    // The start-up offer leaves journalled recordings to the journal.
    const recovery = read('src/services/recordingRecovery.ts');
    assert.match(recovery, /withoutJournaledGroups\(\s*findRecoveryGroups\(/);
    before(recovery, 'withoutJournaledGroups([group], await journaledIntakeSources()', 'await ask(group, seconds)', 'checked again right before asking');
    // The journal's recovery reuses the entry's id, so the queue retries with that key.
    const intake = read('src/services/recordingIntake.ts');
    assert.match(intake, /const recordingId = entry\.recordingId \|\|/);
    assert.match(read('src/services/pendingTranscriptionRetry.ts'), /cloudOnly: true, idempotencyKey: recording\.id/);
    // The plain file goes only once both the upload and the encrypted copy are over.
    assert.match(flow, /await early\?\.settled;\s*await FileSystem\.deleteAsync\(recording\.uri/);
    before(flow, 'enqueuePendingTranscription(', 'finishIntake(intakeKey)', 'the journal entry goes only once the queue has it');
    // Not to be transcribed after all ("To text" off): taken out of the queue again.
    // Kept for later (offline, or cloud AI off with no model on the phone) it stays.
    assert.match(flow, /const keptForLater = skippedOffline \|\| skippedCloudOff;/);
    assert.match(flow, /!shouldTranscribe && !keptForLater\) \{[\s\S]{0,200}removePendingTranscription\(userId, currentNoteId, voiceId\)/);
    // The person decides about the model with no service running.
    assert.match(flow, /ON_DEVICE_MODEL_REQUIRED\) \{[\s\S]{0,200}endKeepAlive\(\);\s*void promptOnDeviceModelRequired\(true\)/);
    // A run given up for the person is not a failure and is picked up again.
    assert.match(flow, /yieldWhen: personLeftNote/);
    assert.match(flow, /if \(yieldedToUser\) void requestPendingTranscriptionRetry/);
});

test('order on "Share": the file is moved and written down before its length is read or the note opens', () => {
    const intake = read('src/services/shareIntake.ts');
    before(intake, 'takeInSharedAudio(payload.path', 'readAudioDuration(audioPath)', 'registered before the first slow step');
    before(intake, 'takeInSharedAudio(payload.path', "StackActions.push('NoteEdit'", 'registered before the note screen opens');
    const service = read('src/services/recordingIntake.ts');
    const take = bodyOf(service, 'export const takeInSharedAudio', 'const exists =');
    before(take, 'FileSystem.moveAsync', 'await recordIntake(', 'moved out of the cache, then journalled under its new path');
});

test('a note is never deleted as empty while its recordings are in the database', () => {
    const screen = read('src/screens/NoteEditScreen.tsx');
    const save = bodyOf(screen, 'const saveNote = useCallback(async', 'const handleBack');
    before(save, 'noteHasVoiceRecordings(userId, noteId)', 'await deleteNote(noteId, holdsOnlyWhatIsOpen)', 'saveNote asks the database before deleting');
    const notes = read('src/hooks/useNotes.ts');
    const write = bodyOf(notes, 'const writeNoteNow = async', 'const nextPrivacy');
    before(write, 'noteHasVoiceRecordings(userId, id)', 'await deleteNoteNow(id)', 'the write queue asks the database before deleting');
    const back = bodyOf(screen, 'const handleBack = async', 'const handleDelete = async');
    before(back, 'noteHasVoiceRecordings(userId, localNoteId)', 'shouldAutoCleanEmptyNote(', 'Back asks the database before cleaning an empty draft');
});

test('storing a file is tried once at a start: one that failed or killed the app is not tried at every launch', () => {
    assert.equal(MAX_RECOVERY_SAVE_ATTEMPTS, 1);
    // The count survives the restart (it is written before the attempt starts).
    const [parsed] = parseIntakeJournal(JSON.stringify(withIntake([shared()], { sourceUri: shared().sourceUri, saveAttempts: 1 })));
    assert.equal(parsed.saveAttempts, 1);
    assert.equal(parseIntakeJournal(JSON.stringify([{ ...shared(), saveAttempts: 'x' }]))[0].saveAttempts, undefined);
    assert.equal(parseIntakeJournal(JSON.stringify([{ ...shared(), saveAttempts: -2 }]))[0].saveAttempts, undefined);
    // Not stored after that attempt: the entry goes (a recording is offered back at start).
    assert.deepEqual(intakeRecoverySteps(parsed, facts()), { kind: 'drop', reason: 'failed' });
    // An old journal without the count: tried once.
    assert.deepEqual(intakeRecoverySteps(shared(), facts()).steps[0], 'save');
    // Stored after all (the copy is there): the rest is finished, the count does not matter.
    const stored = { ...parsed, savedPath: 'file:///files/audio/a.wav' };
    assert.deepEqual(intakeRecoverySteps(stored, facts({ savedExists: true })), { kind: 'finish', steps: ['createNote', 'saveRecording', 'enqueue'] });
    // The source gone: lost, as before.
    assert.deepEqual(intakeRecoverySteps(parsed, facts({ sourceExists: false })), { kind: 'drop', reason: 'lost' });
});

test('recovery: the attempt is counted before the slow save; a file too large is given up in words, never retried', () => {
    const service = read('src/services/recordingIntake.ts');
    const recover = bodyOf(service, 'const recoverOne = async', 'const markTooLongForCloud');
    before(recover, 'saveAttempts: (entry.saveAttempts ?? 0) + 1', 'AudioService.saveAudioFile(', 'counted before the save starts');
    before(recover, 'queuedNow = true;', 'await markTooLongForCloud(', 'a recording too long for the cloud says so once it is queued');
    const loop = bodyOf(service, 'export const recoverInterruptedIntakes', 'let recoveredFor');
    assert.match(loop, /isAudioTooLarge\(error\)[\s\S]*giveUpTooLarge\(entry, error\)/);
    const share = read('src/services/shareIntake.ts');
    before(share, 'takeInSharedAudio(payload.path', 'checkAudioSize(', 'journalled, then checked');
    before(share, 'checkAudioSize(', 'holdSharedAudioKeepAlive(audioPath)', 'refused before the keep-alive starts');
    before(share, 'checkAudioSize(', "StackActions.push('NoteEdit'", 'refused before the note screen opens');
});
