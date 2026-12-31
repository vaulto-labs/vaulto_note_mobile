/**
 * Whether the notes list can keep its last local read instead of reading and
 * decrypting every note again (useNotes.refreshFromLocal). It re-reads after
 * every sync pass, on coming back to the screen and when the key arrives;
 * after a launch most of those passes changed nothing, yet each one held the
 * JS thread for 1-2 s on a slow phone, right after the list had appeared.
 *
 * Kept only when nothing that decides the read changed: the same owner, the
 * same database stamp (DatabaseService.localDataStamp: no row written since),
 * the same master key (or none) and crypto mode. A stamp that cannot be told
 * (null) always reads.
 */
export type LocalReadState = {
    owner: string;
    stamp: string | null;
    key: unknown;
    mode: unknown;
};

/**
 * How many rows were written between two stamps of one connection, or null
 * when that cannot be told (reopened, written by another connection). As many
 * as the caller wrote itself: nothing else has changed, and only its notes
 * need to be read again.
 */
export const rowsWrittenBetween = (before: string | null, after: string | null): number | null => {
    const [from, to] = [before, after].map((stamp) => /^(\d+):(\d+):(\d+)$/.exec(stamp ?? ''));
    if (!from || !to || from[1] !== to[1] || from[3] !== to[3]) return null;
    return Number(to[2]) - Number(from[2]);
};

export const canReuseLocalRead = (last: LocalReadState | null, next: LocalReadState): boolean => (
    !!last
    && last.stamp !== null
    && next.stamp !== null
    && last.stamp === next.stamp
    && last.owner === next.owner
    && last.key === next.key
    && last.mode === next.mode
);
