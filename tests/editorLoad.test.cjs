// The editor page is simulated: it may start listening late, answer late, or
// be typed into. What is checked is that a loaded text always ends up shown.
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('module');

const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'react-native') {
        return { Text: () => null, StyleSheet: { flatten: (style) => style, create: (styles) => styles } };
    }
    if (request === 'react') {
        return { createElement: (...args) => ({ args }) };
    }
    return originalLoad.apply(this, arguments);
};
const { editorLoadStep, editorLoadCheckDelay } = require('../.test-build/editor/utils/editorLoad');
const { richContentToEditorHtml } = require('../.test-build/editor/utils/richContent');

const TEXT = '<p>And so, my fellow Americans</p>';
const BLANK = '<p></p>';

// Runs the checks of one load on a page; returns what the page ends up showing.
const load = (page, before = BLANK) => {
    let sent = 1;
    page.receive(TEXT);
    for (let attempt = 0; editorLoadCheckDelay(attempt) !== null; attempt++) {
        page.tick?.(attempt);
        const step = editorLoadStep({ loaded: TEXT, before, shown: page.answer() });
        if (step === 'landed' || step === 'edited') return { step, shown: page.html, sent };
        if (step === 'resend') { page.receive(TEXT); sent++; }
    }
    return { step: 'gave up', shown: page.html, sent };
};
const makePage = (extra = {}) => ({
    html: BLANK,
    listening: true,
    receive(html) { if (this.listening) this.html = html; },
    answer() { return this.listening ? this.html : undefined; },
    ...extra,
});

test('a page that listens shows the text; it is sent once', () => {
    assert.deepEqual(load(makePage()), { step: 'landed', shown: TEXT, sent: 1 });
});

test('a text sent before the page listens is sent again once it answers', () => {
    const page = makePage({ listening: false, tick(n) { if (n >= 6) this.listening = true; } });
    assert.deepEqual(load(page), { step: 'landed', shown: TEXT, sent: 2 });
});

test('what was typed after the load is never written over', () => {
    const page = makePage({ html: '<p>typed</p>', receive() {} });
    assert.deepEqual(load(page), { step: 'edited', shown: '<p>typed</p>', sent: 1 });
});

test('a new note counts as empty in the form the page reports', () => {
    assert.equal(richContentToEditorHtml(''), BLANK);
});

test('checks slow down and end', () => {
    assert.equal(editorLoadCheckDelay(0), 250);
    assert.equal(editorLoadCheckDelay(10), 2000);
    assert.equal(editorLoadCheckDelay(40), null);
});
