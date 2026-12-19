/**
 * AES-GCM over a whole recording without holding up JS.
 *
 * A stored recording is `prefix + hex(nonce) + '.' + hex(AES-GCM(utf8(base64 of
 * the file)))` (crypto/encryption, encryptWithKey). Made in JS in one call, a
 * 4-minute WAV (8 MB, 22 MB of hex) kept the JS thread busy for minutes on a
 * slow phone: the cloud's answer, taps and the sync all waited behind it, and
 * the note sat on "Transcribing…" long after the server had answered.
 *
 * Here the cipher runs natively (expo-crypto's AES-GCM, off the JS thread) and
 * the conversions around it (text to bytes, bytes to hex and back) go in slices
 * with a turn of the event loop between them. The output is byte for byte the
 * same format, so stored files, older app versions and the plain `decrypt`
 * read it as before.
 *
 * Pure apart from the cipher it is given: tested under node
 * (tests/largeCipher.test.cjs) with a node:crypto cipher against @noble/ciphers.
 */

/** The native AES-GCM it needs (expo-crypto), as plain functions. */
export type NativeGcm = {
    /** Returns ciphertext with the 16-byte tag appended. */
    encrypt: (key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array) => Promise<Uint8Array>;
    /** Takes ciphertext with the tag appended; rejects on a wrong key or tag. */
    decrypt: (key: Uint8Array, nonce: Uint8Array, ciphertextWithTag: Uint8Array) => Promise<Uint8Array>;
};

/** How much is converted between two turns of the event loop. */
export const SLICE_BYTES = 128 * 1024;
/** Pieces handed to String.fromCharCode at once (argument count limits). */
const CHARS_PER_CALL = 8192;

export type Yield = () => Promise<void>;
export const yieldToEventLoop: Yield = () => new Promise((resolve) => setTimeout(resolve, 0));

const HEX_CHARS = '0123456789abcdef';
const HEX_HI = new Uint8Array(256);
const HEX_LO = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
    HEX_HI[i] = HEX_CHARS.charCodeAt(i >> 4);
    HEX_LO[i] = HEX_CHARS.charCodeAt(i & 15);
}
// Char code -> nibble; 255 marks a character that is not hex.
const NIBBLE = new Uint8Array(256).fill(255);
for (let i = 0; i < 16; i++) {
    NIBBLE[HEX_CHARS.charCodeAt(i)] = i;
    NIBBLE['0123456789ABCDEF'.charCodeAt(i)] = i;
}

/** Char codes (all below 256) to a string, a piece at a time. */
const codesToString = (codes: Uint8Array): string => {
    const parts: string[] = [];
    for (let i = 0; i < codes.length; i += CHARS_PER_CALL) {
        parts.push(String.fromCharCode.apply(null, codes.subarray(i, i + CHARS_PER_CALL) as unknown as number[]));
    }
    return parts.join('');
};

/** Lower-case hex, as @noble/hashes bytesToHex writes it. */
export const bytesToHexSliced = async (bytes: Uint8Array, pause: Yield = yieldToEventLoop, slice = SLICE_BYTES): Promise<string> => {
    const parts: string[] = [];
    for (let start = 0; start < bytes.length; start += slice) {
        if (start > 0) await pause();
        const end = Math.min(bytes.length, start + slice);
        const codes = new Uint8Array((end - start) * 2);
        for (let i = start, j = 0; i < end; i++, j += 2) {
            const b = bytes[i];
            codes[j] = HEX_HI[b];
            codes[j + 1] = HEX_LO[b];
        }
        parts.push(codesToString(codes));
    }
    return parts.join('');
};

export const hexToBytesSliced = async (hex: string, pause: Yield = yieldToEventLoop, slice = SLICE_BYTES): Promise<Uint8Array> => {
    if (hex.length % 2 !== 0) throw new Error('hex string has odd length');
    const out = new Uint8Array(hex.length / 2);
    for (let start = 0; start < out.length; start += slice) {
        if (start > 0) await pause();
        const end = Math.min(out.length, start + slice);
        for (let i = start, j = start * 2; i < end; i++, j += 2) {
            const hi = NIBBLE[hex.charCodeAt(j) & 255];
            const lo = NIBBLE[hex.charCodeAt(j + 1) & 255];
            if (hi === 255 || lo === 255 || hex.charCodeAt(j) > 255 || hex.charCodeAt(j + 1) > 255) {
                throw new Error('hex string has a character that is not hex');
            }
            out[i] = (hi << 4) | lo;
        }
    }
    return out;
};

/**
 * The bytes of an ASCII string (base64 is ASCII), or null when it is not ASCII:
 * the caller then takes the general UTF-8 route.
 */
export const asciiToBytesSliced = async (text: string, pause: Yield = yieldToEventLoop, slice = SLICE_BYTES): Promise<Uint8Array | null> => {
    const out = new Uint8Array(text.length);
    for (let start = 0; start < text.length; start += slice) {
        if (start > 0) await pause();
        const end = Math.min(text.length, start + slice);
        for (let i = start; i < end; i++) {
            const code = text.charCodeAt(i);
            if (code > 127) return null;
            out[i] = code;
        }
    }
    return out;
};

/** The string of ASCII bytes, or null when a byte is not ASCII (then UTF-8 decoding is needed). */
export const bytesToAsciiSliced = async (bytes: Uint8Array, pause: Yield = yieldToEventLoop, slice = SLICE_BYTES): Promise<string | null> => {
    const parts: string[] = [];
    for (let start = 0; start < bytes.length; start += slice) {
        if (start > 0) await pause();
        const piece = bytes.subarray(start, Math.min(bytes.length, start + slice));
        for (let i = 0; i < piece.length; i++) if (piece[i] > 127) return null;
        parts.push(codesToString(piece));
    }
    return parts.join('');
};

/**
 * `prefix + hex(nonce) + '.' + hex(ciphertext with tag)` of an ASCII plaintext,
 * or null when it cannot be done this way (not ASCII): the caller encrypts in JS.
 */
export const encryptAsciiGcm = async (
    gcm: NativeGcm,
    plaintext: string,
    key: Uint8Array,
    nonce: Uint8Array,
    prefix: string,
    pause: Yield = yieldToEventLoop,
): Promise<string | null> => {
    const bytes = await asciiToBytesSliced(plaintext, pause);
    if (!bytes) return null;
    await pause();
    const sealed = await gcm.encrypt(key, nonce, bytes);
    await pause();
    return `${prefix}${await bytesToHexSliced(nonce, pause)}.${await bytesToHexSliced(sealed, pause)}`;
};

/**
 * The plaintext of `prefix + hex(nonce) + '.' + hex(ciphertext with tag)`, or
 * null when it is not ASCII (the caller decodes it in JS). Rejects on a wrong
 * key or tag, like the JS cipher.
 */
export const decryptAsciiGcm = async (
    gcm: NativeGcm,
    ciphertext: string,
    key: Uint8Array,
    prefix: string,
    pause: Yield = yieldToEventLoop,
): Promise<string | null> => {
    const payload = ciphertext.slice(prefix.length);
    const dot = payload.indexOf('.');
    const nonceHex = dot >= 0 ? payload.slice(0, dot) : '';
    const dataHex = dot >= 0 ? payload.slice(dot + 1) : '';
    if (!nonceHex || !dataHex) throw new Error('Invalid ciphertext format');
    const nonce = await hexToBytesSliced(nonceHex, pause);
    const data = await hexToBytesSliced(dataHex, pause);
    await pause();
    const plain = await gcm.decrypt(key, nonce, data);
    await pause();
    return bytesToAsciiSliced(plain, pause);
};
