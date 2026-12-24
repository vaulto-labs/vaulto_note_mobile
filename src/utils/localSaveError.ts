/**
 * A note or version that could not be written to the phone's database (no space
 * left, the database is busy). Its message is a code; utils/errorMessage turns
 * it into words. Pure, no imports: tested under node.
 */
export class LocalSaveError extends Error {
    readonly cause: unknown;

    constructor(cause: unknown) {
        super(isStorageFull(cause) ? 'local_storage_full' : 'local_save_failed');
        this.name = 'LocalSaveError';
        this.cause = cause;
    }
}

/** SQLite's SQLITE_FULL (13) and the system's ENOSPC. */
const isStorageFull = (error: unknown): boolean => {
    const message = (error as { message?: unknown } | null | undefined)?.message;
    return typeof message === 'string' && /disk is full|SQLITE_FULL|ENOSPC|No space left on device/i.test(message);
};

export const isLocalSaveError = (error: unknown): boolean =>
    (error as { name?: unknown } | null | undefined)?.name === 'LocalSaveError';
