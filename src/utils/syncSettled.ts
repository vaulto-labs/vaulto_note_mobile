/**
 * Waits for the running sync pass to end, so a count over the local notes
 * covers everything the pull brought. A fresh sign-in on a slow phone pulls
 * a hundred notes and more in one pass; syncNowAndWait gives up after 15 s and
 * the unlock dialog then said "48 notes are readable" for an account with 138,
 * which reads as lost notes. Resolves true once nothing is syncing, false if
 * the pass is still running after `timeoutMs`. Pure, so tests can load it.
 */
export const waitForSyncSettled = (
    isSyncing: () => boolean,
    onSyncEnd: (listener: () => void) => () => void,
    timeoutMs: number,
): Promise<boolean> => new Promise<boolean>((resolve) => {
    if (!isSyncing()) {
        resolve(true);
        return;
    }
    let done = false;
    let unsubscribe: () => void = () => {};
    const finish = (settled: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(settled);
    };
    const timer = setTimeout(() => finish(!isSyncing()), timeoutMs);
    // The end listeners run before the flag is read again by a follow-up
    // pass; an end seen here means the pull is saved.
    unsubscribe = onSyncEnd(() => finish(true));
    if (!isSyncing()) finish(true);
});
