const test = require('node:test');
const assert = require('node:assert/strict');
const {
    NUDGE_DAYS_AHEAD,
    NUDGE_MORNING,
    NUDGE_EVENING,
    dayKey,
    isClockTime,
    isMeaningfulNoteText,
    nudgeRefreshStep,
    nudgeVariant,
    planNudgeTimes,
    recapStep,
    roundToQuarter,
    samePlan,
    canWriteDaySummary,
} = require('../.test-build/returnPrompts/dailyNudges.js');

const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute);
const hm = (date) => [date.getDate(), date.getHours(), date.getMinutes()];

test('"at this time" is the nearest quarter of an hour, never tomorrow', () => {
    assert.deepEqual(roundToQuarter(at(19, 14, 7)), { hour: 14, minute: 0 });
    assert.deepEqual(roundToQuarter(at(19, 14, 8)), { hour: 14, minute: 15 });
    assert.deepEqual(roundToQuarter(at(19, 14, 53)), { hour: 15, minute: 0 });
    assert.deepEqual(roundToQuarter(at(19, 23, 58)), { hour: 23, minute: 45 });
    assert.ok(isClockTime(roundToQuarter(at(19, 0, 1))));
});

test('after the first note the reminder starts tomorrow, three days ahead', () => {
    // The note was made at 8:00, the morning reminder would ring in an hour: not today.
    const times = planNudgeTimes(NUDGE_MORNING, at(19, 8), dayKey(at(19, 8)));
    assert.equal(times.length, NUDGE_DAYS_AHEAD);
    assert.deepEqual(times.map(hm), [[20, 9, 0], [21, 9, 0], [22, 9, 0]]);
});

test('a day without a note yet keeps today’s reminder if its time is still ahead', () => {
    assert.deepEqual(planNudgeTimes(NUDGE_EVENING, at(20, 12), '2026-12-19').map(hm), [[20, 20, 0], [21, 20, 0], [22, 20, 0]]);
    // Its time has passed (or is a moment away): from tomorrow.
    assert.deepEqual(planNudgeTimes(NUDGE_EVENING, at(20, 20, 0), null).map(hm)[0], [21, 20, 0]);
    assert.deepEqual(planNudgeTimes(NUDGE_EVENING, new Date(2026, 11, 20, 19, 59, 30), null).map(hm)[0], [21, 20, 0]);
});

test('the plan crosses months and is compared exactly', () => {
    const times = planNudgeTimes({ hour: 7, minute: 30 }, new Date(2026, 11, 30, 10), null);
    assert.deepEqual(times.map((d) => [d.getFullYear(), d.getMonth(), d.getDate()]), [[2026, 11, 31], [2027, 0, 1], [2027, 0, 2]]);
    assert.ok(samePlan(times.map((d) => d.toISOString()), times));
    assert.ok(!samePlan(times.slice(1).map((d) => d.toISOString()), times));
    assert.ok(!samePlan([], times));
});

test('reminder texts never repeat two days running', () => {
    for (let day = 1; day < 60; day += 1) {
        const today = nudgeVariant(new Date(2026, 10, day, 9));
        const tomorrow = nudgeVariant(new Date(2026, 10, day + 1, 9));
        assert.ok(today >= 0 && today < 3);
        assert.notEqual(today, tomorrow);
    }
    // The time of day does not change the text.
    assert.equal(nudgeVariant(at(19, 0, 5)), nudgeVariant(at(19, 23, 55)));
});

test('three reminders ignored in a row pause the reminder', () => {
    const scheduled = [at(20, 9), at(21, 9), at(22, 9)].map((d) => d.toISOString());
    assert.equal(nudgeRefreshStep({ scheduled, now: at(20, 12).getTime(), openedFromNudge: false }), 'reschedule');
    assert.equal(nudgeRefreshStep({ scheduled, now: at(22, 8).getTime(), openedFromNudge: false }), 'reschedule');
    assert.equal(nudgeRefreshStep({ scheduled, now: at(22, 9).getTime(), openedFromNudge: false }), 'pause');
    assert.equal(nudgeRefreshStep({ scheduled, now: at(25, 9).getTime(), openedFromNudge: false }), 'pause');
});

test('opening the third reminder itself is not ignoring it', () => {
    const scheduled = [at(20, 9), at(21, 9), at(22, 9)].map((d) => d.toISOString());
    assert.equal(nudgeRefreshStep({ scheduled, now: at(22, 9, 1).getTime(), openedFromNudge: true }), 'reschedule');
});

test('nothing set yet or garbage: never paused', () => {
    assert.equal(nudgeRefreshStep({ scheduled: [], now: at(22, 9).getTime(), openedFromNudge: false }), 'reschedule');
    assert.equal(nudgeRefreshStep({ scheduled: ['x', 'y', 'z'], now: at(22, 9).getTime(), openedFromNudge: false }), 'reschedule');
});

test('a microphone check is not a note', () => {
    assert.equal(isMeaningfulNoteText('one two three'), false);
    assert.equal(isMeaningfulNoteText('  \n\n   '), false);
    assert.equal(isMeaningfulNoteText(null), false);
    assert.equal(isMeaningfulNoteText('Buy tomatoes and call the dentist'), true);
});

test('the summary of the day comes at 20:30 after a daytime note', () => {
    const step = recapStep(at(19, 10), null);
    assert.equal(step.action, 'schedule');
    assert.deepEqual(hm(step.at), [19, 20, 30]);
});

test('more notes the same day do not add a second summary', () => {
    const stored = { day: '2026-12-19', at: at(19, 20, 30).toISOString() };
    assert.deepEqual(recapStep(at(19, 15), stored), { action: 'keep' });
    // Already rang: a late note does not bring another one.
    assert.deepEqual(recapStep(at(19, 21), stored), { action: 'none' });
});

test('an evening note moves the summary two hours later, not after 22:00', () => {
    const first = recapStep(at(19, 19), null);
    assert.deepEqual(hm(first.at), [19, 21, 0]);
    const stored = { day: '2026-12-19', at: first.at.toISOString() };
    // Ten minutes later: not worth moving it.
    assert.deepEqual(recapStep(at(19, 19, 10), stored), { action: 'keep' });
    const moved = recapStep(at(19, 19, 40), stored);
    assert.deepEqual(hm(moved.at), [19, 21, 40]);
    assert.deepEqual(hm(recapStep(at(19, 21, 0), null).at), [19, 22, 0]);
});

test('no summary for a note made too late in the evening', () => {
    assert.deepEqual(recapStep(at(19, 21, 57), null), { action: 'none' });
    assert.deepEqual(recapStep(at(19, 23), null), { action: 'none' });
    // One already waiting stays as it is.
    assert.deepEqual(recapStep(at(19, 21, 57), { day: '2026-12-19', at: at(19, 22).toISOString() }), { action: 'keep' });
});

test('yesterday’s summary does not count for today', () => {
    const step = recapStep(at(20, 9), { day: '2026-12-19', at: at(19, 20, 30).toISOString() });
    assert.equal(step.action, 'schedule');
    assert.deepEqual(hm(step.at), [20, 20, 30]);
});

test('the summary of the day is set only when it can be written', () => {
    // A guest without AI on the phone: Vaulto AI refuses guests, so no promise at 20:30.
    assert.equal(canWriteDaySummary({ provider: 'vaulto_ai', onDeviceReady: false, hasAccount: false }), false);
    assert.equal(canWriteDaySummary({ provider: null, onDeviceReady: false, hasAccount: false }), false);
    // Signed in (also right after a guest signs in): as for anyone.
    assert.equal(canWriteDaySummary({ provider: 'vaulto_ai', onDeviceReady: false, hasAccount: true }), true);
    // A guest with the model on the phone: written there.
    assert.equal(canWriteDaySummary({ provider: 'local', onDeviceReady: true, hasAccount: false }), true);
    assert.equal(canWriteDaySummary({ provider: 'local_llm', onDeviceReady: false, hasAccount: true }), false);
    // An own AI key needs no account of ours.
    assert.equal(canWriteDaySummary({ provider: 'openai', onDeviceReady: false, hasAccount: false }), true);
});
