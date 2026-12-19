/**
 * Whether the home list waits ("Unlocking notes…") instead of drawing the notes
 * it has so far.
 *
 * At a cold start (and when Android recreates the activity) the notes are read
 * before the master key is restored: the encrypted ones cannot be decrypted yet
 * and are hidden, so for seconds the grid showed only old unencrypted notes;
 * then the rest were inserted on top and everything jumped, and a tap could open
 * another note than the one under the finger.
 *
 * The test is the fact itself: the last read left notes undecrypted for want of
 * the key (`lockedCount`). While that is so and the key is either already in
 * memory (the re-read it started is running; decrypting many notes takes
 * seconds) or still being restored, the list waits. The splash screen stays up
 * until encryption has loaded, so the home screen usually mounts with the key
 * already in memory and the old notes still on screen: waiting for the key to
 * "arrive" never fired there. The wait ends when a read leaves nothing locked,
 * when encryption finished loading without the key (it then asks for the
 * recovery key, and the readable notes show as before), or after a time limit,
 * so a key or re-read that never comes cannot hide the list.
 */

/** Longest the list waits before showing what can be read. */
export const NOTES_UNLOCK_WAIT_MS = 20_000;

export type NotesUnlockEncryptionStatus = 'loading' | 'uninitialized' | 'locked' | 'ready';

export interface NotesUnlockState {
    /** A user (account or guest) owns the list. */
    hasUser: boolean;
    /** The first read of local notes finished. */
    hydrated: boolean;
    /** Notes on the device that could not be decrypted (key missing) in the last read. */
    lockedCount: number;
    /** The master key is in memory. */
    keyAvailable: boolean;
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
    // The key is here but these notes were read before it: the re-read is on
    // its way (useNotes re-reads as soon as the key is set).
    if (state.keyAvailable) return true;
    // The key is still being restored. Once encryption finished loading without
    // it, the key is missing for real: show the readable notes, as before.
    return state.encryptionStatus === 'loading';
};
