/**
 * Whose tool a touch gets when it lands before the JS thread has handled the tap
 * on the tool's button.
 *
 * The canvas gesture and the native ink layer take the tool that was last sent
 * to them, and it is sent from the button's press handler. While the JS thread is
 * busy (a long page being committed) that handler runs late, and a stroke begun
 * meanwhile starts with the old tool: a lasso stayed on the page as ink, a
 * highlighter line came out black. The taps and the touches reach JS in the order
 * they happened, each with the time of the finger or pen on the screen, so by the
 * time the stroke arrives JS knows which tool had been picked when it began.
 */

/** A touch on the canvas: when it began (ms of system uptime) and the tool revision it was drawn with. */
export type ToolTouch = { rev: number; began: number };
/** A tool picked by a tap: `at` is when the finger lifted from its button (ms of system uptime). */
export type ToolPick<T> = { rev: number; at: number; tool: T };

/** Taps remembered; far more than anyone makes while one stroke is on its way. */
const PICKS_KEPT = 16;

export const addPick = <T>(picks: ToolPick<T>[], pick: ToolPick<T>): ToolPick<T>[] => [...picks, pick].slice(-PICKS_KEPT);

/** The tool picked before the touch began that the touch did not know of; null when it had the right one. */
export const pickMissedBy = <T>(picks: ToolPick<T>[], touch: ToolTouch | undefined): T | null => {
    if (!touch) {
        return null;
    }
    for (let i = picks.length - 1; i >= 0 && picks[i].rev > touch.rev; i--) {
        if (picks[i].at <= touch.began) {
            return picks[i].tool;
        }
    }
    return null;
};

/** When the finger lifted from a button; undefined for a press without a touch (a screen reader). */
export const pressTime = (event?: { nativeEvent?: { timestamp?: unknown } }): number | undefined => {
    const time = event?.nativeEvent?.timestamp;
    return typeof time === 'number' && time > 0 ? time : undefined;
};

/** The samples [x, y, pressure, ...] of a stroke as a lasso loop [x, y, ...]. */
export const loopFrom = (points: number[]): number[] => {
    const loop: number[] = [];
    for (let i = 0; i + 1 < points.length; i += 3) {
        loop.push(points[i], points[i + 1]);
    }
    return loop;
};

/** A lasso loop as the samples of a stroke; a loop has no pressure. */
export const samplesFrom = (loop: number[], pressure: number): number[] => {
    const points: number[] = [];
    for (let i = 0; i + 1 < loop.length; i += 2) {
        points.push(loop[i], loop[i + 1], pressure);
    }
    return points;
};

/** Eraser centres [x, y, ...] along a stroke, no further apart than `step`. */
export const eraserPath = (points: number[], step: number): number[] => {
    const path = [points[0], points[1]];
    for (let i = 3; i + 1 < points.length; i += 3) {
        const x = path[path.length - 2];
        const y = path[path.length - 1];
        const distance = Math.hypot(points[i] - x, points[i + 1] - y);
        const last = i + 4 >= points.length;
        // Samples closer than half a step add nothing; the last one always counts.
        if (distance < step / 2 && !last) {
            continue;
        }
        const steps = Math.max(1, Math.ceil(distance / step));
        for (let k = 1; k <= steps; k++) {
            path.push(x + ((points[i] - x) * k) / steps, y + ((points[i + 1] - y) * k) / steps);
        }
    }
    return path;
};
