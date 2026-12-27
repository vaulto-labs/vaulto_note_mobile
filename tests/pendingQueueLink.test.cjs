const test = require('node:test');
const assert = require('node:assert/strict');
const { restoredRecordingIds, remapQueueForRestore, parsePendingQueue } = require('../.test-build/pendingRetry/pendingQueueLink.js');
const { backgroundMayWriteNote } = require('../.test-build/pendingRetry/pendingRetryPlan.js');

let counter = 0;
const newId = () => `new-${++counter}`;

test('restored recordings keep the ids the trash kept (same Idempotency-Key, no second charge)', async () => {
    counter = 0;
    assert.deepEqual(await restoredRecordingIds([{ id: 'r1' }, { id: 'r2' }], newId), ['r1', 'r2']);
});

test('recordings from an older trash entry (no ids), or a repeated id, get new ids', async () => {
    counter = 0;
    assert.deepEqual(await restoredRecordingIds([{}, { id: 'r1' }, { id: 'r1' }, { id: '' }], newId), ['new-1', 'r1', 'new-2', 'new-3']);
});

test('a recording waiting for text in a trashed note waits in the restored note', () => {
    const queue = [
        { noteId: 'old', recordingId: 'r1', variantId: 'original', failure: 'offline' },
        { noteId: 'other', recordingId: 'x', variantId: 'original' },
    ];
    const next = remapQueueForRestore(queue, {
        oldNoteId: 'old', newNoteId: 'new',
        trashed: [{ id: 'r1', hasText: false }, { id: 'r2', hasText: true }],
        restoredIds: ['r1', 'r2'],
    });
    assert.deepEqual(next, [
        { noteId: 'new', recordingId: 'r1', variantId: 'original', failure: 'offline' },
        { noteId: 'other', recordingId: 'x', variantId: 'original' },
    ]);
});

test('a transcript already received and kept for the trashed note survives the restore', () => {
    const queue = [{ noteId: 'old', recordingId: 'r1', variantId: 'original', failure: 'awaitingNote', transcript: 'cipher' }];
    const next = remapQueueForRestore(queue, {
        oldNoteId: 'old', newNoteId: 'new', trashed: [{ id: 'r1', hasText: false }], restoredIds: ['r1'],
    });
    assert.deepEqual(next, [{ noteId: 'new', recordingId: 'r1', variantId: 'original', failure: 'awaitingNote', transcript: 'cipher' }]);
});

test('a recording that got a new id on restore takes its entry along', () => {
    const queue = [{ noteId: 'old', recordingId: 'r1', variantId: 'original' }];
    const next = remapQueueForRestore(queue, {
        oldNoteId: 'old', newNoteId: 'new', trashed: [{ id: 'r1', hasText: false }], restoredIds: ['fresh'],
    });
    assert.deepEqual(next, [{ noteId: 'new', recordingId: 'fresh', variantId: 'original' }]);
});

test('an older trash entry (no recording ids): one entry and one recording without text are matched', () => {
    const queue = [{ noteId: 'old', recordingId: 'gone', variantId: 'original', transcript: 'cipher', failure: 'awaitingNote' }];
    const next = remapQueueForRestore(queue, {
        oldNoteId: 'old', newNoteId: 'new',
        trashed: [{ hasText: true }, { hasText: false }],
        restoredIds: ['n1', 'n2'],
    });
    assert.deepEqual(next, [{ noteId: 'new', recordingId: 'n2', variantId: 'original', transcript: 'cipher', failure: 'awaitingNote' }]);
});

test('an older trash entry with doubt is left as it was: never dropped', () => {
    const queue = [
        { noteId: 'old', recordingId: 'a', variantId: 'original' },
        { noteId: 'old', recordingId: 'b', variantId: 'original' },
    ];
    assert.equal(remapQueueForRestore(queue, {
        oldNoteId: 'old', newNoteId: 'new', trashed: [{ hasText: false }, { hasText: false }], restoredIds: ['n1', 'n2'],
    }), null);
    assert.equal(remapQueueForRestore([], {
        oldNoteId: 'old', newNoteId: 'new', trashed: [{ id: 'r1', hasText: false }], restoredIds: ['r1'],
    }), null);
});

test('a duplicate after the move keeps the entry with the kept transcript', () => {
    const queue = [
        { noteId: 'new', recordingId: 'r1', variantId: 'original' },
        { noteId: 'old', recordingId: 'r1', variantId: 'original', transcript: 'cipher' },
    ];
    const next = remapQueueForRestore(queue, {
        oldNoteId: 'old', newNoteId: 'new', trashed: [{ id: 'r1', hasText: false }], restoredIds: ['r1'],
    });
    assert.deepEqual(next, [{ noteId: 'new', recordingId: 'r1', variantId: 'original', transcript: 'cipher' }]);
});

test('an entry whose note is in the trash (deleted, or gone) is never sent by the background', async () => {
    assert.equal(await backgroundMayWriteNote({ deleted: true, content: 'text' }, 'cloud'), false);
    assert.equal(await backgroundMayWriteNote({ deleted: true, content: 'text' }, 'device'), false);
    assert.equal(await backgroundMayWriteNote(null, 'cloud'), false);
});

test('stored queue: a readable list is read as it is', () => {
    const items = [{ noteId: 'n', recordingId: 'r', variantId: 'original' }];
    assert.deepEqual(parsePendingQueue(JSON.stringify(items)), { items, damaged: false });
    assert.deepEqual(parsePendingQueue(null), { items: [], damaged: false });
    assert.deepEqual(parsePendingQueue(''), { items: [], damaged: false });
});

test('stored queue: damaged JSON never throws, and complete entries are recovered', () => {
    const good = { noteId: 'n1', recordingId: 'r1', variantId: 'original', transcript: 'a}b"c\\"{' };
    const raw = `[${JSON.stringify(good)},{"noteId":"n2","recordingId":"r`;
    assert.deepEqual(parsePendingQueue(raw), { items: [good], damaged: true });
    assert.deepEqual(parsePendingQueue('garbage'), { items: [], damaged: true });
    assert.deepEqual(parsePendingQueue('{"noteId":"n"}'), { items: [], damaged: true });
});
