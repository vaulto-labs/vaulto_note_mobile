import { getCryptoMode, isDamagedCiphertextError } from '../crypto/encryption';
import { AudioService } from './AudioService';
import { syncService } from './SyncService';

/** Files replaced in this run: a screen opened before still asks for the old one. */
const replacedBy = new Map<string, string>();
const replacing = new Map<string, Promise<string | null>>();

/** No key of this phone will ever open the file (as opposed to a locked account or a full disk). */
const neverOpens = (error: unknown): boolean => (
    (error as { code?: string } | null)?.code === 'BAD_TAG'
    || isDamagedCiphertextError(error)
    // Without end-to-end encryption no key is coming for a file left under it.
    || (getCryptoMode() === 'local' && error instanceof Error && error.message === 'E2EE locked')
);

const replaceOnce = (path: string): Promise<string | null> => {
    let running = replacing.get(path);
    if (!running) {
        running = syncService.replaceUnreadableAudio(path).finally(() => { replacing.delete(path); });
        replacing.set(path, running);
    }
    return running;
};

/**
 * AudioService.readAudioFile for playing: a synced recording whose copy here can
 * never be opened is downloaded again, if the server has one that opens. The copy
 * here goes only after that. Any other failure, or nothing to replace it with,
 * throws the error of the file itself.
 */
export const openRecording = async (path: string, tempPrefix?: string): Promise<string> => {
    const current = replacedBy.get(path) ?? path;
    try {
        return await AudioService.readAudioFile(current, tempPrefix);
    } catch (error) {
        if (!neverOpens(error)) throw error;
        const fresh = await replaceOnce(current).catch((failure) => {
            console.warn('[openRecording] The recording could not be downloaded again:', failure instanceof Error ? failure.message : failure);
            return null;
        });
        if (!fresh) throw error;
        replacedBy.set(path, fresh);
        replacedBy.set(current, fresh);
        return AudioService.readAudioFile(fresh, tempPrefix);
    }
};
