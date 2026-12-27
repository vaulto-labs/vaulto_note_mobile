import { formatAppDateTime } from './dateFormat';

/**
 * The title of the local copy kept when a sync retry replaces another
 * device's text. A note with a title keeps it after the "↔"; an untitled one
 * says what the copy is and when the other device saved it, in the app's
 * language ("↔ Version from another device, 23 December, 10:14"), never the
 * server's raw timestamp. Pure, so tests can load it.
 */

export const CONFLICT_COPY_MARK = '↔';

const DEFAULT_LABEL = 'Version from another device, {{date}}';

type Translate = (key: string, fallback: string, options: { date: string }) => string | undefined | null;

/**
 * Server timestamps carry microseconds ("2026-12-23T10:14:24.860000+00:00"),
 * which not every JS engine parses: keep milliseconds.
 */
export const parseServerTime = (value: string | null | undefined): Date | null => {
    if (!value) return null;
    const trimmed = String(value).trim().replace(/(\.\d{3})\d+/, '$1');
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date;
};

export const conflictCopyTitle = (params: {
    title?: string | null;
    localTitle?: string | null;
    savedAt?: string | null;
    language?: string;
    translate?: Translate;
    now?: Date;
}): string => {
    const named = (params.title || '').trim() || (params.localTitle || '').trim();
    if (named) return `${CONFLICT_COPY_MARK} ${named}`;
    const now = params.now ?? new Date();
    const when = parseServerTime(params.savedAt) ?? now;
    const date = formatAppDateTime(when, params.language, now);
    let label: string | undefined | null;
    try {
        label = params.translate?.('notes.conflictCopyTitle', DEFAULT_LABEL, { date });
    } catch {
        label = null;
    }
    // An i18n that is not ready returns nothing or the bare key.
    if (!label || label === 'notes.conflictCopyTitle') label = DEFAULT_LABEL.replace('{{date}}', date);
    return `${CONFLICT_COPY_MARK} ${label}`;
};
