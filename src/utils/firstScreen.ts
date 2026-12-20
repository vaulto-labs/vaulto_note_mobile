/**
 * The launch is over once the first screen has its content laid out under the
 * splash: the splash then gives way to it in one frame (App.tsx), and launch work
 * nobody is looking at yet (store, widgets, background retries, the first sync)
 * starts only after that frame, so it does not compete with it for the JS thread.
 *
 * The home screen (NotesListScreen) reports when its grid, empty state or
 * placeholder is laid out; App.tsx then hides the splash and, a frame later,
 * marks the first screen ready. App.tsx also does both after a short time when
 * no report comes (another first screen, an error), so nothing waits for good.
 */
type Listener = () => void;

let laidOut = false;
const layoutListeners = new Set<Listener>();

/** The first screen's content is laid out (still under the splash). */
export const reportFirstScreenLaidOut = (): void => {
    if (laidOut) return;
    laidOut = true;
    const pending = Array.from(layoutListeners);
    layoutListeners.clear();
    pending.forEach((listener) => listener());
};

export const onFirstScreenLaidOut = (listener: Listener): (() => void) => {
    if (laidOut) {
        listener();
        return () => undefined;
    }
    layoutListeners.add(listener);
    return () => {
        layoutListeners.delete(listener);
    };
};

let ready = false;
const listeners = new Set<Listener>();

export const isFirstScreenReady = (): boolean => ready;

export const markFirstScreenReady = (): void => {
    if (ready) return;
    ready = true;
    const pending = Array.from(listeners);
    listeners.clear();
    pending.forEach((listener) => {
        try {
            listener();
        } catch (error) {
            console.warn('[firstScreen] listener failed', error);
        }
    });
};

/** Runs `listener` once the first screen is ready (at once if it already is). Returns an unsubscribe. */
export const onFirstScreenReady = (listener: Listener): (() => void) => {
    if (ready) {
        listener();
        return () => undefined;
    }
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

/**
 * Runs `task` once the first screen is on screen (splash gone) and `delayMs`
 * more. Returns a cancel function.
 */
export const afterFirstScreen = (task: () => void, delayMs = 0): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const unsubscribe = onFirstScreenReady(() => {
        if (cancelled) return;
        timer = setTimeout(() => {
            timer = null;
            if (!cancelled) task();
        }, delayMs);
    });
    return () => {
        cancelled = true;
        unsubscribe();
        if (timer) clearTimeout(timer);
    };
};
