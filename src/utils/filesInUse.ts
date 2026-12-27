import * as FileSystem from 'expo-file-system/legacy';

/**
 * Decrypted temporary files something is reading right now (a player, a
 * transcription). The sweeps of such files (services/temporaryFiles) leave
 * them alone; one they wanted gone is deleted when its last reader lets go.
 */
const readers = new Map<string, number>();
const unwanted = new Set<string>();

const keyOf = (uri: string): string => {
    const path = uri.replace(/^file:\/\//, '').split('?')[0];
    try { return decodeURIComponent(path); } catch { return path; }
};

/** Marks the file as being read; returns the release (safe to call twice). */
export const holdFile = (uri: string): (() => void) => {
    const key = keyOf(uri);
    readers.set(key, (readers.get(key) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const left = (readers.get(key) ?? 1) - 1;
        if (left > 0) {
            readers.set(key, left);
            return;
        }
        readers.delete(key);
        if (unwanted.delete(key)) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    };
};

/** Deletes the file, now or when nobody reads it any more. True when it is gone now. */
export const deleteWhenUnused = async (uri: string): Promise<boolean> => {
    const key = keyOf(uri);
    if (readers.has(key)) {
        unwanted.add(key);
        return false;
    }
    return FileSystem.deleteAsync(uri, { idempotent: true }).then(() => true, () => false);
};
