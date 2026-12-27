// Reading the notes decrypts their texts in one native batch (Android,
// TextGcm.java) in front of decrypt(): what the batch answers must be exactly
// what decrypt() returns, what it does not answer is left to decrypt(), and a
// native side that disagrees is caught and switched off.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');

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

function encryption({ masterKey = null } = {}) {
    const secrets = new Map();
    const mod = compile('src/crypto/encryption.ts', {
        'expo-crypto': { getRandomBytesAsync: async (n) => new Uint8Array(crypto.randomBytes(n)) },
        [path.join(root, 'src/crypto/e2ee.ts')]: { getMasterKey: () => masterKey, hasMasterKey: () => !!masterKey },
        [path.join(root, 'src/utils/storage.ts')]: {
            storage: { getDeviceKey: async () => secrets.get('device') ?? null, setDeviceKey: async (key) => { secrets.set('device', key); } },
        },
    });
    const originalWarn = console.warn;
    return { mod, quiet: (fn) => { console.warn = () => {}; return Promise.resolve(fn()).finally(() => { console.warn = originalWarn; }); } };
}

const HEX = /^[0-9a-fA-F]*$/;

/** The rules of TextGcm.java, played by OpenSSL. */
function javaLike(calls = { count: 0, texts: 0 }) {
    const one = (key, text) => {
        const nonceStart = text.indexOf('.') + 1;
        if (nonceStart <= 0) return null;
        const nonceEnd = text.indexOf('.', nonceStart);
        if (nonceEnd < 0 || nonceEnd - nonceStart !== 24) return null;
        const dataStart = nonceEnd + 1;
        if (text.indexOf('.', dataStart) >= 0) return null;
        const dataChars = text.length - dataStart;
        if (dataChars < 32 || dataChars % 2 !== 0) return null;
        const nonceHex = text.slice(nonceStart, nonceEnd);
        const dataHex = text.slice(dataStart);
        if (!HEX.test(nonceHex) || !HEX.test(dataHex)) return null;
        const data = Buffer.from(dataHex, 'hex');
        let plain;
        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(nonceHex, 'hex'));
            decipher.setAuthTag(data.subarray(data.length - 16));
            plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
        } catch {
            return null;
        }
        let result;
        try {
            result = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain);
        } catch {
            return null;
        }
        if (result.startsWith('\uFEFF') || result.includes('\u0000')) return null;
        return result;
    };
    return {
        calls,
        fn: async (key, texts) => {
            calls.count++;
            calls.texts += texts.length;
            await new Promise(setImmediate);
            return texts.map((text) => one(key, text));
        },
    };
}

async function fixture(mod, masterKey) {
    mod.setCryptoMode('e2ee');
    const plain = ['Title', 'Привет, мир 🎙️', 'x'.repeat(3000), '', '\uFEFFbom first', 'nul\u0000inside', 'шаг 2'];
    const master = await Promise.all(plain.filter(Boolean).map((p) => mod.encrypt(p)));
    const device = await Promise.all(['device text', 'ещё одна'].map((p) => mod.encryptForDevice(p)));
    const damaged = master[0].slice(0, -1) + (master[0].endsWith('0') ? '1' : '0');
    const extraDot = master[1] + '.trailing';
    const legacy = 'plain legacy text';
    const v2 = `v2m.${'ab'.repeat(24)}.${'cd'.repeat(20)}`;
    return { master, device, damaged, extraDot, legacy, v2, all: [...master, ...device, damaged, extraDot, legacy, v2, ''] };
}

const outcome = async (fn) => {
    try { return { ok: await fn() }; } catch (error) { return { error: error.message }; }
};

test('the batch answers exactly what decrypt() returns, and leaves the rest to it', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const { mod, quiet } = encryption({ masterKey });
    const native = javaLike();
    mod.setNativeTextDecrypt(native.fn);
    const f = await fixture(mod, masterKey);
    const map = await quiet(() => mod.decryptBatch(f.all));
    for (const text of f.all) {
        const expected = await quiet(() => outcome(() => mod.decrypt(text)));
        if (map.has(text)) assert.deepEqual({ ok: map.get(text) }, expected, `answered ${text.slice(0, 12)}`);
    }
    // Answered: every ordinary master and device text but the BOM and NUL ones.
    const answered = [...f.master, ...f.device].filter((t) => map.has(t));
    assert.equal(answered.length, f.master.length + f.device.length - 2);
    for (const left of [f.damaged, f.extraDot, f.legacy, f.v2, '']) assert.equal(map.has(left), false);
    // Self-check (one call) + one call per key group.
    assert.equal(native.calls.count, 3);
});

test('a read through the batch gives the same notes as one decrypt() per text', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const { mod, quiet } = encryption({ masterKey });
    mod.setNativeTextDecrypt(javaLike().fn);
    const f = await fixture(mod, masterKey);
    const map = await quiet(() => mod.decryptBatch(f.all));
    const viaBatch = (t) => (map.has(t) ? Promise.resolve(map.get(t)) : mod.decrypt(t));
    for (const text of f.all) {
        const a = await quiet(() => outcome(() => (text ? viaBatch(text) : '')));
        const b = await quiet(() => outcome(() => (text ? mod.decrypt(text) : '')));
        assert.deepEqual(a, b);
    }
});

test('without the master key its texts are left to decrypt() (locked), device texts still batch', async () => {
    const { mod: writer } = encryption({ masterKey: new Uint8Array(crypto.randomBytes(32)) });
    writer.setCryptoMode('e2ee');
    const locked = await writer.encrypt('secret');
    const { mod, quiet } = encryption({ masterKey: null });
    const native = javaLike();
    mod.setNativeTextDecrypt(native.fn);
    const device = await mod.encryptForDevice('on this device');
    const map = await quiet(() => mod.decryptBatch([locked, device]));
    assert.equal(map.has(locked), false);
    assert.equal(map.get(device), 'on this device');
    await assert.rejects(() => quiet(() => mod.decrypt(locked)), /E2EE locked/);
});

test('a native side that fails the self-check is never used', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const { mod, quiet } = encryption({ masterKey });
    const good = javaLike();
    let calls = 0;
    mod.setNativeTextDecrypt(async (key, texts) => {
        calls++;
        const out = await good.fn(key, texts);
        return out.map((v) => (typeof v === 'string' ? v.normalize('NFD') + '' : v)).map((v) => (v === 'Hello, world' ? 'Hello world' : v));
    });
    const f = await fixture(mod, masterKey);
    assert.equal((await quiet(() => mod.decryptBatch(f.all))).size, 0);
    assert.equal((await quiet(() => mod.decryptBatch(f.all))).size, 0);
    assert.equal(calls, 1, 'switched off after the failed check');
});

test('a native side that answers a damaged text, or lies on real notes, is caught', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    {
        const { mod, quiet } = encryption({ masterKey });
        mod.setNativeTextDecrypt(async (_key, texts) => texts.map(() => 'anything'));
        const f = await fixture(mod, masterKey);
        assert.equal((await quiet(() => mod.decryptBatch(f.all))).size, 0);
    }
    {
        const { mod, quiet } = encryption({ masterKey });
        const good = javaLike();
        let batches = 0;
        mod.setNativeTextDecrypt(async (key, texts) => {
            const out = await good.fn(key, texts);
            // Passes the self-check, then corrupts every real batch.
            return batches++ === 0 ? out : out.map((v) => (typeof v === 'string' ? v + '!' : v));
        });
        const f = await fixture(mod, masterKey);
        assert.equal((await quiet(() => mod.decryptBatch(f.all))).size, 0);
        assert.equal((await quiet(() => mod.decryptBatch(f.all))).size, 0);
        assert.equal(batches, 2, 'switched off after the spot check failed');
    }
    {
        const { mod, quiet } = encryption({ masterKey });
        let first = true;
        const good = javaLike();
        mod.setNativeTextDecrypt(async (key, texts) => {
            if (first) { first = false; return good.fn(key, texts); }
            throw new Error('bridge down');
        });
        const f = await fixture(mod, masterKey);
        assert.equal((await quiet(() => mod.decryptBatch(f.all))).size, 0);
    }
});

test('no native side: nothing is batched', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const { mod } = encryption({ masterKey });
    const f = await fixture(mod, masterKey);
    assert.equal((await mod.decryptBatch(f.all)).size, 0);
});

test('many texts go in bounded chunks and all come back', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const { mod, quiet } = encryption({ masterKey });
    mod.setCryptoMode('e2ee');
    const calls = { count: 0, texts: 0 };
    mod.setNativeTextDecrypt(javaLike(calls).fn);
    const plain = Array.from({ length: 400 }, (_, i) => `note ${i} ` + 'текст '.repeat(200));
    const texts = await Promise.all(plain.map((p) => mod.encrypt(p)));
    const map = await quiet(() => mod.decryptBatch(texts));
    assert.equal(map.size, texts.length);
    texts.forEach((t, i) => assert.equal(map.get(t), plain[i]));
    assert.ok(calls.count > 2, `split into chunks (${calls.count} calls)`);
});

test('chunks are sent one at a time, not all held together', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const { mod, quiet } = encryption({ masterKey });
    mod.setCryptoMode('e2ee');
    const inner = javaLike().fn;
    let inFlight = 0;
    let maxInFlight = 0;
    mod.setNativeTextDecrypt(async (key, texts) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return await inner(key, texts);
        } finally {
            inFlight -= 1;
        }
    });
    const plain = Array.from({ length: 400 }, (_, i) => `note ${i} ` + 'текст '.repeat(200));
    const texts = await Promise.all(plain.map((p) => mod.encrypt(p)));
    const map = await quiet(() => mod.decryptBatch(texts));
    assert.equal(map.size, texts.length);
    assert.equal(maxInFlight, 1);
});

test('a text that starts with a version number is text; the oldest ciphertext formats still open', async () => {
    const masterKey = new Uint8Array(crypto.randomBytes(32));
    const locked = encryption().mod;
    const open = encryption({ masterKey }).mod;
    for (const text of ['v2.0 plan', 'v3.1: release', 'v2.', 'v3. shopping', 'v2.0.1 notes']) {
        for (const mod of [locked, open]) {
            assert.equal(mod.isMasterCiphertext(text), false, text);
            assert.equal(await mod.decrypt(text), text);
            assert.equal(await mod.decryptFromSync(text), text);
        }
    }

    open.setCryptoMode('e2ee');
    const v3 = (await open.encryptForSync('Привет')).replace(/^v3m\./, 'v3.');
    const { xchacha20poly1305 } = require('@noble/ciphers/chacha');
    const nonce = new Uint8Array(crypto.randomBytes(24));
    const hex = (bytes) => Buffer.from(bytes).toString('hex');
    const v2 = `v2.${hex(nonce)}.${hex(xchacha20poly1305(masterKey, nonce).encrypt(new Uint8Array(Buffer.from('Привет'))))}`;
    for (const text of [v3, v2]) {
        assert.equal(open.isMasterCiphertext(text), true);
        assert.equal(await open.decrypt(text), 'Привет');
        await assert.rejects(locked.decryptFromSync(text), /E2EE locked/);
        // The head of a stored recording ends before its nonce does.
        assert.equal(open.isMasterStoredHead(text.slice(0, 8)), true);
    }
    assert.equal(open.isV3StoredHead(v3.slice(0, 8)), true);
    assert.equal(open.isV3StoredHead(v2.slice(0, 8)), false);
    assert.equal(open.isMasterStoredHead('v3d.abcd'), false);

    // The same rule in SQL (DatabaseService: what is still under the master key).
    const source = fs.readFileSync(path.join(root, 'src/services/DatabaseService.ts'), 'utf8');
    const start = source.indexOf('const NONCE_GLOB');
    const code = source.slice(start, source.indexOf('/** SQL: one of the note', start));
    const underMasterKeySql = new Function(`${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText}; return underMasterKeySql;`)();
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    const found = (value) => !!db.prepare(`SELECT ${underMasterKeySql('c')} AS yes FROM (SELECT ? AS c)`).get(value).yes;
    for (const text of [v3, v2, 'v3m.aa.bb', 'v2m.aa.bb']) assert.equal(found(text), true, text);
    for (const text of ['v2.0 plan', 'v3.1: release', 'v3d.aa.bb', '']) assert.equal(found(text), false, text);
});
