/**
 * What the editor does when its own save (no button pressed) fails: says so,
 * and tries again a few times by itself, so a database that was only busy ends
 * with the text saved. It never runs on forever: after the last pause the next
 * edit, or leaving the note, saves again. Pure: tested under node.
 */
export const AUTOSAVE_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];
/** Said again only after this long: every pause in typing is a save. */
export const AUTOSAVE_NOTICE_GAP_MS = 60000;

type Io = {
    /** Saves again; reports back through failed() or saved(). */
    retry: () => void;
    notify: (error: unknown) => void;
    now?: () => number;
    setTimer?: (run: () => void, ms: number) => unknown;
    clearTimer?: (timer: any) => void;
};

export const createAutosaveRetry = (io: Io) => {
    const now = io.now ?? Date.now;
    const setTimer = io.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
    const clearTimer = io.clearTimer ?? ((timer: any) => clearTimeout(timer));
    let timer: unknown = null;
    let attempt = 0;
    let noticeAt: number | null = null;
    const stop = () => {
        if (timer !== null) clearTimer(timer);
        timer = null;
    };
    return {
        /** `fromRetry`: the save this started; an edit's own save starts the pauses over. */
        failed: (error: unknown, fromRetry = false) => {
            stop();
            if (!fromRetry) attempt = 0;
            if (noticeAt === null || now() - noticeAt >= AUTOSAVE_NOTICE_GAP_MS) {
                noticeAt = now();
                io.notify(error);
            }
            if (attempt >= AUTOSAVE_RETRY_DELAYS_MS.length) return;
            const delay = AUTOSAVE_RETRY_DELAYS_MS[attempt++];
            timer = setTimer(() => {
                timer = null;
                io.retry();
            }, delay);
        },
        saved: () => {
            stop();
            attempt = 0;
            noticeAt = null;
        },
        /** The editor is gone. */
        stop,
    };
};
