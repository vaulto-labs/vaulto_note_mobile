import { INK_TEXT_LINE_HEIGHT, InkBounds, InkImage, InkStroke, InkText, boundsOf, eraseStroke, rememberShift, strokeBounds, strokeHit } from './ink';
import { DEFAULT_PAPER, PaperStyle, pageHeight, pagePitch } from './paper';

// The editable content of a drawing and its undo history, as a pure reducer.
// The canvas and the editor only dispatch actions; every rule about what an
// edit does (and what one undo step is) lives here and is unit-tested.

export type DrawingContent = {
    strokes: InkStroke[];
    texts: InkText[];
    paper: PaperStyle;
    /** Photos and PDF pages under the ink (absent in drawings made before them). */
    images?: InkImage[];
};

/** Reopening a panned canvas at (0,0) can leave all the work off screen.
 * Keep the usual zoom when possible and never move the actual objects. */
export const openingCanvasView = (
    box: InkBounds, view: { width: number; height: number }, baseScale: number, margin: number, minZoom: number,
) => {
    if (box.minX >= 0 && box.minY >= 0 && box.maxX * baseScale <= view.width
        && box.maxY * baseScale + margin <= view.height) return null;
    const w = Math.max(1, box.maxX - box.minX);
    const h = Math.max(1, box.maxY - box.minY);
    const scale = Math.max(minZoom * baseScale, Math.min(baseScale,
        (view.width - 2 * margin) / w, (view.height - 2 * margin) / h));
    return {
        zoom: scale / baseScale,
        tx: (view.width - (box.minX + box.maxX) * scale) / 2,
        ty: (view.height - (box.minY + box.maxY) * scale) / 2,
    };
};

export type DrawingState = {
    content: DrawingContent;
    undo: DrawingContent[];
    redo: DrawingContent[];
    /** Content before the eraser drag in progress, so one drag is one undo step. */
    eraseStart: DrawingContent | null;
};

/** Measured size of a label, needed to erase it (text width depends on the font). */
export type TextBox = { width: number; height: number };

/** Bounds of each visible object, in document coordinates. Text boxes come from
 * the canvas's font measurement when available. The fallback allows extra room
 * for wide characters and multiline labels. */
const objectBounds = (content: DrawingContent, boxes: TextBox[]): InkBounds[] => {
    const bounds: InkBounds[] = [];
    content.strokes.forEach((stroke) => {
        const box = strokeBounds([stroke]);
        if (box) bounds.push(box);
    });
    content.texts.forEach((item, index) => {
        if (!item.text.trim()) return;
        const lines = item.text.split('\n');
        const measured = boxes[index];
        const width = measured && Number.isFinite(measured.width) && measured.width > 0
            ? measured.width : lines.reduce((longest, line) => Math.max(longest, Array.from(line).length), 1) * item.size * 1.2;
        const height = measured && Number.isFinite(measured.height) && measured.height > 0
            ? measured.height : lines.length * item.size * INK_TEXT_LINE_HEIGHT;
        bounds.push({ minX: item.x, minY: item.y, maxX: item.x + width, maxY: item.y + height });
    });
    (content.images || []).forEach((item) => {
        if (item.width > 0 && item.height > 0) {
            bounds.push({ minX: item.x, minY: item.y, maxX: item.x + item.width, maxY: item.y + item.height });
        }
    });
    return bounds;
};

/** Pages clip to their own rectangles, including the gaps between sheets. An
 * object crossing a gap or either side of a page would become partly hidden. */
export const layoutNeedsFit = (content: DrawingContent, docWidth: number, boxes: TextBox[] = []): boolean => {
    if (!Number.isFinite(docWidth) || docWidth <= 0 || pageHeight(docWidth) <= 0) return false;
    const height = pageHeight(docWidth);
    const pitch = pagePitch(docWidth);
    return objectBounds(content, boxes).some(({ minX, minY, maxX, maxY }) => {
        if (minX < 0 || minY < 0 || maxX > docWidth) return true;
        const pageTop = Math.floor(minY / pitch) * pitch;
        return maxY > pageTop + height;
    });
};

/** Fit all objects together on the first page. Keep pressure, recording times,
 * image data and label text intact. Never enlarge a small drawing. */
const fitContentToPage = (content: DrawingContent, docWidth: number, boxes: TextBox[]): DrawingContent => {
    const bounds = objectBounds(content, boxes);
    if (!bounds.length) return content;
    const extent = bounds.reduce((a, b) => ({
        minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
        maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY),
    }));
    const height = pageHeight(docWidth);
    const padding = Math.min(16, docWidth / 20, height / 20);
    const w = extent.maxX - extent.minX;
    const h = extent.maxY - extent.minY;
    const scale = Math.min(1, (docWidth - 2 * padding) / Math.max(w, 1), (height - 2 * padding) / Math.max(h, 1));
    const dx = (docWidth - w * scale) / 2 - extent.minX * scale;
    const dy = (height - h * scale) / 2 - extent.minY * scale;
    return {
        ...content,
        strokes: content.strokes.map((stroke) => {
            const points = stroke.points.slice();
            for (let i = 0; i + 1 < points.length; i += 3) {
                points[i] = points[i] * scale + dx;
                points[i + 1] = points[i + 1] * scale + dy;
            }
            return { ...stroke, points, size: stroke.size * scale };
        }),
        texts: content.texts.map((item) => ({ ...item, x: item.x * scale + dx, y: item.y * scale + dy, size: item.size * scale })),
        ...(content.images ? { images: content.images.map((item) => ({
            ...item, x: item.x * scale + dx, y: item.y * scale + dy,
            width: item.width * scale, height: item.height * scale,
        })) } : {}),
    };
};

/** The eraser rubs out the ink under it, or takes whole strokes it touches. */
export type EraseMode = 'partial' | 'stroke';

/** Strokes, labels and pictures picked with the lasso, by index. */
export type Selection = { strokes: number[]; texts: number[]; images?: number[] };

export const EMPTY_SELECTION: Selection = { strokes: [], texts: [], images: [] };

const isEmptySelection = (selection: Selection): boolean =>
    !selection.strokes.length && !selection.texts.length && !(selection.images && selection.images.length);

/**
 * How a dragged selection is placed: scaled by `scale` and turned by `angle`
 * (radians) about the pivot (px, py), then moved by (dx, dy).
 */
export type SelectionTransform = { dx: number; dy: number; scale: number; angle: number; px: number; py: number };

export const IDENTITY_TRANSFORM: SelectionTransform = { dx: 0, dy: 0, scale: 1, angle: 0, px: 0, py: 0 };

/** The smallest and largest a selection may be scaled in one drag. */
export const MIN_SELECTION_SCALE = 0.1;
export const MAX_SELECTION_SCALE = 10;

export type SelectionDrag = SelectionTransform & { startX: number; startY: number; startAngle: number };

/** Use the same transform for intermediate samples and the actual lift-off.
 * All deltas start at the contact point, including off-centre handle grabs. */
export const selectionDragAt = (mode: 'move' | 'scale' | 'rotate', drag: SelectionDrag, x: number, y: number): SelectionDrag => {
    'worklet';
    if (mode === 'move') return { ...drag, dx: x - drag.startX, dy: y - drag.startY };
    if (mode === 'scale') {
        const hx = drag.startX - drag.px;
        const hy = drag.startY - drag.py;
        const length2 = hx * hx + hy * hy;
        const along = length2 > 0 ? ((x - drag.px) * hx + (y - drag.py) * hy) / length2 : 1;
        return { ...drag, scale: Math.min(MAX_SELECTION_SCALE, Math.max(MIN_SELECTION_SCALE, along)) };
    }
    const angle = Math.atan2(y - drag.py, x - drag.px) - drag.startAngle;
    // Snap within three degrees of a multiple of 45 degrees.
    const step = Math.PI / 4;
    const nearest = Math.round(angle / step) * step;
    return { ...drag, angle: Math.abs(angle - nearest) < Math.PI / 60 ? nearest : angle };
};

export const isIdentityTransform = (t: SelectionTransform): boolean =>
    !t.dx && !t.dy && t.scale === 1 && !t.angle;

/** Where (x, y) lands under the transform. */
export const transformPoint = (t: SelectionTransform, x: number, y: number): { x: number; y: number } => {
    const cos = Math.cos(t.angle) * t.scale;
    const sin = Math.sin(t.angle) * t.scale;
    const rx = x - t.px;
    const ry = y - t.py;
    return { x: t.px + rx * cos - ry * sin + t.dx, y: t.py + rx * sin + ry * cos + t.dy };
};

/** The native view can start a loop or stroke with an older viewport while
 * the page is gliding. Carry the same screen points into the stopped page. */
export const remapNativePoints = (
    points: number[], stride: 2 | 3, from: number[] | undefined, [tx, ty, scale]: number[],
) => {
    if (!from || from.length !== 3 || !(scale > 0)) return points;
    const [x, y, s] = from;
    if (x === tx && y === ty && s === scale) return points;
    const result = points.slice();
    for (let i = 0; i + 1 < points.length; i += stride) {
        result[i] = (points[i] * s + x - tx) / scale;
        result[i + 1] = (points[i + 1] * s + y - ty) / scale;
    }
    return result;
};

/** Touch reach in screen points. */
export const HANDLE_HIT = 26;
/** How far around the selection's box a touch still moves it, in screen points. */
export const SELECTION_BOX_PAD = 12;
/** How far out from the box's corner the handles sit, in screen points. */
export const SELECTION_HANDLE_PAD = 6;
/** How far above the selection the turn handle sits, in screen points. */
export const ROTATE_STEM = 30;
/**
 * Where the selection's handles are, in document units: the corner one scales
 * about the opposite (top-left) corner, the one on a stem above turns about the
 * centre. `scale` is document→screen, so handles keep their screen size.
 */
export const selectionHandles = (box: InkBounds, scale: number) => {
    'worklet';
    const pad = SELECTION_HANDLE_PAD / scale;
    const left = box.minX - pad;
    const top = box.minY - pad;
    const right = box.maxX + pad;
    const bottom = box.maxY + pad;
    const centreX = (left + right) / 2;
    return {
        left, top, centreX, centreY: (top + bottom) / 2,
        scaleX: right, scaleY: bottom,
        rotateX: centreX, rotateY: top - ROTATE_STEM / scale,
    };
};
/** A tiny letter can fit entirely inside a handle's enlarged touch target.
 * Touching the ink always moves it. The handles sit outside the content. */
export const selectionActionAt = (box: InkBounds, scale: number, x: number, y: number) => {
    'worklet';
    if (x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY) return 'move';
    const h = selectionHandles(box, scale);
    const reach = HANDLE_HIT / scale;
    if (Math.hypot(x - h.scaleX, y - h.scaleY) <= reach) return 'scale';
    if (Math.hypot(x - h.rotateX, y - h.rotateY) <= reach) return 'rotate';
    const pad = SELECTION_BOX_PAD / scale;
    return x >= box.minX - pad && x <= box.maxX + pad && y >= box.minY - pad && y <= box.maxY + pad ? 'move' : null;
};

/** Index non-horizontal edges by height. This keeps the original loop shape
 * even when its samples are unevenly spaced. Long edges are stored separately
 * to bound the amount of indexing work for crossing loops. */
const lassoHitTest = (polygon: number[]) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < polygon.length; i += 2) {
        const x = polygon[i];
        const y = polygon[i + 1];
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
    }
    const height = maxY - minY;
    if (!(height > 0) || !Number.isFinite(height) || !(maxX > minX)) return null;
    const binCount = 64;
    const bins: number[][] = Array.from({ length: binCount }, () => []);
    const longEdges: number[] = [];
    const binAt = (y: number) => Math.min(binCount - 1, Math.floor((y - minY) / height * binCount));
    for (let i = 0, j = polygon.length - 2; i < polygon.length; j = i, i += 2) {
        const yi = polygon[i + 1];
        const yj = polygon[j + 1];
        if (yi === yj) continue;
        const first = binAt(Math.min(yi, yj));
        const last = binAt(Math.max(yi, yj));
        if (last - first > 8) {
            longEdges.push(i, j);
        } else {
            for (let bin = first; bin <= last; bin++) bins[bin].push(i, j);
        }
    }
    const crosses = (edges: number[], x: number, y: number): boolean => {
        let hit = false;
        for (let k = 0; k < edges.length; k += 2) {
            const i = edges[k];
            const j = edges[k + 1];
            const yi = polygon[i + 1];
            const yj = polygon[j + 1];
            if ((yi > y) !== (yj > y)
                && x < (polygon[j] - polygon[i]) * (y - yi) / (yj - yi) + polygon[i]) hit = !hit;
        }
        return hit;
    };
    const inside = (x: number, y: number): boolean => {
        if (x < minX || x > maxX || y < minY || y > maxY || !Number.isFinite(x) || !Number.isFinite(y)) return false;
        return crosses(bins[binAt(y)], x, y) !== crosses(longEdges, x, y);
    };
    return { minX, minY, maxX, maxY, inside };
};

/**
 * What a lasso loop [x, y, ...] encloses: strokes with most of their samples
 * inside (a stroke only grazed by the loop stays out) and labels whose centre is.
 * Runs on the JS thread as the pen lifts, so a full page must take milliseconds:
 * the loop edges are indexed and each stroke stops once its majority is decided.
 */
export const selectInLasso = (content: DrawingContent, boxes: TextBox[], polygon: number[]): Selection => {
    if (polygon.length < 6 || polygon.length % 2 || polygon.some((value) => !Number.isFinite(value))) {
        return EMPTY_SELECTION;
    }
    const loop = lassoHitTest(polygon);
    if (!loop) return EMPTY_SELECTION;
    const { inside } = loop;
    const strokes: number[] = [];
    content.strokes.forEach((stroke, index) => {
        // The renderer already cached these extents. Skip distant pages
        // without visiting any samples in their strokes.
        const box = boundsOf(stroke);
        if (!box || box.minX > loop.maxX || box.minY > loop.maxY || box.maxX < loop.minX || box.maxY < loop.minY) return;
        const pts = stroke.points;
        const count = Math.floor(pts.length / 3);
        if (!count) {
            return;
        }
        // Each recorded point votes once. Stop as soon as the majority is
        // decided, including for strokes entirely outside the loop.
        const needed = Math.floor(count / 2) + 1;
        let ayes = 0;
        for (let k = 0; k < count; k++) {
            if (inside(pts[k * 3], pts[k * 3 + 1])) ayes++;
            if (ayes >= needed) {
                strokes.push(index);
                return;
            }
            if (ayes + count - k - 1 < needed) return;
        }
    });
    const texts: number[] = [];
    content.texts.forEach((item, index) => {
        const box = boxes[index] || { width: 0, height: 0 };
        if (inside(item.x + box.width / 2, item.y + box.height / 2)) {
            texts.push(index);
        }
    });
    const images: number[] = [];
    (content.images || []).forEach((item, index) => {
        if (inside(item.x + item.width / 2, item.y + item.height / 2)) {
            images.push(index);
        }
    });
    return { strokes, texts, images };
};

export type DrawingAction =
    | { type: 'load'; content: DrawingContent }
    /** Brings back a whole editing session, history included (after the app's tree is remounted). */
    | { type: 'restore'; state: DrawingState }
    | { type: 'addStroke'; stroke: InkStroke }
        /** `path`: further eraser centres [x, y, ...] of the same pass, so a fast move leaves no gaps. */
    | { type: 'eraseAt'; x: number; y: number; path?: number[]; radius: number; boxes: TextBox[]; mode?: EraseMode }
    | { type: 'eraseEnd' }
    | { type: 'addText'; text: InkText }
    | { type: 'updateText'; index: number; patch: Partial<InkText> }
    | { type: 'removeText'; index: number }
    | { type: 'setPaper'; paper: PaperStyle; docWidth?: number; boxes?: TextBox[] }
    /** Moves the selected strokes and labels by (dx, dy). */
    | { type: 'moveSelection'; selection: Selection; dx: number; dy: number }
    /**
     * Scales, turns and moves the selection as one undo step. Strokes keep their
     * look (width scales with them); labels stay upright, their centre follows
     * and their font scales. `boxes`: measured label sizes, to find centres.
     */
    | { type: 'transformSelection'; selection: Selection; transform: SelectionTransform; boxes: TextBox[] }
    | { type: 'deleteSelection'; selection: Selection }
    /** Ink copied from a drawing, added on top (one undo step); the copies are the last items. */
    | { type: 'paste'; strokes: InkStroke[]; texts: InkText[]; images?: InkImage[]; dx: number; dy: number }
    /** Pictures placed on the drawing (a photo, PDF pages), as one undo step. */
    | { type: 'addImages'; images: InkImage[] }
    /** Handwriting read as text: these strokes give way to the label, as one undo step. */
    | { type: 'convertToText'; strokes: number[]; text: InkText }
    /** Copies the selection, offset by (dx, dy), to the top; the copies are the last items. */
    | { type: 'duplicateSelection'; selection: Selection; dx: number; dy: number }
    | { type: 'recolorSelection'; selection: Selection; color: string }
    /** The drawing assistant's edit, accepted as one undo step. */
    | { type: 'replaceContent'; content: DrawingContent }
    | { type: 'undo' }
    | { type: 'redo' };

const HISTORY_LIMIT = 100;

export const emptyContent = (paper: PaperStyle = DEFAULT_PAPER): DrawingContent => ({ strokes: [], texts: [], paper, images: [] });

export const initialDrawingState = (content: DrawingContent = emptyContent()): DrawingState => ({
    content,
    undo: [],
    redo: [],
    eraseStart: null,
});

const commit = (state: DrawingState, content: DrawingContent): DrawingState => ({
    content,
    undo: [...state.undo.slice(-(HISTORY_LIMIT - 1)), state.content],
    redo: [],
    eraseStart: null,
});

const textHit = (item: InkText, box: TextBox | undefined, x: number, y: number, radius: number): boolean => {
    if (!box) {
        return false;
    }
    return x >= item.x - radius && x <= item.x + box.width + radius
        && y >= item.y - radius && y <= item.y + box.height + radius;
};

const shiftStroke = (stroke: InkStroke, dx: number, dy: number): InkStroke => {
    const points = stroke.points.slice();
    for (let i = 0; i + 1 < points.length; i += 3) {
        points[i] += dx;
        points[i + 1] += dy;
    }
    const shifted = { ...stroke, points };
    rememberShift(shifted, stroke, dx, dy);
    return shifted;
};

const transformStroke = (stroke: InkStroke, t: SelectionTransform): InkStroke => {
    if (t.scale === 1 && !t.angle) {
        return shiftStroke(stroke, t.dx, t.dy);
    }
    const points = stroke.points.slice();
    for (let i = 0; i + 1 < points.length; i += 3) {
        const p = transformPoint(t, points[i], points[i + 1]);
        points[i] = p.x;
        points[i + 1] = p.y;
    }
    return t.scale === 1 ? { ...stroke, points } : { ...stroke, points, size: stroke.size * t.scale };
};

const transformImage = (item: InkImage, t: SelectionTransform): InkImage => {
    // Pictures stay upright, like labels: their centre follows, their size scales.
    const centre = transformPoint(t, item.x + item.width / 2, item.y + item.height / 2);
    const width = item.width * t.scale;
    const height = item.height * t.scale;
    return { ...item, x: centre.x - width / 2, y: centre.y - height / 2, width, height };
};

const pickedImages = (content: DrawingContent, selection: Selection) => new Set((selection.images || []).filter((index) => content.images && content.images[index]));

const transformText = (item: InkText, box: TextBox | undefined, t: SelectionTransform): InkText => {
    const w = box ? box.width : 0;
    const h = box ? box.height : 0;
    const centre = transformPoint(t, item.x + w / 2, item.y + h / 2);
    return {
        ...item,
        x: centre.x - (w * t.scale) / 2,
        y: centre.y - (h * t.scale) / 2,
        size: item.size * t.scale,
    };
};

export const drawingReducer = (state: DrawingState, action: DrawingAction): DrawingState => {
    switch (action.type) {
        case 'load':
            return initialDrawingState(action.content);
        case 'replaceContent':
            return action.content === state.content ? state : commit(state, action.content);
        case 'restore':
            return { ...action.state, eraseStart: null };
        case 'addStroke':
            return commit(state, { ...state.content, strokes: [...state.content.strokes, action.stroke] });
        case 'eraseAt': {
            const { strokes, texts } = state.content;
            const centres = [action.x, action.y, ...(action.path || [])];
            // Box of the whole pass: most of a page is nowhere near it.
            let left = Infinity;
            let top = Infinity;
            let right = -Infinity;
            let bottom = -Infinity;
            for (let c = 0; c + 1 < centres.length; c += 2) {
                left = Math.min(left, centres[c] - action.radius);
                right = Math.max(right, centres[c] + action.radius);
                top = Math.min(top, centres[c + 1] - action.radius);
                bottom = Math.max(bottom, centres[c + 1] + action.radius);
            }
            let strokesChanged = false;
            const keptStrokes: InkStroke[] = [];
            for (const stroke of strokes) {
                // Most strokes are untouched. Don't allocate an array per stroke
                // per eraser sample, or repeatedly copy the whole page's list.
                let pieces: InkStroke[] | null = null;
                const box = boundsOf(stroke);
                if (!box || box.minX > right || box.maxX < left || box.minY > bottom || box.maxY < top) {
                    keptStrokes.push(stroke);
                    continue;
                }
                for (let c = 0; c + 1 < centres.length; c += 2) {
                    const x = centres[c];
                    const y = centres[c + 1];
                    if (action.mode === 'stroke') {
                        if (strokeHit(stroke, x, y, action.radius)) {
                            pieces = [];
                            break;
                        }
                    } else if (!pieces) {
                        pieces = eraseStroke(stroke, x, y, action.radius);
                    } else {
                        const next: InkStroke[] = [];
                        for (const piece of pieces) {
                            const cut = eraseStroke(piece, x, y, action.radius);
                            if (cut) {
                                next.push(...cut);
                            } else {
                                next.push(piece);
                            }
                        }
                        pieces = next;
                        if (!pieces.length) {
                            break;
                        }
                    }
                }
                if (pieces) {
                    strokesChanged = true;
                    keptStrokes.push(...pieces);
                } else {
                    keptStrokes.push(stroke);
                }
            }
            // A label is one piece: rubbing out part of it takes the eraser over it,
            // not just its edge brushing the box.
            const textReach = action.mode === 'stroke' ? action.radius : 0;
            const keptTexts = texts.filter((item, index) => {
                for (let c = 0; c + 1 < centres.length; c += 2) {
                    if (textHit(item, action.boxes[index], centres[c], centres[c + 1], textReach)) {
                        return false;
                    }
                }
                return true;
            });
            if (!strokesChanged && keptTexts.length === texts.length) {
                return state;
            }
            const content = { ...state.content, strokes: strokesChanged ? keptStrokes : strokes, texts: keptTexts.length === texts.length ? texts : keptTexts };
            if (state.eraseStart) {
                // Same drag: extend the step that is already on the undo stack.
                return { ...state, content };
            }
            return { ...commit(state, content), eraseStart: state.content };
        }
        case 'eraseEnd':
            return state.eraseStart ? { ...state, eraseStart: null } : state;
        case 'addText':
            if (!action.text.text.trim()) {
                return state;
            }
            return commit(state, { ...state.content, texts: [...state.content.texts, action.text] });
        case 'updateText': {
            const current = state.content.texts[action.index];
            if (!current) {
                return state;
            }
            const next = { ...current, ...action.patch };
            if (!next.text.trim()) {
                return drawingReducer(state, { type: 'removeText', index: action.index });
            }
            if (Object.keys(action.patch).every((key) => (current as any)[key] === (next as any)[key])) {
                return state;
            }
            const texts = state.content.texts.slice();
            texts[action.index] = next;
            return commit(state, { ...state.content, texts });
        }
        case 'removeText':
            if (!state.content.texts[action.index]) {
                return state;
            }
            return commit(state, {
                ...state.content,
                texts: state.content.texts.filter((_item, index) => index !== action.index),
            });
        case 'setPaper':
            const { pattern, color, layout } = state.content.paper;
            if (pattern === action.paper.pattern && color === action.paper.color && layout === action.paper.layout) {
                return state;
            }
            const fit = layout === 'canvas' && action.paper.layout === 'pages'
                && action.docWidth !== undefined && layoutNeedsFit(state.content, action.docWidth, action.boxes);
            const content = fit ? fitContentToPage(state.content, action.docWidth!, action.boxes || []) : state.content;
            return commit(state, { ...content, paper: action.paper });
        case 'moveSelection': {
            const { selection, dx, dy } = action;
            if ((!dx && !dy) || isEmptySelection(selection)) {
                return state;
            }
            const pickedStrokes = new Set(selection.strokes);
            const pickedTexts = new Set(selection.texts);
            const images = pickedImages(state.content, selection);
            return commit(state, {
                ...state.content,
                strokes: state.content.strokes.map((stroke, index) => (pickedStrokes.has(index) ? shiftStroke(stroke, dx, dy) : stroke)),
                texts: state.content.texts.map((item, index) => (pickedTexts.has(index) ? { ...item, x: item.x + dx, y: item.y + dy } : item)),
                ...(images.size ? { images: (state.content.images || []).map((item, index) => (images.has(index) ? { ...item, x: item.x + dx, y: item.y + dy } : item)) } : {}),
            });
        }
        case 'transformSelection': {
            const { selection, boxes } = action;
            const scale = Math.min(MAX_SELECTION_SCALE, Math.max(MIN_SELECTION_SCALE, action.transform.scale || 1));
            const transform = { ...action.transform, scale };
            if (isIdentityTransform(transform) || isEmptySelection(selection)) {
                return state;
            }
            const pickedStrokes = new Set(selection.strokes);
            const pickedTexts = new Set(selection.texts);
            const images = pickedImages(state.content, selection);
            return commit(state, {
                ...state.content,
                strokes: state.content.strokes.map((stroke, index) => (pickedStrokes.has(index) ? transformStroke(stroke, transform) : stroke)),
                texts: state.content.texts.map((item, index) => (pickedTexts.has(index) ? transformText(item, boxes[index], transform) : item)),
                ...(images.size ? { images: (state.content.images || []).map((item, index) => (images.has(index) ? transformImage(item, transform) : item)) } : {}),
            });
        }
        case 'addImages':
            if (!action.images.length) {
                return state;
            }
            return commit(state, { ...state.content, images: [...(state.content.images || []), ...action.images] });
        case 'paste': {
            if (!action.strokes.length && !action.texts.length && !(action.images && action.images.length)) {
                return state;
            }
            const pastedImages = (action.images || []).map((item) => ({ ...item, x: item.x + action.dx, y: item.y + action.dy }));
            return commit(state, {
                ...state.content,
                // A recording belongs to the drawing it was made in: copies keep no times.
                strokes: [...state.content.strokes, ...action.strokes.map((stroke) => {
                    const { rec: _rec, at: _at, ...rest } = shiftStroke(stroke, action.dx, action.dy);
                    return rest;
                })],
                texts: [...state.content.texts, ...action.texts.map((item) => ({ ...item, x: item.x + action.dx, y: item.y + action.dy }))],
                ...(pastedImages.length ? { images: [...(state.content.images || []), ...pastedImages] } : {}),
            });
        }
        case 'convertToText': {
            const gone = new Set(action.strokes.filter((index) => state.content.strokes[index]));
            if (!gone.size || !action.text.text.trim()) {
                return state;
            }
            return commit(state, {
                ...state.content,
                strokes: state.content.strokes.filter((_stroke, index) => !gone.has(index)),
                texts: [...state.content.texts, action.text],
            });
        }
        case 'deleteSelection': {
            const pickedStrokes = new Set(action.selection.strokes);
            const pickedTexts = new Set(action.selection.texts);
            const images = pickedImages(state.content, action.selection);
            if (!pickedStrokes.size && !pickedTexts.size && !images.size) {
                return state;
            }
            return commit(state, {
                ...state.content,
                strokes: state.content.strokes.filter((_stroke, index) => !pickedStrokes.has(index)),
                texts: state.content.texts.filter((_item, index) => !pickedTexts.has(index)),
                ...(images.size ? { images: (state.content.images || []).filter((_item, index) => !images.has(index)) } : {}),
            });
        }
        case 'duplicateSelection': {
            const { selection, dx, dy } = action;
            if (isEmptySelection(selection)) {
                return state;
            }
            const { strokes, texts } = state.content;
            const images = state.content.images || [];
            const copiedImages = (selection.images || []).filter((index) => images[index]).map((index) => ({ ...images[index], x: images[index].x + dx, y: images[index].y + dy }));
            return commit(state, {
                ...state.content,
                strokes: [...strokes, ...selection.strokes.filter((index) => strokes[index]).map((index) => shiftStroke(strokes[index], dx, dy))],
                texts: [...texts, ...selection.texts.filter((index) => texts[index]).map((index) => ({ ...texts[index], x: texts[index].x + dx, y: texts[index].y + dy }))],
                ...(copiedImages.length ? { images: [...images, ...copiedImages] } : {}),
            });
        }
        case 'recolorSelection': {
            const pickedStrokes = new Set(action.selection.strokes);
            const pickedTexts = new Set(action.selection.texts);
            const { strokes, texts } = state.content;
            if (![...pickedStrokes].some((index) => strokes[index] && strokes[index].color !== action.color)
                && ![...pickedTexts].some((index) => texts[index] && texts[index].color !== action.color)) {
                return state;
            }
            return commit(state, {
                ...state.content,
                strokes: strokes.map((stroke, index) => (pickedStrokes.has(index) ? { ...stroke, color: action.color } : stroke)),
                texts: texts.map((item, index) => (pickedTexts.has(index) ? { ...item, color: action.color } : item)),
            });
        }
        case 'undo': {
            const previous = state.undo[state.undo.length - 1];
            if (!previous) {
                return state;
            }
            return { content: previous, undo: state.undo.slice(0, -1), redo: [...state.redo, state.content], eraseStart: null };
        }
        case 'redo': {
            const next = state.redo[state.redo.length - 1];
            if (!next) {
                return state;
            }
            return { content: next, undo: [...state.undo, state.content], redo: state.redo.slice(0, -1), eraseStart: null };
        }
        default:
            return state;
    }
};
