/**
 * What a finished recording does at once, before any AI (src/utils/instantVoice.ts).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

const { instantVoicePass } = require('../.test-build/checklistCommand/utils/instantVoice');

const ON = { cleanup: true, structure: true };
const NOTE = 'Покупки:\n- [ ] Купить помидоры\n- [ ] хлеб';

test('"я купил помидоры" ticks the item in place', () => {
    assert.deepEqual(instantVoicePass('Я купил помидоры.', NOTE, ON), {
        kind: 'tick',
        content: 'Покупки:\n- [x] Купить помидоры\n- [ ] хлеб',
    });
});

test('a dictated shopping list goes in as a checklist; the agent gets the words', () => {
    const result = instantVoicePass('Ну, список покупок: молоко, хлеб, яйца.', '', ON);
    assert.equal(result.kind, 'text');
    assert.equal(result.noteText, 'Список покупок:\n- [ ] Молоко\n- [ ] Хлеб\n- [ ] Яйца');
    assert.equal(result.agentText, 'Список покупок: молоко, хлеб, яйца.');
    assert.equal(result.list.kind, 'todo');
});

test('plain dictation goes in cleaned', () => {
    assert.deepEqual(instantVoicePass('Э-э, встреча в среду, нет, в четверг.', NOTE, ON), {
        kind: 'text',
        noteText: 'Встреча в четверг.',
        agentText: 'Встреча в четверг.',
        list: null,
    });
});

test('dictation only: cleaned, but no list and no tick', () => {
    const dictateOnly = { cleanup: true, structure: false };
    assert.equal(instantVoicePass('Я купил помидоры.', NOTE, dictateOnly).kind, 'text');
    assert.equal(instantVoicePass('Ну, список покупок: молоко, хлеб.', '', dictateOnly).noteText, 'Список покупок: молоко, хлеб.');
});

test('with the setting off the words go in exactly as heard', () => {
    const off = { cleanup: false, structure: true };
    assert.deepEqual(instantVoicePass('ну, я купил помидоры', NOTE, off), {
        kind: 'text', noteText: 'ну, я купил помидоры', agentText: 'ну, я купил помидоры', list: null,
    });
});

test('a tick with a hesitation or an amount said as words is still instant', () => {
    assert.deepEqual(instantVoicePass('Э-э, я купил два кило помидоров.', NOTE, ON), {
        kind: 'tick',
        content: 'Покупки:\n- [x] Купить помидоры\n- [ ] хлеб',
    });
});

const LIST = '- [ ] Молоко\n- [x] Хлеб\n\nконец';
const { instantNoteChange } = require('../.test-build/checklistCommand/utils/instantVoice');
const { parseSpokenReminder, spokenReminderLine } = require('../.test-build/checklistCommand/utils/spokenReminder');
const { markdownToTiptapHtml } = require('../.test-build/checklistCommand/utils/tiptapMarkdownAdapter');

test('"add" and "remove" change the list where it is, without any AI', () => {
    const add = instantVoicePass('Добавь сыр.', LIST, ON);
    assert.equal(add.kind, 'edit');
    assert.equal(add.content, '- [ ] Молоко\n- [x] Хлеб\n- [ ] Сыр\n\nконец');
    assert.equal(instantVoicePass('Убери хлеб', LIST, ON).content, '- [ ] Молоко\n\nконец');
    const html = instantVoicePass('Добавь в список сыр и кефир', markdownToTiptapHtml(LIST), ON).content;
    assert.equal((html.match(/data-type="taskItem"/g) || []).length, 4);
    assert.equal((html.match(/<ul/g) || []).length, 1, 'the same list, not a second one');
});

test('what only sounds like a list edit stays text', () => {
    for (const phrase of ['Добавь соль в суп', 'Добавь заголовок', 'Убери молоко в холодильник', 'Убери мусор', 'Add salt to the soup', 'Add more details', 'Удали всё', 'Добавь молоко']) {
        assert.equal(instantVoicePass(phrase, LIST, ON).kind, 'text', phrase);
    }
    assert.equal(instantVoicePass('Добавь сыр', 'Просто текст', ON).kind, 'text', 'no list to add to');
});

test('renaming needs the note to be named, and something to rename', () => {
    assert.deepEqual(instantVoicePass('Переименуй заметку в Дача.', LIST, ON), { kind: 'rename', title: 'Дача' });
    assert.deepEqual(instantVoicePass('Rename it to Trip', LIST, ON), { kind: 'rename', title: 'Trip' });
    assert.equal(instantVoicePass('Назови три причины', LIST, ON).kind, 'text');
    assert.equal(instantVoicePass('Переименуй заметку в Дача', '', ON).kind, 'text');
    assert.notEqual(instantVoicePass('Переименуй заметку в Дача и добавь молоко', LIST, ON).kind, 'rename');
    assert.deepEqual(instantVoicePass('Переименуй заметку в Дом и сад', LIST, ON), { kind: 'rename', title: 'Дом и сад' });
    assert.deepEqual(instantNoteChange({ content: LIST }, 'Переименуй заметку в Дача', 'Дача'), { title: 'Дача' });
});

test('a replacement changes the words named and nothing else in the item (review 2027-01-01)', () => {
    const { reconcileTaskReminders } = require('../.test-build/checklistCommand/utils/taskReminders');
    const note = '- [ ] Позвонить врачу — пт, 1 янв., 09:00\n- [ ] Молоко 2 литра\n- [ ] Яйца 10 шт\n- [ ] Сыр';
    const both = (phrase) => [note, markdownToTiptapHtml(note)].map((content) => {
        const result = instantVoicePass(phrase, content, ON);
        return result.kind === 'edit' ? result.content : result.kind;
    });
    const expected = (from, to) => [note.replace(from, to), markdownToTiptapHtml(note.replace(from, to))];
    assert.deepEqual(both('Замени врача на стоматолога'), expected('Позвонить врачу', 'Позвонить стоматолога'));
    assert.deepEqual(both('Замени молоко на кефир'), expected('Молоко 2 литра', 'Кефир 2 литра'));
    assert.deepEqual(both('Замени сыр на творог'), expected('Сыр', 'Творог'));
    assert.deepEqual(both('Замени яйца на 20 яиц'), ['text', 'text'], 'two amounts: left as said');
    const en = '- [ ] Call the dentist — Fri, Jan 1, 9:00 AM';
    assert.equal(instantVoicePass('Change dentist to doctor', en, ON).content, '- [ ] Call the doctor — Fri, Jan 1, 9:00 AM');

    // The reminder still rings, under the new words.
    const now = new Date(2026, 11, 31, 14, 0).getTime();
    const entry = { id: 'x', noteId: 'n', userId: 'u', title: 'Позвонить врачу', at: new Date(2027, 0, 1, 9, 0).toISOString(), seenInNote: true };
    const pass = (entries, text) => reconcileTaskReminders(entries, 'u', () => ({ kind: 'readable', texts: [text] }), now);
    const after = pass(pass([entry], note).entries, both('Замени врача на стоматолога')[0]);
    assert.deepEqual(after.cancel, []);
    assert.deepEqual(after.entries.map(({ title, off }) => [title, !!off]), [['Позвонить стоматолога', false]]);
});

test('talk about a name is not a request to rename (review 2027-01-01)', () => {
    for (const phrase of [
        'Название заметки мне не нравится, но пусть будет.',
        'Название заметки мне не нравится',
        'Название заметки устарело',
        'Эта заметка называется странно',
        'Назови это как хочешь, а я считаю это предательством.',
        'Назови это любовью.',
        'Назови её Машей',
        'Измени имя на Анна и уезжай, сказал следователь.',
        'Смени имя на другое, советовал продюсер.',
        'Поменяй заголовок на сайте.',
        'Поменяй название на другое',
        'Назови заметку как хочешь',
        'Name the note you heard, said the piano teacher.',
        'Rename it to something else, my boss wrote.',
        'Change the name to Anna and move away.',
        'Call this note a love letter.',
    ]) {
        const result = instantVoicePass(phrase, 'Просто текст', { cleanup: false, structure: true });
        assert.equal(result.kind, 'text', phrase);
        assert.equal(result.noteText, phrase, 'the words go into the note');
    }
    for (const [phrase, title] of [
        ['Назови заметку «Молоко, хлеб и сыр»', 'Молоко, хлеб и сыр'],
        ['Измени название заметки на Ремонт', 'Ремонт'],
        ['Поменяй название на путешествие в Грузию', 'Путешествие в Грузию'],
        ['Change the title of this note to Trip', 'Trip'],
        ['Title the note Trip to Rome', 'Trip to Rome'],
    ]) assert.deepEqual(instantVoicePass(phrase, 'Просто текст', ON), { kind: 'rename', title }, phrase);
});

test('a spoken reminder: the task and its moment, counted from when it was said', () => {
    const now = new Date(2026, 11, 30, 15, 0); // Wednesday
    const said = (phrase) => parseSpokenReminder(phrase, now);
    assert.deepEqual(said('Напомни завтра в девять позвонить стоматологу'), { task: 'Позвонить стоматологу', date: '2026-12-31', time: '09:00' });
    assert.deepEqual(said('Напомни мне позвонить маме в семь'), { task: 'Позвонить маме', date: '2026-12-30', time: '19:00' });
    assert.deepEqual(said('Напомни через 20 минут снять бельё'), { task: 'Снять бельё', date: '2026-12-30', time: '15:20' });
    assert.deepEqual(said('Напомни в пятницу сдать отчёт'), { task: 'Сдать отчёт', date: '2027-01-01', time: null });
    assert.deepEqual(said('Remind me tomorrow at nine to call the dentist'), { task: 'Call the dentist', date: '2026-12-31', time: '09:00' });
    assert.deepEqual(said('Remind me to call mom at 9 pm'), { task: 'Call mom', date: '2026-12-30', time: '21:00' });
    assert.deepEqual(said('Напомни купить молоко'), { task: 'Купить молоко', date: null, time: null }, 'a task, no reminder');
    for (const phrase of ['Напомни сегодня в девять утра купить хлеб', 'Напомнил ему завтра прийти', 'Напомни послезавтра', 'Напомни, как это работает']) {
        assert.equal(said(phrase), null, phrase);
    }
    const result = instantVoicePass('Напомни завтра в девять позвонить маме', '', { ...ON, saidAt: now, formatReminder: (r) => spokenReminderLine(r, 'en') });
    assert.equal(result.noteText, '- [ ] Позвонить маме — Thu, Dec 31, 09:00');
    assert.equal(result.reminder.task, 'Позвонить маме');
    assert.equal(instantVoicePass('Напомни купить молоко', '', ON).reminder, undefined);
});

test('held mic, meetings: no command is carried out', () => {
    const plain = { cleanup: true, structure: false };
    for (const phrase of ['Добавь сыр', 'Переименуй заметку в Дача', 'Напомни завтра в девять позвонить маме']) {
        assert.equal(instantVoicePass(phrase, LIST, plain).list ?? null, null, phrase);
        assert.equal(instantVoicePass(phrase, LIST, plain).kind, 'text', phrase);
    }
});

test('an item taken back in the same breath is not written down', () => {
    const items = (phrase) => instantVoicePass(phrase, '', ON).noteText.split('\n').slice(1).map((line) => line.replace('- [ ] ', ''));
    assert.deepEqual(items('Список продуктов молоко, яйца, масло. Убери яйца'), ['Молоко', 'Масло']);
    assert.deepEqual(items('Shopping list: milk, eggs, butter. Remove eggs'), ['Milk', 'Butter']);
    assert.deepEqual(items('Список продуктов: молоко, яйца и сыр. Убери яйца'), ['Молоко', 'Сыр']);
    assert.deepEqual(items('Список продуктов: молоко, яйца, сыр. Ой, убери молоко'), ['Яйца', 'Сыр']);
    assert.deepEqual(items('Список продуктов: молоко, яйца, сыр. Нет, яйца не надо'), ['Молоко', 'Сыр']);
    // A task of its own, not a word about the list.
    assert.deepEqual(items('Список дел: помыть машину, купить обои в комнату, убрать комнату'), ['Помыть машину', 'Купить обои в комнату', 'Убрать комнату']);
    assert.deepEqual(items('To do list: buy paint, call mom, remove old wallpaper'), ['Buy paint', 'Call mom', 'Remove old wallpaper']);
    assert.deepEqual(items('Shopping list: milk, eggs, butter and cheese'), ['Milk', 'Eggs', 'Butter', 'Cheese']);
});

test('a change made with nobody looking keeps the words in the note too (review 2027-01-01)', () => {
    const { changeWithWords } = require('../.test-build/checklistCommand/utils/instantVoice');
    const { cleanDictation } = require('../.test-build/checklistCommand/utils/dictationCleanup');
    const { resolveLocalRename } = require('../.test-build/checklistCommand/utils/localVoiceCommand');
    const note = '- [ ] Молоко\n- [ ] Хлеб';
    const late = (phrase, content = note) => {
        const words = cleanDictation(phrase);
        const change = instantNoteChange({ content }, phrase, resolveLocalRename(phrase) ?? '');
        return changeWithWords(content, change, words);
    };
    assert.deepEqual(late('Добавь сыр'), { content: '- [ ] Молоко\n- [ ] Хлеб\n- [ ] Сыр\nДобавь сыр' });
    assert.deepEqual(late('Убери хлеб'), { content: '- [ ] Молоко\nУбери хлеб' });
    assert.deepEqual(late('Я купил молоко'), { content: '- [x] Молоко\n- [ ] Хлеб\nЯ купил молоко' });
    assert.deepEqual(late('Переименуй заметку в Дача', 'Текст'), { title: 'Дача', content: 'Текст\nПереименуй заметку в Дача' });
    // Every way a text reaches a note nobody looks at goes through it.
    const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(source('src/services/pendingTranscriptionRetry.ts'), /madeBefore \? \{\} : changeWithWords\(latest\.content \|\| '', instant, words\)/);
    assert.match(source('src/services/handedOffTranscripts.ts'), /if \(change\) return changeWithWords\(latest\.content \|\| '', change, noteText\);/);
    const screen = source('src/screens/NoteEditScreen.tsx');
    assert.match(screen, /const withWords = !!options\.silent \|\| !!handedOff;/);
    assert.match(screen, /return withWords \? buildInsertedTextForVariant\(targetVariantId, next, noteText\) : next;/);
});

test('a note left before its words came gets the change and the words (review 2027-01-01)', async () => {
    const { loadUtils } = require('./spokenRequestModule.cjs');
    const queue = [];
    const { deliverTranscriptAfterLeaving } = loadUtils({
        '../crypto/encryption': {},
        './pendingTranscriptions': { removePendingTranscription: async () => void queue.push('done') },
    })('services/handedOffTranscripts');
    const stored = { id: 'n', title: 'Дом', content: LIST };
    const deliver = (phrase, title = '') => deliverTranscriptAfterLeaving({
        owner: 'u', job: { noteId: 'n', recordingId: 'r', variantId: 'original' }, noteText: phrase, result: { text: phrase, success: true }, forNoteAI: false,
        change: (note) => instantNoteChange(note, phrase, title),
        updateNoteWith: async (_id, build) => { const patch = await build({ ...stored }); return patch && Object.assign(stored, patch); },
    });
    assert.equal(await deliver('Убери хлеб'), 'written');
    assert.equal(stored.content, '- [ ] Молоко\n\nконец\nУбери хлеб');
    assert.equal(await deliver('Назови заметку Дача', 'Дача'), 'written');
    assert.deepEqual([stored.title, stored.content], ['Дача', '- [ ] Молоко\n\nконец\nУбери хлеб\nНазови заметку Дача']);
    assert.equal(await deliver('Убери хлеб'), 'inBody', 'never twice');
    assert.equal(queue.length, 3);
});
