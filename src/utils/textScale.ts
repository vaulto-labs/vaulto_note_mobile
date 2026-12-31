/**
 * The system's text size within limits: at the largest sizes (iOS goes past
 * three times) a title filled the screen, words broke in the middle and a
 * duration was cut out of its badge.
 */

/** Lines that are read. */
export const TEXT_MAX_SCALE = 2;
/** Large already, or in a small place: titles, dates, chips, labels. */
export const TITLE_MAX_SCALE = 1.4;
/** One label in a button of a fixed size. */
export const BUTTON_MAX_SCALE = 1.2;

const EDITOR_MAX_SIZE = 40;

/**
 * The size of the note's text: the one chosen in the app, scaled as the system
 * asks. Never cut below what was chosen, only the enlargement is limited.
 */
export const editorTextSize = (chosen: number, fontScale: number): number => {
    const scale = Math.min(Math.max(fontScale || 1, 0.85), TEXT_MAX_SCALE);
    return Math.round(scale <= 1 ? chosen * scale : Math.max(chosen, Math.min(chosen * scale, EDITOR_MAX_SIZE)));
};
