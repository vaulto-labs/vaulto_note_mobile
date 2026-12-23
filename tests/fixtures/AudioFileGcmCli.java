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
        }
        System.out.println("{\"sha256\":\"" + r.sha256 + "\",\"size\":" + r.size + ",\"head\":\"" + r.head + "\"}");
    }
}
