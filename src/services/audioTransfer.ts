import * as FileSystem from 'expo-file-system/legacy';

/**
 * One recording on its way to or from storage (SyncService). expo-file-system's
 * plain downloadAsync/uploadAsync may never settle: when the connection dies
 * while the body is being read, the exception is thrown inside OkHttp's
 * onResponse callback ("Callback failure" in the log) and the promise is left
 * alone. The sync then waited until the app was restarted. Here a transfer that
 * makes no progress for TRANSFER_STALL_MS is cancelled and reported as failed.
 *
 * Silence is limited, never the whole transfer: a long recording on a slow
 * network takes as long as it takes.
 */
export const TRANSFER_STALL_MS = 90_000;
/**
 * Silence is counted in ticks, not by the clock: timers stand still while the
 * phone keeps the app frozen in the background, and that time says nothing
 * about the network. (The native client's own limits are 60 s per step.)
 */
const TICK_MS = 5_000;

/** The transfer itself failed (no answer from the storage, whatever the reason). */
export class AudioTransferError extends Error {
    /** Every byte had left when it failed: the storage may hold the whole object. */
    readonly sentAll: boolean;

    constructor(message: string, sentAll = false) {
        super(message);
        this.name = 'AudioTransferError';
        this.sentAll = sentAll;
    }
}

const active = new Set<() => void>();

/** Stops every running transfer (sign-out, another account); each one rejects. */
export const cancelAudioTransfers = (): void => {
    for (const stop of [...active]) stop();
};

type Progress = { done: number; total: number };

const run = <R>(
    start: () => Promise<R | null | undefined>,
    cancel: () => Promise<unknown>,
    progress: Progress,
    /** The native side let go after the caller was told it failed. */
    onLate: () => void,
): Promise<R> => new Promise<R>((resolve, reject) => {
    let settled = false;
    let quietTicks = 0;
    let seen = progress.done;
    const sentAll = () => progress.total > 0 && progress.done >= progress.total;
    const settle = (outcome: () => void): boolean => {
        if (settled) return false;
        settled = true;
        clearInterval(timer);
        active.delete(stop);
        // Also after a normal end: it drops the task's progress listener.
        void Promise.resolve().then(cancel).catch(() => undefined);
        outcome();
        return true;
    };
    const stop = () => { settle(() => reject(new AudioTransferError('Audio transfer cancelled'))); };
    const timer = setInterval(() => {
        if (progress.done !== seen) {
            seen = progress.done;
            quietTicks = 0;
            return;
        }
        quietTicks += 1;
        if (quietTicks * TICK_MS < TRANSFER_STALL_MS) return;
        settle(() => reject(new AudioTransferError(`Audio transfer stalled: no data for ${TRANSFER_STALL_MS / 1000} s`, sentAll())));
    }, TICK_MS);
    active.add(stop);
    Promise.resolve().then(start).then(
        (result) => {
            const told = settle(() => {
                if (result) resolve(result);
                else reject(new AudioTransferError('Audio transfer cancelled'));
            });
            if (!told) onLate();
        },
        (error) => {
            const message = error instanceof Error ? error.message : String(error ?? '');
            if (!settle(() => reject(new AudioTransferError(message || 'Audio transfer failed', sentAll())))) onLate();
        },
    );
});

/**
 * Downloads `url` into `fileUri`, a name used for this attempt only: a
 * cancelled transfer that writes a little longer cannot touch the next
 * attempt's file. Nothing is left there on failure.
 */
export const downloadAudio = async (url: string, fileUri: string): Promise<{ status: number }> => {
    const progress: Progress = { done: 0, total: 0 };
    const task = FileSystem.createDownloadResumable(url, fileUri, {}, (data) => {
        progress.done = data.totalBytesWritten;
        progress.total = data.totalBytesExpectedToWrite;
    });
    const remove = () => FileSystem.deleteAsync(fileUri, { idempotent: true }).catch(() => undefined);
    try {
        return await run(() => task.downloadAsync(), () => task.cancelAsync(), progress, () => { void remove(); });
    } catch (error) {
        await remove();
        throw error;
    }
};

/** Uploads `fileUri` with PUT. The file is the caller's: it is never deleted here. */
export const uploadAudio = async (url: string, fileUri: string, headers: Record<string, string>): Promise<{ status: number }> => {
    const progress: Progress = { done: 0, total: 0 };
    const task = FileSystem.createUploadTask(url, fileUri, { httpMethod: 'PUT', headers }, (data) => {
        progress.done = data.totalBytesSent;
        progress.total = data.totalBytesExpectedToSend;
    });
    return run(() => task.uploadAsync(), () => task.cancelAsync(), progress, () => undefined);
};
