let exportSequence = 0;

/** Each share owns its file until its own cleanup runs. */
export const drawingExportName = (kind: 'pdf' | 'png', now = Date.now()): string =>
    `drawing-${now}-${++exportSequence}.${kind}`;

/** A single PNG becomes hard to read when the long edge forces heavy downsampling. */
export const pngNeedsResolutionWarning = (width: number, height: number): boolean =>
    Math.max(width, height) > 8192;
