/**
 * Whether the home list waits ("Unlocking notes…") instead of drawing the notes
 * it has so far.
 *
 * At a cold start (and when Android recreates the activity) the notes are read
 * before the master key is restored: the encrypted ones cannot be decrypted yet
 * and are hidden, so for seconds the grid showed only old unencrypted notes;
 * then the rest were inserted on top and everything jumped, and a tap could open
 * another note than the one under the finger. The wait ends when the key is in
 * memory and the notes were read again, when encryption finished loading without
 * a key (it then asks for the recovery key, and the readable notes show as
 * before), or after a time limit, so a key that never comes cannot hide the list.
 */

/** Longest the list waits for the key before showing what can be read. */
export const NOTES_UNLOCK_WAIT_MS = 20_000;
/** After the key arrives: longest wait for the notes to be read again. */
export const NOTES_KEY_REFRESH_GRACE_MS = 3_000;

export type NotesUnlockEncryptionStatus = 'loading' | 'uninitialized' | 'locked' | 'ready';

export interface NotesUnlockState {
    /** A user (account or guest) owns the list. */
    hasUser: boolean;
    /** The first read of local notes finished. */
    hydrated: boolean;
    /** Notes on the device that could not be decrypted in the last read. */
    lockedCount: number;
    /** The master key is in memory. */
    keyAvailable: boolean;
    /** The key arrived and the notes have not been read again yet (within the grace time). */
    keyRefreshPending: boolean;
    encryptionStatus: NotesUnlockEncryptionStatus;
    /** The wait limit passed. */
    timedOut: boolean;
    /** The list was already shown in full on this screen: never hide it again. */
    settled: boolean;
}

export const shouldHoldNotesList = (state: NotesUnlockState): boolean => {
    if (state.settled || state.timedOut || !state.hasUser) return false;
    // Nothing read yet: an empty or partial grid would be a guess.
    if (!state.hydrated) return true;
    if (state.lockedCount === 0) return false;
    if (state.keyAvailable) return state.keyRefreshPending;
    // The key is still being restored. Once encryption finished loading without
    // it, the key is missing for real: show the readable notes, as before.
    return state.encryptionStatus === 'loading';
};
