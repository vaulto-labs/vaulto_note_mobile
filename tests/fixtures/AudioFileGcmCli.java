package com.vaultonotemobile;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;

/**
 * Test driver for AudioFileGcm (tests/audioFileGcm.test.cjs): one operation per
 * line of stdin (arguments separated by tabs), one JSON result per line. One JVM
 * for the whole batch: starting one per operation took minutes on a slow board.
 */
public final class AudioFileGcmCli {
    public static void main(String[] argv) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        String line;
        while ((line = in.readLine()) != null) {
            if (!line.isEmpty()) one(line.split("\t", -1));
        }
    }

    private static void one(String[] args) throws Exception {
        String op = args[0];
        if (op.equals("gcm")) { gcm(args); return; }
        if (op.equals("gcmlimit")) { gcmLimit(); return; }
        File src = new File(args[1]);
        File dst = new File(args[2]);
        AudioFileGcm.Result r;
        try {
            switch (op) {
                case "encrypt": r = AudioFileGcm.encryptFile(src, dst, AudioFileGcm.keyFromHex(args[3]), args[4]); break;
                case "decrypt": r = AudioFileGcm.decryptFile(src, dst, AudioFileGcm.keyFromHex(args[3])); break;
                case "upload": r = AudioFileGcm.toUpload(src, dst, AudioFileGcm.keyFromHex(args[3]), args[4].isEmpty() ? null : AudioFileGcm.keyFromHex(args[4])); break;
                case "download": r = AudioFileGcm.fromDownload(src, dst, args[3].isEmpty() ? null : AudioFileGcm.keyFromHex(args[3]), AudioFileGcm.keyFromHex(args[4]), args[5]); break;
                case "reencrypt": r = AudioFileGcm.reencryptFile(src, dst, AudioFileGcm.keyFromHex(args[3]), AudioFileGcm.keyFromHex(args[4]), args[5]); break;
                default: throw new IllegalArgumentException(op);
            }
        } catch (AudioFileGcm.UnsupportedFormatException e) {
            System.out.println("{\"error\":\"unsupported\"}");
            return;
        } catch (AudioFileGcm.BadTagException e) {
            System.out.println("{\"error\":\"tag\"}");
            return;
        } catch (AudioFileGcm.NotEncryptedException e) {
            System.out.println("{\"error\":\"not_e2ee\"}");
            return;
        }
        System.out.println("{\"sha256\":\"" + r.sha256 + "\",\"size\":" + r.size + ",\"head\":\"" + r.head + "\"}");
    }

    private static byte[] unhex(String hex) {
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(hex.substring(2 * i, 2 * i + 2), 16);
        return out;
    }

    /** gcm key nonce plain pieces: AES-GCM fed in the given piece sizes, both ways. */
    private static void gcm(String[] args) throws Exception {
        byte[] key = unhex(args[1]);
        byte[] nonce = unhex(args[2]);
        byte[] plain = unhex(args[3]);
        String[] pieces = args[4].isEmpty() ? new String[0] : args[4].split(",");
        java.io.ByteArrayOutputStream sealed = new java.io.ByteArrayOutputStream();
        AudioFileGcm.Gcm enc = new AudioFileGcm.Gcm(key, nonce, true);
        int off = 0;
        byte[] buf = new byte[plain.length + 32];
        for (String piece : pieces) {
            int len = Math.min(Integer.parseInt(piece), plain.length - off);
            sealed.write(buf, 0, enc.update(plain, off, len, buf));
            off += len;
        }
        if (off < plain.length) sealed.write(buf, 0, enc.update(plain, off, plain.length - off, buf));
        sealed.write(enc.finish());
        byte[] all = sealed.toByteArray();
        // Back, in the same pieces.
        int cipherLen = all.length - 16;
        AudioFileGcm.Gcm dec = new AudioFileGcm.Gcm(key, nonce, false);
        java.io.ByteArrayOutputStream opened = new java.io.ByteArrayOutputStream();
        off = 0;
        for (String piece : pieces) {
            int len = Math.min(Integer.parseInt(piece), cipherLen - off);
            opened.write(buf, 0, dec.update(all, off, len, buf));
            off += len;
        }
        if (off < cipherLen) opened.write(buf, 0, dec.update(all, off, cipherLen - off, buf));
        opened.write(buf, 0, dec.flush(buf));
        boolean ok = dec.verify(java.util.Arrays.copyOfRange(all, cipherLen, all.length))
                && java.util.Arrays.equals(opened.toByteArray(), plain);
        System.out.println("{\"sealed\":\"" + AudioFileGcm.hex(all) + "\",\"opened\":" + ok + "}");
    }

    /** A message at GCM's length limit is refused, not encrypted with a carried counter. */
    private static void gcmLimit() throws Exception {
        AudioFileGcm.Gcm enc = new AudioFileGcm.Gcm(new byte[32], new byte[12], true);
        java.lang.reflect.Field length = AudioFileGcm.Gcm.class.getDeclaredField("length");
        length.setAccessible(true);
        length.setLong(enc, AudioFileGcm.MAX_GCM_BYTES - 16);
        byte[] buf = new byte[64];
        enc.update(new byte[16], 0, 16, buf);
        try {
            enc.update(new byte[1], 0, 1, buf);
            System.out.println("{\"refused\":false}");
        } catch (java.security.GeneralSecurityException e) {
            System.out.println("{\"refused\":true}");
        }
    }
}
