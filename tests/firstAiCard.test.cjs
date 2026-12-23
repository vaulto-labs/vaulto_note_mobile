const test = require('node:test');
const assert = require('node:assert/strict');
const {
    EMPTY_FIRST_AI_CARD_STATE: EMPTY,
    FIRST_AI_CARD_GIST_MAX_CHARS,
    FIRST_AI_CARD_MAX_WORDS,
    buildFirstAiCardPrompt,
    countWords,
    firstAiCardDecision: decide,
    firstAiCardVariant: variant,
    initialFirstAiCardState,
    isRealNote,
    parseFirstAiCardState,
    parseFirstAiGist,
} = require('../.test-build/firstAiCard/firstAiCard.js');

const words = (count) => Array.from({ length: count }, (_, i) => `word${i}`).join(' ');

const input = (noteId, overrides = {}) => ({
    enabled: true,
    noteId,
    text: words(60),
    durationSeconds: 35,
    cloudTranscription: true,
    protectedNote: false,
    onDeviceAI: false,
    cloudAIAllowed: true,
    signedIn: true,
    aiLimitKnown: false,
    ...overrides,
});

test('off: nothing runs, nothing is counted', () => {
    const result = decide(EMPTY, input('a', { enabled: false }));
    assert.equal(result.run, false);
    assert.equal(result.skip, 'off');
    assert.equal(result.next, EMPTY);
});

test('a microphone check neither runs nor takes one of the first notes', () => {
    const check = decide(EMPTY, input('a', { text: 'testing one two', durationSeconds: 2 }));
    assert.equal(check.run, false);
    assert.equal(check.skip, 'micCheck');
    assert.equal(check.next, EMPTY);
    // 19 s and 39 words: still a check.
    assert.equal(decide(EMPTY, input('a', { text: words(39), durationSeconds: 19 })).skip, 'micCheck');
});

test('20 s or 40 words is a real note', () => {
    assert.equal(isRealNote(20, 3), true);
    assert.equal(isRealNote(5, 40), true);
    assert.equal(isRealNote(null, 39), false);
    assert.equal(isRealNote(Number.NaN, 0), false);
    assert.equal(decide(EMPTY, input('a', { text: 'short', durationSeconds: 20 })).run, true);
    assert.equal(decide(EMPTY, input('a', { text: words(40), durationSeconds: undefined })).run, true);
});

test('runs once per note, for the first three real notes only', () => {
    let state = EMPTY;
    for (const id of ['a', 'b', 'c']) {
        const result = decide(state, input(id));
        assert.equal(result.run, true, id);
        state = result.next;
    }
    assert.deepEqual(state.noteIds, ['a', 'b', 'c']);
    assert.deepEqual(state.ran, ['a', 'b', 'c']);
    // A second recording in a first note: not again.
    const again = decide(state, input('b'));
    assert.equal(again.run, false);
    assert.equal(again.skip, 'alreadyRan');
    assert.equal(again.next, state);
    // The fourth real note ends the offer for good.
    const fourth = decide(state, input('d'));
    assert.equal(fourth.run, false);
    assert.equal(fourth.skip, 'pastFirstNotes');
    assert.equal(fourth.next.done, true);
    assert.equal(decide(fourth.next, input('a')).skip, 'done');
});

test('text that never left the phone, or cannot be answered, does not run but counts', () => {
    const cases = [
        [{ cloudTranscription: false }, 'device'],
        [{ onDeviceAI: true }, 'device'],
        [{ protectedNote: true }, 'protected'],
        [{ cloudAIAllowed: false }, 'cloudOff'],
        [{ signedIn: false }, 'guest'],
        [{ aiLimitKnown: true }, 'limit'],
        [{ text: words(FIRST_AI_CARD_MAX_WORDS + 1) }, 'tooLong'],
    ];
    for (const [overrides, reason] of cases) {
        const result = decide(EMPTY, input('a', overrides));
        assert.equal(result.run, false, reason);
        assert.equal(result.skip, reason);
        assert.deepEqual(result.next.noteIds, ['a'], reason);
        assert.deepEqual(result.next.ran, [], reason);
    }
    // The same note transcribed again in the cloud later still gets its pass.
    const first = decide(EMPTY, input('a', { cloudTranscription: false })).next;
    assert.equal(decide(first, input('a')).run, true);
});

test('no note id: nothing', () => {
    assert.equal(decide(EMPTY, input(null)).skip, 'noNote');
});

test('people with more notes before this version never see it', () => {
    assert.equal(initialFirstAiCardState(null, 0), EMPTY);
    assert.equal(initialFirstAiCardState(null, 3).done, false);
    assert.equal(initialFirstAiCardState(null, 4).done, true);
    const stored = { noteIds: ['x'], ran: ['x'], done: false };
    assert.equal(initialFirstAiCardState(stored, 50), stored);
});

test('stored state from any version, never throws', () => {
    assert.equal(parseFirstAiCardState(null), null);
    assert.equal(parseFirstAiCardState('not json'), null);
    assert.equal(parseFirstAiCardState('42'), null);
    assert.deepEqual(parseFirstAiCardState('{"noteIds":["a",1,"",null,"b","c","d"],"done":true}'), {
        noteIds: ['a', 'b', 'c'], ran: [], done: true,
    });
});

test('words are counted in any script', () => {
    assert.equal(countWords(''), 0);
    assert.equal(countWords(null), 0);
    assert.equal(countWords('Позвонить маме, купить хлеб!'), 4);
    assert.equal(countWords('Call mom at 5'), 4);
    assert.equal(countWords('明日は会議'), 3);
});

test('the prompt is the tasks one, with a gist in the same JSON', () => {
    const prompt = buildFirstAiCardPrompt('TASKS PROMPT');
    assert.ok(prompt.startsWith('TASKS PROMPT'));
    assert.match(prompt, /"gist"/);
});

test('the gist: one plain sentence or nothing', () => {
    assert.equal(parseFirstAiGist('{"gist":"Plans for the weekend trip.","tasks":[]}'), 'Plans for the weekend trip.');
    assert.equal(parseFirstAiGist('```json\n{"gist":"**«Список покупок»**","tasks":[]}\n```'), 'Список покупок');
    assert.equal(parseFirstAiGist('Here: {"gist":" two\\n lines ","tasks":[]}'), 'two lines');
    assert.equal(parseFirstAiGist('{"gist":"","tasks":[]}'), null);
    assert.equal(parseFirstAiGist('{"tasks":[]}'), null);
    assert.equal(parseFirstAiGist('nonsense'), null);
    assert.equal(parseFirstAiGist(null), null);
    const long = parseFirstAiGist(JSON.stringify({ gist: words(80), tasks: [] }));
    assert.ok(long.length <= FIRST_AI_CARD_GIST_MAX_CHARS + 1);
    assert.ok(long.endsWith('…'));
    // Cut between words, not inside one.
    assert.match(long, /word\d+…$/);
    assert.ok(words(80).startsWith(long.slice(0, -1)));
});

test('which card: tasks, continue tomorrow, gist alone, or the usual chips', () => {
    assert.equal(variant(null, true), 'chips');
    assert.equal(variant({ gist: 'x', taskCount: 2 }, true), 'tasks');
    assert.equal(variant({ gist: null, taskCount: 1 }, false), 'tasks');
    assert.equal(variant({ gist: 'x', taskCount: 0 }, true), 'continue');
    assert.equal(variant({ gist: 'x', taskCount: 0 }, false), 'gist');
    // Never "No tasks found" with nothing else to say.
    assert.equal(variant({ gist: null, taskCount: 0 }, true), 'chips');
});
