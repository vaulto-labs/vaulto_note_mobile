import * as Crypto from 'expo-crypto';
import { utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { ctr, gcm } from '@noble/ciphers/aes';
import { gcmDecryptCombined, gcmEncrypt } from './aesGcm';
import {
    base64HeadToBytes,
    base64ShapeByteLength,
    base64ToBytesAsync,
    bytesToBase64Async,
    bytesToHex,
    bytesToHexAsync,
    bytesToUtf8Async,
    checkBase64Async,
    hexIntoAsync,
    hexRangeByteLength,
    hexToBytes,
    utf8ToBytes as encodeUtf8,
} from './largeCodec';
import { getMasterKey, hasMasterKey } from './e2ee';
import { storage, CryptoMode } from '../utils/storage';

export const V3_MASTER_PREFIX = 'v3m.';
export const V3_DEVICE_PREFIX = 'v3d.';
export const V3_COMPAT_PREFIX = 'v3.';

export const V2_MASTER_PREFIX = 'v2m.';
export const V2_DEVICE_PREFIX = 'v2d.';
export const V2_COMPAT_PREFIX = 'v2.';

let cryptoMode: CryptoMode = 'local';
let cachedDeviceKey: Uint8Array | null = null;
let deviceKeyPromise: Promise<Uint8Array> | null = null;

export const setCryptoMode = (mode: CryptoMode) => {
    cryptoMode = mode;
};

export const getCryptoMode = () => cryptoMode;

/** The key store can report a write a full disk did not take: read back what everything will depend on. */
const assertDeviceKeyStored = async (key: Uint8Array): Promise<void> => {
    if (await storage.getDeviceKey() !== bytesToHex(key)) throw new Error('The device key could not be stored');
};

/**
 * Before the master key is given up for it: the device key in use is really in
 * the key store, not only in memory. Stored again if it is missing; throws if
 * that fails, and then nothing may be moved to it.
 */
export async function ensureDeviceKeyStored(): Promise<void> {
    const key = await getOrCreateDeviceKey();
    if (await storage.getDeviceKey() === null) await storage.setDeviceKey(bytesToHex(key));
    await assertDeviceKeyStored(key);
}

const getOrCreateDeviceKey = async (): Promise<Uint8Array> => {
    if (cachedDeviceKey) return cachedDeviceKey;
    // Concurrent first saves must share one key. Otherwise each save can use a
    // different key, while only the last one survives the next app launch.
    if (!deviceKeyPromise) {
        deviceKeyPromise = (async () => {
            const existing = await storage.getDeviceKey();
            if (existing) return hexToBytes(existing);
            const randomKey = await Crypto.getRandomBytesAsync(32);
            await storage.setDeviceKey(bytesToHex(randomKey));
            await assertDeviceKeyStored(randomKey);
            return randomKey;
        })();
    }
    try {
        cachedDeviceKey = await deviceKeyPromise;
        return cachedDeviceKey;
    } finally {
        deviceKeyPromise = null;
    }
};

// Format: `${prefix}${hex(nonce)}.${hex(ciphertext || tag)}`. Audio recordings
// (base64 text) are tens of megabytes here, so the codecs avoid full-size copies
// and yield to the event loop; the bytes written are unchanged.
const encryptWithKey = async (plaintext: string, key: Uint8Array, prefix: string): Promise<string> => {
    const isV3 = prefix.startsWith('v3');
    const nonceSize = isV3 ? 12 : 24;
    const nonce = await Crypto.getRandomBytesAsync(nonceSize);

    let data: Uint8Array | null = encodeUtf8(plaintext);
    let encrypted: Uint8Array;
    if (isV3) {
        encrypted = await gcmEncrypt(key, nonce, data);
    } else {
        const cipher = xchacha20poly1305(key, nonce);
        encrypted = cipher.encrypt(data);
    }
    data = null; // let the plaintext copy go before the hex string is built

    return bytesToHexAsync(encrypted, `${prefix}${bytesToHex(nonce)}.`);
};

const decryptWithKey = async (ciphertext: string, key: Uint8Array, prefix: string): Promise<string> => {
    const isV3 = prefix.startsWith('v3');
    // Same parts as `payload.split('.')` took: nonce, data, anything after a
    // further dot ignored. Offsets instead of substrings: no copy of the payload.
    const nonceStart = prefix.length;
    const nonceEnd = ciphertext.indexOf('.', nonceStart);
    const dataStart = nonceEnd + 1;
    const nextDot = nonceEnd < 0 ? -1 : ciphertext.indexOf('.', dataStart);
    const dataEnd = nextDot < 0 ? ciphertext.length : nextDot;
    if (nonceEnd <= nonceStart || dataEnd <= dataStart) {
        throw new Error('Invalid ciphertext format');
    }
    const nonce = hexToBytes(ciphertext, nonceStart, nonceEnd);
    const dataLength = hexRangeByteLength(ciphertext, dataStart, dataEnd);

    let decrypted: Uint8Array | null;
    if (isV3 && nonce.length === 12) {
        const combined = new Uint8Array(nonce.length + dataLength);
        combined.set(nonce);
        await hexIntoAsync(ciphertext, dataStart, dataEnd, combined, nonce.length);
        decrypted = await gcmDecryptCombined(key, combined);
    } else {
        const data = new Uint8Array(dataLength);
        await hexIntoAsync(ciphertext, dataStart, dataEnd, data);
        decrypted = isV3 ? gcm(key, nonce).decrypt(data) : xchacha20poly1305(key, nonce).decrypt(data);
    }

    if (!decrypted) {
        throw new Error('Invalid ciphertext');
    }
    return bytesToUtf8Async(decrypted);
};

/**
 * The oldest format, `v3.`/`v2.` + nonce hex + `.` + data hex. People start notes
 * that way too ("v2.0 plan"), so the prefix counts only with the nonce behind it:
 * such a note was taken for a locked one, on this phone and on the server.
 */
const COMPAT_CIPHERTEXT = /^v([23])\.[0-9a-f]{24,}\./i;
const compatVersion = (ciphertext: string): '2' | '3' | null => (
    (COMPAT_CIPHERTEXT.exec(ciphertext)?.[1] as '2' | '3' | undefined) ?? null
);
const isV3Master = (text: string): boolean => text.startsWith(V3_MASTER_PREFIX) || compatVersion(text) === '3';
const isV2Master = (text: string): boolean => text.startsWith(V2_MASTER_PREFIX) || compatVersion(text) === '2';

export const isMasterCiphertext = (ciphertext: string): boolean => isV3Master(ciphertext) || isV2Master(ciphertext);

export const isDeviceCiphertext = (ciphertext: string): boolean => {
    return ciphertext.startsWith(V3_DEVICE_PREFIX) || ciphertext.startsWith(V2_DEVICE_PREFIX);
};

/**
 * The same for the first bytes of a stored recording, which end before the nonce
 * does. The prefix is enough there: an unencrypted recording is binary or base64
 * and never starts with "v3.".
 */
export const isMasterStoredHead = (head: string): boolean => (
    [V3_MASTER_PREFIX, V3_COMPAT_PREFIX, V2_MASTER_PREFIX, V2_COMPAT_PREFIX].some((prefix) => head.startsWith(prefix))
);
export const isV3StoredHead = (head: string): boolean => (
    [V3_MASTER_PREFIX, V3_DEVICE_PREFIX, V3_COMPAT_PREFIX].some((prefix) => head.startsWith(prefix))
);

/**
 * The key and prefix encrypt() uses now. Audio files are encrypted natively
 * (nativeAudioFile.ts) into the same text encrypt() would write.
 */
export async function currentEncryptionKey(): Promise<{ key: Uint8Array; prefix: string }> {
    if (cryptoMode === 'e2ee' && hasMasterKey()) {
        const masterKey = getMasterKey();
        if (!masterKey) throw new Error('Master key missing');
        return { key: masterKey, prefix: V3_MASTER_PREFIX };
    }
    // Local mode, or E2EE locked: device encryption is better than plaintext.
    return { key: await getOrCreateDeviceKey(), prefix: V3_DEVICE_PREFIX };
}

/**
 * The AES-GCM key decrypt() uses for a ciphertext that starts with `head`;
 * null for what only the JS code reads (v2, plaintext). Throws 'E2EE locked'
 * as decrypt() does.
 */
export async function v3DecryptionKey(head: string): Promise<Uint8Array | null> {
    if (head.startsWith(V3_MASTER_PREFIX) || head.startsWith(V3_COMPAT_PREFIX)) {
        const masterKey = getMasterKey();
        if (!masterKey) throw new Error('E2EE locked');
        return masterKey;
    }
    if (head.startsWith(V3_DEVICE_PREFIX)) return getOrCreateDeviceKey();
    return null;
}

/**
 * Bytes of the audio a stored v3 file holds (`prefix + hex(nonce) + '.' +
 * hex(GCM(base64 of the audio))`, what encrypt() writes for a recording),
 * from the file's length and two reads of a few bytes, never the whole file:
 * the base64 text is as long as the ciphertext, and only its last two
 * characters (padding or not) are decrypted, with the AES-CTR keystream GCM
 * uses for them (counter block 2 + their block). Exact, unlike the length
 * alone (base64 padding hides up to 2 bytes). There is no tag check: this
 * measures the file, it does not vouch for it. null for another format;
 * a v3m file while E2EE is locked rejects with 'E2EE locked'.
 */
export async function v3StoredAudioBytes(
    storedBytes: number,
    readAscii: (position: number, length: number) => Promise<string>,
): Promise<number | null> {
    if (!Number.isFinite(storedBytes)) return null;
    const head = await readAscii(0, V3_MASTER_PREFIX.length + 25);
    const prefix = [V3_MASTER_PREFIX, V3_DEVICE_PREFIX, V3_COMPAT_PREFIX].find((p) => head.startsWith(p));
    if (!prefix) return null;
    const nonceHex = head.slice(prefix.length, prefix.length + 24);
    if (head[prefix.length + 24] !== '.' || !/^[0-9a-f]{24}$/i.test(nonceHex)) return null;
    const dataStart = prefix.length + 25;
    const hexChars = storedBytes - dataStart;
    if (hexChars % 2 !== 0) return null;
    const textLength = hexChars / 2 - 16; // ciphertext bytes: base64 characters
    if (textLength <= 0 || textLength % 4 !== 0) return null;
    const key = await v3DecryptionKey(prefix);
    if (!key) return null;
    const offset = textLength - 2;
    const tailHex = await readAscii(dataStart + offset * 2, 4);
    if (!/^[0-9a-f]{4}$/i.test(tailHex)) return null;
    const counter = new Uint8Array(16);
    counter.set(hexToBytes(nonceHex));
    new DataView(counter.buffer).setUint32(12, 2 + Math.floor(offset / 16));
    const within = offset % 16;
    const input = new Uint8Array(within + 2);
    input.set(hexToBytes(tailHex), within);
    const tail = ctr(key, counter).decrypt(input).subarray(within);
    const EQUALS = 0x3d;
    const padding = tail[1] === EQUALS ? (tail[0] === EQUALS ? 2 : 1) : 0;
    return (textLength / 4) * 3 - padding;
}

export async function encrypt(plaintext: string): Promise<string> {
    if (!plaintext) return '';
    try {
        const { key, prefix } = await currentEncryptionKey();
        return await encryptWithKey(plaintext, key, prefix);
    } catch (error) {
        console.error('[encrypt] Encryption failed:', error);
        throw error;
    }
}

/** Local-only metadata must survive sync-key changes without ever being plaintext. */
export async function encryptForDevice(plaintext: string): Promise<string> {
    if (!plaintext) return '';
    return encryptWithKey(plaintext, await getOrCreateDeviceKey(), V3_DEVICE_PREFIX);
}

/** The device key and prefix, whatever the mode: encryptForDevice() for a stored file. */
export async function deviceEncryptionKey(): Promise<{ key: Uint8Array; prefix: string }> {
    return { key: await getOrCreateDeviceKey(), prefix: V3_DEVICE_PREFIX };
}

/** A ciphertext that is damaged or belongs to another key: trying again cannot help. */
export class UnreadableCiphertextError extends Error {
    constructor() {
        super('Invalid ciphertext');
        this.name = 'UnreadableCiphertextError';
    }
}

const DAMAGED_CIPHERTEXT = /invalid ciphertext|invalid (?:ghash )?tag|less than tagLen|hex string expected|empty nonce|nonce must be|encrypted data must be/i;

/** What decrypt() throws for a ciphertext this key will never open, as opposed to a passing failure or a missing key. */
export const isDamagedCiphertextError = (error: unknown): boolean =>
    DAMAGED_CIPHERTEXT.test(error instanceof Error ? error.message : String(error));

/**
 * A text (or a stored file read whole) under the account's master key, encrypted
 * anew with this phone's device key: what must happen to everything before that
 * master key is deleted. The key is passed in, so neither the crypto mode nor
 * the key open at the moment matters. UnreadableCiphertextError when this key
 * will never open it; any other error is passing and may be tried again.
 */
export async function masterTextToDevice(ciphertext: string, masterKey: Uint8Array): Promise<string> {
    const prefix = [V3_MASTER_PREFIX, V3_COMPAT_PREFIX, V2_MASTER_PREFIX, V2_COMPAT_PREFIX]
        .find((candidate) => ciphertext.startsWith(candidate));
    if (!prefix) throw new Error('Not a master key ciphertext');
    let plaintext: string;
    try {
        plaintext = await decryptWithKey(ciphertext, masterKey, prefix);
    } catch (error) {
        if (isDamagedCiphertextError(error)) {
            throw new UnreadableCiphertextError();
        }
        throw error;
    }
    return encryptForDevice(plaintext);
}

export async function encryptForSync(plaintext: string): Promise<string> {
    if (!plaintext) return '';
    if (cryptoMode === 'local') {
        return plaintext;
    }
    if (!hasMasterKey()) {
        throw new Error('E2EE locked');
    }
    const masterKey = getMasterKey();
    if (!masterKey) {
        throw new Error('Master key missing');
    }
    return await encryptWithKey(plaintext, masterKey, V3_MASTER_PREFIX);
}

export async function decrypt(ciphertext: string): Promise<string> {
    if (!ciphertext) return '';
    try {
        if (isV3Master(ciphertext)) {
            const masterKey = getMasterKey();
            if (!masterKey) throw new Error('E2EE locked');
            const prefix = ciphertext.startsWith(V3_MASTER_PREFIX) ? V3_MASTER_PREFIX : V3_COMPAT_PREFIX;
            return await decryptWithKey(ciphertext, masterKey, prefix);
        }
        
        if (isV2Master(ciphertext)) {
            const masterKey = getMasterKey();
            if (!masterKey) throw new Error('E2EE locked');
            const prefix = ciphertext.startsWith(V2_MASTER_PREFIX) ? V2_MASTER_PREFIX : V2_COMPAT_PREFIX;
            return await decryptWithKey(ciphertext, masterKey, prefix);
        }

        if (ciphertext.startsWith(V3_DEVICE_PREFIX)) {
            const deviceKey = await getOrCreateDeviceKey();
            return await decryptWithKey(ciphertext, deviceKey, V3_DEVICE_PREFIX);
        }

        if (ciphertext.startsWith(V2_DEVICE_PREFIX)) {
            const deviceKey = await getOrCreateDeviceKey();
            return await decryptWithKey(ciphertext, deviceKey, V2_DEVICE_PREFIX);
        }

        // If it doesn't match any known encrypted format, treat as plaintext (legacy).
        return ciphertext;
    } catch (error: any) {
        const message = (error?.message || '').toLowerCase();
        const isExpected = 
            message === 'e2ee locked' || 
            message.includes('invalid tag') || 
            message.includes('ghash tag') ||
            message.includes('invalid ciphertext');

        if (!isExpected) {
            console.error('[decrypt] Decryption failed:', error);
        }
        throw error;
    }
}

// ---------------------------------------------------------------------------
// Batch decryption of note texts (reading the notes list).
//
// Reading the notes decrypted every title, text and version one by one with
// AES-GCM in JS: about 2 s on the JS thread of a slow phone at every launch,
// before the list could appear. On Android a native module (nativeTextGcm.ts,
// TextGcm.java) decrypts the whole list in one call off the JS thread. It is
// only a shortcut: what it does not answer (another format, a locked key, a
// damaged text, anything unusual) goes through decrypt() as before, with the
// same result and the same errors. Checked against the JS implementation once
// per launch and on one text of every batch; any disagreement turns it off.
// ---------------------------------------------------------------------------

/** Plaintexts (null: not answered) of `texts`, all under one 32-byte key. */
export type NativeTextDecrypt = (key: Uint8Array, texts: string[]) => Promise<(string | null)[]>;

let nativeTextDecrypt: NativeTextDecrypt | null = null;
let nativeTextVerified: Promise<boolean> | null = null;

/** Installed by nativeTextGcm.ts at startup (Android); null turns the shortcut off. */
export const setNativeTextDecrypt = (fn: NativeTextDecrypt | null) => {
    nativeTextDecrypt = fn;
    nativeTextVerified = null;
};

/** Texts above this go through decrypt() (large ones already use native AES-GCM there). */
const NATIVE_TEXT_MAX_CHARS = 1024 * 1024;
/** Characters sent per native call: bounds the copies held at once. */
const NATIVE_TEXT_CHUNK_CHARS = 512 * 1024;

const NATIVE_TEXT_SAMPLES = [
    'Hello, world',
    'Привет, мир — заметка №1',
    'emoji 🎙️👩🏽‍💻 and 中文, עברית',
    'line\nbreaks\tand tabs',
    '<p>rich <b>text</b> &amp; "quotes"</p>',
    'x'.repeat(600),
];

const disableNativeText = (reason: unknown) => {
    console.warn('[encryption] Native text decryption off, using JS:', reason);
    nativeTextDecrypt = null;
};

/** Once per launch: the native module must give exactly what decrypt() gives. */
const verifyNativeText = (native: NativeTextDecrypt): Promise<boolean> => {
    if (!nativeTextVerified) {
        nativeTextVerified = (async () => {
            try {
                const key = await Crypto.getRandomBytesAsync(32);
                const texts = await Promise.all(NATIVE_TEXT_SAMPLES.map((sample) => encryptWithKey(sample, key, V3_MASTER_PREFIX)));
                // A damaged text must be left to JS, never answered.
                const last = texts[0].length - 1;
                const damaged = texts[0].slice(0, last) + (texts[0][last] === '0' ? '1' : '0');
                // So must a text with NUL (not every bridge carries it).
                const withNul = await encryptWithKey('a\u0000b', key, V3_MASTER_PREFIX);
                const result = await native(key, [...texts, damaged, withNul]);
                const ok = Array.isArray(result) && result.length === texts.length + 2
                    && NATIVE_TEXT_SAMPLES.every((sample, i) => result[i] === sample)
                    && result[texts.length] === null && result[texts.length + 1] === null;
                if (!ok) disableNativeText('self-check mismatch');
                return ok;
            } catch (error) {
                disableNativeText(error);
                return false;
            }
        })();
    }
    return nativeTextVerified;
};

const decryptGroupNatively = async (
    native: NativeTextDecrypt,
    key: Uint8Array,
    prefixOf: (text: string) => string,
    texts: string[],
    into: Map<string, string>,
): Promise<void> => {
    const chunks: string[][] = [];
    let chunk: string[] = [];
    let chars = 0;
    for (const text of texts) {
        if (chunk.length > 0 && chars + text.length > NATIVE_TEXT_CHUNK_CHARS) {
            chunks.push(chunk);
            chunk = [];
            chars = 0;
        }
        chunk.push(text);
        chars += text.length;
    }
    if (chunk.length > 0) chunks.push(chunk);
    // One chunk at a time: the native side decrypts them one after another
    // anyway, and sent all at once every chunk's copy would be held together.
    const results: (string | null)[][] = [];
    for (const part of chunks) results.push(await native(key, part));
    const found = new Map<string, string>();
    results.forEach((plain, c) => {
        const part = chunks[c];
        if (!Array.isArray(plain) || plain.length !== part.length) throw new Error('native batch: unexpected result');
        plain.forEach((value, i) => {
            if (typeof value === 'string') found.set(part[i], value);
        });
    });
    // The shortest text of the batch checked the JS way (cheap): a
    // disagreement drops the batch and turns the native path off.
    let probe: string | null = null;
    for (const text of found.keys()) {
        if (probe === null || text.length < probe.length) probe = text;
    }
    if (probe !== null) {
        const expected = await decryptWithKey(probe, key, prefixOf(probe));
        if (expected !== found.get(probe)) throw new Error('native batch: spot check mismatch');
    }
    found.forEach((value, text) => into.set(text, value));
};

/**
 * Plaintexts, by ciphertext, of the texts the native batch could decrypt.
 * A text missing from the map is for decrypt() to answer (or reject): the
 * map is a cache in front of it, never a different answer. Empty on iOS,
 * without the module or when it failed its check.
 */
export async function decryptBatch(ciphertexts: Iterable<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const native = nativeTextDecrypt;
    if (!native) return out;
    const masterKey = getMasterKey();
    const master = new Set<string>();
    const device = new Set<string>();
    for (const text of ciphertexts) {
        if (!text || text.length > NATIVE_TEXT_MAX_CHARS) continue;
        if (isV3Master(text)) {
            if (masterKey) master.add(text);
        } else if (text.startsWith(V3_DEVICE_PREFIX)) {
            device.add(text);
        }
    }
    if (master.size === 0 && device.size === 0) return out;
    if (!(await verifyNativeText(native))) return out;
    try {
        if (master.size > 0 && masterKey) {
            await decryptGroupNatively(native, masterKey, (text) => (
                text.startsWith(V3_MASTER_PREFIX) ? V3_MASTER_PREFIX : V3_COMPAT_PREFIX
            ), [...master], out);
        }
        if (device.size > 0) {
            await decryptGroupNatively(native, await getOrCreateDeviceKey(), () => V3_DEVICE_PREFIX, [...device], out);
        }
    } catch (error) {
        disableNativeText(error);
        out.clear();
    }
    return out;
}

/** For tests: forget the native self-check result. */
export const resetNativeTextForTests = () => {
    nativeTextVerified = null;
};

// ---------------------------------------------------------------------------
// Binary audio encryption for sync (E2EE accounts).
//
// Text notes travel as hex-encoded `v3m.` strings; audio blobs are too large
// for hex doubling, so they use a compact binary framing that is uploaded to
// object storage as raw bytes: magic 'VAE1' (4) || nonce (12) || AES-256-GCM
// ciphertext. Base64 is only used at the JS boundary because React Native file
// APIs exchange binary data as base64 strings.
// ---------------------------------------------------------------------------

export const AUDIO_E2EE_MAGIC = 'VAE1';
const AUDIO_MAGIC_BYTES = utf8ToBytes(AUDIO_E2EE_MAGIC);
const AUDIO_NONCE_SIZE = 12;

const hasAudioMagic = (head: Uint8Array): boolean => {
    for (let i = 0; i < AUDIO_MAGIC_BYTES.length; i++) {
        if (head[i] !== AUDIO_MAGIC_BYTES[i]) return false;
    }
    return true;
};

/**
 * Encrypts plaintext audio (base64 of the m4a bytes) with the master key.
 * Long recordings are megabytes of base64: the codecs yield to the event loop
 * and AES-GCM runs natively (aesGcm.ts), the framed bytes are unchanged.
 */
export async function encryptAudioBase64ForSync(plainBase64: string): Promise<string> {
    const masterKey = getMasterKey();
    if (!masterKey) throw new Error('E2EE locked');
    let data: Uint8Array | null = await base64ToBytesAsync(plainBase64);
    const nonce = await Crypto.getRandomBytesAsync(AUDIO_NONCE_SIZE);
    let ciphertext: Uint8Array | null = await gcmEncrypt(masterKey, nonce, data);
    data = null; // let the plaintext copy go before the framed copy is made
    const framed = new Uint8Array(AUDIO_MAGIC_BYTES.length + AUDIO_NONCE_SIZE + ciphertext.length);
    framed.set(AUDIO_MAGIC_BYTES, 0);
    framed.set(nonce, AUDIO_MAGIC_BYTES.length);
    framed.set(ciphertext, AUDIO_MAGIC_BYTES.length + AUDIO_NONCE_SIZE);
    ciphertext = null;
    return bytesToBase64Async(framed);
}

/** Base64 chars holding the first 18 bytes: enough to see the VAE1 magic. */
const AUDIO_HEAD_CHARS = 24;
const AUDIO_MIN_BYTES = AUDIO_MAGIC_BYTES.length + AUDIO_NONCE_SIZE + 16;

/** What decryptAudioBase64FromSync rejects a payload without the VAE1 frame with. */
export const AUDIO_NOT_E2EE_ERROR = 'Audio is not end-to-end encrypted';

/**
 * Decrypts a downloaded E2EE audio payload (base64 of the stored bytes, server
 * enc_scheme 'e2ee') back to the base64 of the plain m4a. Only a VAE1 payload
 * is accepted: this client always uploads E2EE audio framed, so plain audio
 * here is a blob the server (or someone with its storage) put in place of the
 * person's recording, and it is rejected rather than played as theirs. Audio
 * stored without E2EE (enc_scheme 'none', older recordings) is not passed here.
 * Invalid base64, a locked vault and a wrong key reject as before.
 */
export async function decryptAudioBase64FromSync(payloadBase64: string): Promise<string> {
    // Only the header is decoded before we know this is a VAE1 payload.
    if (base64ShapeByteLength(payloadBase64) < AUDIO_MIN_BYTES
        || !hasAudioMagic(base64HeadToBytes(payloadBase64, AUDIO_HEAD_CHARS))) {
        await checkBase64Async(payloadBase64);
        throw new Error(AUDIO_NOT_E2EE_ERROR);
    }
    const raw = await base64ToBytesAsync(payloadBase64);
    // Same order as before: invalid base64 first, then the key, then the tag.
    const masterKey = getMasterKey();
    if (!masterKey) throw new Error('E2EE locked');
    // nonce || ciphertext || tag, as gcmDecryptCombined takes it.
    const plain = await gcmDecryptCombined(masterKey, raw.subarray(AUDIO_MAGIC_BYTES.length));
    if (!plain) throw new Error('Invalid ciphertext');
    return bytesToBase64Async(plain);
}

export async function decryptFromSync(ciphertext: string): Promise<string> {
    if (!ciphertext) return '';
    
    // Always try full decrypt first — it handles all prefixes (v3m, v3d, v2m, v2d)
    // and falls back to returning plaintext for unrecognized formats.
    // This correctly handles the case where mode switched to 'local' but the server
    // still has old E2EE-encrypted data (v3m. prefix).
    try {
        return await decrypt(ciphertext);
    } catch (error: any) {
        // If master key is missing but the ciphertext is E2EE-encrypted,
        // we cannot decrypt it — propagate the error so the caller can skip it.
        if (
            error?.message === 'E2EE locked' ||
            error?.message === 'Master key missing'
        ) {
            // In local mode with no master key, if ciphertext is a known plaintext-looking
            // string (no encryption prefix), return it as-is.
            if (
                !isMasterCiphertext(ciphertext) &&
                !isDeviceCiphertext(ciphertext)
            ) {
                // Looks like plaintext
                return ciphertext;
            }
            throw error;
        }
        // Unsupported format — treat as legacy plaintext
        if (error?.message === 'Unsupported ciphertext format.') {
            return ciphertext;
        }
        throw error;
    }
}
