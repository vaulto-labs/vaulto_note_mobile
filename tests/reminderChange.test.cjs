/** "Перенеси на десять", "cancel the reminder" (src/utils/spokenReminderChange.ts). */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const load = Module._load;
Module._load = (request, ...rest) => (request === 'react-native'
    ? { Platform: { OS: 'android' }, StyleSheet: { create: (styles) => styles }, Text: 'Text', View: 'View' }
    : load(request, ...rest));
const built = (name) => require(`../.test-build/checklistCommand/utils/${name}.js`);
const { instantVoicePass, applyInstantChange } = built('instantVoice');
const { spokenReminderLine } = built('spokenReminder');
const { markdownToTiptapHtml } = built('tiptapMarkdownAdapter');
const { richContentToMarkdown } = built('richContent');

const NOW = new Date(2026, 11, 30, 15, 0); // a Wednesday
const reading = (language) => ({ saidAt: NOW, formatReminder: (reminder) => spokenReminderLine(reminder, language) });

/** The time after the dash of every reminder left, in Markdown and in the editor's HTML; null when the words stay text. */
const after = (note, phrase, language = 'ru') => {
    const results = [note, markdownToTiptapHtml(note)].map((content) => {
        const result = instantVoicePass(phrase, content, { cleanup: true, structure: true, ...reading(language) });
        if (result.kind === 'text') {
            assert.equal(result.list, null, phrase);
            return null;
        }
        assert.equal(result.kind, 'edit', phrase);
        assert.equal(applyInstantChange(content, phrase, reading(language)), result.content);
        const text = richContentToMarkdown(result.content);
        if (result.reminder) assert.ok(text.includes(spokenReminderLine(result.reminder, language)), phrase);
        return text.split('\n').filter((line) => line.includes('[ ]')).map((line) => line.split(' — ')[1] ?? '-').join(' | ');
    });
    assert.equal(results[0], results[1], phrase);
    return results[0];
};
const check = (note, language, phrases) => {
    for (const [phrase, wanted] of Object.entries(phrases)) assert.equal(after(note, phrase, language), wanted, phrase);
};

test('the only reminder of a note is moved', () => {
    check('- [ ] Хлеб\n- [ ] Позвонить врачу — чт, 31 дек., 09:00', 'ru', {
        'Перенеси на десять утра': '- | чт, 31 дек., 10:00',
        'Перенеси на завтра на одиннадцать.': '- | чт, 31 дек., 11:00',
        'Перенеси на пятницу': '- | пт, 1 янв., 09:00',
        'Перенеси, пожалуйста, на десять, нет, на одиннадцать': '- | чт, 31 дек., 11:00',
        'Напомни на час позже': '- | чт, 31 дек., 10:00',
        'Напомни на полчаса раньше': '- | чт, 31 дек., 08:30',
        'Отложи на час': '- | чт, 31 дек., 10:00',
        'Перенеси на неделю': '- | чт, 7 янв., 09:00',
        'Поменяй время на три': '- | чт, 31 дек., 15:00',
        'Перенеси напоминание на 5 января на 10:30': '- | вт, 5 янв., 10:30',
        'Перенеси позвонить врачу на понедельник': '- | пн, 4 янв., 09:00',
        'Change it to 3 pm': '- | чт, 31 дек., 15:00',
        'Отмени напоминание': '- | -',
        'Удали напоминание позвонить врачу': '- | -',
    });
    check('- [ ] Call the doctor — Thu, Dec 31, 19:00', 'en', {
        'Change it to 3 pm': 'Thu, Dec 31, 15:00',
        'Move it to Friday': 'Fri, Jan 1, 19:00',
        'Move it to nine': 'Thu, Dec 31, 21:00',
        'Make it an hour later': 'Thu, Dec 31, 20:00',
        'Snooze for 30 minutes': 'Thu, Dec 31, 19:30',
        'Move the reminder to tomorrow at 11 am': 'Thu, Dec 31, 11:00',
        'Cancel the reminder': '-',
    });
});

test('not sure what is meant: the words stay', () => {
    check('- [ ] Позвонить врачу — чт, 31 дек., 09:00', 'ru', {
        'Перенеси на два часа': null, // two o'clock or two hours
        'Отложи на десять': null, // ten minutes or ten o'clock
        'Перенеси встречу на пятницу': null,
        'Перенеси на вчера': null,
        'Напомни позже': null,
        'Надо бы перенести на десять': null,
        'Перенеси на десять. И купи хлеб.': null,
    });
    // Written by the person, not by the app.
    check('- [ ] Рейс - 12:40\n- [ ] Встреча 5 января', 'ru', { 'Перенеси на десять утра': null, 'Отмени напоминание': null });
});

test('several reminders: only by name', () => {
    check('- [ ] Call mom — Thu, Dec 31, 19:00\n- [ ] Send report — Fri, Jan 1', 'en', {
        'Move it to Friday': null,
        'Cancel the reminder': null,
        'Move call mom to nine': 'Thu, Dec 31, 21:00 | Fri, Jan 1',
        'Move send report to Monday': 'Thu, Dec 31, 19:00 | Mon, Jan 4',
        'Cancel the reminder to call mom': '- | Fri, Jan 1',
    });
    // An old one still in the list does not count.
    check('- [ ] Старое — пн, 7 дек., 10:00\n- [ ] Позвонить врачу — чт, 31 дек., 09:00', 'ru', { 'Перенеси на десять': 'пн, 7 дек., 10:00 | чт, 31 дек., 10:00' });
});

test('one that has just rung is put off from now', () => {
    check('- [ ] Позвонить врачу — ср, 30 дек., 14:00', 'ru', {
        'Напомни на час позже': 'ср, 30 дек., 16:00',
        'Перенеси на завтра': 'чт, 31 дек., 14:00',
        'Отмени напоминание': null,
    });
});

test('a reminder said with another task: which one has the time', () => {
    const items = (phrase) => instantVoicePass(phrase, '', { cleanup: true, structure: true, ...reading('ru') }).noteText.split('\n');
    assert.deepEqual(items('Купить подгузники и напомни завтра в шесть вечера забрать Петю из садика'),
        ['- [ ] Купить подгузники', '- [ ] Забрать Петю из садика — чт, 31 дек., 18:00']);
    assert.deepEqual(items('Напомни забрать Петю завтра в шесть вечера и купить подгузники'),
        ['- [ ] Забрать Петю — чт, 31 дек., 18:00', '- [ ] Купить подгузники']);
});
