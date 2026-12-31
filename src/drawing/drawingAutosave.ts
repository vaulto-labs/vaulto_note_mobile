import type { DrawingContent } from './drawingModel';

/** The reducer replaces content on edits, including undo and redo. */
export type DrawingAutosaveSnapshot = {
    content: DrawingContent;
    pendingText: string;
    recordings: string;
};

export const sameDrawingAutosave = (a: DrawingAutosaveSnapshot, b: DrawingAutosaveSnapshot): boolean =>
    a.content === b.content && a.pendingText === b.pendingText && a.recordings === b.recordings;
