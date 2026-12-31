import { DARK_MARKER_OPACITY, INK_TEXT_LINE_HEIGHT, INK_TOOLS, INK_TOOL_ORDER, InkBounds, InkImage, InkStroke, InkText, InkTool, boundsOf, invertedInkColor, outlineToSvgPath, shapeIsClosed, shapeWidth, strokeBounds, strokeOutlineFor } from './ink';
import {
    DEFAULT_PAPER,
    LEGACY_PAPER,
    PAPER_LAYOUTS,
    PAPER_MARGIN_COLOR,
    PAPER_MARGIN_X,
    PAPER_PATTERNS,
    PaperStyle,
    pageHeight,
    pagePitch,
    paperDotRadius,
    paperLineColor,
    paperStep,
} from './paper';

// A drawing lives in the note like the audio card does: an <img> whose src is
// an SVG preview followed by a marker and the editable strokes. Every client
// that renders the note HTML shows the picture; only the canvas reads the strokes.
export const DRAWING_MARKER = '#vaulto-drawing=';
export const DRAWING_OPEN_MESSAGE_TYPE = 'vaulto-open-drawing';

/** A recording made in the drawing: its audio file in the note and length in seconds. */
export type InkRecording = { path: string; duration: number };

export type DrawingDocument = {
    id: string;
    /** Width of the document coordinate space (the canvas width it was started on). */
    width: number;
    strokes: InkStroke[];
    texts?: InkText[];
    paper?: PaperStyle;
    /** Photos and PDF pages under the ink. */
    images?: InkImage[];
    /**
     * Recordings made while drawing (encrypted audio files of the note); strokes
     * point into this list by index (InkStroke.rec / at).
     */
    recordings?: InkRecording[];
    /** Handwriting read on the device, for search and AI (see handwriting.ts). */
    recognized?: { sig: string; text: string; lang?: string };
    /**
     * Where the tapped drawing sits in the editor document (not stored). A
     * pasted copy has the same id, so the edit goes back to this exact node.
     */
    pos?: number;
};

/** Pattern line colour of the theme paper in the SVG (light theme; dark mode inverts the image). */
const SVG_THEME_LINE = '#DEE2E6';

const escapeXml = (text: string): string =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;');

/**
 * Extent of everything drawn or typed. Use actual layout sizes when the
 * editor has them. Previews without a font can only estimate label widths.
 */
export const drawingBounds = (
    strokes: InkStroke[], texts: InkText[] = [], images: InkImage[] = [],
    boxes?: { width: number; height: number }[],
): InkBounds | null => {
    const box = strokeBounds(strokes) || { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    images.forEach((item) => {
        box.minX = Math.min(box.minX, item.x);
        box.minY = Math.min(box.minY, item.y);
        box.maxX = Math.max(box.maxX, item.x + item.width);
        box.maxY = Math.max(box.maxY, item.y + item.height);
    });
    texts.forEach((item, index) => {
        let size = boxes?.[index];
        if (!size) {
            const lines = item.text.split('\n');
            const longest = lines.reduce((max, line) => Math.max(max, line.length), 1);
            size = { width: longest * item.size * 0.6, height: Math.max(1, lines.length) * item.size * INK_TEXT_LINE_HEIGHT };
        }
        box.minX = Math.min(box.minX, item.x);
        box.maxX = Math.max(box.maxX, item.x + size.width);
        box.minY = Math.min(box.minY, item.y);
        box.maxY = Math.max(box.maxY, item.y + size.height);
    });
    return Number.isFinite(box.minY) ? box : null;
};

const PADDING = 16;
/**
 * The note's preview of a drawing with pictures is at most this many widths
 * tall: the WebView draws an <img> as one raster, and a page-tall one at
 * tablet width was dropped (blank after scrolling; measured on a 2560x1600 AVD).
 */
const PREVIEW_MAX_ASPECT = 1;
/** Height of the fade at the bottom of a cut-off preview (document units). */
const PREVIEW_FADE = 120;
/** SVG coordinates are stored in half pixels: sharp on 2-3x screens, still integers. */
const SVG_SCALE = 2;

// Only what would break the data URI, the marker split or the HTML attribute is
// escaped; full encodeURIComponent tripled the size (every comma and space).
const escapeForSrc = (text: string): string =>
    text
        .replace(/%/g, '%25')
        .replace(/#/g, '%23')
        .replace(/"/g, '%22')
        .replace(/</g, '%3C')
        .replace(/>/g, '%3E')
        .replace(/&/g, '%26');

// The JSON payload carries label text verbatim: a raw ' in it could read as an
// attribute to the legacy audio regexes that scan whole <img> tags. (The SVG
// part needs no such escape: its text is XML-escaped, ' included.)
const escapePayload = (text: string): string => escapeForSrc(text).replace(/'/g, '%27');
const MIN_HEIGHT = 120;

/** The stored number, or the fallback when it is missing (0 is a real value). */
const num = (value: unknown, fallback: number): number => {
    const parsed = Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isFinite(parsed) ? parsed : fallback;
};

// Points are stored as deltas in tenths of a pixel and pressure in hundredths:
// about a third of the size of plain JSON numbers.
const encodeStroke = (stroke: InkStroke): (string | number)[] => {
    const out: (string | number)[] = [INK_TOOL_ORDER.indexOf(stroke.tool), stroke.color, Math.round(stroke.size * 10)];
    let px = 0;
    let py = 0;
    for (let i = 0; i + 2 < stroke.points.length; i += 3) {
        const x = Math.round(stroke.points[i] * 10);
        const y = Math.round(stroke.points[i + 1] * 10);
        out.push(x - px, y - py, Math.round(stroke.points[i + 2] * 100));
        px = x;
        py = y;
    }
    return out;
};

const decodeStroke = (raw: unknown): InkStroke | null => {
    if (!Array.isArray(raw) || raw.length < 3) {
        return null;
    }
    const tool: InkTool = INK_TOOL_ORDER[Number(raw[0])] || 'fountain';
    const points: number[] = [];
    let x = 0;
    let y = 0;
    for (let i = 3; i + 2 < raw.length; i += 3) {
        x += Number(raw[i]) || 0;
        y += Number(raw[i + 1]) || 0;
        points.push(x / 10, y / 10, num(raw[i + 2], 50) / 100);
    }
    return {
        tool,
        color: typeof raw[1] === 'string' ? raw[1] : '#1D1D1F',
        size: num(raw[2], 20) / 10,
        points,
    };
};

const decodeStrokes = (raw: unknown, cuts: unknown, shapes: unknown): InkStroke[] => {
    const cut = new Set(Array.isArray(cuts) ? cuts.map(Number) : []);
    const shape = new Set(Array.isArray(shapes) ? shapes.map(Number) : []);
    const strokes: InkStroke[] = [];
    (Array.isArray(raw) ? raw : []).forEach((item, index) => {
        const stroke = decodeStroke(item);
        if (stroke) {
            strokes.push({
                ...stroke,
                ...(cut.has(index) ? { cut: true } : {}),
                ...(shape.has(index) ? { shape: true } : {}),
            });
        }
    });
    return strokes;
};

export const parseDrawingSrc = (src: string | null | undefined): DrawingDocument | null => {
    const index = (src || '').indexOf(DRAWING_MARKER);
    if (index === -1) {
        return null;
    }
    try {
        const parsed = JSON.parse(decodeURIComponent((src as string).slice(index + DRAWING_MARKER.length)));
        if (!parsed || typeof parsed.id !== 'string') {
            return null;
        }
        const texts: InkText[] = (Array.isArray(parsed.t) ? parsed.t : [])
            .filter((raw: unknown) => Array.isArray(raw) && raw.length >= 5 && typeof raw[4] === 'string')
            .map((raw: any[]) => ({
                x: (Number(raw[0]) || 0) / 10,
                y: (Number(raw[1]) || 0) / 10,
                size: num(raw[2], 180) / 10,
                color: typeof raw[3] === 'string' ? raw[3] : '#1D1D1F',
                text: raw[4],
            }));
        const paper: PaperStyle = Array.isArray(parsed.p)
            ? {
                pattern: PAPER_PATTERNS[Number(parsed.p[0])] || DEFAULT_PAPER.pattern,
                color: typeof parsed.p[1] === 'string' ? parsed.p[1] : null,
                layout: PAPER_LAYOUTS[Number(parsed.p[2])] || LEGACY_PAPER.layout,
            }
            : LEGACY_PAPER;
        const images: InkImage[] = (Array.isArray(parsed.im) ? parsed.im : [])
            .filter((raw: unknown) => Array.isArray(raw) && raw.length >= 5 && typeof raw[4] === 'string' && raw[4])
            .map((raw: any[]) => ({
                x: (Number(raw[0]) || 0) / 10,
                y: (Number(raw[1]) || 0) / 10,
                width: Math.max(1, (Number(raw[2]) || 0) / 10),
                height: Math.max(1, (Number(raw[3]) || 0) / 10),
                data: raw[4],
                thumb: typeof raw[5] === 'string' ? raw[5] : '',
            }));
        const recordings: InkRecording[] = Array.isArray(parsed.ar)
            ? parsed.ar.filter((raw: unknown) => Array.isArray(raw) && typeof raw[0] === 'string' && raw[0])
                .map((raw: any[]) => ({ path: raw[0], duration: Number(raw[1]) || 0 }))
            : [];
        const strokes = decodeStrokes(parsed.s, parsed.c, parsed.g);
        // Timings [strokeIndex, recordingIndex, ms, ...]; ones pointing nowhere are dropped.
        if (recordings.length && Array.isArray(parsed.at)) {
            for (let i = 0; i + 2 < parsed.at.length; i += 3) {
                const stroke = strokes[Number(parsed.at[i])];
                const rec = Number(parsed.at[i + 1]);
                const at = Number(parsed.at[i + 2]);
                if (stroke && recordings[rec] && Number.isFinite(at) && at >= 0) {
                    stroke.rec = rec;
                    stroke.at = at;
                }
            }
        }
        const recognized = Array.isArray(parsed.r) && typeof parsed.r[0] === 'string' && typeof parsed.r[1] === 'string'
            ? { sig: parsed.r[0], text: parsed.r[1], ...(typeof parsed.r[2] === 'string' ? { lang: parsed.r[2] } : {}) }
            : undefined;
        return {
            id: parsed.id,
            width: Number(parsed.w) || 800,
            strokes,
            texts,
            ...(recordings.length ? { recordings } : {}),
            ...(images.length ? { images } : {}),
            paper,
            ...(recognized ? { recognized } : {}),
        };
    } catch {
        return null;
    }
};

/** SVG pattern tile of the paper, its origin at (0, y) in document coordinates. */
const patternDef = (id: string, paper: PaperStyle, y: number): string => {
    const step = paperStep(paper.pattern);
    const S = SVG_SCALE;
    const line = paper.color ? paperLineColor(paper.color, SVG_THEME_LINE) : SVG_THEME_LINE;
    const t = step * S;
    const half = t / 2;
    const tile = paper.pattern === 'dots'
        ? `<circle cx='${half}' cy='${half}' r='${paperDotRadius * S}' fill='${line}'/>`
        : `<path d='M0 ${half}H${t}${paper.pattern === 'grid' || paper.pattern === 'smallGrid' ? `M${half} 0V${t}` : ''}' stroke='${line}' stroke-width='${S}' fill='none'/>`;
    return `<pattern id='${id}'${y ? ` y='${Math.round(y * S)}'` : ''} width='${t}' height='${t}' patternUnits='userSpaceOnUse'>${tile}</pattern>`;
};

/** Paper of the rectangle (document coordinates) as SVG: sheet colour, pattern, margin line. */
const sheetSvg = (paper: PaperStyle, id: string, x: number, y: number, width: number, height: number): string => {
    const S = SVG_SCALE;
    const rect = `x='${Math.round(x * S)}' y='${Math.round(y * S)}' width='${Math.round(width * S)}' height='${Math.round(height * S)}'`;
    let out = paper.color ? `<rect ${rect} fill='${paper.color}'/>` : '';
    if (paperStep(paper.pattern)) {
        out += `<rect ${rect} fill='url(#${id})'/>`;
        if (paper.pattern === 'margin' && x <= PAPER_MARGIN_X && x + width >= PAPER_MARGIN_X) {
            out += `<path d='M${PAPER_MARGIN_X * S} ${Math.round(y * S)}v${Math.round(height * S)}' stroke='${PAPER_MARGIN_COLOR}' stroke-width='${S}'/>`;
        }
    }
    return out;
};

/** A straightened shape as an SVG line of even width with round joins. */
const shapeSvg = (stroke: InkStroke): string => {
    const S = SVG_SCALE;
    const pts = stroke.points;
    let px = Math.round(pts[0] * S);
    let py = Math.round(pts[1] * S);
    let d = `M${px} ${py}l`;
    let segments = 0;
    for (let i = 3; i + 1 < pts.length; i += 3) {
        const x = Math.round(pts[i] * S);
        const y = Math.round(pts[i + 1] * S);
        if (x === px && y === py) {
            continue;
        }
        d += `${segments && x - px >= 0 ? ' ' : ''}${x - px}${y - py >= 0 ? ' ' : ''}${y - py}`;
        px = x;
        py = y;
        segments += 1;
    }
    if (!segments) {
        return '';
    }
    const spec = INK_TOOLS[stroke.tool];
    const opacity = spec?.opacity ?? 1;
    return `<path d='${d}${shapeIsClosed(pts) ? 'z' : ''}' fill='none' stroke='${stroke.color}' stroke-width='${Math.round(shapeWidth(stroke) * S * 10) / 10}' stroke-linejoin='round' stroke-linecap='round'${opacity < 1 ? ` stroke-opacity='${opacity}'` : ''}${stroke.tool === 'marker' ? " style='mix-blend-mode:multiply'" : ''}/>`;
};

/** How far (px) the preview's outline may leave the ink to do with fewer points: less than its rounding does. */
const PREVIEW_TOLERANCE = 0.3;

/** One stroke of the preview; `tolerance` as in outlineToSvgPath. */
const strokeSvg = (stroke: InkStroke, tolerance: number): string => {
    if (stroke.shape) {
        return shapeSvg(stroke);
    }
    const d = outlineToSvgPath(strokeOutlineFor(stroke), SVG_SCALE, tolerance);
    if (!d) {
        return '';
    }
    const spec = INK_TOOLS[stroke.tool];
    const opacity = spec?.opacity ?? 1;
    return `<path d='${d}' fill='${stroke.color}'${opacity < 1 ? ` fill-opacity='${opacity}'` : ''}${spec?.grain ? " filter='url(#g)'" : ''}${stroke.tool === 'marker' ? " style='mix-blend-mode:multiply'" : ''}/>`;
};

// A stroke as it stands in the src: its picture and its samples. Strokes are never mutated, so
// it is worked out once: a save after one more stroke only does that stroke,
// not the whole drawing again.
type StoredStroke = { svg: string; data: string };
const storedStrokes = new WeakMap<InkStroke, StoredStroke>();
const storedStroke = (stroke: InkStroke): StoredStroke => {
    let stored = storedStrokes.get(stroke);
    if (!stored) {
        stored = { svg: escapeForSrc(strokeSvg(stroke, PREVIEW_TOLERANCE)), data: escapePayload(JSON.stringify(encodeStroke(stroke))) };
        storedStrokes.set(stroke, stored);
    }
    return stored;
};

/**
 * Works out ahead what saving will need for the strokes from index `from`, for
 * at most `budgetMs`. Returns where to go on from; strokes.length when done.
 */
export const prepareStrokes = (strokes: InkStroke[], from: number, budgetMs: number, now: () => number = Date.now): number => {
    const until = now() + budgetMs;
    let index = from;
    while (index < strokes.length) {
        if (storedStrokes.has(strokes[index])) {
            index += 1;
            continue;
        }
        if (now() >= until) {
            break;
        }
        storedStroke(strokes[index]);
        index += 1;
    }
    return index;
};

/** `whole`: for a file of its own, not the note's light preview: never cut off, pictures in full size. */
export const buildDrawingSvg = (doc: DrawingDocument, whole = false): string => {
    const { head, tail } = drawingSvgFrame(doc, whole);
    return head + doc.strokes.map((stroke) => strokeSvg(stroke, PREVIEW_TOLERANCE)).join('') + tail;
};

/** Everything of the drawing's SVG that goes before and after its strokes. */
const drawingSvgFrame = (doc: DrawingDocument, whole: boolean): { head: string; tail: string; top: number; width: number; height: number } => {
    const texts = doc.texts || [];
    const paper = doc.paper || DEFAULT_PAPER;
    const hasSheet = !!paper.color || paper.pattern !== 'blank';
    const images = doc.images || [];
    const bounds = drawingBounds(doc.strokes, texts, images);
    const S = SVG_SCALE;
    let left: number;
    let top: number;
    let width: number;
    let height: number;
    if (paper.layout === 'canvas') {
        // An unbounded sheet: frame what was drawn, wherever it is.
        left = bounds ? Math.floor(bounds.minX - PADDING) : 0;
        top = bounds ? Math.floor(bounds.minY - PADDING) : 0;
        width = bounds ? Math.ceil(bounds.maxX + PADDING) - left : Math.round(doc.width);
        height = Math.max(MIN_HEIGHT, bounds ? Math.ceil(bounds.maxY + PADDING) - top : MIN_HEIGHT);
    } else {
        // Pages keep their full width and, on visible paper, start at the top of
        // the first page; plain ink is cropped to what was drawn.
        left = 0;
        width = Math.round(doc.width);
        top = bounds && !hasSheet ? Math.max(0, Math.floor(bounds.minY - PADDING)) : 0;
        height = Math.max(MIN_HEIGHT, bounds ? Math.ceil(bounds.maxY + PADDING) - top : MIN_HEIGHT);
    }
    // The note shows a drawing as one picture: a tall one with pictures (PDF
    // pages) is more than the note's WebView will draw, so the preview stops
    // and fades out; the whole drawing opens on tap.
    const maxHeight = Math.round(width * PREVIEW_MAX_ASPECT);
    // Only drawings with pictures (PDF pages, photos): plain ink keeps its whole preview, as before.
    const cut = !whole && images.length > 0 && height > maxHeight + PADDING;
    if (cut) {
        height = maxHeight;
    }
    let sheet = '';
    let sheetDefs = '';
    if (hasSheet) {
        if (paper.layout === 'canvas') {
            sheetDefs = paperStep(paper.pattern) ? patternDef('p', paper, 0) : '';
            sheet = sheetSvg(paper, 'p', left, top, width, height);
        } else {
            // Each page is its own sheet, the pattern starting at its top edge.
            const pitch = pagePitch(doc.width);
            const sheetHeight = pageHeight(doc.width);
            for (let page = Math.floor(top / pitch); page * pitch < top + height; page++) {
                const pageTop = page * pitch;
                const y = Math.max(top, pageTop);
                const bottom = Math.min(top + height, pageTop + sheetHeight);
                if (bottom <= y) {
                    continue;
                }
                if (paperStep(paper.pattern)) {
                    sheetDefs += patternDef(`p${page}`, paper, pageTop);
                }
                sheet += sheetSvg(paper, `p${page}`, 0, y, width, bottom - y);
            }
        }
    }
    const textNodes = texts.map((item) => item.text.split('\n').map((lineText, index) => {
        if (!lineText) {
            return '';
        }
        const baseline = item.y + item.size * (0.82 + index * INK_TEXT_LINE_HEIGHT);
        return `<text x='${Math.round(item.x * S)}' y='${Math.round(baseline * S)}' font-size='${Math.round(item.size * S)}' font-family='Roboto,Helvetica,Arial,sans-serif' fill='${item.color}'>${escapeXml(lineText)}</text>`;
    }).join('')).join('');
    // Same graphite grain as the canvas: noise as an alpha mask over the ink.
    const grain = doc.strokes.some((stroke) => INK_TOOLS[stroke.tool]?.grain)
        ? `<filter id='g'><feTurbulence type='fractalNoise' baseFrequency='${0.9 / SVG_SCALE}' numOctaves='2' seed='3'/>`
            + "<feColorMatrix values='0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 2.6 0 0 0 -0.55'/>"
            + "<feComposite in='SourceGraphic' operator='in'/></filter>"
        : '';
    const fadeColor = paper.color || '#FFFFFF';
    const fadeDef = cut
        ? `<linearGradient id='f' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='${fadeColor}' stop-opacity='0'/><stop offset='1' stop-color='${fadeColor}'/></linearGradient>`
        : '';
    const fade = cut
        ? `<rect x='${left * S}' y='${Math.round((top + height - PREVIEW_FADE) * S)}' width='${width * S}' height='${PREVIEW_FADE * S}' fill='url(#f)'/>`
        : '';
    const defs = grain || sheetDefs || fadeDef ? `<defs>${sheetDefs}${grain}${fadeDef}</defs>` : '';
    // Pictures as their small copy: the preview stays light; the canvas uses the full one.
    const imageNodes = images.filter((item) => item.y < top + height && item.y + item.height > top).map((item) => `<image x='${Math.round(item.x * S)}' y='${Math.round(item.y * S)}' width='${Math.round(item.width * S)}' height='${Math.round(item.height * S)}' preserveAspectRatio='none' href='data:image/jpeg;base64,${(whole ? item.data : item.thumb) || item.data}'/>`).join('');
    // class='vp': a sheet with its own colour must not be inverted in dark mode (see drawingEmbeds).
    return {
        head: `<svg xmlns='http://www.w3.org/2000/svg'${paper.color ? " class='vp'" : ''} width='${width}' height='${height}' viewBox='${left * S} ${top * S} ${width * S} ${height * S}'>${defs}${sheet}${imageNodes}`,
        tail: `${textNodes}${fade}</svg>`,
        top,
        width,
        height,
    };
};

/**
 * A drawing's SVG as dark mode shows it on the theme paper: every colour
 * smart-inverted, except highlighter strokes, which keep their own colour and
 * lighten what is under them (see DARK_MARKER_OPACITY). Highlighters are the
 * only paths with mix-blend-mode:multiply.
 */
export const darkDrawingSvg = (svg: string): string =>
    svg.replace(/<[^>]+>/g, (tag) => (tag.includes('mix-blend-mode:multiply')
        ? tag
            .replace(/ (fill|stroke)-opacity='[\d.]+'/, ` $1-opacity='${DARK_MARKER_OPACITY}'`)
            .replace('mix-blend-mode:multiply', 'mix-blend-mode:screen')
        : tag.replace(/(fill|stroke|stop-color)='(#[0-9A-Fa-f]{6})'/g, (_m, attr, hex) => `${attr}='${invertedInkColor(hex)}'`)));

const encodeRecordings = (doc: DrawingDocument): { ar?: (string | number)[][]; at?: number[] } => {
    const recordings = doc.recordings || [];
    const kept: number[] = [];
    const ar: (string | number)[][] = [];
    recordings.forEach((rec, index) => {
        if (rec && rec.path) {
            kept[index] = ar.length;
            ar.push([rec.path, Math.round(rec.duration * 10) / 10]);
        }
    });
    if (!ar.length) return {};
    const at: number[] = [];
    doc.strokes.forEach((stroke, index) => {
        if (stroke.at !== undefined && stroke.rec !== undefined && kept[stroke.rec] !== undefined) {
            at.push(index, kept[stroke.rec], Math.round(stroke.at));
        }
    });
    return at.length ? { ar, at } : { ar };
};

/** True when a drawing has anything in it: ink, labels or pictures (an empty one is removed). */
export const drawingHasContent = (doc: Pick<DrawingDocument, 'strokes' | 'texts' | 'images'>): boolean =>
    doc.strokes.length > 0 || (doc.texts?.length ?? 0) > 0 || (doc.images?.length ?? 0) > 0;

export const buildDrawingSrc = (doc: DrawingDocument): string => {
    // The strokes (`s`, right after these) are joined from their stored text.
    const start = JSON.stringify({ v: 1, id: doc.id, w: Math.round(doc.width) }).slice(0, -1);
    const rest = {
        // Strokes the eraser cut (indices into s); older versions ignore it and taper them.
        ...(doc.strokes.some((stroke) => stroke.cut)
            ? { c: doc.strokes.flatMap((stroke, index) => (stroke.cut ? [index] : [])) }
            : {}),
        // Straightened shapes (indices into s); older versions draw them as ink.
        ...(doc.strokes.some((stroke) => stroke.shape)
            ? { g: doc.strokes.flatMap((stroke, index) => (stroke.shape ? [index] : [])) }
            : {}),
        ...(doc.texts && doc.texts.length
            ? { t: doc.texts.map((item) => [Math.round(item.x * 10), Math.round(item.y * 10), Math.round(item.size * 10), item.color, item.text]) }
            : {}),
        // Pictures [x, y, width, height, jpeg, small jpeg] (×10); older versions drop them.
        ...(doc.images && doc.images.length
            ? { im: doc.images.map((item) => [Math.round(item.x * 10), Math.round(item.y * 10), Math.round(item.width * 10), Math.round(item.height * 10), item.data, item.thumb]) }
            : {}),
        // Recordings [[path, seconds], ...] and stroke timings [stroke, recording, ms, ...];
        // a recording still being saved (no path yet) is left out with its timings.
        ...encodeRecordings(doc),
        // Recognized handwriting [signature of the ink, text, language if known]; older
        // versions read the first two and drop the rest.
        ...(doc.recognized && doc.recognized.text
            ? { r: [doc.recognized.sig, doc.recognized.text, ...(doc.recognized.lang ? [doc.recognized.lang] : [])] }
            : {}),
        // Always stored: a drawing without `p` predates pages and opens as a canvas.
        p: [
            PAPER_PATTERNS.indexOf((doc.paper || DEFAULT_PAPER).pattern),
            (doc.paper || DEFAULT_PAPER).color,
            PAPER_LAYOUTS.indexOf((doc.paper || DEFAULT_PAPER).layout),
        ],
    };
    const stored = doc.strokes.map(storedStroke);
    const { head, tail } = drawingSvgFrame(doc, false);
    const svg = escapeForSrc(head) + stored.map((stroke) => stroke.svg).join('') + escapeForSrc(tail);
    // `rest` always has the paper, so there is a comma to put.
    const payload = `${escapePayload(`${start},"s":[`)}${stored.map((stroke) => stroke.data).join(',')}${escapePayload(`],${JSON.stringify(rest).slice(1)}`)}`;
    return `data:image/svg+xml;charset=utf-8,${svg}${DRAWING_MARKER}${payload}`;
};

/**
 * The id of the drawing in a src, read off the start of its payload: a large
 * drawing takes long to decode, and the id is all that is needed to find it.
 */
export const drawingIdOf = (src: string): string | null => {
    const markerAt = src.indexOf(DRAWING_MARKER);
    if (markerAt === -1) {
        return null;
    }
    const start = src.slice(markerAt + DRAWING_MARKER.length, markerAt + DRAWING_MARKER.length + 200);
    const match = /^\{%22v%22:1,%22id%22:%22([A-Za-z0-9_-]+)%22,/.exec(start);
    return match ? match[1] : parseDrawingSrc(src)?.id ?? null;
};

/** In a thumbnail strokes are simplified to this share of its width (it is some 400 pixels wide). */
const THUMBNAIL_DETAIL = 1 / 800;
/** A thumbnail this many widths tall shows only its top (DrawingThumbnail); of the rest nothing is drawn. */
const THUMBNAIL_TALL = 3;
const THUMBNAIL_SHOWN = 2;

/**
 * The outline going round one way whatever the stroke (a dot goes the other
 * way): in a path they share, strokes that cross then add up, not cut out.
 */
const oneWayOutline = (stroke: InkStroke): number[] => {
    const outline = strokeOutlineFor(stroke);
    const count = outline.length / 2;
    let area = 0;
    for (let i = 0; i < count; i++) {
        const j = (i + 1) % count;
        area += outline[i * 2] * outline[j * 2 + 1] - outline[j * 2] * outline[i * 2 + 1];
    }
    if (area <= 0) {
        return outline;
    }
    const turned: number[] = [];
    for (let i = count - 1; i >= 0; i--) {
        turned.push(outline[i * 2], outline[i * 2 + 1]);
    }
    return turned;
};

/** Strokes as few paths of little detail: a card draws every path as a view of its own. */
const thumbnailStrokes = (strokes: InkStroke[], tolerance: number): string => {
    let out = '';
    let open = '';
    let look = '';
    const close = () => {
        if (open) {
            out += `<path d='${open}'${look}/>`;
        }
        open = '';
    };
    strokes.forEach((stroke) => {
        if (stroke.shape || stroke.tool === 'marker') {
            // A highlighter darkens where strokes cross, so each stays a path of its own.
            close();
            out += strokeSvg(stroke, tolerance);
            return;
        }
        const d = outlineToSvgPath(oneWayOutline(stroke), SVG_SCALE, tolerance);
        if (!d) {
            return;
        }
        const opacity = INK_TOOLS[stroke.tool]?.opacity ?? 1;
        const next = ` fill='${stroke.color}'${opacity < 1 ? ` fill-opacity='${opacity}'` : ''}`;
        if (next !== look || open.length > 20000) {
            close();
            look = next;
        }
        open += d;
    });
    close();
    return out;
};

/**
 * A picture of the first drawing in note HTML for a thumbnail in the notes
 * list, framed tightly around what is drawn (a page keeps its full width in
 * the note, which would make the thumbnail tiny); null when there is none.
 */
export const firstDrawingSvg = (html: string): string | null => {
    const markerAt = html.indexOf(DRAWING_MARKER);
    if (markerAt === -1) {
        return null;
    }
    const start = html.lastIndexOf('data:image/svg+xml', markerAt);
    const quote = start > 0 ? html[start - 1] : '"';
    const end = html.indexOf(quote === "'" ? "'" : '"', markerAt);
    const doc = start === -1 ? null : parseDrawingSrc(html.slice(start, end === -1 ? undefined : end));
    if (!doc || !drawingHasContent(doc)) {
        return null;
    }
    const { head, tail, top, width, height } = drawingSvgFrame({ ...doc, paper: { ...(doc.paper || DEFAULT_PAPER), layout: 'canvas' } }, false);
    const bottom = height > width * THUMBNAIL_TALL ? top + width * THUMBNAIL_SHOWN : Infinity;
    const shown = doc.strokes.filter((stroke) => (boundsOf(stroke)?.minY ?? Infinity) <= bottom);
    return head + thumbnailStrokes(shown, Math.max(PREVIEW_TOLERANCE, width * THUMBNAIL_DETAIL)) + tail;
};

export type DrawingHtmlAnchor = { before: string; after: string; offset: number };

/** Remember the surrounding HTML before removing an image, so it can be restored in place. */
export const drawingHtmlAnchor = (html: string, id: string): DrawingHtmlAnchor | null => {
    const tags = /<img\b[^>]*>/gi;
    let tag: RegExpExecArray | null;
    while ((tag = tags.exec(html))) {
        const src = /\ssrc=(["'])(.*?)\1/i.exec(tag[0])?.[2];
        if (src && parseDrawingSrc(src)?.id === id) {
            return {
                before: html.slice(Math.max(0, tag.index - 160), tag.index),
                after: html.slice(tags.lastIndex, tags.lastIndex + 160),
                offset: tag.index,
            };
        }
    }
    return null;
};

const drawingAnchorOffset = (html: string, anchor: DrawingHtmlAnchor): number | null => {
    const original = anchor.offset - anchor.before.length;
    if (html.startsWith(anchor.before + anchor.after, original)) return anchor.offset;
    // A neighbour may have changed. Only consider gaps between tags, never
    // the body of another image's data URI. Repeated paragraphs are common.
    let best: number | null = null;
    let bestScore = 0;
    let next = 0;
    while (next >= 0) {
        const at = next;
        const end = html.indexOf('>', at);
        next = end < 0 ? -1 : end + 1;
        if (at > 0 && at !== html.length && html[at] !== '<') continue;
        let before = 0;
        let after = 0;
        while (before < anchor.before.length && at > before && html[at - before - 1] === anchor.before[anchor.before.length - before - 1]) before += 1;
        while (after < anchor.after.length && at + after < html.length && html[at + after] === anchor.after[after]) after += 1;
        const score = before + after;
        if (score > bestScore || (score === bestScore && best !== null && Math.abs(at - anchor.offset) < Math.abs(best - anchor.offset))) {
            best = at;
            bestScore = score;
        }
    }
    return bestScore >= Math.min(8, anchor.before.length + anchor.after.length) && bestScore > 0 ? best : null;
};

/** Update a drawing without waiting for the backgrounded editor. Null removes it. */
export const upsertDrawingInHtml = (html: string, id: string, src: string | null, anchor?: DrawingHtmlAnchor | null): string => {
    let replaced = false;
    const next = html.replace(/<img\b[^>]*>/gi, (tag) => {
        if (replaced) {
            return tag;
        }
        const match = /\ssrc=(["'])(.*?)\1/i.exec(tag);
        if (!match || !match[2].includes(DRAWING_MARKER) || drawingIdOf(match[2]) !== id) {
            return tag;
        }
        replaced = true;
        // As a function: "$" in a label is a "$", not a pattern of replace().
        return src ? tag.replace(match[0], () => ` src="${src}"`) : '';
    });
    if (replaced || !src) {
        return next;
    }
    const at = anchor ? drawingAnchorOffset(html, anchor) : null;
    if (at !== null) {
        return `${html.slice(0, at)}<img src="${src}">${html.slice(at)}`;
    }
    return `${html}<img src="${src}"><p></p>`;
};

/** Whether the note's HTML holds the drawing with this id. */
export const hasDrawing = (html: string, id: string): boolean =>
    drawingSrcsIn(html).some((src) => drawingIdOf(src) === id);

/** Every drawing `src` in note HTML (data URIs carrying DRAWING_MARKER). */
export const drawingSrcsIn = (html: string): string[] => {
    const srcs: string[] = [];
    let from = 0;
    for (;;) {
        const markerAt = (html || '').indexOf(DRAWING_MARKER, from);
        if (markerAt === -1) break;
        const start = html.lastIndexOf('data:image/svg+xml', markerAt);
        const quote = start > 0 ? html[start - 1] : '"';
        const end = html.indexOf(quote === "'" ? "'" : '"', markerAt);
        if (start !== -1) srcs.push(html.slice(start, end === -1 ? undefined : end));
        from = markerAt + DRAWING_MARKER.length;
    }
    return srcs;
};

/** The picture a src carries, as it was saved: no need to build it again from the strokes. */
const previewSvgOf = (src: string): string | null => {
    const start = src.indexOf(',');
    const markerAt = src.indexOf(DRAWING_MARKER);
    try {
        const svg = start === -1 || markerAt < start ? '' : decodeURIComponent(src.slice(start + 1, markerAt));
        return svg.startsWith('<svg') ? svg : null;
    } catch {
        return null;
    }
};

/**
 * Dark-mode CSS for one drawing in the note editor. The editor shows a drawing
 * as an <img> that CSS inverts as a whole, which turns a yellow highlighter
 * brown; this rule swaps in the dark picture (darkDrawingSvg) by `content`,
 * from a stylesheet, so the note's HTML and the editor's DOM stay untouched.
 * Null for a sheet with its own colour (never inverted) or an unreadable src.
 */
export const darkDrawingCssRule = (src: string): string | null => {
    const id = drawingIdOf(src);
    const svg = id && /^[A-Za-z0-9_-]+$/.test(id) ? previewSvgOf(src) : null;
    if (!id || !svg || svg.includes("class='vp'")) return null;
    // Also safe inside a JS template literal (tentap's injectCSS) and a CSS string.
    const data = escapeForSrc(darkDrawingSvg(svg))
        .replace(/\\/g, '%5C').replace(/`/g, '%60').replace(/\$/g, '%24').replace(/[\r\n]/g, ' ');
    return `img[src*="${DRAWING_MARKER}"][src*="${id}"]:not([src*="class='vp'"]) { filter: none; content: url("data:image/svg+xml;charset=utf-8,${data}"); }`;
};

