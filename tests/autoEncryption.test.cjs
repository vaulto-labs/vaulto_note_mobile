// Automatic end-to-end setup: every way an attempt can end, and whether note
// uploads stay held. A failed setup must never let an account that should be
// encrypted by default upload its notes in plain text.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const auto = require(path.join(__dirname, '..', '.test-build', 'autoEncryption', 'autoEncryption.js'));

const NEVER = { enc_mode: 'off', key_epoch: 0, vault_generation: 0, transition_state: null };
const offline = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });

function deps(overrides = {}) {
    const calls = [];
    let encrypted = false;
    let migration = false;
    const base = {
        optedOut: async () => false,
        migrationPending: async () => migration,
        online: async () => true,
        fetchState: async () => NEVER,
        stillCurrent: () => true,
        enable: async () => { calls.push('enable'); encrypted = true; },
        markOptedOut: async () => { calls.push('opt_out'); },
        encryptedNow: () => encrypted,
        onError: () => calls.push('error'),
    };
    const d = { ...base, ...overrides };
    return { d, calls, setMigration: (v) => { migration = v; }, setEncrypted: (v) => { encrypted = v; } };
}

test('verdict: never encrypted is enabled; used before is left off; e2ee is left; no answer waits', () => {
    assert.equal(auto.autoEncryptionVerdict(NEVER), 'enable');
    assert.equal(auto.autoEncryptionVerdict({ enc_mode: 'off' }), 'enable');
    assert.equal(auto.autoEncryptionVerdict({ ...NEVER, key_epoch: 2 }), 'opt_out');
    assert.equal(auto.autoEncryptionVerdict({ ...NEVER, vault_generation: 1 }), 'opt_out');
    assert.equal(auto.autoEncryptionVerdict({ ...NEVER, enc_mode: 'e2ee', key_epoch: 1 }), 'leave');
    assert.equal(auto.autoEncryptionVerdict(null), 'wait');
    // Another device is turning encryption on: neither enable twice nor opt out for good.
    assert.equal(auto.autoEncryptionVerdict({ ...NEVER, transition_state: 'enabling' }), 'wait');
});

test('hold: only a signed-in, syncing, unencrypted account with no decision yet', () => {
    const base = { signedIn: true, syncOn: true, cryptoMode: 'local', migrationPending: false, resetRecoveryPending: false, optedOut: false };
    assert.equal(auto.shouldHoldUploadsForAutoEncryption(base), true);
    assert.equal(auto.shouldHoldUploadsForAutoEncryption({ ...base, optedOut: true }), false, 'turned off by the user: syncs as before');
    assert.equal(auto.shouldHoldUploadsForAutoEncryption({ ...base, cryptoMode: 'e2ee' }), false);
    assert.equal(auto.shouldHoldUploadsForAutoEncryption({ ...base, syncOn: false }), false);
    assert.equal(auto.shouldHoldUploadsForAutoEncryption({ ...base, signedIn: false }), false);
    assert.equal(auto.shouldHoldUploadsForAutoEncryption({ ...base, migrationPending: true }), false, 'the pending setup holds sync itself');
    assert.equal(auto.shouldHoldUploadsForAutoEncryption({ ...base, resetRecoveryPending: true }), false);
});

test('success: enabled, done', async () => {
    const { d, calls } = deps();
    assert.equal(await auto.attemptAutoEncryption(d), 'done');
    assert.deepEqual(calls, ['enable']);
});

test('offline: no request, stays held', async () => {
    let asked = 0;
    const { d, calls } = deps({ online: async () => false, fetchState: async () => { asked++; return NEVER; } });
    assert.equal(await auto.attemptAutoEncryption(d), 'retry');
    assert.equal(asked, 0);
    assert.deepEqual(calls, []);
});

test('state request fails (network, 5xx, timeout): stays held, not opted out', async () => {
    const { d, calls } = deps({ fetchState: async () => { throw offline(); } });
    assert.equal(await auto.attemptAutoEncryption(d), 'retry');
    assert.deepEqual(calls, ['error']);
});

test('unusable state answer: stays held', async () => {
    const { d } = deps({ fetchState: async () => null });
    assert.equal(await auto.attemptAutoEncryption(d), 'retry');
});

test('enable fails before anything was persisted (key store, server): stays held', async () => {
    const { d, calls } = deps({ enable: async () => { throw new Error('keystore unavailable'); } });
    assert.equal(await auto.attemptAutoEncryption(d), 'retry');
    assert.deepEqual(calls, ['error']);
});

test('enable fails after its setup was persisted: the setup holds sync itself, done', async () => {
    const h = deps();
    h.d.enable = async () => { h.setMigration(true); throw new Error('publish failed'); };
    assert.equal(await auto.attemptAutoEncryption(h.d), 'done');
});

test('enable hits another device that turned encryption on first: adopted, done', async () => {
    const h = deps();
    h.d.enable = async () => { h.setEncrypted(true); throw new Error('conflict'); };
    assert.equal(await auto.attemptAutoEncryption(h.d), 'done');
});

test('encrypted before and turned off: remembered as opted out, done', async () => {
    const { d, calls } = deps({ fetchState: async () => ({ ...NEVER, key_epoch: 3, vault_generation: 1 }) });
    assert.equal(await auto.attemptAutoEncryption(d), 'done');
    assert.deepEqual(calls, ['opt_out']);
});

test('already encrypted on the server: left to the normal load, done', async () => {
    const { d, calls } = deps({ fetchState: async () => ({ ...NEVER, enc_mode: 'e2ee', key_epoch: 1 }) });
    assert.equal(await auto.attemptAutoEncryption(d), 'done');
    assert.deepEqual(calls, []);
});

test('opted out or a pending setup: nothing is asked, done', async () => {
    assert.equal(await auto.attemptAutoEncryption(deps({ optedOut: async () => true }).d), 'done');
    const h = deps();
    h.setMigration(true);
    assert.equal(await auto.attemptAutoEncryption(h.d), 'done');
});

test('the account changed meanwhile: stale, neither released nor retried', async () => {
    let current = true;
    const { d, calls } = deps({ stillCurrent: () => current, fetchState: async () => { current = false; return NEVER; } });
    assert.equal(await auto.attemptAutoEncryption(d), 'stale');
    assert.deepEqual(calls, []);
    current = true;
    const failing = deps({ stillCurrent: () => current, enable: async () => { current = false; throw new Error('x'); } });
    assert.equal(await auto.attemptAutoEncryption(failing.d), 'stale');
});

test('retry delays grow and are capped', () => {
    assert.equal(auto.autoEncryptionRetryDelayMs(1), 15_000);
    assert.equal(auto.autoEncryptionRetryDelayMs(2), 30_000);
    assert.equal(auto.autoEncryptionRetryDelayMs(0), 15_000);
    assert.equal(auto.autoEncryptionRetryDelayMs(20), 300_000);
});
