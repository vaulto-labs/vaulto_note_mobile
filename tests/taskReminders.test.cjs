const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileTaskReminders, taskChecklistStates } = require('../.test-build/tasks/taskReminders');

const NOW = new Date(2026, 11, 1, 12, 0).getTime();
const future = new Date(NOW + 24 * 3600_000).toISOString();
const entry = (over = {}) => ({ id: 'n1', userId: 'u1', noteId: 'note1', title: 'Send the estimate to Mark', at: future, ...over });
const readable = (...texts) => () => ({ kind: 'readable', texts });

test('checklist lines that are the task, with their state', () => {
    const md = '# Call\n- [ ] Send the estimate to Mark — Fri, Dec 4\n- [x] Buy milk\ntext';
    assert.deepEqual(taskChecklistStates('Send the estimate to Mark', md), [false]);
    assert.deepEqual(taskChecklistStates('Buy milk', md), [true]);
    assert.deepEqual(taskChecklistStates('Call Anna', md), []);
});

test('deleting the note cancels its reminder and keeps what is needed to set it again', () => {
    const result = reconcileTaskReminders([entry()], 'u1', () => ({ kind: 'deleted' }), NOW);
    assert.deepEqual(result.cancel, ['n1']);
    assert.deepEqual(result.arm, []);
    assert.equal(result.entries[0].off, true);
    const again = reconcileTaskReminders(result.entries, 'u1', () => ({ kind: 'deleted' }), NOW);
    assert.deepEqual([again.cancel, again.changed], [[], false]);
    const monthLater = reconcileTaskReminders([{ ...result.entries[0], at: new Date(NOW + 90 * 24 * 3600_000).toISOString() }], 'u1', () => ({ kind: 'deleted' }), NOW + 32 * 24 * 3600_000);
    assert.deepEqual(monthLater.entries, []);
});

test('ticking the task cancels the reminder, an open task keeps it', () => {
    const open = reconcileTaskReminders([entry()], 'u1', readable('- [ ] Send the estimate to Mark'), NOW);
    assert.deepEqual(open.cancel, []);
    assert.equal(open.entries[0].seenInNote, true);
    const done = reconcileTaskReminders(open.entries, 'u1', readable('- [x] Send the estimate to Mark'), NOW);
    assert.deepEqual(done.cancel, ['n1']);
});

test('the task taken out of the checklist cancels the reminder only once it was there', () => {
    const neverAdded = reconcileTaskReminders([entry()], 'u1', readable('Promised to send the estimate by Friday'), NOW);
    assert.deepEqual(neverAdded.cancel, []);
    assert.equal(neverAdded.changed, false);
    const removed = reconcileTaskReminders([entry({ seenInNote: true })], 'u1', readable('- [ ] Buy milk'), NOW);
    assert.deepEqual(removed.cancel, ['n1']);
});

test('an open copy in another version keeps the reminder', () => {
    const result = reconcileTaskReminders([entry()], 'u1', readable('- [x] Send the estimate to Mark', '- [ ] Send the estimate to Mark'), NOW);
    assert.deepEqual(result.cancel, []);
});

test('unreadable notes, other accounts and fired reminders', () => {
    const locked = reconcileTaskReminders([entry({ seenInNote: true })], 'u1', () => ({ kind: 'unknown' }), NOW);
    assert.deepEqual(locked.cancel, []);
    const other = reconcileTaskReminders([entry({ userId: 'u2' })], 'u1', () => ({ kind: 'deleted' }), NOW);
    assert.deepEqual(other.cancel, []);
    assert.equal(other.entries.length, 1);
    const fired = reconcileTaskReminders([entry({ at: new Date(NOW - 3600_000).toISOString() })], 'u1', () => ({ kind: 'deleted' }), NOW);
    assert.deepEqual(fired.cancel, []);
    assert.deepEqual(fired.entries, []);
    assert.equal(fired.changed, true);
});

// ─── The reminder follows its line ──────────────────────────────────────────

const { readTaskLine, reminderWhen, whenKey, whenDate } = require('../.test-build/tasks/reminderWhen');
const DAY = new Date(2026, 11, 3, 10, 0);
const said = (over = {}) => entry({ title: 'Позвонить врачу', at: DAY.toISOString(), when: whenKey('чт, 3 дек., 10:00'), ...over });
const line = (when, title = 'Позвонить врачу', mark = ' ') => `- [${mark}] ${title}${when ? ` — ${when}` : ''}`;
/** Passes one after another, as saves of the note come. */
const pass = (entries, ...states) => {
    let result = { entries };
    for (const state of states) result = reconcileTaskReminders(result.entries, 'u1', typeof state === 'function' ? state : readable(...[state].flat()), NOW);
    return result;
};
const at = (item) => new Date(item.at).getTime();

test('the time is read back in every language the app writes, whole year round', () => {
    for (const language of ['en', 'ru', 'de', 'es', 'fr', 'pt', 'hi', 'ja', 'zh', 'ar']) {
        for (let day = 0; day < 365; day += 9) {
            const date = new Date(2027, 0, 1 + day);
            const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
            const read = readTaskLine(`Task — ${reminderWhen(iso, '09:05', language)}`);
            assert.deepEqual([read.title, read.when && whenDate(read.when, date)], ['Task', { date: iso, time: '09:05' }], `${language} ${iso}`);
        }
    }
});

test('what a person may leave after the dash', () => {
    assert.deepEqual(readTaskLine('Врач — чт, 31 декабря, 10.30').when, { month: 11, day: 31, time: '10:30' });
    assert.deepEqual(readTaskLine('Doctor — Dec 31, 3:30 pm').when, { month: 11, day: 31, time: '15:30' });
    assert.deepEqual(readTaskLine('Médico — mar, 2 mar, 09:00').when, { month: 2, day: 2, time: '09:00' });
    assert.equal(readTaskLine('Врач — чт, 31 дек., 10:3').unclear, true);
    assert.equal(readTaskLine('Рейс - 12:40').written, false);
    for (const plain of ['Купить хлеб — срочно', 'Молоко', 'Врач — 45 дек.']) assert.equal(readTaskLine(plain).when, null, plain);
    // No year in the line: the closest one.
    assert.equal(whenDate({ month: 0, day: 2, time: null }, new Date(2026, 11, 31)).date, '2027-01-02');
});

test('unticked again or its note restored: the reminder is set again under its own id', () => {
    for (const gone of [line('чт, 3 дек., 10:00', undefined, 'x'), () => ({ kind: 'deleted' }), '- [ ] Молоко']) {
        const off = pass([said()], line('чт, 3 дек., 10:00'), gone);
        assert.deepEqual([off.cancel, off.entries[0].off], [['n1'], true]);
        const back = pass(off.entries, line('чт, 3 дек., 10:00'));
        assert.deepEqual(back.arm.map((item) => [item.id, at(item), !!item.off]), [['n1', DAY.getTime(), false]]);
        assert.deepEqual(back.cancel, []);
    }
});

test('a time already past is not set again', () => {
    const off = pass([said()], () => ({ kind: 'deleted' }));
    const later = reconcileTaskReminders(off.entries, 'u1', readable(line('чт, 3 дек., 10:00')), DAY.getTime() + 3600_000);
    assert.deepEqual([later.arm, later.cancel], [[], []]);
});

test('a reminder for a task that was never in the note comes back with the note too', () => {
    const off = pass([entry()], () => ({ kind: 'deleted' }));
    assert.equal(pass(off.entries, 'Promised to send the estimate').arm.length, 1);
});

test('no reminder is made up for a task that had none here', () => {
    const result = pass([], line('чт, 3 дек., 10:00'));
    assert.deepEqual([result.arm, result.entries], [[], []]);
    const other = pass([said()], [line('чт, 3 дек., 10:00'), line('пт, 4 дек., 12:00', 'Сдать отчёт')].join('\n'));
    assert.equal(other.entries.length, 1);
    assert.deepEqual(other.arm, []);
});

test('the time edited by hand moves the reminder, also there and back', () => {
    const moved = pass([said()], line('чт, 3 дек., 10:00'), line('чт, 3 дек., 10:30'));
    assert.deepEqual(moved.arm.map(at), [new Date(2026, 11, 3, 10, 30).getTime()]);
    assert.deepEqual(moved.cancel, []);
    assert.deepEqual(pass(moved.entries, line('чт, 3 дек., 10:30')).arm, []);
    assert.deepEqual(pass(moved.entries, line('чт, 3 дек., 10:00')).arm.map(at), [DAY.getTime()]);
    // The day, with the weekday left as it was.
    assert.deepEqual(pass([said()], line('чт, 5 дек., 10:00')).arm.map(at), [new Date(2026, 11, 5, 10, 0).getTime()]);
    // Before it was ever seen in the note.
    assert.equal(pass([said()], line('чт, 3 дек., 11:00')).arm.length, 1);
});

test('half typed keeps the old time; the time taken out cancels, put back sets', () => {
    assert.deepEqual([pass([said()], line('чт, 3 дек., 10:3')).cancel, pass([said()], line('чт, 3 дек., 10:3')).arm], [[], []]);
    const removed = pass([said()], line('чт, 3 дек., 10:00'), line(''));
    assert.deepEqual(removed.cancel, ['n1']);
    assert.equal(pass(removed.entries, line('чт, 3 дек., 12:00')).arm.length, 1);
    // Moved into the past: nothing rings.
    assert.deepEqual(pass([said()], line('чт, 3 дек., 10:00'), line('пн, 30 нояб., 10:00')).cancel, ['n1']);
});

test('the words edited: the reminder stays and says the new ones', () => {
    const renamed = pass([said()], line('чт, 3 дек., 10:00'), line('чт, 3 дек., 10:00', 'Набрать стоматолога'));
    assert.deepEqual(renamed.cancel, []);
    assert.deepEqual(renamed.arm.map((item) => item.title), ['Набрать стоматолога']);
    const then = pass(renamed.entries, line('чт, 3 дек., 11:00', 'Набрать стоматолога'));
    assert.equal(at(then.arm[0]), new Date(2026, 11, 3, 11, 0).getTime());
});

test('a removed task does not hand its reminder to a neighbour at the same time', () => {
    const both = [line('чт, 3 дек., 10:00'), line('чт, 3 дек., 10:00', 'Сдать отчёт')].join('\n');
    const result = pass([said()], both, line('чт, 3 дек., 10:00', 'Сдать отчёт'));
    assert.deepEqual([result.cancel, result.arm], [['n1'], []]);
});

test('two tasks of one name in a note do not pull each other', () => {
    const both = [line('чт, 3 дек., 10:00'), line('чт, 3 дек., 21:00')].join('\n');
    assert.deepEqual(pass([said()], line('чт, 3 дек., 10:00'), both).arm, []);
});

test('the time changed in one version of the note', () => {
    const moved = pass([said()], [line('чт, 3 дек., 10:00'), line('чт, 3 дек., 10:00')], [line('чт, 3 дек., 10:00'), line('чт, 3 дек., 12:00')]);
    assert.deepEqual(moved.arm.map(at), [new Date(2026, 11, 3, 12, 0).getTime()]);
    const next = pass(moved.entries, [line('чт, 3 дек., 10:00'), line('чт, 3 дек., 12:00')]);
    assert.deepEqual([next.arm, next.changed], [[], false]);
});

test('a note protected later: its reminder is set again without the words', () => {
    const result = pass([said()], () => ({ kind: 'readable', texts: [line('чт, 3 дек., 10:00')], hidden: true }));
    assert.deepEqual(result.arm.map((item) => item.hidden), [true]);
});

test('one that rang follows a new time for a while', () => {
    const seen = pass([said()], line('чт, 3 дек., 10:00')).entries;
    const rang = reconcileTaskReminders(seen, 'u1', readable(line('чт, 3 дек., 10:00')), DAY.getTime() + 3600_000);
    assert.deepEqual([rang.cancel, rang.arm, rang.entries[0].off], [[], [], true]);
    const again = reconcileTaskReminders(rang.entries, 'u1', readable(line('пт, 4 дек., 10:00')), DAY.getTime() + 7200_000);
    assert.deepEqual(again.arm.map(at), [new Date(2026, 11, 4, 10, 0).getTime()]);
    assert.deepEqual(reconcileTaskReminders(rang.entries, 'u1', readable(line('чт, 3 дек., 10:00')), DAY.getTime() + 8 * 24 * 3600_000).entries, []);
});
