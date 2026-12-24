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

/**
 * What the gateway stores per recording (AUDIO_MAX_SIZE_BYTES in its
 * config.py), until /audio/upload-url tells us its `max_size_bytes`. A larger
 * recording stays on the phone: its note still syncs, the audio does not.
 */
export const AUDIO_SYNC_MAX_BYTES = 64 * MB;

/** VAE1 framing around an E2EE upload: 'VAE1' (4) + nonce (12) + GCM tag (16). */
export const VAE1_OVERHEAD_BYTES = 32;

/**
 * The bytes sync would upload for a stored file, from its length and the
 * prefix it starts with (`v3m.`/`v3d.`/`v3.` + 24 hex nonce + `.` + hex of
 * GCM(base64 of the audio)), without reading or decrypting the file: the audio
 * itself in standard mode, plus the VAE1 framing for E2EE. Base64 padding
 * hides up to 2 bytes, so this is the smallest size the file can hold: over the
 * limit it is too large for sure. null for another format or a damaged length.
 */
export const storedAudioUploadBytes = (storedBytes: number, head: string, e2ee: boolean): number | null => {
    const prefix = ['v3m.', 'v3d.', 'v3.'].find((p) => head.startsWith(p));
    if (!prefix || !Number.isFinite(storedBytes)) return null;
    const hexChars = storedBytes - prefix.length - 24 - 1;
    if (hexChars <= 32 || hexChars % 2 !== 0) return null;
    const base64Chars = hexChars / 2 - 16;
    if (base64Chars <= 0 || base64Chars % 4 !== 0) return null;
    const audioBytes = Math.max(1, (base64Chars / 4) * 3 - 2);
    return audioBytes + (e2ee ? VAE1_OVERHEAD_BYTES : 0);
};

/** A limit the server reported (`max_size_bytes`, a 413's "… N byte limit."); null if none. */
export const audioSyncLimitFrom = (value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
    if (typeof value !== 'string') return null;
    const match = /(\d+) byte limit/.exec(value);
    return match ? audioSyncLimitFrom(Number(match[1])) : null;
};

