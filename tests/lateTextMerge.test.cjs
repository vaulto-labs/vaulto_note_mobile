// A text comes (a transcript, another device, another version) while the person's own keys are
// on their way from the page: both stay, each once, in the version they belong to. Production
// screen, editor, hook and database (tests/noteScreenApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const HEARD = 'and so my fellow americans';
const TASKS = '- [ ] Checkmilk tomorrow\n- [ ] Checkbank on Friday';
const LIST = '- Point one\n- Point two';
const plain = (html) => (html ?? '').replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '')
    .replace(/^\s*- (\[[ x]\] )?/gm, '').replace(/\n+/g, '\n').trim();
const count = (text, part) => text.split(part).length - 1;
/** Task items as Tiptap writes them, unlike the HTML it was given. */
const asTiptap = (html) => html
    .replace(/<li\b[^>]*data-checked="(true|false)"[^>]*>(?:<label>.*?<\/label>)?(?:<div>)?/g,
        '<li data-checked="$1" data-type="taskItem"><label><input type="checkbox"><span></span></label><div>')
    .replace(/(<\/div>)?<\/li>/g, '</div></li>');

const start = async (t, { original = '<p>start</p>', version, versionOpen = false, tiptap }) => {
    const app = await openApp(t);
    app.newEditorEachRender = true;
    if (tiptap) app.tiptap = tiptap;
    const { id } = await app.notes().createNote({ title: 'Plan', content: original });
    const made = version && await app.notes().createImprovement(id, { content: version, title: 'Short', label: 'Short', optionId: 'agent' });
    await app.notes().setActiveVariant(id, versionOpen ? made.id : null);
    await app.run(300);
    const screen = await app.open({ noteId: id });
    const saved = async () => {
        const note = await app.device.db.getNoteById('alice', id);
        return { original: plain(note.content), version: plain(note.improvements?.[0]?.content) };
    };
    return { app, id, made, screen, saved };
};
const record = async (app, screen) => {
    screen.find('VoiceRecorder').props.onFinish({ uri: 'file:///cache/voice.m4a', duration: 4 }, true);
    await app.run(1500);
};

for (const pageLag of [100, 1000]) for (const from of ['a transcript', 'another device']) for (const versionOpen of [false, true]) {
    if (versionOpen && from === 'a transcript') continue;
    test(`a late key of the ${versionOpen ? 'version' : 'original'} that was left stays beside ${from} (page ${pageLag} ms)`, async (t) => {
        const { app, id, made, screen, saved } = await start(t, { version: '<p>Short</p>', versionOpen });
        await screen.ready();
        await app.run(800);
        if (from === 'a transcript') await record(app, screen);
        app.pageLag = pageLag;
        const activeId = () => screen.find('VersionsSheet').props.activeId;
        const left = activeId();
        screen.props.onHorizontalSwipe(versionOpen ? -1 : 1);
        for (let i = 0; i < 400 && activeId() === left; i += 1) await app.run(20, 20);
        assert.notEqual(activeId(), left, 'switched');
        if (from === 'a transcript') app.answer(HEARD);
        else if (versionOpen) void app.notes().updateImprovement(id, made.id, { content: `<p>Short</p><p>${HEARD}</p>` });
        else void app.notes().updateNoteWith(id, (note) => ({ content: `${note.content}<p>${HEARD}</p>` }));
        for (let i = 0; i < 20; i += 1) await settle();
        const own = versionOpen ? 'Short' : 'start';
        assert.equal(screen.text(), own, 'the page still shows the text that was left');
        screen.page().type(' KEY', 0);
        await app.run(15000);
        const { original, version } = await saved();
        const [mine, other] = versionOpen ? [version, original] : [original, version];
        assert.equal(mine, `${own} KEY\n${HEARD}`);
        assert.equal(other, versionOpen ? 'start' : 'Short');
        assert.equal(screen.text(), other, 'on screen');
    });
}

for (const pageLag of [100, 1000, 3000]) for (const wait of [20, 400, 1500]) {
    test(`a version chosen ${wait} ms after a transcript came, the page has not taken it yet (page ${pageLag} ms)`, async (t) => {
        const { app, screen, saved } = await start(t, { version: '<p>Short</p>' });
        await screen.ready();
        await app.run(800);
        await record(app, screen);
        app.pageLag = pageLag;
        app.reportLag = pageLag;
        await screen.focus();
        for (const key of ' one') { screen.page().key(key); await app.run(100, 20); }
        app.answer(HEARD);
        await settle();
        for (const key of ' two') { screen.page().key(key); await app.run(wait / 4, 5); }
        await screen.focus(false);
        screen.props.onHorizontalSwipe(1);
        await app.run(40000, 100);
        const { original, version } = await saved();
        assert.equal(original, `start one two\n${HEARD}`);
        assert.equal(version, 'Short');
        assert.equal(screen.text(), 'Short', 'on screen');
    });
}

for (const pageLag of [20, 300]) for (const every of [120, 350]) {
    test(`typing goes on while a transcript comes in: a key every ${every} ms, page ${pageLag} ms`, async (t) => {
        const { app, screen, saved } = await start(t, {});
        await screen.ready();
        await app.run(500);
        await record(app, screen);
        app.pageLag = pageLag;
        await screen.focus();
        const keys = [...' the quick brown fox jumps over the dog'];
        for (const [index, key] of keys.entries()) {
            if (index === 30) app.answer(HEARD);
            screen.page().type(key, 0);
            await settle();
            await app.run(every, 20);
        }
        await app.run(12000);
        await screen.focus(false);
        await app.run(6000);
        const { original } = await saved();
        for (const [where, text] of [['saved', original], ['on screen', screen.text()]]) {
            assert.equal(count(text, HEARD), 1, `${where}: the transcript, once: ${text}`);
            assert.equal(count(text, 'start'), 1, `${where}: the paragraph, once: ${text}`);
            assert.ok(text.includes('start the quick brown fox jumps over the dog'), `${where}: every key: ${text}`);
        }
    });
}

for (const [name, original, version, versionOpen] of [
    ['a Markdown checklist, a version chosen', TASKS, '<p>Short words</p>', false],
    ['a version with a Markdown checklist, the original chosen', '<p>Long words</p>', TASKS, true],
    ['a version with a Markdown list, the original chosen', '<p>Long words</p>', LIST, true],
]) {
    test(`before the page is ready: ${name}`, async (t) => {
        const { app, made, screen, saved } = await start(t, { original, version, versionOpen, tiptap: asTiptap });
        await app.run(300);
        screen.find('VersionsSheet').props.onSelect(versionOpen ? 'original' : made.id);
        await settle();
        await app.run(1500);
        await screen.ready();
        await app.run(12000);
        assert.deepEqual(await saved(), { original: plain(original), version: plain(version) });
        assert.equal(plain(screen.page().html()), plain(versionOpen ? original : version), 'on screen');
    });
}

test('a transcript for a Markdown checklist before the page is ready stays and is shown', async (t) => {
    const { app, screen, saved } = await start(t, { original: TASKS, tiptap: asTiptap });
    await app.run(300);
    await record(app, screen);
    app.answer(HEARD);
    await settle();
    await app.run(2500);
    await screen.ready();
    await app.run(12000);
    assert.equal(count((await saved()).original, HEARD), 1, 'saved');
    assert.equal(count(plain(screen.page().html()), HEARD), 1, 'on screen');
});
