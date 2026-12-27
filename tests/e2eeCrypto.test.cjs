/**
 * Guards for the end-to-end encryption primitives: key bundles must round-trip,
 * a wrong secret must never unwrap, and the secret validators must agree with
 * the rules the UI advertises.
 *
 * Build first:
 *   npx tsc --ignoreConfig src/crypto/e2ee.ts --target ES2020 --module commonjs \
 *     --outDir .test-build/crypto --skipLibCheck --esModuleInterop
 */
const assert = require('node:assert/strict');
const test = require('node:test');
const nodeCrypto = require('node:crypto');

// expo-crypto is a native module; back it with the platform CSPRNG.
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'expo-crypto') {
        return {
            getRandomBytesAsync: async (length) => new Uint8Array(nodeCrypto.randomBytes(length)),
        };
    }
    return originalLoad.apply(this, arguments);
};

const {
    CIPHER_VERSION,
    DEFAULT_KDF_ITERATIONS,
    KEY_BUNDLE_VERSION,
    PASSPHRASE_MIN_LENGTH,
    PASSPHRASE_MIN_WORDS,
    clearMasterKey,
    generateRecoveryCode,
    getMasterKey,
    getSecretValidationError,
    hasMasterKey,
    isKeyBundle,
    isValidPassphrase,
    keyIdFromMasterKey,
    masterKeyFromRecoveryCode,
    subscribeMasterKey,
    normalizeSecretInput,
    recoveryCodeFromMasterKey,
    setMasterKey,
    unwrapMasterKey,
    unwrapMasterKeyAsync,
    wrapMasterKey,
    setNativePbkdf2,
} = require('../.test-build/crypto/e2ee.js');

const PASSPHRASE = 'correct horse battery staple';
const sameBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

// A single 32-byte key reused across the KDF-heavy cases keeps the suite quick.
const masterKey = new Uint8Array(nodeCrypto.randomBytes(32));

// --- recovery codes ---------------------------------------------------------

test('a generated recovery code is a 24-word BIP39 mnemonic', async () => {
    const code = await generateRecoveryCode();
    assert.equal(code.split(' ').length, 24);
});

test('the recovery code is the master key, so it round-trips both ways', async () => {
    const code = await generateRecoveryCode();
    const derived = masterKeyFromRecoveryCode(code);
    assert.equal(derived.length, 32);
    assert.equal(recoveryCodeFromMasterKey(derived), code);
});

test('a recovery code survives the casing and spacing a user pastes', async () => {
    const code = await generateRecoveryCode();
    const messy = `  ${code.toUpperCase().replace(/ /g, '   ')}  `;
    assert.ok(sameBytes(masterKeyFromRecoveryCode(messy), masterKeyFromRecoveryCode(code)));
});

test('a mnemonic with a broken checksum is rejected, not silently accepted', () => {
    assert.throws(
        () => masterKeyFromRecoveryCode('abandon abandon abandon abandon'),
        /Invalid recovery code format/,
    );
});

// --- key bundle wrap / unwrap ----------------------------------------------

test('a wrapped master key unwraps back to the same bytes', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    assert.ok(sameBytes(await unwrapMasterKeyAsync(bundle, PASSPHRASE), masterKey));
});

test('a native PBKDF2 is used when registered, and a failing one falls back to JS', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    let calls = 0;
    // Stand-in for the Android module: same bytes, from node's own PBKDF2.
    setNativePbkdf2(async (password, salt, iterations, dkLen) => {
        calls += 1;
        return new Uint8Array(nodeCrypto.pbkdf2Sync(Buffer.from(password), Buffer.from(salt), iterations, dkLen, 'sha256'));
    });
    const progress = [];
    try {
        assert.ok(sameBytes(await unwrapMasterKeyAsync(bundle, PASSPHRASE, (value) => progress.push(value)), masterKey));
        assert.ok(calls >= 1);
        assert.equal(progress[progress.length - 1], 1);
        setNativePbkdf2(async () => { throw new Error('module gone'); });
        assert.ok(sameBytes(await unwrapMasterKeyAsync(bundle, PASSPHRASE), masterKey));
        // A wrong secret still fails with the native path.
        setNativePbkdf2(async (password, salt, iterations, dkLen) =>
            new Uint8Array(nodeCrypto.pbkdf2Sync(Buffer.from(password), Buffer.from(salt), iterations, dkLen, 'sha256')));
        await assert.rejects(unwrapMasterKeyAsync(bundle, 'wrong horse battery staple'));
    } finally {
        setNativePbkdf2(null);
    }
});

test('the bundle advertises the parameters the app promises', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    assert.equal(bundle.version, KEY_BUNDLE_VERSION);
    assert.equal(bundle.kdf.name, 'PBKDF2-HMAC-SHA256');
    assert.equal(bundle.kdf.iterations, DEFAULT_KDF_ITERATIONS);
    assert.equal(bundle.wrap.name, 'AES-256-GCM');
    assert.equal(bundle.secret_mode, 'passphrase');
    assert.equal(bundle.kdf.salt.length, 32); // 16 bytes, hex
    assert.equal(bundle.wrap.nonce.length, 24); // 12 bytes, hex
});

test('two wraps of one key differ but commit to the same key_id', async () => {
    const first = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    const second = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    assert.notEqual(first.wrapped_key, second.wrapped_key, 'salt/nonce must not repeat');
    assert.equal(first.key_id, second.key_id);
    assert.equal(first.key_id, keyIdFromMasterKey(masterKey));
});

test('a wrong passphrase fails closed instead of returning garbage', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    await assert.rejects(
        () => unwrapMasterKeyAsync(bundle, 'correct horse battery stapleX'),
        /Invalid access key/,
    );
});

test('unwrapping tolerates the whitespace a keyboard adds around a passphrase', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    assert.ok(sameBytes(await unwrapMasterKeyAsync(bundle, `  ${PASSPHRASE}  `), masterKey));
});

test('the sync and async unwrap paths agree', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    assert.ok(sameBytes(unwrapMasterKey(bundle, PASSPHRASE), masterKey));
});

test('KDF progress is reported monotonically and ends at 1', async () => {
    const seen = [];
    await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase', (p) => seen.push(p));
    assert.ok(seen.length > 1, 'expected progress callbacks');
    assert.equal(seen[seen.length - 1], 1);
    for (let i = 1; i < seen.length; i++) {
        assert.ok(seen[i] >= seen[i - 1], `progress went backwards at ${i}`);
    }
});

// --- secret validation ------------------------------------------------------

test('a passphrase passes on length or on word count, not on neither', () => {
    assert.equal(isValidPassphrase('a'.repeat(PASSPHRASE_MIN_LENGTH)), true);
    assert.equal(isValidPassphrase('alpha beta gamma'), true, `${PASSPHRASE_MIN_WORDS} words is enough`);
    assert.equal(isValidPassphrase('short'), false);
    assert.equal(isValidPassphrase('   '), false);
});

test('one-letter tokens do not count towards the word minimum', () => {
    assert.equal(isValidPassphrase('a b c d'), false);
});

test('the validator names the right problem for each secret mode', async () => {
    assert.match(getSecretValidationError('', 'passphrase'), /Passphrase is required/);
    assert.match(getSecretValidationError('', 'recovery_code'), /Recovery code is required/);
    assert.match(getSecretValidationError('nope', 'recovery_code'), /Invalid recovery code/);
    assert.equal(getSecretValidationError(await generateRecoveryCode(), 'recovery_code'), null);
    assert.equal(getSecretValidationError(PASSPHRASE, 'passphrase'), null);
});

test('normalization strips zero-width characters that break a paste', () => {
    assert.equal(normalizeSecretInput('pass​phrase  here', 'passphrase'), 'passphrase here');
    assert.equal(normalizeSecretInput('  ALPHA   Beta ', 'recovery_code'), 'alpha beta');
});

// --- bundle shape validation ------------------------------------------------

const validBundle = {
    version: KEY_BUNDLE_VERSION,
    kdf: { name: 'PBKDF2-HMAC-SHA256', iterations: DEFAULT_KDF_ITERATIONS, salt: 'ab'.repeat(16) },
    wrap: { name: 'AES-256-GCM', nonce: 'cd'.repeat(12) },
    wrapped_key: 'ef'.repeat(48),
    created_at: new Date().toISOString(),
};

test('a well-formed bundle is recognized', () => {
    assert.equal(isKeyBundle(validBundle), true);
    assert.equal(isKeyBundle({ ...validBundle, key_id: 'a'.repeat(64) }), true);
    assert.equal(isKeyBundle({ ...validBundle, secret_mode: 'pin' }), true, 'legacy pin bundles still parse');
});

// NOTE: the `&&` chain in isKeyBundle short-circuits on a missing field, so it
// can return undefined rather than false. Every call site consumes it as a
// boolean, so these assert rejection rather than the literal `false`.
test('a malformed bundle is rejected rather than half-trusted', () => {
    assert.ok(!isKeyBundle(null));
    assert.ok(!isKeyBundle('v3'));
    assert.ok(!isKeyBundle({ ...validBundle, kdf: undefined }));
    assert.ok(!isKeyBundle({ ...validBundle, wrap: undefined }));
    assert.ok(!isKeyBundle({ ...validBundle, version: '3' }));
    assert.ok(!isKeyBundle({ ...validBundle, key_id: 'not-hex' }));
    assert.ok(!isKeyBundle({ ...validBundle, key_id: 'a'.repeat(63) }));
    assert.ok(!isKeyBundle({ ...validBundle, secret_mode: 'sms' }));
});

// --- in-memory master key ---------------------------------------------------

test('the master key is held only in memory and can be cleared', () => {
    clearMasterKey();
    assert.equal(hasMasterKey(), false);
    assert.equal(getMasterKey(), null);

    setMasterKey(masterKey);
    assert.equal(hasMasterKey(), true);
    assert.ok(sameBytes(getMasterKey(), masterKey));

    clearMasterKey();
    assert.equal(hasMasterKey(), false);
});

test('the cipher version the notes are tagged with is v3', () => {
    assert.equal(CIPHER_VERSION, 'v3');
});

// --- the specialised PBKDF2 ---------------------------------------------------

test('the fast PBKDF2 gives the same bytes as Node and noble', async () => {
    const { pbkdf2Sha256Async } = require('../.test-build/crypto/pbkdf2Sha256.js');
    const { pbkdf2 } = require('@noble/hashes/pbkdf2');
    const { sha256 } = require('@noble/hashes/sha256');
    const cases = [
        ['claude e2e test passphrase', '00112233445566778899aabbccddeeff', 1, 32],
        ['p', 's', 2, 32],
        ['пароль из трёх слов', 'salt', 1000, 32],
        ['x'.repeat(100), 'a long key is hashed first', 50, 32],
        ['password', 'salt', 3, 70],
        ['', 'empty password', 10, 32],
    ];
    for (const [password, salt, iterations, dkLen] of cases) {
        const P = Buffer.from(password);
        const S = Buffer.from(salt);
        const fast = Buffer.from(await pbkdf2Sha256Async(P, S, iterations, dkLen));
        assert.ok(fast.equals(nodeCrypto.pbkdf2Sync(P, S, iterations, dkLen, 'sha256')), `${password}/${iterations}`);
        assert.ok(fast.equals(Buffer.from(pbkdf2(sha256, P, S, { c: iterations, dkLen }))));
    }
});

test('the fast PBKDF2 pauses for the UI and reports progress up to 1', async () => {
    const { pbkdf2Sha256Async } = require('../.test-build/crypto/pbkdf2Sha256.js');
    let clock = 0;
    let pauses = 0;
    const seen = [];
    await pbkdf2Sha256Async(Buffer.from('p'), Buffer.from('s'), 5000, 32, {
        onProgress: (p) => seen.push(p),
        pause: async () => { pauses++; },
        sliceMs: 10,
        now: () => (clock += 5),
    });
    assert.ok(pauses > 0, 'expected pauses');
    assert.equal(seen[seen.length - 1], 1);
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1]);
});

test('unlock progress spans every spelling of the secret without going back', async () => {
    const bundle = await wrapMasterKey(masterKey, PASSPHRASE, 'passphrase');
    const seen = [];
    // Three spellings (raw, trimmed, normalized): a wrong secret tries them all.
    await assert.rejects(() => unwrapMasterKeyAsync(bundle, ' wrong   passphrase here ', (p) => seen.push(p)));
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], `went back at ${i}`);
    assert.ok(seen[seen.length - 1] > 0.99);
});

test('the key in use, read from the device again, stays the same object and nothing is read anew', () => {
    clearMasterKey();
    const events = [];
    const unsubscribe = subscribeMasterKey((available) => events.push(available));
    try {
        const first = new Uint8Array(nodeCrypto.randomBytes(32));
        setMasterKey(first);
        setMasterKey(Uint8Array.from(first));
        assert.equal(getMasterKey(), first);
        assert.deepEqual(events, [true]);
        // Another key replaces it, whichever byte differs; so does no key.
        for (const index of [0, 31]) {
            const other = Uint8Array.from(first);
            other[index] ^= 1;
            setMasterKey(other);
            assert.equal(getMasterKey(), other);
            setMasterKey(first);
        }
        setMasterKey(first.slice(0, 31));
        assert.equal(getMasterKey().length, 31);
        clearMasterKey();
        assert.equal(hasMasterKey(), false);
        // After a lock the same key is news again.
        events.length = 0;
        setMasterKey(first);
        assert.deepEqual(events, [true]);
    } finally {
        unsubscribe();
        clearMasterKey();
    }
});
