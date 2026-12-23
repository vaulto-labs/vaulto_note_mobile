import { NativeModules, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import { bytesToHex } from '@noble/hashes/utils';
import { currentEncryptionKey, decrypt, encrypt, v3DecryptionKey } from './encryption';

/**
 * Audio files encrypted and decrypted natively, from file to file (Android
 * `VaultoAudioFileCrypto`, AudioFileGcm.java), in the formats the JS code
 * writes: the phone's `v3m./v3d.` text of the file's base64 and the synced VAE1
 * bytes. In JS a whole recording was read as base64 and encrypted as one string,
 * about five times the file in memory: a 29 MB WAV ran out of memory. Natively a
 * file of any length takes a few hundred kilobytes and none of the JS thread.
 *
 * Checked against the JS code once per launch on a small file (both
 * directions); missing (iOS, old dev builds) or disagreeing, it is not used and
 * the callers fall back to the JS code for files small enough for it
 * (utils/audioSizeLimit).
 */
export type AudioFileResult = {
    /** SHA-256 (hex) of the audio's base64: what digestStringAsync gave for it (sync's audio_sha256). */
    sha256: string;
    size: number;
    /** Base64 of the first 48 bytes: enough for utils/audioFormat. */
    head: string;
};

type NativeModule = {
    encryptFile(src: string, dst: string, keyHex: string, prefix: string): Promise<AudioFileResult>;
    decryptFile(src: string, dst: string, keyHex: string): Promise<AudioFileResult>;
    toUpload(src: string, dst: string, localKeyHex: string, masterKeyHex: string): Promise<AudioFileResult>;
    fromDownload(src: string, dst: string, masterKeyHex: string, localKeyHex: string, prefix: string): Promise<AudioFileResult>;
    reencryptFile(src: string, dst: string, oldKeyHex: string, newKeyHex: string, prefix: string): Promise<AudioFileResult>;
};

const nativeModule = (): NativeModule | null => {
    if (Platform.OS !== 'android') return null;
    const candidate = NativeModules.VaultoAudioFileCrypto as Partial<NativeModule> | undefined;
    return candidate?.encryptFile && candidate.decryptFile && candidate.toUpload && candidate.fromDownload && candidate.reencryptFile
        ? candidate as NativeModule
        : null;
};

/** The native side does not read this file (another format): the JS code may. */
export const isUnsupportedAudioFile = (error: unknown): boolean =>
    (error as { code?: string } | null)?.code === 'UNSUPPORTED';

let checked: Promise<NativeModule | null> | null = null;

const selfCheck = async (native: NativeModule): Promise<boolean> => {
    const dir = FileSystem.cacheDirectory;
    if (!dir) return false;
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const raw = `${dir}afc_check_${stamp}.raw`;
    const enc = `${dir}afc_check_${stamp}.enc`;
    const back = `${dir}afc_check_${stamp}.back`;
    try {
        const plainBase64 = await (async () => {
            const bytes = await Crypto.getRandomBytesAsync(1001);
            let binary = '';
            for (const byte of bytes) binary += String.fromCharCode(byte);
            return btoa(binary);
        })();
        await FileSystem.writeAsStringAsync(raw, plainBase64, { encoding: 'base64' });
        const expectedSha = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, plainBase64);
        // Native -> JS.
        const { key, prefix } = await currentEncryptionKey();
        const sealed = await native.encryptFile(raw, enc, bytesToHex(key), prefix);
        if (sealed.sha256 !== expectedSha || sealed.size !== 1001 || sealed.head !== plainBase64.slice(0, 64)) return false;
        if (await decrypt(await FileSystem.readAsStringAsync(enc, { encoding: 'utf8' })) !== plainBase64) return false;
        // JS -> native.
        const text = await encrypt(plainBase64);
        await FileSystem.writeAsStringAsync(enc, text, { encoding: 'utf8' });
        const keyForText = await v3DecryptionKey(text);
        if (!keyForText) return false;
        const opened = await native.decryptFile(enc, back, bytesToHex(keyForText));
        if (opened.sha256 !== expectedSha) return false;
        return await FileSystem.readAsStringAsync(back, { encoding: 'base64' }) === plainBase64;
    } finally {
        for (const uri of [raw, enc, back]) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    }
};

/** The native module, once it has matched the JS code in this launch; else null. */
export const nativeAudioFiles = (): Promise<NativeModule | null> => {
    if (!checked) {
        checked = (async () => {
            const native = nativeModule();
            if (!native) return null;
            try {
                if (await selfCheck(native)) return native;
                console.warn('[nativeAudioFile] Native audio encryption disagrees with JS; using JS');
                return null;
            } catch (error) {
                // A passing cause (no key yet, a full disk): asked again next time.
                console.warn('[nativeAudioFile] Native audio encryption check failed; using JS for now:', error);
                checked = null;
                return null;
            }
        })();
    }
    return checked;
};

/** The first bytes of a stored file as text (its `v3m.` prefix): no read of the whole file. */
export const readStoredHead = async (uri: string, bytes = 8): Promise<string> => {
    const base64 = await FileSystem.readAsStringAsync(uri, { encoding: 'base64', position: 0, length: bytes });
    return atob(base64);
};

/** Base64 of a file's first bytes (utils/audioFormat sniffs the format from 48). */
export const readPlainHead = (uri: string, bytes = 48): Promise<string> =>
    FileSystem.readAsStringAsync(uri, { encoding: 'base64', position: 0, length: bytes });

export const keyHex = (key: Uint8Array): string => bytesToHex(key);
