import type { DrawingDocument } from '../drawing/drawingFormat';
import type { DrawingCheckpoint } from '../services/drawingCheckpointStore';

type StrokeEdit = { start: number; remove: number; insert: DrawingDocument['strokes'] };
type DrawingFields = Partial<Omit<DrawingDocument, 'strokes'>>;

export type DrawingCheckpointDelta = {
    fields: DrawingFields;
    strokes?: StrokeEdit;
    noteId?: string | null;
    variantId?: string;
    sessionId?: string;
    newNote?: DrawingCheckpoint['newNote'] | null;
    original?: DrawingDocument | null;
    originalFingerprint?: string;
    originalHadContent?: boolean;
    noteVersions?: string[];
    updatedAt: number;
};

/** Compare immutable stroke identities. Only changed geometry enters the payload. */
export const drawingCheckpointDelta = (before: DrawingCheckpoint, after: DrawingCheckpoint): DrawingCheckpointDelta => {
    const a = before.drawing.strokes;
    const b = after.drawing.strokes;
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let suffix = 0;
    while (suffix < a.length - start && suffix < b.length - start
        && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
    const fields: DrawingFields = {};
    const keys = ['width', 'pos', 'texts', 'paper', 'images', 'recordings', 'recognized'] as const;
    for (const key of keys) {
        const old = before.drawing[key];
        const next = after.drawing[key];
        const sameArray = Array.isArray(old) && Array.isArray(next)
            && old.length === next.length && old.every((item, index) => item === next[index]);
        if (old !== next && !sameArray) Object.assign(fields, { [key]: next ?? null });
    }
    const delta: DrawingCheckpointDelta = { fields, updatedAt: after.updatedAt };
    if (start !== a.length || start !== b.length) {
        delta.strokes = { start, remove: a.length - start - suffix, insert: b.slice(start, b.length - suffix) };
    }
    if (before.noteId !== after.noteId) delta.noteId = after.noteId;
    if (before.variantId !== after.variantId) delta.variantId = after.variantId;
    if (before.sessionId !== after.sessionId) delta.sessionId = after.sessionId;
    const x = before.newNote;
    const y = after.newNote;
    if (x?.title !== y?.title || x?.content !== y?.content || x?.storageScope !== y?.storageScope
        || x?.privacy !== y?.privacy || x?.protected !== y?.protected) delta.newNote = y ?? null;
    if (before.original !== after.original) delta.original = after.original;
    if (before.originalFingerprint !== after.originalFingerprint) delta.originalFingerprint = after.originalFingerprint;
    if (before.originalHadContent !== after.originalHadContent) delta.originalHadContent = after.originalHadContent;
    if (after.noteVersions && before.noteVersions !== after.noteVersions) delta.noteVersions = after.noteVersions;
    return delta;
};

export const applyDrawingCheckpointDelta = (before: DrawingCheckpoint, delta: DrawingCheckpointDelta): DrawingCheckpoint => {
    const strokes = before.drawing.strokes.slice();
    if (delta.strokes) {
        const { start, remove, insert } = delta.strokes;
        if (!Number.isSafeInteger(start) || start < 0 || start > strokes.length || !Number.isSafeInteger(remove)
            || remove < 0 || start + remove > strokes.length || !Array.isArray(insert)) throw new Error('Invalid drawing checkpoint delta');
        strokes.splice(start, remove, ...insert);
    }
    // JSON has no undefined. Null clears optional fields on replay.
    const drawing = { ...before.drawing, ...delta.fields, strokes } as DrawingDocument;
    for (const key of ['pos', 'texts', 'paper', 'images', 'recordings', 'recognized'] as const) {
        if (drawing[key] === null) delete drawing[key];
    }
    return {
        ...before,
        ...(delta.noteId !== undefined ? { noteId: delta.noteId } : {}),
        ...(delta.variantId !== undefined ? { variantId: delta.variantId } : {}),
        ...(delta.sessionId !== undefined ? { sessionId: delta.sessionId } : {}),
        ...(delta.original !== undefined ? { original: delta.original } : {}),
        ...(delta.originalFingerprint !== undefined ? { originalFingerprint: delta.originalFingerprint } : {}),
        ...(delta.originalHadContent !== undefined ? { originalHadContent: delta.originalHadContent } : {}),
        ...(delta.noteVersions !== undefined ? { noteVersions: delta.noteVersions } : {}),
        ...(delta.newNote !== undefined ? { newNote: delta.newNote ?? undefined } : {}),
        drawing, updatedAt: delta.updatedAt,
    };
};
