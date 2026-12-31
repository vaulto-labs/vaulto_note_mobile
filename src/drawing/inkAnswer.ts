/** Keep a tablet's reply opposite the selection, even after applying an edit clears it. */
export const inkPanelSide = (
    selection: { x: number; width: number } | null,
    visible: { x: number; width: number } | undefined,
): 'left' | 'right' => selection && visible && selection.x + selection.width / 2 > visible.x + visible.width / 2
    ? 'left' : 'right';

/** The gateway uses this code when it could not produce an ink answer. */
export const isInkEmptyResponse = (body: unknown): boolean =>
    !!body && typeof body === 'object'
    && (body as { detail?: { code?: unknown } }).detail?.code === 'ink_empty_result';

/** Ignore whitespace and invisible formatting characters when checking for content. */
export const hasInkText = (text: string): boolean =>
    !!text.replace(/[\s\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe0e\ufe0f\ufeff]/g, '');

/** An answer is useful only if it says something or actually changes the page or note. */
export const hasInkResult = (reply: string, changed: boolean, noteWritten: boolean): boolean =>
    hasInkText(reply) || changed || noteWritten;

type HistoryTurn = { role: 'user' | 'assistant'; text: string; noteText?: string; error?: boolean };

/** Errors are UI messages and must never be sent back as assistant answers. */
export const inkHistory = (turns: HistoryTurn[]) => turns
    .filter((turn) => !turn.error && hasInkText(turn.text))
    .slice(-8)
    .map((turn) => ({ role: turn.role, content: turn.noteText ? `${turn.text}\n${turn.noteText}` : turn.text }));

/** The on-device model may return JSON or plain text. Empty JSON is not a reply. */
export const parseDeviceInkAnswer = (raw: string): { reply: string; note: string } => {
    const trimFormatting = (value: string) => value.replace(/^[\s\u200b-\u200f\u2060\ufeff]+|[\s\u200b-\u200f\u2060\ufeff]+$/g, '');
    const source = trimFormatting(raw);
    const text = trimFormatting(source.replace(/^```[a-z]*\s*|\s*```$/gi, ''));
    try {
        const parsed = JSON.parse(text);
        return {
            reply: typeof parsed?.reply === 'string' ? parsed.reply : '',
            note: typeof parsed?.note === 'string' ? parsed.note : '',
        };
    } catch {
        // A truncated object or a failed JSON fence must not be shown as prose.
        if (/^\{/.test(text) || /^\[\s*(?:["{\[\d-]|true\b|false\b|null\b|$)/.test(text)
            || /"(?:reply|note)"\s*:/.test(text) || /^```json\b/i.test(source)) {
            return { reply: '', note: '' };
        }
        return { reply: text, note: '' };
    }
};
