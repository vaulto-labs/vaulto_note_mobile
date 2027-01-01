/**
 * Instant clean-up of dictation (src/utils/dictationCleanup.ts): fillers out,
 * marked self-corrections resolved, punctuation tidied, dictated lists found.
 * The words themselves must never change.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
    cleanDictation,
    detectDictatedList,
    dictatedListToMarkdown,
} = require('../.test-build/dictationCleanup/dictationCleanup');

test('hesitation sounds are dropped', () => {
    assert.equal(cleanDictation('Э-э, завтра, эм, позвонить в банк.'), 'Завтра позвонить в банк.');
    assert.equal(cleanDictation('Я пришёл, э-э, а его нет.'), 'Я пришёл, а его нет.');
    assert.equal(cleanDictation('Мы ммм пошли в парк.'), 'Мы пошли в парк.');
    assert.equal(cleanDictation('So, um, I think, uh, we should go.'), 'So I think we should go.');
});

test('millimetres and real words that look like hums stay', () => {
    assert.equal(cleanDictation('Толщина 5 мм.'), 'Толщина 5 мм.');
    assert.equal(cleanDictation('Эмма придёт в пять.'), 'Эмма придёт в пять.');
    assert.equal(cleanDictation('Underline the error.'), 'Underline the error.');
});

test('filler words between commas or opening a clause are dropped', () => {
    assert.equal(cleanDictation('Ну, я пошёл в магазин.'), 'Я пошёл в магазин.');
    assert.equal(cleanDictation('Ну я пошёл в магазин.'), 'Я пошёл в магазин.');
    assert.equal(cleanDictation('Он, типа, устал и ушёл.'), 'Он устал и ушёл.');
    assert.equal(cleanDictation('Я пришёл, как бы, а его нет.'), 'Я пришёл, а его нет.');
    assert.equal(cleanDictation('Короче, встреча завтра.'), 'Встреча завтра.');
    assert.equal(cleanDictation('Мы купили дом, вот.'), 'Мы купили дом.');
    assert.equal(cleanDictation('It was, like, really cold.'), 'It was really cold.');
    assert.equal(cleanDictation('You know, the meeting moved.'), 'The meeting moved.');
    assert.equal(
        cleanDictation('Ну вот, короче, завтра надо, э-э, позвонить Сергею насчёт, как бы, договора. И, это самое, напомнить про оплату, вот.'),
        'Завтра надо позвонить Сергею насчёт договора. И напомнить про оплату.',
    );
    assert.equal(cleanDictation('I was, um, thinking that we could, like, move it.'), 'I was thinking that we could move it.');
});

test('the same words used for their meaning stay', () => {
    for (const phrase of [
        'Какого типа эта машина?',
        'Нужно выйти пораньше, как бы не опоздать.',
        'Ну и ну.',
        'Вот так мы и решили.',
        'Я люблю короче стрижки.',
        'I like this idea.',
        'Ключи вот здесь.',
    ]) {
        assert.equal(cleanDictation(phrase), phrase, phrase);
    }
});

test('stuttered short words collapse, words said twice on purpose stay', () => {
    assert.equal(cleanDictation('Я я пошёл в в магазин.'), 'Я пошёл в магазин.');
    assert.equal(cleanDictation('The the plan is ready.'), 'The plan is ready.');
    assert.equal(cleanDictation('Да да, конечно.'), 'Да да, конечно.');
    assert.equal(cleanDictation('Нет нет, не надо.'), 'Нет нет, не надо.');
    assert.equal(cleanDictation('Очень очень вкусно.'), 'Очень очень вкусно.');
});

test('marked self-corrections keep only the corrected words', () => {
    assert.equal(cleanDictation('Встреча в среду, нет, в четверг.'), 'Встреча в четверг.');
    assert.equal(cleanDictation('Встреча в среду, нет, в четверг, в офисе.'), 'Встреча в четверг, в офисе.');
    assert.equal(cleanDictation('Позвонить в пять, ой, нет, в шесть.'), 'Позвонить в шесть.');
    assert.equal(cleanDictation('Купить молоко, точнее кефир.'), 'Купить кефир.');
    assert.equal(cleanDictation('Meet at 5, no, at 6 tomorrow.'), 'Meet at 6 tomorrow.');
    assert.equal(cleanDictation('Call Anna, I mean Maria.'), 'Call Maria.');
    assert.equal(cleanDictation('Встретиться с Олей в пятницу, ой, нет, в субботу в кафе на Невском.'), 'Встретиться с Олей в субботу в кафе на Невском.');
    assert.equal(cleanDictation('Позвони Ане, точнее её маме.'), 'Позвони её маме.');
});

test('a "нет" that is not a correction is left alone', () => {
    for (const phrase of [
        'Ты придёшь, нет, наверное.',
        'Я хотел пойти, нет, я пошёл.',
        'Есть молоко, нет хлеба.',
        'Мама сказала, нет, папа сказал.',
        'Я забыл, ой, ключи.',
        'Это хорошо, точнее, это лучше, чем ничего.',
    ]) {
        assert.equal(cleanDictation(phrase), phrase, phrase);
    }
});

const stays = (phrases) => phrases.forEach((phrase) => assert.equal(cleanDictation(phrase), phrase));

test('a sum is never changed by a correction (review 2027-01-01)', () => {
    stays([
        'Это стоило сто рублей, точнее двести.',
        'Потратил пятьсот рублей, точнее шестьсот.',
        'Долг двести тысяч, точнее триста.',
        'Долг двести тысяч рублей, точнее триста.',
        'Стоит сто двадцать рублей, точнее тридцать рублей.',
        'Нас было двадцать человек, точнее тридцать.',
        'Сдал пять анализов, точнее шесть.',
        'It cost fifty dollars, I mean sixty.',
        'We need twenty people, I mean thirty.',
        'Продали за пять тысяч, нет, за шесть тысяч.',
    ]);
    assert.equal(cleanDictation('Стоит 500 рублей, точнее 600 рублей.'), 'Стоит 600 рублей.');
});

test('"нет, в четверг его не было" goes on, it does not correct', () => {
    stays([
        'Он пришёл в среду, нет, в четверг его не было.',
        'Приду в пять, нет, в шесть у меня встреча.',
        'В январе холодно, нет, в феврале холоднее.',
        'В понедельник работаю, ой, в понедельник же праздник.',
        'Он родился в мае, нет, в июне день рождения у сестры.',
        'Встреча в среду вечером, нет, в четверг.',
        'Встреча в офисе, нет, в пять.',
        'The train leaves at five, no, at six there is another one.',
        'We met on Monday, no, on Tuesday I was away.',
        'I was born in May, I mean, in March it was still cold.',
        'He is at work, no, at least he was.',
    ]);
    assert.equal(cleanDictation('Он приехал в пять часов, нет, в шесть часов утра.'), 'Он приехал в шесть часов утра.');
    assert.equal(cleanDictation('Сдать к среде, нет, к пятнице.'), 'Сдать к пятнице.');
});

test('"точнее" and "I mean" that describe or stress replace nothing', () => {
    stays([
        'Он мой друг, точнее бывший друг.',
        'Это плохо, точнее ужасно плохо.',
        'Он уехал вчера, точнее сбежал.',
        'Она ушла, точнее её уволили.',
        'Нужна плитка, точнее белая.',
        'She is nice, I mean really nice.',
        'He is tall, I mean very tall.',
        'I like it, I mean really.',
        'What it is is a mess.',
    ]);
    assert.equal(cleanDictation('See you at five, I mean six.'), 'See you at six.');
});

test('"короче" that compares stays', () => {
    stays(['Короче дорога через лес, но там темно.', 'Короче платье не нашлось.', 'Короче был только май.']);
    assert.equal(cleanDictation('Короче я тут подумал про отпуск.'), 'Я тут подумал про отпуск.');
    assert.equal(cleanDictation('Короче список продуктов.'), 'Список продуктов.');
});

test('"um" and "er" are words in Portuguese and German', () => {
    stays([
        'Comprei um livro ontem.',
        'Ele tem um carro e uma moto.',
        'Quero só um, obrigado.',
        'Um café, por favor.',
        'Um a zero.',
        'Wir treffen uns um neun Uhr.',
        'Um 9 Uhr habe ich einen Termin.',
        'Treffen um neun.',
        'Er, nicht sie, hat gestern angerufen.',
    ]);
    assert.equal(cleanDictation('I need um two tickets.'), 'I need two tickets.');
    assert.equal(cleanDictation('Er, I think we should go.'), 'I think we should go.');
});

test('punctuation and sentence capitals are tidied', () => {
    assert.equal(cleanDictation('привет ,как дела ?всё хорошо.'), 'Привет, как дела? Всё хорошо.');
    assert.equal(cleanDictation('купить хлеб.. потом домой'), 'Купить хлеб. Потом домой');
    assert.equal(cleanDictation('и т.д. и т.п. всё'), 'И т.д. и т.п. всё');
    assert.equal(cleanDictation('iPhone сломался. eBay не отвечает.'), 'iPhone сломался. eBay не отвечает.');
    assert.equal(cleanDictation('Подожди... я думаю'), 'Подожди... я думаю');
    assert.equal(cleanDictation('Стоит 1,5 литра.'), 'Стоит 1,5 литра.');
});

test('only filler keeps what was said', () => {
    assert.equal(cleanDictation('Э-э.'), 'Э-э.');
    assert.equal(cleanDictation(''), '');
});

test('lines are cleaned one by one', () => {
    assert.equal(cleanDictation('ну, первая строка\nэ-э вторая строка'), 'Первая строка\nВторая строка');
});

test('a shopping list with a lead-in becomes a checklist', () => {
    assert.deepEqual(detectDictatedList('Список покупок: молоко, хлеб, яйца.'), {
        kind: 'todo', heading: 'Список покупок', items: ['молоко', 'хлеб', 'яйца'],
    });
    assert.deepEqual(detectDictatedList('Список покупок: молоко, хлеб и яйца'), {
        kind: 'todo', heading: 'Список покупок', items: ['молоко', 'хлеб', 'яйца'],
    });
    assert.deepEqual(detectDictatedList('Shopping list. Milk, bread, eggs.'), {
        kind: 'todo', heading: 'Shopping list', items: ['Milk', 'bread', 'eggs'],
    });
    assert.deepEqual(detectDictatedList('Задачи на завтра: позвонить в банк, записаться к врачу.'), {
        kind: 'todo', heading: 'Задачи на завтра', items: ['позвонить в банк', 'записаться к врачу'],
    });
    assert.deepEqual(detectDictatedList('Купить молоко, хлеб, яйца и сыр.'), {
        kind: 'todo', heading: null, items: ['молоко', 'хлеб', 'яйца', 'сыр'],
    });
});

test('an enumeration without things to do becomes bullets', () => {
    assert.deepEqual(detectDictatedList('Идеи подарков: книга, шарф, чай.'), {
        kind: 'list', heading: 'Идеи подарков', items: ['книга', 'шарф', 'чай'],
    });
    assert.deepEqual(detectDictatedList('Планеты: Марс, Венера, Юпитер.'), {
        kind: 'list', heading: 'Планеты', items: ['Марс', 'Венера', 'Юпитер'],
    });
    const ordinals = detectDictatedList('Есть три причины. Во-первых, дорого, во-вторых, далеко, в-третьих, нет времени.');
    assert.deepEqual(ordinals, {
        kind: 'list', heading: 'Есть три причины', items: ['Дорого', 'Далеко', 'Нет времени'],
    });
});

test('prose stays prose', () => {
    for (const phrase of [
        'Нужно обсудить крышу, забор и бюджет на встрече.',
        'Купи маме цветы, она будет рада.',
        'Я понял одно: нужно меньше работать.',
        'Купил: хлеб, молоко.',
        'Сегодня было хорошо. Мы гуляли, ели мороженое и смеялись весь вечер до самой ночи.',
        'First I went home, second thoughts came later.',
        'Во-вторых, во-первых.',
        'Купить молоко.',
        // A comma after a lead-in counts only when the lead says "list" outright.
        'Shopping, I hate it, really hate it.',
        'The list was long, but we finished it before the deadline and went home happy.',
        'Список, который ты прислал, я посмотрел.',
        'Список, который ты прислал, я посмотрел, всё понял.',
        'My to-do list, honestly, is a mess today because of all the meetings we had.',
        // An aside, a pronoun or a linking verb after the lead-in: the sentence goes on.
        'Список дел, конечно, растёт.',
        'Список покупок, увы, я забыл дома.',
        'Чек-лист, как всегда, не помог.',
        'The to-do list, by the way, is on the fridge.',
        'Checklist, honestly, I never use it.',
        'Shopping list, I forgot it at home, went back, got it.',
        'My list, as usual, was too long.',
        'Listen, milk, bread, eggs.',
        'Взял блокнот со списком, ручку и пошёл в магазин.',
        'Списки дел, планы, мечты и цели меняются каждый год.',
        'To-do list, of course, grows every day.',
        'Список покупок, к сожалению, остался на столе.',
    ]) {
        assert.equal(detectDictatedList(phrase), null, phrase);
    }
});

test('the list is written as note markdown', () => {
    assert.equal(
        dictatedListToMarkdown({ kind: 'todo', heading: 'Список покупок', items: ['молоко', 'хлеб'] }),
        'Список покупок:\n- [ ] Молоко\n- [ ] Хлеб',
    );
    assert.equal(dictatedListToMarkdown({ kind: 'list', heading: null, items: ['книга', 'iPhone'] }), '- Книга\n- iPhone');
});

test('a lead-in followed by a comma, as speech recognition often writes it, still starts a list', () => {
    assert.deepEqual(detectDictatedList('Shopping list, milk, bread and eggs.'), {
        kind: 'todo', heading: 'Shopping list', items: ['milk', 'bread', 'eggs'],
    });
    assert.deepEqual(detectDictatedList('Список покупок, молоко, хлеб и яйца.'), {
        kind: 'todo', heading: 'Список покупок', items: ['молоко', 'хлеб', 'яйца'],
    });
    assert.deepEqual(detectDictatedList('To-do list, call the bank, book a dentist.'), {
        kind: 'todo', heading: 'To-do list', items: ['call the bank', 'book a dentist'],
    });
    assert.deepEqual(detectDictatedList('Список идей, книга, шарф, чай.'), {
        kind: 'list', heading: 'Список идей', items: ['книга', 'шарф', 'чай'],
    });
});

test('the first-launch example phrase really becomes a checklist (en, ru)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    for (const lang of ['en', 'ru']) {
        const locale = JSON.parse(fs.readFileSync(path.join(__dirname, `../src/i18n/locales/${lang}.json`), 'utf8'));
        const phrase = locale.welcome.trySayingExample.replace(/[«»“”"]/g, '').trim();
        const list = detectDictatedList(`${phrase}.`);
        assert.ok(list, `${lang}: "${phrase}" is not detected as a list`);
        assert.equal(list.kind, 'todo', lang);
        assert.ok(list.items.length >= 3, lang);
    }
});

test('a request to make the list is not its heading', () => {
    const heading = (text) => detectDictatedList(text)?.heading;
    assert.deepEqual(detectDictatedList('Сделай чек-лист: купить молоко, хлеб и яблоки.'), {
        kind: 'todo', heading: null, items: ['купить молоко', 'хлеб', 'яблоки'],
    });
    assert.equal(heading('Пожалуйста, сделай список покупок: молоко, хлеб.'), 'Список покупок');
    assert.equal(heading('Составь мне список дел: позвонить в банк, забрать посылку.'), 'Список дел');
    assert.equal(heading('Make a checklist: milk, bread, eggs.'), null);
    assert.equal(heading('Make a shopping list: milk, bread, eggs.'), 'Shopping list');
    assert.equal(heading('Добавь в список: молоко, хлеб.'), null);
    // Said as a name, it stays one.
    assert.equal(heading('Чек-лист: паспорт, билеты.'), 'Чек-лист');
    assert.equal(heading('Нужно сделать: отчёт, звонок.'), 'Нужно сделать');
});

const items = (phrase) => detectDictatedList(phrase)?.items ?? null;

test('lists said without punctuation, right after their name, or in two items', () => {
    for (const phrase of ['Список продуктов молоко хлеб яйца', 'Сделай список продуктов молоко, хлеб, яйца', 'купить молоко хлеб яйца', 'продукты молоко хлеб яйца']) {
        assert.deepEqual(items(phrase), ['молоко', 'хлеб', 'яйца'], phrase);
    }
    assert.equal(detectDictatedList('Сделай список продуктов молоко, хлеб, яйца').heading, 'Список продуктов');
    assert.deepEqual(items('Надо купить молока и хлеба'), ['молока', 'хлеба']);
    assert.deepEqual(items('список покупок молоко два литра хлеб и зелёный чай'), ['молоко два литра', 'хлеб', 'зелёный чай']);
    assert.deepEqual(items('shopping list orange juice milk peanut butter eggs'), ['orange juice', 'milk', 'peanut butter', 'eggs']);
    assert.deepEqual(items('Завтра купить молоко, хлеб и яйца'), ['молоко', 'хлеб', 'яйца']);
    assert.deepEqual(items('We need milk, bread and eggs'), ['milk', 'bread', 'eggs']);
    assert.equal(detectDictatedList('To do: call mom, pay rent, book flight').kind, 'todo');
});

test('several things to do in a row are a checklist', () => {
    assert.deepEqual(detectDictatedList('Завтра позвонить маме, оплатить интернет и забрать посылку'), {
        kind: 'todo', heading: 'Завтра', items: ['позвонить маме', 'оплатить интернет', 'забрать посылку'],
    });
    assert.deepEqual(items('Call mom, pay the rent and pick up the parcel'), ['Call mom', 'pay the rent', 'pick up the parcel']);
    assert.deepEqual(items('Купить молоко, позвонить маме и оплатить интернет'), ['Купить молоко', 'позвонить маме', 'оплатить интернет']);
});

test('sentences that mention a list or shopping stay whole', () => {
    for (const phrase of [
        'Get up, have breakfast and go to work', 'Купить дом сложно, дорого и долго', 'Купить молоко, хлеб, а яйца не надо',
        'Переведи на английский: молоко, хлеб, яйца', 'Список покупок лежит на столе', 'Список дел растёт, задачи копятся',
        'Купить билеты маме вечером', 'купить молоко и хлеб в магазине у дома', 'We need to talk, plan and decide',
        'Хочу поехать на море, купаться и загорать', 'Продукты закончились вчера вечером', 'Не купить ли молоко хлеб яйца',
        'Красный, синий, зелёный', 'buy new running shoes', 'Часть команды уехала, есть проблемы, опять ждём всех',
    ]) assert.equal(items(phrase), null, phrase);
});

test('German, Spanish, French, Portuguese: hesitations and asides go, words stay', () => {
    for (const [said, clean] of [
        ['Ähm, ich komme morgen.', 'Ich komme morgen.'], ['Euh, je viens demain.', 'Je viens demain.'], ['Pues, mañana vamos al médico.', 'Mañana vamos al médico.'],
        ['Es ist, sozusagen, fertig.', 'Es ist fertig.'], ['Il vient, tu vois, demain.', 'Il vient demain.'], ['É caro, né, demais.', 'É caro demais.'],
        ['Este coche es bueno, bueno para mí.', 'Este coche es bueno, bueno para mí.'], ['Nombre, tipo, precio.', 'Nombre, tipo, precio.'], ['Norte, este, sur.', 'Norte, este, sur.'],
        ['Anna, Ben, Paul.', 'Anna, Ben, Paul.'],
    ]) assert.equal(cleanDictation(said), clean);
});

test('a list by its name in German, Spanish, French and Portuguese', () => {
    const list = (heading, ...items) => ({ kind: 'todo', heading, items });
    assert.deepEqual(detectDictatedList('Einkaufsliste: Milch, Brot und Eier'), list('Einkaufsliste', 'Milch', 'Brot', 'Eier'));
    assert.deepEqual(detectDictatedList('Haz una lista de la compra: leche, pan y huevos.'), list('Lista de la compra', 'leche', 'pan', 'huevos'));
    assert.deepEqual(detectDictatedList('Liste de courses : lait, pain et œufs'), list('Liste de courses', 'lait', 'pain', 'œufs'));
    assert.deepEqual(detectDictatedList('Lista de compras. Leite, pão e ovos'), list('Lista de compras', 'Leite', 'pão', 'ovos'));
    for (const phrase of [
        'Die Einkaufsliste ist lang, ich gehe morgen', 'Einkaufsliste, die ich gestern schrieb, ist weg', 'Lista de la compra, que es muy larga, no la encuentro',
        'La liste de courses est sur la table, prends-la', 'A lista de compras ficou em casa, que pena',
    ]) assert.equal(items(phrase), null, phrase);
});

test('things to do said without a pause after the name of a list', () => {
    const list = (heading, ...items) => ({ kind: 'todo', heading, items });
    assert.deepEqual(detectDictatedList('Список дел помыть машину купить билеты и позвонить в банк'), list('Список дел', 'помыть машину', 'купить билеты', 'позвонить в банк'));
    assert.deepEqual(detectDictatedList('Список дел: помыть машину купить билеты и позвонить в банк'), list('Список дел', 'помыть машину', 'купить билеты', 'позвонить в банк'));
    assert.deepEqual(detectDictatedList('Список задач написать отчёт отправить письмо Анне потом позвонить клиенту'), list('Список задач', 'написать отчёт', 'отправить письмо Анне', 'позвонить клиенту'));
    assert.deepEqual(detectDictatedList('To do list wash the car buy tickets and call the bank'), list('To do list', 'wash the car', 'buy tickets', 'call the bank'));
    for (const phrase of [
        'Список дел попросить маму купить хлеб', 'Список дел сходить в магазин купить хлеб', 'Список дел растёт и мне надо успеть закончить отчёт',
        'Список дел чтобы не забыть купить билеты', 'Список дел помыть машину', 'Список дел большая часть уже сделана осталось помыть окна',
        'To-do list is getting longer call me', 'To do list pay the call center bill',
    ]) assert.equal(items(phrase), null, phrase);
});

test('the first screen promises a spoken reminder only where one is understood (review 2027-01-01)', () => {
    const reminder = { en: /reminder/i, ru: /напоминани/i, es: /recordatorio/i, fr: /rappel/i, de: /erinnerung/i, pt: /lembrete/i, ja: /リマインダー/, hi: /रिमाइंडर/, ar: /تذكير/, zh: /提醒/ };
    for (const [language, word] of Object.entries(reminder)) {
        const { welcome } = require(`../src/i18n/locales/${language}.json`);
        // parseSpokenReminder (src/utils/spokenReminder.ts) reads Russian and English.
        assert.equal(word.test(welcome.simpleBody), ['en', 'ru'].includes(language), `${language}: ${welcome.simpleBody}`);
    }
});
