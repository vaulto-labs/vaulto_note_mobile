// Keeping both texts when a stored note changed while it was open
// (src/utils/openNoteText.ts). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { phone } = require('./localWritesApp.cjs');

const device = phone();
test.after(() => device.close());
const { mergeNoteText, editDuringLoads, isEditOfTextBefore, textToStore, openTextOf, isSameText } = device.load('src/utils/openNoteText.ts');

const p = (...lines) => lines.map((line) => `<p>${line}</p>`).join('');
const merge = (base, mine, theirs) => mergeNoteText({ base, mine, theirs });
const HEARD = 'and so my fellow americans ask not what your country can do for you';

test('one changed side is taken as it is', () => {
    assert.equal(merge(p('a'), p('a', 'b'), p('a')), p('a', 'b'));
    assert.equal(merge(p('a'), p('a'), p('a', 'c')), p('a', 'c'));
    assert.equal(merge('a\n\nb', p('a', 'b'), p('a', 'b', 'c')), p('a', 'b', 'c'), 'the editor\'s form of Markdown is no change');
    assert.equal(merge('# Title\n\n- one\n- two', '# Title\n\n- one\n- two', '# Title'), '# Title');
});

test('deleting everything is kept, unless the note got a text the editor never showed', () => {
    assert.equal(merge(p(HEARD), '<p></p>', p(HEARD)), '<p></p>');
    assert.equal(merge(p(HEARD), '', p(HEARD)), '');
    assert.equal(merge(p('old'), '<p></p>', p('old', HEARD)), p(HEARD));
});

test('typed words and an arrived transcript are both kept, once', () => {
    assert.equal(merge('', p('ZZmore'), HEARD), p('ZZmore', HEARD));
    assert.equal(merge('<p></p>', p('ZZmore', HEARD), HEARD), p('ZZmore', HEARD));
    assert.equal(merge('', p(`ZZmore ${HEARD}`), HEARD), p(`ZZmore ${HEARD}`));
    assert.equal(merge('', HEARD, p('ZZmore', HEARD)), p('ZZmore', HEARD));
    assert.equal(merge('', p(HEARD), p(HEARD)), p(HEARD));
});

test('a typed word is not dropped because the transcript has it too', () => {
    assert.equal(merge('', p('country'), HEARD), p('country', HEARD));
    assert.equal(merge('', p('what your country can do'), p(`${HEARD} and more words that were said`)), p('what your country can do', `${HEARD} and more words that were said`));
    assert.equal(merge('', p('yes I think so'), p('yes')), p('yes I think so', 'yes'));
});

test('changes in different places are both made', () => {
    assert.equal(merge(p('a', 'b', 'c'), p('a1', 'b', 'c'), p('a', 'b', 'c2')), p('a1', 'b', 'c2'));
    assert.equal(merge(p('a', 'b', 'c'), p('b', 'c'), p('a', 'b', 'c', 'd')), p('b', 'c', 'd'), 'a removed line stays removed');
    assert.equal(merge(p('a', 'b'), p('a', 'b', 'mine'), p('theirs', 'a', 'b')), p('theirs', 'a', 'b', 'mine'));
});

test('a line changed on both sides stays in both forms', () => {
    assert.equal(merge(p('a', 'plan'), p('a', 'plan one'), p('a', 'plan two')), p('a', 'plan one', 'plan two'));
    assert.equal(merge(p('a', 'plan'), p('a'), p('a', 'plan two')), p('a', 'plan two'), 'removed here, rewritten there');
});

test('typing goes on over a merged text without repeating it', () => {
    const typed = p('ZZ');
    const both = merge('', typed, HEARD);
    assert.equal(merge(typed, p('ZZmore'), both), p('ZZmore', HEARD));
    assert.equal(merge(typed, p('ZZ', 'next'), both), p('ZZ', 'next', HEARD));
    assert.equal(merge(typed, '<p></p>', both), p(HEARD), 'the typed text is deleted again, the unseen one is not');
});

test('list items merge as items', () => {
    const list = (...items) => `<ul>${items.map((item) => `<li><p>${item}</p></li>`).join('')}</ul>`;
    assert.equal(merge(list('a', 'b'), list('a', 'b', 'mine'), list('theirs', 'a', 'b')), list('theirs', 'a', 'b', 'mine'));
    assert.equal(merge(list('a', 'b'), list('b'), list('a', 'b', 'c')), list('b', 'c'));
    assert.equal(merge('', list('milk 2'), list('milk')), `${list('milk 2')}${list('milk')}`);
    const tasks = (a, b, ...more) => `<ul data-type="taskList">${[a, b].map((on, i) => `<li data-type="taskItem" data-checked="${on}"><label><input type="checkbox"${on ? ' checked="checked"' : ''}><span></span></label><div><p>t${i}</p></div></li>`).join('')}${more.join('')}</ul>`;
    assert.equal(merge(tasks(false, false), tasks(true, false), tasks(false, true)), tasks(true, true), 'ticked here and there');
});

test('drawings, colours and blank lines are kept', () => {
    const drawing = '<img src="data:image/svg+xml;base64,AAAA" alt="vaulto-drawing">';
    assert.equal(merge('', `${p('a')}${drawing}`, HEARD), `${p('a')}${drawing}${p(HEARD)}`);
    const marked = '<p><mark data-color="#fde68a">a</mark></p>';
    assert.equal(merge(p('a'), p('a', 'b'), marked), marked + p('b'));
    assert.equal(merge(p('a', '', 'b'), p('a', '', 'b', 'c'), p('x', 'a', '', 'b')), p('x', 'a', '', 'b', 'c'));
});

test('a drawing beside a text kept as Markdown, or in an empty note, is a change', () => {
    const drawing = '<img src="data:image/svg+xml;base64,AAAA" alt="vaulto-drawing">';
    assert.equal(merge('buy bread', p('buy bread') + drawing, p('buy bread', 'and milk')), p('buy bread') + drawing + p('and milk'));
    assert.equal(merge('buy bread', p('buy bread', 'typed'), p('buy bread') + drawing), p('buy bread', 'typed') + drawing);
    assert.equal(merge('', `<p></p>${drawing}`, HEARD), drawing + p(HEARD));
    assert.equal(isSameText('', drawing), false, 'an empty note that got a drawing is not empty');
    assert.equal(isSameText('buy bread', p('buy bread')), true);
    const { buildAudioEmbedHtml } = device.load('src/utils/audioEmbeds.ts');
    assert.equal(isSameText('a\n![audio](file:///docs/v.enc)', p('a') + buildAudioEmbedHtml({ path: 'file:///docs/v.enc' })), true, 'an audio card has a Markdown form');
});

test('a very long text is merged in reasonable steps', () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    const mine = [...lines]; mine[10] = 'mine';
    const theirs = [...lines, HEARD];
    const expected = [...mine, HEARD];
    assert.equal(merge(p(...lines), p(...mine), p(...theirs)), p(...expected));
});

test('keys typed into the page while loaded texts are on their way to it', () => {
    const blank = '<p></p>';
    assert.equal(editDuringLoads([blank, p(HEARD)], p('k')), p('k', HEARD));
    assert.equal(editDuringLoads([blank, p(HEARD)], p('country')), p('country', HEARD), 'a word the text has too');
    assert.equal(editDuringLoads([blank, p(HEARD)], blank), p(HEARD), 'nothing typed, not there yet');
    assert.equal(editDuringLoads([blank, p(HEARD)], p('k', HEARD)), null, 'typed after it');
    assert.equal(editDuringLoads([blank, p(HEARD)], p(`${HEARD} k`)), null);
    // The first text landed, the one with "k" is still to come.
    const loads = [blank, p(HEARD), p('k', HEARD)];
    assert.equal(editDuringLoads(loads, p(HEARD)), p('k', HEARD));
    assert.equal(editDuringLoads(loads, p(HEARD, 'l')), p('k', HEARD, 'l'));
    assert.equal(editDuringLoads(loads, p('k', HEARD, 'l')), null);
    // Typing went on before any of them landed.
    assert.equal(editDuringLoads([blank, p(HEARD), p('k'), p('k', HEARD)], p('key')), p('key', HEARD));
});

test('keys typed into a version while the page is on its way to another one', () => {
    const original = p('Buy milk tomorrow. Call the bank on Friday.');
    const list = p('Milk', 'Bank on Friday');
    assert.equal(isEditOfTextBefore(original, list, p('Buy milk tomorrow. Call the bank on Friday. k')), true);
    assert.equal(isEditOfTextBefore(original, list, list), false, 'the other version, not an edit');
    assert.equal(isEditOfTextBefore(original, list, p('Milk', 'Bank on Friday k')), false, 'typed into the other version');
    assert.equal(isEditOfTextBefore(list, original, p('Milk k', 'Bank on Friday')), true);
});

test('a save changes the stored title only when it was changed in the editor', () => {
    const open = openTextOf({ title: 'Plan', content: 'a' });
    assert.deepEqual(textToStore(open, { title: 'New plan', content: 'a' }, { title: 'Plan ', content: 'b' }), { title: 'New plan', content: 'b' });
    assert.deepEqual(textToStore(open, { title: 'New plan', content: 'a' }, { title: 'My plan', content: 'b' }), { title: 'My plan', content: 'b' });
    assert.deepEqual(textToStore(open, { title: 'New plan', content: 'a' }, { content: 'b' }), { content: 'b' });
});

test('a save over the text the editor comes from parses nothing', () => {
    const embeds = device.load('src/utils/audioEmbeds.ts');
    const real = embeds.stripTransientAudioEmbedState;
    const open = openTextOf({ title: 'Plan', content: p('a', 'b') });
    let parsed = 0;
    embeds.stripTransientAudioEmbedState = (content) => { parsed += 1; return real(content); };
    try {
        assert.equal(textToStore(open, { title: 'Plan', content: p('a', 'b') }, { title: 'Plan', content: p('a') }).content, p('a'));
    } finally {
        embeds.stripTransientAudioEmbedState = real;
    }
    assert.equal(parsed, 0);
});
