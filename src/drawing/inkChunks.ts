/** Small, ordered groups of immutable strokes with a reusable rendering. */
export type InkChunk<T, Picture> = { strokes: T[]; picture: Picture };

export const INK_CHUNK_SIZE = 32;

/** Lifted strokes awaiting the editor snapshot which accepted them. The
 * snapshot's revision survives audio metadata copies and undo/redo. */
export type StrokeCommit = { id: number; revision: number };

export const readyStrokeCommits = (queue: StrokeCommit[], revision: number, nativeIdBase: number) => {
    const waiting: StrokeCommit[] = [];
    const native: number[] = [];
    const previews: number[] = [];
    for (const item of queue) {
        if (item.revision > revision) waiting.push(item);
        else if (item.id >= nativeIdBase) native.push(item.id - nativeIdBase);
        else previews.push(item.id);
    }
    return { waiting, native, previews };
};

/**
 * Keep intact groups across cuts, deletions, insertion and undo. Group boundaries
 * follow the surviving objects instead of array indices, which shift on erasing.
 * Rendering order matters for translucent ink and highlighters.
 */
export const updateInkChunks = <T, Picture>(
    previous: InkChunk<T, Picture>[],
    strokes: T[],
    render: (strokes: T[]) => Picture,
): InkChunk<T, Picture>[] => {
    const byFirst = new Map<T, InkChunk<T, Picture>[]>();
    for (const chunk of previous) {
        const matches = byFirst.get(chunk.strokes[0]) || [];
        matches.push(chunk);
        byFirst.set(chunk.strokes[0], matches);
    }
    const reusableAt = (index: number) => byFirst.get(strokes[index])?.find((chunk) =>
        // Grow a partially filled tail when handwriting appends a new stroke.
        !(chunk === previous[previous.length - 1] && chunk.strokes.length < INK_CHUNK_SIZE
            && index + chunk.strokes.length < strokes.length)
        && chunk.strokes.every((stroke, offset) => strokes[index + offset] === stroke));
    const next: InkChunk<T, Picture>[] = [];
    let index = 0;
    while (index < strokes.length) {
        const cached = reusableAt(index);
        if (cached) {
            next.push(cached);
            index += cached.strokes.length;
            continue;
        }
        const start = index++;
        while (index < strokes.length && index - start < INK_CHUNK_SIZE && !reusableAt(index)) {
            index++;
        }
        const group = strokes.slice(start, index);
        next.push({ strokes: group, picture: render(group) });
    }
    return next;
};
