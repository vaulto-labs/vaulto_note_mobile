/**
 * Home-screen widgets people describe in words: the declarative schema v1.
 *
 * A widget is DATA, never code (Google Play forbids running code that did not
 * ship with the app). The AI only fills this schema; the app validates it here
 * and the phone draws it natively (AiWidgetRenderer.kt) from a fixed set of
 * blocks. Once saved the widget keeps working without the network, a
 * subscription, Pro or AI tokens: AI is used only to create or change it.
 *
 * Pure module (no React Native imports) so it can be unit-tested in Node.
 */

export const WIDGET_SCHEMA_VERSION = 1;

export const WIDGET_SIZES = ['small', 'medium', 'large'] as const;
export type WidgetSize = typeof WIDGET_SIZES[number];

export const WIDGET_BACKGROUNDS = ['auto', 'light', 'dark', 'accent'] as const;
export type WidgetBackground = typeof WIDGET_BACKGROUNDS[number];

export const WIDGET_ICONS = ['mic', 'edit', 'ask', 'note', 'tag', 'link', 'app', 'check', 'star', 'heart', 'clock'] as const;
export type WidgetIcon = typeof WIDGET_ICONS[number];

export type WidgetAction =
    | { kind: 'record'; tag?: string }
    | { kind: 'new'; tag?: string }
    | { kind: 'ask'; question?: string }
    | { kind: 'tag'; tag: string }
    | { kind: 'note'; id: string }
    | { kind: 'home' }
    /** The AI summary of today's notes and open tasks. */
    | { kind: 'digest' }
    | { kind: 'url'; url: string }
    | { kind: 'app'; package: string };

export type WidgetButton = { label: string; icon?: WidgetIcon; action: WidgetAction };

export type ResetPeriod = 'never' | 'daily' | 'weekly' | 'monthly';

export type HeaderBlock = { type: 'header'; id: string; text: string };
export type TextBlock = { type: 'text'; id: string; text: string; size: 's' | 'm' | 'l'; align: 'start' | 'center' };
export type ClockBlock = { type: 'clock'; id: string; show: 'time' | 'date' | 'time_date' };
export type CountdownBlock = {
    type: 'countdown'; id: string;
    /** Local calendar date, YYYY-MM-DD. */
    date: string;
    /** until: days left; since: days passed. */
    mode: 'until' | 'since';
    /** yearly: the next anniversary (birthdays). */
    repeat: 'none' | 'yearly';
    label: string;
};
export type CounterBlock = {
    type: 'counter'; id: string; label: string; step: number;
    goal?: number; unit?: string; reset: ResetPeriod;
};
export type ChecklistBlock = { type: 'checklist'; id: string; title?: string; items: string[]; reset: ResetPeriod };
export type QuoteBlock = { type: 'quote'; id: string; items: string[]; rotate: 'daily' | 'tap' };
export type ButtonsBlock = { type: 'buttons'; id: string; buttons: WidgetButton[] };
/** Notes from Vaulto: filled by the app into a snapshot while it is unlocked. */
export type NotesBlock = { type: 'notes'; id: string; tag?: string; pinned: boolean; limit: number; voice?: boolean };
export type TasksBlock = { type: 'tasks'; id: string; tag?: string; due: 'any' | 'today' | 'overdue' | 'week'; limit: number };
/**
 * The plan of a day or week: tasks with dates from notes and, when allowed,
 * events of the phone's calendar, in one list by time.
 */
export type AgendaBlock = { type: 'agenda'; id: string; range: 'today' | 'tomorrow' | 'week'; tasks: boolean; events: boolean; limit: number };
/** Events of the phone's calendar, read on the phone (no server). next: "in 25 min". */
export type EventsBlock = { type: 'events'; id: string; range: 'next' | 'today' | 'tomorrow' | 'week'; limit: number; record: boolean };
/** Recent meeting notes (meeting preset or #meeting tag) and their open action items. */
export type MeetingsBlock = { type: 'meetings'; id: string; limit: number; actions: boolean };
export const STAT_METRICS = ['notes_today', 'notes_week', 'voice_minutes_week', 'open_tasks', 'tasks_due_today', 'streak_days'] as const;
export type StatMetric = typeof STAT_METRICS[number];
export type StatBlock = { type: 'stat'; id: string; metric: StatMetric; label: string };
/**
 * Rates, crypto prices, weather, news: fetched through the Vaulto server
 * (POST /widgets/data), never from the phone straight to third parties. The
 * app refreshes them while it is open; the widget always shows the last
 * values with their time, so it keeps working, only the data gets older.
 */
export const DATA_SOURCES = ['fx', 'crypto', 'weather', 'news'] as const;
export type DataSource = typeof DATA_SOURCES[number];
export type DataBlock = {
    type: 'data'; id: string; source: DataSource; label: string;
    /** fx: ISO currency codes. */
    base?: string; symbols?: string[];
    /** crypto: CoinGecko ids and the currency to price in. */
    ids?: string[]; vs?: string;
    /** weather: coordinates of the place, and its name to show. */
    lat?: number; lon?: number; units?: 'metric' | 'imperial'; place?: string;
    /** news: an RSS/Atom feed address. */
    url?: string; limit?: number;
};

export type WidgetBlock =
    | HeaderBlock | TextBlock | ClockBlock | CountdownBlock | CounterBlock | ChecklistBlock
    | QuoteBlock | ButtonsBlock | NotesBlock | TasksBlock | AgendaBlock | EventsBlock | MeetingsBlock | StatBlock | DataBlock;
export type WidgetBlockType = WidgetBlock['type'];

export const WIDGET_BLOCK_TYPES: WidgetBlockType[] = [
    'header', 'text', 'clock', 'countdown', 'counter', 'checklist', 'quote', 'buttons', 'notes', 'tasks', 'agenda', 'events', 'meetings', 'stat', 'data',
];

/** Blocks that show note text or numbers from notes, filled by the app. */
export const NOTE_DATA_BLOCKS: WidgetBlockType[] = ['notes', 'tasks', 'agenda', 'events', 'meetings', 'stat'];

export type WidgetSchema = {
    v: 1;
    title: string;
    size: WidgetSize;
    background: WidgetBackground;
    /** #RRGGBB */
    accent: string;
    /**
     * What blocks from notes may show on the home screen: titles, or only numbers.
     * Protected, hidden and on-this-phone-only notes never appear unless `includeProtected`.
     */
    privacy: 'titles' | 'counts';
    includeProtected?: boolean;
    /** With the app lock on, titles show only when the person allowed it for this widget. */
    titlesWhenLocked?: boolean;
    blocks: WidgetBlock[];
    /**
     * Block ids for the small sizes, most important first: a 2x1 widget shows the
     * first, a 2x2 as many as fit. Optional: without it the blocks are shortened
     * in their own order (src/widgets/widgetLayout.ts).
     */
    compact?: string[];
    /** The part of the request that could not be built, said plainly to the person. */
    unsupported?: string;
};

export const LIMITS = {
    blocks: 6,
    title: 40,
    label: 40,
    text: 160,
    checklistItems: 8,
    quoteItems: 30,
    buttons: 4,
    listRows: 6,
    url: 300,
    path: 80,
    counterAbs: 1_000_000,
} as const;

export const ACCENT_NAMES: Record<string, string> = {
    blue: '#3D8BFF', green: '#22A35A', red: '#E5484D', orange: '#F08C2E', yellow: '#E0B000',
    purple: '#8E5CF2', pink: '#E5498F', teal: '#14A3A3', gray: '#6B7280', grey: '#6B7280', black: '#1A1A1A',
};
export const DEFAULT_ACCENT = '#3D8BFF';

/** `asked`: on size_grown, the size the reply asked for (fitted again when blocks are taken out). */
export type ValidationIssue = { path: string; code: string; asked?: WidgetSize };
export type ValidationResult =
    | { ok: true; schema: WidgetSchema; warnings: ValidationIssue[] }
    | { ok: false; errors: ValidationIssue[] };

// ─── small value helpers ─────────────────────────────────────────────────────

const isObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);

// Control characters and bidi overrides have no place in a label.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;

export const cleanText = (value: unknown, max: number): string => {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const text = String(value).replace(CONTROL, '').replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
    return Array.from(text).slice(0, max).join('').trim();
};

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    typeof value === 'string' && (allowed as readonly string[]).includes(value.toLowerCase())
        ? value.toLowerCase() as T
        : fallback;

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
    const n = typeof value === 'string' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
};

export const normalizeTag = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const tag = value.trim().replace(/^#+/, '').replace(/[\s#]+/g, '_').replace(CONTROL, '');
    const short = Array.from(tag).slice(0, 40).join('');
    return /^[\p{L}\p{N}_-]+$/u.test(short) ? short.toLowerCase() : undefined;
};

export const normalizeAccent = (value: unknown): string => {
    if (typeof value !== 'string') return DEFAULT_ACCENT;
    const text = value.trim().toLowerCase();
    if (ACCENT_NAMES[text]) return ACCENT_NAMES[text];
    const short = text.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase();
    return /^#[0-9a-f]{6}$/.test(text) ? text.toUpperCase() : DEFAULT_ACCENT;
};

/** A real calendar date in YYYY-MM-DD, or null. */
export const normalizeDate = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const match = value.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (!match) return null;
    const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
    if (y < 1900 || y > 2200) return null;
    return `${match[1]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

/** Only web pages: no javascript:, intent:, file:, content: or app schemes. */
export const normalizeUrl = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const url = value.trim();
    if (url.length > LIMITS.url || /\s/.test(url)) return null;
    const match = url.match(/^https?:\/\/([^/?#@]+)(?:[/?#]|$)/i);
    if (!match) return null;
    const host = match[1].toLowerCase().replace(/:\d+$/, '');
    if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host.startsWith('.') || host.endsWith('.')) return null;
    return url;
};

export const normalizePackage = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const pkg = value.trim();
    // com.example.* is a placeholder the AI writes when it does not know the app: such a button opens nothing.
    if (/^com\.example(\.|$)/i.test(pkg)) return null;
    return pkg.length <= 120 && /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(pkg) ? pkg : null;
};

const cleanItems = (value: unknown, maxItems: number, maxLength: number): string[] => {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split('\n') : [];
    return list.map(item => cleanText(isObject(item) ? item.text ?? item.title ?? item.label : item, maxLength))
        .filter(Boolean)
        .slice(0, maxItems);
};

// ─── actions ─────────────────────────────────────────────────────────────────

const ACTION_ALIASES: Record<string, WidgetAction['kind']> = {
    record: 'record', voice: 'record', mic: 'record', dictate: 'record',
    new: 'new', newnote: 'new', new_note: 'new', note_new: 'new', write: 'new',
    ask: 'ask', question: 'ask', chat: 'ask',
    tag: 'tag', opentag: 'tag', open_tag: 'tag', list: 'tag', openlist: 'tag',
    note: 'note', opennote: 'note', open_note: 'note',
    home: 'home', open: 'home', app_home: 'home',
    digest: 'digest', summary: 'digest', day_summary: 'digest', daily_digest: 'digest',
    url: 'url', link: 'url', web: 'url', open_url: 'url',
    app: 'app', open_app: 'app', launch: 'app',
};

export const normalizeAction = (value: unknown): WidgetAction | null => {
    if (!isObject(value)) return null;
    const kind = ACTION_ALIASES[String(value.kind ?? value.type ?? '').toLowerCase().replace(/[\s-]/g, '_')];
    switch (kind) {
        case 'record':
        case 'new': {
            const tag = normalizeTag(value.tag);
            return tag ? { kind, tag } : { kind };
        }
        case 'ask': {
            const question = cleanText(value.question ?? value.text, 300);
            return question ? { kind, question } : { kind };
        }
        case 'tag': {
            const tag = normalizeTag(value.tag);
            return tag ? { kind, tag } : null;
        }
        case 'note': {
            const id = typeof value.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value.id) ? value.id : null;
            return id ? { kind, id } : null;
        }
        case 'home':
        case 'digest':
            return { kind };
        case 'url': {
            const url = normalizeUrl(value.url ?? value.href);
            return url ? { kind, url } : null;
        }
        case 'app': {
            const pkg = normalizePackage(value.package ?? value.packageName ?? value.app);
            return pkg ? { kind, package: pkg } : null;
        }
        default:
            return null;
    }
};

const defaultIcon = (action: WidgetAction): WidgetIcon => {
    switch (action.kind) {
        case 'record': return 'mic';
        case 'new': return 'edit';
        case 'ask': return 'ask';
        case 'tag': return 'tag';
        case 'note': return 'note';
        case 'url': return 'link';
        case 'app': return 'app';
        case 'digest': return 'star';
        default: return 'note';
    }
};

// ─── blocks ──────────────────────────────────────────────────────────────────

const PINNED_TAG = /^(pinned|pin|закреп\S*|избран\S*|favou?rites?|starred)$/i;
const MADE_UP_TAG = /^(inbox|all|notes?|important|заметки|важное)$/i;

const BLOCK_ALIASES: Record<string, WidgetBlockType> = {
    header: 'header', title: 'header', heading: 'header',
    text: 'text', label: 'text', paragraph: 'text',
    // Small models invent an "unsupported" block for a refusal: shown as text, its words also become `unsupported`.
    unsupported: 'text', not_supported: 'text', unavailable: 'text',
    clock: 'clock', time: 'clock', date: 'clock',
    countdown: 'countdown', days_until: 'countdown', days_since: 'countdown', timer: 'countdown',
    counter: 'counter', habit: 'counter', tracker: 'counter',
    checklist: 'checklist', todo: 'checklist', check_list: 'checklist',
    quote: 'quote', quotes: 'quote', phrases: 'quote', affirmation: 'quote',
    buttons: 'buttons', actions: 'buttons', button: 'buttons',
    notes: 'notes', note_list: 'notes', recent_notes: 'notes',
    tasks: 'tasks', task_list: 'tasks',
    agenda: 'agenda', plan: 'agenda', day_plan: 'agenda', schedule: 'agenda', planner: 'agenda',
    events: 'events', calendar: 'events', next_meeting: 'events', next_event: 'events',
    meetings: 'meetings', meeting: 'meetings', meeting_notes: 'meetings',
    stat: 'stat', stats: 'stat', metric: 'stat',
    data: 'data', web: 'data', weather: 'data', fx: 'data', currency: 'data', rates: 'data', crypto: 'data', news: 'data', rss: 'data',
};

const SOURCE_ALIASES: Record<string, DataSource> = {
    fx: 'fx', currency: 'fx', rates: 'fx', exchange: 'fx', crypto: 'crypto', coin: 'crypto', bitcoin: 'crypto',
    weather: 'weather', forecast: 'weather', news: 'news', rss: 'news', feed: 'news',
};

const codeList = (value: unknown, pattern: RegExp, max: number, upper: boolean): string[] => {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\s]+/) : [];
    const seen = new Set<string>();
    for (const item of list) {
        if (typeof item !== 'string') continue;
        const code = upper ? item.trim().toUpperCase() : item.trim().toLowerCase();
        if (pattern.test(code)) seen.add(code);
        if (seen.size >= max) break;
    }
    return [...seen];
};

const coordinate = (value: unknown, limit: number): number | null => {
    const n = typeof value === 'string' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= limit ? Math.round(n * 10000) / 10000 : null;
};

// ─── direction of an exchange rate ─────────────────────────────────────────

/**
 * Currencies by the words people use for them (stems, so "долларах", "Rubel",
 * "Dollarkurs" match). Checked in order: "canadian dollar" before "dollar".
 */
const CURRENCY_WORDS: [RegExp, string][] = [
    [/^(canadian|канадск|kanadisch)/, 'CAD'], [/^(australian|австралийск|australisch)/, 'AUD'],
    [/^(dollar|доллар|бакс)/, 'USD'], [/^(euro(?!p)|евро)/, 'EUR'],
    [/^(ruble|rouble|rubel|рубл|руб$)/, 'RUB'], [/^(pound|sterling|фунт|pfund)/, 'GBP'],
    [/^(yen|иен|йен)/, 'JPY'], [/^(yuan|юан|renminbi)/, 'CNY'], [/^(franc|frank|франк)/, 'CHF'],
    [/^(lira|lire|лир)/, 'TRY'], [/^(tenge|тенге)/, 'KZT'], [/^(hryvn|hrywn|гривн|гривен)/, 'UAH'],
    [/^(rupee|rupie|рупи)/, 'INR'], [/^(zloty|złot|злот)/, 'PLN'], [/^(dirham|дирхам)/, 'AED'],
    [/^(lari|лари)$/, 'GEL'], [/^(dram|драм)$/, 'AMD'],
];
const CURRENCY_SIGNS: Record<string, string> = { '$': 'USD', '€': 'EUR', '₽': 'RUB', '£': 'GBP', '¥': 'JPY', '₸': 'KZT', '₴': 'UAH', '₹': 'INR', '₺': 'TRY' };
/** ISO codes also written in lower case; others ("TRY", "ALL") only in capitals, they are words too. */
const COMMON_CODES = new Set(['USD', 'EUR', 'RUB', 'GBP', 'JPY', 'CNY', 'CHF', 'KZT', 'UAH', 'INR', 'PLN', 'AED', 'GEL', 'AMD', 'KRW', 'BRL', 'CAD', 'AUD', 'BYN', 'SEK', 'NOK', 'DKK', 'CZK', 'HUF', 'ILS', 'THB', 'HKD', 'SGD', 'MXN']);
const ANY_CODE = /^[A-Z]{3}$/;
const NOT_CODES = new Set(['AND', 'THE', 'FOR', 'PER', 'NOW', 'NEW', 'TOP', 'DAY', 'API', 'RSS', 'BTC', 'ETH', 'ALL']);

/** "to", "in", "/", "в", "к", "zu"… between two currencies: the first is the one priced. */
const PAIR_JOIN = /^(?:[-–—/\\:=→>|]|to|in|into|vs|versus|against|over|в|во|к|ко|на|против|zu|zum|zur|nach|gegen|im|en|a|contra)$/i;
/** "per", "за", "pro", "für": the currency after it is the one priced ("rubles per dollar"). */
const PER_JOIN = /^(?:per|за|pro|für|je|par|por)$/i;
const FILLER = /^(?:1|one|один|одного|одна|eine?n?|the|a|an|rate|курс|kurs|exchange|обмен|price|цена|стоимость|of|des|der|den|us|u|s)$/i;

type Mention = { code: string; start: number; end: number };

const currencyMentions = (text: string): Mention[] => {
    const found: Mention[] = [];
    const re = /[\p{L}]+|[$€₽£¥₸₴₹₺]/gu;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
        const token = m[0];
        let code: string | undefined = CURRENCY_SIGNS[token];
        if (!code && ANY_CODE.test(token) && !NOT_CODES.has(token)) code = token;
        if (!code && token.length === 3 && COMMON_CODES.has(token.toUpperCase())) code = token.toUpperCase();
        if (!code) {
            const lower = token.toLowerCase();
            code = CURRENCY_WORDS.find(([stem]) => stem.test(lower))?.[1];
        }
        if (code) found.push({ code, start: m.index, end: m.index + token.length });
    }
    return found;
};

const wordsOf = (text: string) => text.split(/[\s,;()«»"'“”„.]+|(?<=[-–—/\\:=→>|])|(?=[-–—/\\:=→>|])/).map(word => word.trim()).filter(word => word && !/^[\d.,]+$/.test(word));

/**
 * Which way a rate is asked for, read from words in en/ru/de and more:
 * "EUR to USD", "EUR/USD", "евро к доллару", "Euro in Dollar", "1 EUR = ? USD"
 * all mean how many USD for 1 EUR: { base: 'EUR', quote: 'USD' }; "rubles per
 * dollar" is { base: 'USD', quote: 'RUB' }. One currency on its own ("курс
 * доллара", "Dollarkurs") is the priced one, { base }; after "in"/"в" ("rate
 * in rubles") it is what the price is in, { quote }. Null when no currency or
 * a list of them is named ("dollar and euro").
 */
export const fxDirectionFromText = (text: unknown): { base?: string; quote?: string } | null => {
    if (typeof text !== 'string' || !text.trim()) return null;
    const mentions = currencyMentions(text.slice(0, 1000));
    const codes = [...new Set(mentions.map(m => m.code))];
    if (codes.length === 1) {
        // A bare "RUB" may be the priced currency or the one prices are in: no direction.
        if (/^\s*([A-Za-z]{3}|[$€₽£¥₸₴₹₺])\s*$/.test(text)) return null;
        const first = mentions.find(m => m.code === codes[0])!;
        const before = wordsOf(text.slice(0, first.start)).filter(word => !/^(1|one|один|одного|eine?n?)$/i.test(word)).pop() ?? '';
        if (PER_JOIN.test(before)) return { base: codes[0] };
        if (/^(in|into|в|во|im|zu|zum|nach|to|к|ко|en)$/i.test(before)) return { quote: codes[0] };
        return { base: codes[0] };
    }
    if (codes.length !== 2) return null;
    const a = mentions[0];
    const b = mentions.find(m => m.code !== a.code)!;
    // Only the same currency may sit between them ("EUR (euro) to USD") - anything else is a list.
    if (mentions.some(m => m.start > a.start && m.start < b.start && m.code !== a.code)) return null;
    const between = wordsOf(text.slice(a.end, b.start)).filter(word => !FILLER.test(word) || PAIR_JOIN.test(word) || PER_JOIN.test(word));
    if (between.some(word => PER_JOIN.test(word))) return { base: b.code, quote: a.code };
    if (between.every(word => PAIR_JOIN.test(word))) return { base: a.code, quote: b.code };
    return null;
};

/**
 * A rate block turned the right way: the model sometimes writes the pair
 * backwards to its own label or the request ("EUR to USD" with base USD,
 * symbols EUR - the widget then showed 0.93 instead of 1.07). Only a block of
 * one rate is turned; a list of rates says "1 USD = …" on each row.
 */
export const fxBlockFacing = <T extends { base?: string; symbols?: string[] }>(block: T, text: unknown): T => {
    const symbol = block.symbols?.length === 1 ? block.symbols[0] : undefined;
    const base = block.base;
    if (!symbol || !base || symbol === base) return block;
    const asked = fxDirectionFromText(text);
    if (!asked) return block;
    const backwards = asked.base && asked.quote
        ? asked.base === symbol && asked.quote === base
        : asked.base ? asked.base === symbol : asked.quote === base;
    return backwards ? { ...block, base: symbol, symbols: [base] } : block;
};

/**
 * A generated widget's rates turned the way the person asked ("EUR to USD
 * rate" -> base EUR, symbols USD) when the model wrote them backwards. A label
 * that then says the opposite is replaced by the pair itself, so the block
 * keeps facing this way when it is validated again on every read.
 */
export const fxFacingRequest = (schema: WidgetSchema, request: string, current?: WidgetSchema): WidgetSchema => {
    let changed = false;
    // A change ("add the ruble rate") speaks of new blocks: rates the widget already had stay as they were.
    const had = new Set((current?.blocks ?? []).map(block => block.type === 'data' && block.source === 'fx' ? `${block.base}>${block.symbols?.join(',')}` : ''));
    const blocks = schema.blocks.map(block => {
        if (block.type !== 'data' || block.source !== 'fx') return block;
        if (had.has(`${block.base}>${block.symbols?.join(',')}`) || had.has(`${block.symbols?.join(',')}>${block.base}`)) return block;
        const turned = fxBlockFacing(block, request);
        if (turned === block) return block;
        changed = true;
        const pair = `${turned.base} → ${turned.symbols![0]}`;
        return fxBlockFacing(turned, turned.label) === turned ? turned : { ...turned, label: pair };
    });
    return changed ? { ...schema, blocks } : schema;
};

export const dataBlockFrom = (raw: Record<string, unknown>): Omit<DataBlock, 'id'> | null => {
    const source = SOURCE_ALIASES[String(raw.source ?? raw.kind ?? raw.type ?? '').toLowerCase()];
    const label = cleanText(raw.label ?? raw.title, LIMITS.label);
    switch (source) {
        case 'fx': {
            const base = codeList([raw.base ?? 'USD'], /^[A-Z]{3}$/, 1, true)[0];
            const symbols = codeList(raw.symbols ?? raw.currencies, /^[A-Z]{3}$/, 4, true).filter(code => code !== base).slice(0, 3);
            if (!base || !symbols.length) return null;
            // Turned to agree with its own label ("EUR to USD" with base USD was 0.93, not 1.07).
            const block: Omit<DataBlock, 'id'> = { type: 'data', source, label, base, symbols };
            return fxBlockFacing(block, label);
        }
        case 'crypto': {
            const ids = codeList(raw.ids ?? raw.coins, /^[a-z0-9-]{1,40}$/, 3, false);
            const vs = codeList([raw.vs ?? raw.currency ?? 'usd'], /^[a-z]{3,4}$/, 1, false)[0] ?? 'usd';
            return ids.length ? { type: 'data', source, label, ids, vs } : null;
        }
        case 'weather': {
            const lat = coordinate(raw.lat ?? raw.latitude, 90);
            const lon = coordinate(raw.lon ?? raw.longitude, 180);
            if (lat === null || lon === null) return null;
            const place = cleanText(raw.place ?? raw.city, LIMITS.label);
            return {
                type: 'data', source, label, lat, lon,
                units: oneOf(raw.units, ['metric', 'imperial'] as const, 'metric'),
                ...(place ? { place } : {}),
            };
        }
        case 'news': {
            const url = normalizeUrl(raw.url ?? raw.feed);
            if (!url || !url.toLowerCase().startsWith('https://')) return null;
            return { type: 'data', source, label, url, limit: clampInt(raw.limit, 1, 5, 3) };
        }
        default:
            return null;
    }
};

type BlockDraft = Record<string, unknown>;
type BlockWithoutId = WidgetBlock extends infer B ? B extends WidgetBlock ? Omit<B, 'id'> : never : never;

const blockFrom = (raw: BlockDraft, type: WidgetBlockType, issues: ValidationIssue[], path: string): BlockWithoutId | null => {
    switch (type) {
        case 'header': {
            const text = cleanText(raw.text ?? raw.title ?? raw.label, LIMITS.title);
            return text ? { type, text } : null;
        }
        case 'text': {
            const text = cleanText(raw.text ?? raw.label ?? raw.value, LIMITS.text);
            if (!text) return null;
            return {
                type, text,
                size: oneOf(raw.size, ['s', 'm', 'l'] as const, 'm'),
                align: oneOf(raw.align, ['start', 'center'] as const, 'start'),
            };
        }
        case 'clock':
            return { type, show: oneOf(raw.show ?? raw.format, ['time', 'date', 'time_date'] as const, 'time_date') };
        case 'countdown': {
            const date = normalizeDate(raw.date ?? raw.target ?? raw.from);
            if (!date) {
                issues.push({ path: `${path}.date`, code: 'bad_date' });
                return null;
            }
            return {
                type, date,
                mode: oneOf(raw.mode, ['until', 'since'] as const, raw.type === 'days_since' ? 'since' : 'until'),
                repeat: oneOf(raw.repeat, ['none', 'yearly'] as const, 'none'),
                label: cleanText(raw.label ?? raw.text ?? raw.title, LIMITS.label),
            };
        }
        case 'counter': {
            const goal = clampInt(raw.goal ?? raw.target, 1, LIMITS.counterAbs, 0);
            const unit = cleanText(raw.unit, 16);
            return {
                type,
                label: cleanText(raw.label ?? raw.title ?? raw.text, LIMITS.label),
                step: clampInt(raw.step, 1, 1000, 1),
                ...(goal > 0 ? { goal } : {}),
                ...(unit ? { unit } : {}),
                reset: oneOf(raw.reset, ['never', 'daily', 'weekly', 'monthly'] as const, 'never'),
            };
        }
        case 'checklist': {
            const items = cleanItems(raw.items ?? raw.tasks, LIMITS.checklistItems, LIMITS.label);
            if (!items.length) return null;
            const title = cleanText(raw.title ?? raw.label, LIMITS.label);
            return {
                type, items,
                ...(title ? { title } : {}),
                reset: oneOf(raw.reset, ['never', 'daily', 'weekly', 'monthly'] as const, 'never'),
            };
        }
        case 'quote': {
            const items = cleanItems(raw.items ?? raw.quotes ?? raw.text, LIMITS.quoteItems, LIMITS.text);
            if (!items.length) return null;
            return { type, items, rotate: oneOf(raw.rotate, ['daily', 'tap'] as const, 'daily') };
        }
        case 'buttons': {
            const list = Array.isArray(raw.buttons) ? raw.buttons : Array.isArray(raw.items) ? raw.items : [raw];
            const buttons: WidgetButton[] = [];
            list.forEach((item, index) => {
                if (!isObject(item) || buttons.length >= LIMITS.buttons) return;
                const action = normalizeAction(item.action ?? item);
                if (!action) {
                    issues.push({ path: `${path}.buttons.${index}`, code: 'bad_action' });
                    return;
                }
                buttons.push({
                    label: cleanText(item.label ?? item.text ?? item.title, 24),
                    icon: oneOf(item.icon, WIDGET_ICONS, defaultIcon(action)),
                    action,
                });
            });
            return buttons.length ? { type, buttons } : null;
        }
        case 'notes': {
            const rawTag = normalizeTag(raw.tag);
            // "pinned" is a flag, not a tag: a made-up tag would leave the list empty.
            const pinnedTag = !!rawTag && PINNED_TAG.test(rawTag);
            const pinned = raw.pinned === true || pinnedTag;
            const tag = pinned && (pinnedTag || MADE_UP_TAG.test(rawTag ?? '')) ? undefined : rawTag;
            if (rawTag && !tag) issues.push({ path: `${path}.tag`, code: 'made_up_tag' });
            return {
                type, ...(tag ? { tag } : {}),
                pinned,
                limit: clampInt(raw.limit, 1, LIMITS.listRows, 4),
                ...(raw.voice === true || raw.audio === true ? { voice: true } : {}),
            };
        }
        case 'agenda': {
            const tasks = raw.tasks !== false;
            const events = raw.events !== false;
            // Neither tasks nor meetings: nothing to show (it used to become a task list nobody asked for).
            if (!tasks && !events) return null;
            return {
                type, range: oneOf(raw.range ?? raw.when, ['today', 'tomorrow', 'week'] as const, 'today'),
                tasks: tasks || !events, events,
                limit: clampInt(raw.limit, 1, LIMITS.listRows, 5),
            };
        }
        case 'events':
            return {
                type, range: oneOf(raw.range ?? raw.when, ['next', 'today', 'tomorrow', 'week'] as const, 'today'),
                limit: clampInt(raw.limit, 1, LIMITS.listRows, 4),
                record: raw.record !== false,
            };
        case 'meetings':
            return { type, limit: clampInt(raw.limit, 1, LIMITS.listRows, 3), actions: raw.actions !== false };
        case 'tasks': {
            const tag = normalizeTag(raw.tag);
            return {
                type, ...(tag ? { tag } : {}),
                due: oneOf(raw.due, ['any', 'today', 'overdue', 'week'] as const, 'any'),
                limit: clampInt(raw.limit, 1, LIMITS.listRows, 4),
            };
        }
        case 'stat': {
            const metric = oneOf(raw.metric, STAT_METRICS, 'notes_week');
            return { type, metric, label: cleanText(raw.label ?? raw.text, LIMITS.label) };
        }
        case 'data': {
            const block = dataBlockFrom(raw);
            if (!block) issues.push({ path, code: 'bad_data_source' });
            return block;
        }
        default:
            return null;
    }
};

const ID_PATTERN = /^[a-z0-9_-]{1,24}$/;

// How much room a block takes, in rows of a 4x2 widget (about 5 fit).
export const blockWeight = (block: WidgetBlock): number => {
    switch (block.type) {
        case 'header':
        case 'buttons':
            return 1;
        case 'text':
            return block.size === 'l' ? 2 : 1;
        case 'clock':
            return block.show === 'time_date' ? 3 : 2;
        case 'checklist':
            return block.items.length + (block.title ? 1 : 0);
        case 'notes':
        case 'tasks':
            return block.limit;
        case 'agenda':
            return block.limit + 1;
        case 'events':
            return block.range === 'next' ? (block.record ? 3 : 2) : block.limit + 1;
        case 'meetings':
            return block.limit + (block.actions ? 3 : 0);
        case 'data':
            if (block.source === 'news') return (block.limit ?? 3) + 1;
            if ((block.symbols?.length ?? block.ids?.length ?? 1) > 1) return (block.symbols?.length ?? block.ids?.length ?? 1) + 1;
            return 2;
        default:
            return 2;
    }
};

export const SIZE_CAPACITY: Record<WidgetSize, number> = { small: 4, medium: 5, large: 11 };

/** The smallest size the blocks fit in, never smaller than asked. */
export const fitSize = (blocks: WidgetBlock[], asked: WidgetSize): WidgetSize => {
    const weight = blocks.reduce((sum, block) => sum + blockWeight(block), 0);
    const start = WIDGET_SIZES.indexOf(asked);
    for (let i = start; i < WIDGET_SIZES.length; i++) {
        if (weight <= SIZE_CAPACITY[WIDGET_SIZES[i]]) return WIDGET_SIZES[i];
    }
    return 'large';
};

/**
 * Checks and normalises a schema from the AI (or from storage). Lenient on
 * values (clamps, defaults, drops what it cannot use, with a warning), strict
 * on what matters: only known blocks and actions, only web links, no code.
 * Fails only when nothing usable is left.
 */
export const validateWidgetSchema = (input: unknown): ValidationResult => {
    const warnings: ValidationIssue[] = [];
    if (!isObject(input)) return { ok: false, errors: [{ path: '', code: 'not_object' }] };
    const root = isObject(input.widget) ? input.widget : input;
    if (root.v !== undefined && Number(root.v) !== WIDGET_SCHEMA_VERSION) {
        return { ok: false, errors: [{ path: 'v', code: 'unsupported_version' }] };
    }

    // Small models misplace the list ("blocks": 3, "blocks_list": [...]): any array under a blocks/layout key.
    const blockKey = ['blocks', 'layout'].find(key => Array.isArray(root[key]))
        ?? Object.keys(root).find(key => /^(blocks|layout)/i.test(key) && Array.isArray(root[key]));
    const rawBlocks = blockKey ? root[blockKey] as unknown[] : [];
    const blocks: WidgetBlock[] = [];
    const usedIds = new Set<string>();
    // The AI's own ids (as written) to the ids kept, for "compact".
    const idOf = new Map<string, string>();
    let refusalText = '';
    rawBlocks.forEach((raw, index) => {
        const path = `blocks.${index}`;
        if (!isObject(raw)) {
            warnings.push({ path, code: 'not_object' });
            return;
        }
        if (blocks.length >= LIMITS.blocks) {
            warnings.push({ path, code: 'too_many_blocks' });
            return;
        }
        const type = BLOCK_ALIASES[String(raw.type ?? '').toLowerCase().replace(/[\s-]/g, '_')];
        if (!type) {
            warnings.push({ path, code: 'unknown_block' });
            return;
        }
        const refusal = /^(unsupported|not_supported|unavailable)$/.test(String(raw.type ?? '').toLowerCase().replace(/[\s-]/g, '_'));
        const words = refusal ? cleanText(raw.text ?? raw.message ?? raw.reason ?? raw.description ?? raw.label, LIMITS.text) : '';
        if (refusal) {
            warnings.push({ path, code: 'refusal_block' });
            if (words && !refusalText) refusalText = words;
        }
        const block = blockFrom(refusal ? { ...raw, text: words } : raw, type, warnings, path);
        if (!block) {
            warnings.push({ path, code: 'empty_block' });
            return;
        }
        let id = typeof raw.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : '';
        if (!id || usedIds.has(id)) {
            let n = blocks.length + 1;
            while (usedIds.has(`b${n}`)) n++;
            id = `b${n}`;
        }
        usedIds.add(id);
        if (typeof raw.id === 'string' && !idOf.has(raw.id)) idOf.set(raw.id, id);
        blocks.push({ ...block, id } as WidgetBlock);
    });

    if (!blocks.length) return { ok: false, errors: [...warnings, { path: 'blocks', code: 'no_blocks' }] };

    const asked = oneOf(root.size, WIDGET_SIZES, 'medium');
    const size = fitSize(blocks, asked);
    if (size !== asked) warnings.push({ path: 'size', code: 'size_grown', asked });

    const header = blocks.find((block): block is HeaderBlock => block.type === 'header');
    const title = cleanText(root.title ?? root.name, LIMITS.title) || header?.text || '';
    const unsupported = cleanText(root.unsupported, 240) || cleanText(refusalText, 240);
    const compact: string[] = [];
    if (Array.isArray(root.compact)) {
        root.compact.forEach((value, index) => {
            const id = typeof value === 'string' ? idOf.get(value) ?? (usedIds.has(value) ? value : undefined) : undefined;
            if (id && !compact.includes(id) && compact.length < LIMITS.blocks) compact.push(id);
            else warnings.push({ path: `compact.${index}`, code: 'unknown_block_id' });
        });
    }
    const schema: WidgetSchema = {
        v: WIDGET_SCHEMA_VERSION,
        title,
        size,
        background: oneOf(root.background ?? root.theme, WIDGET_BACKGROUNDS, 'auto'),
        accent: normalizeAccent(root.accent ?? (isObject(root.theme) ? root.theme.accent : undefined)),
        privacy: oneOf(root.privacy, ['titles', 'counts'] as const, 'titles'),
        ...(root.includeProtected === true ? { includeProtected: true } : {}),
        ...(root.titlesWhenLocked === true ? { titlesWhenLocked: true } : {}),
        blocks,
        ...(compact.length ? { compact } : {}),
        ...(unsupported ? { unsupported } : {}),
    };
    return { ok: true, schema, warnings };
};

/**
 * The JSON object in a model's reply: models wrap it in ``` fences or add a
 * sentence around it. Returns null when there is no parseable object.
 */
export const extractJsonObject = (raw: string): unknown => {
    if (typeof raw !== 'string') return null;
    const text = raw.replace(/```(?:json)?/gi, '');
    const start = text.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                try {
                    return JSON.parse(text.slice(start, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
};

export const parseWidgetReply = (raw: string): ValidationResult => {
    const json = extractJsonObject(raw);
    if (json === null) return { ok: false, errors: [{ path: '', code: 'no_json' }] };
    return validateWidgetSchema(json);
};

export const usesNoteData = (schema: WidgetSchema): boolean =>
    schema.blocks.some(block => NOTE_DATA_BLOCKS.includes(block.type));

/**
 * What to call a widget in lists: its title, else the first words it shows
 * (a header, a label, a place, a checklist title, a text). Mirrored by
 * AiWidgetLayout.displayName. Empty when it shows no words at all.
 */
export const widgetDisplayName = (schema: WidgetSchema): string => {
    if (schema.title) return schema.title;
    for (const block of schema.blocks) {
        const words = block as { text?: unknown; label?: unknown; place?: unknown; title?: unknown };
        for (const value of [words.title, words.label, words.place, block.type === 'header' || block.type === 'text' ? words.text : undefined]) {
            if (typeof value === 'string' && value.trim()) {
                const line = value.trim().split('\n')[0];
                return Array.from(line).length > 40 ? `${Array.from(line).slice(0, 39).join('')}…` : line;
            }
        }
    }
    return '';
};

/**
 * The AI could build nothing asked (e.g. "my Gmail inbox"): the widget would
 * only be its refusal in words. Such a widget is not offered for the home screen.
 */
export const isRefusalOnly = (schema: WidgetSchema): boolean =>
    !!schema.unsupported && schema.blocks.every(block => block.type === 'text' || block.type === 'header');

// ─── deep links of actions ───────────────────────────────────────────────────

/**
 * The link a button opens. Vaulto actions are vaultonote:// links the app
 * routes (src/navigation/deepLinks.ts); `app` is opened by package natively.
 */
export const actionHref = (action: WidgetAction): string => {
    const q = (key: string, value: string | undefined) => (value ? `?${key}=${encodeURIComponent(value)}` : '');
    switch (action.kind) {
        case 'record': return `vaultonote://record${q('tag', action.tag)}`;
        case 'new': return `vaultonote://new${q('tag', action.tag)}`;
        case 'ask': return `vaultonote://ask${q('q', action.question)}`;
        case 'tag': return `vaultonote://tag/${encodeURIComponent(action.tag)}`;
        case 'note': return `vaultonote://note/${encodeURIComponent(action.id)}`;
        case 'digest': return 'vaultonote://digest?period=day';
        case 'url': return action.url;
        case 'app': return `package:${action.package}`;
        default: return 'vaultonote://home';
    }
};

/** Blocks that read the phone's calendar (READ_CALENDAR asked when such a widget is saved). */
export const usesCalendar = (schema: WidgetSchema) =>
    schema.blocks.some(block => block.type === 'events' || (block.type === 'agenda' && block.events));
