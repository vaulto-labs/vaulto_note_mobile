// Drawings and pictures in both exports ("Export notes", "Export for Obsidian"),
// with the app's own drawing format, HTML-to-Markdown conversion and import; only
// the renderer, the file system and the database are faked. The Obsidian export
// once searched for drawings by a pattern no real drawing matched (the SVG in its
// src quotes attributes with '): all of them were gone and nobody was told.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const JSZip = require('jszip');

const root = path.join(__dirname, '..');
const files = new Map(); // uri -> data
const present = new Set(); // recordings on this device
let shared = [];
let picked = null;
let render = () => [{ base64: Buffer.from('PNG').toString('base64') }];

const stubs = {
    'react-native': { NativeModules: {}, Platform: { OS: 'ios' }, StyleSheet: { create: (styles) => styles }, AppState: { currentState: 'active' } },
    'expo-file-system/legacy': {
        cacheDirectory: 'file:///cache/',
        EncodingType: { Base64: 'base64' },
        getInfoAsync: async (uri) => (files.has(uri) || present.has(uri) ? { exists: true, isDirectory: false, size: 100 } : { exists: false }),
        deleteAsync: async (uri) => { files.delete(uri); },
        makeDirectoryAsync: async () => undefined,
        readDirectoryAsync: async () => [],
        moveAsync: async ({ from, to }) => { files.set(to, files.get(from)); files.delete(from); },
        getFreeDiskStorageAsync: async () => 1e12,
        writeAsStringAsync: async (uri, data) => { files.set(uri, data); },
        readAsStringAsync: async (uri) => files.get(uri),
    },
    'expo-sharing': { shareAsync: async (uri) => { shared.push(files.get(uri)); } },
    'expo-document-picker': { getDocumentAsync: async () => picked },
    './AudioService': { AudioService: { readAudioBase64: async () => Buffer.from('....ftypM4A sound').toString('base64') } },
    './DatabaseService': { getVoiceRecordingsLocal: async () => [], noteHasVoiceRecordings: async () => false },
    '../drawing/DrawingCanvas': { renderDrawingForExport: (...args) => render(...args) },
};
const loaded = new Map();
const load = (file) => {
    if (loaded.has(file)) return loaded.get(file).exports;
    const module = { exports: {} };
    loaded.set(file, module);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
    const native = Module.createRequire(file);
    const req = (name) => {
        if (stubs[name]) return stubs[name];
        if (!name.startsWith('.')) return native(name);
        const base = path.resolve(path.dirname(file), name);
        return load(['.ts', '.tsx'].map((ext) => base + ext).find((candidate) => fs.existsSync(candidate)));
    };
    new Function('module', 'exports', 'require', 'setTimeout', code)(module, module.exports, req, () => 0);
    return module.exports;
};
const src = (file) => load(path.join(root, 'src', file));
const { buildDrawingSrc, buildDrawingSvg, upsertDrawingInHtml, DRAWING_MARKER } = src('drawing/drawingFormat.ts');
const { buildAudioEmbedHtml } = src('utils/audioEmbeds.ts');
const { takeNotePictures, embeddedPictureFile } = src('utils/notePictures.ts');
const { formatSkippedPictures, skippedRecordingsNotice, vaultNoteCount } = src('utils/noteTransferFormat.ts');
const service = src('services/notesTransfer.ts');
const t = (_key, fallback, values = {}) => String(fallback).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values[name]));

console.warn = () => undefined;
test.beforeEach(() => {
    files.clear();
    present.clear();
    shared = [];
    render = () => [{ base64: Buffer.from('PNG').toString('base64') }];
});

const stroke = { tool: 'fountain', color: '#1D1D1F', size: 3, points: [10, 10, 0.5, 60, 40, 0.6, 120, 20, 0.5] };
let seq = 0;
const drawing = (text, extra = {}) => ({
    id: `d${++seq}`, width: 400, strokes: [stroke],
    ...(text ? { texts: [{ x: 5, y: 60, size: 18, color: '#112233', text }], recognized: { sig: 's', text } } : {}),
    ...extra,
});
/** An attribute as the editor's getHTML writes it (checked against the app's editor in Chromium). */
const attr = (value) => value.replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;').replace(/"/g, '&quot;');
const img = (doc) => `<img src="${attr(buildDrawingSrc(doc))}">`;
/** As the first versions stored it: everything percent-encoded (encodeURIComponent keeps '). */
const oldImg = (doc) => {
    const [svg, payload] = buildDrawingSrc(doc).slice('data:image/svg+xml;charset=utf-8,'.length).split(DRAWING_MARKER).map(decodeURIComponent);
    return `<img src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}${DRAWING_MARKER}${encodeURIComponent(payload)}">`;
};
const LABELS = ['', "It's Dima's", '"quoted" and \'single\'', '<b>a & b</b> > c', 'ok 🎨👩‍👩‍👧', 'مرحبا بالعالم', 'Bonjour\u00a0!', '100% #tag &amp; `tick`', 'one\ntwo\r\u2028three', "src='x' alt=\"y\" data:image/svg+xml"];

test('every drawing the app stores is found, whatever is written in it and however the tag looks', () => {
    for (const text of LABELS) {
        const doc = drawing(text);
        const tag = img(doc);
        const variants = {
            stored: tag,
            'first format': oldImg(doc),
            'saved in the background': upsertDrawingInHtml('', doc.id, buildDrawingSrc(doc)),
            'src last': tag.replace('<img ', '<img alt="a > b" class=\'x\' '),
            'src first': tag.replace(/>$/, ' alt="a > b" title="" />'),
        };
        for (const [name, html] of Object.entries(variants)) {
            const { html: rest, pictures } = takeNotePictures(`<p>Before</p>${html}<p>After</p>`);
            assert.equal(pictures.length, 1, `${name}: ${text}`);
            assert.equal(pictures[0].kind, 'drawing');
            assert.equal(pictures[0].doc?.id, doc.id, `${name}: ${text}`);
            assert.equal(pictures[0].doc.texts?.[0]?.text ?? '', text, name);
            assert.match(rest, /^<p>Before<\/p><p>!\[picture\]\(vaulto-picture:0\)<\/p>(?:<p><\/p>)?<p>After<\/p>$/);
        }
    }
});

test('only pictures are taken: recordings stay, an empty drawing goes, damaged and cut-off ones are counted', () => {
    const audio = buildAudioEmbedHtml({ path: '/d/a.m4a', duration: 3 });
    const processing = '<img src="data:image/svg+xml;charset=utf-8,%3Csvg%3E" alt="processing" title="vaulto-processing:x">';
    const typed = `<p>typed ${DRAWING_MARKER} &lt;img src=</p>`;
    const kept = `${audio}${processing}${typed}<img src="blob:x">`;
    assert.deepEqual(takeNotePictures(kept), { html: kept, pictures: [] });
    assert.deepEqual(takeNotePictures(`<p>a</p>${img({ id: 'e', width: 400, strokes: [] })}<p>b</p>`), { html: '<p>a</p><p>b</p>', pictures: [] });
    const good = img(drawing('x'));
    const broken = good.replace('%22v%22', '%22v');
    const { pictures } = takeNotePictures(`${broken}${good}<p>x</p>${good.slice(0, -40)}`);
    assert.deepEqual(pictures.map(({ kind, doc }) => [kind, !!doc]), [['drawing', false], ['drawing', true], ['drawing', false]]);
    assert.deepEqual(takeNotePictures(''), { html: '', pictures: [] });
    assert.deepEqual(takeNotePictures(null), { html: '', pictures: [] });
});

test('a very long src is read, and one with no end does not hang', { timeout: 120_000 }, () => {
    const data = 'A'.repeat(3_000_000);
    const pdf = drawing('page', { images: [0, 1].map((page) => ({ x: 0, y: page * 600, width: 400, height: 560, data, thumb: 'BBBB' })) });
    assert.equal(takeNotePictures(`<p>a</p>${img(pdf)}`).pictures[0].doc.images.length, 2);
    for (const junk of [`<img src="data:image/svg+xml,${data}`, `<img ${"a='".repeat(200_000)}`, '<img '.repeat(100_000), `<img src="${"'".repeat(1_000_000)}">`]) {
        assert.ok(takeNotePictures(junk).pictures.length <= 1);
    }
});

test('a pasted picture: kept in the note it is a file, on the web a link', () => {
    assert.deepEqual(embeddedPictureFile('data:image/jpeg;base64,/9j/4AAQ'), { ext: 'jpg', data: '/9j/4AAQ', base64: true });
    assert.deepEqual(embeddedPictureFile("data:image/svg+xml;utf8,%3Csvg xmlns='x'/%3E"), { ext: 'svg', data: "<svg xmlns='x'/>", base64: false });
    assert.equal(embeddedPictureFile('data:image/png;base64,***'), null);
    assert.equal(embeddedPictureFile('data:image/png;base64,'), null);
    assert.equal(embeddedPictureFile('data:image/svg+xml,%E0%A4%A'), null);
    const [web] = takeNotePictures('<img alt="A &amp; B" src="https://x.org/a (1).png?a=1&amp;b=2">').pictures;
    assert.deepEqual([web.url, web.alt], ['https://x.org/a%20%281%29.png?a=1&b=2', 'A & B']);
});

const note = (id, extra = {}) => ({ id, title: id, content: '', created_at: '2026-12-24T10:00:00Z', ...extra });
const unzip = async () => {
    const zip = await JSZip.loadAsync(shared[shared.length - 1], { base64: true, checkCRC32: true });
    const names = Object.values(zip.files).filter((entry) => !entry.dir).map((entry) => entry.name);
    const text = new Map();
    for (const name of names.filter((entry) => entry.endsWith('.md'))) text.set(name, await zip.file(name).async('string'));
    return { zip, names, text, md: [...text.keys()], pictures: names.filter((name) => /\.(png|svg|jpg)$/.test(name)) };
};
/** Every link into attachments/ leads to a file of the archive, and every file is linked. */
const assertLinked = ({ names, text }) => {
    const linked = new Set();
    for (const [name, body] of text) {
        for (const [, target] of body.matchAll(/\]\((attachments\/[^)]*)\)/g)) {
            const entry = path.posix.join(path.posix.dirname(name), decodeURIComponent(target));
            assert.ok(names.includes(entry), `${name} -> ${target}`);
            linked.add(entry);
        }
    }
    assert.deepEqual(names.filter((name) => name.includes('/attachments/') && !linked.has(name)), []);
};

const PNG = 'iVBORw0KGgo=';
/** `drawings`: pictures the archive must hold for the note. */
const mixed = () => [
    note('Text', { content: '<p>one</p><ul><li><p>two</p></li></ul>' }),
    note('Markdown', { content: '# Head\n- [ ] milk' }),
    note('Sketch', { content: `<p>before</p>${img(drawing("Dima's"))}<p>after</p>`, drawings: 1 }),
    note('Two', { content: `${img(drawing('a'))}<p>mid</p>${oldImg(drawing('b'))}`, drawings: 2 }),
    note('ink-1', { title: '', content: `${img(drawing(''))}<p></p>`, drawings: 1 }),
    note('ink-2', { title: '', content: `${img(drawing('<x>'))}<p></p>`, drawings: 1 }),
    note('In a list', { content: `<ul><li><p>item</p>${img(drawing('q"'))}</li></ul><blockquote>${img(drawing('z'))}</blockquote>`, drawings: 2 }),
    note('PDF', { content: img(drawing('', { strokes: [], images: [{ x: 0, y: 0, width: 400, height: 2000, data: PNG, thumb: PNG }] })), drawings: 1 }),
    note('Pasted', { content: `<p>x</p><img src="data:image/png;base64,${PNG}" alt="logo"><img src="https://x.org/a.png" alt="web">`, drawings: 1 }),
    note('Improved', { content: '<p>raw</p>', improvements: [note('v1', { is_active: true, content: `<p>better</p>${img(drawing('v'))}` })], drawings: 1 }),
    note('Voice', { content: `<p>said</p>${buildAudioEmbedHtml({ path: '/d/a.m4a' })}${img(drawing('w'))}`, has_audio: true, audio_file_path: '/d/a.m4a', drawings: 1 }),
    note('voice only', { title: '', has_audio: true, audio_file_path: '/d/b.m4a', content: buildAudioEmbedHtml({ path: '/d/b.m4a' }) }),
    note('voice elsewhere', { title: '', has_audio: true, audio_remote: 1 }),
    note('Title only'),
];

for (const includeAudio of [false, true]) {
    test(`Obsidian${includeAudio ? ' with recordings' : ''}: as many notes and drawings in the archive as there are in the app`, async () => {
        present.add('file:///d/a.m4a').add('file:///d/b.m4a');
        const notes = mixed();
        const drawings = notes.reduce((sum, { drawings: count = 0 }) => sum + count, 0);
        const result = await service.exportNotesAsVault(notes, { includeAudio, userId: 'u', t });
        const archive = await unzip();
        assert.equal(archive.md.length, notes.length);
        assert.equal(archive.pictures.length, drawings);
        assert.deepEqual([result.exported, result.drawings, result.skippedPictures], [notes.length, drawings, []]);
        assertLinked(archive);
        const all = [...archive.text.values()].join('\n');
        assert.doesNotMatch(all, /vaulto-picture|vaulto-drawing|\/d\/|Drawing \(kept/);
        const body = (title) => [...archive.text].find(([name]) => name.endsWith(`/${title}.md`))[1].split('---\n\n')[1];
        assert.equal(body('Sketch'), 'before\n![Drawing](attachments/Sketch%20-%20Drawing.png)\nafter\n');
        assert.match(body('Pasted'), /^x\n!\[logo\]\(attachments\/Pasted\.png\)\n!\[web\]\(https:\/\/x\.org\/a\.png\)\n$/);
        // The number said before the export is the number of files in it.
        const { noteIds } = await service.planNotesAudio(notes, 'u');
        const plan = service.planNotesExport(notes, noteIds, true);
        assert.deepEqual([vaultNoteCount(plan), plan.drawings, plan.skippedNoContent], [result.exported, drawings, 0]);
    });
}

test('the plain export holds the same drawings', async () => {
    const notes = mixed();
    const drawings = notes.reduce((sum, { drawings: count = 0 }) => sum + count, 0);
    const result = await service.exportNotesAsZip(notes, {});
    const archive = await unzip();
    assert.equal(archive.pictures.length, drawings);
    assert.deepEqual([result.drawings, result.skippedPictures], [drawings, []]);
    assert.equal(service.planNotesExport(notes, []).drawings, drawings);
    assert.match(archive.text.get('Pasted.md'), /!\[web\]\(https:\/\/x\.org\/a\.png\)/);
});

test('a drawing that cannot be written: the note is in the archive, says so, and the user is told', async () => {
    const broken = img(drawing('x')).replace('%22v%22', '%22v');
    const notes = [
        note('Damaged', { content: `<p>text</p>${broken}${broken}` }),
        note('only', { title: '', content: broken }),
        note('Bad picture', { content: '<img src="data:image/png;base64,***">' }),
        note('Fine', { content: img(drawing('ok')) }),
    ];
    const result = await service.exportNotesAsVault(notes, { t });
    const archive = await unzip();
    assert.equal(archive.md.length, 4);
    assert.equal(archive.pictures.length, 1);
    assert.equal([...archive.text.values()].join('').split('*Drawing (kept in Vaulto)*').length - 1, 4);
    assert.equal(vaultNoteCount(service.planNotesExport(notes, [], true)), 4);
    assert.equal(formatSkippedPictures(skippedRecordingsNotice(result.skippedPictures), t), [
        'Drawings and pictures not included in the export: 4. They stay in Vaulto on this device.',
        '• “Damaged” (pictures: 2): could not be read',
        '• “Vaulto note 2026-12-24”: could not be read',
        '• “Bad picture”: could not be read',
    ].join('\n'));
    const plain = await service.exportNotesAsZip(notes, {});
    assert.deepEqual([plain.drawings, plain.skippedPictures.length], [1, 4]);
});

test('without the renderer a drawing goes in as an SVG, the whole of it', async () => {
    render = () => { throw new Error('No surface for export'); };
    const pages = drawing('last page', { strokes: [], images: [0, 1, 2].map((page) => ({ x: 0, y: page * 600, width: 400, height: 560, data: `${PNG.slice(0, -1)}${page}`, thumb: 'thumb' })) });
    pages.texts[0].y = 1700;
    const result = await service.exportNotesAsVault([note('PDF', { content: img(pages) })], { t });
    assert.deepEqual([result.drawings, result.skippedPictures], [1, []]);
    const { zip, pictures } = await unzip();
    const svg = await zip.file(pictures[0]).async('string');
    assert.match(pictures[0], /\/PDF - Drawing\.svg$/);
    assert.equal(svg.match(/<image /g).length, 3);
    assert.match(svg, /last page/);
    assert.doesNotMatch(svg, /thumb|url\(#f\)/);
    // The note's own preview stays light.
    assert.match(buildDrawingSvg(pages), /url\(#f\)/);
});

test('drawings of other versions go in too, one file for a drawing several versions share', async () => {
    const both = drawing('both');
    const notes = [note('Plan', {
        content: `<p>raw</p>${img(both)}${img(drawing('only here'))}`,
        improvements: [note('v1', { is_active: true, content: `<p>better</p>${img(both)}` })],
    })];
    const result = await service.exportNotesAsVault(notes, { t, includeVersions: true });
    const archive = await unzip();
    assert.equal(result.drawings, 2);
    assertLinked(archive);
    const [text] = archive.text.values();
    assert.equal(text.match(/Plan%20-%20Drawing\.png/g).length, 2);
    assert.equal(text.match(/Plan%20-%20Drawing%20%282%29\.png/g).length, 1);
});

test('the archive imports back with every note, drawing-only ones too', async () => {
    const notes = mixed();
    await service.exportNotesAsVault(notes, { t });
    files.set('file:///cache/vault.zip', shared[0]);
    picked = { canceled: false, assets: [{ name: 'vault.zip', uri: 'file:///cache/vault.zip', size: 1000 }] };
    const back = await service.pickNotesToImport();
    assert.equal(back.notes.length, notes.length);
    assert.equal(back.problems.notImported, 0);
    // The import rejects a note with neither: none is.
    assert.ok(back.notes.every(({ title, content }) => title || content));
    assert.equal(back.notes.find(({ title }) => title === 'Sketch').content, 'before\n![Drawing](attachments/Sketch%20-%20Drawing.png)\nafter');
    assert.equal(back.notes.filter(({ title, content }) => /^Vaulto note 2026-12-24/.test(title) && /^!\[Drawing\]/.test(content)).length, 2);
});
