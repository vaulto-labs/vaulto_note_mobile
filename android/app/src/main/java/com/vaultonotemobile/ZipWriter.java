package com.vaultonotemobile;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.zip.CRC32;
import java.util.zip.CheckedOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Writes the notes export ZIP from file to file (ZipWriterModule; the entries
 * are planned in src/services/notesTransfer.ts). Recordings are decrypted
 * straight from their stored files into their entries (AudioFileGcm.decryptTo),
 * a piece at a time: an archive of any size takes a few hundred kilobytes of
 * memory and, beyond the encrypted originals, only its own size on disk (no
 * decrypted copy of each recording next to it). Built in JS (JSZip, base64)
 * every recording sat in memory several times over and anything over 12 MB
 * had to be left out.
 *
 * A recording's plain bytes reach the archive before its GCM tag is checked,
 * so the tag is checked twice: by checkEncrypted, before the export plans the
 * entry (a damaged recording is left out and named, the rest goes on), and
 * while the entry is written; a failure there drops the whole unfinished
 * archive. Unauthenticated plaintext never ends up in a finished ZIP.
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
        /** For an encrypted recording: its key and what checkEncrypted found (plain size, CRC-32). */
        final byte[] key;
        final long size;
        final long crc;

        private Entry(String path, byte[] data, File file, boolean store, byte[] key, long size, long crc) {
            this.path = path;
            this.data = data;
            this.file = file;
            this.store = store;
            this.key = key;
            this.size = size;
            this.crc = crc;
        }

        private Entry(String path, byte[] data, File file, boolean store) {
            this(path, data, file, store, null, -1, -1);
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

        /**
         * A recording in the phone's encrypted format, decrypted into the
         * archive (stored) as it is written. `size` and `crc` are those
         * checkEncrypted gave for it: STORED needs them up front.
         */
        public static Entry encryptedAudio(String path, File file, byte[] key, long size, long crc) {
            if (key == null || size < 0 || crc < 0 || crc > 0xffffffffL) throw new IllegalArgumentException("Bad recording entry: " + path);
            return new Entry(path, null, file, true, key, size, crc);
        }
    }

    /** What checkEncrypted found: the audio (size, format head) and the CRC-32 of its plain bytes. */
    public static final class Checked {
        public final AudioFileGcm.Result audio;
        public final long crc;

        Checked(AudioFileGcm.Result audio, long crc) {
            this.audio = audio;
            this.crc = crc;
        }
    }

    /**
     * Decrypts a stored recording without writing it anywhere: the tag is
     * checked (BadTagException otherwise) and the plain size and CRC-32 are
     * counted for its STORED entry.
     */
    public static Checked checkEncrypted(File src, byte[] key) throws IOException, GeneralSecurityException {
        CRC32 crc = new CRC32();
        AudioFileGcm.Result audio = AudioFileGcm.decryptTo(src, key, new CheckedOutputStream(DISCARD, crc));
        return new Checked(audio, crc.getValue());
    }

    private static final OutputStream DISCARD = new OutputStream() {
        @Override public void write(int b) {}
        @Override public void write(byte[] b, int off, int len) {}
    };

    /** Not enough free space (ENOSPC) anywhere in an error's causes: the user can do something about it. */
    public static boolean isNoSpace(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause() == t ? null : t.getCause()) {
            String message = t.getMessage();
            if (message != null && (message.contains("ENOSPC") || message.contains("No space left on device"))) return true;
        }
        return false;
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
    public static long write(File dst, List<Entry> entries) throws IOException, GeneralSecurityException {
        Set<String> names = new HashSet<>();
        for (Entry entry : entries) {
            checkPath(entry.path);
            // Unzip on Windows and macOS would put two of these in one file.
            if (!names.add(entry.path.toLowerCase(Locale.ROOT))) throw new IllegalArgumentException("Duplicate entry: " + entry.path);
            if (entry.file != null && !entry.file.isFile()) throw new IOException("Missing file for " + entry.path);
        }
        // Deflated entries (the notes) first. ZipOutputStream ends each with a data descriptor of
        // 4-byte sizes, which Info-ZIP's unzip misreads past 4 GB: it took the whole archive for a
        // ZIP bomb. Stored entries (recordings, pictures) have no descriptor and may lie anywhere.
        List<Entry> ordered = new ArrayList<>(entries.size());
        for (Entry entry : entries) if (!entry.store) ordered.add(entry);
        for (Entry entry : entries) if (entry.store) ordered.add(entry);
        File parent = dst.getAbsoluteFile().getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("Cannot create " + parent);
        File part = new File(dst.getPath() + ".part");
        boolean done = false;
        try {
            long now = System.currentTimeMillis();
            byte[] buffer = new byte[BUFFER];
            try (ZipOutputStream zip = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(part), BUFFER))) {
                for (Entry entry : ordered) {
                    ZipEntry zipEntry = new ZipEntry(entry.path);
                    zipEntry.setTime(now);
                    if (entry.key != null) {
                        zipEntry.setMethod(ZipEntry.STORED);
                        zipEntry.setSize(entry.size);
                        zipEntry.setCompressedSize(entry.size);
                        zipEntry.setCrc(entry.crc);
                        zip.putNextEntry(zipEntry);
                        // Plain bytes go into the .part before the tag is checked at the end of the
                        // file: a bad tag throws here and the whole unfinished archive is deleted below.
                        // A recording changed since checkEncrypted fails the size or CRC check
                        // (closeEntry) the same way.
                        AudioFileGcm.Result audio = AudioFileGcm.decryptTo(entry.file, entry.key, unclosable(zip));
                        if (audio.size != entry.size) throw new IOException("Recording changed while archived: " + entry.path);
                    } else if (entry.store) {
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

    /** The ZIP stream as a target that never closes it (the decrypting writer does not, but to be sure). */
    private static OutputStream unclosable(OutputStream out) {
        return new OutputStream() {
            @Override public void write(int b) throws IOException { out.write(b); }
            @Override public void write(byte[] b, int off, int len) throws IOException { out.write(b, off, len); }
            @Override public void close() {}
        };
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
