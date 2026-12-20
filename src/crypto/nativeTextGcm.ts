import { NativeModules, Platform } from 'react-native';
import { bytesToHex } from '@noble/hashes/utils';
import { setNativeTextDecrypt } from './encryption';

/**
 * Hands encryption.ts the native batch decryption of note texts (Android
 * `VaultoTextCrypto`, TextCryptoModule.kt). Imported once at startup, bare
 * (it must run before the first read of the notes); without the module (iOS
 * for now, old dev builds) every text is decrypted in JS as before.
 */
const textModule = NativeModules.VaultoTextCrypto as
    | { decryptAll: (keyHex: string, texts: string[]) => Promise<(string | null)[]> }
    | undefined;

if (Platform.OS === 'android' && textModule?.decryptAll) {
    setNativeTextDecrypt((key, texts) => textModule.decryptAll(bytesToHex(key), texts));
}
