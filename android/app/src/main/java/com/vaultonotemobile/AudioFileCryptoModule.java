package com.vaultonotemobile;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Audio files encrypted and decrypted from file to file (AudioFileGcm), off the
 * JS and UI threads, without the whole recording in memory. The formats are
 * those of the JS side; the JS side checks this module against its own code once
 * per launch (src/crypto/nativeAudioFile.ts) and reads files itself when the
 * module is missing, disagrees or answers UNSUPPORTED.
 *
 * Errors: UNSUPPORTED (a format only the JS side reads), BAD_TAG (a wrong key or
 * a damaged file), FAILED (anything else, I/O).
 */
public class AudioFileCryptoModule extends ReactContextBaseJavaModule {
    private final ExecutorService executor = Executors.newFixedThreadPool(2);

    public AudioFileCryptoModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return "VaultoAudioFileCrypto";
    }

    private interface Op {
        AudioFileGcm.Result run() throws Exception;
    }

    private static File file(String uri) {
        // As expo-file-system reads a file:// URI (decoded path); a bare path as it is.
        String path = uri.startsWith("file://") ? android.net.Uri.parse(uri).getPath() : uri;
        if (path == null) throw new IllegalArgumentException("Not a file: " + uri);
        return new File(path);
    }

    private static byte[] optionalKey(String keyHex) {
        return keyHex == null || keyHex.isEmpty() ? null : AudioFileGcm.keyFromHex(keyHex);
    }

    private void submit(Promise promise, Op op) {
        executor.execute(() -> {
            try {
                AudioFileGcm.Result result = op.run();
                WritableMap map = Arguments.createMap();
                map.putString("sha256", result.sha256);
                map.putDouble("size", (double) result.size);
                map.putString("head", result.head);
                promise.resolve(map);
            } catch (AudioFileGcm.UnsupportedFormatException error) {
                promise.reject("UNSUPPORTED", error.getMessage(), error);
            } catch (AudioFileGcm.BadTagException error) {
                promise.reject("BAD_TAG", "Invalid ciphertext", error);
            } catch (AudioFileGcm.NotEncryptedException error) {
                promise.reject("NOT_E2EE", error.getMessage(), error);
            } catch (OutOfMemoryError error) {
                promise.reject("FAILED", "Out of memory", error);
            } catch (Exception error) {
                promise.reject("FAILED", error.getMessage(), error);
            }
        });
    }

    /** Plain audio -> the phone's encrypted format. */
    @ReactMethod
    public void encryptFile(String src, String dst, String keyHex, String prefix, Promise promise) {
        submit(promise, () -> AudioFileGcm.encryptFile(file(src), file(dst), AudioFileGcm.keyFromHex(keyHex), prefix));
    }

    /** The phone's format -> plain audio. */
    @ReactMethod
    public void decryptFile(String src, String dst, String keyHex, Promise promise) {
        submit(promise, () -> AudioFileGcm.decryptFile(file(src), file(dst), AudioFileGcm.keyFromHex(keyHex)));
    }

    /** The phone's format -> upload bytes: VAE1 with masterKeyHex, plain audio with "". */
    @ReactMethod
    public void toUpload(String src, String dst, String localKeyHex, String masterKeyHex, Promise promise) {
        submit(promise, () -> AudioFileGcm.toUpload(file(src), file(dst), AudioFileGcm.keyFromHex(localKeyHex), optionalKey(masterKeyHex)));
    }

    /** Downloaded bytes -> the phone's format: VAE1 with masterKeyHex, the bytes as they are with "". */
    @ReactMethod
    public void fromDownload(String src, String dst, String masterKeyHex, String localKeyHex, String prefix, Promise promise) {
        submit(promise, () -> AudioFileGcm.fromDownload(file(src), file(dst), optionalKey(masterKeyHex), AudioFileGcm.keyFromHex(localKeyHex), prefix));
    }

    /** The phone's format, from one key to another (in place when src equals dst). */
    @ReactMethod
    public void reencryptFile(String src, String dst, String oldKeyHex, String newKeyHex, String prefix, Promise promise) {
        submit(promise, () -> AudioFileGcm.reencryptFile(file(src), file(dst), AudioFileGcm.keyFromHex(oldKeyHex), AudioFileGcm.keyFromHex(newKeyHex), prefix));
    }
}
