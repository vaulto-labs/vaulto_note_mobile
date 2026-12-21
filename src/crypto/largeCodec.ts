// Text codecs for large ciphertexts. Audio recordings are stored as
// `v3d.<nonce hex>.<ciphertext hex>` text, so a long recording means tens of
// megabytes of hex. The byte-at-a-time string concatenation used before froze
// the JS thread for seconds; these helpers build strings from joined pieces,
// parse hex in 8-char groups and, in the async variants, give the event loop a
// turn every few dozen ms.
// Output is byte-for-byte identical to @noble/hashes bytesToHex/hexToBytes and
// to UTF-8 decoding: the storage format does not change.

import { breathe } from '../utils/eventLoopBreath';

/** Chars per String.fromCharCode.apply call: below Hermes' variadic argument limit. */
const PIECE = 4096;
/** Bytes turned into one joined hex piece. */
const HEX_PIECE = 2048;
/** Bytes converted between checks of the time budget. */
const SLICE = 16 * 1024;
/** Longest stretch of conversion work before the event loop gets a turn. */
const BUDGET_MS = 30;

/** byte -> two lowercase hex chars */
const HEX_PAIRS: string[] = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
/** Chars validated by one native regex run. */
const HEX_RUN = 8192;
// Sticky and bounded: matches the hex run at lastIndex, never scans further.
const HEX_DIGITS_RUN = /[0-9a-fA-F]{0,8192}/y;

const fromCodes = (codes: Uint8Array): string =>
    String.fromCharCode.apply(null, codes as unknown as number[]);

/**
 * Lets other JS (touches, timers, renders) run when the budget is spent. Not
 * by a timer of its own: in the background those wait until the app is back,
 * and a recording's encrypted copy with them (utils/eventLoopBreath).
 */
class Breather {
    private last = Date.now();
    async maybe(): Promise<void> {
        if (Date.now() - this.last < BUDGET_MS) return;
        await breathe();
        this.last = Date.now();
    }
}

// Measured under `node --jitless` (closest to Hermes): filling an array of
// two-char strings and joining it is ~2x faster than `hex += pair` per byte.
function hexSlice(bytes: Uint8Array, start: number, end: number, pairs: string[], parts: string[]): void {
    for (let piece = start; piece < end; piece += HEX_PIECE) {
        const pieceEnd = Math.min(piece + HEX_PIECE, end);
        if (pairs.length !== pieceEnd - piece) pairs.length = pieceEnd - piece;
        for (let i = piece; i < pieceEnd; i++) pairs[i - piece] = HEX_PAIRS[bytes[i]];
        parts.push(pairs.join(''));
    }
}

/** Lowercase hex of `bytes`, optionally after `prefix` (saves a full-size concatenation). */
export function bytesToHex(bytes: Uint8Array, prefix = ''): string {
    const parts: string[] = prefix ? [prefix] : [];
    hexSlice(bytes, 0, bytes.length, new Array<string>(HEX_PIECE), parts);
    return parts.join('');
}

export async function bytesToHexAsync(bytes: Uint8Array, prefix = ''): Promise<string> {
    const parts: string[] = prefix ? [prefix] : [];
    const pairs = new Array<string>(HEX_PIECE);
    const breather = new Breather();
    for (let start = 0; start < bytes.length; start += SLICE) {
        hexSlice(bytes, start, Math.min(start + SLICE, bytes.length), pairs, parts);
        await breather.maybe();
    }
    return parts.join('');
}

function checkHexRange(hex: string, start: number, end: number): number {
    if (typeof hex !== 'string') throw new Error('hex string expected, got ' + typeof hex);
    const length = end - start;
    if (length % 2) throw new Error('hex string expected, got unpadded hex of length ' + length);
    return length / 2;
}

/** Throws (with @noble's message) unless `hex.slice(from, to)` is all hex digits. */
function checkHexDigits(hex: string, from: number, to: number, base: number): void {
    for (let run = from; run < to; run += HEX_RUN) {
        const runEnd = Math.min(run + HEX_RUN, to);
        HEX_DIGITS_RUN.lastIndex = run;
        HEX_DIGITS_RUN.test(hex);
        const bad = HEX_DIGITS_RUN.lastIndex;
        if (bad < runEnd) {
            const at = bad - ((bad - base) % 2);
            throw new Error('hex string expected, got non-hex character "' + hex[at] + hex[at + 1] + '" at index ' + (at - base));
        }
    }
}

// parseInt over 8 validated chars is ~3x faster than charCodeAt per char
// under `node --jitless`.
function hexDecodeSlice(hex: string, from: number, to: number, base: number, out: Uint8Array, offset: number): void {
    checkHexDigits(hex, from, to, base);
    let h = from;
    let o = offset;
    for (; h + 8 <= to; h += 8, o += 4) {
        const v = parseInt(hex.slice(h, h + 8), 16);
        out[o] = v >>> 24;
        out[o + 1] = (v >>> 16) & 255;
        out[o + 2] = (v >>> 8) & 255;
        out[o + 3] = v & 255;
    }
    for (; h < to; h += 2, o++) out[o] = parseInt(hex.slice(h, h + 2), 16);
}

/** Decodes `hex.slice(start, end)` without copying the substring. */
export function hexToBytes(hex: string, start = 0, end = hex.length): Uint8Array {
    const out = new Uint8Array(checkHexRange(hex, start, end));
    hexDecodeSlice(hex, start, end, start, out, 0);
    return out;
}

/** Byte length `hex.slice(start, end)` decodes to; throws on odd length like hexToBytes. */
export const hexRangeByteLength = (hex: string, start: number, end: number): number =>
    checkHexRange(hex, start, end);

/** Decodes `hex.slice(start, end)` into `out` at `offset`, yielding between slices. */
export async function hexIntoAsync(hex: string, start: number, end: number, out: Uint8Array, offset = 0): Promise<void> {
    const length = checkHexRange(hex, start, end);
    if (offset + length > out.length) throw new Error('hex output buffer too small');
    const breather = new Breather();
    for (let h = start, o = offset; h < end; h += SLICE * 2, o += SLICE) {
        hexDecodeSlice(hex, h, Math.min(h + SLICE * 2, end), start, out, o);
        await breather.maybe();
    }
}

/** UTF-8 bytes of a string; base64 audio payloads are ASCII, so this is a plain native encode. */
export function utf8ToBytes(text: string): Uint8Array {
    if (typeof text !== 'string') throw new Error('string expected');
    // TextEncoder already returns a fresh Uint8Array: no extra full-size copy.
    return new TextEncoder().encode(text);
}

// eslint-disable-next-line no-control-regex
const NON_ASCII = /[^\x00-\x7f]/;

/**
 * UTF-8 decoding with a fast path for ASCII (base64 audio). Same result as
 * `new TextDecoder().decode(bytes)`: on non-ASCII input it is used directly.
 */
export async function bytesToUtf8Async(bytes: Uint8Array): Promise<string> {
    const parts: string[] = [];
    const breather = new Breather();
    for (let start = 0; start < bytes.length; start += SLICE) {
        const end = Math.min(start + SLICE, bytes.length);
        const pieces: string[] = [];
        for (let p = start; p < end; p += PIECE) {
            pieces.push(fromCodes(bytes.subarray(p, Math.min(p + PIECE, end))));
        }
        const slice = pieces.join('');
        // Bytes >= 0x80 became U+0080..U+00FF here; the native regex spots them.
        if (NON_ASCII.test(slice)) return new TextDecoder().decode(bytes);
        parts.push(slice);
        await breather.maybe();
    }
    return parts.join('');
}

// ---------------------------------------------------------------------------
// Base64 for the VAE1 audio sync payloads. React Native file APIs hand audio
// over as base64 text (~20 MB for a 30-minute recording). @scure/base decodes it
// with a generic radix converter, which under `node --jitless` takes seconds
// per megabyte. Here the base64 <-> binary string step runs in the engine's
// native atob/btoa (Hermes has both) and only the binary string <-> bytes step
// is a JS loop, sliced with event loop turns. Same alphabet and the same strict
// rules as @scure/base `base64`: padding required, no whitespace or URL-safe
// letters, zero padding bits. Output is identical.

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** char code -> 6-bit value, 255 for chars outside the alphabet */
const B64_VALUES: Uint8Array = /* @__PURE__ */ (() => {
    const table = new Uint8Array(128).fill(255);
    for (let i = 0; i < 64; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
    return table;
})();
/** Base64 chars validated by one native regex run. */
const B64_RUN = 8192;
const B64_DIGITS_RUN = /[A-Za-z0-9+/]{0,8192}/y;
/** Bytes per btoa call: a multiple of 3, so the pieces join without padding. */
const B64_ENCODE_SLICE = 3 * 4096;
/** Base64 chars decoded between checks of the time budget (a multiple of 4). */
const B64_DECODE_SLICE = 4 * 4096;

type NativeBase64 = { atob(data: string): string; btoa(data: string): string };
const nativeBase64 = (): NativeBase64 | null => {
    const scope = globalThis as unknown as Partial<NativeBase64>;
    return typeof scope.atob === 'function' && typeof scope.btoa === 'function' ? scope as NativeBase64 : null;
};

/**
 * Length and padding checks; returns the decoded byte length and where the
 * padding starts. The characters themselves are checked by checkBase64Chars.
 */
function base64Shape(b64: string): { bytes: number; body: number } {
    if (typeof b64 !== 'string') throw new Error('base64: string expected');
    const length = b64.length;
    if (length % 4) throw new Error('base64: invalid padding, string should have whole number of bytes');
    let padding = 0;
    while (padding < length && b64.charCodeAt(length - 1 - padding) === 61 /* = */) padding++;
    if (padding > 2) throw new Error('base64: excess padding');
    const body = length - padding;
    // The bits after the last byte must be zero ("QR==" is not "QQ==").
    if (padding && (B64_VALUES[b64.charCodeAt(body - 1)] ?? 0) & (padding === 1 ? 0x03 : 0x0f)) {
        throw new Error('base64: non-zero padding');
    }
    return { bytes: (length / 4) * 3 - padding, body };
}

/** Throws unless `b64.slice(from, to)` is all base64 letters (no padding, no whitespace). */
function checkBase64Chars(b64: string, from: number, to: number): void {
    for (let run = from; run < to; run += B64_RUN) {
        const runEnd = Math.min(run + B64_RUN, to);
        B64_DIGITS_RUN.lastIndex = run;
        B64_DIGITS_RUN.test(b64);
        if (B64_DIGITS_RUN.lastIndex < runEnd) {
            throw new Error('base64: unknown letter "' + b64[B64_DIGITS_RUN.lastIndex] + '"');
        }
    }
}

/**
 * Checks `b64` against the strict base64 rules and returns the byte length it
 * decodes to. Throws on anything @scure/base `base64.decode` rejects. The
 * regex pass is interpreted on Hermes: use checkBase64Async for long strings.
 */
export function base64ByteLength(b64: string): number {
    const { bytes, body } = base64Shape(b64);
    checkBase64Chars(b64, 0, body);
    return bytes;
}

/** base64ByteLength for long strings, yielding between slices. */
export async function checkBase64Async(b64: string): Promise<number> {
    const { bytes, body } = base64Shape(b64);
    const breather = new Breather();
    for (let start = 0; start < body; start += B64_DECODE_SLICE) {
        checkBase64Chars(b64, start, Math.min(start + B64_DECODE_SLICE, body));
        await breather.maybe();
    }
    return bytes;
}

/** Decoded byte length from length and padding alone (cheap; letters are not checked). */
export const base64ShapeByteLength = (b64: string): number => base64Shape(b64).bytes;

/** Decodes the 4-aligned, already validated `b64.slice(start, end)` into `out` at `offset`. */
function base64DecodeSlice(b64: string, start: number, end: number, out: Uint8Array, offset: number, native: NativeBase64 | null): number {
    let o = offset;
    if (native) {
        const binary = native.atob(b64.slice(start, end));
        for (let i = 0; i < binary.length; i++) out[o++] = binary.charCodeAt(i);
        return o;
    }
    for (let i = start; i < end; i += 4) {
        const c2 = b64.charCodeAt(i + 2);
        const c3 = b64.charCodeAt(i + 3);
        const v = (B64_VALUES[b64.charCodeAt(i)] << 18) | (B64_VALUES[b64.charCodeAt(i + 1)] << 12)
            | ((c2 === 61 ? 0 : B64_VALUES[c2]) << 6) | (c3 === 61 ? 0 : B64_VALUES[c3]);
        out[o++] = v >>> 16;
        if (c2 !== 61) out[o++] = (v >>> 8) & 255;
        if (c3 !== 61) out[o++] = v & 255;
    }
    return o;
}

/** Bytes of a short base64 string, or of its first `chars` chars (a multiple of 4, no padding inside). */
export function base64HeadToBytes(b64: string, chars = b64.length): Uint8Array {
    if (chars % 4) throw new Error('base64: head must be a multiple of 4 chars');
    const head = b64.slice(0, chars);
    const out = new Uint8Array(base64ByteLength(head));
    base64DecodeSlice(head, 0, head.length, out, 0, null);
    return out;
}

/** Strict base64 decoding (as @scure/base), yielding between slices. */
export async function base64ToBytesAsync(b64: string): Promise<Uint8Array> {
    const { bytes, body } = base64Shape(b64);
    const out = new Uint8Array(bytes);
    const native = nativeBase64();
    const breather = new Breather();
    let o = 0;
    for (let start = 0; start < b64.length; start += B64_DECODE_SLICE) {
        const end = Math.min(start + B64_DECODE_SLICE, b64.length);
        checkBase64Chars(b64, start, Math.min(end, body));
        o = base64DecodeSlice(b64, start, end, out, o, native);
        await breather.maybe();
    }
    if (o !== out.length) throw new Error('base64: unexpected decoded length');
    return out;
}

function base64EncodeSlice(bytes: Uint8Array, start: number, end: number, native: NativeBase64 | null): string {
    if (native) {
        const pieces: string[] = [];
        for (let p = start; p < end; p += PIECE) pieces.push(fromCodes(bytes.subarray(p, Math.min(p + PIECE, end))));
        return native.btoa(pieces.join(''));
    }
    const chars: string[] = [];
    let i = start;
    for (; i + 3 <= end; i += 3) {
        const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        chars.push(B64_ALPHABET[v >>> 18] + B64_ALPHABET[(v >>> 12) & 63] + B64_ALPHABET[(v >>> 6) & 63] + B64_ALPHABET[v & 63]);
    }
    if (end - i === 1) {
        const v = bytes[i] << 16;
        chars.push(B64_ALPHABET[v >>> 18] + B64_ALPHABET[(v >>> 12) & 63] + '==');
    } else if (end - i === 2) {
        const v = (bytes[i] << 16) | (bytes[i + 1] << 8);
        chars.push(B64_ALPHABET[v >>> 18] + B64_ALPHABET[(v >>> 12) & 63] + B64_ALPHABET[(v >>> 6) & 63] + '=');
    }
    return chars.join('');
}

/** Padded standard base64 of `bytes` (as @scure/base), yielding between slices. */
export async function bytesToBase64Async(bytes: Uint8Array): Promise<string> {
    const native = nativeBase64();
    const parts: string[] = [];
    const breather = new Breather();
    for (let start = 0; start < bytes.length; start += B64_ENCODE_SLICE) {
        parts.push(base64EncodeSlice(bytes, start, Math.min(start + B64_ENCODE_SLICE, bytes.length), native));
        await breather.maybe();
    }
    return parts.join('');
}
