import * as FileSystem from 'expo-file-system/legacy';

/**
 * Decrypted recordings handed to the share sheet ("Send recording…"), in
 * audio-share/ of the app's private cache (the share sheet's FileProvider
 * serves the cache). Each share gets its own folder, named after the time it
 * was made, so the file keeps a readable name and no other share or export
 * replaces it.
 *
 * Nothing tells when the receiving app is done: the chooser closes as soon as
 * an app is picked, and that app may upload for a long while after. So a file
 * is deleted by age only, an hour after it was handed over: by a timer while
 * the app runs, else at the next share or the next start
 * (AudioService.sweepStaleRawAudio). A receiver still reading then keeps its
 * open file.
 */
export const SHARED_AUDIO_KEEP_MS = 60 * 60 * 1000;

const sharedAudioDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}audio-share/` : null);

let sequence = 0;

/** Deletes shared copies older than SHARED_AUDIO_KEEP_MS; returns how many. */
export const sweepSharedAudio = async (now: number = Date.now()): Promise<number> => {
    const root = sharedAudioDir();
    if (!root) return 0;
    const info = await FileSystem.getInfoAsync(root).catch(() => null);
    if (!info?.exists) return 0;
    let removed = 0;
    for (const name of await FileSystem.readDirectoryAsync(root).catch(() => [] as string[])) {
        // "<time>-<n>"; a file of an earlier app version lies in audio-share/ itself.
        let since = Number(/^(\d{13})-\d+$/.exec(name)?.[1] ?? 0);
        if (!since) {
            const stat = await FileSystem.getInfoAsync(`${root}${encodeURIComponent(name)}`).catch(() => null);
            since = stat?.exists && 'modificationTime' in stat ? (stat.modificationTime || 0) * 1000 : 0;
        }
        // abs: a time in the future (the clock was set back) would keep the file for good.
        if (Math.abs(now - since) < SHARED_AUDIO_KEEP_MS) continue;
        const deleted = await FileSystem.deleteAsync(`${root}${encodeURIComponent(name)}`, { idempotent: true }).then(() => true, () => false);
        if (deleted) removed += 1;
    }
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
    setTimeout(() => { void sweepSharedAudio().catch(() => undefined); }, SHARED_AUDIO_KEEP_MS + 1000);
    return { uri, discard };
};
