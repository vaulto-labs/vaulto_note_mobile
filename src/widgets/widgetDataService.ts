/**
 * Asks the Vaulto server for the external data of saved widgets (rates,
 * crypto, weather, news) and hands the ready lines to the home screen. Runs
 * while the app is open (start, return to the app, every 15 minutes while it
 * stays open, after saving a widget). Nothing goes from the phone to the data
 * providers directly. A failure keeps the last values; the widget shows
 * their time.
 *
 * A server without the data service (404/405/501: the gateway is not deployed
 * yet, or an older one came back) is remembered for SERVICE_RECHECK_MS: no
 * requests meanwhile, data blocks say "Data not available", the builder does
 * not add live data to new widgets. Then it is asked again, so a deployed
 * gateway works without an app update. Offline is not "missing".
 *
 * The refresh runs on its own, so a refusal never opens a dialog: a guest whose
 * token is no longer accepted (401) gets no "Sign in to use AI" — the server
 * serves guests too — the blocks keep their last values and it is tried again
 * later. An account's expired token is renewed as for any other request.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import { fetchWithSession } from '../api/sessionFetch';
import { API_URL } from '../utils/env';
import { getWidgetData, listWidgets, setWidgetData } from './widgetBridge';
import {
    classifyServiceStatus, dueDataItems, formatDataView, missingServiceView, nextRefreshAt, nextServiceState,
    paramsSignature, parseDataResponse, SERVICE_RECHECK_MS, serviceKnownMissing, usesServerData,
    type DataMeta, type DataRequestItem, type DataResponseItem, type DataServiceState, type ServiceOutcome,
} from './widgetData';
import type { DataBlock, WidgetSchema } from './widgetSchema';

const DATA_URL = `${API_URL}/widgets/data`;
const META_KEY = 'vaulto_widget_data_meta_v1';
const SERVICE_KEY = 'vaulto_widget_data_service_v1';
/** A request that hangs must not keep the preview "loading" for ever. */
const REQUEST_TIMEOUT_MS = 20_000;

let serviceState: DataServiceState | null | undefined;

const readServiceState = async (): Promise<DataServiceState | null> => {
    if (serviceState !== undefined) return serviceState;
    try {
        const parsed = JSON.parse((await AsyncStorage.getItem(SERVICE_KEY)) || 'null');
        serviceState = parsed && typeof parsed.missing === 'boolean' && typeof parsed.checkedAt === 'number'
            ? { missing: parsed.missing, checkedAt: parsed.checkedAt } : null;
    } catch {
        serviceState = null;
    }
    return serviceState;
};

const noteServiceOutcome = async (outcome: ServiceOutcome) => {
    const prev = await readServiceState();
    const next = nextServiceState(prev, outcome, Date.now());
    if (next === prev) return;
    serviceState = next;
    await AsyncStorage.setItem(SERVICE_KEY, JSON.stringify(next)).catch(() => undefined);
};

const readMeta = async (): Promise<DataMeta> => {
    try {
        const parsed = JSON.parse((await AsyncStorage.getItem(META_KEY)) || '{}');
        return parsed && typeof parsed === 'object' ? parsed as DataMeta : {};
    } catch {
        return {};
    }
};

/**
 * The server's answers by key and what the answer said about the service;
 * no answers when it cannot be reached or has no such endpoint (404).
 */
const requestItems = async (items: DataRequestItem[]): Promise<{ byKey: Map<string, DataResponseItem>; outcome: ServiceOutcome }> => {
    // The server refuses an empty list (422): nothing is sent, nothing is learnt.
    if (!items.length) return { byKey: new Map(), outcome: 'unknown' };
    let status = 0;
    let body: unknown = null;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
        const response = await fetchWithSession(DATA_URL, (token) => ({
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ items }),
            signal: abort.signal,
        }), { background: true });
        status = response.status;
        body = await response.json().catch(() => null);
    } catch {
        // Offline, timeout, no session: the widgets keep their last values.
    } finally {
        clearTimeout(timer);
    }
    const outcome = classifyServiceStatus(status);
    await noteServiceOutcome(outcome);
    const { items: answers } = parseDataResponse(status, body);
    return { byKey: new Map<string, DataResponseItem>(answers.map(item => [item.key, item])), outcome };
};

/**
 * Whether the server has no data service. A fresh remembered answer is used
 * as is; otherwise it is asked with one real item of the widget (an empty
 * list is refused with 422, "at least 1 item"). Nothing to ask with is "not
 * known missing", as is offline or a server error: live data is not refused
 * for a bad network.
 */
export const isDataServiceMissing = async (schema?: WidgetSchema): Promise<boolean> => {
    const now = Date.now();
    const state = await readServiceState();
    if (state && now - state.checkedAt >= 0 && now - state.checkedAt < SERVICE_RECHECK_MS) return state.missing;
    const probe = schema ? dueDataItems([{ id: 'probe', schema }], {}, now, true).slice(0, 1) : [];
    if (!probe.length) return false;
    const { outcome } = await requestItems(probe);
    return outcome === 'missing';
};

/**
 * Lines for a widget that is not saved yet (the builder's preview): asked once,
 * nothing stored. A block with no answer says "Data not available yet" instead
 * of loading for ever.
 */
export const previewWidgetData = async (widget: { id: string; schema: WidgetSchema }): Promise<{ blocks: Record<string, unknown> }> => {
    const now = Date.now();
    const items = dueDataItems([widget], {}, now, true);
    if (!items.length) return { blocks: {} };
    if (serviceKnownMissing(await readServiceState(), now)) {
        return { blocks: Object.fromEntries(items.map(item => [item.key.slice(widget.id.length + 1), missingServiceView(now)])) };
    }
    const { byKey, outcome } = await requestItems(items);
    const locale = i18n.language || 'en';
    const blocks: Record<string, unknown> = {};
    for (const item of items) {
        const blockId = item.key.slice(widget.id.length + 1);
        const block = widget.schema.blocks.find((b): b is DataBlock => b.type === 'data' && b.id === blockId);
        if (!block) continue;
        const answer = byKey.get(item.key);
        const view = answer?.ok
            ? formatDataView(block, answer.data, Date.parse(answer.fetched_at ?? '') || now, locale, answer.stale)
            : null;
        blocks[blockId] = view ?? (outcome === 'missing' ? missingServiceView(now) : { unavailable: true, fetchedAt: 0, triedAt: now });
    }
    return { blocks };
};

let running: Promise<void> = Promise.resolve();

export const refreshWidgetData = (options: { force?: boolean } = {}): Promise<void> => {
    running = running.then(async () => {
        const widgets = (await listWidgets()).filter(widget => usesServerData(widget.schema));
        if (!widgets.length) return;
        const meta = await readMeta();
        const now = Date.now();
        // No data service on the server: nothing is asked until it is time to check again.
        const knownMissing = serviceKnownMissing(await readServiceState(), now);
        const items = knownMissing
            ? dueDataItems(widgets, {}, now, true)
            : dueDataItems(widgets, meta, now, options.force);
        if (!items.length) return;

        const { byKey, outcome } = knownMissing
            ? { byKey: new Map<string, DataResponseItem>(), outcome: 'missing' as ServiceOutcome }
            : await requestItems(items);
        const locale = i18n.language || 'en';

        for (const widget of widgets) {
            const asked = items.filter(item => item.key.startsWith(`${widget.id}:`));
            if (!asked.length) continue;
            const stored = await getWidgetData(widget.id);
            const blocks = { ...stored.blocks };
            for (const item of asked) {
                const blockId = item.key.slice(widget.id.length + 1);
                const block = widget.schema.blocks.find((b): b is DataBlock => b.type === 'data' && b.id === blockId);
                const answer = byKey.get(item.key) ?? null;
                if (!knownMissing) meta[item.key] = { triedAt: now, nextAt: nextRefreshAt(answer, now), params: paramsSignature(item) };
                if (!block) continue;
                if (answer?.ok) {
                    const fetchedAt = Date.parse(answer.fetched_at ?? '') || now;
                    const view = formatDataView(block, answer.data, fetchedAt, locale, answer.stale);
                    if (view) blocks[blockId] = view;
                } else if (blocks[blockId] && typeof blocks[blockId] === 'object' && !(blocks[blockId] as { unavailable?: boolean }).unavailable) {
                    blocks[blockId] = { ...(blocks[blockId] as object), stale: true };
                } else if (outcome === 'missing') {
                    // The server has no data service: a short "Data not available", not "loading".
                    blocks[blockId] = missingServiceView(now);
                } else {
                    // Nothing shown yet: say so honestly (and when it was tried), not "open Vaulto".
                    blocks[blockId] = { unavailable: true, fetchedAt: 0, triedAt: now };
                }
            }
            // Blocks no longer in the widget are dropped.
            for (const key of Object.keys(blocks)) {
                if (!widget.schema.blocks.some(b => b.type === 'data' && b.id === key)) delete blocks[key];
            }
            await setWidgetData(widget.id, { blocks }).catch(() => undefined);
        }
        await AsyncStorage.setItem(META_KEY, JSON.stringify(meta)).catch(() => undefined);
    }).catch(() => undefined);
    return running;
};
