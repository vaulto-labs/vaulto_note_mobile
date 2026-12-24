// Stored ciphertexts (notes and audio recordings) must stay byte-compatible
// after the codec and native AES-GCM speedups: files written by older app
// versions must read, and files written now must read in older versions.
// The "reference" below is the previous implementation, built on @noble.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');
const noble = require('@noble/hashes/utils');
const { gcm } = require('@noble/ciphers/aes');
const { xchacha20poly1305 } = require('@noble/ciphers/chacha');

const root = path.resolve(__dirname, '..');

function compile(file, overrides) {
    const cache = new Map();
    const load = (abs) => {
        if (cache.has(abs)) return cache.get(abs).exports;
        const out = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        }).outputText;
        const mod = { exports: {} };
        cache.set(abs, mod);
        const req = (spec) => {
            const resolved = spec.startsWith('.') ? path.resolve(path.dirname(abs), spec) + '.ts' : spec;
            if (overrides[resolved]) return overrides[resolved];
            if (resolved.endsWith('.ts')) return load(resolved);
            return require(spec);
        };
        new Function('require', 'module', 'exports', out)(req, mod, mod.exports);
        return mod.exports;
    };
    return load(path.join(root, file));
}

const codec = compile('src/crypto/largeCodec.ts', {});

/** expo-crypto's native AES-GCM, played by OpenSSL (what javax.crypto computes on Android). */
function nativeAes({ corrupt = false, calls } = {}) {
    class AESEncryptionKey {
        constructor(bytes) { this.bytes = Buffer.from(bytes); }
        static async import(bytes) { return new AESEncryptionKey(bytes); }
    }
    class AESSealedData {
        constructor(combined, ivLength = 12, tagLength = 16) { Object.assign(this, { combined_: combined, ivLength, tagLength }); }
        static fromCombined(combined, config = {}) { return new AESSealedData(Uint8Array.from(combined), config.ivLength, config.tagLength); }
        async combined() { return this.combined_; }
    }
    return {
        AESEncryptionKey,
        AESSealedData,
        aesEncryptAsync: async (plaintext, key, { nonce }) => {
            if (calls) calls.encrypt++;
            await new Promise(setImmediate);
            const cipher = crypto.createCipheriv('aes-256-gcm', key.bytes, nonce.bytes);
            const out = Buffer.concat([Buffer.from(nonce.bytes), cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
            if (corrupt) out[out.length - 1] ^= 1;
            return new AESSealedData(new Uint8Array(out));
        },
        aesDecryptAsync: async (sealed, key) => {
            if (calls) calls.decrypt++;
            await new Promise(setImmediate);
            const c = sealed.combined_;
            const decipher = crypto.createDecipheriv('aes-256-gcm', key.bytes, c.subarray(0, 12));
            decipher.setAuthTag(c.subarray(c.length - 16));
            return new Uint8Array(Buffer.concat([decipher.update(c.subarray(12, c.length - 16)), decipher.final()]));
        },
    };
}

function encryption({ native = null, random = (n) => new Uint8Array(crypto.randomBytes(n)), masterKey = null, secrets = new Map() } = {}) {
    return compile('src/crypto/encryption.ts', {
        'expo-crypto': { getRandomBytesAsync: async (n) => random(n), ...(native || {}) },
        [path.join(root, 'src/crypto/e2ee.ts')]: { getMasterKey: () => masterKey, hasMasterKey: () => !!masterKey },
        [path.join(root, 'src/utils/storage.ts')]: {
            storage: { getDeviceKey: async () => secrets.get('device') ?? null, setDeviceKey: async (key) => { secrets.set('device', key); } },
        },
    });
}

// Previous implementation of the stored format.
const reference = {
    encrypt(plaintext, key, prefix, nonce) {
        const isV3 = prefix.startsWith('v3');
        const encrypted = (isV3 ? gcm(key, nonce) : xchacha20poly1305(key, nonce)).encrypt(noble.utf8ToBytes(plaintext));
        return `${prefix}${noble.bytesToHex(nonce)}.${noble.bytesToHex(encrypted)}`;
    },
    decrypt(ciphertext, key, prefix) {
        const [nonceHex, dataHex] = ciphertext.slice(prefix.length).split('.');
        if (!nonceHex || !dataHex) throw new Error('Invalid ciphertext format');
        const nonce = noble.hexToBytes(nonceHex);
        const data = noble.hexToBytes(dataHex);
        const plain = (prefix.startsWith('v3') ? gcm(key, nonce) : xchacha20poly1305(key, nonce)).decrypt(data);
        return noble.bytesToUtf8(plain);
    },
};

/** Base64 of a synthetic m4a, as AudioService encrypts it. */
const audioBase64 = (bytes) => {
    const raw = crypto.randomBytes(bytes);
    Buffer.from('\0\0\0\x20ftypM4A ', 'latin1').copy(raw, 0);
    return raw.toString('base64');
};

test('hex codec matches @noble on known vectors and random data', () => {
    assert.equal(codec.bytesToHex(new Uint8Array([0xca, 0xfe, 0x01, 0x23])), 'cafe0123');
    assert.equal(codec.bytesToHex(new Uint8Array()), '');
    assert.equal(codec.bytesToHex(new Uint8Array([0, 255, 16]), 'v3d.'), 'v3d.00ff10');
    assert.deepEqual(codec.hexToBytes('CAFE0123'), new Uint8Array([0xca, 0xfe, 0x01, 0x23]));
    assert.deepEqual(codec.hexToBytes('xx00ffyy', 2, 6), new Uint8Array([0, 255]));
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    assert.equal(codec.bytesToHex(all), noble.bytesToHex(all));
    for (const length of [1, 2, 3, 15, 16, 17, 2047, 2048, 2049, 4096, 65535, 65536, 65537, 300001]) {
        const bytes = new Uint8Array(crypto.randomBytes(length));
        const hex = noble.bytesToHex(bytes);
        assert.equal(codec.bytesToHex(bytes), hex, `bytesToHex ${length}`);
        assert.deepEqual(codec.hexToBytes(hex), bytes, `hexToBytes ${length}`);
    }
});

test('async hex codec matches the sync one and yields to the event loop', async () => {
    const bytes = new Uint8Array(crypto.randomBytes(3 * 1024 * 1024 + 5));
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    const hex = await codec.bytesToHexAsync(bytes, 'v3d.ab.');
    const out = new Uint8Array(bytes.length + 3);
    await codec.hexIntoAsync(hex, 7, hex.length, out, 3);
    clearInterval(timer);
    assert.equal(hex, 'v3d.ab.' + noble.bytesToHex(bytes));
    assert.deepEqual(out.subarray(3), bytes);
    assert.ok(ticks > 0, 'timers ran while converting');
});

test('hex codec rejects the same input @noble rejects, with the same message', async () => {
    for (const bad of ['abc', 'zz', '0g', 'ab cd', 'é0', '\u20ac0']) {
        let expected;
        try { noble.hexToBytes(bad); } catch (error) { expected = error.message; }
        assert.ok(expected, bad);
        assert.throws(() => codec.hexToBytes(bad), { message: expected });
        await assert.rejects(codec.hexIntoAsync(bad, 0, bad.length, new Uint8Array(8)), { message: expected });
    }
});

test('UTF-8 decoding matches TextDecoder', async () => {
    const decoder = new TextDecoder();
    const samples = [
        '', 'plain ascii', audioBase64(200000), 'Привет, мир', 'emoji 🎙️ note', '\ufeffBOM first',
        'x'.repeat(70000) + 'я', 'я' + 'x'.repeat(70000),
    ].map((text) => new TextEncoder().encode(text));
    samples.push(new Uint8Array([0x61, 0xff, 0xfe, 0x62]), new Uint8Array([0xe2, 0x82]));
    for (const bytes of samples) {
        assert.equal(await codec.bytesToUtf8Async(bytes), decoder.decode(bytes));
    }
});

const PREFIXES = ['v3d.', 'v3m.', 'v3.', 'v2d.', 'v2m.', 'v2.'];

for (const mode of ['noble only', 'native AES-GCM']) {
    test(`${mode}: old ciphertexts decrypt and new ones read with the old code`, async () => {
        const masterKey = new Uint8Array(crypto.randomBytes(32));
        const calls = { encrypt: 0, decrypt: 0 };
        const enc = encryption({ masterKey, native: mode === 'native AES-GCM' ? nativeAes({ calls }) : null });
        enc.setCryptoMode('e2ee');
        const texts = ['short note', 'Заметка 🎙️', audioBase64(150000)];
        for (const text of texts) {
            const fresh = await enc.encrypt(text);
            assert.ok(fresh.startsWith('v3m.'));
            assert.equal(reference.decrypt(fresh, masterKey, 'v3m.'), text, 'old code reads new file');
            for (const prefix of PREFIXES.filter((p) => p.endsWith('m.') || p.length === 3)) {
                const nonce = crypto.randomBytes(prefix.startsWith('v3') ? 12 : 24);
                const old = reference.encrypt(text, masterKey, prefix, nonce);
                assert.equal(await enc.decrypt(old), text, `new code reads old ${prefix}`);
            }
        }
        if (mode === 'native AES-GCM') {
            assert.ok(calls.encrypt >= 2 && calls.decrypt >= 2, 'large payloads used the native path');
        }
    });

    test(`${mode}: output is byte-identical to the previous implementation`, async () => {
        const masterKey = new Uint8Array(crypto.randomBytes(32));
        const nonce = new Uint8Array(crypto.randomBytes(12));
        const enc = encryption({
            masterKey,
            native: mode === 'native AES-GCM' ? nativeAes() : null,
            random: (n) => (n === 12 ? nonce : new Uint8Array(crypto.randomBytes(n))),
        });
        enc.setCryptoMode('e2ee');
        for (const text of ['note', audioBase64(100000), audioBase64(30 * 1024)]) {
            assert.equal(await enc.encrypt(text), reference.encrypt(text, masterKey, 'v3m.', nonce));
        }
    });
}

test('device-key audio written by the old code reads back, and vice versa', async () => {
    const secrets = new Map();
    const enc = encryption({ native: nativeAes(), secrets });
    const text = audioBase64(120000);
    const fresh = await enc.encrypt(text);
    assert.ok(fresh.startsWith('v3d.'));
    const deviceKey = noble.hexToBytes(secrets.get('device'));
    assert.equal(reference.decrypt(fresh, deviceKey, 'v3d.'), text);
    for (const prefix of ['v3d.', 'v2d.']) {
        const old = reference.encrypt(text, deviceKey, prefix, crypto.randomBytes(prefix === 'v3d.' ? 12 : 24));
        assert.equal(await enc.decrypt(old), text, prefix);
    }
    assert.equal(await enc.decrypt(fresh + '.ignored-tail'), text, 'extra dot segments are ignored as split() did');
});

test('broken native AES-GCM is detected and the JS cipher is used instead', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const enc = encryption({ masterKey, native: nativeAes({ corrupt: true }) });
    enc.setCryptoMode('e2ee');
    const warn = console.warn;
    console.warn = () => {};
    try {
        const text = audioBase64(100000);
        const stored = await enc.encrypt(text);
        assert.equal(reference.decrypt(stored, masterKey, 'v3m.'), text);
        assert.equal(await enc.decrypt(stored), text);
    } finally {
        console.warn = warn;
    }
});

test('wrong key and malformed payloads fail as before', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const enc = encryption({ masterKey, native: nativeAes() });
    const error = console.error;
    console.error = () => {};
    try {
        const otherKey = new Uint8Array(crypto.randomBytes(32));
        for (const text of ['small', audioBase64(100000)]) {
            const foreign = reference.encrypt(text, otherKey, 'v3m.', crypto.randomBytes(12));
            await assert.rejects(enc.decrypt(foreign), /ghash tag/);
        }
        for (const bad of ['v3m.', 'v3m.abcd', 'v3m..abcd', 'v3m.abcd.', 'v3m.abcd..ef']) {
            await assert.rejects(enc.decrypt(bad), { message: 'Invalid ciphertext format' }, bad);
        }
        await assert.rejects(enc.decrypt('v3m.000000000000000000000000.abc'), /unpadded hex/);
        assert.equal(await enc.decrypt('legacy plaintext'), 'legacy plaintext');
    } finally {
        console.error = error;
    }
});

// ---------------------------------------------------------------------------
// VAE1 audio sync payloads: 'VAE1' || nonce (12) || AES-256-GCM, as base64.
// The reference is the previous synchronous @scure/base + @noble version.
const { base64: scure } = require('@scure/base');

const vae1Reference = {
    encrypt(plainBase64, key, nonce) {
        const ciphertext = gcm(key, nonce).encrypt(scure.decode(plainBase64));
        const framed = new Uint8Array(16 + ciphertext.length);
        framed.set(Buffer.from('VAE1'), 0);
        framed.set(nonce, 4);
        framed.set(ciphertext, 16);
        return scure.encode(framed);
    },
    decrypt(payloadBase64, key) {
        const raw = scure.decode(payloadBase64);
        if (raw.length < 32 || Buffer.from(raw.subarray(0, 4)).toString('latin1') !== 'VAE1') return payloadBase64;
        return scure.encode(gcm(key, raw.subarray(4, 16)).decrypt(raw.subarray(16)));
    },
};

/** Runs `fn` as on an engine without atob/btoa (the pure JS fallback). */
async function withoutNativeBase64(fn) {
    const { atob, btoa } = globalThis;
    globalThis.atob = undefined;
    globalThis.btoa = undefined;
    try { return await fn(); } finally { Object.assign(globalThis, { atob, btoa }); }
}

for (const engine of ['atob/btoa', 'JS fallback']) {
    const run = (fn) => (engine === 'JS fallback' ? withoutNativeBase64(fn) : fn());

    test(`${engine}: base64 codec matches @scure/base`, () => run(async () => {
        for (const length of [0, 1, 2, 3, 4, 5, 17, 18, 31, 32, 33, 12287, 12288, 12289, 16383, 16384, 65537, 300001]) {
            const bytes = new Uint8Array(crypto.randomBytes(length));
            const b64 = scure.encode(bytes);
            assert.equal(await codec.bytesToBase64Async(bytes), b64, `encode ${length}`);
            assert.deepEqual(await codec.base64ToBytesAsync(b64), bytes, `decode ${length}`);
            assert.equal(codec.base64ByteLength(b64), length);
            assert.equal(await codec.checkBase64Async(b64), length);
        }
    }));

    test(`${engine}: base64 codec rejects what @scure/base rejects`, () => run(async () => {
        const bad = ['QR==', 'QUJ=', 'QQ=', 'QQ', 'Q', 'QUJ', 'QUJD\n', 'QU JD', ' QUJD', 'QUJD====', 'Q===', '====',
            '-_-_', 'QQ==QUJD', 'QUJDé===', 'QUJD\u20ac===', 'QUJD' + 'A'.repeat(9000) + '!AAA'];
        for (const value of bad) {
            assert.throws(() => scure.decode(value), undefined, `scure accepts ${JSON.stringify(value)}`);
            await assert.rejects(codec.base64ToBytesAsync(value), undefined, JSON.stringify(value));
            await assert.rejects(codec.checkBase64Async(value), undefined, JSON.stringify(value));
            assert.throws(() => codec.base64ByteLength(value), undefined, JSON.stringify(value));
        }
        await assert.rejects(codec.base64ToBytesAsync(42));
    }));
}

test('base64 codec yields to the event loop on long recordings', async (t) => {
    // Simulate a slow phone even when a fast host finishes within one budget.
    let elapsed = 0;
    t.mock.method(Date, 'now', () => elapsed += 2);
    const bytes = new Uint8Array(crypto.randomBytes(4 * 1024 * 1024 + 1));
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    const b64 = await codec.bytesToBase64Async(bytes);
    const back = await codec.base64ToBytesAsync(b64);
    clearInterval(timer);
    assert.equal(b64, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(back, bytes);
    assert.ok(ticks > 0, 'timers ran while converting');
});

for (const mode of ['noble only', 'native AES-GCM']) {
    test(`${mode}: VAE1 audio is compatible with the previous version both ways`, async () => {
        const masterKey = new Uint8Array(crypto.randomBytes(32));
        const calls = { encrypt: 0, decrypt: 0 };
        const enc = encryption({ masterKey, native: mode === 'native AES-GCM' ? nativeAes({ calls }) : null });
        for (const size of [0, 1, 100, 64 * 1024, 300001]) {
            const audio = audioBase64(size);
            const fresh = await enc.encryptAudioBase64ForSync(audio);
            assert.equal(vae1Reference.decrypt(fresh, masterKey), audio, `old code reads new payload (${size})`);
            const old = vae1Reference.encrypt(audio, masterKey, new Uint8Array(crypto.randomBytes(12)));
            assert.equal(await enc.decryptAudioBase64FromSync(old), audio, `new code reads old payload (${size})`);
            assert.equal(await enc.decryptAudioBase64FromSync(fresh), audio);
        }
        if (mode === 'native AES-GCM') {
            assert.ok(calls.encrypt >= 2 && calls.decrypt >= 2, 'large payloads used the native path');
        }
    });

    test(`${mode}: VAE1 payload is byte-identical to the previous version for the same nonce`, async () => {
        const masterKey = new Uint8Array(crypto.randomBytes(32));
        const nonce = new Uint8Array(crypto.randomBytes(12));
        const enc = encryption({
            masterKey,
            native: mode === 'native AES-GCM' ? nativeAes() : null,
            random: (n) => (n === 12 ? nonce : new Uint8Array(crypto.randomBytes(n))),
        });
        for (const size of [0, 5, 30 * 1024, 100000, 100001, 100002]) {
            const audio = audioBase64(size);
            assert.equal(await enc.encryptAudioBase64ForSync(audio), vae1Reference.encrypt(audio, masterKey, nonce), `${size}`);
        }
    });
}

test('VAE1 decryption rejects plaintext and keeps the previous outcomes for locked, foreign and broken payloads', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const otherKey = new Uint8Array(crypto.randomBytes(32));
    const enc = encryption({ masterKey, native: nativeAes() });
    const locked = encryption({ masterKey: null, native: nativeAes() });
    const plainAudio = audioBase64(100000);
    const shortVae1 = Buffer.from('VAE1' + 'x'.repeat(27)).toString('base64'); // 31 bytes: too short to be VAE1
    // E2EE audio is always uploaded framed: plain audio in its place was put
    // there by someone else and is not played as the person's recording.
    for (const payload of [plainAudio, '', shortVae1, audioBase64(10)]) {
        await assert.rejects(enc.decryptAudioBase64FromSync(payload), { message: 'Audio is not end-to-end encrypted' });
        await assert.rejects(locked.decryptAudioBase64FromSync(payload), { message: 'Audio is not end-to-end encrypted' });
    }
    for (const size of [10, 100000]) {
        const foreign = vae1Reference.encrypt(audioBase64(size), otherKey, new Uint8Array(crypto.randomBytes(12)));
        assert.throws(() => vae1Reference.decrypt(foreign, masterKey), /ghash tag/);
        await assert.rejects(enc.decryptAudioBase64FromSync(foreign), /ghash tag/, `wrong key ${size}`);
        await assert.rejects(locked.decryptAudioBase64FromSync(foreign), { message: 'E2EE locked' });
        const tampered = Buffer.from(foreign, 'base64');
        tampered[tampered.length - 1] ^= 1;
        await assert.rejects(enc.decryptAudioBase64FromSync(tampered.toString('base64')), /ghash tag/);
    }
    for (const bad of ['QR==', 'not base64!', plainAudio.slice(0, -1), plainAudio + '\n']) {
        await assert.rejects(enc.decryptAudioBase64FromSync(bad), /base64/, JSON.stringify(bad.slice(0, 20)));
        await assert.rejects(locked.decryptAudioBase64FromSync(bad), /base64/, 'invalid base64 fails before the key check');
    }
    await assert.rejects(locked.encryptAudioBase64ForSync(plainAudio), { message: 'E2EE locked' });
    await assert.rejects(enc.encryptAudioBase64ForSync('QR=='), /base64/);
});

test('an e2ee blob, with or without a server checksum, must be VAE1: a plaintext substitute is refused', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const enc = encryption({ masterKey, native: nativeAes() });
    const audio = audioBase64(30 * 1024);
    const sealed = await enc.encryptAudioBase64ForSync(audio);
    assert.equal(await enc.decryptAudioBase64FromSync(sealed), audio);
    for (const plain of [audio, '', Buffer.from('VAE1' + 'x'.repeat(27)).toString('base64')]) {
        await assert.rejects(enc.decryptAudioBase64FromSync(plain), { message: 'Audio is not end-to-end encrypted' });
    }
    const tampered = Buffer.from(sealed, 'base64');
    tampered[tampered.length - 1] ^= 1;
    await assert.rejects(enc.decryptAudioBase64FromSync(tampered.toString('base64')), /ghash tag/);
});

// Sync compares this with the server's size to tell a replaced recording: one
// byte off and a good copy would be downloaded again (or a stale one kept).
test('the audio size of a stored file is exact, from a few bytes at each end', async () => {
    const secrets = new Map();
    for (const masterKey of [null, new Uint8Array(crypto.randomBytes(32))]) {
        const enc = encryption({ native: nativeAes(), masterKey, secrets });
        if (masterKey) enc.setCryptoMode('e2ee');
        for (const size of [1, 2, 3, 4, 10, 11, 12, 13, 22, 23, 24, 25, 1000, 65535, 200_001, 200_002]) {
            const text = await enc.encrypt(crypto.randomBytes(size).toString('base64'));
            assert.ok(text.startsWith(masterKey ? 'v3m.' : 'v3d.'));
            let read = 0;
            const measured = await enc.v3StoredAudioBytes(text.length, async (position, length) => {
                read += length;
                return text.slice(position, position + length);
            });
            assert.equal(measured, size);
            assert.ok(read < 64, `read ${read} characters of ${text.length}`);
        }
    }
    const enc = encryption({ native: nativeAes(), secrets });
    const at = (text) => enc.v3StoredAudioBytes(text.length, async (p, n) => text.slice(p, p + n));
    assert.equal(await at('v2d.' + 'ab'.repeat(100)), null, 'another format');
    assert.equal(await at((await enc.encrypt('AAAA')).slice(0, -2)), null, 'a cut file');
    const master = encryption({ native: nativeAes(), masterKey: new Uint8Array(32), secrets });
    master.setCryptoMode('e2ee');
    const locked = await master.encrypt('AAAA');
    await assert.rejects(at(locked), /E2EE locked/);
});
