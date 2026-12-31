const test = require('node:test');
const assert = require('node:assert/strict');
const {
    queryTerms,
    rankNotesForQuestion,
    excerptForQuestion,
    buildNoteSources,
    formatSourcesForModel,
} = require('../.test-build/search/noteSearch');

const notes = [
    { id: 'a', title: 'Groceries', text: 'milk, bread, eggs and coffee', updatedAt: '2026-09-01' },
    { id: 'b', title: 'Встреча с командой', text: 'Запуск переносим на четверг. Маркетингу нужна неделя.', updatedAt: '2026-09-20' },
    { id: 'c', title: 'Trip', text: 'Book the hotel in Lisbon and the flight on Friday', updatedAt: '2026-09-25' },
];

test('stopwords are dropped and words are stemmed', () => {
    assert.deepEqual(queryTerms('What did I plan for the Lisbon trip?'), ['plan', 'lisbon', 'trip']);
    assert.deepEqual(queryTerms('Когда запуск продукта?'), ['запуск', 'проду']);
});

test('ranking finds inflected Russian and English matches', () => {
    assert.equal(rankNotesForQuestion(notes, 'на какой день перенесли запуска?')[0].id, 'b');
    assert.equal(rankNotesForQuestion(notes, 'hotel booking in lisbon')[0].id, 'c');
    assert.equal(rankNotesForQuestion(notes, 'do I need to buy coffee')[0].id, 'a');
});

test('matches come first, then recent notes fill the free slots', () => {
    assert.deepEqual(rankNotesForQuestion(notes, 'hotel booking in lisbon').map((r) => r.id), ['c', 'b', 'a']);
    assert.deepEqual(rankNotesForQuestion(notes, 'do I need to buy coffee', 2).map((r) => r.id), ['a', 'c']);
});

test('broad questions fall back to the most recent notes', () => {
    assert.deepEqual(rankNotesForQuestion(notes, 'what did I do?').map((r) => r.id), ['c', 'b', 'a']);
    assert.deepEqual(rankNotesForQuestion(notes, 'zebra quantum', 2).map((r) => r.id), ['c', 'b']);
});

test('long notes contribute the passage around the match', () => {
    const long = `${'filler '.repeat(400)}the passport is in the blue drawer ${'filler '.repeat(400)}`;
    const excerpt = excerptForQuestion(long, 'where is my passport', 300);
    assert.ok(excerpt.includes('passport'));
    assert.ok(excerpt.startsWith('…'));
    assert.ok(excerpt.length <= 310);
});

test('sources are numbered, budgeted and formatted for the model', () => {
    const sources = buildNoteSources(notes, 'lisbon hotel', { limit: 2 });
    assert.equal(sources[0].id, 'c');
    assert.equal(sources[0].index, 1);
    assert.ok(formatSourcesForModel(sources).startsWith('[1] Trip\nBook the hotel'));
});

test('list search matches every word, in any order and inflection, not markup', () => {
    const { listSearchTerms, matchesListQuery } = require('../.test-build/search/noteSearch');
    const text = 'Встреча с командой\nЗапуск переносим на четверг. Tom & Jerry ёлка';
    assert.ok(matchesListQuery(text, listSearchTerms('четверг запуска')));
    assert.ok(matchesListQuery(text, listSearchTerms('Tom Jerry')));
    assert.ok(matchesListQuery(text, listSearchTerms('елка')));
    assert.ok(!matchesListQuery(text, listSearchTerms('четверг пятница')));
    assert.ok(!matchesListQuery(text, listSearchTerms('strong')));
    assert.ok(matchesListQuery(text, listSearchTerms('   ')));
    assert.deepEqual(listSearchTerms('Meetings meetings'), ['meet']);
});

test('list search cuts only real endings: a typo does not match a shorter name (P3-13)', () => {
    const { listSearchTerms, matchesListQuery } = require('../.test-build/search/noteSearch');
    const text = 'Call Anna about the meeting. Встреча с командой, запуск в четверг';
    assert.ok(!matchesListQuery(text, listSearchTerms('annazz')));
    assert.ok(matchesListQuery(text, listSearchTerms('Anna')));
    assert.ok(matchesListQuery(text, listSearchTerms('meetings')));
    assert.ok(matchesListQuery(text, listSearchTerms('командами')));
    assert.ok(matchesListQuery(text, listSearchTerms('запуска')));
    assert.ok(matchesListQuery(text, listSearchTerms('четверга')));
    assert.ok(!matchesListQuery(text, listSearchTerms('командировка')));
});

test('search highlights split the text into matching pieces', () => {
    const { splitSearchHighlights } = require('../.test-build/search/noteSearch');
    assert.deepEqual(splitSearchHighlights('Call Anna, anna', ['anna']), [
        { text: 'Call ', match: false },
        { text: 'Anna', match: true },
        { text: ', ', match: false },
        { text: 'anna', match: true },
    ]);
    assert.deepEqual(splitSearchHighlights('Ёлка', ['елк']), [{ text: 'Ёлк', match: true }, { text: 'а', match: false }]);
    assert.deepEqual(splitSearchHighlights('text', []), [{ text: 'text', match: false }]);
});

test('answer citations become superscripts that match the source chips', () => {
    const { renderAnswerCitations } = require('../.test-build/search/noteSearch');
    assert.deepEqual(renderAnswerCitations('Buy milk and bread [1].', 2), { text: 'Buy milk and bread¹.', cited: [1] });
    assert.deepEqual(renderAnswerCitations('Hotel [2], flight [1, 2]', 2), { text: 'Hotel², flight¹,²', cited: [2, 1] });
    assert.equal(renderAnswerCitations('Launch moved [1][2].', 2).text, 'Launch moved¹,².');
    assert.equal(renderAnswerCitations('Thursday [1-3]', 3).text, 'Thursday¹,²,³');
    // On-device models: other bracket styles and numbers that match no excerpt.
    assert.deepEqual(renderAnswerCitations('Четверг【1】 и пятница [Note 2] [7]', 2), { text: 'Четверг¹ и пятница²', cited: [1, 2] });
    assert.deepEqual(renderAnswerCitations('Nothing about that [1]', 0), { text: 'Nothing about that', cited: [] });
});

test('citation-only lines are dropped, links and checkboxes are kept', () => {
    const { renderAnswerCitations } = require('../.test-build/search/noteSearch');
    assert.equal(renderAnswerCitations('- milk [1]\n- eggs\n\nSources: [1], [2]', 2).text, '- milk¹\n- eggs');
    assert.equal(renderAnswerCitations('Coffee.\n[1]', 1).text, 'Coffee.');
    assert.equal(renderAnswerCitations('See [1](https://example.com) and - [ ] task', 1).text, 'See [1](https://example.com) and - [ ] task');
    assert.equal(renderAnswerCitations('Notes:\n- milk', 1).text, 'Notes:\n- milk');
});

test('searchSnippet shows the line a word was found on when the card does not', () => {
    const { searchSnippet, listSearchTerms } = require('../.test-build/search/noteSearch.js');
    const text = 'Groceries for the week\nMilk, bread\nCall the plumber about the leaking kitchen tap before Friday evening, he said mornings are busy';
    const snippet = searchSnippet(text, listSearchTerms('plumber'), 'Groceries for the week\nMilk, bread');
    assert.ok(snippet && snippet.includes('plumber'), snippet);
    assert.ok(!snippet.includes('\n'));
    // Already visible: nothing extra.
    assert.equal(searchSnippet(text, listSearchTerms('milk'), 'Groceries for the week\nMilk, bread'), null);
    // No match at all.
    assert.equal(searchSnippet(text, listSearchTerms('zebra'), ''), null);
    // Long line: cut around the match on word boundaries, with ellipses.
    const long = `${'word '.repeat(40)}Anna invoice ${'tail '.repeat(40)}`;
    const cut = searchSnippet(long, listSearchTerms('invoice'), '');
    assert.ok(cut.startsWith('…') && cut.endsWith('…') && cut.includes('invoice'), cut);
    assert.ok(cut.length <= 115, String(cut.length));
    // Russian with ё.
    assert.ok(searchSnippet('Список\nЕщё позвонить Алёне', listSearchTerms('алене'), 'Список').includes('Алёне'));
});

const top = (list, question) => rankNotesForQuestion(list, question)[0];
const matchedIds = (list, question) => rankNotesForQuestion(list, question).filter((r) => r.score > 0).map((r) => r.id);

test('short words match their other forms', () => {
    const list = [
        { id: 'masha', title: '', text: 'Купить подарок Маше на выходных', updatedAt: '2026-09-01' },
        { id: 'bank', title: 'Дела', text: 'Заблокировали карту в банке, позвонить', updatedAt: '2026-09-02' },
        { id: 'georgia', title: 'Отпуск', text: 'Летим в Грузии в октябре, Тбилиси и Батуми', updatedAt: '2026-09-03' },
        { id: 'plans', title: 'Weekend plans', text: 'Hike on Saturday, cinema on Sunday', updatedAt: '2026-09-04' },
        { id: 'other', title: 'Misc', text: 'nothing relevant here at all', updatedAt: '2026-09-10' },
    ];
    assert.equal(top(list, 'Что подарить Маша?').id, 'masha');
    assert.equal(top(list, 'Что с банком?').id, 'bank');
    assert.equal(top(list, 'Что за банк?').id, 'bank');
    assert.equal(top(list, 'Когда летим в Грузия?').id, 'georgia');
    assert.equal(top(list, 'What is my weekend plan?').id, 'plans');
    assert.equal(top(list, 'my plans').id, 'plans');
    assert.ok(top(list, 'Что подарить Маша?').score > 0);
});

test('cutting endings does not join different words', () => {
    const list = [
        { id: 'car', title: '', text: 'Отвезти машину в сервис', updatedAt: '2026-09-01' },
        { id: 'not', title: '', text: 'I do not remember the code', updatedAt: '2026-09-02' },
        { id: 'tim', title: '', text: 'Call Tim tomorrow', updatedAt: '2026-09-03' },
        { id: 'who', title: '', text: 'Кто придёт завтра', updatedAt: '2026-09-04' },
    ];
    assert.deepEqual(matchedIds(list, 'Маша'), []);
    assert.deepEqual(matchedIds(list, 'notes'), []);
    assert.deepEqual(matchedIds(list, 'times'), []);
    assert.deepEqual(matchedIds(list, 'кот'), []);
});

test('short abbreviations are kept and matched as whole words', () => {
    assert.deepEqual(queryTerms('Что я писал про ИИ?'), ['ии']);
    assert.deepEqual(queryTerms('PR and UI review'), ['pr', 'ui', 'review']);
    assert.deepEqual(queryTerms('Когда у Оли ДР?'), ['оли', 'др']);
    const list = [
        { id: 'pr', title: '', text: 'Review the PR before Friday', updatedAt: '2026-09-01' },
        { id: 'project', title: '', text: 'Project kickoff, print the slides', updatedAt: '2026-09-05' },
        { id: 'ai', title: '', text: 'Идеи про ИИ-агентов для заметок', updatedAt: '2026-09-02' },
        { id: 'bday', title: 'ДР Оли', text: 'Купить торт', updatedAt: '2026-09-03' },
    ];
    assert.deepEqual(matchedIds(list, 'PR'), ['pr']);
    assert.deepEqual(matchedIds(list, 'ИИ'), ['ai']);
    assert.equal(top(list, 'Когда ДР у Оли?').id, 'bday');
});

test('numbers match whole numbers only', () => {
    const list = [
        { id: 'three', title: '', text: 'Room 3, second floor', updatedAt: '2026-09-01' },
        { id: 'thirty', title: '', text: 'Pay 30 dollars, then 300 more', updatedAt: '2026-09-05' },
    ];
    assert.deepEqual(matchedIds(list, 'room 3'), ['three']);
    assert.deepEqual(matchedIds(list, '3'), ['three']);
    assert.deepEqual(matchedIds(list, '30'), ['thirty']);
});

test('a long note repeating one word does not beat a short note answering the question', () => {
    const list = [
        { id: 'long', title: 'Budget log', text: 'budget review. '.repeat(60), updatedAt: '2026-09-10' },
        { id: 'short', title: '', text: 'Lisbon trip budget: 1200 euros for hotel and flights', updatedAt: '2026-09-01' },
    ];
    assert.equal(top(list, 'What is the budget for the Lisbon trip?').id, 'short');
});

test('long notes contribute the passage covering most of the question', () => {
    const text = `${'Budget item discussed. '.repeat(80)}Decision: Lisbon trip budget approved at 1200. ${'Other notes. '.repeat(80)}`;
    const excerpt = excerptForQuestion(text, 'budget for the Lisbon trip', 400);
    assert.ok(excerpt.includes('Lisbon trip budget approved'), excerpt);
});

test('duplicate notes are sent once, title-only notes are kept', () => {
    const list = [
        { id: 'a', title: 'Call the bank', text: '', updatedAt: '2026-09-03' },
        { id: 'b', title: 'Hotel', text: 'Lisbon hotel booked', updatedAt: '2026-09-02' },
        { id: 'c', title: 'Hotel', text: 'Lisbon hotel booked', updatedAt: '2026-09-01' },
    ];
    const ids = buildNoteSources(list, 'lisbon hotel bank').map((s) => s.id);
    assert.ok(ids.includes('a'));
    assert.equal(ids.filter((id) => id === 'b' || id === 'c').length, 1);
});

test('everyday words find notes in the other language (ru <-> en)', () => {
    const list = [
        { id: 'dentist', title: 'Dentist appointment moved to Tuesday at 3 pm', text: 'Dentist appointment moved to Tuesday at 3 pm', updatedAt: '2026-12-17' },
        { id: 'stomatolog', title: 'Врач', text: 'Записан к стоматологу на 23 декабря в 14:30', updatedAt: '2026-12-05' },
        { id: 'bank', title: 'Позвонить в банк до пятницы', text: '', updatedAt: '2026-12-16' },
        { id: 'birthday', title: 'Mom birthday', text: 'Order the cake for mom', updatedAt: '2026-12-01' },
        { id: 'milk', title: 'Купить молоко и хлеб', text: '', updatedAt: '2026-12-15' },
    ];
    assert.equal(top(list, 'Когда приём у стоматолога?').id, 'dentist');
    assert.ok(matchedIds(list, 'Когда приём у стоматолога?').includes('stomatolog'));
    assert.deepEqual(matchedIds(list, 'When is the dentist?').sort(), ['dentist', 'stomatolog']);
    assert.deepEqual(matchedIds(list, 'Which bank should I call by Friday?'), ['bank']);
    assert.deepEqual(matchedIds(list, 'Когда день рождения мамы?'), ['birthday']);
    assert.deepEqual(matchedIds(list, 'Did I buy milk?'), ['milk']);
    // The excerpt for the model and the passage shown are found the same way.
    const long = `${'Unrelated line about the weather and the garden. '.repeat(40)}Dentist on Friday at 10. ${'More filler text here. '.repeat(40)}`;
    assert.ok(excerptForQuestion(long, 'Когда стоматолог?', 300).includes('Dentist on Friday'));
});

test('cross-language words and Latin spelling do not make false matches', () => {
    const list = [
        { id: 'dentist', title: 'Dentist appointment moved to Tuesday at 3 pm', text: '', updatedAt: '2026-12-17' },
        { id: 'potato', title: 'Огород', text: 'Посадить картошку и морковь', updatedAt: '2026-12-01' },
        { id: 'cart', title: 'Shop', text: 'Shopping cart icon is broken', updatedAt: '2026-12-02' },
        { id: 'train', title: 'Поезд', text: 'Поезд в 7:40 с Ленинградского', updatedAt: '2026-12-03' },
        { id: 'almost', title: 'Заметка', text: 'Почти всё готово', updatedAt: '2026-12-04' },
    ];
    // "день" spelled "den" found "dentist": a birthday question got the dentist note.
    assert.deepEqual(matchedIds(list, 'Когда день рождения тёщи?'), []);
    assert.deepEqual(matchedIds(list, 'Где моя банковская карта?'), []);
    // "машина" -> "car" as a whole word, not "cart".
    assert.deepEqual(matchedIds(list, 'Где припарковал машину?'), []);
    // "trip" -> "поездка", not "поезд" (a train).
    assert.deepEqual(matchedIds(list, 'When is my trip?'), []);
    assert.deepEqual(matchedIds(list, 'What email did I send?'), []);
    // The Latin spelling still finds names.
    const kate = [{ id: 'kate', title: 'Weekly 1:1 with Kate', text: 'Suggested Ivan as a mentor', updatedAt: '2026-12-01' }];
    assert.deepEqual(matchedIds(kate, 'Кого я предложил Кате в менторы?'), ['kate']);
});

test('sources carry how much of the question they cover', () => {
    const sources = buildNoteSources([
        { id: 'full', title: 'Bank', text: 'Call the bank on Friday', updatedAt: '2026-12-01' },
        { id: 'part', title: 'Friday', text: 'Gym on Friday', updatedAt: '2026-12-02' },
        { id: 'none', title: 'Misc', text: 'nothing here', updatedAt: '2026-12-03' },
    ], 'call bank friday');
    assert.deepEqual(sources.map((s) => [s.id, Math.round(s.coverage * 100)]), [['full', 100], ['part', 33], ['none', 0]]);
});
