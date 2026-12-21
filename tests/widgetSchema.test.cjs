const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../.test-build/widgets/widgets/widgetSchema.js');
const runtime = require('../.test-build/widgets/widgets/widgetRuntime.js');
const templates = require('../.test-build/widgets/widgets/widgetTemplates.js');

const { validateWidgetSchema, parseWidgetReply, actionHref, fitSize, usesCalendar } = schema;

const ok = (input) => {
    const result = validateWidgetSchema(input);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
};

test('a full reply from the AI is accepted and normalised', () => {
    const { schema: s } = ok({
        v: 1, title: 'Отпуск', size: 'small', background: 'dark', accent: 'green',
        blocks: [
            { type: 'countdown', date: '2027-07-01', label: 'до отпуска' },
            { type: 'buttons', buttons: [{ label: 'Записать', action: { kind: 'record', tag: '#Отпуск' } }] },
        ],
    });
    assert.equal(s.v, 1);
    assert.equal(s.background, 'dark');
    assert.equal(s.accent, '#22A35A');
    assert.equal(s.blocks[0].type, 'countdown');
    assert.equal(s.blocks[0].mode, 'until');
    assert.equal(s.blocks[0].repeat, 'none');
    assert.deepEqual(s.blocks[1].buttons[0].action, { kind: 'record', tag: 'отпуск' });
    assert.equal(s.blocks[1].buttons[0].icon, 'mic');
    assert.deepEqual(s.blocks.map(b => b.id), ['b1', 'b2']);
});

test('unknown blocks, fields and actions are dropped, never passed on', () => {
    const { schema: s, warnings } = ok({
        title: 'x',
        script: 'alert(1)',
        blocks: [
            { type: 'html', html: '<script>alert(1)</script>' },
            { type: 'text', text: 'hello', onClick: 'eval()' },
            { type: 'buttons', buttons: [
                { label: 'js', action: { kind: 'url', url: 'javascript:alert(1)' } },
                { label: 'intent', action: { kind: 'url', url: 'intent://scan/#Intent;scheme=zxing;end' } },
                { label: 'file', action: { kind: 'url', url: 'file:///sdcard/x' } },
                { label: 'ok', action: { kind: 'url', url: 'https://example.com/a?b=c' } },
            ] },
        ],
    });
    assert.equal(s.script, undefined);
    assert.equal(s.blocks.length, 2);
    assert.equal(s.blocks[0].onClick, undefined);
    assert.equal(s.blocks[1].buttons.length, 1);
    assert.equal(s.blocks[1].buttons[0].action.url, 'https://example.com/a?b=c');
    assert.ok(warnings.some(w => w.code === 'unknown_block'));
    assert.equal(warnings.filter(w => w.code === 'bad_action').length, 3);
});

test('nothing usable is an error, as is another schema version', () => {
    assert.equal(validateWidgetSchema(null).ok, false);
    assert.equal(validateWidgetSchema({ blocks: [] }).ok, false);
    assert.equal(validateWidgetSchema({ blocks: [{ type: 'weather' }] }).ok, false);
    assert.equal(validateWidgetSchema({ v: 2, blocks: [{ type: 'text', text: 'a' }] }).ok, false);
});

test('texts are cleaned and cut, control and bidi characters removed', () => {
    const { schema: s } = ok({ title: 'a'.repeat(100), blocks: [{ type: 'text', text: 'x\u202Ey\u0007z\n\n second line' }] });
    assert.equal(s.title.length, 40);
    assert.equal(s.blocks[0].text, 'xyz second line');
});

test('countdown dates must be real calendar dates', () => {
    assert.equal(validateWidgetSchema({ blocks: [{ type: 'countdown', date: '2027-02-30' }] }).ok, false);
    assert.equal(validateWidgetSchema({ blocks: [{ type: 'countdown', date: 'next friday' }] }).ok, false);
    const { schema: s } = ok({ blocks: [{ type: 'days_since', date: '2026-1-5' }] });
    assert.equal(s.blocks[0].date, '2026-01-05');
    assert.equal(s.blocks[0].mode, 'since');
});

test('counters and checklists keep their limits and given ids', () => {
    const { schema: s } = ok({ blocks: [
        { type: 'counter', id: 'water', label: 'Вода', step: '2', goal: 8, reset: 'DAILY' },
        { type: 'counter', id: 'water', label: 'dup', step: 99999 },
        { type: 'checklist', items: Array.from({ length: 20 }, (_, i) => `item ${i}`) },
    ] });
    assert.equal(s.blocks[0].id, 'water');
    assert.equal(s.blocks[0].step, 2);
    assert.equal(s.blocks[0].reset, 'daily');
    assert.notEqual(s.blocks[1].id, 'water');
    assert.equal(s.blocks[1].step, 1000);
    assert.equal(s.blocks[2].items.length, 8);
});

test('at most six blocks and four buttons', () => {
    const { schema: s } = ok({
        blocks: [
            { type: 'buttons', buttons: Array.from({ length: 6 }, () => ({ action: { kind: 'new' } })) },
            ...Array.from({ length: 9 }, (_, i) => ({ type: 'text', text: `t${i}` })),
        ],
    });
    assert.equal(s.blocks.length, 6);
    assert.equal(s.blocks[0].buttons.length, 4);
});

test('the size grows when the blocks do not fit', () => {
    const { schema: s, warnings } = ok({ size: 'small', blocks: [{ type: 'checklist', items: ['a', 'b', 'c', 'd', 'e', 'f'] }] });
    assert.equal(s.size, 'large');
    assert.ok(warnings.some(w => w.code === 'size_grown'));
    assert.equal(fitSize([{ type: 'text', size: 'm' }], 'large'), 'large');
});

test('app actions need a package name; data blocks are checked per source', () => {
    const { schema: s, warnings } = ok({ blocks: [
        { type: 'buttons', buttons: [
            { label: 'Spotify', action: { kind: 'app', package: 'com.spotify.music' } },
            { label: 'bad', action: { kind: 'app', package: 'rm -rf /' } },
        ] },
        { type: 'weather', lat: '55.7558', lon: 37.6173, place: 'Москва' },
        { type: 'data', source: 'fx', base: 'usd', symbols: ['eur', 'RUB', 'USD', 'x', 'GBP', 'JPY'] },
        { type: 'data', source: 'crypto', ids: 'bitcoin, ethereum' },
        { type: 'data', source: 'news', url: 'http://insecure.example.com/rss' },
        { type: 'data', source: 'weather', lat: 200, lon: 0 },
    ] });
    assert.equal(s.blocks[0].buttons.length, 1);
    assert.deepEqual(s.blocks[1], { type: 'data', source: 'weather', label: '', lat: 55.7558, lon: 37.6173, units: 'metric', place: 'Москва', id: 'b2' });
    assert.deepEqual(s.blocks[2].symbols, ['EUR', 'RUB', 'GBP']);
    assert.equal(s.blocks[2].base, 'USD');
    assert.deepEqual(s.blocks[3].ids, ['bitcoin', 'ethereum']);
    assert.equal(s.blocks[3].vs, 'usd');
    assert.equal(s.blocks.length, 4);
    assert.equal(warnings.filter(w => w.code === 'bad_data_source').length, 2);
});

test('replies wrapped in text or code fences are parsed', () => {
    const reply = 'Here you go:\n```json\n{"widget": {"title": "A {b}", "blocks": [{"type": "text", "text": "say \\"hi\\" }"}]}}\n```\nEnjoy';
    const result = parseWidgetReply(reply);
    assert.equal(result.ok, true);
    assert.equal(result.schema.title, 'A {b}');
    assert.equal(result.schema.blocks[0].text, 'say "hi" }');
    assert.equal(parseWidgetReply('sorry, I cannot').ok, false);
});

test('the part that cannot be built is kept to tell the person', () => {
    const { schema: s } = ok({ unsupported: 'Live stock prices need a key', blocks: [{ type: 'text', text: 'a' }] });
    assert.equal(s.unsupported, 'Live stock prices need a key');
});

test('protected notes only with an explicit switch; privacy defaults to titles', () => {
    assert.equal(ok({ includeProtected: 'yes', blocks: [{ type: 'notes' }] }).schema.includeProtected, undefined);
    assert.equal(ok({ includeProtected: true, blocks: [{ type: 'notes' }] }).schema.includeProtected, true);
    assert.equal(ok({ privacy: 'counts', blocks: [{ type: 'notes' }] }).schema.privacy, 'counts');
    assert.equal(ok({ blocks: [{ type: 'notes' }] }).schema.privacy, 'titles');
});

test('buttons open Vaulto deep links with their parameters encoded', () => {
    assert.equal(actionHref({ kind: 'record', tag: 'покупки' }), 'vaultonote://record?tag=%D0%BF%D0%BE%D0%BA%D1%83%D0%BF%D0%BA%D0%B8');
    assert.equal(actionHref({ kind: 'new' }), 'vaultonote://new');
    assert.equal(actionHref({ kind: 'ask', question: 'What & why?' }), 'vaultonote://ask?q=What%20%26%20why%3F');
    assert.equal(actionHref({ kind: 'tag', tag: 'work' }), 'vaultonote://tag/work');
    assert.equal(actionHref({ kind: 'note', id: 'abc-1' }), 'vaultonote://note/abc-1');
    assert.equal(actionHref({ kind: 'url', url: 'https://x.org' }), 'https://x.org');
    assert.equal(actionHref({ kind: 'app', package: 'com.a.b' }), 'package:com.a.b');
    assert.equal(actionHref({ kind: 'home' }), 'vaultonote://home');
});

// ─── runtime (mirrored by AiWidgetRenderer.kt) ──────────────────────────────

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0);

test('countdown: days left, passed dates, yearly anniversaries', () => {
    assert.equal(runtime.countdownDays({ date: '2026-12-31', mode: 'until', repeat: 'none' }, at(2026, 12, 19)), 12);
    assert.equal(runtime.countdownDays({ date: '2026-12-19', mode: 'until', repeat: 'none' }, at(2026, 12, 19, 23)), 0);
    assert.equal(runtime.countdownDays({ date: '2026-12-01', mode: 'until', repeat: 'none' }, at(2026, 12, 19)), 0);
    assert.equal(runtime.countdownPassed({ date: '2026-12-01', mode: 'until', repeat: 'none' }, at(2026, 12, 19)), true);
    assert.equal(runtime.countdownDays({ date: '1990-12-20', mode: 'until', repeat: 'yearly' }, at(2026, 12, 19)), 1);
    assert.equal(runtime.countdownDays({ date: '1990-12-18', mode: 'until', repeat: 'yearly' }, at(2026, 12, 19)), 364);
    assert.equal(runtime.countdownDays({ date: '2000-02-29', mode: 'until', repeat: 'yearly' }, at(2027, 2, 1)), 27);
    assert.equal(runtime.countdownDays({ date: '2026-12-01', mode: 'since', repeat: 'none' }, at(2026, 12, 19)), 18);
});

test('periods: a new day, Monday-based week and month start over', () => {
    assert.equal(runtime.periodKey('never', at(2026, 12, 19)), '');
    assert.equal(runtime.periodKey('daily', at(2026, 12, 19)), 'd2026-12-19');
    assert.notEqual(runtime.periodKey('daily', at(2026, 12, 19, 23)), runtime.periodKey('daily', at(2026, 12, 20, 0)));
    // 2026-12-20 is a Sunday, 2026-12-21 a Monday.
    assert.equal(runtime.periodKey('weekly', at(2026, 12, 14)), runtime.periodKey('weekly', at(2026, 12, 20)));
    assert.notEqual(runtime.periodKey('weekly', at(2026, 12, 20)), runtime.periodKey('weekly', at(2026, 12, 21)));
    assert.equal(runtime.periodKey('monthly', at(2026, 12, 1)), 'm2026-12');
});

test('quotes: one per day in turn, or the next one on tap', () => {
    const block = { items: ['a', 'b', 'c'], rotate: 'daily' };
    const first = runtime.quoteIndex(block, at(2026, 12, 19));
    assert.equal(runtime.quoteIndex(block, at(2026, 12, 20)), (first + 1) % 3);
    assert.equal(runtime.quoteIndex({ items: ['a', 'b', 'c'], rotate: 'tap' }, at(2026, 12, 19), 4), 1);
    assert.equal(runtime.quoteIndex({ items: ['a'], rotate: 'daily' }, at(2026, 12, 19)), 0);
});

// ─── templates (no AI) ──────────────────────────────────────────────────────

test('every template builds a valid widget from its defaults plus the required input', () => {
    const input = {
        countdown: { label: 'Отпуск', date: '2027-07-01' },
        since: { label: 'Не курю', date: '2026-01-01' },
        habit: { label: 'Вода' },
        checklist: { title: 'Утро', items: 'Зарядка\nДуш\nКофе' },
        quotes: { items: 'One\nTwo' },
        record: { tags: '#работа\nидеи' },
        tasks: { tag: 'покупки' },
        notes: {},
        clock: {},
    };
    for (const template of templates.WIDGET_TEMPLATES) {
        const result = templates.buildFromTemplate(template.id, input[template.id] ?? {});
        assert.equal(result.ok, true, `${template.id}: ${JSON.stringify(result)}`);
    }
    const habit = templates.buildFromTemplate('habit', { label: 'Вода', goal: '8' });
    assert.equal(habit.schema.blocks[0].goal, 8);
    assert.equal(habit.schema.blocks[0].reset, 'daily');
    const record = templates.buildFromTemplate('record', { tags: '#работа\nидеи' });
    assert.deepEqual(record.schema.blocks[0].buttons.map(b => b.action.tag), ['работа', 'идеи']);
});

test('a template without its required input fails instead of building an empty widget', () => {
    assert.equal(templates.buildFromTemplate('countdown', { label: 'x' }).ok, false);
    assert.equal(templates.buildFromTemplate('checklist', { title: '' }).ok, false);
    assert.equal(templates.buildFromTemplate('nope', {}).ok, false);
});

// ─── note snapshot and privacy ──────────────────────────────────────────────

const snap = require('../.test-build/widgets/widgets/widgetSnapshot.js');
const prompt = require('../.test-build/widgets/widgets/widgetPrompt.js');

const NOW = new Date(2026, 11, 19, 15, 0, 0).getTime();
const DAY = 86400000;
const note = (id, extra = {}) => ({
    id, title: `Note ${id}`, plain: `Note ${id}\ntext`, taskText: '', createdAt: NOW - DAY * 10, updatedAt: NOW - 1000,
    pinned: false, audioSeconds: 0, protected: false, hidden: false, localOnly: false, locked: false, deleted: false, ...extra,
});
const widget = (blocks, extra = {}) => validateWidgetSchema({ blocks, ...extra }).schema;

test('snapshot: protected, hidden, phone-only, locked and deleted notes stay off the home screen', () => {
    const notes = [
        note('a'), note('p', { protected: true }), note('h', { hidden: true }), note('l', { localOnly: true }),
        note('x', { locked: true }), note('d', { deleted: true }),
    ];
    const s = snap.buildWidgetSnapshot(widget([{ type: 'notes', limit: 6 }]), notes, [], { now: NOW, appLocked: false });
    assert.deepEqual(s.blocks.b1.rows.map(r => r.text), ['Note a']);
    const all = snap.buildWidgetSnapshot(widget([{ type: 'notes', limit: 6 }], { includeProtected: true }), notes, [], { now: NOW, appLocked: false });
    assert.deepEqual(all.blocks.b1.rows.map(r => r.text).sort(), ['Note a', 'Note h', 'Note l', 'Note p']);
});

test('snapshot: with the app lock only numbers, unless titles were allowed; "numbers only" never shows titles', () => {
    const notes = [note('a', { createdAt: NOW - 1000 })];
    const blocks = [{ type: 'notes' }, { type: 'stat', metric: 'notes_today' }];
    const locked = snap.buildWidgetSnapshot(widget(blocks), notes, [], { now: NOW, appLocked: true });
    assert.deepEqual(locked.blocks.b1, { locked: true });
    assert.equal(locked.blocks.b2.value, 1);
    const allowed = snap.buildWidgetSnapshot(widget(blocks, { titlesWhenLocked: true }), notes, [], { now: NOW, appLocked: true });
    assert.equal(allowed.blocks.b1.rows.length, 1);
    const counts = snap.buildWidgetSnapshot(widget(blocks, { privacy: 'counts' }), notes, [], { now: NOW, appLocked: false });
    assert.deepEqual(counts.blocks.b1, { locked: true });
});

test('snapshot: notes by tag and pinned first; tasks open only, by tag and due date', () => {
    const notes = [
        note('a', { plain: 'Shop #покупки', title: 'Shop', taskText: '- [ ] Молоко\n- [x] Хлеб\n- [ ] Сыр', updatedAt: NOW - 5000 }),
        note('b', { plain: 'Work #work', title: 'Work', taskText: '- [ ] Call Anna', pinned: true }),
    ];
    const s = snap.buildWidgetSnapshot(widget([
        { type: 'notes', tag: 'покупки' },
        { type: 'notes' },
        { type: 'tasks', tag: 'покупки' },
        { type: 'tasks', due: 'today' },
        { type: 'stat', metric: 'open_tasks' },
    ]), notes, [{ noteId: 'b', title: 'Call Anna', at: NOW + 3600000 }], { now: NOW, appLocked: false });
    assert.deepEqual(s.blocks.b1.rows.map(r => r.text), ['Shop']);
    assert.deepEqual(s.blocks.b2.rows.map(r => r.text), ['Work', 'Shop']);
    assert.deepEqual(s.blocks.b3.rows.map(r => r.text), ['Молоко', 'Сыр']);
    assert.equal(s.blocks.b3.rows[0].href, 'vaultonote://note/a');
    assert.deepEqual(s.blocks.b4.rows.map(r => r.text), ['Call Anna']);
    assert.equal(s.blocks.b5.value, 3);
});

test('snapshot: no note blocks, no snapshot; streak and voice minutes', () => {
    assert.equal(snap.buildWidgetSnapshot(widget([{ type: 'clock' }]), [note('a')], [], { now: NOW, appLocked: false }), null);
    const notes = [0, 1, 2, 4].map(d => note(`n${d}`, { createdAt: NOW - d * DAY, audioSeconds: 90 }));
    assert.equal(snap.statValue('streak_days', notes, [], NOW), 3);
    assert.equal(snap.statValue('voice_minutes_week', notes, [], NOW), 6);
    assert.equal(snap.statValue('notes_week', notes, [], NOW), 4);
});

test('the prompt carries the description and the current widget, never notes', () => {
    const instruction = prompt.buildWidgetInstruction(new Date(2026, 11, 19), 'en-US');
    assert.match(instruction, /Today is 2026-12-19/);
    assert.match(instruction, /must be in English/, 'the app language, not the description\'s');
    assert.match(prompt.buildWidgetInstruction(new Date(2026, 11, 19), 'ru'), /must be in Russian/);
    assert.equal(prompt.languageName('xx'), 'English');
    assert.match(prompt.buildWidgetRequest('days to new year', undefined, 'en'), /in English/);
    assert.match(instruction, /"type":"countdown"/);
    const request = prompt.buildWidgetRequest('  добавь кнопку записи  ', widget([{ type: 'clock' }]));
    assert.match(request, /Current widget:/);
    assert.match(request, /Request: добавь кнопку записи$/);
    assert.equal(prompt.buildWidgetRequest('x'), 'Description: x');
    assert.match(request, /Keep every existing block/);
    // The schema for the on-device model is itself valid JSON Schema-ish and lists every block type.
    const variants = prompt.WIDGET_JSON_SCHEMA.properties.blocks.items.anyOf;
    assert.deepEqual(variants.map(v => v.properties.type.enum[0]), schema.WIDGET_BLOCK_TYPES);
    variants.forEach(v => assert.equal(v.required[0], 'type'));
    const counter = variants.find(v => v.properties.type.enum[0] === 'counter');
    assert.deepEqual(Object.keys(counter.properties).filter(k => ['unit', 'goal', 'step', 'reset'].includes(k)).sort(), ['goal', 'reset', 'step', 'unit']);
    assert.equal(counter.properties.goal.type, 'number');
    const text = variants.find(v => v.properties.type.enum[0] === 'text');
    assert.deepEqual(text.properties.size.enum, ['s', 'm', 'l']);
    assert.deepEqual(variants.find(v => v.properties.type.enum[0] === 'countdown').required, ['type', 'date']);
});

test('a block list under a misnamed key (small models) is still found', () => {
    const { schema: s } = ok({ title: 'x', blocks: 2, blocks_list: [{ type: 'text', text: 'a' }, { type: 'clock' }] });
    assert.equal(s.blocks.length, 2);
});

// ─── plans, meetings, calendar ────────────────────────────────────────────────

test('plans: the day plan has dated tasks (reminders or dates in the item), overdue first; ticks carry note and text', () => {
    const at = (h, dayOffset = 0) => new Date(2026, 11, 19 + dayOffset, h, 0).getTime();
    const notes = [
        note('a', { taskText: '- [ ] Call Anna\n- [ ] Send report 2026-12-19 17:30\n- [x] Done 2026-12-19\n- [ ] Someday' }),
        note('b', { taskText: '- [ ] Pay rent 18.12\n- [ ] Dentist 2026-12-22 09:00\n- [ ] Buy gift 20.12' }),
    ];
    const reminders = [{ noteId: 'a', title: 'Call Anna', at: at(16) }];
    const day = snap.buildWidgetSnapshot(widget([{ type: 'agenda', range: 'today' }]), notes, reminders, { now: NOW, appLocked: false });
    assert.deepEqual(day.blocks.b1.rows.map(r => r.text), ['Pay rent 18.12', 'Call Anna', 'Send report 2026-12-19 17:30']);
    assert.equal(day.blocks.b1.rows[0].overdue, true);
    assert.equal(day.blocks.b1.rows[0].allDay, true);
    assert.deepEqual(day.blocks.b1.rows[1].task, { n: 'a', t: 'Call Anna' });
    assert.equal(day.blocks.b1.rows[1].at, at(16));
    const tomorrow = snap.buildWidgetSnapshot(widget([{ type: 'agenda', range: 'tomorrow' }]), notes, reminders, { now: NOW, appLocked: false });
    assert.deepEqual(tomorrow.blocks.b1.rows.map(r => r.text), ['Buy gift 20.12']);
    const week = snap.buildWidgetSnapshot(widget([{ type: 'plan', range: 'week' }]), notes, reminders, { now: NOW, appLocked: false });
    assert.equal(week.blocks.b1.rows.length, 5);
    assert.equal(snap.dueFromText('Meet 31.02', NOW), null, 'no such date');
    const locked = snap.buildWidgetSnapshot(widget([{ type: 'agenda' }, { type: 'events', range: 'next' }]), notes, reminders, { now: NOW, appLocked: true });
    assert.deepEqual(locked.blocks, { b1: { locked: true }, b2: { locked: true } }, 'with the app lock: counts only, also for calendar titles');
});

test('meetings: preset or #meeting notes, newest first, open action items of the latest under it', () => {
    const notes = [
        note('old', { meeting: true, createdAt: NOW - 3 * DAY, title: 'Weekly sync' }),
        note('new', { meeting: true, createdAt: NOW - DAY, title: 'Planning', taskText: 'summary', meetingTaskText: '- [ ] Draft budget — Oleg\n- [x] Book room\n- [ ] Send notes' }),
        note('plain', { createdAt: NOW, title: 'Groceries' }),
    ];
    const s = snap.buildWidgetSnapshot(widget([{ type: 'meetings', limit: 2 }]), notes, [], { now: NOW, appLocked: false });
    assert.deepEqual(s.blocks.b1.rows.map(r => [r.text, !!r.sub]), [['Planning', false], ['Draft budget — Oleg', true], ['Send notes', true], ['Weekly sync', false]]);
    assert.deepEqual(s.blocks.b1.rows[1].task, { n: 'new', t: 'Draft budget — Oleg' });
    assert.equal(snap.isMeetingText('Call with team #встреча'), true);
    assert.equal(snap.isMeetingText('#work notes'), false);
});

test('notes: only voice recordings, newest first; calendar blocks parse and need READ_CALENDAR', () => {
    const notes = [note('t', { createdAt: NOW - 1000 }), note('v1', { audioSeconds: 30, createdAt: NOW - 5000 }), note('v2', { audioSeconds: 60, createdAt: NOW - 2000 })];
    const s = snap.buildWidgetSnapshot(widget([{ type: 'notes', voice: true }]), notes, [], { now: NOW, appLocked: false });
    assert.deepEqual(s.blocks.b1.rows.map(r => r.text), ['Note v2', 'Note v1']);
    const { schema: w } = ok({ blocks: [{ type: 'calendar', range: 'next' }, { type: 'agenda', range: 'week', events: false }, { type: 'meeting_notes' }] });
    assert.deepEqual(w.blocks.map(b => b.type), ['events', 'agenda', 'meetings']);
    assert.equal(w.blocks[0].record, true);
    assert.equal(usesCalendar(w), true);
    assert.equal(usesCalendar(ok({ blocks: [{ type: 'agenda', events: false }] }).schema), false);
    assert.equal(actionHref({ kind: 'digest' }), 'vaultonote://digest?period=day');
});

test('snapshot timing: nothing is written before the key is loaded; locked notes never wipe a filled block', () => {
    assert.equal(snap.snapshotsAllowed('loading'), false);
    assert.equal(snap.snapshotsAllowed('locked'), false);
    assert.equal(snap.snapshotsAllowed(null), false);
    assert.equal(snap.snapshotsAllowed('ready'), true);
    assert.equal(snap.snapshotsAllowed('uninitialized'), true, 'no encryption yet: plain notes');
});

test('read certainty: only a settled, fully decrypted read is complete', () => {
    const read = { encryptionStatus: 'ready', failed: false, locked: 0, unreadable: 0, syncing: false };
    assert.equal(snap.readCertainty(read), 'complete');
    assert.equal(snap.readCertainty({ ...read, encryptionStatus: 'uninitialized' }), 'complete', 'no encryption yet: plain notes');
    assert.equal(snap.readCertainty({ ...read, syncing: true }), 'unsettled', 'a sync is writing notes');
    assert.equal(snap.readCertainty({ ...read, locked: 2 }), 'unsettled', 'the key is not loaded for some rows');
    assert.equal(snap.readCertainty({ ...read, failed: true }), 'unsettled', 'the database could not be read');
    assert.equal(snap.readCertainty({ ...read, encryptionStatus: 'loading' }), 'unsettled');
    assert.equal(snap.readCertainty({ ...read, unreadable: 1 }), 'partial', 'a damaged note: shown data may change, never to empty');
});

test('decide snapshot: blocks become empty only after a complete read', () => {
    const previous = { updatedAt: 1, complete: true, blocks: { m: { rows: [{ text: 'Planning', href: 'x' }] }, s: { value: 3 } } };
    const empty = { updatedAt: 2, blocks: { m: { rows: [] }, s: { value: 0 } } };
    const partly = { updatedAt: 2, blocks: { m: { rows: [] }, s: { value: 5 } } };
    assert.equal(snap.decideSnapshot(previous, empty, 'unsettled'), null, 'all empty while unsettled: the widget stays');
    assert.equal(snap.decideSnapshot(previous, partly, 'unsettled'), null, 'unsettled: no block that showed something changes');
    assert.deepEqual(snap.decideSnapshot(previous, partly, 'partial'), { updatedAt: 2, complete: false, blocks: { m: previous.blocks.m, s: { value: 5 } } });
    assert.equal(snap.decideSnapshot(previous, empty, 'partial'), null);
    assert.deepEqual(snap.decideSnapshot(previous, empty, 'complete'), { ...empty, complete: true }, 'complete: empty is the truth');
    assert.equal(snap.decideSnapshot(null, empty, 'unsettled'), null, 'nothing shown yet: do not say "nothing" too early');
    assert.deepEqual(snap.decideSnapshot(null, partly, 'unsettled'), { ...partly, complete: false });
    const filled = { updatedAt: 2, blocks: { m: { rows: [{ text: 'New', href: 'y' }] }, s: { value: 3 } } };
    const fromEmpty = { updatedAt: 1, blocks: { m: { rows: [] }, s: { value: 0 } } };
    assert.deepEqual(snap.decideSnapshot(fromEmpty, filled, 'unsettled').blocks, filled.blocks, 'an empty block may be filled any time');
    const privacy = { updatedAt: 2, blocks: { m: { locked: true }, s: { value: 0 } } };
    assert.deepEqual(snap.decideSnapshot(previous, privacy, 'partial').blocks.m, { locked: true }, 'privacy lock is not "empty"');
});

test('snapshot after a cold start: a list read while notes are locked, half-decrypted or synced never empties the widget', () => {
    const plan = widget([{ type: 'agenda', range: 'today' }, { type: 'meetings', limit: 2 }]);
    const yesterday = new Date(NOW - DAY);
    const due = `${String(yesterday.getDate()).padStart(2, '0')}.${String(yesterday.getMonth() + 1).padStart(2, '0')}`;
    const full = [note('n1', { meeting: true, title: 'Weekly planning #meeting', taskText: `- [ ] Pay rent ${due}\n- [ ] Send notes to team` })];
    const build = notes => snap.buildWidgetSnapshot(plan, notes, [], { now: NOW, appLocked: false });
    const settled = { encryptionStatus: 'ready', failed: false, locked: 0, unreadable: 0, syncing: false };
    const shown = snap.decideSnapshot(null, build(full), snap.readCertainty(settled));
    assert.equal(shown.complete, true);
    assert.equal(shown.blocks.b1.rows.length, 1);
    assert.equal(shown.blocks.b2.rows.length, 3);
    // The key is restored but the notes are still locked: they read as locked and are left out.
    const locked = [note('n1', { locked: true, title: '', taskText: '' })];
    assert.equal(snap.decideSnapshot(shown, build(locked), snap.readCertainty({ ...settled, locked: 1 })), null);
    // The list is empty for a moment while the first sync rewrites the notes.
    assert.equal(snap.decideSnapshot(shown, build([]), snap.readCertainty({ ...settled, syncing: true })), null);
    // Title decrypted, the shown version not yet (its key row still locked): no tasks.
    const half = [note('n1', { meeting: true, title: 'Weekly planning #meeting', taskText: '' })];
    assert.equal(snap.decideSnapshot(shown, build(half), snap.readCertainty({ ...settled, locked: 1 })), null);
    // The version is damaged for good ("[Encrypted]"): what can be read is shown, the plan is not emptied.
    const damaged = snap.decideSnapshot(shown, build(half), snap.readCertainty({ ...settled, unreadable: 1 }));
    assert.deepEqual(damaged.blocks.b1, shown.blocks.b1);
    assert.equal(damaged.complete, false);
    // The database could not be read.
    assert.equal(snap.decideSnapshot(shown, build([]), snap.readCertainty({ ...settled, failed: true })), null);
    // Rent paid, read complete: the plan is empty for real.
    const paid = [note('n1', { meeting: true, title: 'Weekly planning #meeting', taskText: `- [x] Pay rent ${due}\n- [ ] Send notes to team` })];
    const after = snap.decideSnapshot(shown, build(paid), snap.readCertainty(settled));
    assert.deepEqual(after.blocks.b1, { rows: [] });
    assert.equal(after.blocks.b2.rows.length, 2);
});

// ─── server data (POST /widgets/data, mocked answers) ───────────────────────

const data = require('../.test-build/widgets/widgets/widgetData.js');

const dataWidget = () => ({ id: 'w1', schema: widget([
    { type: 'data', id: 'wx', source: 'weather', lat: 55.75, lon: 37.62, place: 'Moscow' },
    { type: 'data', id: 'fx', source: 'fx', base: 'USD', symbols: ['EUR', 'RUB'] },
    { type: 'data', id: 'btc', source: 'crypto', ids: ['bitcoin'] },
    { type: 'data', id: 'news', source: 'news', url: 'https://example.com/feed.xml', limit: 2 },
]) });

test('data: due blocks become request items in the server contract', () => {
    const items = data.dueDataItems([dataWidget()], {}, NOW);
    assert.deepEqual(items.map(i => i.key), ['w1:wx', 'w1:fx', 'w1:btc', 'w1:news']);
    assert.deepEqual(items[0], { key: 'w1:wx', source: 'weather', params: { lat: 55.75, lon: 37.62, units: 'metric' } });
    assert.deepEqual(items[1].params, { base: 'USD', symbols: ['EUR', 'RUB'] });
    assert.deepEqual(items[2].params, { ids: ['bitcoin'], vs: 'usd' });
    assert.deepEqual(items[3].params, { url: 'https://example.com/feed.xml', limit: 2 });
    const wxParams = data.paramsSignature(items[0]);
    const later = data.dueDataItems([dataWidget()], { 'w1:wx': { triedAt: NOW, nextAt: NOW + 1000, params: wxParams } }, NOW);
    assert.equal(later.length, 3);
    assert.equal(data.dueDataItems([dataWidget()], { 'w1:wx': { triedAt: NOW, nextAt: NOW + 1000, params: wxParams } }, NOW, true).length, 4);
});

test('data: 404 (endpoint not deployed), errors and junk read as unavailable; retry in 15 min', () => {
    assert.deepEqual(data.parseDataResponse(404, { detail: 'Not Found' }), { items: [], unavailable: true });
    assert.equal(data.parseDataResponse(0, null).unavailable, true);
    assert.equal(data.parseDataResponse(200, { nope: 1 }).unavailable, true);
    const parsed = data.parseDataResponse(200, { items: [
        { key: 'a', ok: true, data: {}, fetched_at: '2026-12-19T10:00:00Z', refresh_after_s: 60 },
        { key: 'b', ok: false, error: 'rate_limited', refresh_after_s: 3600 },
        { nokey: true },
    ], server_time: 'x' });
    assert.equal(parsed.items.length, 2);
    assert.equal(data.nextRefreshAt(parsed.items[0], NOW), NOW + 15 * 60 * 1000, 'never sooner than 15 minutes');
    assert.equal(data.nextRefreshAt(parsed.items[1], NOW), NOW + 3600 * 1000, 'errors carry the wait too');
    assert.equal(data.nextRefreshAt(null, NOW), NOW + 15 * 60 * 1000);
    assert.equal(data.nextRefreshAt({ key: 'c', ok: true, data: {} }, NOW), NOW + 30 * 60 * 1000);
});

test('data: weather, rates, crypto and news become the lines the widget shows', () => {
    const blocks = dataWidget().schema.blocks;
    const wx = data.formatDataView(blocks[0], { lat: 55.75, lon: 37.62, units: 'metric', timezone: 'Europe/Moscow', current: { time: '2026-12-19T10:00', temperature: -3.4, apparent_temperature: -8, humidity: 80, weather_code: 71, is_day: 1, wind_speed: 4 }, daily: [{ date: '2026-12-19', weather_code: 71, temp_max: -1.6, temp_min: -8.2 }], attribution: 'Weather data by Open-Meteo.com' }, NOW, 'en');
    assert.equal(wx.value, '❄️ -3°C');
    assert.equal(wx.caption, 'Moscow · -8…-2°C');
    assert.equal(wx.attribution, 'Weather data by Open-Meteo.com', 'the server names its source');
    const fx = data.formatDataView(blocks[1], { base: 'USD', rates: { EUR: 0.9213, RUB: 99.5 } }, NOW, 'en');
    assert.deepEqual(fx.rows.map(r => r.text), ['1 USD = 0.9213 EUR', '1 USD = 99.5 RUB']);
    const btc = data.formatDataView(blocks[2], { prices: { bitcoin: { usd: 97123.4, change_24h: 2.345, changes_24h: { usd: 2.345 } } }, missing: [], attribution: 'CoinGecko' }, NOW, 'en', true);
    assert.equal(btc.value, '97,123 USD');
    assert.equal(btc.caption, 'bitcoin · +2.3%');
    assert.equal(btc.stale, true);
    const news = data.formatDataView(blocks[3], { title: 'Feed', items: [
        { title: 'One', link: 'https://example.com/1' }, { title: 'Two', link: 'javascript:alert(1)' }, { title: 'Three' },
    ] }, NOW, 'en');
    assert.deepEqual(news.rows, [{ text: 'One', href: 'https://example.com/1' }, { text: 'Two' }]);
    assert.equal(news.attribution, 'example.com');
    assert.equal(data.formatDataView(blocks[0], { current: {} }, NOW, 'en'), null);
    assert.equal(data.formatDataView(blocks[1], { rates: {} }, NOW, 'en'), null);
});

test('a change in words keeps the blocks it was not asked to remove', () => {
    const before = widget([{ type: 'countdown', date: '2027-03-03', label: 'until birthday' }]);
    const after = widget([{ type: 'text', text: '🎂 Mar 3' }]);
    after.blocks[0].id = 'b9';
    const kept = prompt.keepBlocksOnChange(before, after, 'show the date and a cake icon');
    assert.deepEqual(kept.blocks.map(b => b.type), ['text', 'countdown'], 'the day count comes back');
    assert.ok(kept.blocks.length >= before.blocks.length);
    assert.equal(prompt.keepBlocksOnChange(before, after, 'remove the countdown, only the date'), after);
    assert.equal(prompt.keepBlocksOnChange(before, after, 'убери отсчёт'), after);
    assert.equal(prompt.keepBlocksOnChange(before, after, 'без счётчика'), after);
    const same = widget([{ type: 'countdown', date: '2027-03-03', label: 'until birthday 🎂' }]);
    assert.equal(prompt.keepBlocksOnChange(before, same, 'add a cake'), same, 'nothing lost: unchanged');
});

// ─── sizes (mirrored by AiWidgetLayout.kt) ──────────────────────────────────

const layout = require('../.test-build/widgets/widgets/widgetLayout.js');

test('the size class follows the room a widget has', () => {
    const { layoutSizeFor } = layout;
    assert.equal(layoutSizeFor(180, 60), 'tiny');
    assert.equal(layoutSizeFor(320, 80), 'tiny');
    assert.equal(layoutSizeFor(145, 131), 'tiny', '2×1 on a launcher with tall cells');
    assert.equal(layoutSizeFor(150, 150), 'small');
    assert.equal(layoutSizeFor(180, 200), 'small');
    assert.equal(layoutSizeFor(320, 180), 'medium');
    assert.equal(layoutSizeFor(150, 400), 'tall');
    assert.equal(layoutSizeFor(320, 400), 'large');
    // Not measured yet (0): never tiny.
    assert.equal(layoutSizeFor(0, 0), 'small');
});

test('little content for the room is drawn centred', () => {
    const { planBlocks, isSparse } = layout;
    const { schema: rate } = ok({ blocks: [{ type: 'data', source: 'fx', base: 'usd', symbols: ['eur'] }] });
    assert.equal(isSparse(planBlocks(rate, 'large'), 'large'), true, 'one rate on a 4×4');
    assert.equal(isSparse(planBlocks(rate, 'small'), 'small'), true, 'one rate on a 2×2 is centred too');
    assert.equal(isSparse(planBlocks(rate, 'tiny'), 'tiny'), false);
    const { schema: list } = ok({ blocks: [{ type: 'tasks', limit: 8 }] });
    assert.equal(isSparse(planBlocks(list, 'large'), 'large', () => 8), false, 'a full list');
    // Counted by the rows really drawn: two tasks of eight in a 4×4 are centred.
    assert.equal(isSparse(planBlocks(list, 'large'), 'large', () => 2), true);
    assert.equal(layout.isLone(planBlocks(rate, 'large'), 'large'), true);
    assert.equal(layout.isLone(planBlocks(list, 'large'), 'large'), false);
});

test('a 2x1 "my day" shows the date and the first task', () => {
    const { schema: day } = ok({ blocks: [{ type: 'clock', show: 'date' }, { type: 'agenda', range: 'today', limit: 5 }] });
    const plan = layout.planBlocks(day, 'tiny');
    assert.deepEqual(plan.map(item => [item.block.type, item.limit]), [['clock', undefined], ['agenda', 1]]);
    const { schema: counter } = ok({ blocks: [{ type: 'counter', label: 'Water', goal: 8 }] });
    assert.equal(layout.planBlocks(counter, 'tiny').length, 1);
});

test('a caption is in one language and names the days once', () => {
    const { countdownCaption } = runtime;
    assert.equal(countdownCaption('дня', 'days until vacation', true), 'days until vacation');
    assert.equal(countdownCaption('days', 'осталось дней', true), 'осталось дней');
    assert.equal(countdownCaption('дней', 'до отпуска', true), 'дней · до отпуска');
    assert.equal(countdownCaption('days', 'until vacation', true), 'days · until vacation');
    assert.equal(countdownCaption('дней', 'until vacation', true), 'until vacation', 'another script: the label alone');
});

test('one widget fits every size: tiny shows the main thing, large everything', () => {
    const { schema: s } = ok({
        title: 'Day', size: 'large',
        blocks: [
            { id: 'h', type: 'header', text: 'My day' },
            { id: 'next', type: 'events', range: 'next', record: true },
            { id: 'plan', type: 'agenda', range: 'today', limit: 6 },
            { id: 'rec', type: 'buttons', buttons: [{ label: 'Record', action: { kind: 'record' } }] },
        ],
    });
    const ids = (size) => layout.planBlocks(s, size).map(p => p.limit ? `${p.block.id}:${p.limit}` : p.block.id);
    assert.deepEqual(ids('tiny'), ['next']);
    // 4 rows: the button, then the main thing (3 rows); the title gives way.
    assert.deepEqual(ids('small'), ['next', 'rec']);
    assert.deepEqual(ids('medium'), ['h', 'next', 'rec']);
    assert.deepEqual(ids('large'), ['h', 'next', 'plan:5', 'rec']);
    assert.deepEqual(ids('tall'), ['h', 'next', 'plan:3', 'rec']);
});

test('the AI can choose what small sizes show; unknown ids are dropped', () => {
    const { schema: s, warnings } = ok({
        title: 'Water', size: 'medium',
        compact: ['w', 'nope', 'w'],
        blocks: [
            { id: 'h', type: 'header', text: 'Water' },
            { id: 'q', type: 'quote', items: ['Drink'] },
            { id: 'w', type: 'counter', label: 'glasses', goal: 8 },
        ],
    });
    assert.deepEqual(s.compact, ['w']);
    assert.equal(warnings.filter(w => w.code === 'unknown_block_id').length, 2);
    assert.deepEqual(layout.planBlocks(s, 'tiny').map(p => p.block.id), ['w']);
    assert.deepEqual(layout.planBlocks(s, 'small').map(p => p.block.id), ['w']);
    assert.deepEqual(layout.planBlocks(s, 'medium').map(p => p.block.id), ['h', 'q', 'w']);
});

test('saved widgets without compact still plan; a lone list is cut, not dropped', () => {
    const { schema: s } = ok({ title: 'Tasks', size: 'large', blocks: [{ id: 't', type: 'tasks', limit: 6 }] });
    assert.equal(s.compact, undefined);
    assert.deepEqual(layout.planBlocks(s, 'tiny'), [{ block: s.blocks[0], limit: 1 }]);
    assert.deepEqual(layout.planBlocks(s, 'small'), [{ block: s.blocks[0], limit: 4 }]);
    assert.deepEqual(layout.planBlocks(s, 'large'), [{ block: s.blocks[0] }]);
    // A checklist keeps its title row.
    const { schema: c } = ok({ title: 'x', blocks: [{ id: 'c', type: 'checklist', title: 'Morning', items: ['a', 'b', 'c', 'd', 'e'] }] });
    assert.deepEqual(layout.planBlocks(c, 'small'), [{ block: c.blocks[0], limit: 3 }]);
});

test('a countdown label that already says "days" is not repeated', () => {
    assert.equal(runtime.countdownCaption('days', 'until New Year'), 'days · until New Year');
    assert.equal(runtime.countdownCaption('days', 'Days until New Year'), 'Days until New Year');
    assert.equal(runtime.countdownCaption('дней', ''), 'дней');
    assert.equal(runtime.countdownCaption('дня', 'осталось дней'), 'осталось дней', 'another form of the unit');
    assert.equal(runtime.countdownCaption('glasses', 'Glasses of water'), 'Glasses of water');
    assert.equal(runtime.countdownCaption('days', 'date of the trip'), 'days · date of the trip');
});

// ─── safeguards for what small models get wrong (reports 2026-12-19) ───────

test('an invented "unsupported" block becomes text and the refusal', () => {
    const { schema: s, warnings } = ok({ title: 'Tesla', blocks: [{ type: 'unsupported', text: 'Stock prices need an account the app does not have' }] });
    assert.equal(s.blocks[0].type, 'text');
    assert.equal(s.blocks[0].text, 'Stock prices need an account the app does not have');
    assert.equal(s.unsupported, 'Stock prices need an account the app does not have');
    assert.ok(warnings.some(w => w.code === 'refusal_block'));
    // An explicit top-level refusal wins.
    const { schema: t } = ok({ unsupported: 'No stocks', blocks: [{ type: 'unsupported', message: 'x' }, { type: 'clock' }] });
    assert.equal(t.unsupported, 'No stocks');
    // Only the refusal in words: not offered for the home screen; a widget that also does something is.
    assert.equal(schema.isRefusalOnly(s), true);
    assert.equal(schema.isRefusalOnly(t), false);
    assert.equal(schema.isRefusalOnly(ok({ blocks: [{ type: 'text', text: 'Stay calm' }] }).schema), false, 'a text widget asked for');
});

test('an untitled widget is named by what it shows', () => {
    assert.equal(schema.widgetDisplayName(ok({ title: 'Water', blocks: [{ type: 'clock' }] }).schema), 'Water');
    assert.equal(schema.widgetDisplayName(ok({ blocks: [{ type: 'clock' }, { type: 'countdown', date: '2027-01-01', label: 'New year' }] }).schema), 'New year');
    assert.equal(schema.widgetDisplayName(ok({ blocks: [{ type: 'checklist', title: 'Morning', items: ['Keys'] }] }).schema), 'Morning');
    assert.equal(schema.widgetDisplayName(ok({ blocks: [{ type: 'clock' }] }).schema), '', 'no words: the caller says "Widget"');
});

test('an agenda without tasks and meetings is dropped, not turned into tasks', () => {
    const result = validateWidgetSchema({ blocks: [{ type: 'agenda', tasks: false, events: false }] });
    assert.equal(result.ok, false);
    const { schema: s } = ok({ blocks: [{ type: 'agenda', tasks: false, events: false }, { type: 'clock' }] });
    assert.deepEqual(s.blocks.map(b => b.type), ['clock']);
});

test('pinned notes get no made-up tag; a "pinned" tag means pinned', () => {
    const { schema: a } = ok({ blocks: [{ type: 'notes', pinned: true, tag: 'закреплённые' }] });
    assert.equal(a.blocks[0].tag, undefined);
    assert.equal(a.blocks[0].pinned, true);
    const { schema: b } = ok({ blocks: [{ type: 'notes', tag: 'pinned' }] });
    assert.equal(b.blocks[0].tag, undefined);
    assert.equal(b.blocks[0].pinned, true);
    const { schema: c } = ok({ blocks: [{ type: 'notes', pinned: true, tag: 'inbox' }] });
    assert.equal(c.blocks[0].tag, undefined);
    // A real tag the person named stays.
    const { schema: d } = ok({ blocks: [{ type: 'notes', pinned: true, tag: 'work' }] });
    assert.equal(d.blocks[0].tag, 'work');
});

test('buttons for placeholder apps (com.example.*) are dropped', () => {
    assert.equal(schema.normalizePackage('com.example.app'), null);
    assert.equal(schema.normalizePackage('com.spotify.music'), 'com.spotify.music');
    const { schema: s } = ok({ blocks: [{ type: 'clock' }, { type: 'buttons', buttons: [{ label: 'X', action: { kind: 'app', package: 'com.example.app' } }] }] });
    assert.deepEqual(s.blocks.map(b => b.type), ['clock']);
});

test('widget requests ask the gateway for the larger model; other requests do not', () => {
    const body = require('../.test-build/widgets/services/aiRequestBody.js');
    assert.deepEqual(JSON.parse(body.buildInstructionBody('Description: x', 'P', true, body.WIDGET_CLOUD_MODEL)),
        { text: 'Description: x', prompt: 'P', json_mode: true, model: 'gpt-6-luna' });
    assert.deepEqual(JSON.parse(body.buildInstructionBody('t', 'p', false)), { text: 't', prompt: 'p', json_mode: false });
});

test('exchange rates go against the home currency', () => {
    assert.equal(prompt.homeCurrencyFor('EUR', 'ru'), 'EUR');
    assert.equal(prompt.homeCurrencyFor(null, 'ru-RU'), 'RUB');
    assert.equal(prompt.homeCurrencyFor(undefined, 'en'), null);
    const instruction = prompt.buildWidgetInstruction(new Date(2026, 11, 19), 'ru', 'RUB');
    assert.match(instruction, /Home currency: RUB\./);
    assert.match(instruction, /"unsupported" is never a block type/);
    assert.match(instruction, /never "com\.example/);
    assert.doesNotMatch(prompt.buildWidgetInstruction(new Date(2026, 11, 19), 'en'), /Home currency: /);
});

// ─── the data service missing on the server (old gateway: 404 on /widgets/data) ─

test('data service: 404/405/501 mean missing; offline and 5xx say nothing; other answers come from the endpoint', () => {
    for (const status of [404, 405, 501]) assert.equal(data.classifyServiceStatus(status), 'missing', String(status));
    for (const status of [0, 500, 502, 503, 504]) assert.equal(data.classifyServiceStatus(status), 'unknown', String(status));
    for (const status of [200, 207, 400, 401, 403, 422, 429]) assert.equal(data.classifyServiceStatus(status), 'present', String(status));
});

test('data service: a refused session (401) is a failed request, retried in 15 minutes, never "missing"', () => {
    const refused = data.parseDataResponse(401, { detail: 'Invalid credentials' });
    assert.deepEqual(refused, { items: [], unavailable: true });
    assert.equal(data.classifyServiceStatus(401), 'present');
    assert.equal(data.serviceKnownMissing(data.nextServiceState(null, 'present', NOW), NOW), false);
    // Not asked again on every 15-minute tick or return to the app before the retry time.
    const wx = data.dueDataItems([dataWidget()], {}, NOW)[0];
    const meta = { 'w1:wx': { triedAt: NOW, nextAt: data.nextRefreshAt(null, NOW), params: data.paramsSignature(wx) } };
    assert.equal(data.dueDataItems([dataWidget()], meta, NOW + 60_000).filter(i => i.key === 'w1:wx').length, 0);
    assert.equal(data.dueDataItems([dataWidget()], meta, NOW + 15 * 60_000).filter(i => i.key === 'w1:wx').length, 1);
});

test('data service: "missing" is remembered for hours, then asked again; offline keeps what was known', () => {
    const missing = data.nextServiceState(null, 'missing', NOW);
    assert.deepEqual(missing, { missing: true, checkedAt: NOW });
    assert.equal(data.serviceKnownMissing(missing, NOW + 60_000), true);
    assert.equal(data.serviceKnownMissing(missing, NOW + data.SERVICE_RECHECK_MS - 1), true);
    // Time to check again: the next refresh asks the server (a deployed gateway works without an update).
    assert.equal(data.serviceKnownMissing(missing, NOW + data.SERVICE_RECHECK_MS), false);
    assert.ok(data.SERVICE_RECHECK_MS >= 60 * 60_000 && data.SERVICE_RECHECK_MS <= 12 * 60 * 60_000);
    // A clock set back does not freeze the state for ever.
    assert.equal(data.serviceKnownMissing(missing, NOW - 1000), false);
    // Offline or a server error after "missing" changes nothing; neither does it turn "present" into "missing".
    assert.equal(data.nextServiceState(missing, 'unknown', NOW + 5), missing);
    assert.equal(data.nextServiceState(null, 'unknown', NOW), null);
    const present = data.nextServiceState(missing, 'present', NOW + 10);
    assert.deepEqual(present, { missing: false, checkedAt: NOW + 10 });
    assert.equal(data.serviceKnownMissing(present, NOW + 20), false);
    assert.equal(data.serviceKnownMissing(null, NOW), false);
});

test('data service: a missing service shows a short "not available", never a loading state', () => {
    const view = data.missingServiceView(NOW);
    assert.equal(view.unavailable, true);
    assert.equal(view.missing, true);
    assert.equal(view.value, undefined);
    assert.equal(view.rows, undefined);
});

test('data service missing: generated live-data blocks are refused like Gmail; local blocks and existing ones stay', () => {
    const reason = 'Live data is not available yet.';
    // Only live data asked: the widget is only the refusal (not offered for the home screen).
    const onlyRates = ok({ title: 'USD', blocks: [{ type: 'header', text: 'USD' }, { type: 'data', id: 'fx', source: 'fx', base: 'USD', symbols: ['EUR'] }] }).schema;
    const refused = data.withoutNewServerData(onlyRates, undefined, reason);
    assert.equal(refused.ok, true);
    assert.equal(refused.schema.unsupported, reason);
    assert.equal(data.usesServerData(refused.schema), false);
    assert.equal(schema.isRefusalOnly(refused.schema), true);

    // Mixed: the countdown stays, the weather goes, the reason is added to the model's own note.
    const mixed = ok({
        title: 'Trip', unsupported: 'No photos.', compact: ['cd', 'wx'],
        blocks: [
            { type: 'countdown', id: 'cd', date: '2027-07-01', label: 'Trip' },
            { type: 'data', id: 'wx', source: 'weather', lat: 41.9, lon: 12.5, place: 'Rome' },
        ],
    }).schema;
    const partial = data.withoutNewServerData(mixed, undefined, reason);
    assert.equal(partial.ok, true);
    assert.deepEqual(partial.schema.blocks.map(b => b.type), ['countdown']);
    assert.deepEqual(partial.schema.compact, ['cd']);
    assert.equal(partial.schema.unsupported, `No photos. ${reason}`);
    assert.equal(schema.isRefusalOnly(partial.schema), false);

    // A change asked of a widget that already shows rates keeps them; only new live data is refused.
    const changed = ok({ title: 'USD', blocks: [
        { type: 'data', id: 'fx', source: 'fx', base: 'USD', symbols: ['EUR'] },
        { type: 'data', id: 'btc', source: 'crypto', ids: ['bitcoin'] },
    ] }).schema;
    const kept = data.withoutNewServerData(changed, onlyRates, reason);
    assert.deepEqual(kept.schema.blocks.map(b => b.id), ['fx']);
    // Nothing new: nothing to do.
    assert.equal(data.withoutNewServerData(onlyRates, onlyRates, reason), null);
    assert.equal(data.withoutNewServerData(ok({ blocks: [{ type: 'countdown', date: '2027-07-01' }] }).schema, undefined, reason), null);
});

test('data service missing: a title that names the refused weather is made from what stays', () => {
    const reason = 'Live data is not available in Vaulto yet.';
    const trip = ok({
        title: 'Vacation & Rome Weather',
        blocks: [
            { type: 'header', id: 'h', text: 'Vacation & Rome Weather' },
            { type: 'countdown', id: 'cd', date: '2027-07-01', label: 'Vacation' },
            { type: 'data', id: 'wx', source: 'weather', lat: 41.9, lon: 12.5, place: 'Rome', label: 'Weather' },
        ],
    }).schema;
    const stripped = data.withoutNewServerData(trip, undefined, reason);
    assert.equal(stripped.ok, true);
    assert.equal(stripped.schema.title, 'Vacation');
    assert.deepEqual(stripped.schema.blocks.map(b => b.type), ['countdown']);
    assert.doesNotMatch(JSON.stringify(stripped.schema.blocks), /Rome|Weather/);

    // A title that does not name the refused block is the person's words: kept.
    const plain = ok({ title: 'My day', blocks: [
        { type: 'countdown', id: 'cd', date: '2027-07-01', label: 'Vacation' },
        { type: 'data', id: 'wx', source: 'weather', lat: 41.9, lon: 12.5, place: 'Rome' },
    ] }).schema;
    assert.equal(data.withoutNewServerData(plain, undefined, reason).schema.title, 'My day');
});

test('templates offered without AI need no server data (nothing to hide while the service is missing)', () => {
    for (const template of templates.WIDGET_TEMPLATES) {
        const values = Object.fromEntries(template.fields.map(f => [f.key, f.kind === 'date' ? '2027-07-01' : f.kind === 'number' ? '3' : f.kind === 'lines' ? 'a\nb' : f.kind === 'choice' ? f.options[0] : 'x']));
        const built = templates.buildFromTemplate(template.id, values);
        assert.equal(built.ok, true, template.id);
        assert.equal(data.usesServerData(built.schema), false, template.id);
    }
});

test('data service missing: a widget grown for its weather is fitted again once the weather is gone', () => {
    const reason = 'Live data is not available in Vaulto yet.';
    // "Clock and weather in Berlin": asked as 4×2, grown to 4×4 for the header, clock and weather.
    const built = ok({
        title: 'Berlin', size: 'medium',
        blocks: [
            { type: 'header', id: 'h', text: 'Clock & Berlin weather' },
            { type: 'clock', id: 'c', show: 'time_date' },
            { type: 'data', id: 'wx', source: 'weather', lat: 52.5, lon: 13.4, place: 'Berlin' },
        ],
    });
    assert.equal(built.schema.size, 'large');
    const grown = built.warnings.find(w => w.code === 'size_grown');
    assert.equal(grown.asked, 'medium');

    const stripped = data.withoutNewServerData(built.schema, undefined, reason, grown.asked);
    assert.equal(stripped.ok, true);
    assert.deepEqual(stripped.schema.blocks.map(b => b.type), ['clock']);
    assert.equal(stripped.schema.size, 'medium');
    assert.equal(stripped.warnings.some(w => w.code === 'size_grown'), false);

    // Asked as 2×2: the clock alone fits it.
    const small = ok({ size: 'small', blocks: [
        { type: 'clock', id: 'c', show: 'time_date' },
        { type: 'data', id: 'wx', source: 'weather', lat: 52.5, lon: 13.4, place: 'Berlin' },
    ] });
    assert.equal(small.schema.size, 'medium');
    assert.equal(data.withoutNewServerData(small.schema, undefined, reason, 'small').schema.size, 'small');

    // What stays still too big for the size asked: grown again, and said so.
    const busy = ok({ size: 'small', blocks: [
        { type: 'clock', id: 'c', show: 'time_date' },
        { type: 'checklist', id: 'k', items: ['a', 'b', 'c'] },
        { type: 'data', id: 'wx', source: 'weather', lat: 52.5, lon: 13.4, place: 'Berlin' },
    ] });
    const busyStripped = data.withoutNewServerData(busy.schema, undefined, reason, 'small');
    assert.equal(busyStripped.schema.size, 'large');
    const again = busyStripped.warnings.find(w => w.code === 'size_grown');
    assert.equal(again.asked, 'small');

    // Without the asked size it keeps the size it has (old callers).
    assert.equal(data.withoutNewServerData(built.schema, undefined, reason).schema.size, 'large');
});

test('a clock on 2x2 and tall: AM/PM split off to be drawn smaller, one line, same in AiWidgetRenderer', () => {
    assert.deepEqual(layout.splitDayPeriod('12:45 PM'), { before: '', time: '12:45', after: ' PM' });
    assert.deepEqual(layout.splitDayPeriod('12:45\u202fp.m.'), { before: '', time: '12:45', after: '\u202fp.m.' });
    assert.deepEqual(layout.splitDayPeriod('오후 12:45'), { before: '오후 ', time: '12:45', after: '' });
    assert.deepEqual(layout.splitDayPeriod('下午12:45'), { before: '下午', time: '12:45', after: '' });
    assert.deepEqual(layout.splitDayPeriod('12:45'), { before: '', time: '12:45', after: '' });
    assert.deepEqual(layout.splitDayPeriod('09.05'), { before: '', time: '09.05', after: '' });

    const fs = require('node:fs');
    const path = require('node:path');
    const android = path.join(__dirname, '..', 'android', 'app', 'src', 'main');
    const renderer = fs.readFileSync(path.join(android, 'java', 'com', 'vaultonotemobile', 'AiWidgetRenderer.kt'), 'utf8');
    assert.match(renderer, new RegExp(`NARROW_CLOCK_SP = ${layout.NARROW_CLOCK_SP}f`));
    assert.match(renderer, new RegExp(`DAY_PERIOD_RATIO = ${layout.DAY_PERIOD_RATIO}f`));
    assert.match(renderer, /"setFormat12Hour", smallDayPeriod\(/);
    // The time never wraps to "12:45 P / M".
    const xml = fs.readFileSync(path.join(android, 'res', 'layout', 'ai_widget_clock.xml'), 'utf8');
    const time = xml.slice(xml.indexOf('aiw_clock_time'), xml.indexOf('/>', xml.indexOf('aiw_clock_time')));
    assert.match(time, /android:maxLines="1"/);
});

// ─── direction of exchange rates ───────────────────────────────────────────

test('fx direction: "X to Y" in en/ru/de is how many Y for 1 X', () => {
    const dir = schema.fxDirectionFromText;
    const pair = { base: 'EUR', quote: 'USD' };
    for (const words of [
        'EUR to USD', 'EUR/USD', 'EUR-USD', 'EUR → USD', 'eur to usd rate', 'Weather in Berlin and EUR to USD rate',
        'euro to dollar', 'Euro in Dollar', 'Euro zu Dollar', 'Kurs Euro zum US-Dollar', 'EUR in USD',
        'евро к доллару', 'курс евро к доллару', 'EUR в USD', 'евро в долларах', '1 EUR = 1.07 USD', '€/$',
        'dollars per euro', 'долларов за евро', 'Dollar pro Euro',
    ]) assert.deepEqual(dir(words), pair, words);
    assert.deepEqual(dir('курс доллара в рублях'), { base: 'USD', quote: 'RUB' });
    assert.deepEqual(dir('yen to dollar'), { base: 'JPY', quote: 'USD' });
    assert.deepEqual(dir('Курс доллара'), { base: 'USD' });
    assert.deepEqual(dir('Dollarkurs'), { base: 'USD' });
    assert.deepEqual(dir('Euro-Kurs'), { base: 'EUR' });
    assert.deepEqual(dir('dollar rate'), { base: 'USD' });
    assert.deepEqual(dir('rate in rubles'), { quote: 'RUB' });
    assert.deepEqual(dir('курс в рублях'), { quote: 'RUB' });
    assert.equal(dir('курс доллара и евро'), null, 'a list, not a pair');
    assert.equal(dir('dollar and euro'), null);
    assert.equal(dir('USD, EUR, GBP'), null);
    assert.equal(dir('Exchange rates'), null);
    assert.equal(dir('Weather in Berlin'), null);
    assert.equal(dir(''), null);
    assert.equal(dir('RUB'), null, 'a bare code says no direction');
});

test('fx direction: a rate written backwards to its label is turned (seen: "EUR to USD" showed 0.93)', () => {
    const fx = (block) => ok({ blocks: [{ type: 'data', source: 'fx', ...block }] }).schema.blocks[0];
    const seen = fx({ label: 'EUR to USD', base: 'USD', symbols: ['EUR'] });
    assert.equal(seen.base, 'EUR');
    assert.deepEqual(seen.symbols, ['USD']);
    assert.equal(seen.label, 'EUR to USD');
    const right = fx({ label: 'EUR to USD', base: 'EUR', symbols: ['USD'] });
    assert.deepEqual([right.base, right.symbols], ['EUR', ['USD']], 'already right: left alone');
    const ru = fx({ label: 'Курс доллара', base: 'RUB', symbols: ['USD'] });
    assert.deepEqual([ru.base, ru.symbols], ['USD', ['RUB']]);
    const de = fx({ label: 'Euro in Dollar', base: 'USD', symbols: ['EUR'] });
    assert.deepEqual([de.base, de.symbols], ['EUR', ['USD']]);
    const inRub = fx({ label: 'Курс в рублях', base: 'RUB', symbols: ['USD'] });
    assert.deepEqual([inRub.base, inRub.symbols], ['USD', ['RUB']]);
    const generic = fx({ label: 'Rate', base: 'USD', symbols: ['EUR'] });
    assert.deepEqual([generic.base, generic.symbols], ['USD', ['EUR']], 'no direction in the label: kept');
    const list = fx({ label: 'EUR to USD', base: 'USD', symbols: ['EUR', 'RUB'] });
    assert.deepEqual([list.base, list.symbols], ['USD', ['EUR', 'RUB']], 'a list of rates is not turned');
    // Validating again (every read) keeps it facing the same way.
    const again = ok({ blocks: [seen] }).schema.blocks[0];
    assert.deepEqual([again.base, again.symbols], ['EUR', ['USD']]);
});

test('fx direction: the request turns a backwards rate, and a contrary label gives way to the pair', () => {
    const built = ok({ blocks: [
        { type: 'data', id: 'wx', source: 'weather', lat: 52.52, lon: 13.4, place: 'Berlin' },
        { type: 'data', id: 'fx', source: 'fx', label: 'USD to EUR', base: 'USD', symbols: ['EUR'] },
    ] }).schema;
    const turned = schema.fxFacingRequest(built, 'Weather in Berlin and EUR to USD rate');
    const fx = turned.blocks[1];
    assert.deepEqual([fx.base, fx.symbols, fx.label], ['EUR', ['USD'], 'EUR → USD']);
    assert.deepEqual(ok(turned).schema.blocks[1].base, 'EUR', 'stays turned on the next read');
    const generic = ok({ blocks: [{ type: 'data', id: 'fx', source: 'fx', label: 'Kurs', base: 'USD', symbols: ['EUR'] }] }).schema;
    const de = schema.fxFacingRequest(generic, 'Wechselkurs Euro zu Dollar').blocks[0];
    assert.deepEqual([de.base, de.symbols, de.label], ['EUR', ['USD'], 'Kurs']);
    const ru = ok({ blocks: [{ type: 'data', id: 'fx', source: 'fx', label: 'Курс', base: 'RUB', symbols: ['USD'] }] }).schema;
    assert.equal(schema.fxFacingRequest(ru, 'курс доллара').blocks[0].base, 'USD');
    assert.equal(schema.fxFacingRequest(built, 'make it bigger'), built, 'a request without currencies changes nothing');
    const usdRub = ok({ blocks: [{ type: 'data', id: 'fx', source: 'fx', label: 'Доллар', base: 'USD', symbols: ['RUB'] }] }).schema;
    assert.equal(schema.fxFacingRequest(usdRub, 'добавь курс рубля', usdRub), usdRub, 'a change leaves the rates the widget had');
});

test('fx caption is written from the pair, so the words and the number agree', () => {
    const block = { type: 'data', id: 'fx', source: 'fx', label: 'USD to EUR (wrong label)', base: 'EUR', symbols: ['USD'] };
    const view = data.formatDataView(block, { base: 'EUR', rates: { USD: 1.0704 } }, NOW, 'en');
    assert.equal(view.value, '1.0704 USD');
    assert.equal(view.caption, '1 EUR');
    const list = { type: 'data', id: 'fx', source: 'fx', label: 'EUR to USD', base: 'USD', symbols: ['EUR', 'RUB'] };
    const rows = data.formatDataView(list, { base: 'USD', rates: { EUR: 0.9342, RUB: 99.5 } }, NOW, 'en');
    assert.deepEqual(rows.rows.map(r => r.text), ['1 USD = 0.9342 EUR', '1 USD = 99.5 RUB']);
    assert.equal(rows.caption, undefined, 'a label naming another pair is not shown over the rows');
    assert.equal(data.formatDataView({ ...list, label: 'Rates' }, { rates: { EUR: 0.9, RUB: 99 } }, NOW, 'en').caption, 'Rates');
});

test('fx: a block whose pair changed is asked again at once; old meta without a signature too', () => {
    const w = { id: 'w1', schema: widget([{ type: 'data', id: 'fx', source: 'fx', base: 'EUR', symbols: ['USD'] }]) };
    const [item] = data.dueDataItems([w], {}, NOW);
    const fresh = { 'w1:fx': { triedAt: NOW, nextAt: NOW + 1000, params: data.paramsSignature(item) } };
    assert.equal(data.dueDataItems([w], fresh, NOW).length, 0, 'same pair: waits');
    const turnedSince = { 'w1:fx': { triedAt: NOW, nextAt: NOW + 1000, params: data.paramsSignature({ source: 'fx', params: { base: 'USD', symbols: ['EUR'] } }) } };
    assert.equal(data.dueDataItems([w], turnedSince, NOW).length, 1);
    assert.equal(data.dueDataItems([w], { 'w1:fx': { triedAt: NOW, nextAt: NOW + 1000 } }, NOW).length, 1);
});

test('fx prompt: "X to Y" is spelled out as base X', () => {
    const prompt = require('../.test-build/widgets/widgets/widgetPrompt.js');
    const text = prompt.WIDGET_INSTRUCTION_LINES.join('\n');
    assert.match(text, /"EUR to USD" is \{"base":"EUR","symbols":\["USD"\]\}/);
    assert.doesNotMatch(text, /"yen to dollar" means base "USD"/);
});
