/**
 * The notes of an account are read once its key kept on this device is in memory
 * (or known not to be needed), not before. Read earlier, every encrypted note came
 * out locked and was hidden, then read and decrypted again when the key arrived a
 * moment later: double work on the launch path, and a list that changed after the
 * splash. EncryptionContext settles the gate for the account it loaded; the first
 * read (useNotes) waits for it, but never longer than a short limit.
 */
type Waiter = { owner: string; done: () => void };

let settledFor: string | null | undefined;
const waiters = new Set<Waiter>();

const ownerKey = (userId: string | null | undefined): string => userId ?? '';

/** Encryption loading started for this account: its key is not settled yet. */
export const resetLaunchKey = (userId: string | null | undefined): void => {
    if (settledFor === ownerKey(userId)) settledFor = undefined;
};

/** The device-held key of this account is in memory, or this account reads without one. */
export const settleLaunchKey = (userId: string | null | undefined): void => {
    const owner = ownerKey(userId);
    settledFor = owner;
    Array.from(waiters).forEach((waiter) => {
        if (waiter.owner === owner) waiter.done();
    });
};

export const isLaunchKeySettled = (userId: string | null | undefined): boolean => settledFor === ownerKey(userId);

/** Resolves once the key of this account is settled, or after `timeoutMs`. */
export const waitForLaunchKey = (userId: string | null | undefined, timeoutMs: number): Promise<void> => {
    if (isLaunchKeySettled(userId)) return Promise.resolve();
    return new Promise((resolve) => {
        const waiter: Waiter = {
            owner: ownerKey(userId),
            done: () => {
                clearTimeout(timer);
                waiters.delete(waiter);
                resolve();
            },
        };
        const timer = setTimeout(waiter.done, timeoutMs);
        waiters.add(waiter);
    });
};
