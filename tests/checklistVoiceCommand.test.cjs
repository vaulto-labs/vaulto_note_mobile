/**
 * Voice fallback that ticks a checklist item when the agent chose dictation:
 * only a phrase that says the item is done may tick it. A negation, a question
 * or a plain mention keeps the list as it is (UX audit 2026-11-19, P1).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'react-native') {
        return { Text: () => null, StyleSheet: { flatten: (style) => style, create: (styles) => styles } };
    }
    if (request === 'react') {
        return { createElement: (...args) => ({ args }) };
    }
    return originalLoad.apply(this, arguments);
};

const {
    resolveDirectChecklistCheckFallback,
    resolvePureChecklistTick,
    sameWordStem,
    transcriptMentionsChecklistItem,
} = require('../.test-build/checklistCommand/utils/checklistVoiceCommand');

const MARKDOWN_RU = '- [ ] молоко\n- [ ] хлеб';
const MARKDOWN_EN = '- [ ] milk\n- [ ] bread';
const RICH_RU = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>молоко</p></div></li>'
    + '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>хлеб</p></div></li></ul>';

test('negations do not tick the item (RU)', () => {
    for (const phrase of [
        'Я ещё не купил молоко',
        'Не отмечай молоко',
        'Пока не купил молоко',
        'Молоко нет, не купил',
    ]) {
        assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_RU, phrase), null, phrase);
        assert.equal(resolveDirectChecklistCheckFallback(RICH_RU, phrase), null, `${phrase} (rich)`);
    }
});

test('negations do not tick the item (EN)', () => {
    for (const phrase of [
        "I haven't bought milk yet",
        "Don't mark milk",
        "I didn’t buy milk",
        'Not milk, I did not get it',
        'No milk today, mark nothing',
        'Uncheck milk',
    ]) {
        assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_EN, phrase), null, phrase);
    }
});

test('questions and plain mentions do not tick the item', () => {
    for (const phrase of [
        'Купил ли я молоко?',
        'Молоко куплено?',
        'Молоко',
        'Молоко надо купить',
        'Молоко и сыр',
    ]) {
        assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_RU, phrase), null, phrase);
    }
    for (const phrase of ['Did I buy milk?', 'Did I buy milk', 'milk', 'milk and cheese', 'Remember the milk']) {
        assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_EN, phrase), null, phrase);
    }
});

test('positive commands still tick the named item', () => {
    assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_RU, 'Отметь молоко'), '- [x] молоко\n- [ ] хлеб');
    assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_RU, 'Купил молоко'), '- [x] молоко\n- [ ] хлеб');
    assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_RU, 'Молоко готово'), '- [x] молоко\n- [ ] хлеб');
    assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_EN, 'Mark milk done'), '- [x] milk\n- [ ] bread');
    assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_EN, 'Bought milk'), '- [x] milk\n- [ ] bread');
    assert.equal(resolveDirectChecklistCheckFallback(MARKDOWN_EN, 'I’ve bought milk and bread.'), '- [x] milk\n- [x] bread');

    const rich = resolveDirectChecklistCheckFallback(RICH_RU, 'Купил молоко');
    assert.ok(rich, 'rich checklist item is ticked');
    assert.match(rich, /data-checked="true"[^]*молоко/);
    assert.equal((rich.match(/data-checked="true"/g) || []).length, 1, 'only the named item is ticked');
    assert.match(rich, /<input type="checkbox" checked>/);
});

const SHOPPING = '- [ ] Купить помидоры\n- [ ] 2 кг огурцов\n- [ ] Позвонить маме\n- [ ] Кот\n- [x] хлеб';

test('word forms of one word match, different words do not', () => {
    for (const [a, b] of [['помидоры', 'помидоров'], ['молоко', 'молока'], ['хлеб', 'хлеба'], ['яйца', 'яйцо'], ['tomato', 'tomatoes'], ['egg', 'eggs'], ['кот', 'кота'], ['ёлка', 'елку']]) {
        assert.ok(sameWordStem(a, b), `${a} ~ ${b}`);
    }
    for (const [a, b] of [['кот', 'котлеты'], ['молоко', 'молодой'], ['хлеб', 'хлопья'], ['мама', 'малина'], ['milk', 'mild']]) {
        assert.ok(!sameWordStem(a, b), `${a} !~ ${b}`);
    }
});

test('past tense ticks an item named in another form', () => {
    assert.equal(
        resolveDirectChecklistCheckFallback(SHOPPING, 'Я купил помидоры'),
        '- [x] Купить помидоры\n- [ ] 2 кг огурцов\n- [ ] Позвонить маме\n- [ ] Кот\n- [x] хлеб',
    );
    assert.equal(
        resolveDirectChecklistCheckFallback(SHOPPING, 'Купил огурцы и помидоры'),
        '- [x] Купить помидоры\n- [x] 2 кг огурцов\n- [ ] Позвонить маме\n- [ ] Кот\n- [x] хлеб',
    );
    assert.equal(
        resolveDirectChecklistCheckFallback(SHOPPING, 'Позвонил маме'),
        '- [ ] Купить помидоры\n- [ ] 2 кг огурцов\n- [x] Позвонить маме\n- [ ] Кот\n- [x] хлеб',
    );
    assert.equal(resolveDirectChecklistCheckFallback(SHOPPING, 'Купил котлеты'), null);
    assert.equal(resolveDirectChecklistCheckFallback(SHOPPING, 'Маме надо позвонить'), null);
    assert.equal(resolveDirectChecklistCheckFallback(SHOPPING, 'Помидоры не купил'), null);
    assert.equal(resolveDirectChecklistCheckFallback('- [ ] Buy tomatoes', 'I bought the tomatoes'), '- [x] Buy tomatoes');
});

test('the instant tick takes only a phrase that just says items are done', () => {
    assert.equal(
        resolvePureChecklistTick(SHOPPING, 'Я уже купил помидоры.'),
        '- [x] Купить помидоры\n- [ ] 2 кг огурцов\n- [ ] Позвонить маме\n- [ ] Кот\n- [x] хлеб',
    );
    assert.equal(resolvePureChecklistTick(MARKDOWN_EN, 'I’ve bought milk and bread.'), '- [x] milk\n- [x] bread');
    for (const phrase of [
        'Купил помидоры, добавь сыр',
        'Купил помидоры и сыр',
        'Сегодня я купил помидоры и пошёл гулять в парк',
        'Помидоры',
        'Купил ли я помидоры?',
        'Я не купил помидоры',
    ]) {
        assert.equal(resolvePureChecklistTick(SHOPPING, phrase), null, phrase);
    }
});

test('a mention is found by word forms', () => {
    assert.ok(transcriptMentionsChecklistItem(SHOPPING, 'что-то про помидоров'));
    assert.ok(!transcriptMentionsChecklistItem(SHOPPING, 'хлеба'), 'a checked item is not a mention');
    assert.ok(!transcriptMentionsChecklistItem(SHOPPING, 'погода'));
});

test('a cloud result that only ticks items is applied to the note in place', () => {
    const { applyAgentTicksInPlace } = require('../.test-build/checklistCommand/utils/checklistVoiceCommand');
    assert.equal(applyAgentTicksInPlace('Покупки:\n- [ ] молоко\n- [ ] хлеб', 'Покупки:\n- [x] молоко\n- [ ] хлеб'), 'Покупки:\n- [x] молоко\n- [ ] хлеб');
    const rich = applyAgentTicksInPlace(RICH_RU, '- [ ] молоко\n- [x] хлеб');
    assert.ok(rich && rich.includes('<ul data-type="taskList">'), 'rich formatting kept');
    assert.equal((rich.match(/data-checked="true"/g) || []).length, 1);
    assert.match(rich, /data-checked="true"[^]*хлеб/);
    for (const after of [
        '- [x] молоко\n- [ ] хлеб\n- [ ] сыр',
        '- [x] молоко',
        '- [x] молоко\n- [ ] батон',
        '- [ ] молоко\n- [ ] хлеб',
    ]) {
        assert.equal(applyAgentTicksInPlace(MARKDOWN_RU, after), null, after);
    }
    assert.equal(applyAgentTicksInPlace('- [x] молоко\n- [ ] хлеб', '- [ ] молоко\n- [x] хлеб'), null, 'an untick is not in place');
});

test('a fuller or exact item name claims the spoken word, not every look-alike item', () => {
    const similar = '- [ ] молоко\n- [ ] молоко миндальное\n- [ ] сыр\n- [ ] сырки';
    const ticked = (content) => (content || '').split('\n').filter((line) => line.includes('[x]')).map((line) => line.slice(6));
    assert.deepEqual(ticked(resolvePureChecklistTick(similar, 'Отметь миндальное молоко')), ['молоко миндальное']);
    assert.deepEqual(ticked(resolvePureChecklistTick(similar, 'Отметь молоко')), ['молоко']);
    assert.deepEqual(ticked(resolvePureChecklistTick(similar, 'Купил сыр')), ['сыр']);
    assert.deepEqual(ticked(resolvePureChecklistTick(similar, 'Купил сырки')), ['сырки']);
    assert.deepEqual(ticked(resolveDirectChecklistCheckFallback(similar, 'Купил молоко и миндальное молоко')), ['молоко', 'молоко миндальное']);
});

test('the instant tick takes Whisper hesitations, amounts and "как/что"', () => {
    const note = '- [ ] молоко\n- [ ] 2 кг помидоров\n- [ ] 10 яиц\n- [ ] milk';
    const only = (line) => note.replace(`- [ ] ${line}`, `- [x] ${line}`);
    assert.equal(resolvePureChecklistTick(note, 'Э-э, отметь молоко'), only('молоко'));
    assert.equal(resolvePureChecklistTick(note, 'Эм, купил молоко.'), only('молоко'));
    assert.equal(resolvePureChecklistTick(note, 'Uh, got the milk'), only('milk'));
    assert.equal(resolvePureChecklistTick(note, 'Отметь молоко как выполненное'), only('молоко'));
    assert.equal(resolvePureChecklistTick(note, 'Отметь, что молоко купили'), only('молоко'));
    assert.equal(resolvePureChecklistTick(note, 'Купил 2 кг помидоров'), only('2 кг помидоров'));
    assert.equal(resolvePureChecklistTick(note, 'Купил два кило помидоров'), only('2 кг помидоров'));
    assert.equal(resolvePureChecklistTick(note, 'Купил десять яиц'), only('10 яиц'));
    assert.equal(resolvePureChecklistTick('- [ ] две пачки молока', 'Купил 2 пачки молока'), '- [x] две пачки молока');
    assert.equal(resolvePureChecklistTick(note, 'Э-э, молоко ещё не купил'), null, 'a negation still wins');
});

test('a story that mentions an item does not tick it (fallback after the agent chose dictation)', () => {
    const ru = '- [ ] хлеб\n- [ ] Позвонить маме\n- [ ] Купить ёлку\n- [ ] молоко';
    const en = '- [ ] bread\n- [ ] Call mom\n- [ ] milk\n- [ ] Buy tomatoes';
    for (const phrase of [
        'Мама сказала, что купила хлеб',
        'Хлеб купленный вчера испортился',
        'Купленный хлеб',
        'Мама купила хлеб',
        'Готовить хлеб',
    ]) {
        assert.equal(resolveDirectChecklistCheckFallback(ru, phrase), null, phrase);
        assert.equal(resolvePureChecklistTick(ru, phrase), null, `${phrase} (instant)`);
    }
    for (const phrase of [
        'Called mom about the bread',
        'Check the milk in the fridge',
        'Mom bought the bread',
    ]) {
        assert.equal(resolveDirectChecklistCheckFallback(en, phrase), null, phrase);
        assert.equal(resolvePureChecklistTick(en, phrase), null, `${phrase} (instant)`);
    }
});

test('a short report still ticks the item it is about', () => {
    const ru = '- [ ] хлеб\n- [ ] Позвонить маме\n- [ ] Купить ёлку\n- [ ] молоко\n- [ ] 2 кг помидоров';
    const en = '- [ ] bread\n- [ ] Call mom\n- [ ] milk\n- [ ] Buy tomatoes';
    const ticked = (content) => (content || '').split('\n').filter((line) => line.includes('[x]')).map((line) => line.slice(6));
    const cases = [
        [ru, 'Купил хлеб', ['хлеб']],
        [ru, 'Купила ёлку', ['Купить ёлку']],
        [ru, 'Молока купил', ['молоко']],
        [ru, 'Позвонил маме', ['Позвонить маме']],
        [ru, 'Купил два кило помидоров', ['2 кг помидоров']],
        [ru, 'Хлеб куплен', ['хлеб']],
        [ru, 'Купил хлеб и позвонил маме', ['хлеб', 'Позвонить маме']],
        [en, 'Got tomatoes', ['Buy tomatoes']],
        [en, 'bought a tomato', ['Buy tomatoes']],
        [en, 'Called mom', ['Call mom']],
        [en, 'Check the milk', ['milk']],
    ];
    for (const [note, phrase, expected] of cases) {
        assert.deepEqual(ticked(resolveDirectChecklistCheckFallback(note, phrase)), expected, phrase);
        assert.deepEqual(ticked(resolvePureChecklistTick(note, phrase)), expected, `${phrase} (instant)`);
    }
});

test('empty or missing input never throws', () => {
    for (const transcript of ['', '   ', '?', '...', null, undefined]) {
        for (const content of ['', MARKDOWN_RU, null, undefined, '<p></p>']) {
            assert.equal(resolveDirectChecklistCheckFallback(content, transcript), null);
            assert.equal(resolvePureChecklistTick(content, transcript), null);
            assert.equal(transcriptMentionsChecklistItem(content, transcript), false);
        }
    }
});

test('"пол" is an amount only before a unit: a stray "пол" does not tick, the floor item is still named (review 2026-12-17, 2.2)', () => {
    const note = '- [ ] Купить молоко\n- [ ] Помыть пол\n- [ ] Купить пол кило сыра';
    const ticked = (content) => (content || '').split('\n').filter((line) => line.includes('[x]')).map((line) => line.slice(6));
    const shopping = '- [ ] Купить молоко\n- [ ] хлеб';
    assert.equal(resolvePureChecklistTick(shopping, 'купил молоко пол'), null);
    assert.equal(resolvePureChecklistTick(shopping, 'Пол купил молоко'), null);
    assert.equal(resolveDirectChecklistCheckFallback(shopping, 'Пол купил молоко'), null);
    // The floor item is named by "пол" like any other thing ("Помыть окна").
    assert.equal(transcriptMentionsChecklistItem(note, 'Помыл пол'), true);
    assert.deepEqual(ticked(resolvePureChecklistTick(note, 'Отметь пол')), ['Помыть пол']);
    assert.deepEqual(ticked(resolvePureChecklistTick(note, 'Сделал пол')), ['Помыть пол']);
    assert.equal(transcriptMentionsChecklistItem('- [ ] Купить молоко', 'Пол купил молоко'), true, 'names the milk, yet does not tick it');
    assert.deepEqual(ticked(resolvePureChecklistTick(note, 'Купил молоко')), ['Купить молоко']);
    assert.deepEqual(ticked(resolvePureChecklistTick(note, 'Купил пол кило сыра')), ['Купить пол кило сыра']);
    assert.deepEqual(ticked(resolvePureChecklistTick('- [ ] сыр', 'Купил полкило сыра')), ['сыр']);
    assert.deepEqual(ticked(resolvePureChecklistTick('- [ ] сыр', 'Купил пол кило сыра')), ['сыр']);
});

test('a home-screen widget tick checks one item by its text, in Markdown and in the rich editor', () => {
    const { checkChecklistItemByText } = require('../.test-build/checklistCommand/utils/checklistVoiceCommand');
    assert.equal(
        checkChecklistItemByText('Plan\n- [ ] Draft budget — Oleg\n- [ ] Send notes', 'Draft budget — Oleg'),
        'Plan\n- [x] Draft budget — Oleg\n- [ ] Send notes',
    );
    assert.equal(checkChecklistItemByText('- [x] Done', 'Done'), null, 'already done');
    assert.equal(checkChecklistItemByText('- [ ] Other', 'Missing'), null);
    const rich = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p>Send notes</p></div></li></ul>';
    const ticked = checkChecklistItemByText(rich, 'Send notes');
    assert.match(ticked, /data-checked="true"/);
});
