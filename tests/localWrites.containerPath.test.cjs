// iOS moves the app's folder on an update: recordings saved before it are found
// again. The production DatabaseService on real SQLite, with AudioService a stub. Host tests, NOT iOS/UI tests.
const assert = require('node:assert/strict');
const test = require('node:test');
const { phone, USER } = require('./localWritesApp.cjs');

const base = (uuid) => `file:///var/mobile/Containers/Data/Application/${uuid}/`;
const OLD = base('F53A308B-66F8-444F-9AAC-40B2C70C7FB2');
const NOW = base('0BDD3E25-4FEC-434C-B68C-5FF8FF5E86C0');
const ios = { Platform: { OS: 'ios' }, NativeModules: {}, AppState: { addEventListener: () => ({ remove() {} }) } };
const { inCurrentContainer } = phone().load('src/utils/containerPath.ts');

test('a path of the old container is read in the one the app has now', () => {
    assert.equal(inCurrentContainer(`${OLD}Documents/audio/a.m4a`, `${NOW}Documents/`), `${NOW}Documents/audio/a.m4a`);
    assert.equal(inCurrentContainer(`${OLD}Library/Caches/b.m4a`, `${NOW}Documents/`), `${NOW}Library/Caches/b.m4a`);
    assert.equal(inCurrentContainer(`${OLD.replace('file://', '')}Documents/audio/a.m4a`, `${NOW}Documents/`), `${NOW}Documents/audio/a.m4a`);
});

test('any other path stays as it is', () => {
    for (const path of [`${NOW}Documents/audio/a.m4a`, 'file:///data/user/0/com.vaultonotemobile/files/audio/a.m4a', 'https://example.com/a.m4a', '']) {
        assert.equal(inCurrentContainer(path, `${NOW}Documents/`), path);
    }
    assert.equal(inCurrentContainer(`${OLD}Documents/a.m4a`, null), `${OLD}Documents/a.m4a`);
});

const relaunch = async (os, documents) => {
    const first = phone();
    await first.db.getNoteById(USER, 'none');
    const now = '2026-12-27T12:00:00.000Z';
    first.change('INSERT INTO notes (id, user_id, created_at, updated_at, audio_file_path, has_audio, dirty, synced, audio_synced) VALUES (?, ?, ?, ?, ?, 1, 0, 1, 1)',
        'n', USER, now, now, `${OLD}Documents/audio/a.m4a`);
    first.change('INSERT INTO voice_recordings (id, note_id, user_id, file_path, duration, created_at) VALUES (?, ?, ?, ?, 7, ?)',
        'r', 'n', USER, `${OLD}Documents/audio/a.m4a`, now);
    const next = phone({
        disk: first.disk,
        extra: {
            'react-native': { ...ios, Platform: { OS: os } },
            'services/AudioService.ts': { AudioService: { currentPath: (path) => inCurrentContainer(path, documents), deleteAudioFile: async () => {}, getFileSize: async () => 1 } },
        },
    });
    await next.db.getNoteById(USER, 'none');
    return {
        note: next.row('SELECT audio_file_path AS path, dirty, synced, audio_synced, updated_at FROM notes WHERE id = ?', 'n'),
        recording: next.row('SELECT file_path AS path FROM voice_recordings WHERE id = ?', 'r').path,
    };
};

test('the first launch after an update: saved paths follow, and nothing is marked for sync', async () => {
    const { note, recording } = await relaunch('ios', `${NOW}Documents/`);
    assert.equal(note.path, `${NOW}Documents/audio/a.m4a`);
    assert.equal(recording, note.path);
    assert.deepEqual([note.dirty, note.synced, note.audio_synced, note.updated_at], [0, 1, 1, '2026-12-27T12:00:00.000Z']);
});

test('Android rows are left alone', async () => {
    const { note } = await relaunch('android', 'file:///data/user/0/com.vaultonotemobile/files/');
    assert.equal(note.path, `${OLD}Documents/audio/a.m4a`);
});
