import * as Crypto from 'expo-crypto';
import { utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { gcm } from '@noble/ciphers/aes';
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

export const isMasterCiphertext = (ciphertext: string): boolean => {
    // Explicitly exclude device-encrypted notes which are NOT master-encrypted
    if (isDeviceCiphertext(ciphertext)) return false;
    
    return (
        ciphertext.startsWith(V3_MASTER_PREFIX) || 
        ciphertext.startsWith(V3_COMPAT_PREFIX) ||
        ciphertext.startsWith(V2_MASTER_PREFIX) || 
        ciphertext.startsWith(V2_COMPAT_PREFIX)
    );
};

export const isDeviceCiphertext = (ciphertext: string): boolean => {
    return ciphertext.startsWith(V3_DEVICE_PREFIX) || ciphertext.startsWith(V2_DEVICE_PREFIX);
};

export const isV3Ciphertext = (ciphertext: string): boolean => {
    return ciphertext.startsWith(V3_MASTER_PREFIX) || ciphertext.startsWith(V3_DEVICE_PREFIX) || ciphertext.startsWith(V3_COMPAT_PREFIX);
};

export const isV2Ciphertext = (ciphertext: string): boolean => {
    return ciphertext.startsWith(V2_MASTER_PREFIX) || ciphertext.startsWith(V2_DEVICE_PREFIX) || ciphertext.startsWith(V2_COMPAT_PREFIX);
};

export async function encrypt(plaintext: string): Promise<string> {
    if (!plaintext) return '';
    try {
        if (cryptoMode === 'e2ee') {
            if (!hasMasterKey()) {
                // If locked, we fall back to device encryption for safety, 
                // OR we could throw. But for local DB, device encryption is better than plaintext.
                const deviceKey = await getOrCreateDeviceKey();
                return await encryptWithKey(plaintext, deviceKey, V3_DEVICE_PREFIX);
            }
            const masterKey = getMasterKey();
            if (!masterKey) throw new Error('Master key missing');
            return await encryptWithKey(plaintext, masterKey, V3_MASTER_PREFIX);
        }

        // Default: Device-local encryption
        const deviceKey = await getOrCreateDeviceKey();
        return await encryptWithKey(plaintext, deviceKey, V3_DEVICE_PREFIX);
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
        if (ciphertext.startsWith(V3_MASTER_PREFIX) || ciphertext.startsWith(V3_COMPAT_PREFIX)) {
            const masterKey = getMasterKey();
            if (!masterKey) throw new Error('E2EE locked');
            const prefix = ciphertext.startsWith(V3_MASTER_PREFIX) ? V3_MASTER_PREFIX : V3_COMPAT_PREFIX;
            return await decryptWithKey(ciphertext, masterKey, prefix);
        }
        
        if (ciphertext.startsWith(V2_MASTER_PREFIX) || ciphertext.startsWith(V2_COMPAT_PREFIX)) {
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

/**
 * Decrypts a downloaded audio payload (base64 of the stored bytes) back to the
 * base64 of the plain m4a. Payloads without the VAE1 magic are plaintext audio
 * from a non-encrypted account and pass through unchanged. Invalid base64,
 * a locked vault and a wrong key reject as the synchronous version threw.
 */
export async function decryptAudioBase64FromSync(payloadBase64: string): Promise<string> {
    // Only the header is decoded before we know this is a VAE1 payload; a
    // plaintext one is still checked in full, as decoding it used to do.
    if (base64ShapeByteLength(payloadBase64) < AUDIO_MIN_BYTES
        || !hasAudioMagic(base64HeadToBytes(payloadBase64, AUDIO_HEAD_CHARS))) {
        await checkBase64Async(payloadBase64);
        return payloadBase64;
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
                !ciphertext.startsWith(V3_MASTER_PREFIX) &&
                !ciphertext.startsWith(V3_COMPAT_PREFIX) &&
                !ciphertext.startsWith(V2_MASTER_PREFIX) &&
                !ciphertext.startsWith(V2_COMPAT_PREFIX) &&
                !ciphertext.startsWith(V3_DEVICE_PREFIX) &&
                !ciphertext.startsWith(V2_DEVICE_PREFIX)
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
