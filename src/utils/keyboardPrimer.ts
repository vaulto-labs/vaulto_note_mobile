/**
 * A new note opens with the keyboard up on a "primer" input, because Android
 * does not raise the keyboard for a WebView focused from code. Once the editor
 * page is ready the primer hands over: what was typed into it goes into the
 * note and the editor takes focus.
 *
 * History (smoke test of 1.0.126, then the APK check of the first fix):
 * - The handover happened a fixed 350 ms after the page was ready, in the
 *   middle of a burst of typing: keystrokes that arrived while focus moved went
 *   nowhere, and a fast typist lost the tail of the first words.
 * - Waiting for a pause fixed the timing, but the primer was an invisible 1×1
 *   field: everything typed before the handover stayed invisible ("Start
 *   typing…" for 10+ s on a slow page) until the editor was tapped.
 *
 * Now the primer is a visible field laid over the editor in the same font, so
 * what is typed shows at once; its text is reported to the screen as the note
 * content (saved, one note); it hands over only at a pause in the typing, and
 * text that still reaches it during the handover is forwarded.
 */

export const PRIMER_MIN_DELAY_MS = 350;
export const PRIMER_QUIET_MS = 1000;

export interface PrimerHandoffTiming {
    now: number;
    /** When the editor page reported ready. */
    readyAt: number;
    /** Last change of the primer's text, or null when nothing was typed. */
    lastTypedAt: number | null;
    minDelayMs?: number;
    quietMs?: number;
}

/**
 * Milliseconds to wait before handing over; 0 means now. There is no upper
 * bound: the primer shows and saves what is typed, so a user who never pauses
 * loses nothing by staying in it, while moving focus mid-burst drops keys.
 */
export const primerHandoffWait = ({
    now,
    readyAt,
    lastTypedAt,
    minDelayMs = PRIMER_MIN_DELAY_MS,
    quietMs = PRIMER_QUIET_MS,
}: PrimerHandoffTiming): number => {
    const earliest = readyAt + minDelayMs;
    const quietAt = lastTypedAt === null ? earliest : lastTypedAt + quietMs;
    return Math.max(0, Math.max(earliest, quietAt) - now);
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

const escapeHtml = (value: string): string => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** The primer's plain text as editor HTML: one paragraph per line. */
export const primerTextToHtml = (text: string): string => {
    if (!text) {
        return '<p></p>';
    }
    return text
        .split(/\r\n|\r|\n/)
        .map((line) => (line ? `<p>${escapeHtml(line)}</p>` : '<p></p>'))
        .join('');
};

const comparable = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Whether a report of the editor's text already holds what the primer handed
 * over. Until it does, a report is older than the primer's text (the empty
 * page, a page still loading) and must not replace it.
 */
export const editorTextCoversPrimer = (editorText: string, primerText: string): boolean => (
    comparable(editorText).startsWith(comparable(primerText))
);
