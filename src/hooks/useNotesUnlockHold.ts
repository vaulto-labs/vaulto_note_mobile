import { useEffect, useRef, useState } from 'react';
import { hasMasterKey, subscribeMasterKey } from '../crypto/e2ee';
import { useEncryption } from '../context/EncryptionContext';
import { NOTES_KEY_REFRESH_GRACE_MS, NOTES_UNLOCK_WAIT_MS, shouldHoldNotesList } from '../utils/notesUnlocking';

/**
 * True while the home list should show "Unlocking notes…" instead of the notes
 * read so far (see shouldHoldNotesList). Kept apart from useNotes on purpose:
 * it only watches the list's state, it does not change how notes are read.
 */
export const useNotesUnlockHold = ({
    hasUser,
    hydrated,
    lockedCount,
    notes,
}: {
    hasUser: boolean;
    hydrated: boolean;
    lockedCount: number;
    /** The visible notes: a new array means they were read again. */
    notes: unknown;
}): boolean => {
    const { status } = useEncryption();
    const [keyAvailable, setKeyAvailable] = useState(hasMasterKey);
    const [keyRefreshPending, setKeyRefreshPending] = useState(false);
    const pendingRef = useRef(false);
    const [timedOut, setTimedOut] = useState(false);
    const settledRef = useRef(false);

    useEffect(() => subscribeMasterKey((available) => {
        setKeyAvailable(available);
        pendingRef.current = available;
        setKeyRefreshPending(available);
    }), []);

    // The notes (or the locked count) changed after the key arrived: re-read.
    useEffect(() => {
        if (!pendingRef.current) return;
        pendingRef.current = false;
        setKeyRefreshPending(false);
    }, [notes, lockedCount]);

    useEffect(() => {
        if (!keyRefreshPending) return;
        const timer = setTimeout(() => {
            pendingRef.current = false;
            setKeyRefreshPending(false);
        }, NOTES_KEY_REFRESH_GRACE_MS);
        return () => clearTimeout(timer);
    }, [keyRefreshPending]);

    useEffect(() => {
        const timer = setTimeout(() => setTimedOut(true), NOTES_UNLOCK_WAIT_MS);
        return () => clearTimeout(timer);
    }, []);

    const hold = shouldHoldNotesList({
        hasUser,
        hydrated,
        lockedCount,
        keyAvailable,
        keyRefreshPending,
        encryptionStatus: status,
        timedOut,
        settled: settledRef.current,
    });
    // Once the full list was on screen it stays: a later lock (sign-out, key
    // change) is explained by the status area, not by hiding the notes.
    if (!hold && hydrated && hasUser) settledRef.current = true;
    return hold;
};
