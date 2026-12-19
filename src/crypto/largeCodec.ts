// Text codecs for large ciphertexts. Audio recordings are stored as
// `v3d.<nonce hex>.<ciphertext hex>` text, so a long recording means tens of
// megabytes of hex. The byte-at-a-time string concatenation used before froze
// the JS thread for seconds; these helpers build strings from joined pieces,
// parse hex in 8-char groups and, in the async variants, give the event loop a
// turn every few dozen ms.
// Output is byte-for-byte identical to @noble/hashes bytesToHex/hexToBytes and
// to UTF-8 decoding: the storage format does not change.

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

/** Lets other JS (touches, timers, renders) run when the budget is spent. */
class Breather {
    private last = Date.now();
    async maybe(): Promise<void> {
        if (Date.now() - this.last < BUDGET_MS) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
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
