/**
 * Saved widgets and the native home-screen side (AiWidgetsModule.kt). On
 * Android the native store is the only copy: what the home screen draws and
 * what the app lists cannot drift apart. Elsewhere (no home-screen widgets
 * yet) the list lives in AsyncStorage so the builder and preview still work.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import { AppState, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import type { WidgetSnapshot } from './widgetSnapshot';
import { actionHref, validateWidgetSchema, type WidgetAction, type WidgetSchema } from './widgetSchema';

type NativeAiWidgets = {
    saveWidget(id: string, payload: string): Promise<boolean>;
    deleteWidget(id: string): Promise<boolean>;
    listWidgets(): Promise<Array<{ id: string; payload: string; placed: number }>>;
    getState(id: string): Promise<string>;
    setStrings(strings: string): Promise<boolean>;
    isPinSupported(): Promise<boolean>;
    requestPin(id: string, size: string): Promise<boolean>;
    bindWidget(appWidgetId: number, id: string): Promise<boolean>;
    setSnapshot(id: string, snapshot: string | null): Promise<boolean>;
    getSnapshot(id: string): Promise<string | null>;
    getCalendarEvents?(from: number, to: number): Promise<string | null>;
    setData(id: string, data: string | null): Promise<boolean>;
    getData(id: string): Promise<string | null>;
    takeTicks(): Promise<string>;
    refreshAll(): Promise<boolean>;
    clearSnapshots(): Promise<boolean>;
};

const native: NativeAiWidgets | undefined = Platform.OS === 'android'
    ? (NativeModules.AiWidgets as NativeAiWidgets | undefined)
    : undefined;

export const homeScreenWidgetsAvailable = () => !!native;

const STORAGE_KEY = 'vaulto_widgets_v1';

export type SavedWidget = {
    id: string;
    schema: WidgetSchema;
    /** The words it was made from, for "change in words". Never note text. */
    prompt?: string;
    createdAt: number;
    updatedAt: number;
    /** How many of it are on the home screen. */
    placed: number;
};

type StoredPayload = { schema: unknown; prompt?: string; createdAt?: number; updatedAt?: number };

/** Actions carry the link the native side opens, built and encoded here (tested in TS). */
const withHrefs = (schema: WidgetSchema) => ({
    ...schema,
    blocks: schema.blocks.map(block => block.type !== 'buttons' ? block : {
        ...block,
        buttons: block.buttons.map(button => ({
            ...button,
            action: { ...button.action, href: actionHref(button.action) } as WidgetAction & { href: string },
        })),
    }),
});

const fromPayload = (id: string, payload: string, placed: number): SavedWidget | null => {
    try {
        const stored = JSON.parse(payload) as StoredPayload;
        // Re-validated on read: a schema from an older version is normalised or dropped.
        const result = validateWidgetSchema(stored.schema);
        if (!result.ok) return null;
        return {
            id,
            schema: result.schema,
            prompt: typeof stored.prompt === 'string' ? stored.prompt : undefined,
            createdAt: Number(stored.createdAt) || 0,
            updatedAt: Number(stored.updatedAt) || 0,
            placed,
        };
    } catch {
        return null;
    }
};

const readLocal = async (): Promise<Record<string, string>> => {
    try {
        return JSON.parse((await AsyncStorage.getItem(STORAGE_KEY)) || '{}') as Record<string, string>;
    } catch {
        return {};
    }
};

export async function listWidgets(): Promise<SavedWidget[]> {
    const rows = native
        ? await native.listWidgets()
        : Object.entries(await readLocal()).map(([id, payload]) => ({ id, payload, placed: 0 }));
    return rows
        .map(row => fromPayload(row.id, row.payload, row.placed))
        .filter((item): item is SavedWidget => !!item)
        .sort((a, b) => b.updatedAt - a.updatedAt);
}

export const newWidgetId = () => `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export async function saveWidget(widget: { id: string; schema: WidgetSchema; prompt?: string; createdAt?: number }): Promise<void> {
    const now = Date.now();
    const payload = JSON.stringify({
        schema: withHrefs(widget.schema),
        prompt: widget.prompt?.slice(0, 1000),
        createdAt: widget.createdAt || now,
        updatedAt: now,
    });
    if (native) {
        await native.saveWidget(widget.id, payload);
        return;
    }
    const all = await readLocal();
    all[widget.id] = payload;
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

export async function deleteWidget(id: string): Promise<void> {
    if (native) {
        await native.deleteWidget(id);
        return;
    }
    const all = await readLocal();
    delete all[id];
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

/** Tap state of counters/checklists/phrases, for the preview: { "<block>:v": 3, ... }. */
export async function getWidgetState(id: string): Promise<Record<string, unknown>> {
    if (!native) return {};
    try {
        return JSON.parse(await native.getState(id)) as Record<string, unknown>;
    } catch {
        return {};
    }
}

export async function isPinSupported(): Promise<boolean> {
    if (!native || Number(Platform.Version) < 26) return false;
    try {
        return await native.isPinSupported();
    } catch {
        return false;
    }
}

/** True when the launcher's dialog was shown (not that it was accepted). */
/** Places the widget in one of the launcher's sizes (src/widgets/widgetLayout.ts LAYOUT_SIZES). */
export async function pinWidget(id: string, size: 'tiny' | WidgetSchema['size']): Promise<boolean> {
    if (!native) return false;
    try {
        return await native.requestPin(id, size);
    } catch {
        return false;
    }
}

export async function bindWidget(appWidgetId: number, id: string): Promise<boolean> {
    if (!native) return false;
    try {
        return await native.bindWidget(appWidgetId, id);
    } catch {
        return false;
    }
}

export async function setWidgetSnapshot(id: string, snapshot: object | null): Promise<void> {
    if (!native) return;
    await native.setSnapshot(id, snapshot ? JSON.stringify(snapshot) : null);
}

export type PreviewEvent = { title: string; begin: number; allDay: boolean };

/** The phone calendar's events from now on for previews, as the widget reads them; null without access. */
export async function getCalendarEvents(from: number, to: number): Promise<PreviewEvent[] | null> {
    if (!native?.getCalendarEvents) return null;
    try {
        const raw = await native.getCalendarEvents(from, to);
        const parsed = raw ? JSON.parse(raw) : null;
        return Array.isArray(parsed) ? parsed as PreviewEvent[] : null;
    } catch {
        return null;
    }
}

/** What the home screen shows now for note blocks (to avoid wiping it while notes are locked). */
export async function getWidgetSnapshot(id: string): Promise<WidgetSnapshot | null> {
    if (!native) return null;
    try {
        const raw = await native.getSnapshot(id);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' && parsed.blocks ? parsed as WidgetSnapshot : null;
    } catch {
        return null;
    }
}

/** Rates, weather, news ready to show: { blocks: { <blockId>: DataView } }. */
export async function getWidgetData(id: string): Promise<{ blocks: Record<string, unknown> }> {
    try {
        const raw = native ? await native.getData(id) : await AsyncStorage.getItem(`${STORAGE_KEY}:data:${id}`);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' && parsed.blocks ? parsed : { blocks: {} };
    } catch {
        return { blocks: {} };
    }
}

export async function setWidgetData(id: string, data: { blocks: Record<string, unknown> }): Promise<void> {
    if (native) {
        await native.setData(id, JSON.stringify(data));
        return;
    }
    await AsyncStorage.setItem(`${STORAGE_KEY}:data:${id}`, JSON.stringify(data));
}

/** Tasks ticked on the home screen since the last call (the app writes them into the notes). */
export async function takeWidgetTicks(): Promise<{ n: string; t: string }[]> {
    if (!native) return [];
    try {
        const parsed = JSON.parse(await native.takeTicks());
        return Array.isArray(parsed)
            ? parsed.filter(item => item && typeof item.n === 'string' && typeof item.t === 'string')
            : [];
    } catch {
        return [];
    }
}

/** Redraw every placed widget (after calendar access was granted). */
export async function refreshAllWidgets(): Promise<void> {
    await native?.refreshAll().catch(() => undefined);
}

/** Resolves once the app is in front again (and a moment after), at most after 3 s. */
export const untilAppActive = (settleMs = 400): Promise<void> => new Promise(resolve => {
    let done = false;
    const finish = () => {
        if (done) return;
        done = true;
        subscription.remove();
        clearTimeout(timeout);
        setTimeout(resolve, settleMs);
    };
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') finish(); });
    const timeout = setTimeout(finish, 3000);
    if (AppState.currentState === 'active') finish();
});

/**
 * Calendar widgets read the phone's events on the phone. Asked only when
 * someone saves such a widget; a refusal leaves the widget saying how to allow it.
 */
export async function ensureCalendarAccess(): Promise<boolean> {
    if (Platform.OS !== 'android') return false;
    try {
        const permission = PermissionsAndroid.PERMISSIONS.READ_CALENDAR;
        if (await PermissionsAndroid.check(permission)) return true;
        const granted = (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED;
        // The answer can come while the system dialog is still closing (dismissed by a
        // tap outside it); a pin request sent then is dropped by the launcher.
        await untilAppActive();
        if (granted) await refreshAllWidgets();
        return granted;
    } catch {
        return false;
    }
}

/** Sign-out, encryption reset: no note text stays on the home screen. */
export async function clearWidgetSnapshots(): Promise<void> {
    if (!native) return;
    try {
        await native.clearSnapshots();
    } catch {
        // Nothing to clear.
    }
}

const NATIVE_KEYS = [
    'setup', 'missing', 'today', 'reset', 'openApp', 'countsOnly', 'noTasks', 'noNotes', 'updated', 'loadData', 'dataUnavailable', 'dataMissing', 'loading',
    'noMeetings', 'noPlans', 'noEvents', 'calendarOff', 'now', 'inMinutes', 'allDay', 'recordMeeting', 'meetingTag',
    'planCount', 'eventCount', 'markDone', 'decrease', 'increase', 'done', 'notDone',
] as const;

/** Words the widgets show, in the app's language (the home screen cannot ask i18next). */
export async function pushWidgetStrings(): Promise<void> {
    if (!native) return;
    const lang = (i18n.language || 'en').split('-')[0];
    const strings: Record<string, unknown> = { lang };
    for (const key of NATIVE_KEYS) {
        const value = i18n.t(`widgets.native.${key}`, { defaultValue: '' });
        if (value) strings[key] = value;
    }
    // Plural forms of "days" for the device's plural rules (android.icu PluralRules).
    const days: Record<string, string> = {};
    const own = (i18n.getResource(lang, 'translation', 'widgets.native') ?? {}) as Record<string, unknown>;
    const english = (i18n.getResource('en', 'translation', 'widgets.native') ?? {}) as Record<string, unknown>;
    for (const source of [english, own]) {
        for (const [key, value] of Object.entries(source)) {
            if (key.startsWith('days_') && typeof value === 'string') days[key.slice(5)] = value;
        }
    }
    strings.days = days;
    try {
        await native.setStrings(JSON.stringify(strings));
    } catch {
        // Widgets keep their English defaults.
    }
}
