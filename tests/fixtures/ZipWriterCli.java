package com.vaultonotemobile;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;

/**
 * Test driver for ZipWriter (tests/zipWriter.test.cjs): one archive per line
 * of stdin, "dst<TAB>kind:store:path:data<TAB>...", where data is base64 for
 * "text" (UTF-8) and "bytes", a file path for "file" and
 * "file|keyHex|size|crc" for "enc" (an encrypted recording). One JSON line
 * each: {"size":n} or {"error":"bad"|"io"|"tag"|"unsupported", "partLeft":bool}.
 * "check<TAB>file<TAB>keyHex": ZipWriter.checkEncrypted -> {"size","crc","head"} or {"error"}.
 * "nospace<TAB>case": ZipWriter.isNoSpace on a made-up error -> {"noSpace":bool}.
 */
public final class ZipWriterCli {
    public static void main(String[] argv) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isEmpty()) continue;
            String[] args = line.split("\t", -1);
            if (args[0].equals("check")) check(args);
            else if (args[0].equals("nospace")) noSpace(args[1]);
            else one(args);
        }
    }

    private static void one(String[] args) {
        File dst = new File(args[0]);
        List<ZipWriter.Entry> entries = new ArrayList<>();
        try {
            parse(args, entries);
        } catch (IllegalArgumentException e) {
            // As ZipWriterModule: an entry refused before anything is written.
            System.out.println("{\"error\":\"bad\",\"partLeft\":" + new File(dst.getPath() + ".part").exists() + "}");
            return;
        }
        write(dst, entries);
    }

    private static void parse(String[] args, List<ZipWriter.Entry> entries) {
        for (int i = 1; i < args.length; i++) {
            String[] parts = args[i].split(":", 4);
            boolean store = parts[1].equals("1");
            String path = new String(Base64.getDecoder().decode(parts[2]), java.nio.charset.StandardCharsets.UTF_8);
            switch (parts[0]) {
                case "text": entries.add(ZipWriter.Entry.text(path, new String(Base64.getDecoder().decode(parts[3]), java.nio.charset.StandardCharsets.UTF_8))); break;
                case "bytes": entries.add(ZipWriter.Entry.bytes(path, Base64.getDecoder().decode(parts[3]), store)); break;
                case "file": entries.add(ZipWriter.Entry.file(path, new File(parts[3]), store)); break;
                case "enc": {
                    String[] enc = parts[3].split("\\|");
                    entries.add(ZipWriter.Entry.encryptedAudio(path, new File(enc[0]), AudioFileGcm.keyFromHex(enc[1]), Long.parseLong(enc[2]), Long.parseLong(enc[3])));
                    break;
                }
                default: throw new IllegalArgumentException(parts[0]);
            }
        }
    }

    private static void write(File dst, List<ZipWriter.Entry> entries) {
        boolean partLeft;
        try {
            long size = ZipWriter.write(dst, entries);
            System.out.println("{\"size\":" + size + ",\"partLeft\":" + new File(dst.getPath() + ".part").exists() + "}");
            return;
        } catch (IllegalArgumentException e) {
            partLeft = new File(dst.getPath() + ".part").exists();
            System.out.println("{\"error\":\"bad\",\"partLeft\":" + partLeft + "}");
        } catch (AudioFileGcm.BadTagException e) {
            partLeft = new File(dst.getPath() + ".part").exists();
            System.out.println("{\"error\":\"tag\",\"partLeft\":" + partLeft + "}");
        } catch (AudioFileGcm.UnsupportedFormatException e) {
            partLeft = new File(dst.getPath() + ".part").exists();
            System.out.println("{\"error\":\"unsupported\",\"partLeft\":" + partLeft + "}");
        } catch (Exception e) {
            partLeft = new File(dst.getPath() + ".part").exists();
            System.out.println("{\"error\":\"io\",\"partLeft\":" + partLeft + "}");
        }
    }

    private static void check(String[] args) {
        try {
            ZipWriter.Checked c = ZipWriter.checkEncrypted(new File(args[1]), AudioFileGcm.keyFromHex(args[2]));
            System.out.println("{\"size\":" + c.audio.size + ",\"crc\":" + c.crc + ",\"head\":\"" + c.audio.head + "\"}");
        } catch (AudioFileGcm.BadTagException e) {
            System.out.println("{\"error\":\"tag\"}");
        } catch (AudioFileGcm.UnsupportedFormatException e) {
            System.out.println("{\"error\":\"unsupported\"}");
        } catch (Exception e) {
            System.out.println("{\"error\":\"io\"}");
        }
    }

    private static void noSpace(String which) {
        Throwable error;
        switch (which) {
            // What Android's libcore throws for a write to a full disk.
            case "android": error = new java.io.IOException("write failed: ENOSPC (No space left on device)"); break;
            case "wrapped": error = new RuntimeException("export", new java.io.IOException("No space left on device")); break;
            case "other": error = new java.io.IOException("write failed: EIO (I/O error)"); break;
            default: error = new java.io.IOException((String) null);
        }
        System.out.println("{\"noSpace\":" + ZipWriter.isNoSpace(error) + "}");
    }
}
