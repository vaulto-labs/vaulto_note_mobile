const test = require('node:test');
const assert = require('node:assert');
const f = require('../.test-build/transfer/noteTransferFormat.js');

test('file names are safe and unique', () => {
    const used = new Set();
    assert.strictEqual(f.safeFileName('Plan: Q4 / budget?', used), 'Plan Q4 budget.md');
    assert.strictEqual(f.safeFileName('Plan: Q4 / budget?', used), 'Plan Q4 budget (2).md');
    assert.strictEqual(f.safeFileName('', used), 'note.md');
});

test('markdown export round-trips through import', () => {
    const file = f.noteToMarkdownFile('Покупки', '- [ ] молоко\n- [x] хлеб #дом', '2026-10-02T10:00:00Z');
    assert.deepStrictEqual(f.parseTextNote(file, 'Покупки.md'), { title: 'Покупки', content: '- [ ] молоко\n- [x] хлеб #дом' });
});

test('plain text has no title; a named markdown file keeps its name', () => {
    assert.deepStrictEqual(f.parseTextNote('Just a line\nsecond', 'a.txt'), { title: '', content: 'Just a line\nsecond' });
    assert.deepStrictEqual(f.parseTextNote('Body text', 'Ideas.md'), { title: 'Ideas', content: 'Body text' });
    assert.strictEqual(f.parseTextNote('   \n', 'x.md'), null);
});

test('Google Keep notes: text, checklists, labels; trashed and foreign JSON skipped', () => {
    assert.deepStrictEqual(
        f.parseKeepNote(JSON.stringify({ title: 'Trip', textContent: 'Pack bags', labels: [{ name: 'Travel plans' }] })),
        { title: 'Trip', content: 'Pack bags\n\n#Travel_plans' },
    );
    assert.deepStrictEqual(
        f.parseKeepNote(JSON.stringify({ title: '', listContent: [{ text: 'milk', isChecked: false }, { text: 'eggs', isChecked: true }] })),
        { title: '', content: '- [ ] milk\n- [x] eggs' },
    );
    assert.strictEqual(f.parseKeepNote(JSON.stringify({ title: 'x', textContent: 'y', isTrashed: true })), null);
    assert.strictEqual(f.parseKeepNote(JSON.stringify({ foo: 1 })), null);
    assert.strictEqual(f.parseKeepNote('not json'), null);
});

test('export summary counts what goes in the ZIP and what is skipped', () => {
    const hasText = (note) => !!note.text;
    const s = f.summarizeExport([
        { text: 'a', has_audio: true },
        { text: 'b', improvements: [{ deleted: false }] },
        { text: 'c', improvements: [{ deleted: true }] },
        { text: 'secret', is_protected: true },
        { text: '', locked: true },
        { text: 'gone', deleted: true },
        { text: 'undo', pending_delete: true },
        { text: '' },
    ], hasText);
    assert.deepStrictEqual(s, {
        exportable: 3, skippedProtected: 1, skippedLocked: 1, withAudio: 1, withOtherVersions: 1,
        drawings: 0, voiceOnly: 0, skippedNoContent: 1,
    });
});

test('all notes protected: nothing exportable, and the reason is counted (not "no notes")', () => {
    const s = f.summarizeExport([{ text: 'x', is_protected: true }, { text: 'y', is_protected: true }], (n) => !!n.text);
    assert.strictEqual(s.exportable, 0);
    assert.strictEqual(s.skippedProtected, 2);
    assert.strictEqual(f.exportChoice(s, 0).nothing, 'unreadable');
});

// Exploratory QA 2026-12-17 (P3): only voice notes without text, or only
// drawings, were reported as "There are no notes to export."
const content = {
    hasText: (n) => !!n.text,
    drawings: (n) => n.drawings || 0,
    hasRecording: (n) => !!n.rec,
};

test('voice notes without text are counted and offered as recordings, not "no notes"', () => {
    const s = f.summarizeExport([{ text: '', has_audio: true, rec: true }, { text: '', has_audio: true, rec: true }], content);
    assert.strictEqual(s.exportable, 0);
    assert.strictEqual(s.voiceOnly, 2);
    assert.deepStrictEqual(f.exportChoice(s, 2), { plain: false, withAudio: true, nothing: null });
});

test('a voice note whose recording is not on this device is skipped with a reason', () => {
    const s = f.summarizeExport([{ text: '', has_audio: true, rec: false }], content);
    assert.strictEqual(s.voiceOnly, 0);
    assert.strictEqual(s.skippedNoContent, 1);
    assert.deepStrictEqual(f.exportChoice(s, 0), { plain: false, withAudio: false, nothing: 'noContent' });
});

test('has_audio stands for a recording when the caller does not know the files', () => {
    const s = f.summarizeExport([{ text: '', has_audio: true }, { text: '' }], (n) => !!n.text);
    assert.strictEqual(s.voiceOnly, 1);
    assert.strictEqual(s.skippedNoContent, 1);
});

test('drawings are exported as pictures, a drawing-only note too', () => {
    const s = f.summarizeExport([
        { text: '', drawings: 2 },
        { text: 'with sketch', drawings: 1 },
        { text: '', drawings: 1, is_protected: true },
    ], content);
    assert.strictEqual(s.exportable, 1);
    assert.strictEqual(s.drawings, 3);
    assert.strictEqual(s.skippedNoContent, 0);
    assert.strictEqual(s.skippedProtected, 1);
    assert.deepStrictEqual(f.exportChoice(s, 0), { plain: true, withAudio: false, nothing: null });
});

test('"no notes" only when there are none', () => {
    assert.strictEqual(f.exportChoice(f.summarizeExport([], content), 0).nothing, 'empty');
    assert.strictEqual(f.exportChoice(f.summarizeExport([{ text: 'x', deleted: true }], content), 0).nothing, 'empty');
    assert.strictEqual(f.exportChoice(f.summarizeExport([{ text: '' }], content), 0).nothing, 'noContent');
    // A protected note plus an empty one: the empty one is the reason to explain too.
    assert.strictEqual(f.exportChoice(f.summarizeExport([{ text: 'x', is_protected: true }, { text: '' }], content), 0).nothing, 'noContent');
    const mixed = f.summarizeExport([{ text: 'a' }, { text: '', rec: true }], content);
    assert.deepStrictEqual(f.exportChoice(mixed, 1), { plain: true, withAudio: true, nothing: null });
});

test('audio file names: title and local date, safe characters, fallback', () => {
    const noon = new Date(2026, 11, 17, 12, 0, 0).toISOString();
    assert.strictEqual(f.audioFileBaseName('Standup: Q4 / plan?', noon), 'Standup Q4 plan 2026-12-17');
    assert.strictEqual(f.audioFileBaseName('Встреча с Анной', noon), 'Встреча с Анной 2026-12-17');
    assert.strictEqual(f.audioFileBaseName('  ...  ', noon), 'Vaulto recording 2026-12-17');
    assert.strictEqual(f.audioFileBaseName('Idea', undefined), 'Idea');
    assert.strictEqual(f.audioFileBaseName('Idea', 'not a date'), 'Idea');
    assert.ok(f.audioFileBaseName('x'.repeat(200), noon).length <= 60 + 11);
    assert.ok(!/[\\/:*?"<>|]/.test(f.audioFileBaseName('a\\b/c:d*e?f"g<h>i|j', noon)));
});

test('a note\'s recordings: own first, then added ones oldest first, no duplicates', () => {
    const files = f.pickNoteAudioFiles({
        mainPath: 'file:///data/audio/a.m4a',
        recordings: [
            { file_path: '/data/audio/c.m4a', created_at: '2026-12-17T10:05:00Z' },
            { file_path: '/data/audio/b.ogg', created_at: '2026-12-17T10:01:00Z' },
            { file_path: '/data//audio/a.m4a', created_at: '2026-12-17T10:00:00Z' },
        ],
        embeddedPaths: ['/data/audio/c.m4a', 'data/audio/d.m4a', null, ''],
    });
    assert.deepStrictEqual(files, ['file:///data/audio/a.m4a', '/data/audio/b.ogg', '/data/audio/c.m4a', 'data/audio/d.m4a']);
    assert.deepStrictEqual(f.pickNoteAudioFiles({}), []);
    assert.deepStrictEqual(f.pickNoteAudioFiles({ embeddedPaths: ['/x.m4a'] }), ['/x.m4a']);
});

test('audio entry names: single, numbered parts, unique across notes', () => {
    assert.deepStrictEqual(f.audioEntryNames('Call 2026-12-17', ['m4a']), ['Call 2026-12-17.m4a']);
    const used = new Set();
    assert.deepStrictEqual(f.audioEntryNames('Call', ['m4a', '.OGG'], used), ['Call - 1.m4a', 'Call - 2.ogg']);
    assert.deepStrictEqual(f.audioEntryNames('Call', ['m4a'], used), ['Call.m4a']);
    assert.deepStrictEqual(f.audioEntryNames('call', ['m4a'], used), ['call (2).m4a']);
});

test('audio size estimate from stored size and its label', () => {
    assert.strictEqual(f.estimatedAudioBytes(8_000_000), 3_000_000);
    assert.strictEqual(f.estimatedAudioBytes(0), 0);
    assert.strictEqual(f.formatApproxSize(500_000), '<1 MB');
    assert.strictEqual(f.formatApproxSize(12 * 1024 * 1024), '12 MB');
    assert.strictEqual(f.formatApproxSize(1.4 * 1024 * 1024 * 1024), '1.4 GB');
});

test('exported text never carries a device path: recordings link to their archive entry, others are left out', () => {
    const md = 'Call notes\n\n![audio](file:///data/user/0/com.vaultonotemobile/files/rec%201.m4a)\n\n![audio](/data/user/0/com.vaultonotemobile/files/other.m4a)\n![processing](x)\n\nend';
    // Without recordings (or a recording that is not on this device): no card, no path.
    const plain = f.rewriteExportAudioLinks(md);
    assert.strictEqual(plain, 'Call notes\n\nend');
    assert.ok(!/\/data\/|file:/.test(plain));
    // With the recording in the ZIP: a relative link to it, whatever spelling the text stored.
    const linked = f.rewriteExportAudioLinks(md, [{ path: '/data/user/0/com.vaultonotemobile/files/rec 1.m4a', entry: 'recordings/Call (2).m4a' }]);
    assert.strictEqual(linked, 'Call notes\n\n![audio](recordings/Call%20%282%29.m4a)\n\nend');
    // A card inside a line keeps the line's text; text without cards is untouched (blank lines too).
    assert.strictEqual(f.rewriteExportAudioLinks('Listen ![audio](/data/a.m4a) here'), 'Listen  here');
    assert.strictEqual(f.rewriteExportAudioLinks('a\n\n\nb'), 'a\n\n\nb');
    assert.strictEqual(f.rewriteExportAudioLinks(''), '');
    // A shared file keeps its own name, brackets included: the whole path goes, nothing is left behind.
    const shared = 'Voice\n\n![audio](file:///data/user/0/com.vaultonotemobile/files/incoming/WhatsApp Audio (1).opus)\n\nend';
    assert.strictEqual(f.rewriteExportAudioLinks(shared), 'Voice\n\nend');
    assert.strictEqual(
        f.rewriteExportAudioLinks(shared, [{ path: 'file:///data/user/0/com.vaultonotemobile/files/incoming/WhatsApp Audio (1).opus', entry: 'recordings/Voice.opus' }]),
        'Voice\n\n![audio](recordings/Voice.opus)\n\nend',
    );
    assert.strictEqual(f.parseTextNote('# M\n\n![audio](/data/incoming/A (2).m4a)\n\nx', 'M.md').content, 'x');
});

test('import takes text only: audio cards of old (device path) and new (archive entry) exports are dropped', () => {
    const old = f.noteToMarkdownFile('Call', 'Before\n\n![audio](file:///data/user/0/com.vaultonotemobile/files/rec.m4a)\n\nAfter', '2026-10-02T10:00:00Z');
    assert.deepStrictEqual(f.parseTextNote(old, 'Call.md'), { title: 'Call', content: 'Before\n\nAfter' });
    const fresh = f.noteToMarkdownFile('Call', 'Before\n\n![audio](recordings/Call.m4a)\n\nAfter');
    assert.deepStrictEqual(f.parseTextNote(fresh, 'Call.md'), { title: 'Call', content: 'Before\n\nAfter' });
    // A voice note with no text but its title still comes back.
    assert.deepStrictEqual(f.parseTextNote('# Memo\n\n![audio](/data/x.m4a)\n', 'Memo.md'), { title: 'Memo', content: '' });
    assert.strictEqual(f.parseTextNote('![audio](/data/x.m4a)\n', 'x.txt'), null);
});

test('archive entries: unsafe and duplicate names are refused before anything is written', () => {
    const ok = [
        { path: 'Call.md', kind: 'text', data: 'x' },
        { path: 'recordings/Call.m4a', kind: 'file', data: '/cache/export-tmp/r1.audio', store: true },
        { path: 'Vaulto notes 2026-12-24/attachments/Sketch - Drawing.png', kind: 'base64', data: 'AA==', store: true },
    ];
    assert.strictEqual(f.archiveEntriesProblem(ok), null);
    for (const bad of ['../evil.md', '/abs.md', 'a/../b.md', 'a//b.md', 'dir/', 'C:/x.md', 'a\\b.md', './a.md', '']) {
        assert.ok(f.archiveEntriesProblem([{ path: bad, kind: 'text', data: '' }]), bad);
    }
    assert.match(f.archiveEntriesProblem([...ok, { path: 'RECORDINGS/call.M4A', kind: 'text', data: '' }]), /Duplicate/);
});

test('archive entries: JSZip takes the export only without file entries', () => {
    assert.strictEqual(f.archiveFitsInJs([{ path: 'a.md', kind: 'text', data: '' }, { path: 'b.png', kind: 'base64', data: '' }]), true);
    assert.strictEqual(f.archiveFitsInJs([{ path: 'a.m4a', kind: 'file', data: '/x' }]), false);
});

test('a recording left out is "too large" only for AudioTooLargeError', () => {
    assert.strictEqual(f.recordingSkipReason({ code: 'audio_too_large', sizeBytes: 5 }), 'tooLarge');
    assert.strictEqual(f.recordingSkipReason(new Error('audio_too_large')), 'tooLarge');
    assert.strictEqual(f.recordingSkipReason(Object.assign(new Error('Invalid ciphertext'), { code: 'BAD_TAG' })), 'unreadable');
    assert.strictEqual(f.recordingSkipReason(null), 'unreadable');
});

test('skipped recordings: none -> no notice; grouped per note and reason; long lists cut', () => {
    assert.strictEqual(f.skippedRecordingsNotice(undefined), null);
    assert.strictEqual(f.skippedRecordingsNotice([]), null);
    const mb = 1024 * 1024;
    const notice = f.skippedRecordingsNotice([
        { note: 'Lecture', reason: 'tooLarge', bytes: 200 * mb },
        { note: 'Lecture', reason: 'tooLarge', bytes: 140 * mb },
        { note: 'Call', reason: 'unreadable' },
        { note: 'Lecture', reason: 'unreadable' },
    ]);
    assert.deepStrictEqual(notice, {
        count: 4,
        listed: [
            { note: 'Lecture', reason: 'tooLarge', count: 2, bytes: 340 * mb },
            { note: 'Call', reason: 'unreadable', count: 1, bytes: 0 },
            { note: 'Lecture', reason: 'unreadable', count: 1, bytes: 0 },
        ],
        more: 0,
    });
    const many = f.skippedRecordingsNotice(Array.from({ length: 8 }, (_, i) => ({ note: `N${i}`, reason: 'unreadable' })), 5);
    assert.strictEqual(many.count, 8);
    assert.strictEqual(many.listed.length, 5);
    assert.strictEqual(many.more, 3);
});

test('skipped recordings in words: count first, then each note and why', () => {
    const t = (key, fallback, values = {}) => fallback.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values[name]));
    const mb = 1024 * 1024;
    const text = f.formatSkippedRecordings(f.skippedRecordingsNotice([
        { note: 'Lecture', reason: 'tooLarge', bytes: 200 * mb },
        { note: 'Lecture', reason: 'tooLarge', bytes: 140 * mb },
        { note: 'Call', reason: 'unreadable' },
        { note: 'Big', reason: 'tooLarge' },
        { note: 'X', reason: 'unreadable' },
    ], 3), t);
    assert.strictEqual(text, [
        'Recordings not included in the export: 5. They stay in Vaulto on this device.',
        '• “Lecture” (recordings: 2): too large to export on this device (340 MB)',
        '• “Call”: could not be read',
        '• “Big”: too large to export on this device',
        '…and more: 1',
    ].join('\n'));
});

test('every locale has the skipped-recordings notice with its placeholders', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, '..', 'src', 'i18n', 'locales');
    const keys = {
        exportAudioSkippedCount: ['count'],
        exportAudioSkippedNote: ['note'],
        exportAudioSkippedNoteCount: ['note', 'count'],
        exportAudioSkippedTooLarge: [],
        exportAudioSkippedTooLargeSize: ['size'],
        exportAudioSkippedUnreadable: [],
        exportAudioSkippedMore: ['count'],
    };
    const locales = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
    assert.strictEqual(locales.length, 10);
    for (const name of locales) {
        const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).data;
        for (const [key, vars] of Object.entries(keys)) {
            assert.strictEqual(typeof data[key], 'string', `${name} ${key}`);
            const found = (data[key].match(/\{\{(\w+)\}\}/g) || []).map((m) => m.slice(2, -2)).sort();
            assert.deepStrictEqual(found, [...vars].sort(), `${name} ${key}`);
        }
    }
});
