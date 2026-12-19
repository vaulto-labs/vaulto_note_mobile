const test = require('node:test');
const assert = require('node:assert/strict');
const { trashDaysLeft } = require('../.test-build/homeStatus/trashDays.js');

const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min);

test('deleted today keeps the full retention', () => {
    assert.equal(trashDaysLeft(at(2026, 12, 19, 9), 30, at(2026, 12, 19, 23)), 30);
});

test('deleted yesterday, even less than 24 hours ago, has one day less', () => {
    // The report: "Deleted Dec 18 · 30 days left" on Dec 19.
    assert.equal(trashDaysLeft(at(2026, 12, 18, 22), 30, at(2026, 12, 19, 8)), 29);
    assert.equal(trashDaysLeft(at(2026, 12, 18, 1), 30, at(2026, 12, 19, 23)), 29);
});

test('erase day shows 0, never negative', () => {
    assert.equal(trashDaysLeft(at(2026, 12, 18), 30, at(2027, 1, 17, 6)), 0);
    assert.equal(trashDaysLeft(at(2026, 12, 18), 30, at(2027, 2, 1)), 0);
    assert.equal(trashDaysLeft(at(2026, 12, 18), 30, at(2027, 1, 16, 23, 59)), 1);
});

test('accepts ISO strings and survives bad dates', () => {
    const deleted = at(2026, 12, 10).toISOString();
    assert.equal(trashDaysLeft(deleted, 30, at(2026, 12, 19)), 21);
    assert.equal(trashDaysLeft('not a date', 30, at(2026, 12, 19)), 30);
});

test('a clock behind the deletion does not exceed the retention', () => {
    assert.equal(trashDaysLeft(at(2026, 12, 20), 30, at(2026, 12, 19)), 30);
});
