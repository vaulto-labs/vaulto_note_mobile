package com.vaultonotemobile;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The text files of an imported ZIP read natively (ZipReader), off the JS and
 * UI threads, with the archive read in place: readTextEntries(uri,
 * {suffixes, maxEntries, maxEntryBytes, maxTotalBytes}) resolves with
 * {entries: [{name, text}], tooLarge, unreadable, truncated}. Without this module (iOS,
 * old dev builds) the JS side reads small archives with JSZip.
 *
 * Errors: FAILED (not a ZIP, I/O, out of memory).
 */
public class ZipReaderModule extends ReactContextBaseJavaModule {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    public ZipReaderModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return "VaultoZipReader";
    }

    private static File file(String uri) {
        // As expo-file-system reads a file:// URI (decoded path); a bare path as it is.
        String path = uri.startsWith("file://") ? android.net.Uri.parse(uri).getPath() : uri;
        if (path == null) throw new IllegalArgumentException("Not a file: " + uri);
        return new File(path);
    }

    @ReactMethod
    public void readTextEntries(String uri, ReadableMap options, Promise promise) {
        final String[] suffixes;
        final int maxEntries;
        final long maxEntryBytes;
        final long maxTotalBytes;
        try {
            ReadableArray list = options.getArray("suffixes");
            if (list == null) throw new IllegalArgumentException("suffixes expected");
            suffixes = new String[list.size()];
            for (int i = 0; i < list.size(); i++) suffixes[i] = list.getString(i);
            maxEntries = options.getInt("maxEntries");
            maxEntryBytes = (long) options.getDouble("maxEntryBytes");
            maxTotalBytes = (long) options.getDouble("maxTotalBytes");
        } catch (Exception error) {
            promise.reject("FAILED", error.getMessage(), error);
            return;
        }
        executor.execute(() -> {
            try {
                ZipReader.Result result = ZipReader.readTexts(file(uri), suffixes, maxEntries, maxEntryBytes, maxTotalBytes);
                WritableArray entries = Arguments.createArray();
                for (ZipReader.TextEntry entry : result.entries) {
                    WritableMap map = Arguments.createMap();
                    map.putString("name", entry.name);
                    map.putString("text", entry.text);
                    entries.pushMap(map);
                }
                WritableMap map = Arguments.createMap();
                map.putArray("entries", entries);
                map.putInt("tooLarge", result.tooLarge);
                map.putInt("unreadable", result.unreadable);
                map.putBoolean("truncated", result.truncated);
                promise.resolve(map);
            } catch (OutOfMemoryError error) {
                promise.reject("FAILED", "Out of memory", error);
            } catch (Throwable error) {
                promise.reject("FAILED", error.getMessage(), error);
            }
        });
    }
}
