const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shouldAskCloudConsentEarly, requestMayAskConsent } = require('../.test-build/consentRefusal/utils/earlyCloudConsent.js');

const facts = (patch = {}) => ({ transcribe: true, meeting: false, protectedNote: false, ...patch });
const checks = (patch = {}, calls = []) => {
    const answer = (name, value) => async () => { calls.push(name); if (value instanceof Error) throw value; return value; };
    return {
        onDevice: answer('onDevice', patch.onDevice ?? false),
        cloudConsent: answer('cloudConsent', patch.cloudConsent ?? false),
        privateQuestion: answer('privateQuestion', patch.privateQuestion ?? false),
        offline: answer('offline', patch.offline ?? false),
    };
};

test('a guest sharing a file with no cloud consent yet is asked at once', async () => {
    const calls = [];
    assert.equal(await shouldAskCloudConsentEarly(facts(), checks({}, calls)), true);
    assert.deepEqual(calls, ['onDevice', 'cloudConsent', 'privateQuestion', 'offline']);
});

test('nothing to ask, or a question that keeps its old place: not asked early', async () => {
    assert.equal(await shouldAskCloudConsentEarly(facts(), checks({ cloudConsent: true })), false, 'already allowed');
    assert.equal(await shouldAskCloudConsentEarly(facts(), checks({ onDevice: true })), false, 'the phone transcribes');
    assert.equal(await shouldAskCloudConsentEarly(facts(), checks({ privateQuestion: true })), false, 'private note');
    assert.equal(await shouldAskCloudConsentEarly(facts(), checks({ offline: true })), false, 'offline: queued for later');
    for (const patch of [{ transcribe: false }, { meeting: true }, { protectedNote: true }]) {
        const calls = [];
        assert.equal(await shouldAskCloudConsentEarly(facts(patch), checks({}, calls)), false, JSON.stringify(patch));
        assert.deepEqual(calls, [], 'no check runs (a protected note would show its own refusal)');
    }
    assert.equal(await shouldAskCloudConsentEarly(facts(), checks({ cloudConsent: new Error('storage') })), false, 'a failed check keeps the old order');
});

test('a "no" given early is not asked again by the request', () => {
    assert.equal(requestMayAskConsent('refused'), false);
    assert.equal(requestMayAskConsent('granted'), true);
    assert.equal(requestMayAskConsent('unknown'), true, 'could not ask: the request asks, as before');
    assert.equal(requestMayAskConsent(null), true, 'not asked early: as before');
});

const root = path.resolve(__dirname, '..');
const screen = fs.readFileSync(path.join(root, 'src/screens/NoteEditScreen.tsx'), 'utf8');
const flowStart = screen.indexOf('const handleRecordingFinish = async (');
const flow = screen.slice(flowStart, screen.indexOf('\n    };\n', flowStart));
const at = (needle) => {
    const index = flow.indexOf(needle);
    assert.ok(index >= 0, `${needle} not found in the recording flow`);
    return index;
};

test('order: the consent question comes before the slow preparation, not after it', () => {
    const asked = at('await askCloudConsentForTranscription()');
    assert.ok(at('await shouldAskCloudConsentEarly(') < asked);
    // Everything slow or written comes after the answer: the encrypted copy (both
    // orders), the upload-first decision that the answer unlocks, the note and its row.
    for (const later of [
        'await decideUploadBeforeEncrypt(',
        'startUploadThenSave<',
        'await AudioService.saveAudioFile(',
        'await createNote(',
        'saveVoiceRecordingLocal(userId, voiceRecording)',
        'enqueuePendingTranscription(',
        'transcribeAudio(recording.uri',
    ]) {
        assert.ok(at(later) > asked, `asked before ${later}`);
    }
    // The shared file stays in the intake journal while the person decides.
    assert.ok(at('isIntakeInFlight(intakeKey)') < asked);
    // The early check never shows the private-note dialog itself.
    const decide = flow.slice(at('await shouldAskCloudConsentEarly('), asked);
    assert.match(decide, /requestPrivateAIConsent\(false\)/);
    assert.doesNotMatch(decide, /requestPrivateAIConsent\(\)/);
    // A "no" reaches the request: it asks nothing more (phone model or the refusal's choices).
    assert.match(flow, /allowConsentPrompt: requestMayAskConsent\(earlyConsent\)/);
});
