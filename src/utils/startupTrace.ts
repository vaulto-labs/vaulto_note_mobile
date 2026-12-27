/**
 * Launch milestones in the log ("[Startup] <name> +<ms since the JS bundle started>"),
 * each once per process, so a cold start can be timed from logcat on a real device:
 * when the splash went away and when the first frame with the notes was drawn.
 * Imported first (launchSetup.ts), so the clock starts with the bundle.
 *
 * `lag` is how long, of that time, timers came late: the JS (or UI) thread was
 * busy. Between two marks, lag growing as fast as the clock means work; lag
 * standing still means waiting for the device (storage, keystore, database).
 */
const startedAt = Date.now();
const seen = new Set<string>();

const TICK_MS = 50;
/** Watched until the list is drawn, never longer than this. */
const WATCH_MS = 20000;
let lagMs = 0;
let nextTickAt = 0;

const lagNow = (): number => lagMs + (nextTickAt ? Math.max(0, Date.now() - nextTickAt) : 0);

const watch = () => {
    nextTickAt = Date.now() + TICK_MS;
    const timer = setTimeout(() => {
        lagMs = lagNow();
        nextTickAt = 0;
        if (!seen.has('list_frame') && Date.now() - startedAt < WATCH_MS) watch();
    }, TICK_MS);
    // Node (tests): the watch alone does not keep the process alive.
    (timer as unknown as { unref?: () => void }).unref?.();
};

/** When this run of the app began (the JS bundle started). */
export const startupStartedAt = (): number => startedAt;

export const startupElapsedMs = (): number => Date.now() - startedAt;

export const startupMark = (name: string, detail?: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    console.log(`[Startup] ${name} +${Date.now() - startedAt}ms${detail ? ` ${detail}` : ''} lag=${lagNow()}`);
};

export const startupMarked = (name: string): boolean => seen.has(name);

startupMark('js_start');
watch();
