const test = require('node:test');
const assert = require('node:assert');
const {
    pickPlayableRecording,
    noteAudioRecordingId,
} = require('../.test-build/playableRecording/playableRecording.js');

const rec = (id, created_at, overrides = {}) => ({
    id,
    note_id: 'n1',
    file_path: `/data/audio/${id}.m4a`,
    duration: 5,
    created_at,
    ...overrides,
});

test('the newest local recording is played, not the note audio', () => {
    const older = rec('a', '2026-12-01T10:00:00.000Z');
    const newer = rec('b', '2026-12-02T10:00:00.000Z');
    const picked = pickPlayableRecording([older, newer], {
        id: 'n1', audio_file_path: '/data/audio/a.m4a', audio_duration: 5,
    });
    assert.strictEqual(picked, newer);
});

test('a note synced from another device plays its downloaded audio', () => {
    const picked = pickPlayableRecording([], {
        id: 'n1',
        audio_file_path: 'file:///data/audio/audio_1.wav',
        audio_duration: 11,
        created_at: '2026-12-21T09:00:00.000Z',
    });
    assert.deepStrictEqual(picked, {
        id: noteAudioRecordingId('n1'),
        file_path: 'file:///data/audio/audio_1.wav',
        duration: 11,
        created_at: '2026-12-21T09:00:00.000Z',
    });
});

test('no recording when the note has no audio file (not yet downloaded or deleted)', () => {
    assert.strictEqual(pickPlayableRecording([], { id: 'n1', audio_file_path: '' }), null);
    assert.strictEqual(pickPlayableRecording([], { id: 'n1', audio_file_path: '   ' }), null);
    assert.strictEqual(pickPlayableRecording([], { id: 'n1', audio_file_path: null }), null);
    assert.strictEqual(pickPlayableRecording([], { id: 'n1' }), null);
    assert.strictEqual(pickPlayableRecording([], null), null);
    assert.strictEqual(pickPlayableRecording([], undefined), null);
});

test('an unknown or invalid duration reads 0, never NaN', () => {
    for (const audio_duration of [null, undefined, 0, -3, Number.NaN]) {
        const picked = pickPlayableRecording([], { id: 'n1', audio_file_path: '/a.m4a', audio_duration });
        assert.strictEqual(picked.duration, 0);
        assert.strictEqual(picked.created_at, '');
    }
});

test('the note audio id never looks like a voice_recordings row of the note', () => {
    assert.notStrictEqual(noteAudioRecordingId('n1'), 'n1');
    assert.match(noteAudioRecordingId('n1'), /^note-audio:/);
});
