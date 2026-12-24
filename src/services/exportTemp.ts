import * as FileSystem from 'expo-file-system/legacy';

/**
 * Where a notes export and "Send recording…" keep plaintext while they work:
 * recordings decrypted to a file and the ZIP being written, in export-tmp/ of
 * the app's private cache. A finished file is moved out to its own folder
 * (audioShareFiles). Cleared when the last of them ends, and on the next start
 * of whatever was killed half-way (AudioService.sweepStaleRawAudio).
 */
export const exportTempDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}export-tmp/` : null);

let running = 0;

/** Marks an export as running for the duration of `run`: its files are not swept. */
export const withExportTemp = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
    const dir = exportTempDir();
    if (!dir) throw new Error('Export cache unavailable');
    running += 1;
    try {
        if (running === 1) await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
        return await run(dir);
    } finally {
        running -= 1;
        if (running === 0) await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
    }
};

/** Leftover decrypted recordings of an export that never finished (app killed). */
export const clearExportTemp = async (): Promise<void> => {
    const dir = exportTempDir();
    if (!dir || running > 0) return;
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
};
