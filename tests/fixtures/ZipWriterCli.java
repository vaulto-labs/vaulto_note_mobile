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
 * "text" (UTF-8) and "bytes", a file path for "file". One JSON line each:
 * {"size":n} or {"error":"bad"|"io", "partLeft":bool}.
 */
public final class ZipWriterCli {
    public static void main(String[] argv) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        String line;
        while ((line = in.readLine()) != null) {
            if (!line.isEmpty()) one(line.split("\t", -1));
        }
    }

    private static void one(String[] args) {
        File dst = new File(args[0]);
        List<ZipWriter.Entry> entries = new ArrayList<>();
        for (int i = 1; i < args.length; i++) {
            String[] parts = args[i].split(":", 4);
            boolean store = parts[1].equals("1");
            String path = new String(Base64.getDecoder().decode(parts[2]), java.nio.charset.StandardCharsets.UTF_8);
            switch (parts[0]) {
                case "text": entries.add(ZipWriter.Entry.text(path, new String(Base64.getDecoder().decode(parts[3]), java.nio.charset.StandardCharsets.UTF_8))); break;
                case "bytes": entries.add(ZipWriter.Entry.bytes(path, Base64.getDecoder().decode(parts[3]), store)); break;
                case "file": entries.add(ZipWriter.Entry.file(path, new File(parts[3]), store)); break;
                default: throw new IllegalArgumentException(parts[0]);
            }
        }
        boolean partLeft;
        try {
            long size = ZipWriter.write(dst, entries);
            System.out.println("{\"size\":" + size + ",\"partLeft\":" + new File(dst.getPath() + ".part").exists() + "}");
            return;
        } catch (IllegalArgumentException e) {
            partLeft = new File(dst.getPath() + ".part").exists();
            System.out.println("{\"error\":\"bad\",\"partLeft\":" + partLeft + "}");
        } catch (Exception e) {
            partLeft = new File(dst.getPath() + ".part").exists();
            System.out.println("{\"error\":\"io\",\"partLeft\":" + partLeft + "}");
        }
    }
}
