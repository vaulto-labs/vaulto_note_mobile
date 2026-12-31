import { INK_TEXT_LINE_HEIGHT, InkStroke, InkText, strokeBounds } from './ink';
import type { DrawingContent, TextBox } from './drawingModel';
import { hasInkText } from './inkAnswer';
import { pageHeight, pagePitch } from './paper';

// The drawing assistant, the pure part: what the app tells the model about the
// page, and how the model's answer becomes an edit of the drawing. The model
// works in the pixels of the picture it is shown (the area the user means);
// everything here maps between those pixels and the drawing's own coordinates.

/** The part of the drawing the request is about, in document units. */
export type InkArea = { x: number; y: number; width: number; height: number };

/** The area and the size of its picture: model pixels = (doc - area.xy) * scale. */
export type InkFrame = { area: InkArea; scale: number; width: number; height: number };

export type InkItemInfo = {
    id: string;
    box: [number, number, number, number];
    color: string;
    tool: string;
    text?: string;
};

export type InkWordInfo = { text: string; box: [number, number, number, number]; ids: string[] };

/** Ids the model may name, and the strokes and labels they stand for (by identity: indices move). */
export type InkRefs = { strokes: Map<string, InkStroke>; texts: Map<string, InkText> };

export type InkAction =
    | { type: 'add_text'; x: number; y: number; text: string; size?: 's' | 'm' | 'l'; color?: string }
    | { type: 'add_paths'; paths: { d: string; color?: string; width?: 'thin' | 'normal' | 'bold'; fill?: boolean }[] }
    | { type: 'delete'; ids: string[] }
    | { type: 'move'; ids: string[]; dx: number; dy: number }
    | { type: 'recolor'; ids: string[]; color: string }
    | { type: 'write_note'; markdown: string; mode?: 'append' | 'replace' };

export type NoteWrite = { markdown: string; mode: 'append' | 'replace' };

/** Longest edge of the picture sent with a request (detail without a huge upload). */
export const INK_PICTURE_MAX_EDGE = 1280;
/** Room around a selection, so the model sees where there is space to write. */
export const SELECTION_PAD = 48;
const MAX_ITEMS = 600;

const round = (value: number): number => Math.round(value * 10) / 10;

/** The frame for an area: its picture fits in INK_PICTURE_MAX_EDGE, never enlarged past 2x. */
export const frameFor = (area: InkArea): InkFrame => {
    const scale = Math.min(2, INK_PICTURE_MAX_EDGE / Math.max(1, area.width, area.height));
    return {
        area,
        scale,
        width: Math.max(1, Math.round(area.width * scale)),
        height: Math.max(1, Math.round(area.height * scale)),
    };
};

const intersects = (a: InkArea, minX: number, minY: number, maxX: number, maxY: number): boolean =>
    maxX >= a.x && minX <= a.x + a.width && maxY >= a.y && minY <= a.y + a.height;

/** The selection's box with some room around it; null for an empty selection. */
export const selectionArea = (
    content: DrawingContent,
    boxes: TextBox[],
    selection: { strokes: number[]; texts: number[] },
): InkArea | null => {
    const picked = selection.strokes.map((i) => content.strokes[i]).filter(Boolean);
    let bounds = strokeBounds(picked);
    selection.texts.forEach((index) => {
        const item = content.texts[index];
        const box = boxes[index];
        if (!item || !box) return;
        const b = { minX: item.x, minY: item.y, maxX: item.x + box.width, maxY: item.y + box.height };
        bounds = bounds
            ? { minX: Math.min(bounds.minX, b.minX), minY: Math.min(bounds.minY, b.minY), maxX: Math.max(bounds.maxX, b.maxX), maxY: Math.max(bounds.maxY, b.maxY) }
            : b;
    });
    if (!bounds) return null;
    return {
        x: bounds.minX - SELECTION_PAD,
        y: bounds.minY - SELECTION_PAD,
        width: bounds.maxX - bounds.minX + SELECTION_PAD * 2,
        height: bounds.maxY - bounds.minY + SELECTION_PAD * 2,
    };
};

/**
 * The ink in the frame as the model sees it: ids, boxes in picture pixels,
 * colours, tools (labels with their text), and the refs to apply answers to.
 */
export const describeInk = (
    content: DrawingContent,
    boxes: TextBox[],
    frame: InkFrame,
): { items: InkItemInfo[]; refs: InkRefs } => {
    const { area, scale } = frame;
    const toBox = (minX: number, minY: number, maxX: number, maxY: number): [number, number, number, number] => [
        round((minX - area.x) * scale),
        round((minY - area.y) * scale),
        round((maxX - minX) * scale),
        round((maxY - minY) * scale),
    ];
    const items: InkItemInfo[] = [];
    const refs: InkRefs = { strokes: new Map(), texts: new Map() };
    content.strokes.forEach((stroke, index) => {
        if (items.length >= MAX_ITEMS) return;
        const b = strokeBounds([stroke]);
        if (!b || !intersects(area, b.minX, b.minY, b.maxX, b.maxY)) return;
        const id = `s${index}`;
        refs.strokes.set(id, stroke);
        items.push({ id, box: toBox(b.minX, b.minY, b.maxX, b.maxY), color: stroke.color, tool: stroke.shape ? 'shape' : stroke.tool });
    });
    content.texts.forEach((item, index) => {
        if (items.length >= MAX_ITEMS) return;
        const box = boxes[index] || { width: item.text.length * item.size * 0.55, height: item.size * 1.25 };
        if (!intersects(area, item.x, item.y, item.x + box.width, item.y + box.height)) return;
        const id = `t${index}`;
        refs.texts.set(id, item);
        items.push({ id, box: toBox(item.x, item.y, item.x + box.width, item.y + box.height), color: item.color, tool: 'label', text: item.text });
    });
    return { items, refs };
};

/** The ids of strokes (by index) as the model knows them. */
export const strokeIds = (indices: number[]): string[] => indices.map((index) => `s${index}`);

// --- SVG path data → polylines -------------------------------------------------

const NUMBER_RE = /-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
const ARG_COUNT: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

const tokenize = (d: string): { cmd: string; args: number[] }[] => {
    const out: { cmd: string; args: number[] }[] = [];
    const parts = d.match(/[MmLlHhVvCcSsQqTtAaZz][^MmLlHhVvCcSsQqTtAaZz]*/g) || [];
    for (const part of parts) {
        const cmd = part[0];
        const nums = (part.slice(1).match(NUMBER_RE) || []).map(Number).filter((n) => Number.isFinite(n));
        const count = ARG_COUNT[cmd.toUpperCase()];
        if (count === 0) {
            out.push({ cmd, args: [] });
            continue;
        }
        // Repeated arguments repeat the command; after M they are line-tos.
        for (let i = 0; i + count <= nums.length; i += count) {
            const repeated = i > 0 && cmd.toUpperCase() === 'M' ? (cmd === 'M' ? 'L' : 'l') : cmd;
            out.push({ cmd: repeated, args: nums.slice(i, i + count) });
        }
    }
    return out;
};

/** Enough points for a curve of this rough length to look smooth. */
const stepsFor = (length: number): number => Math.max(4, Math.min(48, Math.ceil(length / 6)));

const arcPoints = (
    x1: number, y1: number, rxIn: number, ryIn: number, phiDeg: number,
    largeArc: boolean, sweep: boolean, x2: number, y2: number,
): number[] => {
    let rx = Math.abs(rxIn);
    let ry = Math.abs(ryIn);
    if (rx < 1e-6 || ry < 1e-6 || (x1 === x2 && y1 === y2)) return [x2, y2];
    const phi = (phiDeg * Math.PI) / 180;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const dx = (x1 - x2) / 2;
    const dy = (y1 - y2) / 2;
    const x1p = cos * dx + sin * dy;
    const y1p = -sin * dx + cos * dy;
    const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lambda > 1) {
        rx *= Math.sqrt(lambda);
        ry *= Math.sqrt(lambda);
    }
    const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
    const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    let coef = Math.sqrt(Math.max(0, num / den));
    if (largeArc === sweep) coef = -coef;
    const cxp = (coef * rx * y1p) / ry;
    const cyp = (-coef * ry * x1p) / rx;
    const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
    const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
    const angle = (ux: number, uy: number, vx: number, vy: number) => {
        const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        return a;
    };
    const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let delta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    if (sweep && delta < 0) delta += 2 * Math.PI;
    const steps = stepsFor(Math.abs(delta) * Math.max(rx, ry));
    const out: number[] = [];
    for (let i = 1; i <= steps; i++) {
        const t = theta1 + (delta * i) / steps;
        const ex = rx * Math.cos(t);
        const ey = ry * Math.sin(t);
        out.push(cos * ex - sin * ey + cx, sin * ex + cos * ey + cy);
    }
    return out;
};

/**
 * SVG path data as polylines ([x, y, x, y, ...] per subpath): lines as they
 * are, curves and arcs sampled. Absolute and relative commands; malformed parts
 * are skipped. A closed subpath ends where it started.
 */
type Control = { x: number; y: number; kind: 'C' | 'Q' };

export const svgPathToPolylines = (d: string): number[][] => {
    const lines: number[][] = [];
    let current: number[] = [];
    let x = 0;
    let y = 0;
    let startX = 0;
    let startY = 0;
    let lastControl: Control | null = null;
    const finish = () => {
        if (current.length >= 4) lines.push(current);
        current = [];
    };
    const lineTo = (nx: number, ny: number) => {
        if (!current.length) current.push(x, y);
        current.push(nx, ny);
        x = nx;
        y = ny;
    };
    const cubic = (c1x: number, c1y: number, c2x: number, c2y: number, ex: number, ey: number) => {
        if (!current.length) current.push(x, y);
        const steps = stepsFor(Math.hypot(c1x - x, c1y - y) + Math.hypot(c2x - c1x, c2y - c1y) + Math.hypot(ex - c2x, ey - c2y));
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const u = 1 - t;
            current.push(
                u * u * u * x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * ex,
                u * u * u * y + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ey,
            );
        }
        x = ex;
        y = ey;
    };
    const quad = (cx: number, cy: number, ex: number, ey: number) => {
        if (!current.length) current.push(x, y);
        const steps = stepsFor(Math.hypot(cx - x, cy - y) + Math.hypot(ex - cx, ey - cy));
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const u = 1 - t;
            current.push(u * u * x + 2 * u * t * cx + t * t * ex, u * u * y + 2 * u * t * cy + t * t * ey);
        }
        x = ex;
        y = ey;
    };
    for (const { cmd, args } of tokenize(d)) {
        const rel = cmd === cmd.toLowerCase();
        const ox = rel ? x : 0;
        const oy = rel ? y : 0;
        const upper = cmd.toUpperCase();
        let control: Control | null = null;
        switch (upper) {
            case 'M':
                finish();
                x = ox + args[0];
                y = oy + args[1];
                startX = x;
                startY = y;
                current.push(x, y);
                break;
            case 'L':
                lineTo(ox + args[0], oy + args[1]);
                break;
            case 'H':
                lineTo(ox + args[0], y);
                break;
            case 'V':
                lineTo(x, oy + args[0]);
                break;
            case 'C': {
                const c2 = { x: ox + args[2], y: oy + args[3] };
                cubic(ox + args[0], oy + args[1], c2.x, c2.y, ox + args[4], oy + args[5]);
                control = { x: c2.x, y: c2.y, kind: 'C' };
                break;
            }
            case 'S': {
                const c1: { x: number; y: number } = lastControl?.kind === 'C' ? { x: 2 * x - lastControl.x, y: 2 * y - lastControl.y } : { x, y };
                const c2 = { x: ox + args[0], y: oy + args[1] };
                cubic(c1.x, c1.y, c2.x, c2.y, ox + args[2], oy + args[3]);
                control = { x: c2.x, y: c2.y, kind: 'C' };
                break;
            }
            case 'Q': {
                const c = { x: ox + args[0], y: oy + args[1] };
                quad(c.x, c.y, ox + args[2], oy + args[3]);
                control = { x: c.x, y: c.y, kind: 'Q' };
                break;
            }
            case 'T': {
                const c: { x: number; y: number } = lastControl?.kind === 'Q' ? { x: 2 * x - lastControl.x, y: 2 * y - lastControl.y } : { x, y };
                quad(c.x, c.y, ox + args[0], oy + args[1]);
                control = { x: c.x, y: c.y, kind: 'Q' };
                break;
            }
            case 'A': {
                if (!current.length) current.push(x, y);
                const ex = ox + args[5];
                const ey = oy + args[6];
                current.push(...arcPoints(x, y, args[0], args[1], args[2], args[3] !== 0, args[4] !== 0, ex, ey));
                x = ex;
                y = ey;
                break;
            }
            case 'Z':
                if (current.length && (x !== startX || y !== startY)) lineTo(startX, startY);
                x = startX;
                y = startY;
                finish();
                current.push(x, y);
                break;
            default:
                break;
        }
        lastControl = control;
    }
    finish();
    return lines;
};

// --- Applying an answer --------------------------------------------------------

const PEN_SIZE = { thin: 1.9, normal: 2.8, bold: 4.5 } as const;
const TEXT_SIZE = { s: 14, m: 20, l: 28 } as const;

const shift = (stroke: InkStroke, dx: number, dy: number): InkStroke => {
    const points = stroke.points.slice();
    for (let i = 0; i + 1 < points.length; i += 3) {
        points[i] += dx;
        points[i + 1] += dy;
    }
    return { ...stroke, points };
};

/** The most used ink colour among the given strokes, for new ink that should match. */
export const dominantColor = (strokes: InkStroke[], fallback: string): string => {
    const counts = new Map<string, number>();
    strokes.forEach((s) => {
        if (s.tool !== 'marker') counts.set(s.color, (counts.get(s.color) || 0) + s.points.length);
    });
    let best = fallback;
    let most = 0;
    counts.forEach((count, color) => {
        if (count > most) {
            most = count;
            best = color;
        }
    });
    return best;
};

export type InkApplyResult = {
    content: DrawingContent;
    notes: NoteWrite[];
    /** Whether anything on the page changed (an answer may only reply or write to the note). */
    changed: boolean;
    /** Strokes and labels the answer added, for showing them. */
    added: { strokes: InkStroke[]; texts: InkText[] };
};

type Placement = { docWidth: number; textBoxes?: TextBox[] };
type Rect = { minX: number; minY: number; maxX: number; maxY: number };

// Use measured boxes for existing labels where available. New labels have not
// reached the native text layout yet, so allow extra room for wide characters.
const labelBox = (item: InkText): Rect => {
    const lines = item.text.split('\n');
    const width = Math.max(item.size * 0.6, ...lines.map((line) =>
        [...line].reduce((sum, char) => sum + (/[\u2e80-\uffff]/u.test(char) ? 1.2 : 0.8) * item.size, 0)));
    return { minX: item.x, minY: item.y, maxX: item.x + width, maxY: item.y + lines.length * item.size * INK_TEXT_LINE_HEIGHT };
};

const overlap = (a: Rect, b: Rect, gap: number): boolean =>
    a.minX < b.maxX + gap && a.maxX + gap > b.minX && a.minY < b.maxY + gap && a.maxY + gap > b.minY;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(v, Math.max(lo, hi)));

// A page has a fixed width and a gap before the next sheet. Canvas drawings
// have no such edges. The picture frame can extend beyond a page (selection
// padding or viewport), so it cannot be used as the page boundary.
const pageFor = (y: number, width: number): { top: number; bottom: number } => {
    const pitch = pagePitch(width);
    const page = Math.max(0, Math.floor((y + (pitch - pageHeight(width)) / 2) / pitch));
    const top = page * pitch;
    return { top, bottom: top + pageHeight(width) };
};

const isCorrectionColor = (color: string): boolean => color.toLowerCase() === '#e5484d';

/**
 * Only red underlines paired with red labels are corrections. Other paths and
 * text retain the coordinates the assistant requested. If space is limited,
 * keep the line and label rather than dropping an action.
 */
const placeAnnotations = (
    content: DrawingContent,
    original: DrawingContent,
    added: { strokes: InkStroke[]; texts: InkText[] },
    placement?: Placement,
): void => {
    const redLabels = added.texts.filter((t) => isCorrectionColor(t.color));
    if (!redLabels.length) return;
    const lines = added.strokes.flatMap((stroke) => {
        if (!isCorrectionColor(stroke.color)) return [];
        const box = strokeBounds([stroke]);
        if (!box) return [];
        const length = box.maxX - box.minX;
        if (length < 8 || box.maxY - box.minY - 2 * stroke.size > Math.max(2, length * 0.03)) return [];
        return [{ stroke, box, length }];
    });
    if (!lines.length) return;

    const width = content.paper.layout === 'pages' && placement && placement.docWidth > 0
        ? placement.docWidth : null;
    const addedStrokes = new Set(added.strokes);
    const addedTexts = new Set(added.texts);
    const textIndices = new Map(original.texts.map((t, i) => [t, i]));
    const source: Rect[] = content.strokes.filter((s) => !addedStrokes.has(s)).flatMap((s) => {
        const box = strokeBounds([s]);
        return box ? [box] : [];
    });
    content.texts.filter((t) => !addedTexts.has(t)).forEach((t) => {
        const index = textIndices.get(t);
        const measured = index === undefined ? undefined : placement?.textBoxes?.[index];
        source.push(measured
            ? { minX: t.x, minY: t.y, maxX: t.x + measured.width, maxY: t.y + measured.height }
            : labelBox(t));
    });

    const used = new Set<InkStroke>();
    for (const label of redLabels) {
        let best: (typeof lines)[number] | undefined;
        let distance = Infinity;
        for (const line of lines) {
            if (used.has(line.stroke)) continue;
            const dx = Math.max(line.box.minX - label.x, 0, label.x - line.box.maxX);
            const dy = Math.abs(label.y - (line.box.minY + line.box.maxY) / 2);
            const d = Math.hypot(dx, dy);
            if (d < distance && d <= Math.max(line.length * 0.65, label.size * 6)) {
                best = line;
                distance = d;
            }
        }
        if (!best) continue;
        const line = best;
        used.add(line.stroke);
        const y = (line.box.minY + line.box.maxY) / 2;
        const nearby = source.filter((b) => b.minX < line.box.maxX && b.maxX > line.box.minX &&
            b.minY < y && Math.abs(y - b.maxY) <= Math.max(24, line.length * 0.3));
        // A red line and red label may also be part of a diagram.
        if (!nearby.length) continue;

        const gap = Math.max(4, label.size * 0.25);
        const page = width ? pageFor(y, width) : null;
        const inkBottom = Math.max(...nearby.map((b) => b.maxY));
        const dy = Math.max(0, inkBottom + gap - line.box.minY);
        const dx = width && line.length <= width
            ? (line.box.minX < 0 ? -line.box.minX : Math.min(0, width - line.box.maxX)) : 0;
        if ((dx || dy) && (!page || line.box.maxY + dy <= page.bottom)) {
            const moved = shift(line.stroke, dx, dy);
            const index = content.strokes.indexOf(line.stroke);
            const addedIndex = added.strokes.indexOf(line.stroke);
            if (index >= 0 && addedIndex >= 0) {
                content.strokes[index] = moved;
                added.strokes[addedIndex] = moved;
                line.stroke = moved;
                line.box = strokeBounds([moved])!;
            }
        }

        const box = labelBox(label);
        const w = box.maxX - box.minX;
        const h = box.maxY - box.minY;
        const center = (line.box.minX + line.box.maxX - w) / 2;
        const x = width ? clamp(center, 0, width - w) : center;
        const bottom = Math.max(line.box.maxY, inkBottom);
        const top = Math.min(line.box.minY, ...nearby.map((b) => b.minY));
        const occupied = [...source, ...added.strokes.flatMap((s) => {
            const b = strokeBounds([s]);
            return b ? [b] : [];
        }), ...added.texts.filter((t) => t !== label).map(labelBox)];
        const candidates = [
            { x, y: bottom + gap },
            { x, y: top - gap - h },
            { x: line.box.minX - gap - w, y: bottom + gap },
            { x: line.box.maxX + gap, y: bottom + gap },
        ];
        const position = candidates.find((p) =>
            (!page || (p.x >= 0 && p.x + w <= width! && p.y >= page.top && p.y + h <= page.bottom)) &&
            !occupied.some((b) => overlap({ minX: p.x, minY: p.y, maxX: p.x + w, maxY: p.y + h }, b, gap)));
        if (position) {
            label.x = position.x;
            label.y = position.y;
        } else if (page && width) {
            // Keep the model's position where possible, within the sheet.
            label.x = clamp(label.x, 0, width - w);
            label.y = clamp(label.y, page.top, page.bottom - h);
        }
    }
};

/**
 * The drawing after the model's actions. Strokes and labels are found by
 * identity, so ink drawn while the request ran is kept and nothing else is hit;
 * an id whose item is gone (erased meanwhile) is skipped.
 */
export const applyInkActions = (
    content: DrawingContent,
    actions: InkAction[],
    frame: InkFrame,
    refs: InkRefs,
    defaultColor: string,
    placement?: Placement,
): InkApplyResult => {
    const inv = 1 / frame.scale;
    const toDocX = (px: number) => frame.area.x + px * inv;
    const toDocY = (py: number) => frame.area.y + py * inv;
    let strokes = content.strokes.slice();
    let texts = content.texts.slice();
    const notes: NoteWrite[] = [];
    const added: { strokes: InkStroke[]; texts: InkText[] } = { strokes: [], texts: [] };
    let changed = false;

    const replaceStroke = (from: InkStroke, to: InkStroke | null) => {
        const index = strokes.indexOf(from);
        if (index < 0) return false;
        if (to) strokes[index] = to;
        else strokes.splice(index, 1);
        return true;
    };
    const replaceText = (from: InkText, to: InkText | null) => {
        const index = texts.indexOf(from);
        if (index < 0) return false;
        if (to) texts[index] = to;
        else texts.splice(index, 1);
        return true;
    };
    // Items edited by an earlier action are followed to their new version.
    const liveStroke = new Map<string, InkStroke>(refs.strokes);
    const liveText = new Map<string, InkText>(refs.texts);

    for (const action of actions) {
        switch (action.type) {
            case 'delete':
                action.ids.forEach((id) => {
                    const stroke = liveStroke.get(id);
                    if (stroke && replaceStroke(stroke, null)) {
                        liveStroke.delete(id);
                        changed = true;
                    }
                    const text = liveText.get(id);
                    if (text && replaceText(text, null)) {
                        liveText.delete(id);
                        changed = true;
                    }
                });
                break;
            case 'move': {
                if (!action.dx && !action.dy) break;
                const dx = action.dx * inv;
                const dy = action.dy * inv;
                action.ids.forEach((id) => {
                    const stroke = liveStroke.get(id);
                    if (stroke) {
                        const moved = shift(stroke, dx, dy);
                        if (replaceStroke(stroke, moved)) {
                            liveStroke.set(id, moved);
                            changed = true;
                        }
                    }
                    const text = liveText.get(id);
                    if (text) {
                        const moved = { ...text, x: text.x + dx, y: text.y + dy };
                        if (replaceText(text, moved)) {
                            liveText.set(id, moved);
                            changed = true;
                        }
                    }
                });
                break;
            }
            case 'recolor':
                action.ids.forEach((id) => {
                    const stroke = liveStroke.get(id);
                    if (stroke && stroke.color.toLowerCase() !== action.color.toLowerCase()) {
                        const next = { ...stroke, color: action.color };
                        if (replaceStroke(stroke, next)) {
                            liveStroke.set(id, next);
                            changed = true;
                        }
                    }
                    const text = liveText.get(id);
                    if (text && text.color.toLowerCase() !== action.color.toLowerCase()) {
                        const next = { ...text, color: action.color };
                        if (replaceText(text, next)) {
                            liveText.set(id, next);
                            changed = true;
                        }
                    }
                });
                break;
            case 'add_text': {
                const label: InkText = {
                    x: toDocX(action.x),
                    y: toDocY(action.y),
                    text: action.text,
                    size: TEXT_SIZE[action.size || 'm'] ?? TEXT_SIZE.m,
                    color: action.color || defaultColor,
                };
                texts = [...texts, label];
                added.texts.push(label);
                changed = true;
                break;
            }
            case 'add_paths':
                action.paths.forEach((path) => {
                    const size = PEN_SIZE[path.width || 'normal'] ?? PEN_SIZE.normal;
                    svgPathToPolylines(path.d).forEach((line) => {
                        const points: number[] = [];
                        for (let i = 0; i + 1 < line.length; i += 2) {
                            const px = toDocX(line[i]);
                            const py = toDocY(line[i + 1]);
                            const n = points.length;
                            // Repeated points add nothing and only slow the outline down.
                            if (n >= 3 && Math.hypot(px - points[n - 3], py - points[n - 2]) < 0.3) continue;
                            points.push(px, py, 0.5);
                        }
                        if (points.length < 6) return;
                        const stroke: InkStroke = {
                            tool: 'ballpoint',
                            color: path.color || defaultColor,
                            size,
                            points,
                            cut: true,
                            shape: true,
                        };
                        strokes = [...strokes, stroke];
                        added.strokes.push(stroke);
                        changed = true;
                    });
                });
                break;
            case 'write_note':
                if (hasInkText(action.markdown)) {
                    notes.push({ markdown: action.markdown.trim(), mode: action.mode === 'replace' ? 'replace' : 'append' });
                }
                break;
            default:
                break;
        }
    }
    if (added.texts.length) {
        placeAnnotations({ ...content, strokes, texts }, content, added, placement);
    }
    return { content: changed ? { ...content, strokes, texts } : content, notes, changed, added };
};

/** Keeps only actions of known shape from a server answer (it validates too; this is the app's own guard). */
export const parseInkActions = (value: unknown): InkAction[] => {
    if (!Array.isArray(value)) return [];
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
    const color = (v: unknown) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined);
    const out: InkAction[] = [];
    for (const raw of value) {
        if (!raw || typeof raw !== 'object') continue;
        const a = raw as Record<string, unknown>;
        if (a.type === 'add_text' && typeof a.text === 'string' && hasInkText(a.text) && num(a.x) !== null && num(a.y) !== null) {
            const size = a.size === 's' || a.size === 'l' ? a.size : 'm';
            out.push({ type: 'add_text', x: num(a.x)!, y: num(a.y)!, text: a.text, size, color: color(a.color) });
        } else if (a.type === 'add_paths' && Array.isArray(a.paths)) {
            const paths = a.paths
                .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && typeof (p as any).d === 'string')
                .map((p) => ({
                    d: p.d as string,
                    color: color(p.color),
                    width: (p.width === 'thin' || p.width === 'bold' ? p.width : 'normal') as 'thin' | 'normal' | 'bold',
                }));
            if (paths.length) out.push({ type: 'add_paths', paths });
        } else if (a.type === 'delete') {
            out.push({ type: 'delete', ids: ids(a.ids) });
        } else if (a.type === 'move' && num(a.dx) !== null && num(a.dy) !== null) {
            out.push({ type: 'move', ids: ids(a.ids), dx: num(a.dx)!, dy: num(a.dy)! });
        } else if (a.type === 'recolor' && color(a.color)) {
            out.push({ type: 'recolor', ids: ids(a.ids), color: color(a.color)! });
        } else if (a.type === 'write_note' && typeof a.markdown === 'string') {
            out.push({ type: 'write_note', markdown: a.markdown, mode: a.mode === 'replace' ? 'replace' : 'append' });
        }
    }
    return out;
};
