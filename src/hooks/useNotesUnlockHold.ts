import { useEffect, useRef, useState } from 'react';
import { hasMasterKey, subscribeMasterKey } from '../crypto/e2ee';
import { useEncryption } from '../context/EncryptionContext';
import { NOTES_UNLOCK_WAIT_MS, shouldHoldNotesList } from '../utils/notesUnlocking';

/**
 * True while the home list should show "Unlocking notes…" instead of the notes
 * read so far (see shouldHoldNotesList). Kept apart from useNotes on purpose:
 * it only watches the list's state, it does not change how notes are read.
 */
export const useNotesUnlockHold = ({
    hasUser,
    hydrated,
    lockedCount,
}: {
    hasUser: boolean;
    hydrated: boolean;
    lockedCount: number;
}): boolean => {
    const { status } = useEncryption();
    // Read at mount too: the screen usually mounts after the key is already set.
    const [keyAvailable, setKeyAvailable] = useState(hasMasterKey);
    const [timedOut, setTimedOut] = useState(false);
    const settledRef = useRef(false);

    useEffect(() => {
        setKeyAvailable(hasMasterKey());
        return subscribeMasterKey(setKeyAvailable);
    }, []);

    useEffect(() => {
        const timer = setTimeout(() => setTimedOut(true), NOTES_UNLOCK_WAIT_MS);
        return () => clearTimeout(timer);
    }, []);

    const hold = shouldHoldNotesList({
        hasUser,
        hydrated,
        lockedCount,
        keyAvailable,
        encryptionStatus: status,
        timedOut,
        settled: settledRef.current,
    });
    // Once the full list was on screen it stays: a later lock (sign-out, key
    // change) is explained by the status area, not by hiding the notes.
    if (!hold && hydrated && hasUser) settledRef.current = true;
    return hold;
};
