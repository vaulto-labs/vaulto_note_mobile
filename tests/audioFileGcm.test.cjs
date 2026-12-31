// AudioFileGcm.java encrypts and decrypts audio files a piece at a time. Its
// files must be exactly what the JS side writes and reads (src/crypto/encryption.ts):
// the phone's `v3m.<hex nonce>.<hex GCM(base64)>` and the synced VAE1 bytes, so
// files already on phones, other devices and older app versions are unaffected.
// Both directions are checked against OpenSSL (node:crypto), which plays the JS
// side. Needs a JDK (javac); skipped without one. The same checks run on the iOS
// code (ios/VaultoNote/AudioFileGcm.swift) with AUDIO_GCM=swift, on a Mac with Xcode.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const outDir = path.join(root, '.test-build', 'audioFileGcm');

const findJavac = () => {
    const candidates = [
        process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', 'javac'),
        path.join(os.homedir(), '.cache', 'javacheck', 'jdk', 'bin', 'javac'),
    ].filter(Boolean);
    for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
    try {
        execFileSync('javac', ['-version'], { stdio: 'ignore' });
        return 'javac';
    } catch {
        return null;
    }
};

const swift = process.env.AUDIO_GCM === 'swift';
const javac = swift ? 'swiftc' : findJavac();
const java = javac === 'javac' ? 'java' : javac && path.join(path.dirname(javac), 'java');

let tmp;
const setup = () => {
    if (tmp) return;
    fs.mkdirSync(outDir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audiofilegcm-'));
    if (swift) {
        execFileSync('xcrun', ['swiftc', '-O', '-parse-as-library', '-o', path.join(outDir, 'cli'),
            path.join(root, 'ios/VaultoNote/AudioFileGcm.swift'), path.join(root, 'tests/fixtures/AudioFileGcmCli.swift')]);
        return;
    }
    execFileSync(javac, ['-d', outDir,
        path.join(root, 'android/app/src/main/java/com/vaultonotemobile/AudioFileGcm.java'),
        path.join(root, 'tests/fixtures/AudioFileGcmCli.java')]);
};

/** One JVM per batch: [[op, ...args], ...] -> results in order. */
const cli = () => (swift ? [path.join(outDir, 'cli'), []] : [java, ['-cp', outDir, 'com.vaultonotemobile.AudioFileGcmCli']]);
const runAll = (commands) => execFileSync(...cli(), {
    input: commands.map((args) => args.join('\t')).join('\n'),
    maxBuffer: 16 * 1024 * 1024,
}).toString().trim().split('\n').map((line) => JSON.parse(line));
const run = (...args) => runAll([args])[0];

let seq = 0;
const file = (name, data) => {
    const p = path.join(tmp, name === undefined ? `f${++seq}` : name);
    if (data !== undefined) fs.writeFileSync(p, data);
    return p;
};

// The JS side, played by OpenSSL.
const gcmEncrypt = (key, nonce, data) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
};
const gcmDecrypt = (key, nonce, data) => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
};
/** encrypt(base64) of src/crypto/encryption.ts. */
const jsLocal = (raw, key, prefix = 'v3m.') => {
    const nonce = crypto.randomBytes(12);
    return `${prefix}${nonce.toString('hex')}.${gcmEncrypt(key, nonce, Buffer.from(raw.toString('base64'), 'utf8')).toString('hex')}`;
};
/** decrypt() of the same: the base64 text inside. */
const jsLocalOpen = (text, key) => {
    const [, nonceHex, dataHex] = text.match(/^v3[md]?\.([0-9a-f]{24})\.([0-9a-f]+)$/);
    return gcmDecrypt(key, Buffer.from(nonceHex, 'hex'), Buffer.from(dataHex, 'hex')).toString('utf8');
};
const jsSync = (raw, key) => {
    const nonce = crypto.randomBytes(12);
    return Buffer.concat([Buffer.from('VAE1'), nonce, gcmEncrypt(key, nonce, raw)]);
};
const jsSyncOpen = (bytes, key) => {
    assert.equal(bytes.subarray(0, 4).toString(), 'VAE1');
    return gcmDecrypt(key, bytes.subarray(4, 16), bytes.subarray(16));
};
/** What Crypto.digestStringAsync(SHA256, base64) gave. */
const shaOfBase64 = (raw) => crypto.createHash('sha256').update(raw.toString('base64'), 'utf8').digest('hex');

const expectResult = (result, raw) => {
    assert.equal(result.sha256, shaOfBase64(raw));
    assert.equal(result.size, raw.length);
    assert.equal(result.head, raw.subarray(0, 48).toString('base64'));
};

const SIZES = [1, 2, 3, 4, 15, 16, 17, 47, 48, 49, 1000, 196607, 196608, 196609, 600_001];
const key = crypto.randomBytes(32);
const master = crypto.randomBytes(32);

test('a file encrypted here is the encrypt() text of its base64', { skip: !javac }, () => {
    setup();
    const cases = SIZES.map((size) => ({ size, raw: crypto.randomBytes(size), src: file(), dst: file() }));
    for (const c of cases) fs.writeFileSync(c.src, c.raw);
    const results = runAll(cases.map((c) => ['encrypt', c.src, c.dst, key.toString('hex'), 'v3d.']));
    cases.forEach((c, i) => {
        expectResult(results[i], c.raw);
        const text = fs.readFileSync(c.dst, 'utf8');
        assert.ok(text.startsWith('v3d.'));
        assert.equal(jsLocalOpen(text, key), c.raw.toString('base64'), `size ${c.size}`);
        assert.ok(!fs.existsSync(`${c.dst}.part`));
    });
});

test('a file the JS side encrypted is decrypted here, every prefix', { skip: !javac }, () => {
    setup();
    const cases = [];
    for (const size of SIZES) {
        for (const prefix of ['v3m.', 'v3d.', 'v3.']) {
            const raw = crypto.randomBytes(size);
            cases.push({ size, prefix, raw, src: file(undefined, jsLocal(raw, key, prefix)), dst: file() });
        }
    }
    const results = runAll(cases.map((c) => ['decrypt', c.src, c.dst, key.toString('hex')]));
    cases.forEach((c, i) => {
        expectResult(results[i], c.raw);
        assert.ok(fs.readFileSync(c.dst).equals(c.raw), `size ${c.size} ${c.prefix}`);
    });
});

test('a target that cannot be replaced is never deleted to make room', { skip: !javac }, () => {
    setup();
    const dst = file();
    fs.mkdirSync(dst);
    const src = file(undefined, jsLocal(crypto.randomBytes(100), key));
    assert.throws(() => execFileSync(...cli(), {
        input: ['reencrypt', src, dst, key.toString('hex'), master.toString('hex'), 'v3d.'].join('\t'), stdio: ['pipe', 'ignore', 'pipe'],
    }), /Cannot rename to the target file/);
    assert.ok(fs.existsSync(dst));
    assert.ok(!fs.existsSync(`${dst}.part`));
});

test('a wrong key or a damaged file leaves no output', { skip: !javac }, () => {
    setup();
    const raw = crypto.randomBytes(5000);
    const text = jsLocal(raw, key);
    const flipped = text.slice(0, 200) + (text[200] === '0' ? '1' : '0') + text.slice(201);
    const outs = [file(), file()];
    const results = runAll([
        ['decrypt', file(undefined, text), outs[0], crypto.randomBytes(32).toString('hex')],
        ['decrypt', file(undefined, flipped), outs[1], key.toString('hex')],
    ]);
    assert.deepEqual(results, [{ error: 'tag' }, { error: 'tag' }]);
    for (const out of outs) assert.ok(!fs.existsSync(out) && !fs.existsSync(`${out}.part`));
});

test('what it does not read is left to the JS side', { skip: !javac }, () => {
    setup();
    const text = jsLocal(crypto.randomBytes(300), key);
    const nonce = crypto.randomBytes(12);
    const cases = [
        text.replace(/^v3m\./, 'v2m.'), // XChaCha: JS only
        `${text}.extra`, // a further dot: the JS parser ignores what follows
        `${text}\n`, // trailing newline: odd length
        'plain text',
        `v3m.${'ab'.repeat(16)}.${'00'.repeat(40)}`, // 16-byte nonce
        // Ciphertext of text that is not base64: unsupported (JS decides), not a wrong tag.
        `v3m.${nonce.toString('hex')}.${gcmEncrypt(key, nonce, Buffer.from('not base64 at all!')).toString('hex')}`,
    ];
    const results = runAll(cases.map((bad) => ['decrypt', file(undefined, bad), file(), key.toString('hex')]));
    results.forEach((result, i) => assert.deepEqual(result, { error: 'unsupported' }, cases[i].slice(0, 40)));
});

test('upload: VAE1 under the master key, plain audio without one', { skip: !javac }, () => {
    setup();
    const cases = [1, 47, 48, 200_000].map((size) => {
        const raw = crypto.randomBytes(size);
        return { raw, src: file(undefined, jsLocal(raw, key)), framed: file(), plain: file() };
    });
    const results = runAll(cases.flatMap((c) => [
        ['upload', c.src, c.framed, key.toString('hex'), master.toString('hex')],
        ['upload', c.src, c.plain, key.toString('hex'), ''],
    ]));
    cases.forEach((c, i) => {
        expectResult(results[2 * i], c.raw);
        expectResult(results[2 * i + 1], c.raw);
        assert.ok(jsSyncOpen(fs.readFileSync(c.framed), master).equals(c.raw));
        assert.ok(fs.readFileSync(c.plain).equals(c.raw));
    });
});

test('download: VAE1 or plain audio becomes the phone format', { skip: !javac }, () => {
    setup();
    const cases = [1, 27, 28, 48, 200_000].map((size) => {
        const raw = crypto.randomBytes(size);
        // No E2EE on the account (enc_scheme 'none'): the bytes are the audio.
        const plainAudio = Buffer.concat([Buffer.from('RIFF'), raw]);
        return { raw, plainAudio, framed: file(undefined, jsSync(raw, master)), plain: file(undefined, plainAudio), a: file(), b: file() };
    });
    const framedBytes = jsSync(crypto.randomBytes(100), master);
    const asIs = file();
    const wrong = file();
    const results = runAll([
        ...cases.flatMap((c) => [
            ['download', c.framed, c.a, master.toString('hex'), key.toString('hex'), 'v3m.'],
            ['download', c.plain, c.b, '', key.toString('hex'), 'v3d.'],
        ]),
        // A blob stored without E2EE is the audio, whatever its first bytes.
        ['download', file(undefined, framedBytes), asIs, '', key.toString('hex'), 'v3d.'],
        ['download', file(undefined, framedBytes), wrong, crypto.randomBytes(32).toString('hex'), key.toString('hex'), 'v3m.'],
    ]);
    cases.forEach((c, i) => {
        expectResult(results[2 * i], c.raw);
        assert.equal(jsLocalOpen(fs.readFileSync(c.a, 'utf8'), key), c.raw.toString('base64'));
        expectResult(results[2 * i + 1], c.plainAudio);
        assert.equal(jsLocalOpen(fs.readFileSync(c.b, 'utf8'), key), c.plainAudio.toString('base64'));
    });
    expectResult(results.at(-2), framedBytes);
    assert.equal(jsLocalOpen(fs.readFileSync(asIs, 'utf8'), key), framedBytes.toString('base64'));
    assert.deepEqual(results.at(-1), { error: 'tag' });
    assert.ok(!fs.existsSync(wrong) && !fs.existsSync(`${wrong}.part`));
});

test('download: an E2EE blob without the VAE1 frame is rejected, not stored as plain audio', { skip: !javac }, () => {
    setup();
    const plainAudio = Buffer.concat([Buffer.from('RIFF'), crypto.randomBytes(5000)]);
    const outputs = [];
    const results = runAll([Buffer.alloc(0), Buffer.from('VAE1'), Buffer.from('VAE1' + 'x'.repeat(27)), plainAudio].map((bytes) => {
        const out = file();
        outputs.push(out);
        return ['download', file(undefined, bytes), out, master.toString('hex'), key.toString('hex'), 'v3m.'];
    }));
    results.forEach((result) => assert.deepEqual(result, { error: 'not_e2ee' }));
    outputs.forEach((out) => assert.ok(!fs.existsSync(out) && !fs.existsSync(`${out}.part`)));
});

test('re-encryption under a new key, in place, keeps the audio and its hash', { skip: !javac }, () => {
    setup();
    const raw = crypto.randomBytes(123_457);
    const enc = file(undefined, jsLocal(raw, key, 'v3d.'));
    expectResult(run('reencrypt', enc, enc, key.toString('hex'), master.toString('hex'), 'v3m.'), raw);
    const text = fs.readFileSync(enc, 'utf8');
    assert.ok(text.startsWith('v3m.'));
    assert.equal(jsLocalOpen(text, master), raw.toString('base64'));
});

test('re-encryption in place that fails leaves the file as it was', { skip: !javac }, () => {
    setup();
    const text = jsLocal(crypto.randomBytes(300_000), key);
    const damaged = `${text.slice(0, -1)}${text.endsWith('0') ? '1' : '0'}`;
    const files = [file(undefined, text), file(undefined, damaged)];
    const results = runAll([
        ['reencrypt', files[0], files[0], crypto.randomBytes(32).toString('hex'), master.toString('hex'), 'v3d.'],
        ['reencrypt', files[1], files[1], key.toString('hex'), master.toString('hex'), 'v3d.'],
    ]);
    assert.deepEqual(results, [{ error: 'tag' }, { error: 'tag' }]);
    [text, damaged].forEach((before, i) => {
        assert.equal(fs.readFileSync(files[i], 'utf8'), before);
        assert.ok(!fs.existsSync(`${files[i]}.part`));
    });
});

test('a long file round-trips (the 29 MB WAV of the report, scaled down)', { skip: !javac }, () => {
    setup();
    const raw = crypto.randomBytes(6 * 1024 * 1024 + 7);
    const [src, enc, plain] = [file(undefined, raw), file(), file()];
    const results = runAll([
        ['encrypt', src, enc, key.toString('hex'), 'v3m.'],
        ['decrypt', enc, plain, key.toString('hex')],
    ]);
    expectResult(results[0], raw);
    expectResult(results[1], raw);
    assert.equal(jsLocalOpen(fs.readFileSync(enc, 'utf8'), key), raw.toString('base64'));
    assert.ok(fs.readFileSync(plain).equals(raw));
});

test('GCM itself matches OpenSSL for any piece sizes and nonces (NIST vector included)', { skip: !javac || swift }, () => {
    setup();
    // NIST SP 800-38D / McGrew-Viega test case 14: AES-256, zero key and IV, one zero block.
    const nist = run('gcm', '00'.repeat(32), '00'.repeat(12), '00'.repeat(16), '');
    assert.equal(nist.sealed, 'cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919');
    assert.equal(nist.opened, true);
    const cases = [];
    const nonces = [crypto.randomBytes(12), Buffer.alloc(12, 0xff), Buffer.alloc(12, 0)];
    for (const nonce of nonces) {
        for (const size of [0, 1, 15, 16, 17, 31, 33, 100, 1000]) {
            const k = crypto.randomBytes(32);
            const plain = crypto.randomBytes(size);
            for (const pieces of ['', '1', '7,9,1', '15,1,16', '3,30,5,100']) cases.push({ k, nonce, plain, pieces });
        }
    }
    const results = runAll(cases.map((c) => ['gcm', c.k.toString('hex'), c.nonce.toString('hex'), c.plain.toString('hex'), c.pieces]));
    cases.forEach((c, i) => {
        assert.equal(results[i].sealed, gcmEncrypt(c.k, c.nonce, c.plain).toString('hex'), `${c.plain.length} ${c.pieces}`);
        assert.equal(results[i].opened, true);
    });
    assert.deepEqual(run('gcmlimit', '', ''), { refused: true });
});

test('a damaged or cut synced file, or a flipped last tag byte, leaves no output', { skip: !javac }, () => {
    setup();
    const raw = crypto.randomBytes(1000);
    const framed = jsSync(raw, master);
    const lastFlip = Buffer.from(framed);
    lastFlip[lastFlip.length - 1] ^= 1;
    const local = jsLocal(raw, key);
    const localFlip = local.slice(0, -1) + (local.at(-1) === '0' ? '1' : '0');
    const outs = [file(), file(), file()];
    const results = runAll([
        ['download', file(undefined, lastFlip), outs[0], master.toString('hex'), key.toString('hex'), 'v3m.'],
        ['download', file(undefined, framed.subarray(0, framed.length - 5)), outs[1], master.toString('hex'), key.toString('hex'), 'v3m.'],
        ['decrypt', file(undefined, localFlip), outs[2], key.toString('hex')],
    ]);
    assert.deepEqual(results, [{ error: 'tag' }, { error: 'tag' }, { error: 'tag' }]);
    for (const out of outs) assert.ok(!fs.existsSync(out) && !fs.existsSync(`${out}.part`));
});

test('upper-case hex is read too (the tag still decides)', { skip: !javac }, () => {
    setup();
    const raw = crypto.randomBytes(500);
    const text = jsLocal(raw, key);
    const upper = text.slice(0, 4) + text.slice(4).toUpperCase();
    const out = file();
    expectResult(run('decrypt', file(undefined, upper), out, key.toString('hex')), raw);
    assert.ok(fs.readFileSync(out).equals(raw));
});

test.after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});
