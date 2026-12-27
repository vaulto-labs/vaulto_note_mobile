import { storage } from '../utils/storage';
import { masterKeyNeeded } from './DatabaseService';

/**
 * At launch: the key of an account signed out and erased here, which the key
 * store did not let go then, is deleted without a word. Not if that account is
 * back or something here is still under the key; a failed look leaves both the
 * key and the note about it for the next launch.
 */
export const finishForgettingMasterKey = async (): Promise<void> => {
    const userId = await storage.getMasterKeyToForget();
    if (!userId) return;
    const inUse = await storage.getUserId() === userId || await masterKeyNeeded(userId);
    if (!inUse && !await storage.forgetMasterKey(userId, [0])) return;
    await storage.setMasterKeyToForget(null);
};
