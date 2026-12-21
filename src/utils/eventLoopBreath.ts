/**
 * A turn for the event loop in the middle of long JS work (encrypting a
 * recording, decrypting the notes, a sync's batches), so touches and renders
 * get through.
 *
 * On Android, React Native's timers stop while the app is in the background
 * (JavaTimerManager: a paused host and no headless task). A `setTimeout(0)`
 * taken there fires only once the app is opened again, and everything that
 * awaits it waits with it, the foreground service and its wake lock
 * notwithstanding. Report 2026-12-21 rel127, A: a shared 36 s recording, Home
 * at once; the server answered in 20 s, but its encrypted copy (crypto/
 * largeCodec), so its note, its queue entry and the end of the "Transcribing
 * note…" notification, waited until the app was opened >3 min later.
 *
 * Out of the foreground nothing is drawn: the work goes on without a turn. A
 * turn already waited for when the app leaves ends then.
 */

export type BreathEnv = {
    /** The app is in the foreground (timers fire). */
    isActive: () => boolean;
    /** Calls `onLeave` once the app leaves the foreground; returns the unsubscribe. */
    onLeave: (onLeave: () => void) => () => void;
    /** Runs `run` on the next turn of the event loop (a 0 ms timer). */
    schedule: (run: () => void) => void;
};

export const createBreath = (env: BreathEnv): (() => Promise<void>) => () => {
    if (!env.isActive()) return Promise.resolve();
    return new Promise<void>((resolve) => {
        // Whichever comes first, the timer or leaving; once. Listened to only
        // while the turn is waited for.
        let done = false;
        let stop: (() => void) | null = null;
        const finish = () => {
            if (done) return;
            done = true;
            stop?.();
            resolve();
        };
        stop = env.onLeave(finish);
        env.schedule(finish);
    });
};

const timerBreath = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

let current: () => Promise<void> = timerBreath;

/** Set once at start-up (utils/appStateBreath); null puts back the plain timer. */
export const setBreath = (breath: (() => Promise<void>) | null): void => {
    current = breath ?? timerBreath;
};

/** A turn for the event loop in the foreground; at once in the background. */
export const breathe = (): Promise<void> => current();
