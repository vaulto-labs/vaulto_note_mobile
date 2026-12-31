/**
 * Note editor logic: Undo/Redo steps (the editor's echo of loaded content is
 * replaced only once, right after a load), the Title -> text handoff, and the
 * content/title rules behind blank notes and checklist titles.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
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

const {
    HISTORY_ECHO_WINDOW_MS,
    isHistoryEchoExpected,
    pushHistoryStep,
    recordHistoryChange,
} = require('../.test-build/editor/utils/editHistory');
const { splitTitleHandoffText, titleHandoffEndsAt } = require('../.test-build/editor/utils/titleHandoff');
const {
    isEditorEchoOf,
    hasMeaningfulRichContent,
    deriveAutoTitleFromPlainText,
    stripLeadingListMarker,
} = require('../.test-build/editor/utils/richContent');
const { stripStoredTitleMarkdown } = require('../.test-build/editor/utils/markdownUtils');

const seeded = (content, title = 'T') => ({ history: [{ title, content }], index: 0 });
const record = (history, content, echoExpected, title = 'T') => recordHistoryChange(
    history,
    { title, content },
    { echoExpected, isEcho: isEditorEchoOf }
);

const ACCEPTED_MARKDOWN = '- [ ] Milk\n- [ ] Bread';
const EDITOR_RENDERING = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Milk</p></div></li><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Bread</p></div></li></ul>';
const UNDERLINED = EDITOR_RENDERING.replace('<p>Milk</p>', '<p><u>Milk</u></p>');

test('the echo right after a load replaces the step (Undo stays off)', () => {
    const result = record(seeded(ACCEPTED_MARKDOWN), EDITOR_RENDERING, true);
    assert.equal(result.kind, 'echo');
    assert.equal(result.history.index, 0);
    assert.equal(result.history.history.length, 1);
    assert.equal(result.history.history[0].content, EDITOR_RENDERING);
});

test('a formatting-only edit is a step when no echo is expected', () => {
    // Even when the comparison would call it an echo, only a load expects one.
    const result = recordHistoryChange(
        seeded(ACCEPTED_MARKDOWN),
        { title: 'T', content: UNDERLINED },
        { echoExpected: false, isEcho: () => true }
    );
    assert.equal(result.kind, 'step');
    assert.equal(result.history.index, 1);
    assert.equal(result.history.history[0].content, ACCEPTED_MARKDOWN);
});

test('many formatting edits then a ticked box: one Undo goes back one edit', () => {
    let history = seeded(ACCEPTED_MARKDOWN);
    // The load's echo, then underline, highlight, indent and a tick.
    history = record(history, EDITOR_RENDERING, true).history;
    const edits = [
        UNDERLINED,
        UNDERLINED.replace('<p>Bread</p>', '<p><mark data-color="#FFFFBA">Bread</mark></p>'),
        UNDERLINED.replace('<p>Bread</p>', '<p><mark data-color="#FFFFBA">Bread</mark></p>').replace('data-checked="false"', 'data-checked="true"'),
    ];
    edits.forEach((content) => {
        history = record(history, content, false).history;
    });
    assert.equal(history.history.length, 4);
    assert.equal(history.index, 3);
    // Undo once: the step before the tick, with all formatting kept.
    assert.equal(history.history[history.index - 1].content, edits[1]);
});

test('identical title and text is not a step; a title change is', () => {
    const base = seeded('<p>a</p>');
    assert.equal(record(base, '<p>a</p>', false).kind, 'unchanged');
    const titled = record(base, '<p>a</p>', true, 'New title');
    assert.equal(titled.kind, 'step');
    assert.equal(titled.history.history[1].title, 'New title');
});

test('a step after Undo drops the Redo tail', () => {
    let history = seeded('<p>a</p>');
    history = record(history, '<p>ab</p>', false).history;
    history = record(history, '<p>abc</p>', false).history;
    history = { ...history, index: 1 };
    const result = record(history, '<p>abX</p>', false);
    assert.deepEqual(result.history.history.map((entry) => entry.content), ['<p>a</p>', '<p>ab</p>', '<p>abX</p>']);
    assert.equal(result.history.index, 2);
});

test('history keeps at most the limit of steps', () => {
    let history = seeded('0');
    for (let i = 1; i <= 60; i += 1) {
        history = pushHistoryStep(history, { title: '', content: String(i) }, 50);
    }
    assert.equal(history.history.length, 50);
    assert.equal(history.index, 49);
    assert.equal(history.history[49].content, '60');
});

test('the echo expectation lapses', () => {
    assert.equal(isHistoryEchoExpected(undefined, 1000), false);
    assert.equal(isHistoryEchoExpected(1000, 1000 + HISTORY_ECHO_WINDOW_MS), true);
    assert.equal(isHistoryEchoExpected(1000, 1001 + HISTORY_ECHO_WINDOW_MS), false);
});

test('characters typed into the title after Enter move to the text', () => {
    assert.deepEqual(splitTitleHandoffText('Shopping', '', 'Shoppingm'), { moved: 'm' });
    // The input still shows the moved "m": only the new key moves.
    assert.deepEqual(splitTitleHandoffText('Shopping', 'm', 'Shoppingmi'), { moved: 'i' });
    // The input was reset to the title in between.
    assert.deepEqual(splitTitleHandoffText('Shopping', 'm', 'Shoppingi'), { moved: 'i' });
    // The reset itself, or nothing new.
    assert.deepEqual(splitTitleHandoffText('Shopping', 'm', 'Shopping'), { moved: '' });
    assert.deepEqual(splitTitleHandoffText('Shopping', 'm', 'Shoppingm'), { moved: '' });
    // Keys still belong to the text while focus has not moved, and shortly after.
    assert.equal(titleHandoffEndsAt(1000, null), 9000);
    assert.equal(titleHandoffEndsAt(1000, 1050), 3050);
    assert.equal(titleHandoffEndsAt(1000, 6000), 8000);
    // Real title edits end the handoff.
    assert.equal(splitTitleHandoffText('Shopping', '', 'Shoppin'), null);
    assert.equal(splitTitleHandoffText('Shopping', '', 'XShopping'), null);
    assert.deepEqual(splitTitleHandoffText('', '', 'q'), { moved: 'q' });
});

test('an empty checklist item is not content (no blank notes in the list)', () => {
    const emptyTask = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p></p></div></li></ul>';
    assert.equal(hasMeaningfulRichContent(emptyTask), false);
    assert.equal(hasMeaningfulRichContent(emptyTask.replace('<p></p>', '<p>Milk</p>')), true);
    assert.equal(hasMeaningfulRichContent('<p></p>'), false);
});

test('titles derived from a checklist carry no checkbox or list marker', () => {
    assert.equal(deriveAutoTitleFromPlainText('☐ Milk bread xyz\n☑ Eggs'), 'Milk bread xyz');
    assert.equal(deriveAutoTitleFromPlainText('☐Milk'), 'Milk');
    assert.equal(deriveAutoTitleFromPlainText('- [x] Milk'), 'Milk');
    assert.equal(deriveAutoTitleFromPlainText('1. Call Anna'), 'Call Anna');
    assert.equal(stripLeadingListMarker('  • ☐ Bread'), 'Bread');
    assert.equal(stripLeadingListMarker('2026 plan'), '2026 plan');
    assert.equal(stripStoredTitleMarkdown('☐ Milk bread xyz'), 'Milk bread xyz');
});

test('a guest voice note is titled from its first sentence or clause, on the device', () => {
    const { deriveTitleFromTranscript } = require('../.test-build/editor/utils/richContent');
    assert.equal(deriveTitleFromTranscript('Call Anna about the launch. She wants Thursday.'), 'Call Anna about the launch');
    assert.equal(deriveTitleFromTranscript('купить молоко и хлеб'), 'Купить молоко и хлеб');
    assert.equal(
        deriveTitleFromTranscript('Ideas for the weekend trip, we could go hiking near the lake and then have dinner in town'),
        'Ideas for the weekend trip',
    );
    assert.equal(
        deriveTitleFromTranscript('So yesterday I was thinking that maybe we should finally move the whole team offsite somewhere'),
        '',
    );
    assert.equal(deriveTitleFromTranscript('明天下午三点和产品团队开会讨论新版本的发布计划以及市场推广的安排，还要准备演示'), '');
    assert.equal(deriveTitleFromTranscript('明天开会，讨论发布'), '明天开会，讨论发布');
    assert.equal(deriveTitleFromTranscript('#work Ship the beta?'), 'Ship the beta');
    assert.equal(deriveTitleFromTranscript('   '), '');
    // A short voice note is not said twice, as its title and as its text.
    const { titleBesideText } = require('../.test-build/editor/utils/richContent');
    assert.equal(titleBesideText('Book the library room', 'book the library room.'), '');
    assert.equal(titleBesideText('Купить молоко', 'Купить молоко. И хлеб.'), 'Купить молоко');
});
test('a spoken opening ("And so,", "Ну, короче,") does not become the voice note title', () => {
    const { deriveTitleFromTranscript } = require('../.test-build/editor/utils/richContent');
    assert.equal(
        deriveTitleFromTranscript('And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country.'),
        'My fellow Americans',
    );
    assert.equal(deriveTitleFromTranscript('Well, okay, call Anna about the launch.'), 'Call Anna about the launch');
    assert.equal(deriveTitleFromTranscript('Ну, короче, купить молоко и хлеб'), 'Купить молоко и хлеб');
    assert.equal(deriveTitleFromTranscript('So, okay.'), '');
    assert.equal(deriveTitleFromTranscript('And so, um, so, well, then, yes, right'), '');
    // Content words are kept even next to connectives.
    assert.equal(deriveTitleFromTranscript('So the plan for Monday.'), 'So the plan for Monday');
    assert.equal(deriveTitleFromTranscript('Итак, план на понедельник: созвон и отчёт'), 'План на понедельник: созвон и отчёт');
    assert.equal(deriveTitleFromTranscript('В общем, купить молоко.'), 'Купить молоко');
    // A hyphen glued to a number is a minus, not a dash after the opening.
    assert.equal(deriveTitleFromTranscript('So -5 degrees tomorrow, take the coat.'), 'So -5 degrees tomorrow, take the coat');
    assert.equal(deriveTitleFromTranscript('So - call Anna.'), 'Call Anna');
    // Words that are connectives elsewhere but carry the meaning of a title stay.
    assert.equal(deriveTitleFromTranscript('Then and now, a photo essay.'), 'Then and now, a photo essay');
    assert.equal(deriveTitleFromTranscript('Now and then, I think of you.'), 'Now and then, I think of you');
    assert.equal(deriveTitleFromTranscript('Вот так вот, жизнь.'), 'Вот так вот, жизнь');
    assert.equal(deriveTitleFromTranscript('А, Б и В варианты.'), 'А, Б и В варианты');
});
test('voice titles keep numeric time and decimal dots without merging separate sentences', () => {
    const { deriveTitleFromTranscript } = require('../.test-build/editor/utils/richContent');
    assert.equal(deriveTitleFromTranscript('Tomorrow at 3.15. Call Anna.'), 'Tomorrow at 3.15');
    assert.equal(deriveTitleFromTranscript('Budget 3.50 euros. Buy milk.'), 'Budget 3.50 euros');
    assert.equal(deriveTitleFromTranscript('Release v2.0 tomorrow. Send notes.'), 'Release v2.0 tomorrow');
    assert.equal(deriveTitleFromTranscript('Hello!Next step.'), 'Hello');
});

test('rapid typing: a delayed screen echo must not replace newer WebView text', () => {
    const { consumeEditorEcho } = require('../.test-build/editor/utils/editHistory');
    const pending = ['a', 'ab', 'abc'];
    assert.equal(consumeEditorEcho(pending, 'ab', false), true);
    assert.deepEqual(pending, ['abc']);
    assert.equal(consumeEditorEcho(pending, 'abc', false), true);
    assert.equal(consumeEditorEcho(pending, 'ab', false), false, 'undo is a real load');
    pending.push('abc');
    assert.equal(consumeEditorEcho(pending, 'abc', true), false, 'explicit reload wins');
    assert.deepEqual(pending, []);
});
