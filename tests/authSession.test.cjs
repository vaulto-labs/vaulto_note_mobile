// The production API client (src/api/client.ts, tokenRefresh.ts) and the E2EE
// API (src/api/e2ee.ts) against a fake gateway: real axios, a fake adapter, a
// fake token store. Prod logs (17 Dec 2026): ~30% of /e2ee/state and
// /e2ee/master-key answered 401 to an expired token, the app read that as "older
// server" and ran its launch checks blind. Run: npm run test:auth-session
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');
const axios = require('axios');

const root = path.resolve(__dirname, '..');

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (name, expMs) => `${b64url({ alg: 'HS256' })}.${b64url({ sub: name, ...(expMs ? { exp: Math.floor(expMs / 1000) } : {}) })}.sig-${name}`;

const STATE = { enc_mode: 'e2ee', key_epoch: 3, vault_generation: 1, transition_state: null };
const BUNDLE = { key_id: 'k1', created_at: '2026-12-01T00:00:00Z' };

/**
 * gateway(request) -> { status, data }. `valid` is the set of access tokens the
 * gateway accepts; anything else is "Invalid credentials", as in production.
 */
function app({ token, refreshToken = 'refresh-1', guest = false, refreshAnswer, guestRenewal = false } = {}) {
    const store = new Map([['token', token], ['refresh', refreshToken]]);
    const removed = [];
    const calls = [];
    let refreshes = 0;
    let unauthorized = 0;
    let guestRenewals = 0;
    const valid = new Set([token]);
    const fresh = jwt('fresh', Date.now() + 30 * 60_000);

    const storage = {
        getToken: async () => store.get('token') ?? null,
        setToken: async (v) => { store.set('token', v); },
        removeToken: async () => { removed.push('token'); store.delete('token'); },
        getRefreshToken: async () => store.get('refresh') ?? null,
        setRefreshToken: async (v) => { store.set('refresh', v); },
        removeRefreshToken: async () => { removed.push('refresh'); store.delete('refresh'); },
        // Anything else touching storage (keys, bundles, modes) fails the test.
    };

    const gateway = (config) => {
        const url = config.url.replace(/^https:\/\/[^/]+/, '');
        if (url === '/auth/refresh') {
            refreshes += 1;
            if (refreshAnswer) return refreshAnswer;
            valid.add(fresh);
            return { status: 200, data: { access_token: fresh, refresh_token: `refresh-${refreshes + 1}` } };
        }
        const auth = String(config.headers?.Authorization ?? '').replace(/^Bearer /, '');
        calls.push(`${config.method.toUpperCase()} ${url} ${auth === fresh ? 'fresh' : auth === token ? 'old' : auth ? auth.split('.').pop() : 'none'}`);
        if (!valid.has(auth) || (auth === token && config.expired)) {
            return { status: 401, data: { detail: 'Invalid credentials' } };
        }
        if (guest) return { status: 401, data: { detail: 'Authentication required to access encryption state' } };
        if (url === '/e2ee/state') return { status: 200, data: STATE };
        if (url === '/e2ee/master-key') return { status: 200, data: BUNDLE };
        return { status: 404, data: { detail: 'Not Found' } };
    };

    const adapter = async (config) => {
        const { status, data } = await (gatewayOverride ? gatewayOverride(config, gateway) : gateway(config));
        const response = { status, data, statusText: String(status), headers: {}, config, request: {} };
        const ok = config.validateStatus ? config.validateStatus(status) : status >= 200 && status < 300;
        if (ok) return response;
        throw new axios.AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, {}, response);
    };
    let gatewayOverride = null;

    const cache = new Map();
    const events = { subscribe: () => () => {}, emit: () => { unauthorized += 1; } };
    const overrides = {
        'react-native': { Platform: { OS: 'android' } },
        [path.join(root, 'src/utils/storage.ts')]: { storage },
        [path.join(root, 'src/utils/env.ts')]: { API_URL: 'https://api.test', AUTH_API_URL: 'https://api.test' },
        [path.join(root, 'src/utils/authEvents.ts')]: { onUnauthorized: events },
        [path.join(root, 'src/crypto/e2ee.ts')]: {},
        // A guest signed in again with its device key: the same guest, a new token.
        [path.join(root, 'src/api/guestSession.ts')]: {
            renewGuestSession: async () => {
                if (!guestRenewal) return null;
                guestRenewals += 1;
                const renewed = jwt('guest-renewed', Date.now() + 30 * 60_000);
                valid.add(renewed);
                store.set('token', renewed);
                return renewed;
            },
        },
    };
    const axiosWithAdapter = Object.assign(Object.create(axios), {
        create: (config = {}) => axios.create({ ...config, adapter }),
        post: (url, data, config = {}) => axios.post(url, data, { ...config, adapter }),
        isAxiosError: axios.isAxiosError,
    });
    axiosWithAdapter.default = axiosWithAdapter;
    overrides.axios = axiosWithAdapter;

    function load(file) {
        const resolved = path.resolve(root, file);
        if (overrides[resolved]) return overrides[resolved];
        if (cache.has(resolved)) return cache.get(resolved).exports;
        const module = { exports: {} };
        cache.set(resolved, module);
        const localRequire = createRequire(resolved);
        const requireApp = (request) => {
            if (overrides[request]) return overrides[request];
            if (request.startsWith('.')) {
                const base = path.resolve(path.dirname(resolved), request);
                if (overrides[base + '.ts']) return overrides[base + '.ts'];
                for (const suffix of ['.ts', '.tsx']) {
                    if (fs.existsSync(base + suffix)) return load(base + suffix);
                }
            }
            return localRequire(request);
        };
        const source = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
            fileName: resolved,
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
        }).outputText;
        vm.runInThisContext(`(function(require, module, exports) { ${source}\n})`, { filename: resolved })(requireApp, module, module.exports);
        return module.exports;
    }

    return {
        e2ee: () => load('src/api/e2ee.ts').e2eeApi,
        store, removed, calls,
        setGateway: (fn) => { gatewayOverride = fn; },
        accept: (accessToken) => { valid.add(accessToken); },
        get refreshes() { return refreshes; },
        get unauthorized() { return unauthorized; },
        get guestRenewals() { return guestRenewals; },
    };
}

const quiet = async (fn) => {
    const { log, error, warn } = console;
    console.log = console.error = console.warn = () => {};
    try { return await fn(); } finally { Object.assign(console, { log, error, warn }); }
};

test('an expired token on /e2ee/state is renewed and the real state comes back (not "older server")', async () => {
    // A token without exp: only the server can tell it expired (the 401 path).
    const a = app({ token: jwt('old') });
    a.setGateway((config, gateway) => gateway({ ...config, expired: true }));
    const state = await quiet(() => a.e2ee().fetchState(null, 5000));
    assert.equal(state?.enc_mode, 'e2ee');
    assert.equal(state?.key_epoch, 3);
    assert.equal(a.refreshes, 1);
    assert.deepEqual(a.calls, ['GET /e2ee/state old', 'GET /e2ee/state fresh']);
    assert.deepEqual(a.removed, [], 'the session is kept');
    assert.equal(a.unauthorized, 0);
});

test('the key bundle is fetched the same way after an expired token', async () => {
    const a = app({ token: jwt('old') });
    a.setGateway((config, gateway) => gateway({ ...config, expired: true }));
    const bundle = await quiet(() => a.e2ee().fetchKeyBundle());
    assert.deepEqual(bundle, BUNDLE);
    assert.equal(a.refreshes, 1);
});

test('a token known to be expiring is renewed before the launch checks go out, once for all of them', async () => {
    const a = app({ token: jwt('old', Date.now() + 20_000) });
    const e2ee = a.e2ee();
    const [state, bundle] = await quiet(() => Promise.all([e2ee.fetchState(null, 5000), e2ee.fetchKeyBundle(5000)]));
    assert.equal(state?.enc_mode, 'e2ee');
    assert.deepEqual(bundle, BUNDLE);
    assert.equal(a.refreshes, 1, 'one shared refresh');
    assert.deepEqual(a.calls.sort(), ['GET /e2ee/master-key fresh', 'GET /e2ee/state fresh']);
});

test('a token with time left is sent as it is', async () => {
    const a = app({ token: jwt('old', Date.now() + 20 * 60_000) });
    await quiet(() => a.e2ee().fetchState());
    assert.equal(a.refreshes, 0);
    assert.deepEqual(a.calls, ['GET /e2ee/state old']);
});

test('a session that cannot be renewed throws (never "older server") and drops only the tokens', async () => {
    const a = app({ token: jwt('old'), refreshAnswer: { status: 401, data: { detail: 'Invalid refresh token' } } });
    a.setGateway((config, gateway) => gateway({ ...config, expired: true }));
    await quiet(() => assert.rejects(a.e2ee().fetchState(), (error) => error?.response?.status === 401));
    assert.equal(a.unauthorized, 1, 'the usual sign-out path, as for every other request');
    assert.deepEqual(a.removed.sort(), ['refresh', 'token'], 'nothing but the tokens is touched');
});

test('offline during the renewal keeps the session', async () => {
    const a = app({ token: jwt('old'), refreshAnswer: { status: 503, data: {} } });
    a.setGateway((config, gateway) => gateway({ ...config, expired: true }));
    await quiet(() => assert.rejects(a.e2ee().fetchState()));
    assert.equal(a.unauthorized, 0);
    assert.deepEqual(a.removed, []);
});

test('a guest gets "no encryption state" without a refresh and without losing the guest session', async () => {
    const a = app({ token: jwt('guest'), refreshToken: null, guest: true });
    const e2ee = a.e2ee();
    assert.equal(await quiet(() => e2ee.fetchState()), null);
    assert.equal(await quiet(() => e2ee.fetchKeyBundle()), null);
    assert.deepEqual(await quiet(() => e2ee.fetchConfig()), { custody_mode: 'standard' });
    assert.equal(a.refreshes, 0);
    assert.equal(a.unauthorized, 0);
    assert.deepEqual(a.removed, []);
});

test('a guest whose token the server no longer accepts is signed in again quietly, the session kept', async () => {
    const a = app({ token: jwt('guest'), refreshToken: null, guestRenewal: true });
    a.setGateway((config, gateway) => gateway({ ...config, expired: true }));
    const state = await quiet(() => a.e2ee().fetchState(null, 5000));
    assert.equal(state?.enc_mode, 'e2ee');
    assert.equal(a.guestRenewals, 1);
    assert.equal(a.refreshes, 0, 'no refresh token to spend');
    assert.equal(a.unauthorized, 0, 'no reset of the session');
    assert.deepEqual(a.removed, []);
    assert.deepEqual(a.calls, ['GET /e2ee/state old', 'GET /e2ee/state sig-guest-renewed']);
});

test('a guest token known to be expiring is renewed before the request goes out', async () => {
    const a = app({ token: jwt('guest', Date.now() + 20_000), refreshToken: null, guestRenewal: true });
    const state = await quiet(() => a.e2ee().fetchState(null, 5000));
    assert.equal(state?.enc_mode, 'e2ee');
    assert.equal(a.guestRenewals, 1);
    assert.deepEqual(a.calls, ['GET /e2ee/state sig-guest-renewed']);
});

test('a guest renewal that fails falls back to the old path (a new guest session), once', async () => {
    const a = app({ token: jwt('guest'), refreshToken: null, guestRenewal: false });
    a.setGateway((config, gateway) => gateway({ ...config, expired: true }));
    await quiet(() => assert.rejects(a.e2ee().fetchState()));
    assert.equal(a.unauthorized, 1);
});

test('a future gateway answering 403 account_required is read the same way', async () => {
    const a = app({ token: jwt('guest'), refreshToken: null });
    a.setGateway(() => ({ status: 403, data: { detail: { reason: 'account_required' } } }));
    assert.equal(await quiet(() => a.e2ee().fetchState()), null);
    assert.equal(a.unauthorized, 0);
});

test('an older server without the endpoints still reads as such (404/405)', async () => {
    for (const status of [404, 405]) {
        const a = app({ token: jwt('old') });
        a.setGateway(() => ({ status, data: {} }));
        const e2ee = a.e2ee();
        assert.equal(await quiet(() => e2ee.fetchState()), null);
        assert.equal(await quiet(() => e2ee.fetchKeyBundle()), null);
        assert.equal(a.refreshes, 0);
    }
});

// R8: a refresh still in flight when the person signs out or signs in to
// another account must not write the old account's tokens over the new ones.
const heldRefresh = (a) => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    a.setGateway(async (config, gateway) => {
        if (config.url.endsWith('/auth/refresh')) {
            started();
            await held;
        }
        return gateway({ ...config, expired: true });
    });
    return { started: startedPromise, release: () => release() };
};

test('R8: a refresh that finishes after a sign-in to another account keeps that account', async () => {
    const a = app({ token: jwt('old') });
    const hold = heldRefresh(a);
    const request = quiet(() => a.e2ee().fetchState(null, 5000));
    await hold.started;
    // Account B signs in while account A's refresh is on the wire.
    const accountB = jwt('B', Date.now() + 30 * 60_000);
    a.accept(accountB);
    a.store.set('token', accountB);
    a.store.set('refresh', 'refresh-B');
    hold.release();
    const state = await request;
    assert.equal(a.store.get('token'), accountB, 'account B keeps its access token');
    assert.equal(a.store.get('refresh'), 'refresh-B', 'and its refresh token');
    assert.equal(state?.enc_mode, 'e2ee', 'the waiting request went on with the current session');
    assert.deepEqual(a.calls, ['GET /e2ee/state old', 'GET /e2ee/state sig-B']);
    assert.equal(a.unauthorized, 0);
    assert.deepEqual(a.removed, []);
});

test('R8: a sign-in that has written only its access token yet is not overwritten either', async () => {
    const a = app({ token: jwt('old') });
    const hold = heldRefresh(a);
    const request = quiet(() => a.e2ee().fetchState(null, 5000).catch(() => null));
    await hold.started;
    const accountB = jwt('B', Date.now() + 30 * 60_000);
    a.store.set('token', accountB);
    hold.release();
    await request;
    assert.equal(a.store.get('token'), accountB);
    assert.equal(a.store.get('refresh'), 'refresh-1', 'the old refresh token is left for the sign-in to replace');
});

test('R8: a refresh that finishes after a sign-out writes nothing and signs nobody out', async () => {
    const a = app({ token: jwt('old') });
    const hold = heldRefresh(a);
    const request = quiet(() => a.e2ee().fetchState(null, 5000).then(() => 'resolved', () => 'rejected'));
    await hold.started;
    a.store.delete('token');
    a.store.delete('refresh');
    hold.release();
    assert.equal(await request, 'rejected');
    assert.equal(a.store.has('token'), false, 'the signed-out device stays signed out');
    assert.equal(a.store.has('refresh'), false);
    assert.equal(a.unauthorized, 0);
});

test('a stalled refresh after a 401 is waited for no longer than the request timeout', async () => {
    const a = app({ token: jwt('old') });
    const hold = heldRefresh(a);
    const e2ee = a.e2ee(); // loaded (transpiled) before the clock starts
    const startedAt = Date.now();
    const outcome = await quiet(() => e2ee.fetchState(null, 300).then(() => 'resolved', () => 'rejected'));
    const elapsed = Date.now() - startedAt;
    assert.equal(outcome, 'rejected');
    assert.ok(elapsed < 2000, `gave up after ${elapsed} ms`);
    assert.equal(a.unauthorized, 0, 'a slow renewal is not a sign-out');
    assert.deepEqual(a.removed, []);
    // The renewal finishes in the background and the session is renewed.
    hold.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(a.refreshes, 1);
    assert.equal(a.store.get('refresh'), 'refresh-2');
});
