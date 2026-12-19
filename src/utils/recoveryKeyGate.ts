/**
 * What stands between "Recovery key" in Settings and the 24 words on screen.
 * The key opens every note, so the phone's own unlock (fingerprint, face, PIN)
 * is asked first; a phone without any screen lock cannot ask, so the user
 * confirms a plain warning instead of seeing the key at once.
 */
export type RecoveryKeyGate = 'deviceLock' | 'confirm';

/** `securityLevel` is expo-local-authentication's SecurityLevel (0 none), or null when it could not be read. */
export function recoveryKeyGate(securityLevel: number | null | undefined): RecoveryKeyGate {
    return typeof securityLevel === 'number' && securityLevel > 0 ? 'deviceLock' : 'confirm';
}

/** Errors that mean the phone has no lock to ask after all (removed meanwhile), not a refusal. */
const NO_LOCK_ERRORS = new Set(['not_enrolled', 'passcode_not_set', 'not_available']);

/**
 * After the unlock prompt: show the key, fall back to the warning when no lock
 * could be asked, or stay closed (cancelled, wrong finger, locked out).
 */
export function afterDeviceUnlock(result: { success: boolean; error?: string } | null | undefined): 'show' | 'confirm' | 'cancel' {
    if (result?.success) return 'show';
    if (result?.error && NO_LOCK_ERRORS.has(result.error)) return 'confirm';
    return 'cancel';
}
