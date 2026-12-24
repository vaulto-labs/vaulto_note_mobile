package com.vaultonotemobile;

import android.util.Base64;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The notes export ZIP written natively (ZipWriter), off the JS and UI threads:
 * entries are [{path, kind: "text" | "base64" | "file", data, store}], where a
 * "file" entry is copied from a file (a decrypted recording in the app cache)
 * a piece at a time. Without this module (iOS, old dev builds) the JS side
 * builds the archive with JSZip, for recordings small enough for that.
 *
 * Errors: BAD_ENTRY (an unsafe or duplicate name), FAILED (I/O, a missing file).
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
        } catch (Exception error) {
            promise.reject("BAD_ENTRY", error.getMessage(), error);
            return;
        }
        executor.execute(() -> {
            try {
                promise.resolve((double) ZipWriter.write(file(dst), list));
            } catch (IllegalArgumentException error) {
                promise.reject("BAD_ENTRY", error.getMessage(), error);
            } catch (OutOfMemoryError error) {
                promise.reject("FAILED", "Out of memory", error);
            } catch (Exception error) {
                promise.reject("FAILED", error.getMessage(), error);
            }
        });
    }
}
