import * as FileSystem from 'expo-file-system/legacy';

/**
 * Where a notes export keeps its plaintext while it runs: recordings only the
 * JS code could decrypt (an old format; the native writer decrypts the others
 * straight into the ZIP) in export-tmp/, and the ZIP, while it is written
 * (.part) and once handed to the share sheet, in export-share/. Both are in the app's private cache, never in public
 * storage. export-tmp/ is cleared when the export ends, and on the next start
 * whatever an export killed half-way left there (AudioService.sweepStaleRawAudio).
 */
export const exportTempDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}export-tmp/` : null);
export const exportShareDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}export-share/` : null);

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

export const isExportRunning = (): boolean => running > 0;
