package com.vaultonotemobile;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipException;
import java.util.zip.ZipFile;

/**
 * Reads the text files of a ZIP the user imports (ZipReaderModule; notes are
 * parsed in src/services/notesTransfer.ts). The archive is read in place from
 * its file (java.util.zip.ZipFile): an export with hundreds of megabytes of
 * recordings or a Google Takeout archive with photos costs only the text files
 * that are asked for. Read into JS (base64 for JSZip) the whole archive sat in
 * memory several times over and ran out of it.
 *
 * Only names ending in one of `suffixes` are read, each up to maxEntryBytes
 * (bigger ones are counted in tooLarge, so a crafted entry cannot fill memory
 * whatever its header claims) and up to maxTotalBytes and maxEntries in all
 * (then `truncated`). macOS resource forks (__MACOSX/, "._name") are no notes.
 * A damaged entry (bad data or CRC) is counted in `unreadable` and the rest still
 * read; what refused entries unpack to is bounded too (a ZIP bomb ends in `truncated`).
 * Text is decoded as UTF-8, as JSZip's async('string') did.
 *
 * No Android imports: tested on a desktop JVM (tests/zipReader.test.cjs).
 */
public final class ZipReader {
    private static final int BUFFER = 64 * 1024;

    private ZipReader() {}

    public static final class TextEntry {
        public final String name;
        public final String text;

        TextEntry(String name, String text) {
            this.name = name;
            this.text = text;
        }
    }

    public static final class Result {
        public final List<TextEntry> entries = new ArrayList<>();
        /** Matching entries over maxEntryBytes, left out. */
        public int tooLarge;
        /** Matching entries whose data is damaged, left out. */
        public int unreadable;
        /** The limits on count or total size were reached: entries after that were not read. */
        public boolean truncated;
    }

    /** Whether `name` is a text file to read: one of the suffixes (lowercase, with the dot), no resource fork. */
    public static boolean wanted(String name, String[] suffixes) {
        if (name == null || name.endsWith("/")) return false;
        if (name.startsWith("__MACOSX/") || name.contains("/__MACOSX/")) return false;
        String base = name.substring(name.lastIndexOf('/') + 1);
        if (base.startsWith("._")) return false;
        String lower = base.toLowerCase(Locale.ROOT);
        for (String suffix : suffixes) if (lower.endsWith(suffix)) return true;
        return false;
    }

    public static Result readTexts(File file, String[] suffixes, int maxEntries, long maxEntryBytes, long maxTotalBytes) throws IOException {
        try {
            return readTexts(new ZipFile(file), suffixes, maxEntries, maxEntryBytes, maxTotalBytes);
        } catch (IllegalArgumentException | ZipException utf8) {
            // Names not in UTF-8 (an old Windows zip tool): refused when the archive is opened
            // (ZipException) or listed (IllegalArgumentException), depending on the Java version.
            // Read them byte for byte rather than fail; anything else wrong fails as it did.
            try {
                return readTexts(new ZipFile(file, ZipFile.OPEN_READ, StandardCharsets.ISO_8859_1), suffixes, maxEntries, maxEntryBytes, maxTotalBytes);
            } catch (IOException | IllegalArgumentException again) {
                throw utf8 instanceof ZipException ? (ZipException) utf8 : new ZipException(utf8.getMessage());
            }
        }
    }

    private static Result readTexts(ZipFile zip, String[] suffixes, int maxEntries, long maxEntryBytes, long maxTotalBytes) throws IOException {
        Result result = new Result();
        long total = 0;
        long[] unpacked = {0};
        byte[] buffer = new byte[BUFFER];
        try {
            Enumeration<? extends ZipEntry> all = zip.entries();
            while (all.hasMoreElements()) {
                ZipEntry entry = all.nextElement();
                if (entry.isDirectory() || !wanted(entry.getName(), suffixes)) continue;
                if (result.entries.size() >= maxEntries) {
                    result.truncated = true;
                    break;
                }
                if (entry.getSize() > maxEntryBytes) {
                    result.tooLarge += 1;
                    continue;
                }
                if (unpacked[0] > maxTotalBytes * 4) {
                    result.truncated = true;
                    break;
                }
                byte[] data;
                try {
                    data = readCapped(zip, entry, maxEntryBytes, buffer, unpacked);
                } catch (IOException damaged) {
                    result.unreadable += 1;
                    continue;
                }
                if (data == null) {
                    result.tooLarge += 1;
                    continue;
                }
                if (total + data.length > maxTotalBytes) {
                    result.truncated = true;
                    break;
                }
                total += data.length;
                result.entries.add(new TextEntry(entry.getName(), new String(data, StandardCharsets.UTF_8)));
            }
        } finally {
            zip.close();
        }
        return result;
    }

    /** The entry's bytes, or null past `cap` (whatever size its header gave); `unpacked` counts all that was read. */
    private static byte[] readCapped(ZipFile zip, ZipEntry entry, long cap, byte[] buffer, long[] unpacked) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.max(0, Math.min(entry.getSize(), Math.min(cap, BUFFER))));
        long read = 0;
        CRC32 crc = new CRC32();
        try (InputStream in = zip.getInputStream(entry)) {
            int n;
            while ((n = in.read(buffer)) > 0) {
                read += n;
                unpacked[0] += n;
                if (read > cap) return null;
                out.write(buffer, 0, n);
                crc.update(buffer, 0, n);
            }
        }
        // ZipFile does not check it itself.
        if (entry.getCrc() >= 0 && entry.getCrc() != crc.getValue()) throw new ZipException("Bad CRC: " + entry.getName());
        return out.toByteArray();
    }
}
