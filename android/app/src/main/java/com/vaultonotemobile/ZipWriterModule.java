package com.vaultonotemobile;

import android.util.Base64;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.WritableMap;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The notes export ZIP written natively (ZipWriter), off the JS and UI threads:
 * entries are [{path, kind: "text" | "base64" | "file" | "encryptedAudio", data, store}],
 * where a "file" entry is copied from a file a piece at a time and an
 * "encryptedAudio" one ({key, size, crc} from checkEncryptedAudio) is a stored
 * recording decrypted straight into the archive. Without this module (iOS, old
 * dev builds) the JS side builds the archive with JSZip, for recordings small
 * enough for that.
 *
 * Errors: BAD_ENTRY (an unsafe or duplicate name), NO_SPACE (the disk is full;
 * the unfinished archive is deleted), UNSUPPORTED (a recording format only the
 * JS side reads), BAD_TAG (a wrong key or a damaged recording), FAILED (I/O, a
 * missing file, a recording changed while archived).
 */
public class ZipWriterModule extends ReactContextBaseJavaModule {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    public ZipWriterModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return "VaultoZipWriter";
    }

    private static File file(String uri) {
        // As expo-file-system reads a file:// URI (decoded path); a bare path as it is.
        String path = uri.startsWith("file://") ? android.net.Uri.parse(uri).getPath() : uri;
        if (path == null) throw new IllegalArgumentException("Not a file: " + uri);
        return new File(path);
    }

    private static void reject(Promise promise, Throwable error) {
        if (ZipWriter.isNoSpace(error)) promise.reject("NO_SPACE", "No space left on device", error);
        else if (error instanceof AudioFileGcm.UnsupportedFormatException) promise.reject("UNSUPPORTED", error.getMessage(), error);
        else if (error instanceof AudioFileGcm.BadTagException) promise.reject("BAD_TAG", "Invalid ciphertext", error);
        else if (error instanceof IllegalArgumentException) promise.reject("BAD_ENTRY", error.getMessage(), error);
        else if (error instanceof OutOfMemoryError) promise.reject("FAILED", "Out of memory", error);
        else promise.reject("FAILED", error.getMessage(), error);
    }

    private static List<ZipWriter.Entry> entries(ReadableArray array) {
        List<ZipWriter.Entry> out = new ArrayList<>(array.size());
        for (int i = 0; i < array.size(); i++) {
            ReadableMap map = array.getMap(i);
            if (map == null) throw new IllegalArgumentException("Bad entry " + i);
            String path = map.getString("path");
            String kind = map.getString("kind");
            String data = map.getString("data");
            boolean store = map.hasKey("store") && map.getBoolean("store");
            if (path == null || kind == null || data == null) throw new IllegalArgumentException("Bad entry " + i);
            switch (kind) {
                case "text": out.add(ZipWriter.Entry.text(path, data)); break;
                case "base64": out.add(ZipWriter.Entry.bytes(path, Base64.decode(data, Base64.DEFAULT), store)); break;
                case "file": out.add(ZipWriter.Entry.file(path, file(data), store)); break;
                case "encryptedAudio": {
                    String keyHex = map.hasKey("key") ? map.getString("key") : null;
                    if (keyHex == null || !map.hasKey("size") || !map.hasKey("crc")) throw new IllegalArgumentException("Bad entry " + i);
                    out.add(ZipWriter.Entry.encryptedAudio(path, file(data), AudioFileGcm.keyFromHex(keyHex), (long) map.getDouble("size"), (long) map.getDouble("crc")));
                    break;
                }
                default: throw new IllegalArgumentException("Bad entry kind: " + kind);
            }
        }
        return out;
    }

    /** Writes the archive to dst (a file:// URI or path); resolves with its size in bytes. */
    @ReactMethod
    public void writeZip(String dst, ReadableArray array, Promise promise) {
        final List<ZipWriter.Entry> list;
        try {
            // Read on the calling thread: the bridge array is not ours after this call.
            list = entries(array);
        } catch (OutOfMemoryError error) {
            promise.reject("FAILED", "Out of memory", error);
            return;
        } catch (Exception error) {
            promise.reject("BAD_ENTRY", error.getMessage(), error);
            return;
        }
        executor.execute(() -> {
            try {
                promise.resolve((double) ZipWriter.write(file(dst), list));
            } catch (Throwable error) {
                reject(promise, error);
            } finally {
                for (ZipWriter.Entry entry : list) if (entry.key != null) Arrays.fill(entry.key, (byte) 0);
            }
        });
    }

    /**
     * A stored recording (the phone's format) decrypted without being written
     * anywhere: its tag checked, and {head, size, crc} for its "encryptedAudio"
     * entry. Rejects BAD_TAG for a damaged one, UNSUPPORTED for a format the JS side reads.
     */
    @ReactMethod
    public void checkEncryptedAudio(String src, String keyHex, Promise promise) {
        executor.execute(() -> {
            byte[] key = null;
            try {
                key = AudioFileGcm.keyFromHex(keyHex);
                ZipWriter.Checked checked = ZipWriter.checkEncrypted(file(src), key);
                WritableMap map = Arguments.createMap();
                map.putString("head", checked.audio.head);
                map.putDouble("size", (double) checked.audio.size);
                map.putDouble("crc", (double) checked.crc);
                promise.resolve(map);
            } catch (Throwable error) {
                reject(promise, error);
            } finally {
                if (key != null) Arrays.fill(key, (byte) 0);
            }
        });
    }
}
