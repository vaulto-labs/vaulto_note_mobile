/**
 * A recording stored for a note the editor created first (a
 * shared file with a title typed while its copy was encrypted) becomes the
 * note's own audio, which is what the sync uploads; a note with audio of its
 * own (here or on the server) keeps it. Notes already left without the path get
 * their latest recording back, and nothing the person deleted returns.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { linkRecordingAsNoteAudio, noteAudioAfterRecordingDeleted, noteAudioSlotFree, repairsForUnlinkedAudio } = require('../.test-build/noteAudioLink/noteAudioLink');

const rec = { filePath: 'file:///data/audio/a.enc', duration: 11 };

test('a note the editor created without audio takes the recording as its audio', () => {
    assert.deepEqual(linkRecordingAsNoteAudio({ audio_file_path: null }, rec), { audio_file_path: rec.filePath, audio_duration: 11 });
    assert.deepEqual(linkRecordingAsNoteAudio({ audio_file_path: '' , audio_remote: 0 }, rec), { audio_file_path: rec.filePath, audio_duration: 11 });
    assert.deepEqual(linkRecordingAsNoteAudio({}, { filePath: rec.filePath, duration: NaN }), { audio_file_path: rec.filePath, audio_duration: 0 });
});

test('a note with audio of its own keeps it: a second recording only adds a row', () => {
    assert.equal(linkRecordingAsNoteAudio({ audio_file_path: 'file:///data/audio/first.enc' }, rec), null);
    // Created by the recording itself: the same path, nothing to change.
    assert.equal(linkRecordingAsNoteAudio({ audio_file_path: rec.filePath }, rec), null);
});

test('audio on the server still to download is not replaced by a new recording', () => {
    assert.equal(linkRecordingAsNoteAudio({ audio_file_path: '', audio_remote: 1 }, rec), null);
    assert.equal(noteAudioSlotFree({ audio_remote: true }), false);
});

test('deleted notes, missing notes and empty paths are left alone', () => {
    assert.equal(linkRecordingAsNoteAudio(null, rec), null);
    assert.equal(linkRecordingAsNoteAudio({ deleted: 1 }, rec), null);
    assert.equal(linkRecordingAsNoteAudio({ pending_server_delete: true }, rec), null);
    assert.equal(linkRecordingAsNoteAudio({}, { filePath: '  ', duration: 3 }), null);
});

test('repair: the latest recording still on the phone, one per note', () => {
    const rows = [
        { note_id: 'n1', file_path: 'p/old', duration: 5, created_at: '2026-12-20T10:00:00.000Z' },
        { note_id: 'n1', file_path: 'p/new', duration: 11, created_at: '2026-12-21T10:00:00.000Z' },
        { note_id: 'n1', file_path: 'p/gone', duration: 7, created_at: '2026-12-22T10:00:00.000Z' },
        { note_id: 'n2', file_path: 'p/missing', duration: 3, created_at: '2026-12-21T10:00:00.000Z' },
        { note_id: 'n3', file_path: null, duration: 3, created_at: '2026-12-21T10:00:00.000Z' },
        { note_id: 'n4', file_path: 'p/only', duration: null, created_at: null },
    ];
    const onDisk = new Set(['p/old', 'p/new', 'p/only']);
    const repairs = repairsForUnlinkedAudio(rows, (path) => onDisk.has(path));
    assert.deepEqual(repairs.sort((a, b) => a.noteId.localeCompare(b.noteId)), [
        { noteId: 'n1', audio_file_path: 'p/new', audio_duration: 11 },
        { noteId: 'n4', audio_file_path: 'p/only', audio_duration: 0 },
    ]);
});

test('repair: nothing to do without rows', () => {
    assert.deepEqual(repairsForUnlinkedAudio([], () => true), []);
});

test('deleting the note\'s own recording makes the latest one left its audio, so the deleted one is not downloaded back', () => {
    const note = { audio_file_path: 'file:///data/audio/a.enc', audio_remote: 1 };
    const left = [
        { file_path: 'file:///data/audio/b.enc', duration: 4, created_at: '2026-12-01T10:00:00Z' },
        { file_path: 'file:///data/audio/c.enc', duration: 7, created_at: '2026-12-02T10:00:00Z' },
    ];
    // The path the list hands over may lack the file:// prefix.
    assert.deepEqual(noteAudioAfterRecordingDeleted(note, '/data/audio/a.enc', left), {
        has_audio: true, audio_file_path: 'file:///data/audio/c.enc', audio_duration: 7,
    });
    // Never the deleted path itself, whatever the list still holds.
    assert.deepEqual(
        noteAudioAfterRecordingDeleted(note, note.audio_file_path, [{ file_path: note.audio_file_path, duration: 3 }]),
        { has_audio: false, audio_file_path: '', audio_duration: 0 },
    );
});

test('deleting the note\'s own recording with no other file left clears the note audio', () => {
    const note = { audio_file_path: 'file:///data/audio/a.enc', audio_remote: 1 };
    assert.deepEqual(noteAudioAfterRecordingDeleted(note, note.audio_file_path, []), {
        has_audio: false, audio_file_path: '', audio_duration: 0,
    });
});

test('deleting another recording keeps the note audio as it is', () => {
    const left = [{ file_path: 'file:///data/audio/a.enc', duration: 4 }];
    assert.equal(noteAudioAfterRecordingDeleted({ audio_file_path: 'file:///data/audio/a.enc', audio_remote: 1 }, 'file:///data/audio/b.enc', left), null);
    // Audio still to download from the server is not replaced either.
    assert.equal(noteAudioAfterRecordingDeleted({ audio_file_path: '', audio_remote: 1 }, 'file:///data/audio/b.enc', left), null);
    assert.equal(noteAudioAfterRecordingDeleted(null, 'file:///data/audio/b.enc', left), null);
    assert.equal(noteAudioAfterRecordingDeleted({ deleted: 1, audio_file_path: 'file:///data/audio/b.enc' }, 'file:///data/audio/b.enc', left), null);
});

test('a note without audio of its own takes the latest recording left', () => {
    const left = [{ file_path: 'file:///data/audio/a.enc', duration: NaN }];
    assert.deepEqual(noteAudioAfterRecordingDeleted({ audio_file_path: null, audio_remote: 0 }, 'file:///data/audio/b.enc', left), {
        has_audio: true, audio_file_path: 'file:///data/audio/a.enc', audio_duration: 0,
    });
});

test('deleting the last recording made here keeps audio synced from another phone (it has no row)', () => {
    const synced = { audio_file_path: 'file:///data/audio/downloaded.enc', audio_remote: 1 };
    assert.equal(noteAudioAfterRecordingDeleted(synced, 'file:///data/audio/b.enc', []), null);
    assert.equal(noteAudioAfterRecordingDeleted({ audio_file_path: '', audio_remote: 1 }, 'file:///data/audio/b.enc', []), null);
    assert.deepEqual(noteAudioAfterRecordingDeleted({ audio_file_path: '', audio_remote: 0 }, 'file:///data/audio/b.enc', []), {
        has_audio: false, audio_file_path: '', audio_duration: 0,
    });
});
