package com.vaultonotemobile;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

/**
 * Test driver for ZipReader (tests/zipReader.test.cjs): one archive per line of
 * stdin, "zip<TAB>maxEntries<TAB>maxEntryBytes<TAB>maxTotalBytes", read for the
 * import's suffixes. One JSON line each: {"entries":[[name, text]...] (both
 * base64 of UTF-8), "tooLarge":n, "unreadable":n, "truncated":bool} or {"error":"io"}.
 */
public final class ZipReaderCli {
    private static final String[] SUFFIXES = {".json", ".md", ".markdown", ".txt"};

    public static void main(String[] argv) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        String line;
        while ((line = in.readLine()) != null) {
            if (!line.isEmpty()) one(line.split("\t", -1));
        }
    }

    private static String b64(String value) {
        return Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    private static void one(String[] args) {
        try {
            ZipReader.Result result = ZipReader.readTexts(new File(args[0]), SUFFIXES, Integer.parseInt(args[1]), Long.parseLong(args[2]), Long.parseLong(args[3]));
            StringBuilder out = new StringBuilder("{\"entries\":[");
            for (int i = 0; i < result.entries.size(); i++) {
                ZipReader.TextEntry entry = result.entries.get(i);
                if (i > 0) out.append(',');
                out.append("[\"").append(b64(entry.name)).append("\",\"").append(b64(entry.text)).append("\"]");
            }
            out.append("],\"tooLarge\":").append(result.tooLarge).append(",\"unreadable\":").append(result.unreadable).append(",\"truncated\":").append(result.truncated).append('}');
            System.out.println(out);
        } catch (Exception e) {
            System.out.println("{\"error\":\"io\"}");
        }
    }
}
