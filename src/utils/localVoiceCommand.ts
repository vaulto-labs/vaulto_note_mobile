/**
 * Plain spoken edits of a note, carried out without any AI: the same for a guest,
 * offline, on iPhone and signed in.
 *
 * - "Добавь сыр" / "Add cheese to the list" puts the item into the note's checklist;
 * - "Убери хлеб" / "Remove the bread" takes a named item out;
 * - "Переименуй заметку в Дача" / "Rename the note to Trip" renames it.
 *
 * Only a phrase that is nothing but such a request is taken. Anything more goes on
 * to the voice agent, or into the note as text: a missed command costs a repeat, a
 * wrong one costs the note.
 */
import { findMentionedChecklistItems, parseChecklistItemsForCommandFallback, normalizeChecklistCommandText, resolvePureChecklistTick, sameWordStem } from './checklistVoiceCommand';
import { capitalizeItem, isGroceryItem, isGroceryWord, isTaskPhrase, PROSE_AFTER_LEAD_REGEX, splitSpokenItems } from './dictationCleanup';
import { isRichHtmlContent, richContentToAgentMarkdown } from './richContent';
import { markdownToTiptapHtml } from './tiptapMarkdownAdapter';

export type LocalListEdit = { content: string; edit: 'add' | 'remove' };

const OPENING = '^(?:(?:ну|а|и|так|вот|ой|ах|слушай|забыла?|пожалуйста|vaulto|please|ok|okay|окей|oh|hey|also|and|so|(?:can|could|would)\\s+you|можешь|можете)[\\s,]+)*';
const LIST_WORD_RU = '(?:(?:список|списка|списке|списку|чек-?\\s?лист\\p{L}*|перечень)(?:\\s+(?:покупок|продуктов|дел|задач|вещей))?|покупки|продукты|дела|задачи)';
const LIST_WORD_EN = '(?:(?:the|my|our|this)\\s+)?(?:(?:shopping|grocery|to-?\\s?do|packing)\\s+)?(?:check)?list';

const ADD_REGEX = new RegExp(
    `${OPENING}(?:добавь(?:те)?|допиши(?:те)?|впиши(?:те)?|внеси(?:те)?|занеси(?:те)?|закинь(?:те)?|add|put)\\s+(?:(?:ещё|еще|также|тоже|туда|сюда|же|мне|нам|also|me|us)\\s+)*`
    + `(?:(?:(?:в|во)\\s+(?:(?:этот|мой|наш)\\s+)?${LIST_WORD_RU}|(?:to|on)\\s+${LIST_WORD_EN})[\\s,:]+)?(?:(?:ещё|еще)\\s+)?((?:новую\\s+|новый\\s+)?(?:пункт|задачу|покупку|an?\\s+item|a\\s+task)(?:\\s+to(?=\\s))?[\\s,:]+)?`,
    'iu',
);
const ADD_TAIL_REGEX = new RegExp(`\\s+(?:(?:в|во|к|ко)\\s+(?:(?:этот|этому|мой|моему|наш|нашему)\\s+)?${LIST_WORD_RU}|(?:to|on|onto|in)\\s+${LIST_WORD_EN}|пожалуйста|please|too|тоже)[.!]*$`, 'iu');
const REMOVE_REGEX = new RegExp(`${OPENING}(?:убери(?:те)?|удали(?:те)?|сотри(?:те)?|remove|delete|take)\\s+`, 'iu');

/** Asks for writing, formatting or a part of the note: the agent's work, not an item. */
const NOT_AN_ITEM_REGEX = /(?<![\p{L}])(?:текст\p{L}*|абзац\p{L}*|заголов\p{L}*|тег\p{L}*|эмодзи|вывод\p{L}*|итог\p{L}*|резюме|раздел\p{L}*|цвет\p{L}*|дат[уы]|врем\p{L}*|описани\p{L}*|пример\p{L}*|иде[ияю]\p{L}*|шаг\p{L}*|пункт\p{L}*|приоритет\p{L}*|слов[оа]|строк\p{L}*|картинк\p{L}*|фото|рисун\p{L}*|тепл\p{L}*|что|чтобы|если|когда|потом|summary|paragraphs?|titles?|headings?|tags?|emojis?|sections?|colou?rs?|dates?|times?|details?|examples?|ideas?|steps?|priorit\p{L}*|words?|lines?|text|photos?|pictures?|more|some more|that|if|when|then|everything|all|it|them|not?|не)(?![\p{L}])/iu;
/** "Add garlic and cook for two minutes", "Put away the laundry": a recipe, a chore, a turn of speech. */
const DOING_REGEX = /(?<![\p{L}])(?:(?:and|then)\s+(?:cook|stir|mix|fry|bake|boil|simmer|heat|let|leave|serve|season|chop)|(?:и|а затем|затем)\s+(?:обжарь|пожарь|перемешай|вари|туши|жарь|запекай|готовь|оставь|помешивай|залей|посоли|нарежь|поставь|выпекай|взбей|подавай)\p{L}*)(?![\p{L}])/iu;
/** "Добавь соль в суп", "Add salt to the soup": cooking, not the list. */
const DESTINATION_REGEX = /\s(?:в|во|на|к|ко|to|into|onto|in|on)\s/iu;

/**
 * Where a checklist in the editor's HTML ends (before its closing tag), or -1: the one
 * under the heading asked for, otherwise the last.
 */
const taskListEnd = (html: string, heading?: RegExp): number => {
    const open: boolean[] = [];
    let end = -1;
    let wanted = -1;
    let from = 0; // After the previous list.
    let title = '';
    for (const match of html.matchAll(/<(\/?)(ul|ol)\b([^>]*)>/gi)) {
        if (!match[1]) {
            if (open.length === 0) {
                const before = html.slice(from, match.index).match(/<(?:p|h[1-6])\b[^>]*>(?:(?!<\/(?:p|h[1-6])>)[\s\S])*/gi) ?? [];
                title = before.map((block) => block.replace(/<[^>]*>/g, ' ').trim()).filter(Boolean).pop() ?? '';
            }
            open.push(/data-type=["']taskList["']/i.test(match[3]));
        } else if (open.length > 0) {
            const task = open.pop();
            if (open.length === 0) from = (match.index ?? 0) + match[0].length;
            if (task && open.length === 0) {
                end = match.index ?? end;
                if (heading?.test(title)) wanted = end;
            }
        }
    }
    return wanted >= 0 ? wanted : end;
};

/** "в список покупок" means the list under "Покупки", "в дела" the one under "Дела". */
const LIST_KINDS: [RegExp, RegExp][] = [
    [/покуп|продукт|shopping|grocer/iu, /покуп|продукт|магазин|купить|shopping|grocer/iu],
    [/(?<!\p{L})дел(?:а|)(?!\p{L})|задач|to-?\s?do/iu, /(?<!\p{L})дела?(?!\p{L})|задач|сделать|to-?\s?do|tasks?/iu],
    [/вещей|packing/iu, /вещ|собрать|pack/iu],
];

const addToChecklist = (content: string, items: string[], listName: string): string | null => {
    const heading = LIST_KINDS.find(([said]) => said.test(listName))?.[1];
    const lines = items.map((item) => `- [ ] ${capitalizeItem(item)}`);
    if (!isRichHtmlContent(content)) {
        const all = content.split('\n');
        let last = -1;
        let wanted = -1;
        let title = '';
        all.forEach((line, index) => {
            if (/^\s*[-*]\s*\[[ xX]?\]/.test(line)) {
                last = index;
                if (heading?.test(title)) wanted = index;
            } else if (line.trim()) title = line;
        });
        if (wanted >= 0) last = wanted;
        if (last < 0) return null;
        return [...all.slice(0, last + 1), ...lines, ...all.slice(last + 1)].join('\n');
    }
    const at = taskListEnd(content, heading);
    const html = markdownToTiptapHtml(lines.join('\n'));
    const inner = html.match(/<ul\b[^>]*>([\s\S]*)<\/ul>/i)?.[1];
    return at < 0 || !inner ? null : content.slice(0, at) + inner + content.slice(at);
};

/** "Добавь, пожалуйста, сыр" is "Добавь сыр". */
const withoutPlease = (transcript: string): string => (transcript || '')
    .replace(/[\s,]*(?<!\p{L})(?:пожалуйста|please)(?!\p{L}),?/giu, ' ').replace(/\s+([.!?])/g, '$1').trim()
    .replace(/^(?:(?:э+(?:-э+)*|эм+|u+m+|u+h+)[\s,.…]+)+/iu, '');

const resolveAdd = (content: string, transcript: string): LocalListEdit | null => {
    const lead = transcript.match(ADD_REGEX);
    const existing = parseChecklistItemsForCommandFallback(content);
    if (!lead || existing.length === 0) return null;
    // "Добавь задачу записаться к врачу": the words after it are the item, whole.
    let rest = transcript.slice(lead[0].length).trim();
    const single = /(?:пункт|задачу|item|task)/iu.test(lead[1] ?? '') || /^\p{L}{2,}(?:ать|ять|еть|ить|оть|уть|ыть|ти|чь)(?:ся)?\s/iu.test(rest);
    let tail: RegExpMatchArray | null = null;
    let listName = lead[0];
    for (let found = rest.match(ADD_TAIL_REGEX); found; found = rest.match(ADD_TAIL_REGEX)) {
        tail = found;
        listName += found[0];
        rest = rest.slice(0, found.index).trim();
    }
    const named = /(?:список|чек-?\s?лист|перечень|покупки|продукты|дела|задачи|list)/iu.test(listName);
    // "Put" is an ordinary verb: only "put … on the list" is about the list.
    if (/(?:^|\s)put\s/iu.test(lead[0]) && !named) return null;
    if (DOING_REGEX.test(rest)) return null;
    rest = rest.replace(/[.!…]+$/u, '').replace(/(?:[\s,.]+(?:and|и))?[\s,.]+(?:спасибо(?:\s+большое)?|ну\s+и\s+вс[её]|и\s+вс[её]|вот|на\s+этом\s+вс[её]|thanks|thank\s+you|that['’]?s\s+(?:it|all))$/iu, '');
    if (!rest || /[.!?:]\s/u.test(rest) || /\?$/u.test(rest) || (!single && NOT_AN_ITEM_REGEX.test(rest))) return null;
    if (!named && !tail && !single && DESTINATION_REGEX.test(` ${rest} `)) return null;
    const items = single && !rest.includes(',') ? [rest] : splitSpokenItems(rest);
    if (items.length === 0 || items.length > 15) return null;
    // "Добавь батарейки, старые сели", "Add lemons, they're for the tea": a remark is no item.
    if (items.some((item) => PROSE_AFTER_LEAD_REGEX.test(item) || /^(?:как|потому|так|а|но|because|since|so)\s/iu.test(item)
        || (/\s/u.test(item) && !isTaskPhrase(item) && /\p{L}{2,}(?:ли|ла|ло|лся|лась|лось|лись|ется|ится|утся|атся)$/iu.test(item) && !item.split(/\s+/).some(isGroceryWord)))) return null;
    if (items.some((item) => (item.match(/[\p{L}\p{N}]+/gu) ?? []).length > (single ? 8 : 5))) return null;
    const waiting = new Set(existing.filter((item) => !item.checked).map((item) => item.text));
    const fresh = items.filter((item) => !waiting.has(normalizeChecklistCommandText(item)));
    const next = fresh.length > 0 ? addToChecklist(content, fresh, listName) : null;
    return next === null ? null : { content: next, edit: 'add' };
};

/** Words a removal may have besides the items' names. */
const REMOVE_FILLER = new Set([
    'и', 'а', 'из', 'со', 'с', 'этот', 'эту', 'пункт', 'пункты', 'список', 'списка', 'списке', 'чек', 'лист', 'листа', 'чеклиста',
    'покупок', 'продуктов', 'дел', 'пожалуйста', 'про', 'задачу', 'об', 'о', 'about', 'task', 'ещё', 'еще', 'тоже',
    'and', 'the', 'from', 'off', 'of', 'item', 'items', 'list', 'checklist', 'shopping', 'grocery', 'my', 'our', 'please', 'also', 'too',
]);

/** "Молоко больше не нужно", "We don't need olive oil anymore". */
const NOT_NEEDED_REGEXES = [
    /^(.{2,60}?)\s+(?:(?:нам|мне|уже|больше)\s+)*не\s+(?:нужн[оаы]|нужен|надо)$/iu,
    /^(?:(?:нам|мне|уже|больше)\s+)*не\s+(?:нужн[оаы]|нужен|надо)\s+(.{2,60})$/iu,
    /^(?:(?:we|i)\s+)?(?:don['’]?t|do\s+not)\s+need\s+(?:the\s+|any\s+)?(.{2,60}?)(?:\s+any\s?more)?$/iu,
];

const ORDINALS = ['перв\\p{L}+|first', 'втор\\p{L}+|second', 'трет\\p{L}+|third', 'четв[её]рт\\p{L}+|fourth', 'пят\\p{L}+|fifth'];

/** "Удали последний пункт", "Delete the first item", "Удали отмеченные": items named by their place or state. */
const resolveRemoveByPlace = (content: string, transcript: string): LocalListEdit | null => {
    const lead = transcript.match(REMOVE_REGEX);
    if (!lead) return null;
    const rest = transcript.slice(lead[0].length).replace(/[.!…]+$/u, '').trim();
    const all = parseChecklistItemsForCommandFallback(content);
    const place = rest.match(/^(?:the\s+)?(\p{L}+)\s+(?:пункт|item)$/iu)?.[1];
    let texts: string[] = [];
    if (/^(?:все\s+)?(?:отмеченн|выполненн|купленн|сделанн|зач[её]ркнут)\p{L}*(?:\s+(?:пункты|задачи|товары))?$/iu.test(rest)
        || /^вс[её][\s,]+что\s+(?:я\s+|мы\s+)?(?:уже\s+)?(?:есть|(?:отме[тч]|выполн|купл|купил|сдела|взял|зач[её]рк)\p{L}*)(?:\s+(?:уже|есть))?$/iu.test(rest)
        || /^everything\s+(?:that['’]?s\s+|that\s+is\s+|(?:that\s+)?(?:i|we)(?:['’]?ve)?\s+)?(?:already\s+)?(?:checked|done|bought|ticked|got|crossed)(?:\s+off)?$/iu.test(rest)
        || /^(?:all\s+)?(?:the\s+)?(?:checked|completed|done|ticked|finished)(?:\s+(?:items|tasks|ones))?$/iu.test(rest)) {
        texts = all.filter((item) => item.checked).map((item) => item.text);
        // The same words waiting elsewhere in the note would go with them.
        if (all.some((item) => !item.checked && texts.includes(item.text))) return null;
    } else if (place) {
        const index = /^(?:последн\p{L}+|last)$/iu.test(place) ? all.length - 1 : ORDINALS.findIndex((form) => new RegExp(`^(?:${form})$`, 'iu').test(place));
        const item = all[index];
        if (item && all.filter((other) => other.text === item.text).length === 1) texts = [item.text];
    }
    return texts.length > 0 ? removeItems(content, new Set(texts)) : null;
};

const REPLACE_REGEXES = [
    new RegExp(`${OPENING}(?:замени(?:те)?|поменяй(?:те)?|исправь(?:те)?)\\s+(.{2,60}?)\\s+на\\s+(.{2,60})$`, 'iu'),
    new RegExp(`${OPENING}(?:change|swap)\\s+(?:the\\s+)?(.{2,60}?)\\s+(?:to|for|with)\\s+(.{2,60})$`, 'iu'),
    new RegExp(`${OPENING}replace\\s+(?:the\\s+)?(.{2,60}?)\\s+with\\s+(.{2,60})$`, 'iu'),
];

const AMOUNT_SAID_REGEX = /\d|(?<!\p{L})(?:пол(?:кило\p{L}*|литра)?|один|одн[ау]|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|сто|one|two|three|four|five|six|seven|eight|nine|ten|dozen|half)(?!\p{L})/iu;

/**
 * An item with only the words named changed: "Позвонить врачу — чт, 31 дек., 09:00" keeps its verb and
 * its time, "Молоко 2 литра" its amount. Null when it is not plain what goes where.
 */
const swapWords = (item: string, named: string, next: string): string | null => {
    const title = item.slice(0, item.match(/\s[—–]\s/u)?.index ?? item.length);
    const said = normalizeChecklistCommandText(named).match(/[\p{L}\p{N}]+/gu) ?? [];
    const words = [...title.matchAll(/[\p{L}\p{N}]+/gu)];
    const hits = words.flatMap((word, index) => (said.some((other) => sameWordStem(normalizeChecklistCommandText(word[0]), other)) ? [index] : []));
    if (hits.length === 0 || hits[hits.length - 1] - hits[0] + 1 !== hits.length) return null;
    const [first, last] = [words[hits[0]], words[hits[hits.length - 1]]];
    const before = title.slice(0, first.index);
    const after = item.slice((last.index ?? 0) + last[0].length);
    // "Яйца 10 шт" and "на 20 яиц": two amounts, one of them wrong.
    if (AMOUNT_SAID_REGEX.test(next) && AMOUNT_SAID_REGEX.test(`${before} ${title.slice((last.index ?? 0) + last[0].length)}`)) return null;
    return `${before}${hits[0] === 0 ? capitalizeItem(next) : next}${after}`;
};

/** "Замени сыр на творог": the words named in the one item that has them become the new ones. */
const resolveReplace = (content: string, transcript: string): LocalListEdit | null => {
    const said = transcript.replace(/[.!…]+$/u, '');
    for (const regex of REPLACE_REGEXES) {
        const match = said.match(regex);
        if (!match) continue;
        const { items, residualWords } = findMentionedChecklistItems(content, match[1]);
        const same = parseChecklistItemsForCommandFallback(content).filter((item) => item.text === items[0]?.text).length;
        if (items.length !== 1 || same !== 1 || residualWords.length > 0 || /[,.?!<>&]/u.test(match[2]) || (match[2].match(/\p{L}+/gu) ?? []).length > 5) return null;
        const wanted = items[0].text;
        const next = match[2].trim();
        let done = false;
        const swap = (text: string): string => {
            const swapped = swapWords(text, match[1], next);
            done = done || swapped !== null;
            return swapped ?? text;
        };
        const isItem = (line: string): boolean => parseChecklistItemsForCommandFallback(line)[0]?.text === wanted;
        if (!isRichHtmlContent(content)) {
            const lines = content.split('\n').map((line) => (isItem(line) ? line.replace(/^(.*?\[[^\]]*\]\s*)(.*)$/u, (_line, box: string, text: string) => `${box}${swap(text)}`) : line));
            return done ? { content: lines.join('\n'), edit: 'add' } : null;
        }
        const changed = content.replace(/<li\b(?=[^>]*data-type=(["'])taskItem\1)[^>]*>(?:(?!<(?:ul|ol|li)\b)[\s\S])*?(?:<\/li>|(?=<(?:ul|ol)\b))/gi, (block) => (
            isItem(block.endsWith('</li>') ? block : `${block}</li>`)
                ? block.replace(/(<p\b[^>]*>)([\s\S]*?)(<\/p>)/i, (_block, open: string, text: string, close: string) => (
                    `${open}${text.replace(/(^|>)([^<]+)/gu, (_text, edge: string, words: string) => `${edge}${done ? words : swap(words)}`)}${close}`))
                : block));
        return done ? { content: changed, edit: 'add' } : null;
    }
    return null;
};

const resolveRemove = (content: string, transcript: string): LocalListEdit | null => {
    const plain = transcript.replace(/[.!…]+$/u, '');
    const notNeeded = NOT_NEEDED_REGEXES.map((regex) => plain.match(regex)?.[1]).find(Boolean);
    if (notNeeded) {
        const { items, residualWords } = findMentionedChecklistItems(content, notNeeded);
        return items.length > 0 && residualWords.every((word) => /^(?:и|в|на|для|and|the)$/.test(word)) ? removeItems(content, new Set(items.map((item) => item.text))) : null;
    }
    const lead = transcript.match(REMOVE_REGEX);
    if (!lead) return null;
    const rest = transcript.slice(lead[0].length);
    if (/^take\s/iu.test(lead[0].trim() + ' ') && !/\boff\b/iu.test(rest)) return null;
    const { items, residualWords } = findMentionedChecklistItems(content, rest, { includeChecked: true });
    // "Убери оплатить интернет": the item's own words, its verb too.
    const own = new Set(items.flatMap((item) => item.text.match(/[\p{L}\p{N}]+/gu) ?? []));
    if (items.length === 0 || residualWords.some((word) => !REMOVE_FILLER.has(word) && !own.has(word))) return null;
    return removeItems(content, new Set(items.map((item) => item.text)));
};

const removeItems = (content: string, names: Set<string>): LocalListEdit | null => {
    const named = (line: string): boolean =>
        parseChecklistItemsForCommandFallback(line).some((item) => names.has(item.text));
    if (!isRichHtmlContent(content)) {
        const lines = content.split('\n');
        const indent = (line: string): number => line.match(/^\s*/)?.[0].length ?? 0;
        // Steps under an item are not left hanging without it.
        if (lines.some((line, index) => named(line) && lines[index + 1]?.trim() && indent(lines[index + 1]) > indent(line))) return null;
        const next = lines.filter((line) => !named(line)).join('\n');
        return next === content ? null : { content: next, edit: 'remove' };
    }
    let nested = false;
    // One item without those nested under it; one that has them ends where they start.
    const next = content.replace(/<li\b(?=[^>]*data-type=(["'])taskItem\1)[^>]*>(?:(?!<(?:ul|ol|li)\b)[\s\S])*?(?:<\/li>|(?=<(?:ul|ol)\b))/gi, (block) => {
        if (!names.has(parseChecklistItemsForCommandFallback(richContentToAgentMarkdown(block.endsWith('</li>') ? block : `${block}</li>`))[0]?.text ?? '')) return block;
        // Steps under an item go with it only when the person says so.
        if (!block.endsWith('</li>')) nested = true;
        return '';
    }).replace(/<ul\b[^>]*data-type=["']taskList["'][^>]*>\s*<\/ul>/gi, '');
    return nested || next === content ? null : { content: next, edit: 'remove' };
};

/** The note with the items a spoken request adds or removes, or null when it is not such a request. */
const resolveOne = (content: string, transcript: string): LocalListEdit | null => {
    const said = withoutPlease(transcript);
    if (!content || !said || said.length > 300) return null;
    // "Ещё купить свечи и спички", "We also need onions", said into a list.
    const more = said.replace(/^(?:(?:и|ну|надо|нужно|нам|мне)\s+)*ещ[её]\s+(?:(?:надо|нужно)\s+)?купить\s+|^(?:(?:and|oh)\s+)?(?:we|i)\s+also\s+need\s+(?:to\s+(?:buy|get)\s+)?(?!to\s)/iu, 'add ');
    return resolveAdd(content, more) ?? resolveReplace(content, said) ?? resolveRemoveByPlace(content, said) ?? resolveRemove(content, said);
};

/** A command's opening verb: what follows "и" or a comma is then a command of its own. */
const NEXT_COMMAND_REGEX = /(?:[,.;]\s*(?:(?:и|а|потом|затем|and|then)\s+)*|\s+(?:и|а|потом|затем|and|then)\s+(?:(?:потом|затем|then|also|ещ[её])\s+)?)(?=(?:добавь|допиши|впиши|внеси|убери|удали|вычеркни|зачеркни|сотри|отметь|замени|купил|взял|add|remove|delete|cross|check|tick|replace|bought|got)(?:те|а|и)?\s)/giu;

/**
 * "Убери хлеб и добавь помидоры", "Купил молоко, добавь сыр": each part on what
 * the one before left. All of them or none: half a request done is worse than
 * the words left as said.
 */
const resolveSeveral = (content: string, transcript: string): LocalListEdit | null => {
    const parts = (transcript || '').split(NEXT_COMMAND_REGEX).map((part) => part.trim()).filter(Boolean);
    if (parts.length < 2 || parts.length > 6) return null;
    let next = content;
    let edit: LocalListEdit | null = null;
    for (const part of parts) {
        const ticked = resolvePureChecklistTick(next, part);
        edit = ticked !== null ? { content: ticked, edit: 'add' } : resolveOne(next, part);
        if (!edit) return null;
        next = edit.content;
    }
    return edit;
};

/** Whether the note ends with its checklist: what is said next continues it. */
const endsWithChecklist = (content: string): boolean => (isRichHtmlContent(content)
    ? /<li\b[^>]*data-type=(["'])taskItem\1(?:(?!<\/ul>)[\s\S])*<\/ul>(?:\s|<p[^>]*>(?:\s|<br[^>]*>)*<\/p>)*$/i.test(content)
    : /(?:^|\n)\s*[-*]\s*\[[ xX]?\][^\n]*\s*$/.test(content));

/**
 * "А ещё курицу и два кило картошки", "Bananas and pasta", said into a list with
 * no "add": more of the same list. Without "ещё" only things sold as groceries.
 */
const resolveMore = (content: string, transcript: string): LocalListEdit | null => {
    if (!endsWithChecklist(content)) return null;
    const said = transcript.replace(/[.!…]+$/u, '').trim();
    const lead = said.match(/^(?:(?:и|а|ну|and|oh)[\s,]+)*(?:ещ[её]|also|plus|плюс)[\s,]+/iu);
    const rest = lead ? said.slice(lead[0].length) : said;
    if (!rest || /[.!?:]/u.test(rest)) return null;
    const items = splitSpokenItems(rest);
    if (items.length === 0 || items.length > 15 || (!lead && items.length < 2)) return null;
    if (!items.every(isGroceryItem)) return null;
    return resolveOne(content, `add ${rest}`);
};

/** What a request about the note's checklist leaves, or null when it is not one the rules know. */
export const resolveLocalListEdit = (content: string, transcript: string): LocalListEdit | null =>
    resolveSeveral(content, transcript) ?? resolveOne(content, transcript) ?? resolveMore(content, transcript);

/** The note is named and the words can only be a request. */
const RENAME_REGEXES = [
    new RegExp(`${OPENING}пусть\\s+(?:эта\\s+)?заметка\\s+(?:будет\\s+)?называется[\\s:–—-]+(.+)$`, 'iu'),
    new RegExp(`${OPENING}(?:измени(?:те)?|поменяй(?:те)?|смени(?:те)?)\\s+(?:название|заголовок|имя)\\s+(?:этой\\s+)?(?:заметки|записи)\\s+на\\s+(.+)$`, 'iu'),
    new RegExp(`${OPENING}change\\s+(?:the\\s+)?(?:title|name)\\s+of\\s+(?:the|this)\\s+note\\s+to\\s+(.+)$`, 'iu'),
    new RegExp(`${OPENING}переименуй(?:те)?(?:\\s+(?:эту\\s+)?(?:заметку|запись|её|ее|это))?\\s+(?:в|на|как)\\s+(.+)$`, 'iu'),
    new RegExp(`${OPENING}назови(?:те)?\\s+(?:эту\\s+)?(?:заметку|запись)\\s+(?:как\\s+)?(.+)$`, 'iu'),
    new RegExp(`${OPENING}rename\\s+(?:it|(?:(?:this|the|my)\\s+)?note|this)?\\s*(?:to|as)\\s+(.+)$`, 'iu'),
    new RegExp(`${OPENING}(?:call|name|title)\\s+(?:this|my)\\s+note\\s+(.+)$`, 'iu'),
];
/** The same words also open a sentence ("Название заметки мне не нравится"): only before a plain name. */
const MAYBE_RENAME_REGEXES = [
    new RegExp(`${OPENING}(?:(?:эта\\s+)?заметка\\s+(?:будет\\s+)?называется|название\\s+(?:этой\\s+)?заметки)[\\s:–—-]+(.+)$`, 'iu'),
    new RegExp(`${OPENING}(?:измени(?:те)?|поменяй(?:те)?|смени(?:те)?)\\s+(?:название|заголовок)\\s+на\\s+(?!\\p{L}+(?<!и)е(?!\\p{L}))(.+)$`, 'iu'),
    new RegExp(`${OPENING}change\\s+(?:the\\s+)?title\\s+to\\s+(.+)$`, 'iu'),
    new RegExp(`${OPENING}назови(?:те)?\\s+это\\s+(?!\\p{L}+(?:ю|[оеё]м|[оеё]й|[ая]ми)(?!\\p{L}))(.+)$`, 'iu'),
    new RegExp(`${OPENING}(?:name|title)\\s+the\\s+note\\s+(.+)$`, 'iu'),
];
/** "как хочешь", "на другое", "to something else", "a love letter": no name was given. */
const NO_NAME_REGEX = /^(?:как|друг(?:ое|ой|ую)|нов(?:ое|ый|ую)|так|а|an?|something|anything|whatever|you|i|he|she|we|they)(?!\p{L})|(?<!\p{L})(?:хочешь|хотите|угодно|(?:что|как)[\s-]*(?:то|нибудь)|whatever|else)(?!\p{L})/iu;
/** Said about the name, not the name: "мне не нравится", "устарело". */
const ABOUT_NAME_REGEX = /(?<!\p{L})(?:не|мне|меня|нам|нас|тебе|ему|ей|им|так|слишком|очень|уже|лучше|надо|нужно|пока|странно|плох\p{L}*|хорош\p{L}*|\p{L}{2,}(?:ется|ится|ает|яет|ует|ало|ило|ело|лось))(?!\p{L})/iu;

/** "… и добавь молоко": the name ends where the next request begins, and this is not only a rename. */
const REQUEST_AFTER_NAME_REGEX = /(?:^|[\s,])(?:и|а|потом|and|then)\s+(?:добавь|допиши|впиши|удали|убери|вычеркни|зачеркни|отметь|напомни|сделай|создай|запиши|переведи|исправь|сократи|add|remove|delete|cross|tick|check|mark|remind|make|create|write|translate|fix|shorten)(?:те)?(?!\p{L})/iu;

/** The new title a request to rename the note gives, or null. */
export const resolveLocalRename = (transcript: string): string | null => {
    const said = withoutPlease(transcript).replace(/[.!…]+$/u, '');
    if (!said || /[.!?]\s/u.test(said)) return null;
    for (const regex of [...RENAME_REGEXES, ...MAYBE_RENAME_REGEXES]) {
        const named = said.match(regex)?.[1];
        if (!named) continue;
        const quoted = /^["'«“][^"'»”]+["'»”]$/u.test(named.trim());
        const name = named.replace(/^[\s"'«“”:,-]+|[\s"'»“”]+$/gu, '');
        if (!name || REQUEST_AFTER_NAME_REGEX.test(name)) return null;
        // "Rename it to something else, my boss wrote": told, not asked. In doubt the words stay in the note.
        if (!quoted && (/[,;]/u.test(name) || NO_NAME_REGEX.test(name))) return null;
        if (!quoted && MAYBE_RENAME_REGEXES.includes(regex) && (PROSE_AFTER_LEAD_REGEX.test(name) || ABOUT_NAME_REGEX.test(name))) return null;
        return (name.match(/[\p{L}\p{N}]+/gu) ?? []).length <= 8 && name.length <= 80 ? capitalizeItem(name) : null;
    }
    return null;
};
