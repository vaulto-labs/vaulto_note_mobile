/**
 * How large an audio file the phone can take in.
 *
 * Natively (crypto/nativeAudioFile) a file is encrypted a piece at a time, so
 * memory sets no limit; the cap is for storage: the stored copy is hex of base64
 * (2.7 times the file) and the shared original waits beside it until it is in.
 * Without the native module (old dev builds, a failed self-check) the JS code
 * holds about five times the file at once: a 29 MB WAV ran out of the 256 MB
 * Java heap after minutes of work and showed a raw OutOfMemoryError. Over the
 * limit the person is told at once, in words, and nothing is half-done.
 *
 * Pure: tested under node (tests/audioSizeLimit.test.cjs).
 */

const MB = 1024 * 1024;

/** With the native module: storage, not memory, is the limit (several hours of WAV). */
export const AUDIO_MAX_BYTES = 300 * MB;
/** Without it: 7.6 MB was fine and 28.8 MB ran out of memory on a 256 MB heap. */
export const JS_AUDIO_MAX_BYTES = 12 * MB;

export const AUDIO_TOO_LARGE = 'audio_too_large';

export class AudioTooLargeError extends Error {
    readonly code = AUDIO_TOO_LARGE;

    constructor(readonly sizeBytes: number, readonly limitBytes: number) {
        super(AUDIO_TOO_LARGE);
        this.name = 'AudioTooLargeError';
    }
}

export const audioSizeLimit = (streaming: boolean): number => (streaming ? AUDIO_MAX_BYTES : JS_AUDIO_MAX_BYTES);

/** Throws AudioTooLargeError over the limit; an unknown size (0, NaN) is let through. */
export const checkAudioSize = (sizeBytes: number | null | undefined, streaming: boolean): void => {
    const limit = audioSizeLimit(streaming);
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > limit) {
        throw new AudioTooLargeError(sizeBytes, limit);
    }
};

export const isAudioTooLarge = (error: unknown): error is { code: string; sizeBytes?: number; limitBytes?: number } => {
    const value = error as { code?: unknown; message?: unknown } | null | undefined;
    return !!value && (value.code === AUDIO_TOO_LARGE || value.message === AUDIO_TOO_LARGE);
};

/** A Java OutOfMemoryError that reached JS (a rejected native call): not shown raw. */
export const isOutOfMemory = (error: unknown): boolean => {
    const message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message;
    return typeof message === 'string' && /OutOfMemoryError|Out of memory|Failed to allocate a \d+ byte allocation/i.test(message);
};

/**
 * The audio inside a stored file (`v3m.<24 hex>.<hex of GCM(base64)>`), from the
 * file's length: hex halves it, base64 is 4 characters per 3 bytes.
 */
export const storedAudioBytes = (storedBytes: number): number =>
    Math.max(0, Math.floor(((storedBytes - 30) / 2 - 16) * 3 / 4));

/** Whole megabytes for the message, at least 1. */
export const megabytes = (bytes: number): number => Math.max(1, Math.round(bytes / MB));
