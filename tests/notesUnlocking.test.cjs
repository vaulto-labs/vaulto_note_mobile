const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldHoldNotesList, NOTES_UNLOCK_WAIT_MS } = require('../.test-build/homeStatus/notesUnlocking.js');

// Cold start of an encrypted account: notes read, key still being restored.
const restoring = {
    hasUser: true,
    hydrated: true,
    lockedCount: 7,
    keyAvailable: false,
    encryptionStatus: 'loading',
    timedOut: false,
    settled: false,
};

test('waits instead of a partial list while the key is restored', () => {
    assert.equal(shouldHoldNotesList(restoring), true);
});

test('waits before the first read of local notes', () => {
    assert.equal(shouldHoldNotesList({ ...restoring, hydrated: false, lockedCount: 0, encryptionStatus: 'ready' }), true);
});

test('shows the list when nothing is locked', () => {
    assert.equal(shouldHoldNotesList({ ...restoring, lockedCount: 0 }), false);
});

test('keeps waiting while notes read before the key are read again', () => {
    // The splash waits for encryption, so the home screen mounts with the key
    // already set and the old read still locked (APK check 2026-12-19, D1).
    assert.equal(shouldHoldNotesList({ ...restoring, keyAvailable: true, encryptionStatus: 'ready' }), true);
    // Read again with the key: nothing locked, the full list shows.
    assert.equal(shouldHoldNotesList({ ...restoring, keyAvailable: true, encryptionStatus: 'ready', lockedCount: 0 }), false);
});

test('a key that is missing for real shows the readable notes, as before', () => {
    assert.equal(shouldHoldNotesList({ ...restoring, encryptionStatus: 'locked' }), false);
    assert.equal(shouldHoldNotesList({ ...restoring, encryptionStatus: 'ready' }), false);
    assert.equal(shouldHoldNotesList({ ...restoring, encryptionStatus: 'uninitialized' }), false);
});

test('never waits forever', () => {
    assert.ok(NOTES_UNLOCK_WAIT_MS > 0 && NOTES_UNLOCK_WAIT_MS <= 30_000);
    assert.equal(shouldHoldNotesList({ ...restoring, timedOut: true }), false);
    assert.equal(shouldHoldNotesList({ ...restoring, hydrated: false, timedOut: true }), false);
});

test('a list once shown in full is not hidden again', () => {
    assert.equal(shouldHoldNotesList({ ...restoring, settled: true }), false);
});

test('no user, no wait', () => {
    assert.equal(shouldHoldNotesList({ ...restoring, hasUser: false, hydrated: false }), false);
});
