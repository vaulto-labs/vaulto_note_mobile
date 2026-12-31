// "Remind me tomorrow" under the first texts: what the button offers, what the
// notification says. A zone with DST, whatever the machine's own.
process.env.TZ = 'Europe/Berlin';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hasLineReminder, noteReminderPlan, noteReminderTitle } = require('../.test-build/tasks/noteReminder');
const { reminderDateFor } = require('../.test-build/tasks/taskReminders');

const NOW = new Date(2026, 11, 31, 12, 0); // Thursday
const plan = (text, now = NOW, createdAt = now.toISOString()) => {
    const { moments, spoken, tomorrow } = noteReminderPlan(text, { now, createdAt });
    return { at: moments.map(({ date, time }) => `${date} ${time}`), spoken, tomorrow };
};

test('a day and a time the text plainly names, by the rules of "Find tasks", in English and Russian', () => {
    const cases = {
        'Call the dentist tomorrow at ten.': '2027-01-01 10:00',
        'Завтра в десять позвонить стоматологу': '2027-01-01 10:00',
        'В субботу в 17:30 забрать посылку': '2027-01-02 17:30',
        'Dentist on Friday at 3 pm': '2027-01-01 15:00',
        'Pick up the car today at 5 pm.': '2026-12-31 17:00',
    };
    for (const [text, at] of Object.entries(cases)) assert.deepEqual([plan(text).at, plan(text).spoken], [[at], true], text);
});

test('no moment of its own, in the past, too close, or not plainly a plan: tomorrow at 10:00', () => {
    for (const text of [
        '', 'Sunday was great, we walked in the park', 'В пятницу сдали отчёт', 'I have a cold today', 'Pay the rent on Friday',
        'Last Friday at 3 pm we met', 'Yesterday at 5 pm we talked. Tomorrow I will write to him.', 'Pick up the car today at 9 am',
    ]) assert.deepEqual(plan(text), { at: ['2027-01-01 10:00'], spoken: false, tomorrow: true }, text);
    assert.equal(plan('Pick up the car today at 5 pm', new Date(2026, 11, 31, 16, 55)).spoken, false);
});

test('a time the app has written into a line is a reminder already', () => {
    assert.equal(hasLineReminder('Plans\n- [ ] Call the dentist — Fri, Jan 1, 10:00'), true);
    assert.equal(hasLineReminder('Позвонить врачу — пт, 1 янв., 10:00'), true);
    assert.equal(hasLineReminder('Call the dentist tomorrow at 10:00'), false);
    assert.equal(hasLineReminder('Flight - 12:40'), false);
});

test('a long text is looked at from its beginning only, quickly', () => {
    const long = `${'word, '.repeat(20000)}. Call mom tomorrow at 5 pm`;
    const started = Date.now();
    assert.equal(plan(long).spoken, false);
    assert.equal(hasLineReminder(long), false);
    assert.ok(Date.now() - started < 3000);
});

test('the button: tomorrow at 10:00 unless the text names its own moment', () => {
    assert.deepEqual(plan('Buy milk, bread and eggs'), { at: ['2027-01-01 10:00'], spoken: false, tomorrow: true });
    assert.deepEqual(plan('Dentist tomorrow at 3 pm'), { at: ['2027-01-01 15:00'], spoken: true, tomorrow: true });
    assert.deepEqual(plan('Dentist on Monday at 3 pm'), { at: ['2027-01-04 15:00'], spoken: true, tomorrow: false });
});

test('several moments are a choice, with the usual one in it once', () => {
    assert.deepEqual(plan('Call the bank on Monday at 11:00. Dentist tomorrow at 3 pm.').at, ['2027-01-01 15:00', '2027-01-04 11:00', '2027-01-01 10:00']);
    assert.deepEqual(plan('Dentist tomorrow at 10 am. Pick up the kids tomorrow at 5 pm.').at, ['2027-01-01 10:00', '2027-01-01 17:00']);
});

test('"tomorrow" said on another day is not taken from today', () => {
    const yesterday = new Date(2026, 11, 30, 12, 0).toISOString();
    assert.deepEqual(plan('Dentist tomorrow at 3 pm', NOW, yesterday), { at: ['2027-01-01 10:00'], spoken: false, tomorrow: true });
});

test('after midnight "tomorrow" may be this very morning: both are offered', () => {
    const night = new Date(2027, 0, 1, 0, 30);
    assert.deepEqual(plan('Buy milk, bread and eggs', night), { at: ['2027-01-01 10:00', '2027-01-02 10:00'], spoken: false, tomorrow: false });
    assert.deepEqual(plan('Buy milk, bread and eggs', new Date(2027, 0, 1, 4, 0)).at, ['2027-01-02 10:00']);
});

test('10:00 stays 10:00 over a clock change', () => {
    // Clocks go forward in the night to March 28, 2027.
    const [moment] = noteReminderPlan('Buy milk, bread and eggs', { now: new Date(2027, 2, 27, 12, 0) }).moments;
    const at = reminderDateFor(moment.date, moment.time);
    assert.equal(at.getHours(), 10);
    assert.equal(at.getTime() - new Date(2027, 2, 27, 12, 0).getTime(), 21 * 3600_000);
});

test('the notification says the first line with words, cut between words', () => {
    assert.equal(noteReminderTitle('\n  Call   the dentist \nand buy milk'), 'Call the dentist');
    assert.equal(noteReminderTitle('- [ ] Buy milk\n- [ ] Bread'), 'Buy milk');
    assert.equal(noteReminderTitle('# Plans'), 'Plans');
    assert.equal(noteReminderTitle('-5 degrees outside today'), '-5 degrees outside today');
    const long = noteReminderTitle('Tomorrow I need to call the dentist about the appointment, and then buy bread');
    assert.equal(long, 'Tomorrow I need to call the dentist about the appointment…');
    assert.ok(Array.from(noteReminderTitle('😀'.repeat(100))).length <= 60);
    assert.equal(noteReminderTitle(' \n '), '');
});
