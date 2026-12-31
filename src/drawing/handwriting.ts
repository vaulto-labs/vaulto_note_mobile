import { InkStroke, InkText } from './ink';

// What handwriting recognition is given and what it gives back. Recognition
// itself runs on the device (see recognizer.ts); this file is pure so
// the grouping into lines and the bookkeeping are unit-tested.

/** One line of writing: indices of its strokes in drawing order, and its box. */
export type InkLine = { strokes: number[]; minX: number; minY: number; maxX: number; maxY: number };

/** A line as the recognizer takes it: strokes of flat [x, y, t, ...] (t in ms), and the line's size. */
export type RecognizerLine = { strokes: number[][]; width: number; height: number };

/**
 * What the recognizer last read in a drawing and from which ink (`sig`), so it
 * reruns only when the writing changed. Stored with the drawing. `lang` is the
 * model tag it was read with; drawings from older app versions carry none.
 */
export type RecognizedInk = { sig: string; text: string; lang?: string };

/**
 * Whether a stored reading still stands for ink with signature `sig`: the same
 * writing and, when `lang` is given, read in that language.
 */
export const isCurrentReading = (read: RecognizedInk | undefined, sig: string, lang?: string): boolean =>
    !!read && read.sig === sig && (lang === undefined || read.lang === lang);

/** Highlighters and straightened shapes are not writing. */
export const isWritingStroke = (stroke: InkStroke): boolean =>
    !stroke.shape && stroke.tool !== 'marker' && stroke.points.length >= 3;

type Box = { minX: number; minY: number; maxX: number; maxY: number };
const boxes = new WeakMap<InkStroke, Box>();
/** Box of the samples; kept, as strokes are never mutated. */
const boxOf = (stroke: InkStroke): Box => {
    const known = boxes.get(stroke);
    if (known) {
        return known;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const pts = stroke.points;
    for (let i = 0; i + 1 < pts.length; i += 3) {
        minX = Math.min(minX, pts[i]);
        maxX = Math.max(maxX, pts[i]);
        minY = Math.min(minY, pts[i + 1]);
        maxY = Math.max(maxY, pts[i + 1]);
    }
    const box = { minX, minY, maxX, maxY };
    boxes.set(stroke, box);
    return box;
};

/** Height of the bands lines are looked up by (document units). */
const BAND = 64;

/**
 * Splits writing into lines, top to bottom. A stroke joins a line when its
 * middle is within the line's band (a little above for i-dots and accents) and
 * it is not far to the side (a second column starts its own line). Strokes in
 * a line keep drawing order, which is how the recognizer wants them.
 */
export const groupIntoLines = (strokes: InkStroke[], indices?: number[]): InkLine[] => {
    const picked = (indices ?? strokes.map((_s, i) => i)).filter((i) => strokes[i] && isWritingStroke(strokes[i]));
    // Taller strokes first: they fix a line's band before dots and dashes join.
    const order = picked
        .map((index) => ({ index, box: boxOf(strokes[index]) }))
        .sort((a, b) => (b.box.maxY - b.box.minY) - (a.box.maxY - a.box.minY));
    const lines: InkLine[] = [];
    // Lines (their numbers) by the bands of the page they take strokes from: on
    // a full page a stroke is compared with the lines near it, not with all.
    const bands = new Map<number, number[]>();
    const reach: { from: number; to: number }[] = [];
    const place = (number: number) => {
        const line = lines[number];
        const height = Math.max(8, line.maxY - line.minY);
        const from = Math.floor((line.minY - height * 0.35) / BAND);
        const to = Math.floor((line.maxY + height * 0.15) / BAND);
        const known = reach[number];
        for (let band = from; band <= to; band++) {
            if (known && band >= known.from && band <= known.to) {
                continue;
            }
            const there = bands.get(band);
            if (there) {
                there.push(number);
            } else {
                bands.set(band, [number]);
            }
        }
        reach[number] = known ? { from: Math.min(from, known.from), to: Math.max(to, known.to) } : { from, to };
    };
    for (const { index, box } of order) {
        const midY = (box.minY + box.maxY) / 2;
        // The first line, in the order they were started, that takes the stroke.
        let found = -1;
        for (const number of bands.get(Math.floor(midY / BAND)) || []) {
            if (found >= 0 && number > found) {
                continue;
            }
            const line = lines[number];
            const height = Math.max(8, line.maxY - line.minY);
            const inBand = midY >= line.minY - height * 0.35 && midY <= line.maxY + height * 0.15;
            const gap = Math.max(line.minX - box.maxX, box.minX - line.maxX, 0);
            if (inBand && gap <= height * 4) {
                found = number;
            }
        }
        const home = found >= 0 ? lines[found] : null;
        if (home) {
            home.strokes.push(index);
            home.minX = Math.min(home.minX, box.minX);
            home.maxX = Math.max(home.maxX, box.maxX);
            // Dots and accents above the band do not stretch it.
            if (box.maxY - box.minY >= (home.maxY - home.minY) * 0.3) {
                home.minY = Math.min(home.minY, box.minY);
                home.maxY = Math.max(home.maxY, box.maxY);
                place(found);
            }
        } else {
            lines.push({ strokes: [index], ...box });
            place(lines.length - 1);
        }
    }
    lines.forEach((line) => line.strokes.sort((a, b) => a - b));
    return lines.sort((a, b) => (Math.abs(a.minY - b.minY) < 1e-6 ? a.minX - b.minX : (a.minY + a.maxY) / 2 - (b.minY + b.maxY) / 2));
};

/** Pen samples carry no time; the recognizer only needs it to increase. */
const SAMPLE_MS = 8;
const STROKE_GAP_MS = 120;

/** A line in the recognizer's input form, shifted so it starts at (0, 0). */
export const toRecognizerLine = (strokes: InkStroke[], line: InkLine): RecognizerLine => {
    let t = 0;
    return {
        width: Math.max(1, line.maxX - line.minX),
        height: Math.max(1, line.maxY - line.minY),
        strokes: line.strokes.map((index) => {
            const pts = strokes[index].points;
            const out: number[] = [];
            for (let i = 0; i + 1 < pts.length; i += 3) {
                out.push(Math.round((pts[i] - line.minX) * 10) / 10, Math.round((pts[i + 1] - line.minY) * 10) / 10, t);
                t += SAMPLE_MS;
            }
            t += STROKE_GAP_MS;
            return out;
        }),
    };
};

// The fingerprint runs on from stroke to stroke, so with the value a stroke
// started from it is known where it ends: after one more stroke only that
// stroke's samples are read.
const signatureSteps = new WeakMap<InkStroke, { from: number; to: number }>();

/** A short fingerprint of the writing (positions rounded), to tell whether it changed. */
export const inkSignature = (strokes: InkStroke[]): string => {
    let hash = 0x811c9dc5;
    let count = 0;
    for (const stroke of strokes) {
        if (!isWritingStroke(stroke)) continue;
        count += 1;
        const known = signatureSteps.get(stroke);
        if (known && known.from === hash) {
            hash = known.to;
            continue;
        }
        const from = hash;
        const pts = stroke.points;
        hash = Math.imul(hash ^ (pts.length & 0xffff), 0x01000193) >>> 0;
        for (let i = 0; i + 1 < pts.length; i += 3) {
            hash = Math.imul(hash ^ (Math.round(pts[i]) & 0xffff), 0x01000193) >>> 0;
            hash = Math.imul(hash ^ (Math.round(pts[i + 1]) & 0xffff), 0x01000193) >>> 0;
        }
        signatureSteps.set(stroke, { from, to: hash });
    }
    return `${count}:${hash.toString(36)}`;
};

/** Lines given to the recognizer at once: the app gets a breath in between. */
export const LINES_AT_ONCE = 8;
/** A "line" of more strokes than this is a sketch: reading it takes long and yields noise. */
export const LINE_MAX_STROKES = 500;

/**
 * What was read in each line, kept for as long as its strokes are: after one
 * more word only its line is read again, not the whole drawing.
 */
export const createLineReadings = () => {
    const readings = new WeakMap<InkStroke, { strokes: InkStroke[]; lang: string; text: string; reads: number }>();
    const find = (strokes: InkStroke[], line: InkLine, lang: string) => {
        const kept = readings.get(strokes[line.strokes[0]]);
        return kept && kept.lang === lang && kept.strokes.length === line.strokes.length
            && line.strokes.every((index, i) => strokes[index] === kept.strokes[i]) ? kept : null;
    };
    return {
        /** The line's text; null when it has to be read. */
        known: (strokes: InkStroke[], line: InkLine, lang: string): string | null => {
            if (line.strokes.length > LINE_MAX_STROKES) {
                return '';
            }
            const kept = find(strokes, line, lang);
            // Nothing read can also mean the recognizer failed: it gets a second try.
            return kept && (kept.text || kept.reads > 1) ? kept.text : null;
        },
        keep: (strokes: InkStroke[], line: InkLine, lang: string, text: string): void => {
            const reads = (find(strokes, line, lang)?.reads ?? 0) + 1;
            readings.set(strokes[line.strokes[0]], { strokes: line.strokes.map((index) => strokes[index]), lang, text, reads });
        },
    };
};

/**
 * The lines still to read (`texts` null) as runs [from, to) of at most
 * LINES_AT_ONCE. The recognizer takes the line before as context, so a run
 * starts with the last one already read, if it follows one.
 */
export const readingRuns = (texts: (string | null)[]): { from: number; to: number; context: boolean }[] => {
    const runs: { from: number; to: number; context: boolean }[] = [];
    for (let i = 0; i < texts.length;) {
        if (texts[i] !== null) {
            i += 1;
            continue;
        }
        let to = i + 1;
        while (to < texts.length && to - i < LINES_AT_ONCE && texts[to] === null) {
            to += 1;
        }
        runs.push({ from: i > 0 ? i - 1 : 0, to, context: i > 0 });
        i = to;
    }
    return runs;
};

/** Joins recognized lines: blank results are dropped. */
export const joinRecognized = (lines: string[]): string =>
    lines.map((line) => (line || '').trim()).filter(Boolean).join('\n');

/**
 * A typed label in place of recognized handwriting: at the writing's top-left,
 * in the colour of its first stroke, sized to its lines (median line height).
 */
export const labelForRecognized = (strokes: InkStroke[], lines: InkLine[], text: string): InkText | null => {
    if (!text.trim() || !lines.length) {
        return null;
    }
    const heights = lines.map((line) => line.maxY - line.minY).sort((a, b) => a - b);
    const median = heights[Math.floor(heights.length / 2)];
    const first = strokes[Math.min(...lines.map((line) => line.strokes[0]))];
    return {
        x: Math.min(...lines.map((line) => line.minX)),
        y: Math.min(...lines.map((line) => line.minY)),
        text,
        size: Math.round(Math.min(72, Math.max(12, median * 0.75))),
        color: first ? first.color : '#1D1D1F',
    };
};
