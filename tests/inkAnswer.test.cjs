const test = require('node:test');
const assert = require('node:assert/strict');
const { isInkEmptyResponse, hasInkResult, hasInkText, inkHistory, inkPanelSide, parseDeviceInkAnswer } = require('../.test-build/drawing/drawing/inkAnswer');

test('on tablets the assistant opens across from the selection in the zoomed viewport', () => {
    const visible = { x: 900, width: 600 };
    assert.equal(inkPanelSide({ x: 960, width: 180 }, visible), 'right');
    assert.equal(inkPanelSide({ x: 1190, width: 200 }, visible), 'left');
    assert.equal(inkPanelSide(null, visible), 'right');
    assert.equal(inkPanelSide({ x: 500, width: 30 }, undefined), 'right');
});

test('only the designated gateway error is an empty ink result', () => {
    assert.equal(isInkEmptyResponse({ detail: { code: 'ink_empty_result' } }), true);
    for (const body of [null, {}, { detail: 'unavailable' }, { detail: { code: 'other' } }]) {
        assert.equal(isInkEmptyResponse(body), false);
    }
});

test('empty or inapplicable answers fail while text, edits and notes remain valid', () => {
    assert.equal(hasInkResult('  ', false, false), false);
    assert.equal(hasInkResult('Explanation', false, false), true);
    assert.equal(hasInkResult('', true, false), true);
    assert.equal(hasInkResult('', false, true), true);
});

test('on-device JSON and plain-text answers are handled without displaying empty JSON', () => {
    assert.deepEqual(parseDeviceInkAnswer('{"reply":"","note":""}'), { reply: '', note: '' });
    assert.deepEqual(parseDeviceInkAnswer('null'), { reply: '', note: '' });
    assert.deepEqual(parseDeviceInkAnswer('```json\n{"reply":"Done","note":"Tasks"}\n```'), { reply: 'Done', note: 'Tasks' });
    assert.deepEqual(parseDeviceInkAnswer('A plain answer'), { reply: 'A plain answer', note: '' });
    assert.deepEqual(parseDeviceInkAnswer('\u200b{"reply":"Done","note":""}\ufeff'), { reply: 'Done', note: '' });
    assert.deepEqual(parseDeviceInkAnswer('[Note] A plain answer'), { reply: '[Note] A plain answer', note: '' });
});

test('truncated or malformed local JSON is never shown as an answer', () => {
    for (const raw of [
        '{"reply":"unfinished',
        '{"reply":"ok",',
        '"reply":"unfinished',
        '```json\n{"reply":',
        '```json\ninvalid',
        '\u200b{"note":',
        '["unfinished',
    ]) {
        assert.deepEqual(parseDeviceInkAnswer(raw), { reply: '', note: '' }, raw);
    }
});

test('invisible-only content is empty but real text containing formatting is preserved', () => {
    assert.equal(hasInkText(' \u200b\u200c\u200d\u2060\ufeff\n'), false);
    assert.equal(hasInkResult('\u200b', false, false), false);
    assert.equal(hasInkText('hello\u200dworld'), true);
});

test('history excludes displayed errors and empty replies after a failed request', () => {
    assert.deepEqual(inkHistory([
        { role: 'user', text: 'First' },
        { role: 'assistant', text: 'The AI sent back nothing. Please try again.', error: true },
        { role: 'assistant', text: '\u200b' },
        { role: 'user', text: 'Second' },
        { role: 'assistant', text: 'Done.', noteText: 'Notes' },
    ]), [
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
        { role: 'assistant', content: 'Done.\nNotes' },
    ]);
});

test('empty-result copy exists for every supported locale', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, '../src/i18n/locales');
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const locale = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        assert.ok(hasInkText(locale.errors.aiEmpty), file);
    }
    assert.match(require('../src/i18n/locales/ru.json').errors.aiEmpty, /ещё раз/);
});
