// AES-256-GCM for the v3 ciphertexts. Small payloads (note text) use
// @noble/ciphers. Large ones (audio recordings) go to the platform AES-GCM of
// expo-crypto, which runs off the JS thread: in pure JS a one-hour recording
// blocked the UI for tens of seconds. GCM is deterministic for a given key,
// nonce and plaintext, so both produce the same bytes, one GCM ciphertext over
// the whole buffer exactly as before. The native path is checked against noble
// once per launch and any native failure falls back to noble.
import * as Crypto from 'expo-crypto';
import { gcm } from '@noble/ciphers/aes';

/**
 * Below this the bridge round trip costs more than noble. In Hermes noble takes
 * about 0.5 ms a kilobyte on a desktop, several times that on a phone: a note of
 * 30 thousand letters held the screen for a quarter of a second at every save.
 */
export const NATIVE_GCM_MIN_BYTES = 8 * 1024;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;

type NativeAes = {
    AESEncryptionKey: { import(bytes: Uint8Array): Promise<unknown> };
    AESSealedData: { fromCombined(combined: Uint8Array, config: { ivLength: number; tagLength: 16 }): unknown };
    aesEncryptAsync(plaintext: Uint8Array, key: unknown, options: { nonce: { bytes: Uint8Array } }): Promise<{ combined(): Promise<Uint8Array> }>;
    aesDecryptAsync(sealed: unknown, key: unknown): Promise<Uint8Array>;
};

const nativeModule = (): NativeAes | null => {
    try {
        const candidate = Crypto as unknown as Partial<NativeAes>;
        if (typeof candidate.aesEncryptAsync === 'function'
            && typeof candidate.aesDecryptAsync === 'function'
            && candidate.AESEncryptionKey && candidate.AESSealedData) {
            return candidate as NativeAes;
        }
    } catch {
        // Native module missing: noble only.
    }
    return null;
};

/** Combined layout of expo-crypto sealed data: nonce || ciphertext || tag. */
async function nativeEncrypt(aes: NativeAes, key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
    const sealed = await aes.aesEncryptAsync(plaintext, await aes.AESEncryptionKey.import(key), { nonce: { bytes: nonce } });
    const combined = await sealed.combined();
    if (combined.length !== NONCE_SIZE + plaintext.length + TAG_SIZE) throw new Error('aes/gcm: unexpected native output');
    for (let i = 0; i < NONCE_SIZE; i++) {
        if (combined[i] !== nonce[i]) throw new Error('aes/gcm: native nonce mismatch');
    }
    return combined.subarray(NONCE_SIZE);
}

async function nativeDecrypt(aes: NativeAes, key: Uint8Array, combined: Uint8Array): Promise<Uint8Array> {
    const sealed = aes.AESSealedData.fromCombined(combined, { ivLength: NONCE_SIZE, tagLength: TAG_SIZE });
    const plain = await aes.aesDecryptAsync(sealed, await aes.AESEncryptionKey.import(key));
    if (plain.length !== combined.length - NONCE_SIZE - TAG_SIZE) throw new Error('aes/gcm: unexpected native output');
    return plain;
}

let nativeReady: Promise<NativeAes | null> | null = null;

/** The platform implementation, once it has matched noble on a random vector. */
const verifiedNative = (): Promise<NativeAes | null> => {
    if (!nativeReady) {
        nativeReady = (async () => {
            const aes = nativeModule();
            if (!aes) return null;
            try {
                const [key, nonce, plain] = await Promise.all([
                    Crypto.getRandomBytesAsync(32), Crypto.getRandomBytesAsync(NONCE_SIZE), Crypto.getRandomBytesAsync(1000),
                ]);
                const expected = gcm(key, nonce).encrypt(plain);
                const actual = await nativeEncrypt(aes, key, nonce, plain);
                if (actual.length !== expected.length || actual.some((byte, i) => byte !== expected[i])) return null;
                const combined = new Uint8Array(NONCE_SIZE + expected.length);
                combined.set(nonce);
                combined.set(expected, NONCE_SIZE);
                const back = await nativeDecrypt(aes, key, combined);
                return back.length === plain.length && back.every((byte, i) => byte === plain[i]) ? aes : null;
            } catch (error) {
                console.warn('[aesGcm] Native AES-GCM unavailable, using JS:', error);
                return null;
            }
        })();
    }
    return nativeReady;
};

/** ciphertext || tag, as @noble/ciphers gcm(key, nonce).encrypt(plaintext) returns it. */
export async function gcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
    if (plaintext.length >= NATIVE_GCM_MIN_BYTES && nonce.length === NONCE_SIZE) {
        const aes = await verifiedNative();
        if (aes) {
            try {
                return await nativeEncrypt(aes, key, nonce, plaintext);
            } catch (error) {
                console.warn('[aesGcm] Native encrypt failed, using JS:', error);
            }
        }
    }
    return gcm(key, nonce).encrypt(plaintext);
}

/**
 * Decrypts `combined` = nonce (12 bytes) || ciphertext || tag. Passing the
 * nonce in front lets the native side take the buffer without another copy.
 */
export async function gcmDecryptCombined(key: Uint8Array, combined: Uint8Array): Promise<Uint8Array> {
    if (combined.length - NONCE_SIZE >= NATIVE_GCM_MIN_BYTES) {
        const aes = await verifiedNative();
        if (aes) {
            try {
                return await nativeDecrypt(aes, key, combined);
            } catch {
                // Wrong key, damaged file or native trouble: noble gives the
                // authoritative result and the usual "invalid ghash tag" error.
            }
        }
    }
    // byteOffset 12 keeps the ciphertext 4-byte aligned: noble does not copy it.
    return gcm(key, combined.subarray(0, NONCE_SIZE)).decrypt(combined.subarray(NONCE_SIZE));
}

/** For tests: forget the native self-check result. */
export const resetNativeGcmForTests = () => {
    nativeReady = null;
};
