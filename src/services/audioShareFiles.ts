import * as FileSystem from 'expo-file-system/legacy';

/**
 * Decrypted files handed to the share sheet: recordings ("Send recording…")
 * and the ZIPs of notes exports, in audio-share/ of the app's private cache (the share sheet's FileProvider
 * serves the cache). Each share gets its own folder, named after the time it
 * was made, so the file keeps a readable name and no other share or export
 * replaces it, and an app that was given one cannot read the next.
 *
 * Nothing tells when the receiving app is done: the chooser closes as soon as
 * an app is picked, and that app may upload for a long while after. So a file
 * is deleted by age only, an hour after it was handed over: by a timer while
 * the app runs, else at the next share or the next start
 * (AudioService.sweepStaleRawAudio), which also sets the timer again for what
 * is not old enough yet: the app may have been killed minutes after a share. A receiver still reading then keeps its
 * open file.
 */
export const SHARED_AUDIO_KEEP_MS = 60 * 60 * 1000;

const sharedAudioDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}audio-share/` : null);

let sequence = 0;

let pendingSweep: { at: number; timer: ReturnType<typeof setTimeout> } | null = null;

/** One timer, for the earliest file due; the sweep it runs sets the next. */
const sweepIn = (ms: number) => {
    const at = Date.now() + ms;
    // The same file, counted from its folder's time or from the end of the move: not a new timer.
    if (pendingSweep && pendingSweep.at <= at + 1000) return;
    if (pendingSweep) clearTimeout(pendingSweep.timer);
    const timer = setTimeout(() => {
        pendingSweep = null;
        void sweepSharedAudio().catch(() => undefined);
    }, ms);
    pendingSweep = { at, timer };
};

/** Deletes shared copies older than SHARED_AUDIO_KEEP_MS; returns how many. */
export const sweepSharedAudio = async (now: number = Date.now()): Promise<number> => {
    const root = sharedAudioDir();
    if (!root) return 0;
    const info = await FileSystem.getInfoAsync(root).catch(() => null);
    if (!info?.exists) return 0;
    let removed = 0;
    let nextDue = Infinity;
    for (const name of await FileSystem.readDirectoryAsync(root).catch(() => [] as string[])) {
        // "<time>-<n>"; a file of an earlier app version lies in audio-share/ itself.
        let since = Number(/^(\d{13})-\d+$/.exec(name)?.[1] ?? 0);
        if (!since) {
            const stat = await FileSystem.getInfoAsync(`${root}${encodeURIComponent(name)}`).catch(() => null);
            since = stat?.exists && 'modificationTime' in stat ? (stat.modificationTime || 0) * 1000 : 0;
        }
        // abs: a time in the future (the clock was set back) would keep the file for good.
        const age = Math.abs(now - since);
        if (age < SHARED_AUDIO_KEEP_MS) {
            nextDue = Math.min(nextDue, SHARED_AUDIO_KEEP_MS - age);
            continue;
        }
        const deleted = await FileSystem.deleteAsync(`${root}${encodeURIComponent(name)}`, { idempotent: true }).then(() => true, () => false);
        if (deleted) removed += 1;
    }
    if (nextDue < Infinity) sweepIn(nextDue + 1000);
    return removed;
};

/**
 * Moves a finished decrypted file into a folder of its own under `fileName`
 * and returns its URI for the share sheet. `discard` deletes it at once: for a
 * share sheet that never opened.
 */
export const publishSharedAudio = async (tempUri: string, fileName: string): Promise<{ uri: string; discard: () => Promise<void> }> => {
    const root = sharedAudioDir();
    if (!root) throw new Error('Export cache unavailable');
    const dir = `${root}${Date.now()}-${++sequence}/`;
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    const uri = `${dir}${encodeURIComponent(fileName)}`;
    const discard = () => FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
    try {
        await FileSystem.moveAsync({ from: tempUri, to: uri });
    } catch (error) {
        await discard();
        throw error;
    }
    sweepIn(SHARED_AUDIO_KEEP_MS + 1000);
    return { uri, discard };
};
