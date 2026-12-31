// What a note's open page shows and saves when its text changes elsewhere: a transcript
// that arrives, a sync, an AI result. Production screen, editor, hook and database
// (tests/noteScreenApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const HEARD = 'and so my fellow americans ask not what your country can do for you';
const TYPED = 'ZZmore';
const count = (text, part) => text.split(part).length - 1;
const plain = (html) => (html ?? '').replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ');

/** Every order of two sequences that keeps each one's own order. */
const interleavings = (a, b) => {
    if (!a.length || !b.length) return [[...a, ...b]];
    return [...interleavings(a.slice(1), b).map((rest) => [a[0], ...rest]), ...interleavings(a, b.slice(1)).map((rest) => [b[0], ...rest])];
};

const holdNoteWrites = (app) => {
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    app.device.hook.before = async (sql) => { if (/INSERT INTO notes\b/.test(sql)) await gate; };
    return () => { app.device.hook.before = null; open(); };
};

/** A shared recording: left, opened again and typed in, while its transcript arrives, is written and read. */
const sharedRecording = async (t, order, options) => {
    const app = await openApp(t, options);
    const first = await app.share();
    await app.run(1500);
    await first.ready();
    await app.run(500);
    assert.equal(app.list().length, 1, 'the note of the recording is in the list');
    const { id } = app.list()[0];
    let release = null;
    let second = null;
    const step = {
        leave: async () => {
            await first.back();
            for (let i = 0; i < 20 && !first.left; i += 1) await app.run(100);
            // Back waits for a save under way: the write ends first, whatever the order says.
            if (!first.left) { release?.(); await app.run(1000); }
            assert.ok(first.left, 'the screen is left');
        },
        answer: async () => { release = holdNoteWrites(app); app.answer(HEARD); await app.run(200); },
        write: async () => { release(); await app.run(300); },
        read: async () => { await app.notes().fetchNotes(); await app.run(200); },
        reopen: async () => { second = await app.open({ noteId: id }); await app.run(100); },
        ready: async () => { await second.ready(); await app.run(100); },
        type: async () => { await second.type(TYPED, 0); await app.run(200); },
    };
    for (const name of order) await step[name]();
    await app.run(4000);
    return { app, id, second };
};

const checkBoth = async (app, id, second, typed) => {
    const seen = second.text();
    const saved = plain(await app.stored(id));
    assert.equal(count(saved, HEARD), 1, `the note keeps the transcript once: ${JSON.stringify(saved)}`);
    assert.equal(count(seen, HEARD), 1, `the open page shows the transcript once: ${JSON.stringify(seen)}`);
    if (typed) {
        assert.equal(count(saved, TYPED), 1, `the note keeps the typed word: ${JSON.stringify(saved)}`);
        assert.equal(count(seen, TYPED), 1, `the page keeps the typed word: ${JSON.stringify(seen)}`);
    }
};

for (const typed of [false, true]) {
    for (const order of interleavings(['leave', 'reopen', 'ready', ...(typed ? ['type'] : [])], ['answer', 'write', 'read'])) {
        test(`a shared recording: ${order.join(', ')}`, async (t) => {
            const { app, id, second } = await sharedRecording(t, order);
            // Nothing is put under the fingers: shown once the keyboard is closed.
            await second.focus(false);
            await app.run(2000);
            await checkBoth(app, id, second, typed);
            await second.back();
            await app.run(1000);
            const saved = plain(await app.stored(id));
            assert.equal(count(saved, HEARD), 1, `after Back: ${JSON.stringify(saved)}`);
            if (typed) assert.equal(count(saved, TYPED), 1, `after Back: ${JSON.stringify(saved)}`);
        });
    }
}

test('a shared recording left and opened again, with end-to-end encryption on', async (t) => {
    const { app, id, second } = await sharedRecording(t, ['leave', 'reopen', 'ready', 'answer', 'write', 'type', 'read'], { e2ee: true });
    await second.focus(false);
    await app.run(2000);
    await checkBoth(app, id, second, true);
});

// ---- The other ways a stored text changes while its note is open.

/** A note with this text, open and ready. */
const openNote = async (t, content, options = {}) => {
    const app = await openApp(t, options);
    const { id } = await app.notes().createNote({ title: options.title ?? 'Plan', content });
    await app.run(200);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(500);
    return { app, id, screen };
};

/** What a sync does with a change from another phone: the row is replaced outside the note's write queue. */
const syncBrings = async (app, id, change) => {
    const note = await app.device.db.getNoteById('alice', id);
    await app.run(50);
    const stamp = new Date().toISOString();
    await app.device.db.saveNoteLocal('alice', {
        ...note, ...change, encrypted_title: undefined, encrypted_content: undefined,
        updated_at: stamp, version: (note.version ?? 0) + 1, synced: 1, dirty: false,
    }, { throwOnError: true });
};
const refresh = async (app) => { await app.notes().fetchNotes(); await app.run(1500); };

for (const e2ee of [false, true]) {
    const how = e2ee ? ' (end-to-end encryption on)' : '';
    test(`another phone's edit is shown in an open note nobody typed in${how}`, async (t) => {
        const { app, id, screen } = await openNote(t, 'buy bread', { e2ee });
        await syncBrings(app, id, { title: 'New plan', content: '<p>buy bread</p><p>and milk</p>' });
        await refresh(app);
        assert.equal(screen.text(), 'buy bread\nand milk');
        assert.equal(app.list()[0].title, 'New plan');
        const before = (await app.device.db.getNoteById('alice', id)).updated_at;
        await screen.back();
        await app.run(1000);
        const after = await app.device.db.getNoteById('alice', id);
        assert.equal(after.updated_at, before, 'showing it is not an edit to save');
        assert.equal(after.title, 'New plan');
    });

    test(`words typed before another phone's edit is shown stay, and so does the edit${how}`, async (t) => {
        const { app, id, screen } = await openNote(t, 'buy bread', { e2ee });
        await syncBrings(app, id, { title: 'New plan', content: '<p>buy bread</p><p>and milk</p>' });
        await screen.type(' today');
        await app.run(2000);
        assert.equal(plain(await app.stored(id)).trim(), 'buy bread today\nand milk', 'the save kept both');
        assert.equal((await app.device.db.getNoteById('alice', id)).title, 'New plan', 'a title not changed here is not put back');
        assert.equal(screen.text(), 'buy bread today', 'not replaced under the fingers');
        await screen.type(' or tomorrow');
        await app.run(2000);
        assert.equal(plain(await app.stored(id)).trim(), 'buy bread today or tomorrow\nand milk');
        await screen.focus(false);
        await app.run(2000);
        assert.equal(screen.text(), 'buy bread today or tomorrow\nand milk');
        assert.equal(plain(await app.stored(id)).trim(), screen.text());
    });

    test(`all the text deleted by the person is saved${how}`, async (t) => {
        const { app, id, screen } = await openNote(t, 'buy bread', { e2ee });
        await screen.edit('<p></p>');
        await app.run(2000);
        assert.equal(plain(await app.stored(id)).trim(), '');
        assert.equal(app.list().length, 1, 'the titled note stays');
        await screen.back();
        await app.run(1000);
        assert.equal(plain(await app.stored(id)).trim(), '');
    });
}

test('a text that arrives while all the old one is being deleted is not deleted with it', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    await syncBrings(app, id, { content: '<p>buy bread</p><p>and milk</p>' });
    await screen.edit('<p></p>');
    await app.run(2000);
    await screen.focus(false);
    await app.run(2000);
    assert.equal(plain(await app.stored(id)).trim(), 'and milk');
    assert.equal(screen.text(), 'and milk');
});

test('a sync that lands between the read and the write of a save is kept too', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    let landed = false;
    app.device.hook.before = async (sql) => {
        if (landed || !/INSERT INTO notes\b/.test(sql)) return;
        landed = true;
        app.device.hook.before = null;
        await syncBrings(app, id, { content: '<p>buy bread</p><p>and milk</p>' });
    };
    await screen.type(' today');
    await app.run(3000);
    assert.ok(landed);
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread today\nand milk');
});

test('a widget\'s tick reaches the open note, and typing does not undo it', async (t) => {
    const item = (on) => `<ul data-type="taskList"><li data-type="taskItem" data-checked="${on}"><p>milk</p></li></ul>`;
    const { app, id, screen } = await openNote(t, item(false));
    await app.notes().updateNoteWith(id, () => ({ content: item(true) }));
    await app.run(1500);
    assert.match(screen.page().html(), /data-checked="true"/);
    await screen.edit(`${screen.page().html()}<p>typed</p>`);
    await app.run(2000);
    assert.match(await app.stored(id), /data-checked="true"/);
    assert.match(await app.stored(id), /typed/);
});

test('the background\'s words for a recording of the open note are shown, once', async (t) => {
    const { app, id, screen } = await openNote(t, '');
    await app.notes().updateNoteWith(id, (note) => ({ content: `${note.content ?? ''}${HEARD}` }));
    await app.run(1500);
    assert.equal(screen.text(), HEARD);
    await screen.type(' ZZmore');
    await app.run(2000);
    assert.equal(plain(await app.stored(id)).trim(), `${HEARD} ZZmore`);
});

test('words dictated into a note keep what a sync stored meanwhile', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    screen.find('VoiceRecorder').props.onFinish({ uri: 'file:///cache/voice.m4a', duration: 4 }, true);
    await app.run(1500);
    await syncBrings(app, id, { content: '<p>buy bread</p><p>and milk</p>' });
    app.answer(HEARD);
    await app.run(3000);
    const saved = plain(await app.stored(id)).trim();
    assert.deepEqual(saved.split('\n').sort(), ['and milk', HEARD, 'buy bread'].sort());
    assert.equal(screen.text(), saved);
});

test('a title or a transcript of its own never puts an older text of the note back', async (t) => {
    const app = await openApp(t);
    const { id } = await app.notes().createNote({ title: '', content: 'buy bread' });
    await app.run(200);
    await syncBrings(app, id, { content: 'buy bread and milk' });
    await app.notes().updateNote(id, { title: 'Shopping' });
    await app.notes().updateNote(id, { encrypted_transcription: HEARD, has_audio: true });
    const note = await app.device.db.getNoteById('alice', id);
    assert.deepEqual([note.title, note.content], ['Shopping', 'buy bread and milk']);
});

test('typing in a note deleted on another phone meanwhile keeps its whole text', async (t) => {
    const { app, id, screen } = await openNote(t, '<p>one</p><p>two</p><p>three</p>');
    await syncBrings(app, id, { title: '', content: '', deleted: true });
    await screen.type(' four');
    await app.run(2000);
    const note = await app.device.db.getNoteById('alice', id);
    assert.equal(!!note.deleted, false);
    assert.equal(plain(note.content).trim(), 'one\ntwo\nthree four');
});

test('a stored text this phone cannot read is not written over', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread', { e2ee: true });
    const sealed = app.device.row('SELECT encrypted_content AS text FROM notes WHERE id = ?', id).text;
    const other = `${sealed.slice(0, -8)}${sealed.slice(-8).split('').reverse().join('')}`;
    app.device.change('UPDATE notes SET encrypted_content = ?, updated_at = ? WHERE id = ?', other, '2027-01-01T00:00:00.000Z', id);
    await screen.type(' today');
    await app.run(1000);
    assert.equal(app.device.row('SELECT encrypted_content AS text FROM notes WHERE id = ?', id).text, other);
    assert.equal(screen.text(), 'buy bread today', 'the words stay on the screen');
});

test('Back from a note that looks empty does not delete a text that has just arrived', async (t) => {
    const { app, id, screen } = await openNote(t, 'x', { title: '' });
    await screen.edit('<p></p>');
    await syncBrings(app, id, { content: HEARD });
    await screen.back();
    await app.run(1500);
    const note = await app.device.db.getNoteById('alice', id);
    assert.ok(note && !note.deleted, 'the note is there');
    assert.equal(plain(note.content).trim(), HEARD);
});

const DRAWING = '<img src="data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E#vaulto-drawing=%7B%22id%22%3A%22d1%22%7D" alt="vaulto-drawing">';

/** A note with nothing left in it, open; Back (the button) would delete it. */
const openEmptied = async (t, options) => {
    const app = await openApp(t, options);
    const { id } = await app.notes().createNote({ title: '', content: 'x' });
    await syncBrings(app, id, { content: '' });
    await refresh(app);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(500);
    const back = async () => {
        screen.button('Back').onPress();
        await app.run(2500);
        assert.ok(screen.left);
        return app.device.row('SELECT deleted FROM notes WHERE id = ?', id).deleted;
    };
    return { app, id, back };
};

test('Back deletes a note left empty', async (t) => {
    const { back } = await openEmptied(t);
    assert.equal(await back(), 1);
});

test('Back does not delete a note a drawing has just arrived in', async (t) => {
    const { app, id, back } = await openEmptied(t);
    await syncBrings(app, id, { content: DRAWING });
    assert.equal(await back(), 0);
    assert.equal(await app.stored(id), DRAWING);
});

test('Back does not delete a note whose stored text this phone has no key for', async (t) => {
    const { app, id, back } = await openEmptied(t, { e2ee: true });
    await syncBrings(app, id, { content: 'words from the other phone' });
    app.device.load('src/crypto/e2ee.ts').clearMasterKey();
    assert.equal((await app.device.db.getNoteById('alice', id)).locked, true);
    assert.equal(await back(), 0);
});

test('a drawing made in a plain text note stays when words arrive from another phone', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    await syncBrings(app, id, { content: '<p>buy bread</p><p>and milk</p>' });
    await screen.edit(`<p>buy bread</p>${DRAWING}`);
    await app.run(2000);
    assert.equal(await app.stored(id), `<p>buy bread</p>${DRAWING}<p>and milk</p>`);
    await screen.focus(false);
    await app.run(2000);
    assert.ok(screen.page().html().includes(DRAWING));
});

test('a save does not decrypt again what the list has read', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    for (const label of ['Polite', 'Short']) await app.notes().createImprovement(id, { content: `${label} bread`, title: label, label, optionId: 'agent' });
    await app.run(500);
    const encryption = app.device.load('src/crypto/encryption.ts');
    const real = encryption.decrypt;
    const texts = [];
    encryption.decrypt = (text) => { texts.push(text); return real(text); };
    for (const word of [' today', ' or', ' tomorrow']) {
        await screen.type(word);
        await app.run(2000);
    }
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread today or tomorrow');
    assert.ok(texts.length > 0);
    assert.equal(new Set(texts).size, texts.length, 'each stored text is decrypted once');
});

test('a key typed does not go through the stored text again', async (t) => {
    const { app, screen } = await openNote(t, 'buy bread');
    await screen.type(' today');
    await app.run(3000);
    const embeds = app.device.load('src/utils/audioEmbeds.ts');
    const real = embeds.stripTransientAudioEmbedState;
    let parsed = 0;
    embeds.stripTransientAudioEmbedState = (content) => { parsed += 1; return real(content); };
    for (let key = 0; key < 5; key += 1) {
        await screen.type('a', 0);
        await app.run(100);
    }
    embeds.stripTransientAudioEmbedState = real;
    assert.ok(parsed <= 5, `once a key at most, for the text typed: ${parsed}`);
});

test('a save that fails is made again over what is stored by then', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    app.device.hook.before = async (sql) => { if (/INSERT INTO notes\b/.test(sql)) throw new Error('database or disk is full'); };
    await screen.type(' today');
    await app.run(1000);
    app.device.hook.before = null;
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread');
    await syncBrings(app, id, { content: '<p>buy bread</p><p>and milk</p>' });
    await app.run(5000);
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread today\nand milk');
});

test('going to the background with keys typed under an arriving text keeps both', async (t) => {
    const { app, id, screen } = await openNote(t, '', { pageLag: 3000 });
    await app.notes().updateNoteWith(id, () => ({ content: HEARD }));
    await app.run(200);
    // The page is slow: it still shows the empty note.
    assert.equal(screen.text(), '');
    await screen.type('ZZmore');
    await app.appState('background');
    await app.run(500);
    const saved = plain(await app.stored(id));
    assert.equal(count(saved, HEARD), 1, saved);
    assert.equal(count(saved, 'ZZmore'), 1, saved);
    await app.appState('active');
    await screen.focus(false);
    await app.run(20000);
    assert.equal(count(screen.text(), HEARD), 1, screen.text());
    assert.equal(count(screen.text(), 'ZZmore'), 1, screen.text());
});

const endings = {
    Back: async (app, screen) => { await screen.back(); },
    'the background': async (app) => { await app.appState('background'); await app.run(500); await app.appState('active'); },
    'nothing more': async (app, screen) => { await screen.focus(false); },
};
for (const [ending, leave] of Object.entries(endings)) for (const wait of [0, 400, 800, 1200, 1600, 2000]) {
    // The page answers with a text from before the one just sent to it.
    test(`two texts reach an open note on a slow page, a word typed between them, ${ending} after ${wait} ms`, async (t) => {
        const { app, id, screen } = await openNote(t, 'start', { pageLag: 400 });
        await app.notes().updateNoteWith(id, () => ({ content: `<p>start</p><p>${HEARD}</p>` }));
        await app.run(600);
        await syncBrings(app, id, { title: '', content: `<p>start</p><p>${HEARD}</p><p>said on another phone</p>` });
        await screen.type(' ZZmore', 0);
        await screen.focus(false);
        await app.notes().fetchNotes();
        await app.run(wait);
        await leave(app, screen);
        await app.run(20000, 100);
        const saved = plain(await app.stored(id));
        for (const part of ['start', 'ZZmore', HEARD, 'said on another phone']) assert.equal(count(saved, part), 1, `"${part}": ${saved}`);
    });
}

test('the page\'s older answer is not what the editor says it last reported', async (t) => {
    const { app, screen } = await openNote(t, 'start', { pageLag: 400 });
    const editor = screen.props.ref.current;
    editor.adoptContent('<p>start</p><p>first</p>');
    for (let i = 0; i < 100 && screen.text() === 'start'; i += 1) await app.run(50);
    assert.equal(screen.text(), 'start\nfirst');
    // Asked before the next text, answered with the one before it.
    let answer = null;
    void editor.flushPendingChanges().then((html) => { answer = html; });
    editor.adoptContent('<p>start</p><p>first</p><p>second</p>');
    for (let i = 0; i < 100 && answer === null; i += 1) await app.run(50);
    assert.equal(screen.text(), 'start\nfirst', 'the page is still behind');
    // Going to the background now saves this one, without asking the page.
    for (const text of [answer, editor.latestReportedContent()]) assert.equal(plain(text).trim(), 'start\nfirst\nsecond');
});

// The save asks the page, waits 0.9 s and takes the text it last had. That copy became
// the screen's state, came back to the editor as a text to load, and replaced what had
// been typed since (ec60c00: "eggs" gone from a new list; the same in any note).
for (const pageLag of [300, 700, 1200]) {
    test(`typing goes on while a save cannot wait for the page (${pageLag} ms a command)`, async (t) => {
        const { app, id, screen } = await openNote(t, 'start');
        app.pageLag = pageLag;
        for (const word of ['one', 'two', 'three', 'four', 'five', 'six']) {
            for (const key of ` ${word}`) { await screen.type(key); await app.run(150); }
            await app.run(500);
        }
        await app.run(20000, 100);
        // Typing without a pause is saved every 2 s, so even at 300 ms a command a save meets a busy page.
        assert.ok(app.logs.some((line) => line.includes('did not answer in time')), 'the page is too slow for a save');
        assert.equal(screen.text(), 'start one two three four five six');
        assert.equal(plain(await app.stored(id)).trim(), 'start one two three four five six');
    });
}

// ---- Versions.

const openVersion = async (t, options) => {
    const app = await openApp(t, options);
    const { id } = await app.notes().createNote({ title: 'Plan', content: 'buy bread' });
    const version = await app.notes().createImprovement(id, { content: 'Bread, please', title: 'Polite', label: 'Polite', optionId: 'agent' });
    await app.notes().setActiveVariant(id, version.id);
    await app.run(500);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(500);
    assert.equal(screen.text(), 'Bread, please');
    const stored = async () => plain((await app.device.db.getNoteById('alice', id)).improvements.find((imp) => imp.id === version.id).content).trim();
    const brings = async (content) => {
        const now = (await app.device.db.getNoteById('alice', id)).improvements.find((imp) => imp.id === version.id);
        await app.run(50);
        const { encrypt } = app.device.load('src/crypto/encryption.ts');
        await app.device.db.saveImprovementLocal('alice', { ...now, encrypted_content: await encrypt(content), updated_at: new Date().toISOString() }, { throwOnError: true });
    };
    return { app, id, version, screen, stored, brings };
};

for (const e2ee of [false, true]) {
    const how = e2ee ? ' (end-to-end encryption on)' : '';
    test(`a version changed elsewhere is shown, and typing in it keeps both${how}`, async (t) => {
        const { app, screen, stored, brings } = await openVersion(t, { e2ee });
        await brings('<p>Bread, please</p><p>And milk</p>');
        await refresh(app);
        assert.equal(screen.text(), 'Bread, please\nAnd milk');
        await brings('<p>Bread, please</p><p>And milk</p><p>And tea</p>');
        await screen.type(' Now', 0);
        await app.run(2000);
        assert.equal(await stored(), 'Bread, please Now\nAnd milk\nAnd tea');
        await screen.focus(false);
        await app.run(2000);
        assert.equal(screen.text(), 'Bread, please Now\nAnd milk\nAnd tea');
    });
}

/** Swipes the text to the next (1) or previous (-1) version. */
const swipe = async (app, screen, direction) => {
    screen.props.onHorizontalSwipe(direction);
    await app.run(1500);
};

test('the original changed elsewhere while a version is open is the newest one on the way back', async (t) => {
    const { app, id, screen } = await openVersion(t);
    await syncBrings(app, id, { content: '<p>buy bread</p><p>and milk</p>' });
    await refresh(app);
    assert.equal(screen.text(), 'Bread, please');
    await swipe(app, screen, -1);
    assert.equal(screen.text(), 'buy bread\nand milk');
    await screen.back();
    await app.run(500);
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread\nand milk');
});

test('words typed after a transcript came in are there after looking at a version', async (t) => {
    const { app, id } = await openVersion(t);
    const screen = app.screens[0];
    await swipe(app, screen, -1);
    screen.find('VoiceRecorder').props.onFinish({ uri: 'file:///cache/voice.m4a', duration: 4 }, true);
    await app.run(1500);
    app.answer(HEARD);
    await app.run(2000);
    assert.equal(count(screen.text(), HEARD), 1, screen.text());
    await screen.type(' ZZmore');
    await app.run(1500);
    await screen.focus(false);
    await swipe(app, screen, 1);
    assert.equal(screen.text(), 'Bread, please');
    await swipe(app, screen, -1);
    assert.equal(count(screen.text(), 'ZZmore'), 1, screen.text());
    await screen.type('!');
    await app.run(1500);
    assert.equal(count(plain(await app.stored(id)), 'ZZmore!'), 1);
});

test('letters typed while a version switch is saving stay in the text they were typed in', async (t) => {
    const { app, id, screen, stored } = await openVersion(t);
    const hold = () => {
        let open;
        const gate = new Promise((resolve) => { open = resolve; });
        app.device.hook.before = async (sql) => { if (/INSERT INTO note/.test(sql)) await gate; };
        return () => { app.device.hook.before = null; open(); };
    };
    await screen.type(' E');
    let release = hold();
    screen.props.onHorizontalSwipe(-1);
    await app.run(200);
    await screen.type('DORG');
    release();
    await app.run(2000);
    assert.equal(await stored(), 'Bread, please EDORG');
    assert.equal(screen.text(), 'buy bread');

    await screen.type(' E');
    release = hold();
    screen.props.onHorizontalSwipe(1);
    await app.run(200);
    await screen.type('DORG');
    release();
    await app.run(2000);
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread EDORG');
    assert.equal(screen.text(), 'Bread, please EDORG');
});

test('letters that reach the page while Done is saving are saved too', async (t) => {
    const { app, id, screen } = await openNote(t, 'buy bread');
    await screen.type(' E');
    const release = holdNoteWrites(app);
    await screen.done();
    await app.run(100);
    screen.page().type('DORG');
    release();
    await app.run(100);
    await screen.back();
    for (let i = 0; i < 20 && !screen.left; i += 1) await app.run(100);
    assert.ok(screen.left);
    assert.equal(plain(await app.stored(id)).trim(), 'buy bread EDORG');
});

for (const page of ['never ready', 'ready late', 'ready', 'never ready and Back at once']) {
    test(`a handwritten note started from the home screen keeps its drawing on Done, the page ${page}`, async (t) => {
        const app = await openApp(t);
        const screen = await app.open({ initialDrawing: true });
        if (page === 'ready') await screen.ready();
        await app.run(500);
        const { DrawingEditor } = app.device.load('src/drawing/DrawingEditor.tsx');
        const { hasDrawing } = app.device.load('src/drawing/drawingFormat.ts');
        const canvas = screen.find(DrawingEditor);
        assert.ok(canvas?.props.document, 'the canvas is open');
        const { id } = canvas.props.document;
        canvas.props.onSave({
            id, width: 400,
            strokes: [{ tool: 'pen', color: '#1E88E5', size: 4, points: [[10, 10, 0.5], [40, 60, 0.5], [90, 20, 0.5]] }],
        });
        if (page.endsWith('Back at once')) await screen.back(); else await app.run(300);
        if (page === 'ready late') await screen.ready();
        await app.run(4000);
        assert.equal(app.list().length, 1, `the note is in the list (${app.logs.filter((line) => /drawing/i.test(line)).join('; ')})`);
        const saved = await app.stored(app.list()[0].id);
        assert.ok(hasDrawing(saved, id), 'the note holds the drawing');
        assert.equal(saved.split('vaulto-drawing=').length - 1, 1, 'once');
        if (!screen.left) await screen.back();
        await app.run(2000);
        assert.ok(screen.left);
        assert.equal(app.list().length, 1, 'and is still there after Back');
    });
}
