/**
 * A model file fetched in parts. The host answers each request with a link that
 * works for one hour, so on a slow connection a single 2.7 GB request ends in
 * HTTP 403 with everything lost. Each part asks for a fresh link, and what has
 * arrived stays on disk: the next try, also after a restart, goes on from there.
 */

/** At 100 KB/s a part takes about 11 minutes, well inside the hour. */
export const PART_BYTES = 64 * 1024 * 1024;
/** Pauses between tries of one part; after the last one the download stops (and can be continued). */
export const PART_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** A single request that would take longer than this is replaced by parts. */
const SLOW_TOTAL_MS = 40 * 60_000;
const SPEED_SAMPLE_MS = 30_000;

/** At this speed the whole file would not arrive before its link expires. */
export const isTooSlowForOneRequest = (elapsedMs: number, loaded: number, total: number): boolean =>
    elapsedMs >= SPEED_SAMPLE_MS && total > 0 && (loaded <= 0 || (elapsedMs / loaded) * total > SLOW_TOTAL_MS);

export type PartsIO = {
    /** Bytes of the file already on disk. */
    size: () => Promise<number>;
    /** Fetches bytes [from, to] (inclusive) into the side file; the number of bytes received. */
    fetchPart: (from: number, to: number, onLoaded: (bytes: number) => void) => Promise<number>;
    /** Adds the side file to the end of the file and removes it. */
    appendPart: () => Promise<void>;
    wait: (ms: number) => Promise<void>;
    isCancelled: () => boolean;
};

/** False: cancelled. Throws the last error when a part fails on every try. */
export const downloadInParts = async (
    total: number,
    io: PartsIO,
    onLoaded?: (bytes: number) => void,
): Promise<boolean> => {
    let failures = 0;
    for (;;) {
        if (io.isCancelled()) return false;
        // Read from disk each time: an append cut off half-way still counts for what it wrote.
        const have = await io.size();
        if (have > total) throw new Error('The downloaded file is larger than the model.');
        onLoaded?.(have);
        if (have === total) return true;
        const to = Math.min(have + PART_BYTES, total) - 1;
        try {
            const received = await io.fetchPart(have, to, (bytes) => onLoaded?.(have + bytes));
            if (io.isCancelled()) return false;
            if (received !== to - have + 1) throw new Error('A part of the model arrived incomplete.');
            await io.appendPart();
            failures = 0;
        } catch (error) {
            if (io.isCancelled()) return false;
            if (failures >= PART_RETRY_DELAYS_MS.length) throw error;
            await io.wait(PART_RETRY_DELAYS_MS[failures]);
            failures += 1;
        }
    }
};
