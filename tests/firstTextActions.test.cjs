const test = require('node:test');
const assert = require('node:assert/strict');
const {
    EMPTY_FIRST_TEXT_ACTIONS_STATE: EMPTY,
    FIRST_TEXT_ACTIONS_NOTES,
    firstTextActionsDecision: decide,
    finishFirstTextActions,
    hasReadyText,
    hideFirstTextActions,
    initialFirstTextActionsState,
    parseFirstTextActionsState,
} = require('../.test-build/firstTextActions/firstTextActions.js');

const ready = (noteId, busy = false) => ({ noteId, ready: true, busy });

test('a microphone check or a title is not text to act on', () => {
    assert.equal(hasReadyText(''), false);
    assert.equal(hasReadyText(null), false);
    assert.equal(hasReadyText('one two three'), false);
    assert.equal(hasReadyText('   \n\n  short  \n '), false);
    assert.equal(hasReadyText('Call the dentist on Thursday and buy tomatoes for dinner.'), true);
});

test('shows under the first notes with text and remembers them', () => {
    const first = decide(EMPTY, ready('a'));
    assert.equal(first.show, true);
    assert.deepEqual(first.next.noteIds, ['a']);
    // Reopening the same note: still shown, nothing to store.
    const again = decide(first.next, ready('a'));
    assert.equal(again.show, true);
    assert.equal(again.next, first.next);
});

test('nothing is stored while there is no text yet, or the note is busy', () => {
    for (const context of [
        { noteId: 'a', ready: false, busy: false },
        { noteId: null, ready: true, busy: false },
        ready('a', true),
    ]) {
        const result = decide(EMPTY, context);
        assert.equal(result.show, false);
        assert.equal(result.next, EMPTY);
    }
});

test('a note already counted hides while busy and comes back after', () => {
    const state = decide(EMPTY, ready('a')).next;
    assert.equal(decide(state, ready('a', true)).show, false);
    assert.equal(decide(state, ready('a')).show, true);
});

test('after three notes the offer ends for good, old notes included', () => {
    let state = EMPTY;
    for (const id of ['a', 'b', 'c']) {
        const result = decide(state, ready(id));
        assert.equal(result.show, true, id);
        state = result.next;
    }
    assert.equal(state.noteIds.length, FIRST_TEXT_ACTIONS_NOTES);
    const fourth = decide(state, ready('d'));
    assert.equal(fourth.show, false);
    assert.equal(fourth.next.done, true);
    assert.equal(decide(fourth.next, ready('a')).show, false);
});

test('using an action or closing the strip ends it everywhere', () => {
    const state = finishFirstTextActions(decide(EMPTY, ready('a')).next);
    assert.equal(state.done, true);
    assert.equal(decide(state, ready('a')).show, false);
    assert.equal(decide(state, ready('b')).show, false);
    assert.equal(finishFirstTextActions(state), state);
});

test('someone with many earlier notes never sees it; a newcomer does', () => {
    assert.equal(initialFirstTextActionsState(null, 10).done, true);
    assert.equal(initialFirstTextActionsState(null, 0), EMPTY);
    assert.equal(initialFirstTextActionsState(null, FIRST_TEXT_ACTIONS_NOTES), EMPTY);
    assert.equal(initialFirstTextActionsState(null, 10).remind.done, true);
    const stored = { noteIds: ['a'], done: false, remind: { noteIds: [], done: false } };
    assert.equal(initialFirstTextActionsState(stored, 10), stored);
});

test('stored state from anywhere parses without throwing', () => {
    assert.equal(parseFirstTextActionsState(null), null);
    assert.equal(parseFirstTextActionsState('not json'), null);
    assert.equal(parseFirstTextActionsState('42'), null);
    assert.deepEqual(parseFirstTextActionsState('{"noteIds":["a",3,"",null,"b","c","d"],"done":"yes"}'), {
        noteIds: ['a', 'b', 'c'],
        done: false,
        // Stored before the reminder existed: it goes on from the same place.
        remind: { noteIds: ['a', 'b', 'c'], done: false },
    });
    assert.deepEqual(parseFirstTextActionsState('{"done":true}'), { noteIds: [], done: true, remind: { noteIds: [], done: true } });
    const state = { noteIds: ['a'], done: true, remind: { noteIds: ['a', 'b'], done: false } };
    assert.deepEqual(parseFirstTextActionsState(JSON.stringify(state)), state);
});

test('the reminder and the AI actions end apart, × ends both', () => {
    const { firstReminderDecision: remind, closeFirstTextStrip } = require('../.test-build/firstTextActions/firstTextActions.js');
    const both = remind(decide(EMPTY, ready('a')).next, ready('a'));
    assert.equal(both.show, true);
    assert.deepEqual(both.next, { noteIds: ['a'], done: false, remind: { noteIds: ['a'], done: false } });
    assert.equal(remind(both.next, ready('a')).next, both.next);
    // "Find tasks" was used: the reminder stays, here and under the next notes.
    const used = finishFirstTextActions(both.next);
    assert.equal(decide(used, ready('a')).show, false);
    assert.equal(remind(used, ready('a')).show, true);
    assert.equal(remind(used, ready('b')).show, true);
    const closed = closeFirstTextStrip(both.next);
    assert.equal(decide(closed, ready('a')).show, false);
    assert.equal(remind(closed, ready('a')).show, false);
    assert.equal(closeFirstTextStrip(closed), closed);
    // Under three notes, then never again.
    let state = EMPTY;
    for (const id of ['a', 'b', 'c']) state = remind(state, ready(id)).next;
    const fourth = remind(state, ready('d'));
    assert.equal(fourth.show, false);
    assert.equal(fourth.next.remind.done, true);
    assert.equal(fourth.next.done, false);
});

test('a short sentence is enough for a reminder', () => {
    const { FIRST_REMINDER_MIN_CHARS: min } = require('../.test-build/firstTextActions/firstTextActions.js');
    assert.equal(hasReadyText('Call the dentist tomorrow', min), true);
    assert.equal(hasReadyText('Call the dentist tomorrow'), false);
    assert.equal(hasReadyText('one two three', min), false);
});

test('a chip label keeps its longest word whole; scripts without spaces have none', () => {
    const { longestUnbreakableWord: word } = require('../.test-build/firstTextActions/firstTextActions.js');
    assert.equal(word('Text verbessern'), 'verbessern');
    assert.equal(word('Aufgaben finden'), 'Aufgaben');
    assert.equal(word('Améliorer le texte'), 'Améliorer');
    assert.equal(word('Encontrar tarefas'), 'Encontrar');
    assert.equal(word('  Find   tasks '), 'tasks');
    assert.equal(word('テキストを改善'), '');
    assert.equal(word('改进文本'), '');
    assert.equal(word('पाठ सुधारें'), 'सुधारें');
});

test('chips shrink only down to their longest word, else one per line with × kept in the row', () => {
    const { firstTextChipsLayout: layout } = require('../.test-build/firstTextActions/firstTextActions.js');
    // Not measured yet: the plain row.
    assert.equal(layout({ areaWidth: null, wordWidths: [60, 80], chrome: 40, gap: 8 }), null);
    assert.equal(layout({ areaWidth: 260, wordWidths: [60, undefined], chrome: 40, gap: 8 }), null);
    // de on a 411 dp phone: "Aufgaben" and "verbessern" fit side by side, never cut.
    assert.deepEqual(layout({ areaWidth: 255, wordWidths: [70.4, 86.2], chrome: 40, gap: 8 }), {
        chipMinWidths: [112, 128],
        stacked: false,
    });
    // A large font: the words do not fit side by side any more.
    assert.equal(layout({ areaWidth: 255, wordWidths: [105, 130], chrome: 40, gap: 8 }).stacked, true);
    // Japanese: no word to keep whole.
    assert.deepEqual(layout({ areaWidth: 200, wordWidths: [0, 0], chrome: 40, gap: 8 }), {
        chipMinWidths: [0, 0],
        stacked: false,
    });
});

test('"Not now" to the sign-in hides the strip in that note only, and survives a restart', () => {
    const shown = decide(EMPTY, ready('a')).next;
    const hidden = hideFirstTextActions(shown, 'a');
    assert.equal(decide(hidden, ready('a')).show, false);
    assert.equal(hidden.done, false);
    const restarted = parseFirstTextActionsState(JSON.stringify(hidden));
    assert.equal(decide(restarted, ready('a')).show, false);
    const next = decide(restarted, ready('b'));
    assert.equal(next.show, true, 'the next note still offers');
    assert.deepEqual(next.next.hiddenIds, ['a']);
    // Nothing to hide: the same object, so nothing is written.
    assert.equal(hideFirstTextActions(hidden, 'a'), hidden);
    assert.equal(hideFirstTextActions(shown, 'other'), shown);
    // Stored by an older version, or garbage.
    assert.equal(parseFirstTextActionsState('{"noteIds":["a"],"done":false}').hiddenIds, undefined);
    assert.equal(parseFirstTextActionsState('{"noteIds":["a"],"hiddenIds":["x",5]}').hiddenIds, undefined);
});

test('a tap on an action does not end the offer: only its result does', () => {
    const fs = require('node:fs');
    const strip = fs.readFileSync(require('node:path').join(__dirname, '../src/components/FirstTextActions.tsx'), 'utf8');
    assert.match(strip, /onPress=\{onFindTasks\}/);
    assert.match(strip, /onPress=\{onImprove\}/);
});
