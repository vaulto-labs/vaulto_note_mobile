/**
 * After 429 "too many new guests from this network" the app does not ask for a
 * guest session again for a while (utils/guestSignupCooldown, api/auth.ts).
 *
 * Build first (npm run test:guest-integrity does):
 *   npx tsc --ignoreConfig src/utils/guestSignupCooldown.ts --target ES2020 --module commonjs \
 *     --outDir .test-build/guestIntegrity --skipLibCheck --esModuleInterop
 */
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const cooldown = require('../.test-build/guestIntegrity/guestSignupCooldown.js');
const {
    GUEST_SIGNUP_COOLDOWN_MS,
    GUEST_SIGNUP_COOLDOWN_MAX_MS,
    guestSignupCooldownUntil,
    isGuestSignupCoolingDown,
    retryAfterMs,
    GuestSignupsCoolingDownError,
} = cooldown;

const HOUR = 60 * 60 * 1000;
const refused = (headers = {}) => ({ response: { status: 429, headers, data: { reason: 'guest_signups_limited' } } });

test('a 429 pauses guest creation for an hour, or as long as Retry-After says', () => {
    const now = 1_000_000;
    assert.equal(guestSignupCooldownUntil(refused(), now), now + GUEST_SIGNUP_COOLDOWN_MS);
    assert.equal(GUEST_SIGNUP_COOLDOWN_MS, HOUR);
    assert.equal(guestSignupCooldownUntil(refused({ 'Retry-After': '7200' }), now), now + 2 * HOUR);
    assert.equal(guestSignupCooldownUntil(refused({ 'retry-after': 600 }), now), now + 600 * 1000);
    // axios AxiosHeaders-like object.
    assert.equal(guestSignupCooldownUntil(refused({ get: (k) => (k === 'retry-after' ? '120' : undefined) }), now), now + 120 * 1000);
    // HTTP date.
    const at = Date.UTC(2026, 11, 18, 20, 0, 0);
    assert.equal(retryAfterMs(new Date(at).toUTCString(), at - 3 * HOUR), 3 * HOUR);
    // Too short or too long is bounded; garbage falls back to the hour.
    assert.equal(guestSignupCooldownUntil(refused({ 'retry-after': '0' }), now), now + 60 * 1000);
    assert.equal(guestSignupCooldownUntil(refused({ 'retry-after': String(7 * 24 * 3600) }), now), now + GUEST_SIGNUP_COOLDOWN_MAX_MS);
    assert.equal(guestSignupCooldownUntil(refused({ 'retry-after': 'soon' }), now), now + HOUR);
});

test('offline, server errors and the Play handshake do not pause guest creation', () => {
    const now = 5;
    assert.equal(guestSignupCooldownUntil(new Error('Network Error'), now), null);
    assert.equal(guestSignupCooldownUntil({ response: { status: 503 } }, now), null);
    assert.equal(guestSignupCooldownUntil({ response: { status: 428 } }, now), null);
    assert.equal(guestSignupCooldownUntil(null, now), null);
});

test('a stored pause holds until its time, and a nonsense value is ignored', () => {
    const now = 10 * HOUR;
    assert.equal(isGuestSignupCoolingDown(String(now + 1000), now), true);
    assert.equal(isGuestSignupCoolingDown(now + 1000, now), true);
    assert.equal(isGuestSignupCoolingDown(String(now), now), false);
    assert.equal(isGuestSignupCoolingDown(null, now), false);
    assert.equal(isGuestSignupCoolingDown('abc', now), false);
    // A clock moved back by days does not lock guests out for days.
    assert.equal(isGuestSignupCoolingDown(String(now + 3 * 24 * HOUR), now), false);
    const error = new GuestSignupsCoolingDownError();
    assert.equal(error.response.status, 429, 'callers read it as a refusal, not a network error to retry');
});

// api/auth.ts with its boundaries replaced: the network and AsyncStorage.
const loadAuth = () => {
    const root = path.resolve(__dirname, '..');
    const file = path.join(root, 'src/api/auth.ts');
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    const stored = new Map();
    const calls = [];
    let answer = () => ({ data: { user_id: 'guest-1', access_token: 't' } });
    const client = {
        post: async (url, body) => {
            calls.push({ url, body });
            return answer(url, body);
        },
    };
    const modules = {
        './authClient': { default: { post: async () => ({}) } },
        './client': { default: client },
        '../utils/env': { AUTH_AUDIENCE: 'mobile', API_URL: 'https://api.test' },
        axios: { default: { create: () => ({}) } },
        '@react-native-async-storage/async-storage': {
            default: {
                getItem: async (k) => (stored.has(k) ? stored.get(k) : null),
                setItem: async (k, v) => { stored.set(k, v); },
                removeItem: async (k) => { stored.delete(k); },
            },
        },
        '../utils/guestIntegrity': { integrityChallengeOf: () => null },
        '../utils/requestDeadline': { installRequestDeadline: (instance) => instance },
        '../utils/guestSignupCooldown': cooldown,
        '../services/guestAttestation': { canAttestGuest: false, attestGuest: async () => ({}) },
    };
    const module = { exports: {} };
    const requireStub = (name) => {
        if (!(name in modules)) throw new Error(`unexpected require ${name}`);
        return { __esModule: true, ...modules[name] };
    };
    vm.runInNewContext(outputText, {
        module, exports: module.exports, require: requireStub, console: { log: () => {}, error: () => {} },
        Promise, Date, Number, String, Error, Object,
    }, { filename: file });
    return { authApi: module.exports.authApi, stored, calls, setAnswer: (fn) => { answer = fn; } };
};

test('after a 429 the next shares do not ask the server; after the pause it asks once more', async () => {
    const { authApi, stored, calls, setAnswer } = loadAuth();
    setAnswer(() => { throw refused(); });
    await assert.rejects(authApi.anonymousAuth('device', 'android'), (e) => e.response.status === 429);
    assert.equal(calls.length, 1);
    const [key] = [...stored.keys()];
    const until = Number(stored.get(key));
    assert.ok(until > Date.now() + HOUR - 60 * 1000 && until <= Date.now() + HOUR);
    // Four more returns to the app: no request.
    for (let i = 0; i < 4; i += 1) {
        await assert.rejects(authApi.anonymousAuth('device', 'android'), (e) => e.name === 'GuestSignupsCoolingDownError');
    }
    assert.equal(calls.length, 1);
    // The pause is over: one request, and success clears it.
    stored.set(key, String(Date.now() - 1));
    setAnswer(() => ({ data: { user_id: 'guest-2', access_token: 't' } }));
    assert.equal((await authApi.anonymousAuth('device', 'android')).user_id, 'guest-2');
    assert.equal(calls.length, 2);
    assert.equal(stored.size, 0);
});

test('offline or a server error leaves no pause: the next attempt asks at once', async () => {
    const { authApi, stored, calls, setAnswer } = loadAuth();
    setAnswer(() => { throw Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }); });
    await assert.rejects(authApi.anonymousAuth('device', 'android'), /Network Error/);
    setAnswer(() => { throw { response: { status: 502 } }; });
    await assert.rejects(authApi.anonymousAuth('device', 'android'));
    assert.equal(calls.length, 2);
    assert.equal(stored.size, 0);
});
