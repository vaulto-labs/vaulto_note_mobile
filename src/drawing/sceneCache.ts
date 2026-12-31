// What to redraw of the cached scene (desk, paper and finished ink, see
// sceneImage in DrawingCanvas). Replaying the ink costs as much as there is on
// screen, so a frame replays only what the cached picture lacks: a new stroke
// goes on top, a scrolled page is shifted and only its uncovered edge is drawn.
// Pure, so it can be tested without a device; the plan is made on the UI thread.

type Box = { minX: number; minY: number; maxX: number; maxY: number };

/** One change of the scene: where (null: nowhere) and, when strokes were only added on top, their picture. */
export type SceneChange<Added> = { version: number; box: Box | null; added: Added | null };

/** The place and state a scene is drawn at. Sizes in pixels, `tx`/`ty` in points (whole pixels, see snapPan). */
export type SceneView = {
    width: number;
    height: number;
    tx: number;
    ty: number;
    s: number;
    /** Opacity of the paper's pattern. */
    fade: number;
    version: number;
    generation: number;
};
/** The cached picture: where it was drawn, how long all of it took (ms) and when that was. */
export type PaintedScene = SceneView & { cost: number; at: number };

/** [x, y, width, height] in pixels. */
export type PixelRect = [number, number, number, number];

export type ScenePlan<Added> =
    /** The cached picture is right as it is. */
    | { kind: 'keep' }
    /** All of it is drawn again. */
    | { kind: 'full' }
    /** Strokes drawn on top of it. */
    | { kind: 'add'; added: Added[] }
    /** It is shifted by (dx, dy) pixels and drawn again inside `rects`. */
    | { kind: 'paint'; dx: number; dy: number; rects: PixelRect[] }
    /** Shown stretched while two fingers zoom: drawing it exactly takes longer than a frame. */
    | { kind: 'stretch' };

/** Drawing all of the scene within this time (ms) does not hold up a zoom. */
const CHEAP_PAINT_MS = 6;
/** While zooming a heavy page is drawn exactly this rarely (ms), or a sixth of the time if that is longer. */
const ZOOM_REPAINT_MS = 150;

/** The pan in whole pixels: the cached picture can then be shifted without blurring it. */
export const snapPan = (value: number, pixelRatio: number): number => {
    'worklet';
    return Math.round(value * pixelRatio) / pixelRatio;
};

/** Whether a page shown stretched is due to be drawn exactly, though the fingers are still down. */
export const zoomRepaintDue = (painted: PaintedScene, now: number): boolean => {
    'worklet';
    return now - painted.at >= Math.max(ZOOM_REPAINT_MS, painted.cost * 6);
};

export const planScene = <Added>(
    painted: PaintedScene | null,
    next: SceneView,
    changes: SceneChange<Added>[],
    pixelRatio: number,
    zooming: boolean,
    now: number,
): ScenePlan<Added> => {
    'worklet';
    if (!painted || painted.width !== next.width || painted.height !== next.height || painted.generation !== next.generation) {
        return { kind: 'full' };
    }
    // Every change since the picture was drawn must be known, or all is drawn again.
    const fresh: SceneChange<Added>[] = [];
    for (let version = painted.version + 1; version <= next.version; version++) {
        const change = changes.find((entry) => entry.version === version);
        if (!change) {
            return { kind: 'full' };
        }
        if (change.box) {
            fresh.push(change);
        }
    }
    if (painted.s !== next.s || painted.fade !== next.fade) {
        return zooming && !fresh.length && painted.cost > CHEAP_PAINT_MS && !zoomRepaintDue(painted, now)
            ? { kind: 'stretch' } : { kind: 'full' };
    }
    const dx = Math.round((next.tx - painted.tx) * pixelRatio);
    const dy = Math.round((next.ty - painted.ty) * pixelRatio);
    if (!dx && !dy) {
        if (!fresh.length) {
            return { kind: 'keep' };
        }
        const added: Added[] = [];
        for (const change of fresh) {
            if (change.added) {
                added.push(change.added);
            }
        }
        if (added.length === fresh.length) {
            return { kind: 'add', added };
        }
    }
    const { width, height } = next;
    if (Math.abs(dx) >= width || Math.abs(dy) >= height) {
        return { kind: 'full' };
    }
    const rects: PixelRect[] = [];
    if (dy) {
        rects.push([0, dy > 0 ? 0 : height + dy, width, Math.abs(dy)]);
    }
    if (dx) {
        // Beside the strip above, not across it.
        rects.push([dx > 0 ? 0 : width + dx, dy > 0 ? dy : 0, Math.abs(dx), height - Math.abs(dy)]);
    }
    if (fresh.length) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const { box } of fresh) {
            if (box) {
                minX = Math.min(minX, box.minX);
                minY = Math.min(minY, box.minY);
                maxX = Math.max(maxX, box.maxX);
                maxY = Math.max(maxY, box.maxY);
            }
        }
        // The changed part on screen, out to whole pixels and the edge of antialiasing.
        const left = Math.max(0, Math.floor((minX * next.s + next.tx) * pixelRatio) - 2);
        const top = Math.max(0, Math.floor((minY * next.s + next.ty) * pixelRatio) - 2);
        const right = Math.min(width, Math.ceil((maxX * next.s + next.tx) * pixelRatio) + 3);
        const bottom = Math.min(height, Math.ceil((maxY * next.s + next.ty) * pixelRatio) + 3);
        if (right > left && bottom > top) {
            rects.push([left, top, right - left, bottom - top]);
        }
    }
    return rects.length ? { kind: 'paint', dx, dy, rects } : { kind: 'keep' };
};

/**
 * What differs between two lists of strokes: `changed` are those in one and not
 * the other, `added` whether they were only put after the rest. Edits touch a
 * few strokes, so what both lists start and end with is passed over.
 */
export const listChange = <T>(before: T[], after: T[]): { changed: T[]; added: boolean } => {
    const shared = Math.min(before.length, after.length);
    let start = 0;
    while (start < shared && before[start] === after[start]) {
        start += 1;
    }
    let end = 0;
    while (end < shared - start && before[before.length - 1 - end] === after[after.length - 1 - end]) {
        end += 1;
    }
    const gone = before.slice(start, before.length - end);
    const come = after.slice(start, after.length - end);
    const kept = new Set(come);
    const old = new Set(gone);
    return {
        changed: [...gone.filter((item) => !kept.has(item)), ...come.filter((item) => !old.has(item))],
        added: start === before.length && after.length > before.length,
    };
};

/**
 * The order a large drawing is prepared in when it opens: groups of `size`
 * strokes from the one holding index `first` (what is on screen) to the end,
 * then those before it. Groups keep the bounds the ink pictures have.
 */
export const openingGroups = <T>(strokes: T[], first: number, size: number): T[][] => {
    const groups: T[][] = [];
    for (let i = 0; i < strokes.length; i += size) {
        groups.push(strokes.slice(i, i + size));
    }
    const start = Math.min(groups.length, Math.max(0, Math.floor(first / size)));
    return [...groups.slice(start), ...groups.slice(0, start)];
};
