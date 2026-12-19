/**
 * A new note opens with the keyboard up on a hidden "primer" input, because
 * Android does not raise the keyboard for a WebView focused from code. Once the
 * editor page is ready the primer hands over: what was typed into it goes into
 * the note and the editor takes focus.
 *
 * The handover used to happen a fixed 350 ms after the page was ready, in the
 * middle of a burst of typing: keystrokes that arrived while focus moved from
 * the primer to the WebView went nowhere, and a fast typist lost the tail of
 * the first words (smoke test of 1.0.126, "Smoke126 quick typ|e Kiwi ...").
 * The handover now waits for a pause in the typing (never longer than
 * `maxWaitMs`), and primer text that still arrives after it is forwarded.
 */

export const PRIMER_MIN_DELAY_MS = 350;
export const PRIMER_QUIET_MS = 600;
export const PRIMER_MAX_WAIT_MS = 3000;

export interface PrimerHandoffTiming {
    now: number;
    /** When the editor page reported ready. */
    readyAt: number;
    /** Last change of the primer's text, or null when nothing was typed. */
    lastTypedAt: number | null;
    minDelayMs?: number;
    quietMs?: number;
    maxWaitMs?: number;
}

/** Milliseconds to wait before handing over; 0 means now. */
export const primerHandoffWait = ({
    now,
    readyAt,
    lastTypedAt,
    minDelayMs = PRIMER_MIN_DELAY_MS,
    quietMs = PRIMER_QUIET_MS,
    maxWaitMs = PRIMER_MAX_WAIT_MS,
}: PrimerHandoffTiming): number => {
    const earliest = readyAt + minDelayMs;
    // A user who never pauses still gets the editor; late text is forwarded.
    const latest = readyAt + Math.max(minDelayMs, maxWaitMs);
    const quietAt = lastTypedAt === null ? earliest : lastTypedAt + quietMs;
    const handoffAt = Math.min(Math.max(earliest, quietAt), latest);
    return Math.max(0, handoffAt - now);
};

/**
 * What to type into the note for the primer's `current` text, given the text
 * already typed into it (`forwarded`). Only an extension is forwarded: when
 * the keyboard rewrote earlier text (autocorrect), that part is already in the
 * note and is not typed twice.
 */
export const primerTextToForward = (
    forwarded: string,
    current: string,
): { insert: string; forwarded: string } => {
    if (current.length > forwarded.length && current.startsWith(forwarded)) {
        return { insert: current.slice(forwarded.length), forwarded: current };
    }
    return { insert: '', forwarded: current };
};
