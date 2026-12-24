package com.vaultonotemobile;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Writes the notes export ZIP from file to file (ZipWriterModule; the entries
 * are planned in src/services/notesTransfer.ts). Recordings are copied from
 * their decrypted temp files a piece at a time, so an archive of any size takes
 * a few hundred kilobytes: built in JS (JSZip, base64) every recording sat in
 * memory several times over and anything over 12 MB had to be left out.
 *
 * Text is deflated; audio and pictures (already compressed) are STORED, as JSZip
 * wrote them. Entry names are UTF-8 (ZipOutputStream sets the flag), and an
 * archive past 4 GB or 65535 entries gets Zip64 records on its own.
 * The archive appears under its name only when it is complete.
 *
 * No Android imports: tested on a desktop JVM (tests/zipWriter.test.cjs).
 */
public final class ZipWriter {
    private static final int BUFFER = 64 * 1024;

    private ZipWriter() {}

    public static final class Entry {
        final String path;
        final byte[] data;
        final File file;
        final boolean store;

        private Entry(String path, byte[] data, File file, boolean store) {
            this.path = path;
            this.data = data;
            this.file = file;
            this.store = store;
        }

        public static Entry text(String path, String text) {
            return new Entry(path, text.getBytes(StandardCharsets.UTF_8), null, false);
        }

        public static Entry bytes(String path, byte[] data, boolean store) {
            return new Entry(path, data, null, store);
        }

        public static Entry file(String path, File file, boolean store) {
            return new Entry(path, null, file, store);
        }
    }

    /** A name no unzip tool writes outside its folder: relative, "/" only, no "." or ".." segments. */
    public static void checkPath(String path) {
        if (path == null || path.isEmpty() || path.length() > 1024) throw new IllegalArgumentException("Bad entry name");
        if (path.startsWith("/") || path.endsWith("/") || path.indexOf('\\') >= 0 || path.indexOf('\0') >= 0 || path.matches("^[A-Za-z]:.*")) {
            throw new IllegalArgumentException("Bad entry name: " + path);
        }
        for (String segment : path.split("/", -1)) {
            if (segment.isEmpty() || segment.equals(".") || segment.equals("..")) throw new IllegalArgumentException("Bad entry name: " + path);
        }
    }

    /** Writes `entries` to `dst` (replaced only once the archive is complete); returns its size. */
    public static long write(File dst, List<Entry> entries) throws IOException {
        Set<String> names = new HashSet<>();
        for (Entry entry : entries) {
            checkPath(entry.path);
            // Unzip on Windows and macOS would put two of these in one file.
            if (!names.add(entry.path.toLowerCase(Locale.ROOT))) throw new IllegalArgumentException("Duplicate entry: " + entry.path);
            if (entry.file != null && !entry.file.isFile()) throw new IOException("Missing file for " + entry.path);
        }
        File parent = dst.getAbsoluteFile().getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("Cannot create " + parent);
        File part = new File(dst.getPath() + ".part");
        boolean done = false;
        try {
            long now = System.currentTimeMillis();
            byte[] buffer = new byte[BUFFER];
            try (ZipOutputStream zip = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(part), BUFFER))) {
                for (Entry entry : entries) {
                    ZipEntry zipEntry = new ZipEntry(entry.path);
                    zipEntry.setTime(now);
                    if (entry.store) {
                        // STORED needs size and CRC up front: one read of the file to count them.
                        zipEntry.setMethod(ZipEntry.STORED);
                        CRC32 crc = new CRC32();
                        long size;
                        if (entry.file != null) {
                            size = 0;
                            try (InputStream in = new FileInputStream(entry.file)) {
                                int n;
                                while ((n = in.read(buffer)) > 0) {
                                    crc.update(buffer, 0, n);
                                    size += n;
                                }
                            }
                        } else {
                            crc.update(entry.data, 0, entry.data.length);
                            size = entry.data.length;
                        }
                        zipEntry.setSize(size);
                        zipEntry.setCompressedSize(size);
                        zipEntry.setCrc(crc.getValue());
                        zip.putNextEntry(zipEntry);
                        long copied = copy(entry, zip, buffer);
                        // A file that changed between the two reads would make a broken archive.
                        if (copied != size) throw new IOException("File changed while archived: " + entry.path);
                    } else {
                        zipEntry.setMethod(ZipEntry.DEFLATED);
                        zip.putNextEntry(zipEntry);
                        copy(entry, zip, buffer);
                    }
                    zip.closeEntry();
                }
                zip.finish();
            }
            if (dst.exists() && !dst.delete()) throw new IOException("Cannot replace " + dst);
            if (!part.renameTo(dst)) throw new IOException("Cannot rename to " + dst);
            done = true;
            return dst.length();
        } finally {
            if (!done) part.delete();
        }
    }

    private static long copy(Entry entry, OutputStream out, byte[] buffer) throws IOException {
        if (entry.file == null) {
            out.write(entry.data);
            return entry.data.length;
        }
        long total = 0;
        try (InputStream in = new FileInputStream(entry.file)) {
            int n;
            while ((n = in.read(buffer)) > 0) {
                out.write(buffer, 0, n);
                total += n;
            }
        }
        return total;
    }
}
