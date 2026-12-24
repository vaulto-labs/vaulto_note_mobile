const test = require('node:test');
const assert = require('node:assert');
const v = require('../.test-build/markdownVault/markdownVault.js');
const f = require('../.test-build/markdownVault/noteTransferFormat.js');

test('front matter: quoted title, ISO dates, tags without #, id', () => {
    const fm = v.buildFrontMatter({
        id: 'n-1', title: 'Plan: "Q4" \\ budget\nnext', created: '2026-12-01T10:00:00+03:00', updated: 'not a date', tags: ['work', 'идеи'],
    });
    assert.strictEqual(fm, [
        '---',
        'title: "Plan: \\"Q4\\" \\\\ budget\\nnext"',
        'created: 2026-12-01T07:00:00.000Z',
        'tags:',
        '  - "work"',
        '  - "идеи"',
        'id: "n-1"',
        'source: vaulto',
        '---',
        '',
    ].join('\n'));
    assert.match(v.buildFrontMatter({ id: 'x', title: '', tags: [] }), /\ntags: \[\]\n/);
    const back = v.splitFrontMatter(`${fm}Body`);
    assert.strictEqual(back.data.title, 'Plan: "Q4" \\ budget\nnext');
    assert.strictEqual(back.data.id, 'n-1');
    assert.strictEqual(back.body, 'Body');
    assert.strictEqual(v.splitFrontMatter('No front matter\n---\n'), null);
});

test('file names: safe on every OS and as Obsidian links, unique case-insensitively', () => {
    const used = new Set();
    assert.strictEqual(v.vaultFileName('Plan: [Q4] #budget / ^ref?', used), 'Plan Q4 budget ref.md');
    assert.strictEqual(v.vaultFileName('plan q4 budget ref', used), 'plan q4 budget ref 2.md');
    assert.strictEqual(v.vaultFileName('...', used), 'Untitled.md');
    assert.strictEqual(v.vaultFileName('', used), 'Untitled 2.md');
    assert.strictEqual(v.vaultFileName('CON', used), 'CON_.md');
    assert.strictEqual(v.vaultFileName('Покупки на неделю', used), 'Покупки на неделю.md');
    assert.ok(v.vaultFileName('x'.repeat(300), used).length <= 83);
    assert.strictEqual(v.vaultNoteTitle('', '\n- [ ] Buy milk\nmore'), 'Buy milk');
});

test('link paths are percent-encoded per segment', () => {
    assert.strictEqual(v.vaultLinkPath('attachments/Call (1) 2026.m4a'), 'attachments/Call%20%281%29%202026.m4a');
    assert.strictEqual(v.vaultLinkPath('attachments/Звонок.m4a'), 'attachments/%D0%97%D0%B2%D0%BE%D0%BD%D0%BE%D0%BA.m4a');
});

test('drawings become placeholders in order, and links to their pictures', () => {
    const src1 = 'data:image/svg+xml;utf8,%3Csvg%3E%3C/svg%3E#vaulto-drawing=a';
    const src2 = "data:image/svg+xml;utf8,%3Csvg%3E%3C/svg%3E#vaulto-drawing=b";
    const html = `<p>Hi</p><img src="${src1}" alt="d"><p>mid</p><img alt='x' src='${src2}'><img src="photo.png">`;
    const marked = v.markDrawingImages(html);
    assert.deepStrictEqual(marked.srcs, [src1, src2]);
    assert.strictEqual(marked.html, '<p>Hi</p><p>![drawing](vaulto-drawing:0)</p><p>mid</p><p>![drawing](vaulto-drawing:1)</p><img src="photo.png">');
    const { markdown } = v.rewriteVaultLinks('Hi\n![drawing](vaulto-drawing:0)\nmid\n![drawing](vaulto-drawing:1)', {
        drawings: ['attachments/Sketch - Drawing.png', null], drawingMissingText: 'Drawing (kept in Vaulto)', drawingAlt: 'Рисунок',
    });
    assert.strictEqual(markdown, 'Hi\n![Рисунок](attachments/Sketch%20-%20Drawing.png)\nmid\n*Drawing (kept in Vaulto)*');
});

test('recordings: device paths become relative links or a note, never stay in the text', () => {
    const audio = new Map([['/data/user/0/app/files/rec 1.m4a', 'attachments/Call 2026-12-01.m4a']]);
    const result = v.rewriteVaultLinks(
        'Call notes\n![audio](file:///data/user/0/app/files/rec%201.m4a)\n![audio](/data/other.m4a)\n![processing](x)\nend',
        { audio, audioMissingText: 'Recording (kept in Vaulto)' },
    );
    assert.strictEqual(result.markdown, 'Call notes\n![Recording](attachments/Call%202026-12-01.m4a)\n*Recording (kept in Vaulto)*\nend');
    assert.deepStrictEqual(result.linkedAudio, ['file:///data/user/0/app/files/rec%201.m4a']);
    assert.ok(!/\/data\//.test(v.rewriteVaultLinks('![audio](/data/x.m4a)', {}).markdown));
});

test('note file: front matter from #tags, body, recordings, transcript, versions', () => {
    const file = v.buildVaultNote({
        id: 'n1', title: 'Standup #Work', created: '2026-12-01T10:00:00Z', updated: '2026-12-02T10:00:00Z',
        body: 'Discussed #release and #work', transcript: 'um so we discussed the release',
        versions: [{ heading: 'Summary', body: '# Short\nRelease on Friday' }, { heading: 'Empty', body: '  ' }],
        recordings: ['attachments/Standup.m4a'],
    });
    assert.strictEqual(file, [
        '---',
        'title: "Standup #Work"',
        'created: 2026-12-01T10:00:00.000Z',
        'updated: 2026-12-02T10:00:00.000Z',
        'tags:',
        '  - "work"',
        '  - "release"',
        'id: "n1"',
        'source: vaulto',
        '---',
        '',
        'Discussed #release and #work',
        '',
        '## Recordings',
        '',
        '![Recording](attachments/Standup.m4a)',
        '',
        '## Transcript',
        '',
        'um so we discussed the release',
        '',
        '## Other versions',
        '',
        '### Summary',
        '',
        '#### Short',
        'Release on Friday',
        '',
    ].join('\n'));
    // A transcript that is the text itself is not repeated.
    const voice = v.buildVaultNote({ id: 'n2', title: 'Idea', body: 'Buy  a\nboat', transcript: 'buy a boat' });
    assert.ok(!voice.includes('Transcript'));
    assert.ok(voice.endsWith('---\n\nBuy  a\nboat\n'));
    assert.ok(v.buildVaultNote({ id: 'n3', title: '', body: '' }).endsWith('source: vaulto\n---\n'));
});

test('a vault note imports back with its title and text', () => {
    const file = v.buildVaultNote({ id: 'n1', title: 'Покупки', body: '- [ ] молоко #дом' });
    assert.deepStrictEqual(f.parseTextNote(file, 'Покупки.md'), { title: 'Покупки', content: '- [ ] молоко #дом' });
    // Obsidian file with a heading equal to the title and other properties.
    assert.deepStrictEqual(
        f.parseTextNote('---\ntitle: Trip\naliases:\n  - t\n---\n# Trip\nPack bags\n', 'trip.md'),
        { title: 'Trip', content: 'Pack bags' },
    );
    // Front matter without a title: the usual rules.
    assert.deepStrictEqual(f.parseTextNote('---\ntags: [a]\n---\n# Heading\nBody', 'x.md'), { title: 'Heading', content: 'Body' });
});

test('vault folder is named by the local date', () => {
    assert.strictEqual(v.vaultFolderName(new Date(2026, 0, 5, 12)), 'Vaulto notes 2026-01-05');
});

test('text between two leading "---" rules is not taken for properties', () => {
    assert.strictEqual(v.splitFrontMatter('---\nHello there\n---\nWorld'), null);
    assert.deepStrictEqual(f.parseTextNote('---\nHello there\n---\nWorld', 'a.md').content.includes('Hello there'), true);
    // Obsidian's own lists and comments are still properties.
    const back = v.splitFrontMatter('---\ntitle: Plan\ntags:\n- a\n  - b\n# note\naliases:\n---\nBody');
    assert.deepStrictEqual(back, { data: { title: 'Plan' }, body: 'Body' });
});

test('attachment names are one safe path segment, whatever the title', () => {
    assert.strictEqual(v.vaultFileStem('../../etc/passwd'), 'etc passwd');
    assert.strictEqual(v.vaultFileStem('Call 2026/12/23: plan'), 'Call 2026 12 23 plan');
    assert.strictEqual(v.vaultFileStem('..'), 'Untitled');
});

test('a title cut in the middle of an emoji still gives a name a link can be made of', () => {
    const stem = vault.vaultFileStem(`${'x'.repeat(79)}🎙️`);
    assert.strictEqual(stem, 'x'.repeat(79));
    assert.doesNotThrow(() => vault.vaultLinkPath(`attachments/${stem}.m4a`));
});

test('a stored recording with brackets in its name is linked whole', () => {
    const audio = new Map([['/d/Audio (1).opus', 'attachments/Call.ogg']]);
    assert.strictEqual(vault.rewriteVaultLinks('![audio](/d/Audio (1).opus)', { audio }).markdown, '![Recording](attachments/Call.ogg)');
});
