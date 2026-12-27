const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const axios = require('axios');

const build = path.join(__dirname, '..', '.test-build', 'launchDeadline');
const { withRequestDeadline, installRequestDeadline } = require(path.join(build, 'requestDeadline.js'));
const { isBootReady, notesHydratedMark, BOOT_TIMEOUT_MS, BOOT_HARD_TIMEOUT_MS } = require(path.join(build, 'bootGate.js'));

// A dead network: Wi-Fi is up, the request goes out and nothing ever comes back
// (the native call sits in OkHttp's queue or in a DNS lookup, so the native
// timeout never fires either).
const neverAnswers = (seen) => (config) => {
    seen.push(config);
    return new Promise(() => {});
};

test('a request that never answers fails as a timeout, and the native call is cancelled', async () => {
    const seen = [];
    const adapter = withRequestDeadline(neverAnswers(seen), 20);
    const started = Date.now();
    await assert.rejects(adapter({ timeout: 50, headers: {} }), (error) => {
        assert.equal(error.code, 'ECONNABORTED');
        assert.match(error.message, /timeout of 50ms exceeded/);
        return true;
    });
    const took = Date.now() - started;
    assert.ok(took >= 60 && took < 1000, `took ${took} ms`);
    assert.equal(seen[0].signal.aborted, true);
});

test('through an axios instance: the launch check gives up instead of hanging', async () => {
    const seen = [];
    const instance = installRequestDeadline(axios.create({ timeout: 40, adapter: neverAnswers(seen) }), 10);
    await assert.rejects(instance.get('https://api.example.invalid/e2ee/state'), (error) => {
        assert.equal(axios.isAxiosError(error), true);
        assert.equal(error.code, 'ECONNABORTED');
        return true;
    });
    // A shorter per-request timeout (the launch checks pass 5 s) is the one used.
    await assert.rejects(instance.get('/x', { timeout: 15 }), { code: 'ECONNABORTED' });
});

test('an answer in time passes through untouched', async () => {
    const instance = installRequestDeadline(axios.create({
        timeout: 1000,
        adapter: async (config) => ({ data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config }),
    }));
    const response = await instance.get('/ok');
    assert.deepEqual(response.data, { ok: true });
});

test('the native error wins when it comes first (a working network behaves as before)', async () => {
    const adapter = withRequestDeadline(async () => { throw Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }); }, 10);
    await assert.rejects(adapter({ timeout: 1000, headers: {} }), { code: 'ERR_NETWORK' });
});

test('requests without a timeout are left alone (long uploads)', async () => {
    let called = false;
    const adapter = withRequestDeadline(async (config) => {
        called = true;
        assert.equal(config.signal, undefined);
        return { data: 1, status: 200, statusText: 'OK', headers: {}, config };
    }, 10);
    const response = await adapter({ timeout: 0, headers: {} });
    assert.equal(called, true);
    assert.equal(response.data, 1);
});

test("a caller's own abort still reaches the native call", async () => {
    const seen = [];
    const outer = new AbortController();
    const adapter = withRequestDeadline(neverAnswers(seen), 10);
    const pending = adapter({ timeout: 60, headers: {}, signal: outer.signal });
    outer.abort();
    assert.equal(seen[0].signal.aborted, true);
    await assert.rejects(pending, { code: 'ECONNABORTED' });
});

const base = {
    authLoading: false,
    encryptionLoading: false,
    isHydrated: true,
    isInitialSyncComplete: true,
    hasLocalNotes: true,
    listAwaitsKey: false,
    hasUserId: true,
    bootTimedOut: false,
    bootHardTimedOut: false,
};

test('the splash waits for local state only briefly, never for the network for good', () => {
    assert.equal(isBootReady(base), true);
    // The encryption check is still asking the server (dead network).
    const hung = { ...base, encryptionLoading: true, isInitialSyncComplete: false };
    assert.equal(isBootReady(hung), false);
    assert.equal(isBootReady({ ...hung, bootTimedOut: true }), false);
    assert.equal(isBootReady({ ...hung, bootTimedOut: true, bootHardTimedOut: true }), true);
    // Even the first local read: the app opens and fills in.
    assert.equal(isBootReady({ ...base, isHydrated: false, bootHardTimedOut: true }), true);
    // The stored session (device only) is always waited for: no wrong first screen.
    assert.equal(isBootReady({ ...base, authLoading: true, bootHardTimedOut: true }), false);
    assert.ok(BOOT_HARD_TIMEOUT_MS > BOOT_TIMEOUT_MS && BOOT_HARD_TIMEOUT_MS <= 15000);
});

test('the first sync, a key or a session are not waited for past the soft timeout', () => {
    assert.equal(isBootReady({ ...base, hasLocalNotes: false, isInitialSyncComplete: false }), false);
    assert.equal(isBootReady({ ...base, hasLocalNotes: false, isInitialSyncComplete: false, bootTimedOut: true }), true);
    assert.equal(isBootReady({ ...base, listAwaitsKey: true }), false);
    assert.equal(isBootReady({ ...base, listAwaitsKey: true, bootTimedOut: true }), true);
    assert.equal(isBootReady({ ...base, hasUserId: false, bootTimedOut: true }), true);
});

// The launch as a whole: the encryption check asks the server with a 5 s
// timeout (here 50 ms) through a client whose calls never answer; the splash
// decision follows the same clocks as App (here scaled down).
test('a launch on a dead network finishes: the check times out and the splash goes', async () => {
    const client = installRequestDeadline(axios.create({ timeout: 300, adapter: neverAnswers([]) }), 20);
    let encryptionLoading = true;
    const encryptionCheck = client.get('/e2ee/state', { timeout: 50 })
        .catch(() => null)
        .then(() => client.get('/e2ee/master-key', { timeout: 50 }).catch(() => null))
        .finally(() => { encryptionLoading = false; });
    let splashGone = false;
    const started = Date.now();
    await new Promise((resolve) => {
        const tick = setInterval(() => {
            const elapsed = Date.now() - started;
            if (isBootReady({
                ...base,
                encryptionLoading,
                isInitialSyncComplete: false,
                bootTimedOut: elapsed > 60,
                bootHardTimedOut: elapsed > 120,
            })) {
                splashGone = true;
                clearInterval(tick);
                resolve();
            } else if (elapsed > 2000) {
                clearInterval(tick);
                resolve();
            }
        }, 5);
    });
    assert.equal(splashGone, true);
    assert.ok(Date.now() - started < 1000);
    await encryptionCheck;
    assert.equal(encryptionLoading, false);
});

const { settleWithin } = require(path.join(build, 'requestDeadline.js'));

test('settleWithin: an answer in time wins, a hang gives way, a rejection passes through', async () => {
    assert.equal(await settleWithin(Promise.resolve('bundle'), 50, () => 'late'), 'bundle');
    // No time left: an answer already there still wins over "late".
    assert.equal(await settleWithin(Promise.resolve('bundle'), -100, () => 'late'), 'bundle');
    const started = Date.now();
    assert.equal(await settleWithin(new Promise(() => {}), 30, () => 'late'), 'late');
    assert.ok(Date.now() - started < 500);
    assert.equal(await settleWithin(new Promise(() => {}), -5, () => 'late'), 'late');
    await assert.rejects(settleWithin(Promise.reject(new Error('boom')), 50, () => 'late'), /boom/);
});

// EncryptionContext asks for the state and the bundle together: when the state
// times out (dead network), the bundle is not given another full timeout.
test('the launch encryption checks overlap: a dead network costs one timeout, not two', async () => {
    const client = installRequestDeadline(axios.create({ timeout: 300, adapter: neverAnswers([]) }), 10);
    const LAUNCH = 60;
    const started = Date.now();
    const bundleAt = Date.now();
    const bundle = client.get('/e2ee/master-key').then((r) => ({ bundle: r.data }), (error) => ({ error }));
    await client.get('/e2ee/state', { timeout: LAUNCH }).catch(() => null);
    const answer = await settleWithin(bundle, LAUNCH - (Date.now() - bundleAt), () => ({ error: new Error('late') }));
    assert.ok('error' in answer);
    const took = Date.now() - started;
    assert.ok(took < LAUNCH * 2, `took ${took} ms`);
});

test('notes_hydrated marks the read of the account, not the empty one before the session is known', () => {
    // At launch the notes hydrate at once with no user (empty), while the session is read.
    assert.equal(notesHydratedMark({ authLoading: true, isHydrated: true, hasUserId: false, notes: 0, locked: 0 }), null);
    // The session is there, its notes are still being read.
    assert.equal(notesHydratedMark({ authLoading: false, isHydrated: false, hasUserId: true, notes: 0, locked: 0 }), null);
    assert.equal(notesHydratedMark({ authLoading: false, isHydrated: true, hasUserId: true, notes: 41, locked: 2 }), 'notes=41 locked=2');
    // Signed out: still marked once, and says why there are none.
    assert.equal(notesHydratedMark({ authLoading: false, isHydrated: true, hasUserId: false, notes: 0, locked: 0 }), 'notes=0 locked=0 signed_out');
});
