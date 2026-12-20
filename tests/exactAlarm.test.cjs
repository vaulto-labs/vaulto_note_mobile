const test = require('node:test');
const assert = require('node:assert/strict');
const { exactAlarmStep, remindersToReschedule, EXACT_ALARM_ASK_INTERVAL_MS } = require('../.test-build/tasks/exactAlarm');

const NOW = new Date(2026, 11, 19, 12, 0).getTime();
const step = (over = {}) => exactAlarmStep({ platform: 'android', apiLevel: 34, canScheduleExact: false, askedAt: null, now: NOW, ...over });

test('exact alarms allowed: the reminder rings on time, nothing is asked', () => {
    assert.equal(step({ canScheduleExact: true }), 'exact');
});

test('before Android 12 and on iOS reminders are always exact', () => {
    assert.equal(step({ apiLevel: 30 }), 'exact');
    assert.equal(step({ platform: 'ios', apiLevel: 0 }), 'exact');
});

test('Android 12+ without exact alarms offers the setting once', () => {
    assert.equal(step({ apiLevel: 31 }), 'ask');
    assert.equal(step({ apiLevel: 35 }), 'ask');
});

test('asked recently: the reminder stays late and the user is not asked again', () => {
    assert.equal(step({ askedAt: NOW - 3600_000 }), 'late');
    assert.equal(step({ askedAt: NOW - EXACT_ALARM_ASK_INTERVAL_MS + 1 }), 'late');
    assert.equal(step({ askedAt: NOW - EXACT_ALARM_ASK_INTERVAL_MS }), 'ask');
});

test('a build without the native check never asks', () => {
    assert.equal(step({ canScheduleExact: null }), 'late');
});

test('only reminders still to come and still scheduled are set again', () => {
    const entries = [
        { id: 'a', at: new Date(NOW + 3600_000).toISOString() },
        { id: 'past', at: new Date(NOW - 60_000).toISOString() },
        { id: 'gone', at: new Date(NOW + 3600_000).toISOString() },
        { id: 'bad', at: 'not a date' },
    ];
    const ids = remindersToReschedule(entries, new Set(['a', 'past', 'bad']), NOW).map((entry) => entry.id);
    assert.deepEqual(ids, ['a']);
});
