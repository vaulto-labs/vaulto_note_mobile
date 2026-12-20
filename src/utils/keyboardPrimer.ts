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
 * content (saved, one note). Empty, it hands over as soon as the page is
 * ready; with text, only at a pause (1.2 s) at the end of a word, and text that
 * still reaches it during the handover is forwarded.
 */

export const PRIMER_QUIET_MS = 1200;

export interface PrimerHandoffTiming {
    now: number;
    /** The primer's text. */
    text: string;
    /** Last change of the primer's text, or null when nothing was typed. */
    lastTypedAt: number | null;
    quietMs?: number;
}

/**
 * Whether the keyboard is done with the word in front of the caret. Keyboards
 * (Gboard, AOSP) keep the word being typed "composing" until a space, a line
 * break or punctuation; a handover in the middle of one carried the composing
 * word on into the editor while the primer had already handed its start over,
 * and the note began with that start twice ("XXray", redroid check of f74097a).
 */
export const primerTextAtWordBoundary = (text: string): boolean => (
    text === '' || /[\s.,;:!?…)\]}"'»”’-]$/u.test(text)
);

/**
 * Milliseconds to wait before handing over (the editor page is ready); 0 means
 * now, null means not until more is typed. An empty primer hands over at once.
 * With text, the handover waits for a pause in the typing and for the end of a
 * word. There is no upper bound: the primer shows and saves what is typed, so
 * a user who never pauses loses nothing by staying in it, while moving focus
 * mid-burst dropped keys and moving it mid-word doubled the word's start.
 */
export const primerHandoffWait = ({
    now,
    text,
    lastTypedAt,
    quietMs = PRIMER_QUIET_MS,
}: PrimerHandoffTiming): number | null => {
    if (text === '' || lastTypedAt === null) {
        return 0;
    }
    if (!primerTextAtWordBoundary(text)) {
        return null;
    }
    return Math.max(0, lastTypedAt + quietMs - now);
};

export const PRIMER_SETTLE_MIN_MS = 250;
export const PRIMER_SETTLE_QUIET_MS = 150;
export const PRIMER_SETTLE_MAX_MS = 1000;

/**
 * Milliseconds to wait before the primer's text is read for a save; 0 means
 * read it now. Keys typed just before a back press reach the primer after the
 * back press when the app is busy (redroid check of 4665fcd: "Nca bravo" saved
 * of "Nca bravo charlie delta"), so a save waits a little for the text to stop
 * changing, and never longer than PRIMER_SETTLE_MAX_MS.
 */
export const primerSettleWait = ({
    now,
    startedAt,
    lastTypedAt,
}: { now: number; startedAt: number; lastTypedAt: number | null }): number => {
    const elapsed = now - startedAt;
    if (elapsed >= PRIMER_SETTLE_MAX_MS) {
        return 0;
    }
    const minLeft = PRIMER_SETTLE_MIN_MS - elapsed;
    const quietLeft = lastTypedAt === null ? 0 : PRIMER_SETTLE_QUIET_MS - (now - lastTypedAt);
    return Math.min(Math.max(0, minLeft, quietLeft), PRIMER_SETTLE_MAX_MS - elapsed);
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
