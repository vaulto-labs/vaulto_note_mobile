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
    runFirstAiCardPass,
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

// The pass with every step recorded.
const pass = (overrides = {}) => {
    const calls = [];
    const step = (name, value) => async () => { calls.push(name); return value; };
    return {
        calls,
        steps: {
            enabled: true,
            claim: step('claim', true),
            isCurrent: () => true,
            onLoading: () => { calls.push('loading'); },
            ask: step('ask', { gist: 'About a trip', tasks: ['t1'] }),
            cloudAIAllowed: step('cloud', true),
            canOfferReminder: step('reminder', true),
            ...overrides,
        },
    };
};

test('pass, off: no step is called', async () => {
    const { calls, steps } = pass({ enabled: false });
    assert.equal(await runFirstAiCardPass(steps), null);
    assert.deepEqual(calls, []);
});

test('pass: one request, then the card', async () => {
    const { calls, steps } = pass();
    assert.deepEqual(await runFirstAiCardPass(steps), { variant: 'tasks', gist: 'About a trip', tasks: ['t1'] });
    assert.deepEqual(calls.filter((name) => name === 'ask'), ['ask']);
    assert.ok(calls.indexOf('claim') < calls.indexOf('ask'));
});

test('pass: not claimed, or the note already left: nothing is sent or shown', async () => {
    for (const overrides of [{ claim: async () => false }, { isCurrent: () => false }]) {
        const { calls, steps } = pass(overrides);
        assert.equal(await runFirstAiCardPass(steps), null);
        assert.ok(!calls.includes('ask'));
        assert.ok(!calls.includes('loading'));
    }
});

test('pass: a failed or late answer is not asked for again', async () => {
    let asked = 0;
    const failed = pass({ ask: async () => { asked += 1; throw new Error('502'); } });
    assert.equal(await runFirstAiCardPass(failed.steps), null);
    const late = pass({ timeoutMs: 5, ask: () => { asked += 1; return new Promise(() => {}); } });
    assert.equal(await runFirstAiCardPass(late.steps), null);
    assert.equal(asked, 2);
});

test('pass: Cloud AI switched off, or the note left, while the answer was on its way: no card', async () => {
    let allowed = true;
    const off = pass({
        ask: async () => { allowed = false; return { gist: 'x', tasks: ['t1'] }; },
        cloudAIAllowed: async () => allowed,
    });
    assert.equal(await runFirstAiCardPass(off.steps), null);
    let here = true;
    const left = pass({
        ask: async () => { here = false; return { gist: 'x', tasks: ['t1'] }; },
        isCurrent: () => here,
    });
    assert.equal(await runFirstAiCardPass(left.steps), null);
});

// services/firstAiCard.ts itself, with the phone's storage and the flag replaced.
const claimService = (flag, { stored = null, successes = 1, failWrites = false } = {}) => {
    const ts = require('typescript');
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/services/firstAiCard.ts'), 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText;
    const touched = [];
    let value = stored;
    const modules = {
        '@react-native-async-storage/async-storage': { __esModule: true, default: {
            getItem: async () => { touched.push('get'); return value; },
            setItem: async (_key, next) => { touched.push('set'); if (failWrites) throw new Error('disk full'); value = next; },
        } },
        './returnPrompts': { transcriptionSuccesses: async () => { touched.push('successes'); return successes; } },
        '../utils/featureFlags': { FIRST_AI_CARD: flag },
        '../utils/firstAiCard': require('../.test-build/firstAiCard/firstAiCard.js'),
    };
    const module = { exports: {} };
    new Function('require', 'module', 'exports', js)((name) => {
        assert.ok(modules[name], `unexpected import ${name}`);
        return modules[name];
    }, module, module.exports);
    return { claim: module.exports.claimFirstAiCard, touched };
};

test('claim, flag off: false, and storage is neither read nor written', async () => {
    const { claim, touched } = claimService(false);
    assert.equal(await claim(input('a')), false);
    assert.deepEqual(touched, []);
});

test('claim, flag on: two transcriptions of one note finishing together run once', async () => {
    const { claim } = claimService(true);
    assert.deepEqual(await Promise.all([claim(input('a')), claim(input('a'))]), [true, false]);
    assert.equal(await claim(input('a')), false);
});

test('claim: a run that could not be remembered does not run', async () => {
    const { claim } = claimService(true, { failWrites: true });
    assert.equal(await claim(input('a')), false);
});
