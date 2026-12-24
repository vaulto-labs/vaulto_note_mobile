// The phone's database refuses a write (no space, busy): nobody may be told "saved".
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { phone, USER } = require('./localWritesApp.cjs');

const DISK_FULL = 'Error code 13: database or disk is full';
const refuse = (a, table, message = DISK_FULL) => {
    a.hook.before = async (sql) => { if (new RegExp(`^\\s*INSERT INTO ${table} `).test(sql)) throw new Error(message); };
};
const saveError = (code) => (error) => error.name === 'LocalSaveError' && error.message === code;

test('a note, its edit and a version that did not reach the database are errors; the next try saves them', async () => {
    const a = phone();
    try {
        const note = await a.notes.createNote({ content: 'before' });
        refuse(a, 'notes');
        await assert.rejects(a.notes.updateNote(note.id, { content: 'after' }), saveError('local_storage_full'));
        await assert.rejects(a.notes.updateNoteWith(note.id, () => ({ content: 'after' })), saveError('local_storage_full'));
        await assert.rejects(a.notes.createNote({ content: 'new' }), saveError('local_storage_full'));
        refuse(a, 'notes', 'database is locked');
        await assert.rejects(a.notes.updateNote(note.id, { content: 'after' }), saveError('local_save_failed'));
        refuse(a, 'note_improvements');
        await assert.rejects(a.notes.createImprovement(note.id, { content: 'summary' }), saveError('local_storage_full'));
        assert.equal(await a.text(note.id), 'before');
        assert.equal(a.row('SELECT COUNT(*) c FROM notes').c, 1);

        a.hook.before = null;
        const version = await a.notes.createImprovement(note.id, { content: 'summary' });
        refuse(a, 'note_improvements');
        await assert.rejects(a.notes.updateImprovement(note.id, version.id, { content: 'edited' }), saveError('local_storage_full'));
        a.hook.before = null;
        await a.notes.updateImprovement(note.id, version.id, { content: 'edited' });
        await a.notes.updateNote(note.id, { content: 'after' });
        assert.equal(await a.text(note.id), 'after');
        assert.equal((await a.db.getAllImprovementsLocal(USER))[0].content, 'edited');
    } finally { a.close(); }
});

test('a failed write does not hold up the next one of the same note', async () => {
    const a = phone();
    try {
        const note = await a.notes.createNote({ content: 'before' });
        let failures = 1;
        a.hook.before = async (sql) => { if (/^\s*INSERT INTO notes /.test(sql) && failures-- > 0) throw new Error(DISK_FULL); };
        const [first, second] = await Promise.allSettled([
            a.notes.updateNote(note.id, { content: 'one' }),
            a.notes.updateNote(note.id, { content: 'two' }),
        ]);
        assert.deepEqual([first.status, second.status], ['rejected', 'fulfilled']);
        assert.equal(await a.text(note.id), 'two');
    } finally { a.close(); }
});

test('a delete that fails leaves the note with its recordings, and nothing in the trash', async () => {
    const a = phone();
    try {
        const note = await a.notes.createNote({ content: 'keep me', audio: { filePath: 'file:///doc/audio/a.m4a', duration: 3 } });
        await a.db.saveVoiceRecordingLocal(USER, { id: 'r1', note_id: note.id, file_path: 'file:///doc/audio/a.m4a', duration: 3, created_at: new Date().toISOString() });
        for (const remove of [() => a.notes.deleteNote(note.id), () => a.notes.batchDeleteNotes([note.id])]) {
            await a.notes.fetchNotes();
            refuse(a, 'notes');
            await assert.rejects(remove(), saveError('local_storage_full'));
            a.hook.before = null;
            assert.equal((await a.db.getNoteById(USER, note.id)).deleted, false);
            assert.equal((await a.db.getVoiceRecordingsLocal(USER, note.id)).length, 1);
            assert.deepEqual(await a.notes.listTrash(), []);
        }
        await a.notes.deleteNote(note.id);
        const [entry] = await a.notes.listTrash();
        assert.equal(entry.recordings.length, 1);
        assert.equal((await a.db.getVoiceRecordingsLocal(USER, note.id)).length, 0);
    } finally { a.close(); }
});

test('a restore that fails keeps the note in the trash', async () => {
    const a = phone();
    try {
        const note = await a.notes.createNote({ content: 'text' });
        await a.notes.deleteNote(note.id);
        refuse(a, 'notes');
        await assert.rejects(a.notes.restoreFromTrash(note.id), saveError('local_storage_full'));
        a.hook.before = null;
        assert.equal((await a.notes.listTrash()).length, 1);
        const restored = await a.notes.restoreFromTrash(note.id);
        assert.equal(await a.text(restored), 'text');
        assert.equal((await a.notes.listTrash()).length, 0);
    } finally { a.close(); }
});

test('a transcript the background cannot write stays with its recording, once', async () => {
    const a = phone();
    try {
        const { commitTranscript } = a.load('src/utils/pendingRetryPlan.ts');
        const note = await a.notes.createNote({ content: 'before' });
        refuse(a, 'notes');
        const steps = [];
        const step = (name) => async () => { steps.push(name); };
        let writes = 0;
        await assert.rejects(commitTranscript({
            markTranscribed: step('mark'), keepForNote: step('keep'), unmarkTranscribed: step('unmark'), dequeue: step('dequeue'),
            insert: async () => !!(await a.notes.updateNoteWith(note.id, () => { writes++; return { content: 'words' }; })),
        }), saveError('local_storage_full'));
        assert.deepEqual(steps, ['mark', 'keep', 'unmark']);
        assert.equal(writes, 1);
    } finally { a.close(); }
});

test('shared text that could not be stored is offered again, and Try again stores it', async () => {
    const alerts = [];
    const opened = [];
    const queue = [{ kind: 'text', text: 'shared words' }];
    const effects = [];
    const a = phone({ extra: {
        react: { useEffect: (run) => { effects.push(run); }, useRef: (current) => ({ current }), useState: (v) => [v, () => {}], useCallback: (f) => f, useMemo: (f) => f() },
        'react-native': {
            Platform: { OS: 'android' }, PermissionsAndroid: {},
            NativeModules: { VaultoShareIntent: { takePendingShare: async () => queue.shift() ?? null } },
            NativeEventEmitter: class { addListener() { return { remove() {} }; } },
            AppState: { addEventListener: () => ({ remove() {} }) },
        },
        '@react-navigation/native': { StackActions: { push: () => ({}) } },
        'components/AppAlert.tsx': { appAlert: (...args) => alerts.push(args) },
        'navigation/deepLinks.ts': { navigationRef: { isReady: () => true, navigate: (_, params) => opened.push(params.noteId), dispatch() {} } },
        'utils/haptics.ts': { haptics: { warning() {}, success() {} } },
        i18next: { __esModule: true, default: { t: (key) => key } },
        'services/recordingIntake.ts': { journaledIntakeSources: async () => new Set() },
        'services/transcriptionForeground.ts': { releaseSharedAudioKeepAlive() {} },
        'crypto/nativeAudioFile.ts': {},
    } });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
    try {
        let created = 0;
        let full = true;
        effects.length = 0;
        a.load('src/services/shareIntake.ts').useShareIntake(async (data) => {
            created++;
            if (!full) return a.notes.createNote(data);
            refuse(a, 'notes');
            try { return await a.notes.createNote(data); } finally { a.hook.before = null; }
        });
        effects[0]();
        await settle();
        assert.equal(created, 1, 'not tried again by itself');
        assert.equal(alerts.length, 1);
        assert.deepEqual(opened, [], 'no note that does not exist is opened');
        full = false;
        alerts[0][2][0].onPress();
        await settle();
        assert.equal(opened.length, 1);
        assert.equal(await a.text(opened[0]), 'shared words');
    } finally { a.close(); }
});

test('the editor says a failed autosave once, tries again a few times and stops', () => {
    const { createAutosaveRetry, AUTOSAVE_RETRY_DELAYS_MS, AUTOSAVE_NOTICE_GAP_MS } = phone().load('src/utils/autosaveRetry.ts');
    let time = 0;
    let timer = null;
    const said = [];
    let retries = 0;
    const retry = createAutosaveRetry({
        retry: () => { retries++; },
        notify: (error) => said.push(error),
        now: () => time,
        setTimer: (run, ms) => { timer = { run, ms }; return timer; },
        clearTimer: (t) => { if (t === timer) timer = null; },
    });
    const fire = () => { const t = timer; timer = null; time += t.ms; t.run(); };
    retry.failed('full');
    for (const ms of AUTOSAVE_RETRY_DELAYS_MS) {
        assert.equal(timer.ms, ms);
        fire();
        retry.failed('full', true);
    }
    assert.equal(timer, null, 'no endless loop');
    assert.equal(retries, AUTOSAVE_RETRY_DELAYS_MS.length);
    assert.deepEqual(said, ['full']);
    // The next edit starts over; said again only after a while.
    retry.failed('full');
    assert.equal(timer.ms, AUTOSAVE_RETRY_DELAYS_MS[0]);
    assert.equal(said.length, 1);
    time += AUTOSAVE_NOTICE_GAP_MS;
    retry.failed('full');
    assert.equal(said.length, 2);
    retry.saved();
    assert.equal(timer, null);
    retry.failed('full');
    assert.equal(said.length, 3);
    retry.stop();
    assert.equal(timer, null);
});

test('the editor: a failed save is not taken for a saved one, and nothing it would need is deleted', () => {
    // The screen cannot run here; these are the places a regression would lose text.
    const source = fs.readFileSync(path.join(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    const promote = source.slice(source.indexOf("await setVariantContentWithOptions('original', versionContent, {"));
    assert.match(promote.slice(0, 400), /mustSave: true/, 'the promoted version is deleted only once its text is stored');
    const failedCreate = source.slice(source.indexOf("console.error('Failed to create note for voice:'"));
    assert.match(failedCreate.slice(0, 700), /if \(!intakeKey\) await AudioService\.deleteAudioFile\(savedPath\)/, 'the recording stays for the next start');
    const autosave = source.slice(source.indexOf("console.error('Failed during debounced auto-save:'"));
    assert.match(autosave.slice(0, 200), /autosaveRetryRef\.current\?\.failed\(error\)/);
});

test('a write waiting for a version that is deleted meanwhile does not stop every later save', async () => {
    const a = phone();
    try {
        const { createUnsavedWrites } = a.load('src/utils/unsavedWrites.ts');
        const note = await a.notes.createNote({ content: 'text' });
        const gone = await a.notes.createImprovement(note.id, { content: 'gone' });
        const kept = await a.notes.createImprovement(note.id, { content: 'kept' });
        const unsaved = createUnsavedWrites();
        unsaved.set('gone', () => a.notes.updateImprovement(note.id, gone.id, { content: 'gone, edited' }));
        unsaved.set('kept', () => a.notes.updateImprovement(note.id, kept.id, { content: 'kept, edited' }));
        await a.notes.deleteImprovement(note.id, gone.id);
        refuse(a, 'note_improvements');
        await assert.rejects(unsaved.run(), saveError('local_storage_full'));
        assert.equal(unsaved.size(), 1, 'what the phone refused stays, what has no place left goes');
        a.hook.before = null;
        await unsaved.run();
        assert.equal(unsaved.size(), 0);
        const versions = await a.db.getAllImprovementsLocal(USER);
        assert.equal(versions.find((version) => version.id === kept.id).content, 'kept, edited');
    } finally { a.close(); }
});

test('several notes deleted or pinned, one refused: the list shows what was done to the others', async () => {
    const a = phone();
    try {
        const ids = [];
        for (const content of ['one', 'two', 'three']) ids.push((await a.notes.createNote({ content })).id);
        await a.notes.fetchNotes();
        const failOn = (id, sql) => { a.hook.before = async (text, params) => { if (sql.test(text) && params.includes(id)) throw new Error(DISK_FULL); }; };
        const listed = () => a.notes.getAllNotes();
        failOn(ids[1], /^\s*UPDATE notes SET .*is_pinned/s);
        await assert.rejects(a.notes.batchPinNotes(ids), saveError('local_storage_full'));
        assert.equal(listed().find((note) => note.id === ids[0]).is_pinned, true);
        failOn(ids[1], /^\s*INSERT INTO notes /);
        await assert.rejects(a.notes.batchDeleteNotes(ids), saveError('local_storage_full'));
        assert.deepEqual(listed().map((note) => note.id).sort(), [ids[1], ids[2]].sort());
    } finally { a.close(); }
});

test('the editor: a recording\'s mark that is not stored does not end the flow its paid text comes from', async () => {
    const ts = require('typescript');
    const source = fs.readFileSync(path.join(__dirname, '../src/screens/NoteEditScreen.tsx'), 'utf8');
    const a = phone();
    try {
        // The screen's own function, on the real queue of unsaved writes.
        const from = source.indexOf('const writeBesideText = async');
        assert.ok(from > 0);
        const code = ts.transpileModule(source.slice(from, source.indexOf('const saveNoteRef = useRef', from)), {
            compilerOptions: { target: ts.ScriptTarget.ES2020 },
        }).outputText;
        const unsaved = a.load('src/utils/unsavedWrites.ts').createUnsavedWrites();
        const failures = [];
        const writeBesideText = new Function('unsavedWritesRef', 'autosaveRetryRef', 'isLocalSaveError', `${code}; return writeBesideText;`)(
            { current: unsaved }, { current: { failed: (error) => failures.push(error) } }, a.load('src/utils/localSaveError.ts').isLocalSaveError,
        );
        const note = await a.notes.createNote({ content: 'text' });
        const write = () => a.notes.updateNote(note.id, { encrypted_transcription: 'spoken words' });
        refuse(a, 'notes');
        await writeBesideText('k', write);
        assert.equal(failures.length, 1, 'said, and tried again');
        a.hook.before = null;
        await unsaved.run();
        assert.equal((await a.db.getNoteById(USER, note.id)).transcription, 'spoken words');
        await assert.rejects(writeBesideText('k', async () => { throw new Error('Note not found'); }), /Note not found/);
    } finally { a.close(); }
    // Every such write between the server's answer and the text going in.
    const flow = source.slice(source.indexOf('const handleRecordingFinish = async ('), source.indexOf('const handleInstructionRecordingFinish'));
    const retry = source.slice(source.indexOf('const retryTranscriptionNow = async ('), source.indexOf('retryPendingTranscriptionsRef.current = async () => {'));
    assert.equal(flow.match(/await writeBesideText\(/g)?.length, 2);
    assert.equal(retry.match(/await writeBesideText\(/g)?.length, 1);
    for (const part of [flow, retry]) assert.doesNotMatch(part, /await updateNote\([^;]*encrypted_transcription/);
});
