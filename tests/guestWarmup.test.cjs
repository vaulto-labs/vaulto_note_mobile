// First launch, first recording: a new guest's session (428 -> Play Integrity ->
// second POST) may still be on its way when the person taps "Stop". Audit
// 18 Dec 2026: the recording polled up to 30 s for it, the provider lookup and
// the "Allow cloud AI?" question only came after that, and a session that did
// not arrive ended in a note with audio and no text, without a word.
// Run: npm run test:auth-session
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
function load(file, imports = {}, globals = {}) {
    const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const exports = {};
    vm.runInNewContext(code, {
        exports,
        require: (name) => {
            if (name in imports) return imports[name];
            if (name.startsWith('@noble/')) return require(name);
            throw Error(`Unexpected dependency ${name}`);
        },
        console: { ...console, log: () => {}, error: () => {}, warn: () => {} },
        setTimeout, clearTimeout, AbortController, ...globals,
    }, { filename: file });
    return exports;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sessionErrors = load('src/utils/sessionErrors.ts');
const errorMessage = load('src/utils/errorMessage.ts', { './cloudAudioLimit': load('src/utils/cloudAudioLimit.ts'), './audioRejected': load('src/utils/audioRejected.ts') });

/**
 * The real TranscriptionService with a fake device: `session` decides how the
 * guest session attempt goes ({ ms, ok }), `events` records the order.
 */
function firstRecording({ session = { ms: 200, ok: true }, profile = null, token = null, providerStatuses = [200] } = {}) {
    const events = [];
    const store = { token, profile };
    const counts = { starts: 0, unauthorized: 0, authorize: 0, forget: 0 };
    const guestSession = load('src/utils/guestSession.ts');
    guestSession.registerGuestSessionStarter(async () => {
        counts.starts += 1;
        events.push('session:start');
        await sleep(session.ms);
        if (!session.ok) {
            events.push('session:failed');
            return false;
        }
        store.token = 'guest-token';
        events.push('session:ready');
        return true;
    });
    let uploads = 0;
    const imports = {
        axios: { isAxiosError: () => false },
        'expo-file-system/legacy': { getInfoAsync: async () => ({ exists: true, size: 100 }), deleteAsync: async () => {} },
        'expo-file-system': { File: class File { constructor(uri) { this.name = uri.split('/').pop(); } } },
        'react-native': { Platform: { OS: 'android' } },
        '../utils/env': { API_URL: 'https://qa.invalid' },
        '../utils/storage': {
            storage: {
                getToken: async () => store.token,
                getUserProfile: async () => store.profile,
                removeToken: async () => { store.token = null; },
                removeRefreshToken: async () => {},
            },
            getAIProvider: async () => 'vaulto_ai',
            getOnDeviceTranscription: async () => false,
            getLocalModelsEnabled: async () => false,
            getTranscriptionLanguage: async () => 'auto',
            getOpenAIApiKey: async () => null,
            getOpenAIBaseUrl: async () => null,
            getSpeechVocabulary: async () => '',
            getDictationCleanupEnabledCached: () => false,
        },
        '../utils/featureFlags': { LOCAL_WHISPER_ENABLED: true },
        '../utils/whisperText': { stripWhisperHallucinations: (text) => text, toWhisperLanguages: () => [], normalizeVocabulary: () => [], vocabularyPrompt: () => '', stripPromptEcho: (text) => text },
        '../utils/checklistCleanup': load('src/utils/checklistCleanup.ts'),
        '../utils/transcriptionKeepAlive': load('src/utils/transcriptionKeepAlive.ts'),
    '../utils/filesInUse': { holdFile: () => () => {} },
        './transcriptionForeground': { shouldKeepAliveForUpload: () => false, withTranscriptionKeepAlive: async (task) => task(() => {}) },
        'expo-localization': { getLocales: () => [] },
        '../utils/openaiCompat': { buildOpenAICompatibleUrl: (base, route) => base + route }, '../utils/richContent': {},
        '../utils/uuid': { generateUUID: async () => 'qa-request' },
        '../utils/authEvents': { onUnauthorized: { emit: () => { counts.unauthorized += 1; } } },
        '../utils/deviceIdentity': {},
        '../api/tokenRefresh': { freshAccessToken: async () => store.token, refreshSession: async () => ({ kind: 'transient_failure' }), REQUEST_REFRESH_MARGIN_MS: 60000 },
        '../utils/sessionErrors': sessionErrors,
        '../utils/cloudAudioLimit': load('src/utils/cloudAudioLimit.ts'),
        '../utils/guestSession': guestSession,
        '../utils/connectivity': { isDeviceOffline: async () => false },
        '../utils/limitEvents': { onLimitReached: { emit: () => {} } },
        '../utils/audioRejected': load('src/utils/audioRejected.ts'),
        '../utils/transportFailure': load('src/utils/transportFailure.ts', { './errorMessage': load('src/utils/errorMessage.ts', { './cloudAudioLimit': load('src/utils/cloudAudioLimit.ts'), './audioRejected': load('src/utils/audioRejected.ts') }) }),
        '../utils/aiLimitState': { clearAiLimit: () => {}, isLlmLimitReason: () => false, markAiLimitReached: () => {} },
        './cloudAIConsent': {
            CloudAIDisabled: class extends Error {},
            CloudAIProviderUnavailable: class extends Error {},
            requireCloudAI: async () => () => {},
            authorizeVaultoAIRequest: async () => {
                counts.authorize += 1;
                events.push('provider:asked');
                return () => ({ 'X-Vaulto-AI-Provider': counts.forget ? 'vaulto_local' : 'openai' });
            },
            forgetCloudAIProvider: () => { counts.forget += 1; },
            isCloudAIAllowed: async () => true,
        },
        './heardLanguages': { noteHeardSpeech: async () => {}, getHeardLanguages: async () => [], phoneLocaleTags: () => [] },
        '../utils/speechLanguage': { knownLanguages: () => [], misheardLanguage: () => '', retryLanguage: () => '' },
        './localSpeechSpeed': { recordLocalTranscription: async () => {} },
        './LocalWhisperService': {
            getLocalWhisperModelStatus: async () => ({ isDownloaded: false }),
            prepareAudioForLocalWhisper: async (uri) => uri,
            transcribeWithLocalWhisperTimed: async () => ({ text: 'Local transcript', segments: [] }),
        },
    };
    const service = load('src/services/TranscriptionService.ts', imports, {
        Error, TypeError, Promise,
        FormData: class { append() {} },
        fetch: async (_url, init) => {
            const status = providerStatuses[Math.min(uploads, providerStatuses.length - 1)];
            uploads += 1;
            events.push(`upload:${init.headers.Authorization.replace('Bearer ', '')}:${init.headers['X-Vaulto-AI-Provider']}`);
            return { status, ok: status === 200, headers: { get: () => 'application/json' }, json: async () => ({ text: 'Cloud transcript', detail: 'Cloud AI provider changed' }), text: async () => '' };
        },
    });
    return { service, events, counts, store, guestSession };
}

test('a recording finished before the guest session joins the attempt on its way and gets its text', async () => {
    const run = firstRecording({ session: { ms: 300, ok: true } });
    // The app started the attempt at launch, before the recording ended.
    const launch = run.guestSession.ensureGuestSession();
    const startedAt = Date.now();
    const result = await run.service.transcribeAudio('file:///cache/first.m4a');
    const elapsed = Date.now() - startedAt;
    assert.equal(result.success, true);
    assert.equal(result.text, 'Cloud transcript');
    assert.equal(run.counts.starts, 1, 'one attempt, joined, not a second one');
    assert.ok(elapsed < 1500, `waited ${elapsed} ms (the old loop polled every 500 ms)`);
    assert.equal(await launch, true);
    assert.deepEqual(run.events, ['session:start', 'provider:asked', 'session:ready', 'upload:guest-token:openai']);
});

test('the provider lookup does not wait for the guest session', async () => {
    const run = firstRecording({ session: { ms: 400, ok: true } });
    const pending = run.service.transcribeAudio('file:///cache/first.m4a');
    await sleep(50);
    assert.ok(run.events.includes('provider:asked'), 'asked while the session is still on its way');
    assert.ok(!run.events.includes('session:ready'));
    assert.equal((await pending).success, true);
});

test('no session in time: a clear, retryable failure at once, not 30 s of silence', async () => {
    const run = firstRecording({ session: { ms: 100, ok: false } });
    const startedAt = Date.now();
    const result = await run.service.transcribeAudio('file:///cache/first.m4a');
    const elapsed = Date.now() - startedAt;
    assert.equal(result.success, false);
    assert.equal(result.error, 'guest_session_unavailable');
    assert.equal(result.errorKind, 'network', 'kept and tried again like a dropped connection');
    assert.ok(elapsed < 1500, `gave up after ${elapsed} ms, as soon as the attempt failed`);
    assert.equal(run.counts.unauthorized, 0, 'a guest still being created is not signed out');
    assert.ok(!run.events.some((event) => event.startsWith('upload')), 'nothing was sent');
    // What the person reads (the editor's retry path; not "Sign in").
    const text = errorMessage.getErrorMessage(result.error);
    assert.match(text, /audio is saved/i);
    assert.doesNotMatch(text, /sign in/i);
});

test('the next try after a failed attempt starts a new one and succeeds', async () => {
    const run = firstRecording({ session: { ms: 50, ok: false } });
    assert.equal((await run.service.transcribeAudio('file:///cache/first.m4a')).success, false);
    run.guestSession.registerGuestSessionStarter(async () => {
        run.counts.starts += 1;
        run.store.token = 'guest-token';
        return true;
    });
    const again = await run.service.transcribeAudio('file:///cache/first.m4a');
    assert.equal(again.success, true);
    assert.equal(run.counts.starts, 2);
});

test('a signed-in account without a token is asked to sign in and starts no guest session', async () => {
    const run = firstRecording({ profile: { provider: 'email', is_verified: true } });
    const result = await run.service.transcribeAudio('file:///cache/first.m4a');
    assert.equal(result.success, false);
    assert.equal(result.error, 'Sign in required to use Vaulto AI.');
    assert.equal(run.counts.starts, 0);
    assert.equal(run.counts.unauthorized, 1);
});

test('a session already there is used without any wait or attempt', async () => {
    const run = firstRecording({ token: 'guest-token', profile: { provider: 'anonymous' } });
    const result = await run.service.transcribeAudio('file:///cache/first.m4a');
    assert.equal(result.success, true);
    assert.equal(run.counts.starts, 0);
});

test('a provider switched since it was cached (412) is asked again and the upload repeated once', async () => {
    const run = firstRecording({ token: 'guest-token', profile: { provider: 'anonymous' }, providerStatuses: [412, 200] });
    const result = await run.service.transcribeAudio('file:///cache/first.m4a');
    assert.equal(result.success, true);
    assert.equal(run.counts.forget, 1);
    assert.deepEqual(run.events.filter((event) => event.startsWith('upload')), ['upload:guest-token:openai', 'upload:guest-token:vaulto_local']);
});

// ─── The pieces on their own ────────────────────────────────────────────────

test('guest session: one attempt at a time, a failure is not remembered', async () => {
    const guestSession = load('src/utils/guestSession.ts');
    assert.equal(await guestSession.ensureGuestSession(), false, 'no starter registered yet');
    let starts = 0;
    let outcome = false;
    guestSession.registerGuestSessionStarter(async () => { starts += 1; await sleep(30); return outcome; });
    const [a, b] = await Promise.all([guestSession.ensureGuestSession(), guestSession.waitForGuestSession(1000)]);
    assert.deepEqual([a, b, starts], [false, false, 1]);
    assert.equal(guestSession.isGuestSessionPending(), false);
    outcome = true;
    assert.equal(await guestSession.ensureGuestSession(), true);
    assert.equal(starts, 2);
});

test('guest session: the wait is bounded, the attempt goes on', async () => {
    const guestSession = load('src/utils/guestSession.ts');
    let finished = false;
    guestSession.registerGuestSessionStarter(async () => { await sleep(200); finished = true; return true; });
    const startedAt = Date.now();
    assert.equal(await guestSession.waitForGuestSession(40), false);
    assert.ok(Date.now() - startedAt < 150);
    assert.equal(guestSession.isGuestSessionPending(), true);
    assert.equal(await guestSession.ensureGuestSession(), true, 'joined, not restarted');
    assert.equal(finished, true);
    // A starter that throws counts as a failure, not a crash.
    guestSession.registerGuestSessionStarter(async () => { throw new Error('boom'); });
    assert.equal(await guestSession.ensureGuestSession(), false);
});

test('guest session: background retries are soon at first, then stop', () => {
    const { guestSessionRetryDelay } = load('src/utils/guestSession.ts');
    assert.equal(guestSessionRetryDelay(0), null);
    const delays = [1, 2, 3, 4].map(guestSessionRetryDelay);
    assert.deepEqual(delays, [...delays].sort((x, y) => x - y));
    assert.ok(delays[0] <= 5000);
    assert.equal(guestSessionRetryDelay(5), null, 'then the network, the app returning or a recording try again');
});

test('provider lookup: asked once, reused while fresh, failures and invalidation not remembered', async () => {
    const { createCachedLookup } = load('src/utils/cachedLookup.ts');
    let clock = 0;
    let calls = 0;
    let fail = false;
    const lookup = createCachedLookup(async () => {
        calls += 1;
        await sleep(20);
        if (fail) throw new Error('offline');
        return `provider-${calls}`;
    }, 1000, () => clock);
    lookup.prefetch();
    assert.deepEqual(await Promise.all([lookup.get(), lookup.get()]), ['provider-1', 'provider-1']);
    assert.equal(calls, 1, 'the prefetch is joined');
    clock = 999;
    assert.equal(await lookup.get(), 'provider-1');
    clock = 1000;
    assert.equal(await lookup.get(), 'provider-2', 'stale after the TTL');
    fail = true;
    lookup.invalidate();
    await assert.rejects(lookup.get());
    fail = false;
    assert.equal(await lookup.get(), 'provider-4', 'a failure is asked again');
    // An answer that lands after invalidate() is not kept.
    lookup.invalidate();
    const late = lookup.get();
    lookup.invalidate();
    await late;
    assert.equal(await lookup.get(), 'provider-6');
    // A fetcher that throws at once is a rejection, not a crash.
    const broken = createCachedLookup(() => { throw new Error('sync'); }, 1000);
    await assert.rejects(broken.get(), /sync/);
});

test('Play Integrity: short waits unless the server enforces the verdict', () => {
    const integrity = load('src/utils/guestIntegrity.ts');
    const challenge = (meta) => integrity.integrityChallengeOf({ response: { status: 428, data: { code: 'integrity_required', meta: { challenge: 'c', cloud_project_number: '1', ...meta } } } });
    assert.equal(challenge({}).mode, null, 'production today says nothing (monitor)');
    assert.equal(challenge({ mode: 'enforce' }).mode, 'enforce');
    assert.equal(challenge({ integrity_mode: 'monitor' }).mode, 'monitor');
    assert.equal(challenge({ mode: 'weird' }).mode, null);
    const quick = integrity.attestationTimeouts(null);
    assert.deepEqual(integrity.attestationTimeouts('monitor'), quick);
    assert.ok(quick.prepareMs + quick.requestMs <= 12000, 'monitor: at most 12 s, was 24 s');
    const enforce = integrity.attestationTimeouts('enforce');
    assert.ok(enforce.prepareMs + enforce.requestMs >= 24000, 'enforce: a slow device still gets its token');
});
