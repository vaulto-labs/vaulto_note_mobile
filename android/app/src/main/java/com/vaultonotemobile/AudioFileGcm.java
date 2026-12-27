package com.vaultonotemobile;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Audio files encrypted and decrypted a piece at a time, in exactly the formats
 * the JS side writes and reads (src/crypto/encryption.ts), so nothing changes for
 * files already on the phone, for other devices or for older app versions:
 *
 * - On the phone: `<prefix><hex nonce>.<hex AES-256-GCM(base64 of the audio) || tag>`,
 *   the `encrypt()` text of the file's base64 (prefix `v3m.`, `v3d.` or `v3.`).
 * - Synced (E2EE): `VAE1 || nonce || AES-256-GCM(audio) || tag`; plain audio
 *   without the magic for an account without E2EE.
 *
 * In JS the whole file was read as base64, encrypted and written as one string:
 * about five times the file in memory, so a 29 MB WAV ran out of memory. Here a
 * file of any length needs a few hundred kilobytes. GCM is one stream: AES-CTR
 * from the platform (counter block nonce || 2, as GCM starts it) and GHASH over
 * the ciphertext here. The counter is 32 bits in GCM and 128 in Java's CTR; they
 * differ only past 2^32 - 2 blocks (64 GB of ciphertext), refused in Gcm.update.
 *
 * Every operation also gives what the JS side used to compute from the whole
 * base64 string: its SHA-256 (hex, the `audio_sha256` of sync), the audio's
 * length and the base64 of its first 48 bytes (enough to tell the format).
 *
 * No Android imports: runs under plain `java` for the test vectors.
 */
public final class AudioFileGcm {
    private AudioFileGcm() {}

    public static final int NONCE_BYTES = 12;
    public static final int TAG_BYTES = 16;
    public static final int HEAD_BYTES = 48;
    private static final byte[] VAE1 = {'V', 'A', 'E', '1'};
    private static final int CHUNK = 3 * 64 * 1024; // a multiple of 3: whole base64 quads
    private static final long MAX_BYTES = 1L << 36;
    /** The most one GCM message may hold: 2^32 - 2 blocks (NIST SP 800-38D). */
    static final long MAX_GCM_BYTES = ((1L << 32) - 2) * 16;

    /** A file this code does not read (another format or an unusual one): the JS side decides. */
    public static final class UnsupportedFormatException extends IOException {
        public UnsupportedFormatException(String message) { super(message); }
    }

    /** The tag did not match: a wrong key or a damaged file. */
    public static final class BadTagException extends GeneralSecurityException {
        public BadTagException() { super("Invalid ciphertext"); }
    }

    /**
     * An E2EE download (master key given) without the VAE1 frame. This app always
     * uploads E2EE audio framed: plain audio there was put in place of the
     * person's recording and is not stored as theirs (decryptAudioBase64FromSync).
     */
    public static final class NotEncryptedException extends GeneralSecurityException {
        public NotEncryptedException() { super("Audio is not end-to-end encrypted"); }
    }

    public static final class Result {
        /** SHA-256 (lowercase hex) of the audio's base64 text, as Crypto.digestStringAsync gave it. */
        public final String sha256;
        public final long size;
        /** Base64 of the first 48 bytes of the audio. */
        public final String head;

        Result(String sha256, long size, String head) {
            this.sha256 = sha256;
            this.size = size;
            this.head = head;
        }
    }

    // ---------------------------------------------------------------- operations

    /** Plain audio -> the phone's format. */
    public static Result encryptFile(File src, File dst, byte[] key, String prefix) throws IOException, GeneralSecurityException {
        checkPrefix(prefix);
        return atomically(dst, (out) -> {
            AudioSink sink = new LocalWriter(out, key, prefix, randomNonce());
            try (InputStream in = open(src)) {
                return pipeRaw(in, sink);
            }
        });
    }

    /** The phone's format -> plain audio (playback, transcription). */
    public static Result decryptFile(File src, File dst, byte[] key) throws IOException, GeneralSecurityException {
        return atomically(dst, (out) -> {
            try (InputStream in = open(src)) {
                return readLocal(in, src.length(), key, new PlainWriter(out));
            }
        });
    }

    /**
     * The phone's format -> plain audio written to `out`, which is left open:
     * the notes export streams a recording straight into its ZIP entry
     * (ZipWriter), with no decrypted copy on disk.
     *
     * The plain bytes reach `out` before the tag at the end of the file is
     * checked. On any exception (BadTagException: a wrong key or a damaged
     * file) everything written is unauthenticated and the caller must discard
     * all of it; ZipWriter drops the whole unfinished archive.
     */
    public static Result decryptTo(File src, byte[] key, OutputStream out) throws IOException, GeneralSecurityException {
        try (InputStream in = open(src)) {
            return readLocal(in, src.length(), key, new PlainWriter(out));
        }
    }

    /** The phone's format -> the bytes to upload: VAE1 with the master key, else plain audio. */
    public static Result toUpload(File src, File dst, byte[] localKey, byte[] masterKey) throws IOException, GeneralSecurityException {
        return atomically(dst, (out) -> {
            AudioSink sink = masterKey != null ? new SyncWriter(out, masterKey, randomNonce()) : new PlainWriter(out);
            try (InputStream in = open(src)) {
                return readLocal(in, src.length(), localKey, sink);
            }
        });
    }

    /**
     * Downloaded bytes -> the phone's format. With the master key (an E2EE blob)
     * only VAE1 (anything else is NotEncryptedException); without it (a blob
     * stored without E2EE) the bytes are the audio, as SyncService stored them.
     */
    public static Result fromDownload(File src, File dst, byte[] masterKey, byte[] localKey, String prefix) throws IOException, GeneralSecurityException {
        checkPrefix(prefix);
        return atomically(dst, (out) -> {
            AudioSink sink = new LocalWriter(out, localKey, prefix, randomNonce());
            try (InputStream in = open(src)) {
                return readSync(in, src.length(), masterKey, sink);
            }
        });
    }

    /** The phone's format under one key -> under another (key changes). */
    public static Result reencryptFile(File src, File dst, byte[] oldKey, byte[] newKey, String prefix) throws IOException, GeneralSecurityException {
        checkPrefix(prefix);
        return atomically(dst, (out) -> {
            AudioSink sink = new LocalWriter(out, newKey, prefix, randomNonce());
            try (InputStream in = open(src)) {
                return readLocal(in, src.length(), oldKey, sink);
            }
        });
    }

    // ---------------------------------------------------------------- plumbing

    private interface Body {
        Result run(OutputStream out) throws IOException, GeneralSecurityException;
    }

    /** One operation at a time per target (striped): two writers of one `.part` would interleave. */
    private static final Object[] TARGET_LOCKS = new Object[64];

    static {
        for (int i = 0; i < TARGET_LOCKS.length; i++) TARGET_LOCKS[i] = new Object();
    }

    /**
     * Written next to the target, synced, and renamed over it at the end: never
     * half a file under its name, and the old file stays until the new one is
     * whole on disk (rename replaces it atomically; deleting first would leave a
     * moment with neither, fatal for an in-place re-encryption).
     */
    private static Result atomically(File dst, Body body) throws IOException, GeneralSecurityException {
        Object lock = TARGET_LOCKS[(dst.getAbsolutePath().hashCode() & 0x7fffffff) % TARGET_LOCKS.length];
        synchronized (lock) {
            return writeAtomically(dst, body);
        }
    }

    private static Result writeAtomically(File dst, Body body) throws IOException, GeneralSecurityException {
        File part = new File(dst.getPath() + ".part");
        boolean done = false;
        try {
            Result result;
            try (FileOutputStream file = new FileOutputStream(part)) {
                OutputStream out = new BufferedOutputStream(file, 256 * 1024);
                result = body.run(out);
                out.flush();
                file.getFD().sync();
            }
            // Never delete the target to make room: if the second try failed too,
            // an in-place re-encryption would leave neither file.
            if (!part.renameTo(dst)) throw new IOException("Cannot rename to the target file");
            done = true;
            syncDirectory(dst.getParentFile());
            return result;
        } finally {
            if (!done) part.delete();
        }
    }

    /**
     * The rename itself on disk: after a power cut the old file must not come back
     * under a key deleted meanwhile. Best effort (Android 8+): the data is synced.
     */
    private static void syncDirectory(File dir) {
        if (dir == null) return;
        try (java.nio.channels.FileChannel channel = java.nio.channels.FileChannel.open(dir.toPath(), java.nio.file.StandardOpenOption.READ)) {
            channel.force(true);
        } catch (IOException | RuntimeException | LinkageError ignored) {
            // The file system does not take it.
        }
    }

    private static InputStream open(File src) throws IOException {
        return new BufferedInputStream(new FileInputStream(src), 256 * 1024);
    }

    private static void checkPrefix(String prefix) {
        if (!"v3m.".equals(prefix) && !"v3d.".equals(prefix) && !"v3.".equals(prefix)) {
            throw new IllegalArgumentException("v3 prefix expected");
        }
    }

    private static byte[] randomNonce() {
        byte[] nonce = new byte[NONCE_BYTES];
        new SecureRandom().nextBytes(nonce);
        return nonce;
    }

    private static int readFully(InputStream in, byte[] buf, int off, int len) throws IOException {
        int total = 0;
        while (total < len) {
            int n = in.read(buf, off + total, len - total);
            if (n < 0) break;
            total += n;
        }
        return total;
    }

    /** Takes the plain audio; finish() writes what is left and gives the result. */
    private abstract static class AudioSink {
        private final MessageDigest sha;
        private final byte[] head = new byte[HEAD_BYTES];
        private int headLen;
        private long size;
        private final byte[] carry = new byte[2];
        private int carryLen;
        private byte[] b64 = new byte[0];

        AudioSink() throws GeneralSecurityException {
            sha = MessageDigest.getInstance("SHA-256");
        }

        /** Plain audio, in order. */
        final void write(byte[] buf, int off, int len) throws IOException, GeneralSecurityException {
            if (len <= 0) return;
            size += len;
            if (size > MAX_BYTES) throw new IOException("Audio file too large");
            for (int i = 0; headLen < HEAD_BYTES && i < len; i++) head[headLen++] = buf[off + i];
            // The base64 of what we have in whole groups of 3 bytes (the hash and the phone's format).
            int avail = carryLen + len;
            int whole = avail - avail % 3;
            if (whole > 0) {
                byte[] group = new byte[whole];
                System.arraycopy(carry, 0, group, 0, carryLen);
                System.arraycopy(buf, off, group, carryLen, whole - carryLen);
                int textLen = Base64Text.encode(group, 0, whole, ensure(whole / 3 * 4));
                sha.update(b64, 0, textLen);
                base64(b64, 0, textLen);
                int rest = avail - whole;
                for (int i = 0; i < rest; i++) carry[i] = buf[off + len - rest + i];
                carryLen = rest;
            } else {
                for (int i = 0; i < len; i++) carry[carryLen++] = buf[off + i];
            }
            raw(buf, off, len);
        }

        final Result finish() throws IOException, GeneralSecurityException {
            if (carryLen > 0) {
                int textLen = Base64Text.encode(carry, 0, carryLen, ensure(4));
                sha.update(b64, 0, textLen);
                base64(b64, 0, textLen);
                carryLen = 0;
            }
            close();
            byte[] headText = new byte[(headLen + 2) / 3 * 4];
            int n = Base64Text.encode(head, 0, headLen, headText);
            return new Result(hex(sha.digest()), size, new String(headText, 0, n, "US-ASCII"));
        }

        private byte[] ensure(int n) {
            if (b64.length < n) b64 = new byte[n];
            return b64;
        }

        /** The plain audio (for a raw or VAE1 file). */
        void raw(byte[] buf, int off, int len) throws IOException, GeneralSecurityException {}

        /** Its base64 text (for the phone's format). */
        void base64(byte[] text, int off, int len) throws IOException, GeneralSecurityException {}

        abstract void close() throws IOException, GeneralSecurityException;
    }

    private static final class PlainWriter extends AudioSink {
        private final OutputStream out;

        PlainWriter(OutputStream out) throws GeneralSecurityException {
            this.out = out;
        }

        @Override void raw(byte[] buf, int off, int len) throws IOException {
            out.write(buf, off, len);
        }

        @Override void close() {}
    }

    private static final class SyncWriter extends AudioSink {
        private final OutputStream out;
        private final Gcm gcm;
        private byte[] buf = new byte[0];

        SyncWriter(OutputStream out, byte[] key, byte[] nonce) throws IOException, GeneralSecurityException {
            this.out = out;
            this.gcm = new Gcm(key, nonce, true);
            out.write(VAE1);
            out.write(nonce);
        }

        @Override void raw(byte[] in, int off, int len) throws IOException, GeneralSecurityException {
            if (buf.length < len + 16) buf = new byte[len + 16];
            int n = gcm.update(in, off, len, buf);
            out.write(buf, 0, n);
        }

        @Override void close() throws IOException, GeneralSecurityException {
            byte[] last = gcm.finish();
            out.write(last);
        }
    }

    private static final class LocalWriter extends AudioSink {
        private final OutputStream out;
        private final Gcm gcm;
        private byte[] buf = new byte[0];
        private byte[] hexBuf = new byte[0];

        LocalWriter(OutputStream out, byte[] key, String prefix, byte[] nonce) throws IOException, GeneralSecurityException {
            this.out = out;
            this.gcm = new Gcm(key, nonce, true);
            out.write(prefix.getBytes("US-ASCII"));
            out.write(hex(nonce).getBytes("US-ASCII"));
            out.write('.');
        }

        @Override void base64(byte[] text, int off, int len) throws IOException, GeneralSecurityException {
            if (buf.length < len + 16) buf = new byte[len + 16];
            int n = gcm.update(text, off, len, buf);
            writeHex(buf, n);
        }

        @Override void close() throws IOException, GeneralSecurityException {
            byte[] last = gcm.finish();
            writeHex(last, last.length);
        }

        private void writeHex(byte[] data, int n) throws IOException {
            if (hexBuf.length < n * 2) hexBuf = new byte[n * 2];
            for (int i = 0; i < n; i++) {
                hexBuf[2 * i] = HEX[(data[i] >> 4) & 15];
                hexBuf[2 * i + 1] = HEX[data[i] & 15];
            }
            out.write(hexBuf, 0, n * 2);
        }
    }

    private static Result pipeRaw(InputStream in, AudioSink sink) throws IOException, GeneralSecurityException {
        byte[] buf = new byte[CHUNK];
        int n;
        while ((n = readFully(in, buf, 0, buf.length)) > 0) {
            sink.write(buf, 0, n);
            if (n < buf.length) break;
        }
        return sink.finish();
    }

    /**
     * The phone's format. Only the common case is read: a v3 prefix, a 12-byte
     * nonce, strict hex to the end of the file, canonical base64 inside. Anything
     * else is UnsupportedFormatException, and the JS side reads it as before.
     */
    private static Result readLocal(InputStream in, long fileLength, byte[] key, AudioSink sink) throws IOException, GeneralSecurityException {
        // Prefix: "v3m.", "v3d." or "v3."
        byte[] start = new byte[4];
        if (readFully(in, start, 0, 3) != 3 || start[0] != 'v' || start[1] != '3') throw new UnsupportedFormatException("not v3");
        int headerLen;
        if (start[2] == '.') {
            headerLen = 3;
        } else {
            if (readFully(in, start, 3, 1) != 1 || (start[2] != 'm' && start[2] != 'd') || start[3] != '.') throw new UnsupportedFormatException("not v3");
            headerLen = 4;
        }
        byte[] nonceHex = new byte[NONCE_BYTES * 2 + 1];
        if (readFully(in, nonceHex, 0, nonceHex.length) != nonceHex.length || nonceHex[NONCE_BYTES * 2] != '.') throw new UnsupportedFormatException("nonce");
        byte[] nonce = new byte[NONCE_BYTES];
        if (!unhex(nonceHex, 0, NONCE_BYTES * 2, nonce, 0)) throw new UnsupportedFormatException("nonce");
        long dataChars = fileLength - headerLen - nonceHex.length;
        if (dataChars < TAG_BYTES * 2 || dataChars % 2 != 0) throw new UnsupportedFormatException("length");
        long cipherBytes = dataChars / 2 - TAG_BYTES;
        if (cipherBytes > MAX_BYTES) throw new UnsupportedFormatException("length");

        Gcm gcm = new Gcm(key, nonce, false);
        Base64Text.Decoder decoder = new Base64Text.Decoder(sink);
        byte[] hexChunk = new byte[CHUNK * 2];
        byte[] cipher = new byte[CHUNK];
        byte[] text = new byte[CHUNK + 16];
        long left = cipherBytes;
        while (left > 0) {
            int want = (int) Math.min(CHUNK, left);
            if (readFully(in, hexChunk, 0, want * 2) != want * 2) throw new UnsupportedFormatException("truncated");
            if (!unhex(hexChunk, 0, want * 2, cipher, 0)) throw new UnsupportedFormatException("hex");
            int n = gcm.update(cipher, 0, want, text);
            decoder.feed(text, 0, n);
            left -= want;
        }
        byte[] tagHex = new byte[TAG_BYTES * 2];
        byte[] tag = new byte[TAG_BYTES];
        if (readFully(in, tagHex, 0, tagHex.length) != tagHex.length || !unhex(tagHex, 0, tagHex.length, tag, 0)) throw new UnsupportedFormatException("tag");
        if (in.read() >= 0) throw new UnsupportedFormatException("trailing data");
        int n = gcm.flush(text);
        decoder.feed(text, 0, n);
        // The tag is checked before the output is used: the caller drops the file on any error.
        if (!gcm.verify(tag)) throw new BadTagException();
        if (decoder.broken) throw new UnsupportedFormatException("base64");
        decoder.finish();
        return sink.finish();
    }

    /** Downloaded: VAE1 with the master key; without one (enc_scheme 'none') plain audio, whatever its first bytes. */
    private static Result readSync(InputStream in, long fileLength, byte[] masterKey, AudioSink sink) throws IOException, GeneralSecurityException {
        byte[] head = new byte[VAE1.length + NONCE_BYTES];
        int got = readFully(in, head, 0, head.length);
        boolean framed = fileLength >= VAE1.length + NONCE_BYTES + TAG_BYTES && got == head.length
                && head[0] == VAE1[0] && head[1] == VAE1[1] && head[2] == VAE1[2] && head[3] == VAE1[3];
        if (masterKey != null && !framed) throw new NotEncryptedException();
        if (masterKey == null) {
            sink.write(head, 0, got);
            byte[] buf = new byte[CHUNK];
            int n;
            while ((n = in.read(buf)) > 0) sink.write(buf, 0, n);
            return sink.finish();
        }
        byte[] nonce = new byte[NONCE_BYTES];
        System.arraycopy(head, VAE1.length, nonce, 0, NONCE_BYTES);
        Gcm gcm = new Gcm(masterKey, nonce, false);
        long left = fileLength - head.length - TAG_BYTES;
        byte[] cipher = new byte[CHUNK];
        byte[] plain = new byte[CHUNK + 16];
        while (left > 0) {
            int want = (int) Math.min(CHUNK, left);
            if (readFully(in, cipher, 0, want) != want) throw new IOException("truncated");
            int n = gcm.update(cipher, 0, want, plain);
            sink.write(plain, 0, n);
            left -= want;
        }
        byte[] tag = new byte[TAG_BYTES];
        if (readFully(in, tag, 0, TAG_BYTES) != TAG_BYTES) throw new IOException("truncated");
        int n = gcm.flush(plain);
        sink.write(plain, 0, n);
        if (!gcm.verify(tag)) throw new BadTagException();
        return sink.finish();
    }

    // ---------------------------------------------------------------- GCM

    /** AES-256-GCM, 12-byte nonce, no associated data, as one stream. */
    static final class Gcm {
        private final Cipher ctr;
        private final Ghash ghash;
        private final byte[] ekJ0;
        private final boolean encrypt;
        private long length;

        Gcm(byte[] key, byte[] nonce, boolean encrypt) throws GeneralSecurityException {
            if (key == null || key.length != 32) throw new IllegalArgumentException("AES-256 key expected");
            if (nonce.length != NONCE_BYTES) throw new IllegalArgumentException("12-byte nonce expected");
            this.encrypt = encrypt;
            SecretKeySpec spec = new SecretKeySpec(key, "AES");
            Cipher ecb = Cipher.getInstance("AES/ECB/NoPadding");
            ecb.init(Cipher.ENCRYPT_MODE, spec);
            ghash = new Ghash(ecb.doFinal(new byte[16]));
            byte[] j0 = new byte[16];
            System.arraycopy(nonce, 0, j0, 0, NONCE_BYTES);
            j0[15] = 1;
            ekJ0 = ecb.doFinal(j0);
            byte[] counter = j0.clone();
            counter[15] = 2;
            ctr = Cipher.getInstance("AES/CTR/NoPadding");
            ctr.init(Cipher.ENCRYPT_MODE, spec, new IvParameterSpec(counter));
        }

        /** Output may lag the input by under a block; out must hold len + 16 bytes. */
        int update(byte[] in, int off, int len, byte[] out) throws GeneralSecurityException {
            // GCM's counter is the low 32 bits of J0 + 1 onwards (here from 2); Java's
            // CTR carries into the nonce bytes after 2^32 - 2 blocks, where GCM stops.
            if (length + len > MAX_GCM_BYTES) throw new GeneralSecurityException("GCM message too long");
            if (!encrypt) ghash.update(in, off, len);
            int n = ctr.update(in, off, len, out, 0);
            if (encrypt) ghash.update(out, 0, n);
            length += len;
            return n;
        }

        /** What CTR still holds (none, normally); out must hold 16 bytes. */
        int flush(byte[] out) throws GeneralSecurityException {
            int n = ctr.doFinal(out, 0);
            if (encrypt) ghash.update(out, 0, n);
            return n;
        }

        private byte[] tag() {
            byte[] s = ghash.finish(length * 8);
            for (int i = 0; i < 16; i++) s[i] ^= ekJ0[i];
            return s;
        }

        /** Encrypting: the rest of the ciphertext and the tag. */
        byte[] finish() throws GeneralSecurityException {
            byte[] rest = new byte[16];
            int n = flush(rest);
            byte[] tag = tag();
            byte[] out = new byte[n + TAG_BYTES];
            System.arraycopy(rest, 0, out, 0, n);
            System.arraycopy(tag, 0, out, n, TAG_BYTES);
            return out;
        }

        boolean verify(byte[] expected) {
            byte[] tag = tag();
            int diff = 0;
            for (int i = 0; i < TAG_BYTES; i++) diff |= tag[i] ^ expected[i];
            return diff == 0;
        }
    }

    /** GHASH with 16 x 256 precomputed products of H: one lookup per byte. */
    static final class Ghash {
        private final long[] tHi = new long[16 * 256];
        private final long[] tLo = new long[16 * 256];
        private long zHi;
        private long zLo;
        private final byte[] partial = new byte[16];
        private int partialLen;

        Ghash(byte[] h) {
            long hHi = be64(h, 0);
            long hLo = be64(h, 8);
            long[] bitHi = new long[8];
            long[] bitLo = new long[8];
            for (int i = 0; i < 16; i++) {
                for (int bit = 0; bit < 8; bit++) {
                    int pos = i * 8 + (7 - bit); // bit 0 is the most significant bit of byte 0
                    long eHi = pos < 64 ? 1L << (63 - pos) : 0;
                    long eLo = pos < 64 ? 0 : 1L << (127 - pos);
                    long[] p = mul(eHi, eLo, hHi, hLo);
                    bitHi[bit] = p[0];
                    bitLo[bit] = p[1];
                }
                for (int b = 0; b < 256; b++) {
                    long hi = 0;
                    long lo = 0;
                    for (int bit = 0; bit < 8; bit++) {
                        if ((b & (1 << bit)) != 0) {
                            hi ^= bitHi[bit];
                            lo ^= bitLo[bit];
                        }
                    }
                    tHi[i * 256 + b] = hi;
                    tLo[i * 256 + b] = lo;
                }
            }
        }

        /** X * Y in GF(2^128), the bit-by-bit algorithm of NIST SP 800-38D. */
        static long[] mul(long xHi, long xLo, long yHi, long yLo) {
            long zh = 0;
            long zl = 0;
            long vh = yHi;
            long vl = yLo;
            for (int i = 0; i < 128; i++) {
                long bit = i < 64 ? (xHi >>> (63 - i)) & 1 : (xLo >>> (127 - i)) & 1;
                if (bit != 0) {
                    zh ^= vh;
                    zl ^= vl;
                }
                boolean lsb = (vl & 1) != 0;
                vl = (vl >>> 1) | (vh << 63);
                vh >>>= 1;
                if (lsb) vh ^= 0xE100000000000000L;
            }
            return new long[] {zh, zl};
        }

        private void block(byte[] buf, int off) {
            long xHi = zHi ^ be64(buf, off);
            long xLo = zLo ^ be64(buf, off + 8);
            long rHi = 0;
            long rLo = 0;
            for (int i = 0; i < 8; i++) {
                int idx = i * 256 + (int) ((xHi >>> (56 - 8 * i)) & 0xff);
                rHi ^= tHi[idx];
                rLo ^= tLo[idx];
            }
            for (int i = 0; i < 8; i++) {
                int idx = (8 + i) * 256 + (int) ((xLo >>> (56 - 8 * i)) & 0xff);
                rHi ^= tHi[idx];
                rLo ^= tLo[idx];
            }
            zHi = rHi;
            zLo = rLo;
        }

        void update(byte[] buf, int off, int len) {
            if (partialLen > 0) {
                int take = Math.min(16 - partialLen, len);
                System.arraycopy(buf, off, partial, partialLen, take);
                partialLen += take;
                off += take;
                len -= take;
                if (partialLen < 16) return;
                block(partial, 0);
                partialLen = 0;
            }
            while (len >= 16) {
                block(buf, off);
                off += 16;
                len -= 16;
            }
            if (len > 0) {
                System.arraycopy(buf, off, partial, 0, len);
                partialLen = len;
            }
        }

        /** The hash once the ciphertext is over (no associated data). */
        byte[] finish(long cipherBits) {
            if (partialLen > 0) {
                for (int i = partialLen; i < 16; i++) partial[i] = 0;
                block(partial, 0);
                partialLen = 0;
            }
            byte[] lengths = new byte[16];
            for (int i = 0; i < 8; i++) lengths[8 + i] = (byte) (cipherBits >>> (56 - 8 * i));
            block(lengths, 0);
            byte[] out = new byte[16];
            for (int i = 0; i < 8; i++) {
                out[i] = (byte) (zHi >>> (56 - 8 * i));
                out[8 + i] = (byte) (zLo >>> (56 - 8 * i));
            }
            return out;
        }

        private static long be64(byte[] b, int off) {
            long v = 0;
            for (int i = 0; i < 8; i++) v = (v << 8) | (b[off + i] & 0xffL);
            return v;
        }
    }

    // ---------------------------------------------------------------- codecs

    /** Standard base64 with padding, no line breaks (what expo-file-system reads and writes). */
    static final class Base64Text {
        private static final byte[] ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".getBytes();
        private static final int[] VALUES = new int[128];

        static {
            java.util.Arrays.fill(VALUES, -1);
            for (int i = 0; i < ALPHABET.length; i++) VALUES[ALPHABET[i]] = i;
        }

        static int encode(byte[] in, int off, int len, byte[] out) {
            int o = 0;
            int end = off + len;
            int i = off;
            for (; i + 3 <= end; i += 3) {
                int v = ((in[i] & 0xff) << 16) | ((in[i + 1] & 0xff) << 8) | (in[i + 2] & 0xff);
                out[o++] = ALPHABET[(v >>> 18) & 63];
                out[o++] = ALPHABET[(v >>> 12) & 63];
                out[o++] = ALPHABET[(v >>> 6) & 63];
                out[o++] = ALPHABET[v & 63];
            }
            int rest = end - i;
            if (rest == 1) {
                int v = (in[i] & 0xff) << 16;
                out[o++] = ALPHABET[(v >>> 18) & 63];
                out[o++] = ALPHABET[(v >>> 12) & 63];
                out[o++] = '=';
                out[o++] = '=';
            } else if (rest == 2) {
                int v = ((in[i] & 0xff) << 16) | ((in[i + 1] & 0xff) << 8);
                out[o++] = ALPHABET[(v >>> 18) & 63];
                out[o++] = ALPHABET[(v >>> 12) & 63];
                out[o++] = ALPHABET[(v >>> 6) & 63];
                out[o++] = '=';
            }
            return o;
        }

        /**
         * Canonical base64 only (padding at the very end, no other characters):
         * the base64 this app writes. Anything else is UnsupportedFormatException.
         * The last quad is held back until finish(): only it may carry padding.
         */
        static final class Decoder {
            private final AudioSink sink;
            private final byte[] quad = new byte[4];
            private int quadLen;
            private final byte[] held = new byte[4]; // the last full quad, not yet decoded
            private boolean hasHeld;
            private byte[] out = new byte[0];

            Decoder(AudioSink sink) {
                this.sink = sink;
            }

            /**
             * Not base64 after all: the rest is only run through GCM, so that a
             * wrong key is told by its tag (BadTag), not taken for another format.
             */
            boolean broken;

            void feed(byte[] text, int off, int len) throws IOException, GeneralSecurityException {
                if (broken) return;
                try {
                    feedChecked(text, off, len);
                } catch (UnsupportedFormatException error) {
                    broken = true;
                }
            }

            private void feedChecked(byte[] text, int off, int len) throws IOException, GeneralSecurityException {
                if (out.length < len) out = new byte[len + 3];
                int o = 0;
                for (int i = off; i < off + len; i++) {
                    quad[quadLen++] = text[i];
                    if (quadLen < 4) continue;
                    quadLen = 0;
                    if (hasHeld) o += decodeQuad(held, out, o, false);
                    System.arraycopy(quad, 0, held, 0, 4);
                    hasHeld = true;
                }
                sink.write(out, 0, o);
            }

            void finish() throws IOException, GeneralSecurityException {
                if (quadLen != 0) throw new UnsupportedFormatException("base64 length");
                if (!hasHeld) return;
                byte[] last = new byte[3];
                int n = decodeQuad(held, last, 0, true);
                hasHeld = false;
                sink.write(last, 0, n);
            }

            private static int value(byte c) throws UnsupportedFormatException {
                int v = c >= 0 && c < 128 ? VALUES[c] : -1;
                if (v < 0) throw new UnsupportedFormatException("base64");
                return v;
            }

            private static int decodeQuad(byte[] q, byte[] out, int o, boolean last) throws UnsupportedFormatException {
                int pad = q[3] == '=' ? (q[2] == '=' ? 2 : 1) : 0;
                if (pad > 0 && !last) throw new UnsupportedFormatException("base64 padding");
                int a = value(q[0]);
                int b = value(q[1]);
                int c = pad >= 2 ? 0 : value(q[2]);
                int d = pad >= 1 ? 0 : value(q[3]);
                int v = (a << 18) | (b << 12) | (c << 6) | d;
                out[o] = (byte) (v >>> 16);
                if (pad == 2) {
                    if ((v & 0xffff) != 0) throw new UnsupportedFormatException("base64 bits");
                    return 1;
                }
                out[o + 1] = (byte) (v >>> 8);
                if (pad == 1) {
                    if ((v & 0xff) != 0) throw new UnsupportedFormatException("base64 bits");
                    return 2;
                }
                out[o + 2] = (byte) v;
                return 3;
            }
        }
    }

    private static final byte[] HEX = "0123456789abcdef".getBytes();

    static String hex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            out[2 * i] = (char) HEX[(bytes[i] >> 4) & 15];
            out[2 * i + 1] = (char) HEX[bytes[i] & 15];
        }
        return new String(out);
    }

    private static int nibble(byte c) {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    }

    private static boolean unhex(byte[] in, int off, int len, byte[] out, int o) {
        for (int i = 0; i < len; i += 2) {
            int hi = nibble(in[off + i]);
            int lo = nibble(in[off + i + 1]);
            if (hi < 0 || lo < 0) return false;
            out[o + i / 2] = (byte) ((hi << 4) | lo);
        }
        return true;
    }

    public static byte[] keyFromHex(String keyHex) {
        if (keyHex == null || keyHex.length() != 64) throw new IllegalArgumentException("AES-256 key expected");
        byte[] text = keyHex.getBytes();
        byte[] key = new byte[32];
        if (!unhex(text, 0, text.length, key, 0)) throw new IllegalArgumentException("hex key expected");
        return key;
    }
}
