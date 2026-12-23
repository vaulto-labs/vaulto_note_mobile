/**
 * Which texts this device has sent to the server, by the time each text was
 * written (content_updated_at): no words, no hashes. When the reply to a push is
 * lost and typing goes on, the next push conflicts with this device's own
 * earlier text, and that is not another device's edit. Pure: no React Native
 * imports.
 */

/** Note id -> times (ms) of the last texts sent, oldest first. */
export type SentTexts = Record<string, number[]>;

const TEXTS_PER_NOTE = 6;
const MAX_NOTES = 300;

type SentChange = {
    id: string;
    deleted?: boolean;
    client_updated_at: string;
    content_updated_at?: string | null;
};

/** The date the server stores: ours, never later than the change itself. */
const storedTextTime = (change: SentChange): number => {
    const changed = Date.parse(change.client_updated_at);
    const written = Date.parse(change.content_updated_at ?? '');
    return Number.isNaN(written) ? changed : Math.min(written, changed);
};

/** The list with these changes added; the notes sent last are kept. */
export const withSentTexts = (sent: SentTexts, changes: SentChange[]): SentTexts => {
    const next = new Map(Object.entries(sent));
    for (const change of changes) {
        if (change.deleted) continue;
        const time = storedTextTime(change);
        if (Number.isNaN(time)) continue;
        const times = (next.get(change.id) ?? []).filter((known) => known !== time);
        next.delete(change.id);
        next.set(change.id, [...times, time].slice(-TEXTS_PER_NOTE));
    }
    return Object.fromEntries([...next].slice(-MAX_NOTES));
};

/** Whether the server's text is one this device sent. Unknown counts as not. */
export const isOwnSentText = (
    sent: SentTexts,
    note: { id: string; content_updated_at?: string | null },
): boolean => {
    const time = Date.parse(note.content_updated_at ?? '');
    return !Number.isNaN(time) && (sent[note.id] ?? []).includes(time);
};

/** Stored JSON back to a list; anything damaged is an empty list. */
export const parseSentTexts = (raw: string | null): SentTexts => {
    try {
        const value = JSON.parse(raw ?? '');
        if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
        return Object.fromEntries(Object.entries(value).filter(([, times]) => Array.isArray(times))) as SentTexts;
    } catch {
        return {};
    }
};
