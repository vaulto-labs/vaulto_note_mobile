/**
 * External data of widgets (rates, crypto, weather, news) through the Vaulto
 * server: which blocks are due, the request for POST /widgets/data, reading
 * its answer, and the lines the home screen shows. The server is asked only
 * while the app is open; the widget keeps the last values with their time.
 * Pure, so the contract is unit-tested with mocked answers.
 */
import { fxDirectionFromText, LIMITS, validateWidgetSchema, type DataBlock, type ValidationResult, type WidgetBlock, type WidgetSchema, type WidgetSize } from './widgetSchema';

export const MIN_REFRESH_S = 15 * 60;
export const DEFAULT_REFRESH_S = 30 * 60;
/** After a failure (offline, 404 while the endpoint is not deployed) ask again in 15 minutes. */
export const RETRY_AFTER_S = 15 * 60;
export const MAX_ITEMS = 10;

export type DataRequestItem = { key: string; source: DataBlock['source']; params: Record<string, unknown> };

export type DataResponseItem =
    | { key: string; ok: true; data: unknown; fetched_at?: string; refresh_after_s?: number; stale?: boolean }
    | { key: string; ok: false; error: string; refresh_after_s?: number };

/** Per block: when it was last asked for and when it may be asked again. */
export type DataMeta = Record<string, { triedAt: number; nextAt: number; params?: string }>;

/** What was asked for a block: a block changed since (a rate turned the right way) is asked again at once. */
export const paramsSignature = (item: Pick<DataRequestItem, 'source' | 'params'>) => JSON.stringify([item.source, item.params]);

export const dataKey = (widgetId: string, blockId: string) => `${widgetId}:${blockId}`;

export const dataParams = (block: DataBlock): Record<string, unknown> => {
    switch (block.source) {
        case 'fx': return { base: block.base, symbols: block.symbols };
        case 'crypto': return { ids: block.ids, vs: block.vs };
        case 'weather': return { lat: block.lat, lon: block.lon, units: block.units ?? 'metric' };
        default: return { url: block.url, limit: block.limit ?? 3 };
    }
};

/** Blocks whose time has come, at most MAX_ITEMS (the rest wait for the next round). */
export const dueDataItems = (
    widgets: { id: string; schema: WidgetSchema }[],
    meta: DataMeta,
    now: number,
    force = false,
): DataRequestItem[] => {
    const items: DataRequestItem[] = [];
    for (const widget of widgets) {
        for (const block of widget.schema.blocks) {
            if (block.type !== 'data') continue;
            const key = dataKey(widget.id, block.id);
            const item: DataRequestItem = { key, source: block.source, params: dataParams(block) };
            const known = meta[key];
            // An entry from before signatures counts as changed: asked once more, then kept as usual.
            if (!force && known && known.nextAt > now && known.params === paramsSignature(item)) continue;
            items.push(item);
            if (items.length >= MAX_ITEMS) return items;
        }
    }
    return items;
};

/**
 * The server's answer as items by key. A missing endpoint (404, not deployed
 * yet), a server error or a malformed body all read as "unavailable": nothing
 * is overwritten and the widget keeps what it had.
 */
export const parseDataResponse = (status: number, body: unknown): { items: DataResponseItem[]; unavailable: boolean } => {
    if (status < 200 || status >= 300 || !body || typeof body !== 'object') return { items: [], unavailable: true };
    const raw = (body as { items?: unknown }).items;
    if (!Array.isArray(raw)) return { items: [], unavailable: true };
    const items: DataResponseItem[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || typeof (item as { key?: unknown }).key !== 'string') continue;
        const entry = item as Record<string, unknown>;
        if (entry.ok === true) {
            items.push({
                key: entry.key as string, ok: true, data: entry.data,
                fetched_at: typeof entry.fetched_at === 'string' ? entry.fetched_at : undefined,
                refresh_after_s: typeof entry.refresh_after_s === 'number' ? entry.refresh_after_s : undefined,
                stale: entry.stale === true,
            });
        } else {
            items.push({
                key: entry.key as string, ok: false, error: typeof entry.error === 'string' ? entry.error : 'upstream_unavailable',
                ...(typeof entry.refresh_after_s === 'number' ? { refresh_after_s: entry.refresh_after_s } : {}),
            });
        }
    }
    return { items, unavailable: false };
};

export const nextRefreshAt = (item: DataResponseItem | null, now: number): number => {
    if (!item) return now + RETRY_AFTER_S * 1000;
    const seconds = Math.max(MIN_REFRESH_S, item.refresh_after_s ?? (item.ok ? DEFAULT_REFRESH_S : RETRY_AFTER_S));
    return now + seconds * 1000;
};

// ─── is the data service there at all ───────────────────────────────────────

/**
 * How long a "the server has no /widgets/data" answer is trusted before it is
 * asked again. Short enough that a deployed gateway is picked up the same day
 * without an app update, long enough not to knock on a missing door every 15 minutes.
 */
export const SERVICE_RECHECK_MS = 6 * 60 * 60 * 1000;

/** What one request said about the service: there, not there (old server), or nothing known (offline, 5xx). */
export type ServiceOutcome = 'present' | 'missing' | 'unknown';

/** The last word on the service, kept between launches. */
export type DataServiceState = { missing: boolean; checkedAt: number };

/**
 * 404/405/501: the server answers but has no such endpoint (not deployed yet,
 * or an older gateway came back). Status 0 is a request that never got an
 * answer (offline, timeout): that says nothing about the server. A 5xx (proxy
 * or the server itself down) says nothing either. Any other answer — 2xx, a
 * 400/422 for the body, 401/403/429 — comes from the endpoint itself.
 */
export const classifyServiceStatus = (status: number): ServiceOutcome => {
    if (status === 404 || status === 405 || status === 501) return 'missing';
    if (status <= 0 || status >= 500) return 'unknown';
    return 'present';
};

/** The state after a request: an unknown outcome keeps what was known. */
export const nextServiceState = (prev: DataServiceState | null, outcome: ServiceOutcome, now: number): DataServiceState | null => {
    if (outcome === 'missing') return { missing: true, checkedAt: now };
    if (outcome === 'present') return { missing: false, checkedAt: now };
    return prev;
};

/** Known to be missing and not yet time to ask again: no requests, widgets say "Data not available". */
export const serviceKnownMissing = (state: DataServiceState | null | undefined, now: number): boolean =>
    !!state?.missing && now - state.checkedAt >= 0 && now - state.checkedAt < SERVICE_RECHECK_MS;

/** What a data block shows when the server has no data service: short, and no promise of "loading". */
export const missingServiceView = (now: number): DataView => ({ unavailable: true, missing: true, fetchedAt: 0, triedAt: now });

/**
 * A generated widget while the server has no data service: blocks of live
 * data the request added are taken out and the reason goes into `unsupported`,
 * as with any other source the app cannot reach (a Gmail inbox). Blocks the
 * widget already had (a change asked of an existing widget) stay. When nothing
 * else is left the widget is only the refusal, which is not offered for the
 * home screen (isRefusalOnly).
 *
 * A title or header that names what was refused ("Vacation & Rome Weather":
 * the place or the label of a removed block) would still promise it: the
 * header goes and the title is made from the labels of the blocks that stay.
 *
 * The size is fitted again from `asked` (the size the reply asked for, before
 * it was grown for the removed blocks): clock and weather grown to 4×4 is a
 * clock that fits the size asked once the weather is gone.
 */
export const withoutNewServerData = (schema: WidgetSchema, current: WidgetSchema | undefined, reason: string, asked: WidgetSize = schema.size): ValidationResult | null => {
    const had = new Set((current?.blocks ?? []).filter(block => block.type === 'data').map(block => block.id));
    const added = schema.blocks.filter((block): block is DataBlock => block.type === 'data' && !had.has(block.id));
    if (!added.length) return null;
    const names = added.flatMap(block => [block.label, block.place])
        .map(name => (name ?? '').trim().toLowerCase())
        .filter(name => name.length >= 3);
    const promisesRemoved = (text: string) => names.some(name => text.toLowerCase().includes(name));
    const blocks = schema.blocks.filter(block =>
        !(added as WidgetBlock[]).includes(block) && !(block.type === 'header' && promisesRemoved(block.text)));
    const unsupported = [schema.unsupported, reason].filter(Boolean).join(' ');
    const left = blocks.some(block => block.type !== 'header' && block.type !== 'text');
    let title = schema.title;
    if (left && promisesRemoved(title)) {
        const labelOf = (block: WidgetBlock): string => {
            if (block.type === 'header') return block.text;
            if (block.type === 'countdown' || block.type === 'counter' || block.type === 'stat') return block.label;
            if (block.type === 'checklist') return block.title ?? '';
            return '';
        };
        const labels = blocks.map(labelOf).map(label => label.trim()).filter(Boolean);
        title = [...new Set(labels)].join(' · ').slice(0, LIMITS.title).trim();
    }
    return validateWidgetSchema({
        ...schema,
        title,
        size: asked,
        blocks: left ? blocks : [{ type: 'text', text: reason }],
        compact: schema.compact?.filter(id => blocks.some(block => block.id === id)),
        unsupported,
    });
};

// ─── what the widget shows ──────────────────────────────────────────────────

export type DataView = {
    value?: string;
    caption?: string;
    rows?: { text: string; href?: string }[];
    /** Where the numbers come from, in small print. */
    attribution?: string;
    fetchedAt: number;
    stale?: boolean;
    /** Asked, but the server had nothing (offline, 404 before the endpoint ships): no value yet. */
    unavailable?: boolean;
    /** The server has no data service at all (old gateway): "Data not available", not "updates while Vaulto is open". */
    missing?: boolean;
    triedAt?: number;
};

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

const formatNumber = (value: number, locale: string, digits?: number) => {
    const max = digits ?? (Math.abs(value) >= 1000 ? 0 : Math.abs(value) >= 1 ? 2 : 4);
    try {
        return value.toLocaleString(locale, { maximumFractionDigits: max, minimumFractionDigits: 0 });
    } catch {
        return value.toFixed(max);
    }
};

/** A rate near 1 keeps four decimals, as rates are quoted (1.0704, not 1.07). */
const formatRate = (value: number, locale: string) => formatNumber(value, locale, Math.abs(value) < 10 ? 4 : undefined);

/** WMO weather code (open-meteo) as a picture that needs no translation. */
export const weatherEmoji = (code: number | null): string => {
    if (code === null) return '';
    if (code === 0) return '☀️';
    if (code <= 2) return '🌤️';
    if (code === 3) return '☁️';
    if (code === 45 || code === 48) return '🌫️';
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return '🌧️';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '❄️';
    if (code >= 95) return '⛈️';
    return '';
};

const signed = (value: number, locale: string) => `${value > 0 ? '+' : ''}${formatNumber(value, locale, 1)}%`;

const hostOf = (url: string | undefined) => (url ?? '').replace(/^https?:\/\//i, '').split(/[/?#]/)[0] ?? '';

const safeLink = (value: unknown): string | undefined =>
    typeof value === 'string' && /^https:\/\/[^\s]+$/i.test(value) && value.length <= 500 ? value : undefined;

const clip = (text: unknown, max = 80) => {
    const line = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
    return Array.from(line).length > max ? `${Array.from(line).slice(0, max - 1).join('')}…` : line;
};

/** The lines for one block from the server's data, or null when the data has nothing usable. */
export const formatDataView = (block: DataBlock, data: unknown, fetchedAt: number, locale: string, stale = false): DataView | null => {
    const view = formatSource(block, obj(data), fetchedAt, locale, stale);
    if (!view) return null;
    // The server names its source (it may change provider): shown as given, in small print.
    const given = clip(obj(data).attribution, 40);
    return given ? { ...view, attribution: given } : view;
};

const formatSource = (block: DataBlock, d: Record<string, unknown>, fetchedAt: number, locale: string, stale: boolean): DataView | null => {
    const base = { fetchedAt, ...(stale ? { stale: true } : {}) };
    switch (block.source) {
        case 'fx': {
            const rates = obj(d.rates);
            const entries = (block.symbols ?? []).map(code => [code, num(rates[code])] as const).filter(([, rate]) => rate !== null) as [string, number][];
            if (!entries.length) return null;
            // Written from the pair itself, never from the model's label, so the words and the
            // number cannot disagree: "1.0704 USD" for "1 EUR" (rates[code] is code per 1 base).
            if (entries.length === 1) {
                const [code, rate] = entries[0];
                return { ...base, value: `${formatRate(rate, locale)} ${code}`, caption: `1 ${block.base}` };
            }
            // A label that names currencies may say another pair than the rows: then the rows speak alone.
            const caption = block.label && !fxDirectionFromText(block.label) ? block.label : undefined;
            return { ...base, caption, rows: entries.map(([code, rate]) => ({ text: `1 ${block.base} = ${formatRate(rate, locale)} ${code}` })) };
        }
        case 'crypto': {
            const prices = obj(d.prices);
            const vs = (block.vs ?? 'usd').toLowerCase();
            const entries = (block.ids ?? []).map(id => {
                const row = obj(prices[id]);
                return { id, price: num(row[vs]), change: num(row.change_24h ?? row[`${vs}_24h_change`]) };
            }).filter(entry => entry.price !== null);
            if (!entries.length) return null;
            const priceText = (price: number) => `${formatNumber(price, locale)} ${vs.toUpperCase()}`;
            if (entries.length === 1) {
                const { id, price, change } = entries[0];
                return {
                    ...base, value: priceText(price!),
                    caption: [block.label || id, change !== null ? signed(change, locale) : ''].filter(Boolean).join(' · '),
                };
            }
            return {
                ...base, caption: block.label || undefined,
                rows: entries.map(({ id, price, change }) => ({ text: `${id} ${priceText(price!)}${change !== null ? ` ${signed(change, locale)}` : ''}` })),
            };
        }
        case 'weather': {
            const current = obj(d.current);
            const temp = num(current.temperature ?? current.temperature_2m ?? current.temp);
            if (temp === null) return null;
            const unit = block.units === 'imperial' ? '°F' : '°C';
            // daily: [{date, weather_code, temp_max, temp_min}] (also open-meteo's arrays, just in case).
            const daily = d.daily;
            const today = Array.isArray(daily) ? obj(daily[0]) : obj(daily);
            const first = (value: unknown) => (Array.isArray(value) ? num(value[0]) : num(value));
            const min = first(today.temp_min ?? today.temperature_min ?? today.temperature_2m_min);
            const max = first(today.temp_max ?? today.temperature_max ?? today.temperature_2m_max);
            const emoji = weatherEmoji(num(current.weather_code ?? current.weathercode ?? current.code));
            const range = min !== null && max !== null ? `${Math.round(min)}…${Math.round(max)}${unit}` : '';
            return {
                ...base,
                value: `${emoji ? `${emoji} ` : ''}${Math.round(temp)}${unit}`,
                caption: [block.place || block.label, range].filter(Boolean).join(' · '),
            };
        }
        case 'news': {
            const items = Array.isArray(d.items) ? d.items : [];
            const rows = items.map(item => obj(item))
                .filter(item => clip(item.title))
                .slice(0, block.limit ?? 3)
                .map(item => ({ text: clip(item.title), ...(safeLink(item.link) ? { href: safeLink(item.link) } : {}) }));
            if (!rows.length) return null;
            return { ...base, caption: block.label || clip(d.title, 40) || hostOf(block.url), rows, attribution: hostOf(block.url) };
        }
        default:
            return null;
    }
};

export const usesServerData = (schema: WidgetSchema) => schema.blocks.some(block => block.type === 'data');
