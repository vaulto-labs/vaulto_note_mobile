/**
 * Keeps a transaction and everything else on one database connection apart.
 *
 * The app has one SQLite connection, and expo-sqlite runs its calls in parallel:
 * a statement issued while a transaction is open becomes part of it, so a failed
 * transaction also rolled back a note that had just been reported as saved, and a
 * second BEGIN failed and rolled back the first transaction.
 *
 * Ordinary work is `shared` (any number at once, no waiting between them). A
 * transaction is `exclusive`: it waits for the work already running, and work
 * that comes meanwhile waits for it. Never call either from inside the other:
 * the inner call would wait for the outer one for good. Pure, no imports.
 */
export type TransactionGate = {
    shared: <T>(work: () => Promise<T>) => Promise<T>;
    exclusive: <T>(work: () => Promise<T>) => Promise<T>;
};

export const createTransactionGate = (): TransactionGate => {
    let running = 0;
    /** Set while a transaction waits or runs. */
    let closed: Promise<void> | null = null;
    let onIdle: (() => void) | null = null;
    return {
        shared: async (work) => {
            while (closed) await closed;
            running++;
            try {
                return await work();
            } finally {
                running--;
                if (running === 0) onIdle?.();
            }
        },
        exclusive: async (work) => {
            while (closed) await closed;
            let open: () => void = () => undefined;
            closed = new Promise<void>((resolve) => { open = resolve; });
            try {
                if (running > 0) await new Promise<void>((resolve) => { onIdle = resolve; });
                onIdle = null;
                return await work();
            } finally {
                closed = null;
                open();
            }
        },
    };
};
