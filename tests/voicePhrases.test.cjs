const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const load = Module._load;
Module._load = (request, ...rest) => (request === 'react-native'
    ? { Platform: { OS: 'android' }, StyleSheet: { create: (styles) => styles }, Text: 'Text', View: 'View' }
    : load(request, ...rest));
const built = (name) => require(`../.test-build/checklistCommand/utils/${name}.js`);
const { instantVoicePass } = built('instantVoice');
const { markdownToTiptapHtml } = built('tiptapMarkdownAdapter');
const { parseChecklistItemsForCommandFallback: itemsOf } = built('checklistVoiceCommand');

const NOTES = {
    empty: '',
    plain: 'Просто заметка про дачу.',
    ru: 'Покупки\n- [ ] Молоко\n- [x] Хлеб\n- [ ] Туалетная бумага\n- [ ] Позвонить маме\n- [ ] Оплатить интернет\n- [ ] Сыр\n- [ ] Яйца 10 шт\n\nещё текст\n- буллет',
    en: 'Groceries\n- [ ] Milk\n- [ ] Eggs\n- [x] Bread\n- [ ] Olive oil\n- [ ] Call mom\n- [ ] Pay rent\n\nsome text',
    stroy: 'Ремонт\n- [ ] Купить саморезы 3,5 на 35\n- [ ] Вызвать электрика\n- [ ] Заказать плитку\n- [x] Вынести мусор\n- [ ] Покрасить потолок',
    pack: 'Packing\n- [ ] Passport\n- [ ] Phone charger\n- [ ] Swimsuit\n- [ ] Sunscreen\n- [x] Toothbrush\n- [ ] Book the airport taxi',
    apt: 'Аптечка\n- [ ] Нурофен\n- [ ] Пластырь\n- [ ] Бинт\n- [ ] Капли в нос\n- [ ] Забрать рецепт у врача',
    shop: 'Продукты\n- [ ] Молоко\n- [x] Хлеб\n- [ ] Сыр',
    dated: 'Дела\n- [ ] Позвонить врачу — чт, 31 дек., 09:00\n- [ ] Сдать отчёт — пт, 1 янв., 10:00',
    shopen: 'Groceries\n- [ ] Milk\n- [ ] Eggs\n- [x] Bread',
};
const MOMENTS = {
    W: [2026, 11, 30, 15, 0], morning: [2026, 10, 17, 8, 0], evening: [2026, 10, 19, 20, 30], late: [2026, 10, 20, 23, 50],
    ny: [2026, 11, 31, 14, 0], sun: [2026, 10, 22, 11, 0], night: [2026, 10, 18, 0, 30],
};

const words = (text) => (String(text).toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) || []).join(' ');
const parts = (text) => text.split('|').map(words);
const noon = (date) => new Date(`${date}T12:00`);
const day = (at) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;

/** What the phrase did, in the fixture's notation. */
const outcome = (phrase, content, at) => {
    const result = instantVoicePass(phrase, content, { cleanup: true, structure: true, saidAt: at });
    if (result.kind === 'rename') return `N:${result.title}`;
    if (result.kind === 'text') {
        if (!result.list) return `T:${result.noteText}`;
        const { items, heading } = result.list;
        if (items.length === 1) {
            const { reminder } = result;
            const ahead = reminder ? Math.round((noon(reminder.date) - noon(day(at))) / 864e5) : 0;
            return `M:${items[0]}@${reminder ? `+${ahead}${reminder.time ? ` ${reminder.time}` : ''}` : '-'}`;
        }
        return `L:${heading ? `${heading}>` : ''}${items.join('|')}`;
    }
    const before = itemsOf(content);
    const after = itemsOf(result.content);
    const missing = (from, to) => from.filter((item) => !to.some((other) => other.text === item.text)).map((item) => item.text);
    const ticked = before.filter((item) => !item.checked && after.some((other) => other.text === item.text && other.checked)).map((item) => item.text);
    const added = missing(after, before);
    const removed = missing(before, after);
    return (ticked.length ? `K:${ticked.join('|')}` : '') + (added.length ? `A:${added.join('|')}` : '') + (removed.length ? `R:${removed.join('|')}` : '');
};

const matches = (phrase, actual, wanted) => wanted.split(' || ').some((option) => {
    if (option === 'T') return actual.startsWith('T:') && words(actual.slice(2)) === words(phrase);
    if (option[0] !== actual[0]) return false;
    const [want, got] = [option.slice(2), actual.slice(2)];
    if (option[0] === 'M') {
        const [a, b] = [want.lastIndexOf('@'), got.lastIndexOf('@')];
        return words(want.slice(0, a)) === words(got.slice(0, b)) && want.slice(a).trim() === got.slice(b).trim();
    }
    if (option[0] === 'L') return parts(want.replace(' (bullets)', '')).join('|') === parts(got).join('|');
    if (option[0] === 'T') return words(want) === words(got);
    return parts(want).sort().join('|') === parts(got).sort().join('|');
});

const groups = [];
for (const line of fs.readFileSync(path.join(__dirname, 'fixtures/voicePhrases.txt'), 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('//')) continue;
    if (line.startsWith('##')) {
        groups.push({ name: line.slice(2).trim(), note: line.match(/note=(\w+)/)?.[1] ?? 'empty', now: line.match(/now=(\w+)/)?.[1] ?? 'W', phrases: [] });
    } else groups[groups.length - 1].phrases.push(line.split(' => ').map((part) => part.trim()));
}

for (const [index, group] of groups.entries()) {
    test(`spoken phrases ${index + 1}: ${group.name} (${group.phrases.length})`, () => {
        const content = NOTES[group.note];
        const versions = itemsOf(content).length ? [content, markdownToTiptapHtml(content)] : [content];
        const wrong = [];
        for (const [phrase, wanted] of group.phrases) {
            for (const version of versions) {
                const actual = outcome(phrase, version, new Date(...MOMENTS[group.now]));
                if (!matches(phrase, actual, wanted)) wrong.push(`${phrase}\n    got  ${actual}\n    want ${wanted}`);
            }
        }
        assert.deepEqual(wrong, []);
    });
}
