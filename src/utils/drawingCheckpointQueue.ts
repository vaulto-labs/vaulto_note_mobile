/** Serialize durable operations, including removal, in invocation order. */
export const createDrawingCheckpointQueue = () => {
    let tail: Promise<unknown> = Promise.resolve();
    return <T>(operation: () => Promise<T>): Promise<T> => {
        const result = tail.then(operation, operation);
        tail = result.catch(() => undefined);
        return result;
    };
};

/** Coalesce edits without starving continuous strokes. A flush supersedes the timer. */
export const createDrawingCheckpointTimer = (
    save: () => void,
    delay = 500,
    maxWait = 1000,
) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (deadline !== undefined) clearTimeout(deadline);
        timer = undefined;
        deadline = undefined;
    };
    const flush = () => { cancel(); save(); };
    const schedule = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(flush, delay);
        if (deadline === undefined) deadline = setTimeout(flush, maxWait);
    };
    return { schedule, flush, cancel };
};
