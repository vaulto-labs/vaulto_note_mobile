/**
 * Bringing the editor page back when its WebView dies or never starts. Under
 * memory pressure Android kills the WebView's renderer (or the sandboxed
 * renderer never attaches: "start timeout"); the editor then stayed blank for
 * good: no text, no hint, no typing, while the note itself was safe. The
 * editor mounts a new WebView and puts the note's text back into it, a couple
 * of times on its own, then offers "Reload editor". Pure: tested under node.
 */

/** Why the page is being replaced. */
export type EditorRecoveryCause =
    /** The renderer process was killed or crashed (onRenderProcessGone / onContentProcessDidTerminate). */
    | 'processGone'
    /** The page never said its editor exists (tentap's editor-ready) in time. */
    | 'readyTimeout';

/** New pages mounted without the person asking, before "Reload editor" is offered. */
export const MAX_AUTOMATIC_REMOUNTS = 2;

/**
 * A page that stayed up this long after it got ready counts as working: a
 * later death starts the count again (one kill in an hour is not a crash loop).
 */
export const STABLE_PAGE_MS = 60_000;

/**
 * How long page number `generation` (0 = the first) has to get ready. The first
 * load on a busy phone takes a few seconds; a page that needs this long is not
 * coming. Later pages get longer: the phone is clearly short of memory.
 */
const READY_TIMEOUTS_MS = [15_000, 25_000];
export const editorReadyTimeout = (generation: number): number =>
    READY_TIMEOUTS_MS[Math.min(Math.max(0, Math.floor(generation)), READY_TIMEOUTS_MS.length - 1)];

/**
 * A page whose document did load (the WebView's onLoadEnd: its renderer is
 * alive) but whose editor is slow to start on a loaded phone (seen at ~30 s
 * on a busy emulator) gets this long in all before it is replaced: a new page
 * would only start that work over. A renderer that never attached ("start
 * timeout") never loads the document and is replaced at editorReadyTimeout.
 */
export const LOADED_PAGE_READY_MS = 45_000;

/**
 * When the ready watchdog fires `elapsedMs` after the page was mounted: how
 * much longer to wait (0: replace it now).
 */
export const editorReadyExtension = (documentLoaded: boolean, elapsedMs: number): number =>
    documentLoaded ? Math.max(0, LOADED_PAGE_READY_MS - Math.max(0, elapsedMs)) : 0;

export type EditorRecoveryState = {
    /** Pages mounted on their own since the editor last worked for a while. */
    automaticRemounts: number;
    /** When the current page got ready; null while it is not. */
    readyAt: number | null;
};

export type EditorRecoveryDecision = {
    action: 'remount' | 'offerReload';
    /** The count to keep after this decision. */
    automaticRemounts: number;
};

/** What to do when the page died or did not get ready. */
export const editorRecoveryAction = (
    state: EditorRecoveryState,
    cause: EditorRecoveryCause,
    now: number,
): EditorRecoveryDecision => {
    const stable = cause === 'processGone' && state.readyAt !== null && now - state.readyAt >= STABLE_PAGE_MS;
    const sofar = stable ? 0 : Math.max(0, state.automaticRemounts);
    if (sofar >= MAX_AUTOMATIC_REMOUNTS) return { action: 'offerReload', automaticRemounts: sofar };
    return { action: 'remount', automaticRemounts: sofar + 1 };
};

/**
 * The text a new page is given once it is ready, or null for none.
 * - The keyboard primer (a new note on Android) still holds what was typed and
 *   has not handed it over: it hands over to the new page itself; sending it
 *   too would put it in twice.
 * - The primer handed its text to the page that died before the page showed
 *   it: that text (`unconfirmedHandover`), not the page's last report.
 * - Otherwise the page's newest copy of itself (pushed after every change,
 *   so it holds what was typed even before the debounced report), else what
 *   the editor last had: a loaded transcript that never landed is that too.
 */
export const contentForNewPage = (state: {
    primerHolds: boolean;
    unconfirmedHandover: string | null;
    snapshot: string | null;
    latest: string;
}): string | null => {
    if (state.primerHolds) return null;
    if (state.unconfirmedHandover !== null) return state.unconfirmedHandover;
    return state.snapshot ?? state.latest;
};
