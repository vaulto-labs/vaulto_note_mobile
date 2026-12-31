// Long notes: what is read from them, and how often. No clocks here: counts and equal results.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'react-native') {
        return { Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove() {} }) }, Platform: { OS: 'android', select: (o) => o.android ?? o.default }, StyleSheet: { create: (v) => v }, Text: 'Text', View: 'View' };
    }
    return originalLoad.apply(this, arguments);
};
const { openNewNote } = require('./editorComponent.cjs');

const build = path.join(__dirname, '..', '.test-build', 'longNotes');
const rich = require(path.join(build, 'utils/richContent.js'));
const audio = require(path.join(build, 'utils/audioEmbeds.js'));
const { noteListFacts } = require(path.join(build, 'utils/noteListFacts.js'));
const { rowsWrittenBetween } = require(path.join(build, 'utils/localReadReuse.js'));
const { getEditorSnapshotJs } = require(path.join(build, 'components/editorSnapshot.js'));
const { withFirstPaint, EDITOR_FIRST_PAINT_ID } = require(path.join(build, 'components/editorFirstPaint.js'));

const task = (text, done = false, inner = '') => `<li data-checked="${done}" data-type="taskItem"><label><input type="checkbox"><span></span></label><div><p>${text}</p>${inner}</div></li>`;

test('a checklist of any length becomes Markdown whole, nested lists too', () => {
    const count = 2500;
    const html = `<ul data-type="taskList">${Array.from({ length: count }, (_, i) => task(`item ${i}`, i % 2 === 1)).join('')}</ul>`;
    const lines = rich.richContentToMarkdown(html).split('\n').filter(Boolean);
    assert.equal(lines.length, count);
    assert.match(lines[0], /^- \[ \] item 0$/);
    assert.match(lines[count - 1], new RegExp(`^- \\[x\\] item ${count - 1}$`));
    const nested = rich.richContentToMarkdown(`<ul data-type="taskList">${task('outer', false, `<ul data-type="taskList">${task('inner', true)}</ul>`)}${task('last')}</ul>`);
    assert.deepEqual(nested.split('\n').filter(Boolean).map((line) => line.trim()), ['- [ ] outer', '- [x] inner', '- [ ] last']);
});

test('a card preview of a long note is the one its beginning has', () => {
    const begin = Array.from({ length: 40 }, (_, i) => `<p>Line <strong>${i}</strong> of the note &amp; more</p>`).join('');
    const long = begin + '<p>the rest of a long text</p>'.repeat(8000);
    assert.equal(rich.richContentToPreviewText(long), rich.richContentToPreviewText(begin));
    assert.match(rich.richContentToPreviewText(long), /^Line 0 of the note & more/);
    assert.equal(rich.hasMeaningfulRichContent(long), true);
    assert.equal(rich.hasMeaningfulRichContent('<p> </p>'.repeat(5000)), false);
    assert.equal(rich.hasMeaningfulRichContent(`${'<p></p>'.repeat(5000)}<p>at the very end</p>`), true);
});

test('a drawing is not read as text', () => {
    const picture = `<img src="data:image/png;base64,${'A'.repeat(200000)}">`;
    assert.equal(rich.richContentToPlainText(`<p>before</p>${picture}<p>after</p>`).includes('AAAA'), false);
    assert.match(rich.richContentToPlainText(`<p>before</p>${picture}<p>after</p>`), /before[\s\S]*after/);
    assert.equal(rich.hasMeaningfulRichContent(picture), true);
});

test('recordings are found in a long note, and a text without any is returned as it is', () => {
    const text = '<p>word</p>'.repeat(3000);
    const card = audio.buildAudioEmbedHtml({ path: 'file:///doc/audio/a.m4a', duration: 3 });
    assert.deepEqual(audio.extractAudioEmbedPaths(text), []);
    assert.deepEqual(audio.extractAudioEmbedPaths(text + card + text), ['file:///doc/audio/a.m4a']);
    assert.equal(rich.stripAudioEmbedsFromRichContent(text), text);
});

test('the list reads a note once, and again only when it is another object', () => {
    let reads = 0;
    const note = { id: 'n', title: '', get content() { reads += 1; return '<p>milk #shop</p>'; } };
    assert.deepEqual(noteListFacts(note), { hasContent: true, tags: ['shop'] });
    const once = reads;
    noteListFacts(note);
    assert.equal(reads, once);
    assert.deepEqual(noteListFacts({ id: 'n', title: '', content: '<p>milk #home</p>' }).tags, ['home']);
    assert.deepEqual(noteListFacts({ id: 'e', title: ' ', content: '<p></p>' }), { hasContent: false, tags: [] });
    // Tags of the original count while a version is shown.
    const versions = { id: 'v', title: '', content: '<p>#original</p>', improvements: [{ id: 'i', is_active: true, content: '<p>#version</p>' }] };
    assert.deepEqual([...noteListFacts(versions).tags].sort(), ['original', 'version']);
});

test('rows written between two stamps; unknown when the connection is not the same', () => {
    assert.equal(rowsWrittenBetween('1:10:4', '1:11:4'), 1);
    assert.equal(rowsWrittenBetween('1:10:4', '1:10:4'), 0);
    assert.equal(rowsWrittenBetween('1:10:4', '2:11:4'), null);
    assert.equal(rowsWrittenBetween('1:10:4', '1:11:5'), null);
    assert.equal(rowsWrittenBetween(null, '1:11:4'), null);
});

// ---- The page's push of its text.
const pushingPage = (t, { broken = false } = {}) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const type = (name) => ({ name, create: () => ({ type: type(name), childCount: 0, forEach() {} }) });
    const p = (text) => ({ type: type('paragraph'), text, childCount: 0 });
    const list = (items) => ({ type: type('bulletList'), attrs: {}, marks: [], childCount: items.length, items, forEach: (run) => items.forEach(run) });
    const html = (node) => (node.type.name === 'bulletList' ? `<ul>${(node.items ?? []).map(html).join('')}</ul>` : `<p>${node.text}</p>`);
    const page = { written: [], whole: 0, posts: [], blocks: [] };
    let update = null;
    const editor = {
        schema: { cached: { domSerializer: { serializeNode: (node) => { page.written.push(node.text ?? node.type.name); return broken ? html(node).toUpperCase() : html(node); } } } },
        state: { doc: { forEach: (run) => page.blocks.forEach(run) } },
        getHTML: () => { page.whole += 1; return page.blocks.map(html).join(''); },
        on: (_event, run) => { update = run; },
    };
    const window = { ReactNativeWebView: { postMessage: (data) => page.posts.push(JSON.parse(data).payload) } };
    const document = {
        querySelector: () => ({ editor }),
        createElement: () => ({ innerHTML: '', appendChild(child) { this.innerHTML += child; } }),
    };
    new Function('window', 'document', getEditorSnapshotJs())(window, document);
    return { page, p, list, text: () => page.blocks.map(html).join(''), change: async (blocks) => { page.blocks = blocks; update(); await null; await null; } };
};

test('every change is pushed at once and exactly; only what changed is written anew', async (t) => {
    const { page, p, list, text, change } = pushingPage(t);
    const blocks = [...Array.from({ length: 50 }, (_, i) => p(`line ${i}`)), list(Array.from({ length: 50 }, (_, i) => p(`item ${i}`)))];
    await change(blocks);
    assert.equal(page.posts.at(-1), text());
    const whole = page.whole;
    page.written.length = 0;
    const items = [...blocks[50].items];
    items[7] = p('item 7, edited');
    await change([...blocks.slice(0, 50), list(items)]);
    assert.equal(page.posts.length, 2, 'the last letter does not wait for a pause');
    assert.equal(page.posts.at(-1), text());
    assert.equal(page.whole, whole);
    assert.deepEqual(page.written.filter((name) => name !== 'bulletList'), ['item 7, edited']);
});

test('pieces that differ from the text of the editor are never used', async (t) => {
    const { page, p, text, change } = pushingPage(t, { broken: true });
    await change([p('a')]);
    await change([p('a'), p('b')]);
    assert.equal(page.posts.at(-1), text());
    assert.ok(page.posts.every((html) => !html.includes('<P>')));
});

// ---- The first paint.
const SOURCE = '<html><head><script type="module" crossorigin>run()</script></head><body><div id="root"></div></body></html>';

test('the page draws the note before its editor starts; an unknown page is left as it is', () => {
    const html = withFirstPaint(SOURCE);
    assert.ok(html.includes(EDITOR_FIRST_PAINT_ID));
    assert.ok(html.includes('run()</script>'));
    assert.equal(html.includes('<script type="module"'), false);
    assert.equal(withFirstPaint('<html></html>'), '<html></html>');
    assert.equal(withFirstPaint(SOURCE + SOURCE), SOURCE + SOURCE);
});

test('with nothing to draw, or an error while drawing, the editor starts at once', () => {
    const code = /<script>([\s\S]*?)<\/script>/.exec(withFirstPaint(SOURCE))[1];
    for (const initialContent of ['', undefined, '<p>drawing fails: this page has no elements</p>']) {
        const started = [];
        const held = { textContent: 'run()', parentNode: { replaceChild: (script) => started.push([script.type, script.textContent]) } };
        const document = {
            readyState: 'complete',
            querySelector: () => held,
            getElementById: () => ({}),
            createElement: (name) => { if (name !== 'script') throw new Error('no elements'); return {}; },
        };
        new Function('window', 'document', code)({ contentInjected: true, initialContent }, document);
        assert.deepEqual(started, [['module', 'run()']]);
    }
});

// ---- The editor component.
test('typing asks the page for the text once per pause and does not set the page up again', async (t) => {
    const app = await openNewNote(t, { props: { initialContent: '<p>saved</p>', autoFocus: false } });
    await app.ready();
    await app.loaded();
    await app.run(2000);
    const started = app.pageOptions.initialContent;
    let asked = 0;
    let styles = 0;
    const { bridge } = app;
    const { getHTML, injectCSS } = bridge;
    bridge.getHTML = () => { asked += 1; return getHTML(); };
    bridge.injectCSS = (...args) => { styles += 1; return injectCSS(...args); };
    app.page.view.focus();
    app.focus('page');
    await app.type('twenty letters typed', 40);
    assert.equal(asked, 0);
    await app.run(3000);
    assert.ok(asked <= 1, `asked ${asked} times`);
    assert.equal(styles, 0);
    assert.match(app.saved(), /twenty letters typed/);
    // The start text is a script with the whole note: it is not sent again for every edit.
    assert.equal(app.pageOptions.initialContent, started);
    // A page that replaces a dead one starts with the note as it is now.
    await app.killPage();
    await app.run(100);
    assert.match(app.pageOptions.initialContent, /twenty letters typed/);
});

test('a saved note is drawn by the page before its editor; a new note, behind its field, is not', async (t) => {
    const saved = await openNewNote(t, { props: { initialContent: '<p>saved</p>', autoFocus: false } });
    assert.ok(saved.pageOptions.customSource.includes(EDITOR_FIRST_PAINT_ID));
    t.mock.timers.reset();
    const fresh = await openNewNote(t);
    assert.equal(fresh.pageOptions.customSource.includes(EDITOR_FIRST_PAINT_ID), false);
});
