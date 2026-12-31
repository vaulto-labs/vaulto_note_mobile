import type { DrawingDocument } from '../drawing/drawingFormat';

const ordered = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(ordered);
    if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        return Object.fromEntries(Object.keys(obj).sort().filter(key => obj[key] !== undefined).map(key => [key, ordered(obj[key])]));
    }
    return value;
};

/** Ignore editor position and recognition cache when checking for conflicting edits. */
export const drawingVersionText = (doc: DrawingDocument): string => JSON.stringify(ordered({
    id: doc.id, width: doc.width, strokes: doc.strokes, texts: doc.texts ?? [],
    paper: doc.paper, images: doc.images ?? [], recordings: doc.recordings ?? [],
}));

export const sameDrawingVersion = (a: DrawingDocument | null, b: DrawingDocument | null): boolean =>
    a && b ? drawingVersionText(a) === drawingVersionText(b) : a === b;
