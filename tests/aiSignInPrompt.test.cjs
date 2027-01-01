const test = require('node:test');
const assert = require('node:assert/strict');
const {
    EMPTY_SIGN_IN_PROMPT_COUNTS: EMPTY,
    countSignInPrompt,
    needsSignInForAI,
    parseSignInPromptCounts,
    totalSignInPrompts,
} = require('../.test-build/aiSignInPrompt/aiSignInPrompt.js');

const gate = (provider, isGuest, isAuthenticated, authLoading = false) =>
    needsSignInForAI({ provider, isGuest, isAuthenticated, authLoading });

test('a guest asking Vaulto AI meets the sign-in before any request', () => {
    assert.equal(gate('vaulto_ai', true, false), true);
    // An own AI key is still cloud: as before, a guest signs in first.
    assert.equal(gate('openai', true, false), true);
});

test('a guest with tries left is not stopped, but only for Vaulto AI', () => {
    const guest = (input) => needsSignInForAI({ provider: 'vaulto_ai', isGuest: true, isAuthenticated: false, authLoading: false, ...input });
    assert.equal(guest({ guestMayTry: true }), false);
    assert.equal(guest({ guestMayTry: false }), true);
    assert.equal(guest({ guestMayTry: true, provider: 'openai' }), true);
    // No guest session yet: there is nobody to count the tries for.
    assert.equal(guest({ guestMayTry: true, isGuest: false }), true);
});

test('AI on this device never asks for a sign-in', () => {
    for (const provider of ['local', 'local_llm', 'local_whisper']) {
        assert.equal(gate(provider, true, false), false);
        assert.equal(gate(provider, false, false), false);
    }
});

test('no session at all (first seconds after install) is treated like a guest', () => {
    // Before the guest session exists: no token, not marked a guest yet.
    assert.equal(gate('vaulto_ai', false, false), true);
    // The stored session is still being read: an account must not be stopped.
    assert.equal(gate('vaulto_ai', false, false, true), false);
    assert.equal(gate('vaulto_ai', false, true), false);
    // An own AI key does not need our session.
    assert.equal(gate('openai', false, false), false);
});

test('prompt shows are counted by source and day, nothing else', () => {
    let counts = EMPTY;
    counts = countSignInPrompt(counts, 'meeting', new Date(2026, 11, 22, 23, 50));
    counts = countSignInPrompt(counts, 'meeting', new Date(2026, 11, 23, 9));
    counts = countSignInPrompt(counts, 'daily-summary', new Date(2026, 11, 23, 20, 31));
    assert.deepEqual(counts, { bySource: { meeting: 2, 'daily-summary': 1 }, firstDay: '2026-12-22', lastDay: '2026-12-23' });
    assert.equal(totalSignInPrompts(counts), 3);
    assert.deepEqual(Object.keys(counts).sort(), ['bySource', 'firstDay', 'lastDay']);
    assert.deepEqual(EMPTY.bySource, {}, 'the empty counts are not changed');
});

test('stored counts survive a round trip; garbage reads as empty', () => {
    const counts = countSignInPrompt(EMPTY, 'ask', new Date(2026, 11, 23, 12));
    assert.deepEqual(parseSignInPromptCounts(JSON.stringify(counts)), counts);
    assert.deepEqual(parseSignInPromptCounts(null), EMPTY);
    assert.deepEqual(parseSignInPromptCounts('{oops'), EMPTY);
    assert.deepEqual(parseSignInPromptCounts('[1,2]').bySource, {});
    assert.deepEqual(
        parseSignInPromptCounts(JSON.stringify({ bySource: { ask: 2.7, tasks: -1, other: 5, improve: 'x' }, firstDay: 'yesterday', lastDay: '2026-12-23' })),
        { bySource: { ask: 2 }, firstDay: null, lastDay: '2026-12-23' },
    );
});
