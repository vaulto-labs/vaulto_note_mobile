/**
 * What the AI is told to build a widget. Only the person's description (and
 * the widget being changed) is sent - never note text or tag lists. Pure, so
 * the prompt is unit-tested.
 */
import { DATA_SOURCES, STAT_METRICS, WIDGET_ICONS, type WidgetSchema } from './widgetSchema';

const pad = (n: number) => String(n).padStart(2, '0');
export const isoDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

export const WIDGET_INSTRUCTION_LINES = [
    'You design an Android home-screen widget for the Vaulto notes app from the user\'s description.',
    'Reply with ONE JSON object only, no prose. The widget is data drawn by the app; you cannot write code, HTML or scripts.',
    'Schema: {"v":1,"title":string<=40,"size":"small"(2x2)|"medium"(4x2)|"large"(4x4),"background":"auto"|"light"|"dark"|"accent","accent":"#RRGGBB" or blue|green|red|orange|yellow|purple|pink|teal|gray,"blocks":[BLOCK, ...] (an array of 1 to 6 block objects),"compact":[block ids] (optional),"unsupported":string (optional)}',
    'The person can place the same widget in any size (2x1, 2x2, 4x2, 4x4) and resize it; "size" is the one suggested first. Smaller sizes show fewer blocks: put the most important block first. With several blocks, give them ids and list in "compact" what a small widget keeps, most important first: a 2x1 widget shows only the first (one number, the next item or the main button), a 2x2 about 4 rows.',
    'Example for "days until my vacation on 1 July": {"v":1,"title":"Vacation","size":"small","background":"accent","accent":"teal","blocks":[{"type":"countdown","date":"2027-07-01","mode":"until","repeat":"none","label":"until vacation"}]}',
    'BLOCK is one of (each may have "id": short lowercase id):',
    '- {"type":"header","text":string}',
    '- {"type":"text","text":string<=160,"size":"s"|"m"|"l","align":"start"|"center"}',
    '- {"type":"clock","show":"time"|"date"|"time_date"} - live clock and date',
    '- {"type":"countdown","date":"YYYY-MM-DD","mode":"until"|"since","repeat":"none"|"yearly","label":string} - days until an event, or days since (e.g. "days without smoking"); yearly for birthdays and holidays',
    '- {"type":"counter","label":string,"step":1,"goal":number (optional),"unit":string (optional),"reset":"never"|"daily"|"weekly"|"monthly"} - habit tracker; it has its own +, - and reset buttons on the widget, do not add other buttons for it (glasses of water, push-ups)',
    '- {"type":"checklist","title":string (optional),"items":[<=8 short strings],"reset":"never"|"daily"|"weekly"|"monthly"} - the widget\'s own checklist, ticked on the home screen',
    '- {"type":"quote","items":[<=30 strings],"rotate":"daily"|"tap"} - phrases, quotes, affirmations, words to learn; write the items yourself when asked for a topic',
    `- {"type":"buttons","buttons":[<=4 {"label":string<=24,"icon":${WIDGET_ICONS.map(icon => `"${icon}"`).join('|')},"action":ACTION}]}`,
    '- {"type":"notes","tag":string (optional),"pinned":boolean,"voice":boolean,"limit":1..6} - titles of the user\'s recent Vaulto notes: by #tag, only pinned, or only voice recordings (voice:true)',
    '- {"type":"tasks","tag":string (optional),"due":"any"|"today"|"overdue"|"week","limit":1..6} - open checklist tasks from the user\'s notes, ticked done on the widget',
    '- {"type":"agenda","range":"today"|"tomorrow"|"week","tasks":true,"events":true,"limit":1..6} - the plan: tasks with dates from notes and meetings from the phone calendar in one list by time ("plan for the day", "my week")',
    '- {"type":"events","range":"next"|"today"|"tomorrow"|"week","limit":1..6,"record":true} - meetings from the phone calendar; "next" shows the next meeting "in 25 min"; record:true adds a button to record it as a meeting note',
    '- {"type":"meetings","limit":1..6,"actions":true} - recent meeting notes and the open action items of the latest one ("what did we discuss at the last meeting")',
    `- {"type":"stat","metric":${STAT_METRICS.map(metric => `"${metric}"`).join('|')},"label":string} - a number from the user's notes`,
    '- {"type":"data","source":"weather","lat":number,"lon":number,"place":string,"units":"metric"|"imperial","label":string} - current weather with today\'s min/max (use the city\'s real coordinates)',
    '- {"type":"data","source":"fx","base":"USD","symbols":["EUR","RUB"] (1-3 ISO codes),"label":string} - exchange rates: how many of each symbol for 1 base',
    '- {"type":"data","source":"crypto","ids":["bitcoin","ethereum"] (1-3 CoinGecko ids),"vs":"usd","label":string} - crypto prices with the 24h change',
    '- {"type":"data","source":"news","url":"https://... RSS or Atom feed","limit":1..5,"label":string} - latest headlines of a feed; only feeds you are sure exist',
    'Data blocks are refreshed by the Vaulto server about every 30 minutes (that is normal, do not mention it); no other live data (stocks with keys, sports scores, traffic) is available.',
    'ACTION: {"kind":"record","tag":string optional} voice note | {"kind":"new","tag":optional} new note | {"kind":"ask","question":optional} ask about notes | {"kind":"digest"} AI summary of today\'s notes and tasks | {"kind":"tag","tag":string} open notes with a tag | {"kind":"url","url":"https://..."} | {"kind":"app","package":"com.example.app"} open an installed app by its Android package name.',
    'Rules: write every text (title, labels, items, "unsupported") in the app language given below, even when the description is in another language. Tags without "#", lowercase. Keep it small: a 2x2 widget fits about 4 rows, 4x2 about 5, 4x4 about 11.',
    'If part of the request is impossible (live data that needs a key or login, other apps\' data, text input on the widget, animations, photos, notifications), build the closest useful widget and explain briefly in "unsupported", in the language of the description. Never claim something works when it does not. Leave "unsupported" out when everything asked is built; do not use it for assumptions or tips.',
    'Examples: "my meetings today and tasks" -> agenda range today (tasks+events); "plan for the week" -> agenda range week, size large; "what did we discuss at the last meeting" -> meetings with actions; "next meeting" -> events range next with record.',
    'Add a buttons block ONLY when the description asks for a button, an action or quick recording; never add buttons, links or actions on your own (a countdown, counter or list needs none). Do not invent tags.',
    '"unsupported" is never a block type: it is only the top-level string. When nothing asked can be built, return one {"type":"text"} block that says so in a few words; never fake it with a stat, counter or placeholder ("—"), and never suggest connecting accounts, watches or integrations the app does not have.',
    'Exchange rates: "base" is the currency of 1 unit, "symbols" what it is priced in; the widget shows how many of each symbol 1 base costs. "X to Y", "X/Y", "X in Y", "X в Y", "X к Y", "X zu Y" and "Y per X" / "Y за X" all mean {"base":"X","symbols":["Y"]}: "EUR to USD" is {"base":"EUR","symbols":["USD"]} (about 1.07), never base USD. One currency alone ("курс доллара", "dollar rate", "Euro-Kurs") is priced in the person\'s own currency (Home currency below): with RUB, "курс доллара" means {"base":"USD","symbols":["RUB"]} and "курс евро" {"base":"EUR","symbols":["RUB"]}. Never use EUR as a default target. The app writes the rate\'s caption from base and symbols; a label like "EUR to USD" must name the same pair in the same order.',
    '"tag" only when the person names a tag (#work, "tagged work"); pinned notes are {"pinned":true} with no tag; never write "pinned", "inbox" or other made-up tags.',
    '"compact" lists only ids you wrote in the blocks\' "id" fields (strings), never numbers or objects; leave it out for one block.',
    'No explanatory text blocks ("updates automatically", "open the app", tips, slogans): every block must show data or do something.',
    '"agenda" already has the day\'s tasks and meetings: do not add "tasks" or "events" blocks for the same range next to it.',
    'Checklist and counter items are the person\'s own words ("vitamins", "read 20 pages"); do not split them or add items they did not name.',
    'Use "app" actions only for a package you know exactly; never "com.example...".',
];

const LANGUAGE_NAMES: Record<string, string> = {
    en: 'English', ru: 'Russian', es: 'Spanish', fr: 'French', de: 'German',
    zh: 'Chinese (Simplified)', ja: 'Japanese', pt: 'Portuguese', ar: 'Arabic', hi: 'Hindi',
};

/** The app's interface language by name, for the model ("en-US" -> "English"). */
export const languageName = (code: string | null | undefined): string =>
    LANGUAGE_NAMES[(code || 'en').toLowerCase().split(/[-_]/)[0]] ?? 'English';

/** The person's currency for exchange rates: from the phone's region, else by the app language. */
export const homeCurrencyFor = (currencyCode: string | null | undefined, appLanguage: string): string | null => {
    if (currencyCode && /^[A-Z]{3}$/.test(currencyCode)) return currencyCode;
    return ({ ru: 'RUB', ja: 'JPY', zh: 'CNY', hi: 'INR', pt: 'BRL' } as Record<string, string>)[(appLanguage || 'en').toLowerCase().split(/[-_]/)[0]] ?? null;
};

export const buildWidgetInstruction = (now: Date, appLanguage = 'en', homeCurrency?: string | null): string =>
    [...WIDGET_INSTRUCTION_LINES, `App language: ${languageName(appLanguage)}. All texts of the widget must be in ${languageName(appLanguage)}.`,
        ...(homeCurrency ? [`Home currency: ${homeCurrency}.`] : []), `Today is ${isoDay(now)} (${now.toLocaleDateString('en-US', { weekday: 'long' })}). Resolve dates like "new year" or "my birthday on 3 May" to the next such date.`].join('\n');

/** The user's words, and the current widget when they ask to change it. */
export const buildWidgetRequest = (description: string, current?: WidgetSchema, appLanguage?: string): string => {
    const text = description.trim().slice(0, 1000);
    const language = appLanguage ? `\n(Write the widget's texts in ${languageName(appLanguage)}.)` : '';
    if (!current) return `Description: ${text}${language}`;
    return `Current widget:\n${JSON.stringify({ ...current, unsupported: undefined })}\n\nChange it as asked and return the whole new widget. Keep every existing block, its id and its values unless the request asks to remove or replace it; change only what is asked and add new blocks after the existing ones. Do not add blocks or buttons that were not asked for.\nRequest: ${text}${language}`;
};

/** Words that ask to take something away ("remove", "without", "instead", "only"…), in the app's languages. */
const REMOVAL = /\b(remove|delete|drop|without|instead|replace|only|just|no more|get rid|sans|seulement|supprim|entfern|ohne|nur|statt|quita|elimin|solo|sin|remov|sem|apenas)\b|убер|удал|без |вместо|замен|только|остав|削除|だけ|删除|去掉|只|حذف|بدون|हटा|सिर्फ/i;

/**
 * A change in words keeps what the widget had: blocks the model dropped
 * without being asked to remove anything come back after the others (seen:
 * "show the date and a cake" lost the day count). Up to 6 blocks.
 */
export const keepBlocksOnChange = (current: WidgetSchema, next: WidgetSchema, request: string): WidgetSchema => {
    if (REMOVAL.test(request)) return next;
    const ids = new Set(next.blocks.map(block => block.id));
    const lost = current.blocks.filter(block => !ids.has(block.id));
    if (!lost.length) return next;
    const blocks = [...next.blocks];
    for (const block of lost) {
        if (blocks.length >= 6) break;
        // A dropped header is replaced by the new title, not brought back.
        if (block.type === 'header' && next.blocks.some(b => b.type === 'header')) continue;
        blocks.push(block);
    }
    return { ...next, blocks };
};

const str = { type: 'string' };
const int = { type: 'integer' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const strings = (maxItems: number) => ({ type: 'array', maxItems, items: str });
const oneOfStr = (...values: string[]) => ({ type: 'string', enum: values });
const reset = oneOfStr('never', 'daily', 'weekly', 'monthly');

const ACTION_SCHEMA = {
    type: 'object',
    properties: {
        kind: oneOfStr('record', 'new', 'ask', 'digest', 'tag', 'url', 'app'),
        tag: str, question: str, url: str, package: str,
    },
    required: ['kind'],
};

/** One schema per block type, with what that type cannot do without (mirrors blockFrom in widgetSchema.ts). */
const block = (type: string, properties: Record<string, object>, required: string[] = []) => ({
    type: 'object',
    properties: { type: { type: 'string', enum: [type] }, id: str, ...properties },
    required: ['type', ...required],
});

export const WIDGET_BLOCK_SCHEMAS = [
    block('header', { text: str }, ['text']),
    block('text', { text: str, size: oneOfStr('s', 'm', 'l'), align: oneOfStr('start', 'center') }, ['text']),
    block('clock', { show: oneOfStr('time', 'date', 'time_date') }),
    block('countdown', { date: str, mode: oneOfStr('until', 'since'), repeat: oneOfStr('none', 'yearly'), label: str }, ['date']),
    block('counter', { label: str, step: int, goal: num, unit: str, reset }, ['label']),
    block('checklist', { title: str, items: strings(8), reset }, ['items']),
    block('quote', { items: strings(30), rotate: oneOfStr('daily', 'tap') }, ['items']),
    block('buttons', {
        buttons: {
            type: 'array', minItems: 1, maxItems: 4,
            items: { type: 'object', properties: { label: str, icon: { type: 'string', enum: [...WIDGET_ICONS] }, action: ACTION_SCHEMA }, required: ['action'] },
        },
    }, ['buttons']),
    block('notes', { tag: str, pinned: bool, voice: bool, limit: int }),
    block('tasks', { tag: str, due: oneOfStr('any', 'today', 'overdue', 'week'), limit: int }),
    block('agenda', { range: oneOfStr('today', 'tomorrow', 'week'), tasks: bool, events: bool, limit: int }, ['range']),
    block('events', { range: oneOfStr('next', 'today', 'tomorrow', 'week'), limit: int, record: bool }, ['range']),
    block('meetings', { limit: int, actions: bool }),
    block('stat', { metric: { type: 'string', enum: [...STAT_METRICS] }, label: str }, ['metric']),
    block('data', {
        source: { type: 'string', enum: [...DATA_SOURCES] },
        lat: num, lon: num, place: str, units: oneOfStr('metric', 'imperial'),
        base: str, symbols: strings(3), ids: strings(3), vs: str, url: str, limit: int, label: str,
    }, ['source']),
];

/** Constrained-sampling schema for the on-device model: valid JSON of the right shape. */
export const WIDGET_JSON_SCHEMA = {
    type: 'object',
    properties: {
        v: int,
        title: str,
        size: oneOfStr('small', 'medium', 'large'),
        background: oneOfStr('auto', 'light', 'dark', 'accent'),
        accent: str,
        unsupported: str,
        compact: strings(6),
        blocks: { type: 'array', minItems: 1, maxItems: 6, items: { anyOf: WIDGET_BLOCK_SCHEMAS } },
    },
    required: ['title', 'size', 'blocks'],
};
