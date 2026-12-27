/**
 * When the splash screen may go away. The app opens on what the device already
 * has: the network is waited for briefly at most, never for good.
 */

/** Past this, the first sync, the key and a session are no longer waited for. */
export const BOOT_TIMEOUT_MS = 6000;
/**
 * Past this, nothing but the stored session is waited for: the encryption check (it asks the server)
 * and the local read. Each launch request has a timeout of its own, but on a
 * dead network (Wi-Fi up, packets dropped) the app must open even if one of
 * them still hangs; what is not loaded yet fills in on the open screen.
 */
export const BOOT_HARD_TIMEOUT_MS = 12000;

export type BootState = {
    authLoading: boolean;
    encryptionLoading: boolean;
    isHydrated: boolean;
    isInitialSyncComplete: boolean;
    hasLocalNotes: boolean;
    /** Only locked notes were read, and the key to open them is there: they re-read on its arrival. */
    listAwaitsKey: boolean;
    hasUserId: boolean;
    bootTimedOut: boolean;
    bootHardTimedOut: boolean;
};

export const isBootReady = (s: BootState): boolean => {
    // The stored session is read from the device only (no network): without it
    // the first screen could be the wrong one (sign-in instead of the notes).
    if (s.authLoading) return false;
    if (s.bootHardTimedOut) return true;
    return !s.encryptionLoading
        && s.isHydrated
        && (s.isInitialSyncComplete || s.hasLocalNotes || s.bootTimedOut)
        && (!s.listAwaitsKey || s.bootTimedOut)
        && (s.hasUserId || s.bootTimedOut);
};

/**
 * The detail of the "[Startup] notes_hydrated" mark (logged once per launch),
 * or null while it is not due. The notes "hydrate" twice at a cold start:
 * first at once with no user (the stored session is still being read: an empty
 * list), then with the account's notes. Marking the first one logged
 * notes=0 on every launch, so only the read made once the session is known counts.
 */
export const notesHydratedMark = (s: {
    authLoading: boolean;
    isHydrated: boolean;
    hasUserId: boolean;
    notes: number;
    locked: number;
}): string | null => {
    if (s.authLoading || !s.isHydrated) return null;
    return `notes=${s.notes} locked=${s.locked}${s.hasUserId ? '' : ' signed_out'}`;
};
