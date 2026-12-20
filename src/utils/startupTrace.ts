/**
 * Launch milestones in the log ("[Startup] <name> +<ms since the JS bundle started>"),
 * each once per process, so a cold start can be timed from logcat on a real device:
 * when the splash went away and when the first frame with the notes was drawn.
 * Imported first by App.tsx, so the clock starts with the bundle.
 */
const startedAt = Date.now();
const seen = new Set<string>();

export const startupElapsedMs = (): number => Date.now() - startedAt;

export const startupMark = (name: string, detail?: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    console.log(`[Startup] ${name} +${Date.now() - startedAt}ms${detail ? ` ${detail}` : ''}`);
};

export const startupMarked = (name: string): boolean => seen.has(name);

startupMark('js_start');
