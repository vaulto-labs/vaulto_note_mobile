/**
 * What a list of things to buy or to do is called, in the languages of the app.
 * Used by the phone's own rules (Find tasks and Ask your notes without a model).
 */
const word = (source: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`, 'iu');

const SHOPPING = word([
    'shopping(?:\\s+list)?', 'grocer(?:y|ies)(?:\\s+list)?', 'to\\s+buy', 'buy',
    'список\\s+покупок', 'покупк[иа]', 'купить', 'докупить', 'продукты', 'закупк[иа]', 'в\\s+магазин',
    'einkauf(?:en|sliste|szettel)?', 'einkäufe', 'zu\\s+kaufen',
    '(?:lista\\s+de\\s+)?(?:la\\s+)?compras?', 'comprar', 'lista\\s+(?:do\\s+mercado|del\\s+(?:super|mercado))',
    '(?:liste\\s+(?:de|des)\\s+)?courses', '(?:à\\s+)?acheter', 'achats',
    '(?:قائمة\\s+)?(?:ال)?(?:تسوق|مشتريات|شراء)',
    '(?:खरीदारी|ख़रीदारी|शॉपिंग)(?:\\s+(?:की\\s+)?(?:सूची|लिस्ट))?', 'खरीदना', 'ख़रीदना',
].join('|'));
const SHOPPING_CJK = /買い物|買うもの|购物|採購|采购|购买清单|要买/u;

const TODO = word([
    'to[\\s-]?dos?(?:\\s+list)?', 'tasks?', 'task\\s+list', 'errands', 'checklist', 'packing(?:\\s+list)?', 'things\\s+to\\s+do',
    '(?:список\\s+)?дел[а]?', 'задачи', 'список\\s+задач', 'сделать', 'чек-?лист', 'взять\\s+с\\s+собой',
    'aufgaben', 'zu\\s+erledigen', 'packliste', 'tareas', 'pendientes', 'por\\s+hacer', 'tarefas', 'a\\s+fazer', 'afazeres',
    'tâches', 'à\\s+faire', '(?:ال)?مهام', 'कार्य', 'काम',
].join('|'));
const TODO_CJK = /やること|タスク|待办|待辦|任务/u;

/** A note's or a list's name that says these are things to buy. */
export const namesShopping = (text: string): boolean => SHOPPING.test(text) || SHOPPING_CJK.test(text);
/** …or things to do. */
export const namesTodo = (text: string): boolean => TODO.test(text) || TODO_CJK.test(text);
