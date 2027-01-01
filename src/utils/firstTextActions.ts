/**
 * When to show the "Find tasks · Improve text" strip under a note's text.
 * New people never found the AI actions in the ⋮ menu (retention playbook
 * 2026-12-19, item 3), so the first few notes with real text offer them once.
 * Pure, so the rules are tested without a phone: tests/firstTextActions.test.cjs.
 *
 * - Only for the first FIRST_TEXT_ACTIONS_NOTES notes with real text; a later
 *   note ends the offer for good (reopening one of the first ones included).
 * - Using either action, or closing the strip, ends it for good too: the
 *   person now knows where the actions are, or does not want them.
 * - Someone who already made more than that many notes before this version
 *   never sees it.
 *
 * "Remind me tomorrow" above them (utils/noteReminder.ts) is an offer of its
 * own: under the same first notes, from shorter text, and used or not it does
 * not end the AI actions, nor they it. × ends both.
 */

type FirstTextOffer = {
    /** Notes the offer was shown under, oldest first. */
    noteIds: string[];
    /** The offer is over: used, closed or past its notes. */
    done: boolean;
};

/** The AI actions, and the reminder beside them. */
export type FirstTextActionsState = FirstTextOffer & { remind: FirstTextOffer };

export const EMPTY_FIRST_TEXT_ACTIONS_STATE: FirstTextActionsState = { noteIds: [], done: false, remind: { noteIds: [], done: false } };

/** The strip is offered under this many notes, then never again. */
export const FIRST_TEXT_ACTIONS_NOTES = 3;
/** Less text than this is a microphone check or a title, nothing to find tasks in. */
export const FIRST_TEXT_MIN_CHARS = 40;
/** "Call the dentist tomorrow" is enough to be reminded of. */
export const FIRST_REMINDER_MIN_CHARS = 20;

/** Stored JSON from any version, or nothing: never throws. */
export const parseFirstTextActionsState = (raw: string | null | undefined): FirstTextActionsState | null => {
    if (!raw) return null;
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object') return null;
        const offer = (from: { noteIds?: unknown; done?: unknown }): FirstTextOffer => ({
            noteIds: Array.isArray(from.noteIds)
                ? from.noteIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
                    .slice(0, FIRST_TEXT_ACTIONS_NOTES)
                : [],
            done: from.done === true,
        });
        // Stored before the reminder existed: it goes on where the AI actions are.
        const remind = value.remind && typeof value.remind === 'object' ? value.remind : value;
        return { ...offer(value), remind: offer(remind) };
    } catch {
        return null;
    }
};

/**
 * The state to start from: the stored one, or for a first run a fresh one,
 * already over if the person had more real notes than the offer covers.
 */
export const initialFirstTextActionsState = (
    stored: FirstTextActionsState | null,
    earlierTranscriptions: number,
): FirstTextActionsState => {
    if (stored) return stored;
    return earlierTranscriptions > FIRST_TEXT_ACTIONS_NOTES
        ? { noteIds: [], done: true, remind: { noteIds: [], done: true } }
        : EMPTY_FIRST_TEXT_ACTIONS_STATE;
};

/** Enough words to act on, with formatting and blank lines ignored. */
export const hasReadyText = (plainText: string | null | undefined, minChars = FIRST_TEXT_MIN_CHARS): boolean =>
    (plainText ?? '').replace(/\s+/g, ' ').trim().length >= minChars;

export type FirstTextActionsContext = {
    noteId: string | null | undefined;
    /** The note holds real text (hasReadyText). */
    ready: boolean;
    /** Something else owns the moment: transcribing, typing, AI at work, a protected note. */
    busy: boolean;
};

/**
 * Whether the offer shows now, and the state to store (the same object when
 * nothing changed, so the caller writes only on a change).
 */
const offerDecision = <Offer extends FirstTextOffer>(
    state: Offer,
    context: FirstTextActionsContext,
): { show: boolean; next: Offer } => {
    if (state.done || !context.noteId || !context.ready) return { show: false, next: state };
    if (state.noteIds.includes(context.noteId)) return { show: !context.busy, next: state };
    // Only a note it would really appear under counts as one of the first.
    if (context.busy) return { show: false, next: state };
    if (state.noteIds.length >= FIRST_TEXT_ACTIONS_NOTES) {
        return { show: false, next: { ...state, done: true } };
    }
    return { show: true, next: { ...state, noteIds: [...state.noteIds, context.noteId] } };
};

/** The AI actions. */
export const firstTextActionsDecision = (
    state: FirstTextActionsState,
    context: FirstTextActionsContext,
): { show: boolean; next: FirstTextActionsState } => offerDecision(state, context);

/** The reminder; `ready` counts from FIRST_REMINDER_MIN_CHARS. */
export const firstReminderDecision = (
    state: FirstTextActionsState,
    context: FirstTextActionsContext,
): { show: boolean; next: FirstTextActionsState } => {
    const { show, next } = offerDecision(state.remind, context);
    return { show, next: next === state.remind ? state : { ...state, remind: next } };
};

/** An AI action was used: they are never offered again. */
export const finishFirstTextActions = (state: FirstTextActionsState): FirstTextActionsState =>
    state.done ? state : { ...state, done: true };

/** The strip was closed: neither the AI actions nor the reminder is offered again. */
export const closeFirstTextStrip = (state: FirstTextActionsState): FirstTextActionsState =>
    state.done && state.remind.done ? state : { ...state, done: true, remind: { ...state.remind, done: true } };

// Scripts written without spaces (Japanese, Chinese, Korean) break between
// characters by design: no word there must be kept whole.
const NO_SPACE_SCRIPT = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * The part of a chip label that must never break inside: its longest word
 * ("verbessern" in "Text verbessern"). Empty for scripts without spaces.
 */
export const longestUnbreakableWord = (label: string): string => {
    if (NO_SPACE_SCRIPT.test(label)) return '';
    return label.trim().split(/\s+/).reduce((longest, word) => (word.length > longest.length ? word : longest), '');
};

export type FirstTextChipsLayout = {
    /** Narrowest each chip may get: its longest word on one line, plus the icon and padding. */
    chipMinWidths: number[];
    /**
     * Even at those widths the chips do not fit side by side (a long language
     * with a large font): one chip per line, × still at the end of the row.
     */
    stacked: boolean;
};

/**
 * How the chips share the row so a label breaks only between words. The
 * chips shrink (their labels go to two lines) but never below their longest
 * word: Android otherwise cuts the word ("Text verbe / ssern"). Null until
 * everything is measured: the plain shrinking row meanwhile.
 */
export const firstTextChipsLayout = ({ areaWidth, wordWidths, chrome, gap }: {
    /** The width the chips share (the row without × and the mic). */
    areaWidth: number | null | undefined;
    /** Measured one-line width of each chip's longest word (0 for none). */
    wordWidths: ReadonlyArray<number | null | undefined>;
    /** A chip's own width around its label: padding, icon and their gap. */
    chrome: number;
    /** Between the chips. */
    gap: number;
}): FirstTextChipsLayout | null => {
    if (!areaWidth || areaWidth <= 0 || wordWidths.some((width) => width == null || !Number.isFinite(width))) return null;
    // Rounded up with a pixel to spare: a label measured a fraction too narrow breaks again.
    const chipMinWidths = wordWidths.map((width) => (width! > 0 ? Math.ceil(width!) + 1 + chrome : 0));
    const needed = chipMinWidths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, chipMinWidths.length - 1);
    return { chipMinWidths, stacked: needed > areaWidth };
};
