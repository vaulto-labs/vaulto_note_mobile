/**
 * Writes the editor could not store and does not show (another version's text,
 * the title under an open version, a recording's mark): run again before each
 * save. By note and text; a newer write of the same text replaces the older.
 * Pure: tested under node.
 */
export const createUnsavedWrites = () => {
    const writes = new Map<string, () => Promise<unknown>>();
    return {
        size: () => writes.size,
        set: (key: string, write: () => Promise<unknown>) => { writes.set(key, write); },
        delete: (key: string) => { writes.delete(key); },
        /** Throws the first failure: the caller has not saved everything. */
        run: async (): Promise<void> => {
            for (const [key, write] of [...writes]) {
                try {
                    await write();
                } catch (error) {
                    // The version or note was deleted meanwhile (here or on another
                    // phone): kept, it would fail every later save of the note.
                    if (!isGone(error)) throw error;
                }
                if (writes.get(key) === write) writes.delete(key);
            }
        },
    };
};

/** What hooks/useNotes throws for a row that is not there any more. */
const isGone = (error: unknown): boolean =>
    /^(Note|Improvement) not found$/.test(String((error as { message?: unknown } | null | undefined)?.message ?? ''));
