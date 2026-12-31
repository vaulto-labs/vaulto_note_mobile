// "Find tasks" without a model: the phone's own rules (src/utils/plainTasks.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const { textAiApp } = require('./textAiApp.cjs');

const { findPlainTasks } = textAiApp().load('utils/plainTasks.ts');
const now = new Date(2026, 11, 30, 15, 0);
const found = (text) => findPlainTasks(text, now).map(({ title, date, time }) => [title, date, time].filter(Boolean).join(' '));

const cases = {
  'Shopping list: milk, bread': ['Milk', 'Bread'],
  'Call mom tomorrow at 10:00': ['Call mom 2026-12-31 10:00'],
  'Список покупок: молоко, хлеб\nПозвонить маме завтра в 10:00': ['Молоко', 'Хлеб', 'Позвонить маме 2026-12-31 10:00'],
  'Einkaufsliste: Milch, Brot': ['Milch', 'Brot'],
  'Lista de la compra: leche, pan y huevos': ['Leche', 'Pan', 'Huevos'],
  'Liste de courses : lait, pain': ['Lait', 'Pain'],
  'Lista de compras: leite, pão': ['Leite', 'Pão'],
  '買い物リスト：牛乳、パン': ['牛乳', 'パン'],
  '购物清单：牛奶，面包': ['牛奶', '面包'],
  'قائمة التسوق: حليب، خبز': ['حليب', 'خبز'],
  '- [ ] Buy paint\n- [x] Buy brush\n- [ ] Call Anna — Fri, Jan 1, 10:00': ['Buy paint', 'Call Anna 2027-01-01 10:00'],
  '## Shopping\n- milk\n- 2 kg apples\n\nThe weather was nice.': ['Milk', '2 kg apples'],
  'Вчера позвонил маме. Надо оплатить интернет до пятницы. Не звонить Ивану.': ['Оплатить интернет до пятницы'],
  'We had a meeting on Friday. Dentist on Friday at 3 pm.': ['Dentist 2027-01-01 15:00'],
  'TODO: rewrite the intro': ['Rewrite the intro'],
  'Remind me to buy milk': ['Buy milk'],
};
for (const [text, tasks] of Object.entries(cases)) {
  test(JSON.stringify(text), () => assert.deepEqual(found(text), tasks));
}

test('prose gives nothing: the AI is offered then', () => {
  for (const text of [
    '', 'I need you to understand that life is good.', 'We need patience.', 'Buy or rent? The essay is about the needs of people.',
    'Мне нужно было подумать об этом. Надо сказать, фильм хороший.', 'Завтра будет дождь и мы поедем на дачу.',
    'Meine Gedanken: leben, lieben, lachen', 'Working on my tasks today was hard, tiring, dull', 'What do I need to buy?',
    'Если будет время, позвонить Оле.', '```\nbuy milk\n```',
  ]) assert.deepEqual(found(text), [], text);
});

test('the same task once, fifteen at most, each with the words it came from', () => {
  const many = Array.from({ length: 30 }, (_, index) => `- [ ] Task number ${index % 20}`).join('\n');
  assert.equal(findPlainTasks(many, now).length, 15);
  const [task] = findPlainTasks('We talked. Call mom tomorrow at 10:00.', now);
  assert.equal(task.quote, 'Call mom tomorrow at 10:00.');
  assert.ok(findPlainTasks(`![drawing](data:${'A'.repeat(100000)})\nBuy milk`, now).length === 1);
});
