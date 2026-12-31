/**
 * What the phone's own model may be asked, and what its answer is worth
 * (src/utils/spokenRequest.ts). Its answers for these phrases were checked with the
 * app's 4B model; here the model is a table.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadUtils } = require('./spokenRequestModule.cjs');

const load = loadUtils();
const { requestActions, readRequestAnswer, tidyWritten } = load('utils/spokenRequest');
const { applyInstantChange } = load('utils/instantVoice');

const LIST = 'Einkauf:\n- [ ] Milch\n- [ ] Brot\n- [ ] milk\n- [ ] 牛奶\n- [ ] leche';
const NOTE = 'Завтра встречаемся с Андреем и обсуждаем бюджет.';
/** Wednesday, 30 December 2026, 15:00. */
const AT = new Date(2026, 11, 30, 15, 0);

const allows = (action, note, phrases) => {
    for (const phrase of phrases) assert.ok(requestActions(phrase, note).includes(action), `${phrase} → ${requestActions(phrase, note)}`);
};

test('a text asked for reaches the model', () => {
    allows('write', '', [
        'Напиши поздравление маме', 'Можешь написать письмо начальнику, что я заболел', 'Составь список вещей на море', 'Придумай название для кафе',
        'Объясни, что такое инфляция', 'Подскажи рецепт блинов', 'Переведи на английский: я буду завтра',
        'Make a packing list for the sea', 'Write an email to my boss that I\'m ill', 'Give me five ideas for dinner', 'Explain how a mortgage works',
        'Schreib eine Nachricht an meinen Vermieter', 'Escribe un poema sobre el mar', 'Écris une lettre à ma mère', 'Escreve uma mensagem para o meu chefe', '写一首关于春天的诗',
    ]);
});

test('the open note reworked: only with a note, only when the note is what is named', () => {
    const phrases = ['Переведи на английский', 'Сделай текст короче', 'Исправь ошибки', 'Make it shorter', 'Translate this to Spanish', 'Fix the typos'];
    allows('change', NOTE, phrases);
    for (const phrase of phrases) assert.ok(!requestActions(phrase, '').includes('change'), phrase);
    for (const phrase of ['Сократи расходы на такси', 'Fix the tap in the kitchen', 'Проверь машину перед поездкой', 'Make the garden better', 'Исправь ошибки в отчёте до пятницы']) {
        assert.deepEqual(requestActions(phrase, NOTE), [], phrase);
    }
});

test('lists and reminders in the languages the rules do not know', () => {
    allows('add', LIST, ['Füge Käse hinzu', 'Añade queso', 'Ajoute du fromage', 'Adiciona queijo', '加上奶酪']);
    allows('remove', LIST, ['Streiche die Milch', 'Quita la leche', '把牛奶删掉']);
    allows('tick', LIST, ['Ich habe die Milch gekauft', 'Ya compré la leche', '牛奶买了']);
    allows('remind', '', ['Erinnere mich morgen um neun an den Zahnarzt', 'Recuérdame mañana llamar a mamá', 'Rappelle-moi demain d’appeler maman', 'Me lembra amanhã de ligar para a mãe', '明天九点提醒我给妈妈打电话']);
    assert.ok(!requestActions('Ich habe die Milch nicht gekauft', LIST).includes('tick'));
});

test('dictation with the same words never reaches the model', () => {
    for (const phrase of [
        'Написать маме поздравление', 'Надо написать письмо начальнику', 'Мама сказала: напиши письмо бабушке', 'Напиши отчёт до пятницы', 'Напиши мне, как доедешь', 'Вчера я сочинил стих про осень',
        'Не пиши письмо начальнику', 'Нужно придумать название для кафе', 'Напиши письмо Андрею и отправь его Марине', 'Он попросил составить план',
        'I need to write an email to my boss', 'Write the report by Friday', 'Write to me when you get there', 'She said write a poem', 'I wrote a letter to my mother', 'Write a post tomorrow', "Don't write a letter",
        'Ich muss einen Brief schreiben', 'Tengo que escribir una carta', 'Je dois écrire une lettre', 'Preciso escrever uma carta', '我昨天写了一封信',
        'Дай Мише рецепт от врача', 'Расскажи ему анекдот про программиста', 'Сделай уже наконец план по продажам', 'Tell Anna a story before bed', 'Come up with a plan, that was the task they gave us',
        'Write an apology and drop it at their door', 'Tell me a story, he begged every night', 'El café está listo en la mesa', 'O café ficou pronto cedo',
        // Told, not asked
        'Make a list of everyone, he said, and lock the door', 'Напиши письмо, сказала она, и ушла', 'Ich erinnere mich an den Sommer am Meer', 'Isso me lembra a minha infância', 'Cela me rappelle mon enfance',
        '他提醒我明天要开会', '妈妈提醒我带伞', 'उसने मुझे याद दिलाया कि कल छुट्टी है', 'Pon la mesa y llama a los niños', 'Mets la table et appelle les enfants', 'Coloca a mesa e chama as crianças',
    ]) assert.deepEqual(requestActions(phrase, NOTE), [], phrase);
});

const answer = (value) => JSON.stringify({ action: 'dictation', items: [], when: '', title: '', ...value });
const read = (value, phrase, note, actions) => readRequestAnswer(answer(value), phrase, note, actions, AT);

test('a change of the list goes through the code of the rules', () => {
    const add = read({ action: 'add', items: ['Käse', 'Eier'] }, 'Füge Käse und Eier hinzu', LIST, ['add']);
    assert.equal(add.kind, 'edit');
    assert.match(applyInstantChange(LIST, add.phrase), /- \[ \] Käse\n- \[ \] Eier/);
    const tick = read({ action: 'tick', items: ['Milch'] }, 'Ich habe die Milch gekauft', LIST, ['tick']);
    assert.equal(tick.ticked, true);
    assert.match(applyInstantChange(LIST, tick.phrase), /- \[x\] Milch/);
    assert.equal(read({ action: 'tick' }, 'Ich habe die Milch gekauft', LIST, ['tick']).phrase, tick.phrase, 'the item the model forgot to name');
    assert.equal(read({ action: 'add', items: ['पनीर'] }, 'सूची में पनीर जोड़ो', LIST, ['add']).kind, 'edit');
    assert.equal(read({ action: 'add', items: ['جبنة'] }, 'أضف جبنة إلى القائمة', LIST, ['add']).kind, 'edit');
    const remove = read({ action: 'remove', items: ['Brot'] }, 'Streiche das Brot', LIST, ['remove']);
    assert.doesNotMatch(applyInstantChange(LIST, remove.phrase), /Brot/);
});

test('what the words or the note do not back up is dictation', () => {
    const nothing = (...args) => assert.equal(read(...args).kind, 'dictation', JSON.stringify(args));
    nothing({ action: 'add', items: ['Schokolade'] }, 'Füge Käse hinzu', LIST, ['add']);
    nothing({ action: 'remove', items: ['Käse'] }, 'Streiche den Käse', LIST, ['remove']);
    // More was said than the things named: a recipe, not a request
    nothing({ action: 'add', items: ['salt'] }, 'Add salt and cook for two minutes', LIST, ['add']);
    nothing({ action: 'add', items: ['соль', 'перец'] }, 'Добавь соль и перец, перемешай и оставь на десять минут', LIST, ['add']);
    nothing({ action: 'remove', items: ['Milch'] }, 'Nimm die Milch aus dem Kühlschrank', LIST, ['remove']);
    nothing({ action: 'tick', items: ['Milch'] }, 'Ich habe die Milch mit Paul und Anna gekauft', LIST, ['tick']);
    nothing({ action: 'list', items: ['everyone'] }, 'Make a list of everyone', '', ['list']);
    nothing({ action: 'write' }, 'Füge Käse hinzu', LIST, ['add']);
    nothing({ action: 'rename', title: 'Budget' }, 'Benenne die Notiz um', LIST, ['rename']);
    nothing({ action: 'remind', items: ['mamá'], when: 'Friday at 9:00' }, 'Recuérdame mañana a las 9 llamar a mamá', '', ['remind']);
    nothing({ action: 'remind', items: ['llamar a mamá'], when: 'tomorrow at 7:00' }, 'Recuérdame mañana a las 9 llamar a mamá', '', ['remind']);
    assert.equal(readRequestAnswer('not json', 'Füge Käse hinzu', LIST, ['add'], AT).kind, 'dictation');
});

test('days and hours of a reminder are worked out in code from when it was said', () => {
    const { reminder } = read({ action: 'remind', items: ['llamar a mamá'], when: 'tomorrow at 9:00' }, 'Recuérdame mañana a las 9 llamar a mamá', '', ['remind']);
    assert.deepEqual({ ...reminder }, { task: 'Llamar a mamá', date: '2026-12-31', time: '09:00' });
    const invented = read({ action: 'remind', items: ['pagar el alquiler'], when: 'Monday at 09:00' }, 'Recuérdame el lunes pagar el alquiler', '', ['remind']);
    assert.deepEqual([invented.reminder.date, invented.reminder.time], ['2027-01-04', null], 'nobody said an hour');
    // Small models leave the time in the language it was said in
    const german = read({ action: 'remind', items: ['zum Zahnarzt gehen'], when: 'morgen um 9:00' }, 'Erinnere mich morgen um neun an den Zahnarzt', '', ['remind']);
    assert.deepEqual([german.reminder.date, german.reminder.time], ['2026-12-31', '09:00']);
    const noTime = read({ action: 'remind', items: ['llamar a mamá'] }, 'Recuérdame llamar a mamá', '', ['remind']);
    assert.equal(noTime.reminder.date, null);
});

test('a list nobody named the things of is written, not made of invented ones', () => {
    assert.equal(read({ action: 'checklist', items: ['купальник', 'полотенце'] }, 'Составь список вещей на море', '', ['write', 'checklist']).kind, 'write');
    const named = read({ action: 'checklist', items: ['Milch', 'Brot', 'Wein'] }, 'Mach eine Liste mit Milch und Brot', '', ['checklist']);
    assert.deepEqual([...named.items], ['Milch', 'Brot']);
});

test('what small models put around a text goes', () => {
    assert.equal(tidyWritten('Here is the letter:\n\nDear Bob,\n\n\n\nI am ill.'), 'Dear Bob,\n\nI am ill.');
    assert.equal(tidyWritten("Hi [Boss's Name],\n\nI am ill.\n- [ ] Milk\n- [x] Tea\n[Your Name]"), 'Hi,\n\nI am ill.\n- [ ] Milk\n- [x] Tea');
    assert.equal(tidyWritten('```\n- [ ] Паспорт\n```'), '- [ ] Паспорт');
});
