/**
 * crypto/largeCipher: a recording encrypted with the native cipher and sliced
 * conversions must be byte for byte what the JS cipher (@noble/ciphers gcm,
 * crypto/encryption encryptWithKey) writes, and each must read the other's.
 * The native AES-GCM is stood in for by node:crypto.
 */
const assert = require('node:assert/strict');
const test = require('node:test');
const nodeCrypto = require('node:crypto');
const { gcm } = require('@noble/ciphers/aes');
const { bytesToHex, hexToBytes, utf8ToBytes, bytesToUtf8 } = require('@noble/hashes/utils');
const {
    bytesToHexSliced, hexToBytesSliced, asciiToBytesSliced, bytesToAsciiSliced,
    encryptAsciiGcm, decryptAsciiGcm,
} = require('../.test-build/largeCipher/largeCipher.js');

let pauses = 0;
const pause = async () => { pauses++; };

const nodeGcm = {
    encrypt: async (key, nonce, plaintext) => {
        const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, nonce);
        const out = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
        return new Uint8Array(out);
    },
    decrypt: async (key, nonce, data) => {
        const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, nonce);
        decipher.setAuthTag(data.subarray(data.length - 16));
        try {
            return new Uint8Array(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]));
        } catch (error) {
            throw new Error(`AES decryption failed: ${error.message}`);
        }
    },
};

// What crypto/encryption encryptWithKey writes for v3.
const jsEncrypt = (plaintext, key, nonce, prefix) => `${prefix}${bytesToHex(nonce)}.${bytesToHex(gcm(key, nonce).encrypt(utf8ToBytes(plaintext)))}`;
const jsDecrypt = (ciphertext, key, prefix) => {
    const [nonceHex, dataHex] = ciphertext.slice(prefix.length).split('.');
    return bytesToUtf8(gcm(key, hexToBytes(nonceHex)).decrypt(hexToBytes(dataHex)));
};

const recordingBase64 = (bytes) => nodeCrypto.randomBytes(bytes).toString('base64');

test('hex and ASCII conversions match the JS helpers across slice edges', async () => {
    for (const size of [0, 1, 15, 16, 17, 1000, 300_001]) {
        const bytes = new Uint8Array(nodeCrypto.randomBytes(size));
        const hex = await bytesToHexSliced(bytes, pause, 4096);
        assert.equal(hex, bytesToHex(bytes));
        assert.deepEqual(await hexToBytesSliced(hex, pause, 4096), bytes);
        assert.deepEqual(await hexToBytesSliced(hex.toUpperCase(), pause, 4096), bytes);
        const text = Buffer.from(bytes).toString('base64');
        assert.deepEqual(await asciiToBytesSliced(text, pause, 4096), utf8ToBytes(text));
        assert.equal(await bytesToAsciiSliced(utf8ToBytes(text), pause, 4096), text);
    }
});

test('long input gives the event loop turns while converting', async () => {
    pauses = 0;
    await bytesToHexSliced(new Uint8Array(1024 * 1024), pause);
    assert.ok(pauses >= 7, `paused ${pauses} times`);
});

test('not hex, odd length and non-ASCII are refused, not mangled', async () => {
    await assert.rejects(hexToBytesSliced('abc', pause));
    await assert.rejects(hexToBytesSliced('zz', pause));
    await assert.rejects(hexToBytesSliced('a\u0130', pause));
    assert.equal(await asciiToBytesSliced('привет', pause), null);
    assert.equal(await bytesToAsciiSliced(utf8ToBytes('привет'), pause), null);
});

test('the native route writes exactly what the JS cipher writes', async () => {
    const key = new Uint8Array(nodeCrypto.randomBytes(32));
    const nonce = new Uint8Array(nodeCrypto.randomBytes(12));
    const plaintext = recordingBase64(700_000);
    for (const prefix of ['v3d.', 'v3m.']) {
        const native = await encryptAsciiGcm(nodeGcm, plaintext, key, nonce, prefix, pause);
        assert.equal(native, jsEncrypt(plaintext, key, nonce, prefix));
    }
});

test('each reads what the other wrote', async () => {
    const key = new Uint8Array(nodeCrypto.randomBytes(32));
    const plaintext = recordingBase64(123_457);
    const byNative = await encryptAsciiGcm(nodeGcm, plaintext, key, new Uint8Array(nodeCrypto.randomBytes(12)), 'v3d.', pause);
    assert.equal(jsDecrypt(byNative, key, 'v3d.'), plaintext);
    const byJs = jsEncrypt(plaintext, key, new Uint8Array(nodeCrypto.randomBytes(12)), 'v3d.');
    assert.equal(await decryptAsciiGcm(nodeGcm, byJs, key, 'v3d.', pause), plaintext);
});

test('a wrong key or a changed byte is refused', async () => {
    const key = new Uint8Array(nodeCrypto.randomBytes(32));
    const other = new Uint8Array(nodeCrypto.randomBytes(32));
    const sealed = await encryptAsciiGcm(nodeGcm, recordingBase64(1000), key, new Uint8Array(nodeCrypto.randomBytes(12)), 'v3d.', pause);
    await assert.rejects(decryptAsciiGcm(nodeGcm, sealed, other, 'v3d.', pause), /decryption failed/);
    const flipped = sealed.slice(0, -1) + (sealed.endsWith('0') ? '1' : '0');
    await assert.rejects(decryptAsciiGcm(nodeGcm, flipped, key, 'v3d.', pause), /decryption failed/);
    await assert.rejects(decryptAsciiGcm(nodeGcm, 'v3d.abcdef', key, 'v3d.', pause), /Invalid ciphertext format/);
});

test('a non-ASCII plaintext is left to the JS cipher', async () => {
    const key = new Uint8Array(nodeCrypto.randomBytes(32));
    assert.equal(await encryptAsciiGcm(nodeGcm, 'заметка', key, new Uint8Array(12), 'v3d.', pause), null);
    const byJs = jsEncrypt('заметка', key, new Uint8Array(12), 'v3d.');
    assert.equal(await decryptAsciiGcm(nodeGcm, byJs, key, 'v3d.', pause), null);
});
