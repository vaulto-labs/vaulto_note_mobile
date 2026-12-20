package com.vaultonotemobile;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Batch decryption of stored note texts, `<prefix>.<hex nonce>.<hex ciphertext||tag>`
 * with AES-256-GCM (src/crypto/encryption.ts, v3 formats). At launch every note
 * was decrypted in JS on the JS thread (about 2 s on a slow phone); here the
 * whole list is one call off that thread, with the platform's hardware AES.
 *
 * Only the plain common case is answered: a 12-byte nonce, strict hex, valid
 * UTF-8 without a leading BOM or NUL. Anything else (and a wrong key or a damaged
 * text) gives null, and the JS side decrypts that text itself, so its result
 * and its errors stay exactly what they were. No Android imports: runs under
 * plain `java` for the test vectors.
 */
public final class TextGcm {
    private TextGcm() {}

    private static final int NONCE_BYTES = 12;
    private static final int TAG_BYTES = 16;

    /** Plaintexts in input order, null where the JS side must decide. */
    public static String[] decryptAll(byte[] key, String[] texts) throws GeneralSecurityException {
        if (key.length != 32) throw new IllegalArgumentException("AES-256 key expected");
        SecretKeySpec keySpec = new SecretKeySpec(key, "AES");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        CharsetDecoder utf8 = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT);
        String[] out = new String[texts.length];
        for (int i = 0; i < texts.length; i++) {
            out[i] = decryptOne(cipher, keySpec, utf8, texts[i]);
        }
        return out;
    }

    private static String decryptOne(Cipher cipher, SecretKeySpec key, CharsetDecoder utf8, String text) {
        if (text == null) return null;
        int nonceStart = text.indexOf('.') + 1;
        if (nonceStart <= 0) return null;
        int nonceEnd = text.indexOf('.', nonceStart);
        if (nonceEnd < 0 || nonceEnd - nonceStart != NONCE_BYTES * 2) return null;
        int dataStart = nonceEnd + 1;
        // A further dot: the JS parser ignores what follows; left to it.
        if (text.indexOf('.', dataStart) >= 0) return null;
        int dataChars = text.length() - dataStart;
        if (dataChars < TAG_BYTES * 2 || dataChars % 2 != 0) return null;
        byte[] nonce = hex(text, nonceStart, nonceEnd);
        byte[] data = nonce == null ? null : hex(text, dataStart, text.length());
        if (data == null) return null;
        byte[] plain;
        try {
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BYTES * 8, nonce));
            plain = cipher.doFinal(data);
        } catch (GeneralSecurityException | RuntimeException error) {
            return null; // wrong key or damaged: JS gives the authoritative error
        }
        try {
            utf8.reset();
            CharBuffer chars = utf8.decode(ByteBuffer.wrap(plain));
            String result = chars.toString();
            // TextDecoder drops a leading BOM; left to it. NUL is left to it too:
            // not every bridge carries it inside a string.
            if (!result.isEmpty() && result.charAt(0) == '\uFEFF') return null;
            if (result.indexOf('\u0000') >= 0) return null;
            return result;
        } catch (CharacterCodingException error) {
            return null;
        }
    }

    private static int digit(char c) {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    }

    /** Strict hex of text[start, end), or null. */
    static byte[] hex(String text, int start, int end) {
        byte[] out = new byte[(end - start) / 2];
        for (int i = start, o = 0; i < end; i += 2, o++) {
            int high = digit(text.charAt(i));
            int low = digit(text.charAt(i + 1));
            if (high < 0 || low < 0) return null;
            out[o] = (byte) ((high << 4) | low);
        }
        return out;
    }

    public static byte[] keyFromHex(String hex) {
        if (hex.length() != 64) throw new IllegalArgumentException("AES-256 key expected");
        byte[] key = hex(hex, 0, hex.length());
        if (key == null) throw new IllegalArgumentException("bad hex");
        return key;
    }
}
