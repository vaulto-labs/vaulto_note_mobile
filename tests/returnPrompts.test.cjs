const test = require('node:test');
const assert = require('node:assert/strict');
const {
    EMPTY_RETURN_PROMPT_STATE: EMPTY,
    REVIEW_REPEAT_MS,
    DAILY_NUDGE_MAX_SHOWS,
    dailyNudgeStillOpen,
    markDailyNudgeAnswered,
    PROMPT_GAP_MS,
    SHARE_QUIET_MS,
    quietForShare,
    markReminderAsked,
    markReturnPromptShown,
    parseReturnPromptState,
    pickReturnPrompt,
    recordTranscription,
    recordTranscriptionFailed,
    storeReviewUrls,
} = require('../.test-build/returnPrompts/returnPrompts.js');

const NOTE = 'Buy tomatoes and call the dentist about Thursday.';
const all = { canPinWidget: true, canAddTile: true, canReview: true };
const at = (day, hour = 10) => new Date(2026, 11, day, hour);
const notes = (state, days) => days.reduce((s, day) => recordTranscription(s, NOTE, at(day)), state);

test('a microphone check is not counted as a note', () => {
    assert.equal(recordTranscription(EMPTY, 'one two three', at(17)), EMPTY);
    assert.equal(recordTranscription(EMPTY, '   \n', at(17)), EMPTY);
    assert.equal(pickReturnPrompt(EMPTY, all, at(17).getTime()), null);
});

test('the record button is offered on the first day back, once', () => {
    const first = recordTranscription(EMPTY, NOTE, at(17));
    assert.deepEqual(first.days, ['2026-12-17']);
    assert.equal(pickReturnPrompt(first, all, at(17).getTime()), null, 'nothing is asked on the first day');
    assert.equal(pickReturnPrompt(first, all, at(18).getTime()), 'quickAccess');
    const shown = markReturnPromptShown(first, 'quickAccess', at(18).getTime());
    assert.equal(pickReturnPrompt(shown, all, at(18, 11).getTime()), null);
    assert.equal(pickReturnPrompt(notes(shown, [18, 18]), all, at(18, 12).getTime()), null);
});

test('no offer when neither the widget nor the tile can be requested', () => {
    const first = recordTranscription(EMPTY, NOTE, at(17));
    assert.equal(pickReturnPrompt(first, { canPinWidget: false, canAddTile: false, canReview: true }, at(18).getTime()), null);
    assert.equal(pickReturnPrompt(first, { canPinWidget: false, canAddTile: true, canReview: false }, at(18).getTime()), 'quickAccess');
});

test('a rating is asked for after the third transcription, from the second day on, before the other prompts', () => {
    const three = notes(EMPTY, [17, 17, 17]);
    assert.equal(pickReturnPrompt(three, all, at(17).getTime()), null, 'nothing is asked on the first day');
    assert.equal(pickReturnPrompt(three, { ...all, canNudge: true }, at(18).getTime()), 'review', 'three notes in one day are enough');
    assert.equal(pickReturnPrompt(three, { ...all, canReview: false }, at(18).getTime()), 'quickAccess');
    assert.equal(pickReturnPrompt(notes(EMPTY, [17, 18]), all, at(18).getTime()), 'quickAccess', 'two are not');
    const asked = markReturnPromptShown(three, 'review', at(18).getTime());
    assert.equal(pickReturnPrompt(asked, { ...all, canNudge: true }, at(18).getTime() + PROMPT_GAP_MS - 1), null, 'not in the same visit');
    assert.equal(pickReturnPrompt(asked, all, at(18).getTime() + PROMPT_GAP_MS), 'quickAccess');
});

test('never a rating request on the day the record button was offered', () => {
    const offered = markReturnPromptShown(notes(EMPTY, [10, 11, 12, 13]), 'quickAccess', at(17).getTime());
    assert.equal(pickReturnPrompt(offered, all, at(17, 20).getTime()), null);
    assert.equal(pickReturnPrompt(offered, all, at(18).getTime()), 'review');
});

test('no rating after a transcription that failed, until one gives text again', () => {
    const now = at(18).getTime();
    const support = { ...all, canPinWidget: false, canAddTile: false };
    const failed = recordTranscriptionFailed(notes(EMPTY, [17, 17, 17]), true);
    assert.equal(pickReturnPrompt(failed, support, now), null);
    assert.equal(pickReturnPrompt(parseReturnPromptState(JSON.stringify(failed)), support, now), null, 'also after a restart');
    // A retry brought the text: nothing new is counted.
    const retried = recordTranscriptionFailed(failed, false);
    assert.equal(retried.successes, 3);
    assert.equal(pickReturnPrompt(retried, support, now), 'review');
    assert.equal(pickReturnPrompt(recordTranscription(failed, NOTE, at(18)), support, now), 'review');
    assert.equal(recordTranscriptionFailed(EMPTY, false), EMPTY);
});

test('a reminder just set: no daily reminder card that day, no other prompt in the same visit', () => {
    const now = at(18).getTime();
    const support = { ...all, canNudge: true };
    const one = markReminderAsked(recordTranscription(EMPTY, NOTE, at(17)), now);
    assert.equal(pickReturnPrompt(one, support, now + 60_000), null);
    assert.equal(pickReturnPrompt(one, support, now + PROMPT_GAP_MS), 'quickAccess');
    assert.equal(pickReturnPrompt(one, support, at(19).getTime()), 'dailyNudge');
    const three = markReminderAsked(notes(EMPTY, [17, 17, 17]), now);
    assert.equal(pickReturnPrompt(three, support, now + 60_000), null);
    assert.equal(pickReturnPrompt(three, support, now + PROMPT_GAP_MS), 'review');
});

test('after an update: what an earlier version already asked is not asked again', () => {
    const stored = (over) => parseReturnPromptState(JSON.stringify({ successes: 3, days: ['2026-12-10'], quickAccessOfferedAt: at(10).getTime(), ...over }));
    assert.equal(pickReturnPrompt(stored(), all, at(17).getTime()), 'review');
    assert.equal(pickReturnPrompt(stored({ reviewAskedAt: at(12).getTime() }), all, at(17).getTime()), null);
    assert.equal(pickReturnPrompt(stored({ successes: 2 }), all, at(17).getTime()), null);
});

test('a rating is not asked for again within the repeat window', () => {
    const ready = notes(markReturnPromptShown(EMPTY, 'quickAccess', at(1).getTime()), [10, 11, 12, 13]);
    const asked = markReturnPromptShown(ready, 'review', at(13).getTime());
    assert.equal(pickReturnPrompt(asked, all, at(14).getTime()), null);
    assert.equal(pickReturnPrompt(asked, all, at(13).getTime() + REVIEW_REPEAT_MS - 1), null);
    assert.equal(pickReturnPrompt(asked, all, at(13).getTime() + REVIEW_REPEAT_MS), 'review');
});

test('only the latest days are kept, and a day is stored once', () => {
    const many = notes(EMPTY, [1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(many.successes, 11);
    assert.equal(many.days.length, 8);
    assert.equal(many.days[0], '2026-12-03');
    assert.equal(many.days[7], '2026-12-10');
});

test('stored state survives a round trip and bad input falls back to empty', () => {
    const state = markReturnPromptShown(notes(EMPTY, [16, 17]), 'quickAccess', at(17).getTime());
    assert.deepEqual(parseReturnPromptState(JSON.stringify(state)), state);
    for (const raw of [null, undefined, '', 'not json', '[]', '"text"', '{"successes":-3,"days":"x"}']) {
        assert.deepEqual(parseReturnPromptState(raw), EMPTY, String(raw));
    }
    assert.deepEqual(
        parseReturnPromptState('{"successes":2,"days":["2026-12-17","junk",5],"quickAccessOfferedAt":"soon","reviewAskedAt":12}'),
        { successes: 2, days: ['2026-12-17'], quickAccessOfferedAt: null, reviewAskedAt: 12, dailyNudgeOfferedAt: null, dailyNudgeShows: 0, dailyNudgeAnsweredAt: null, reminderAskedAt: null, lastTranscriptionFailed: false },
    );
});

test('no prompt while a share is imported or just after it', () => {
    const now = at(17).getTime();
    assert.equal(quietForShare(false, null, now), false);
    assert.equal(quietForShare(true, null, now), true);
    assert.equal(quietForShare(false, now - 1000, now), true);
    assert.equal(quietForShare(false, now - SHARE_QUIET_MS, now), false);
    // A clock moved back does not silence prompts for good.
    assert.equal(quietForShare(false, now + 60 * 60 * 1000, now), false);
});

const nudge = { ...all, canNudge: true };

test('the daily reminder card comes first on the first day back, never on the first day, once that day', () => {
    assert.equal(pickReturnPrompt(EMPTY, nudge, at(17).getTime()), null);
    const first = recordTranscription(EMPTY, NOTE, at(16));
    assert.equal(pickReturnPrompt(first, nudge, at(16).getTime()), null);
    assert.equal(pickReturnPrompt(first, nudge, at(17).getTime()), 'dailyNudge');
    const shown = markReturnPromptShown(first, 'dailyNudge', at(17).getTime());
    assert.equal(shown.dailyNudgeOfferedAt, at(17).getTime());
    assert.equal(shown.dailyNudgeShows, 1);
    assert.notEqual(pickReturnPrompt(shown, nudge, at(17, 20).getTime()), 'dailyNudge', 'not again the same day');
});

test('closed by back or a tap outside, the reminder card comes back on a later day, three times at most', () => {
    let state = recordTranscription(EMPTY, NOTE, at(16));
    for (let i = 0; i < DAILY_NUDGE_MAX_SHOWS; i += 1) {
        const now = at(17 + i, 21).getTime();
        assert.equal(pickReturnPrompt(state, nudge, now), 'dailyNudge', `show ${i + 1}`);
        // Closed without an answer: only the show is counted.
        state = markReturnPromptShown(state, 'dailyNudge', now);
    }
    assert.equal(state.dailyNudgeShows, DAILY_NUDGE_MAX_SHOWS);
    assert.equal(dailyNudgeStillOpen(state), false);
    assert.notEqual(pickReturnPrompt(state, nudge, at(25).getTime()), 'dailyNudge');
});

test('"No, thanks" (or a chosen time) removes the reminder card for good', () => {
    const shown = markReturnPromptShown(EMPTY, 'dailyNudge', at(17).getTime());
    const answered = markDailyNudgeAnswered(shown, at(17).getTime() + 1000);
    assert.equal(dailyNudgeStillOpen(answered), false);
    assert.notEqual(pickReturnPrompt(answered, nudge, at(18).getTime()), 'dailyNudge');
    assert.notEqual(pickReturnPrompt(answered, nudge, at(30).getTime()), 'dailyNudge');
    // A second answer keeps the first time.
    assert.equal(markDailyNudgeAnswered(answered, at(20).getTime()), answered);
    assert.equal(parseReturnPromptState(JSON.stringify(answered)).dailyNudgeAnsweredAt, at(17).getTime() + 1000);
});

test('a card shown by an earlier version counts as one show, not as an answer', () => {
    const legacy = parseReturnPromptState(JSON.stringify({ successes: 1, days: ['2026-12-17'], dailyNudgeOfferedAt: at(17).getTime() }));
    assert.equal(legacy.dailyNudgeShows, 1);
    assert.equal(legacy.dailyNudgeAnsweredAt, null);
    assert.equal(pickReturnPrompt(legacy, nudge, at(18).getTime()), 'dailyNudge');
});

test('the record button waits for a later visit after the reminder card, and is not dropped', () => {
    const first = recordTranscription(EMPTY, NOTE, at(17));
    const shown = markReturnPromptShown(first, 'dailyNudge', at(17).getTime());
    assert.equal(pickReturnPrompt(shown, all, at(17).getTime() + 5 * 60_000), null);
    assert.equal(pickReturnPrompt(shown, all, at(18).getTime() + PROMPT_GAP_MS), 'quickAccess');
});

test('the reminder card does not follow another prompt in the same visit', () => {
    const first = recordTranscription(EMPTY, NOTE, at(17));
    const quick = markReturnPromptShown(first, 'quickAccess', at(17).getTime());
    assert.equal(pickReturnPrompt(quick, nudge, at(17).getTime() + 60_000), null);
    assert.equal(pickReturnPrompt(quick, nudge, at(18).getTime() + PROMPT_GAP_MS), 'dailyNudge');
});

test('without a fresh note (start-up) or with the reminder already on, the old order holds', () => {
    const first = recordTranscription(EMPTY, NOTE, at(17));
    assert.equal(pickReturnPrompt(first, { ...all, canNudge: false }, at(18).getTime()), 'quickAccess');
    assert.equal(pickReturnPrompt(EMPTY, { ...all, canNudge: false }, at(17).getTime()), null);
});

test('no rating on the day of the reminder card', () => {
    const state = markReturnPromptShown(
        markReturnPromptShown(notes(EMPTY, [17, 17, 18, 19]), 'quickAccess', at(17).getTime()),
        'dailyNudge',
        at(19, 9).getTime(),
    );
    assert.equal(pickReturnPrompt(state, all, at(19, 15).getTime()), null);
    assert.equal(pickReturnPrompt(state, all, at(20).getTime()), 'review');
});

test('the reminder card mark survives a restart', () => {
    const shown = markReturnPromptShown(EMPTY, 'dailyNudge', at(17).getTime());
    assert.equal(parseReturnPromptState(JSON.stringify(shown)).dailyNudgeOfferedAt, at(17).getTime());
    assert.equal(parseReturnPromptState(JSON.stringify({ successes: 2 })).dailyNudgeOfferedAt, null);
});

test('iPhone: no record button to offer, the rating keeps the same limits', () => {
    const iphone = { canPinWidget: false, canAddTile: false, canReview: true };
    assert.equal(pickReturnPrompt(notes(EMPTY, [17, 17, 17, 17]), iphone, at(17).getTime()), null);
    assert.equal(pickReturnPrompt(notes(EMPTY, [17, 18]), iphone, at(18).getTime()), null);
    const due = notes(EMPTY, [17, 17, 18]);
    assert.equal(pickReturnPrompt(due, iphone, at(18).getTime()), 'review');
    const asked = markReturnPromptShown(due, 'review', at(18).getTime());
    assert.equal(pickReturnPrompt(asked, iphone, at(18).getTime() + REVIEW_REPEAT_MS - 1), null);
    assert.equal(pickReturnPrompt(asked, iphone, at(18).getTime() + REVIEW_REPEAT_MS), 'review');
});

test('"Rate Vaulto" opens the page of the right store and app', () => {
    const { expo } = require('../app.json');
    assert.deepEqual(storeReviewUrls('ios'), ['https://apps.apple.com/app/id6824942467?action=write-review']);
    const android = storeReviewUrls('android');
    assert.equal(android.length, 2);
    for (const url of android) assert.equal(new URL(url).searchParams.get('id'), expo.android.package);
});
