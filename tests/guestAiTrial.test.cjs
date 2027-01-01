// Cloud AI without an account: what the phone knows about the tries, and what it sends.
// Production modules in a vm, the server and the storage are stubs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const load = (file, imports = {}) => {
    const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText;
    const exports = {};
    vm.runInNewContext(code, {
        exports,
        require: (name) => { if (!(name in imports)) throw Error(`Unexpected dependency ${name} of ${file}`); return imports[name]; },
        console: { ...console, warn: () => {} }, setTimeout: (run, ms) => { const timer = setTimeout(run, ms); timer.unref(); return timer; }, clearTimeout, AbortController,
    }, { filename: file });
    return exports;
};
const plain = (value) => JSON.parse(JSON.stringify(value));

const sessionErrors = load('src/utils/sessionErrors.ts');
const trialRules = load('src/utils/guestAiTrial.ts', { './sessionErrors': sessionErrors });
const { createSessionFetch } = load('src/utils/sessionRetry.ts', { './sessionErrors': sessionErrors });

const answer = (status, body, headers = {}) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name] ?? null },
    json: async () => body, text: async () => JSON.stringify(body),
    clone: () => ({ json: async () => body }),
});
const refusedAs = (code) => answer(401, { detail: 'Authentication required', ...(code ? { code } : {}) });

/** The production services over a stubbed phone and server. */
const phone = ({ guest = true, tries = 3, maxChars = 6000, onDevice = false, cloudOn = true, serverModels = 'openai' } = {}) => {
    const state = { guest, tries, maxChars, onDevice, cloudOn, sent: [], onPhone: 0, dialogs: 0, sessions: 0, answers: [], store: new Map() };
    const nothing = {};
    const AsyncStorage = {
        getItem: async (key) => state.store.get(key) ?? null,
        setItem: async (key, value) => { state.store.set(key, value); },
    };
    const storage = {
        getRefreshToken: async () => (state.guest ? null : 'refresh'),
        getUserProfile: async () => (state.guest ? { id: 'g1', provider: 'anonymous' } : { id: 'u1', provider: 'email' }),
    };
    const consent = {
        isCloudAIAllowed: async () => state.cloudOn,
        authorizeVaultoAIRequest: async () => () => ({ 'X-Vaulto-AI-Provider': serverModels }), forgetCloudAIProvider: () => {}, requireCloudAI: async () => () => {},
    };
    // api/auth.ts itself: every new or renewed guest session passes through it.
    const { authApi } = load('src/api/auth.ts', {
        './authClient': nothing, '../utils/env': nothing, axios: { __esModule: true, default: { create: () => ({}) } },
        './client': { __esModule: true, default: { post: async () => {
            state.sessions += 1;
            // An older server has no such fields.
            const tries = state.tries === null ? {} : { guest_ai_calls_left: state.tries, guest_ai_max_chars: state.maxChars };
            return { data: { user_id: 'g1', access_token: 't', ...tries } };
        } } },
        '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
        '../utils/guestIntegrity': { integrityChallengeOf: () => null }, '../utils/requestDeadline': { installRequestDeadline: (http) => http },
        '../utils/guestSignupCooldown': load('src/utils/guestSignupCooldown.ts'),
        '../services/guestAttestation': { canAttestGuest: false },
        get '../services/guestAiTrial'() { return trial; },
    });
    const signIn = async () => (await authApi.anonymousAuth('device', 'android')).access_token;
    const trial = load('src/services/guestAiTrial.ts', {
        '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
        '../utils/storage': { storage, getOnDeviceTranscription: async () => state.onDevice },
        '../utils/sessionErrors': sessionErrors, '../utils/guestAiTrial': trialRules,
        './cloudAIConsent': consent, '../api/tokenRefresh': { renewGuestToken: signIn },
    });
    const fetchWithSession = createSessionFetch({
        getToken: async () => (state.signedOut ? null : 't'), refresh: async () => ({ kind: 'invalid_refresh' }),
        send: async (_url, init) => { state.sent.push(JSON.parse(init.body)); return state.answers.shift() ?? answer(200, { text: '{"tasks":[]}' }); },
        onExpired: () => {}, isAccountRequired: sessionErrors.isAccountRequiredResponse,
        isGuest: async () => state.guest, renewGuest: async () => null, onAccountRequired: () => { state.dialogs += 1; },
    });
    const provider = { getEffectiveAIProvider: async () => 'vaulto_ai', isLocalLLMReady: async () => false };
    const localModel = { generateWithLocalLLM: async () => { state.onPhone += 1; return '{"tasks":[]}'; } };
    const limits = load('src/utils/aiLimitState.ts');
    const ai = load('src/services/AIService.ts', {
        '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
        './aiRequestBody': load('src/services/aiRequestBody.ts'),
        '../utils/taskExtraction': { buildTaskExtractionPrompt: () => 'find tasks', parseExtractedTasks: () => [] },
        '../utils/firstAiCard': { buildFirstAiCardPrompt: () => 'card', parseFirstAiGist: () => null },
        '../utils/env': { API_URL: 'https://api.invalid' }, '../utils/storage': nothing, '../utils/openaiCompat': nothing,
        '../utils/uuid': { generateUUID: async () => 'key' }, '../utils/checklistCleanup': { cleanChecklistMarkdown: (text) => text },
        '../utils/aiLimitState': limits, '../api/sessionFetch': { fetchWithSession },
        './LocalLLMService': localModel, '../utils/localAsk': { questionLanguage: () => 'en', LANGUAGE_NAMES: { en: 'English' } },
        './effectiveProvider': provider, '../utils/smallModelText': load('src/utils/smallModelText.ts'), '../drawing/inkAnswer': nothing,
        './aiFallback': load('src/services/aiFallback.ts', {
            '../utils/connectivity': { canReachServer: async () => true }, '../utils/aiLimitState': limits,
            '../utils/transportFailure': { isTransportFailure: () => false }, '../utils/sessionErrors': sessionErrors,
            './effectiveProvider': provider, './LocalLLMService': localModel,
        }),
        './cloudAIConsent': consent, './guestAiTrial': trial, '../utils/guestAiTrial': trialRules, '../utils/sessionErrors': sessionErrors,
        '../i18n': { __esModule: true, default: { t: (key) => key } }, 'react-native': { Platform: { OS: 'android' } },
    });
    return { state, trial, ai, signIn };
};
const OPTION = { id: 'fix', label: 'Fix', icon: 'x', prompt: 'Fix {text}' };
const IMPROVE = { guestFeature: 'improve' };
const refusal = (reason) => (error) => sessionErrors.isAccountRequiredError(error) && error.reason === reason;

test('stored tries: another shape or garbage reads as unknown', () => {
    const { parseGuestAiTrial: parse } = trialRules;
    assert.equal(parse(null), null);
    assert.equal(parse('{oops'), null);
    assert.equal(parse('{"left":3}'), null);
    assert.deepEqual(plain(parse('{"userId":"g","left":-1,"maxChars":0}')), { userId: 'g', left: null, maxChars: null });
    assert.deepEqual(plain(parse('{"userId":"g","left":2,"maxChars":6000}')), { userId: 'g', left: 2, maxChars: 6000 });
});

test('a guest finds tasks and improves text; the count follows the server', async () => {
    const { state, trial, ai, signIn } = phone();
    await signIn();
    assert.deepEqual(plain(await trial.guestAiStatus()), { left: 3, refusal: null });
    state.answers.push(answer(200, { text: '{"tasks":[]}' }, { 'X-Vaulto-Guest-AI-Left': '2' }), answer(200, { text: 'Better' }, { 'X-Vaulto-Guest-AI-Left': '1' }));
    await ai.extractTasks('Call the dentist');
    assert.equal(state.sent[0].guest_feature, 'tasks');
    assert.equal(await trial.guestAiCallsLeft(), 2);
    assert.equal(await ai.improveText('call dentist', OPTION, IMPROVE), 'Better');
    assert.equal(state.sent[1].guest_feature, 'improve');
    assert.equal(await trial.guestAiCallsLeft(), 1);
    assert.equal(state.dialogs, 0);
});

test('no guest session any more: the screen still gets a reason to offer the sign-in', async () => {
    const { state, ai, signIn } = phone();
    await signIn();
    state.signedOut = true;
    await assert.rejects(ai.extractTasks('text'), refusal('account'));
    await assert.rejects(ai.improveText('text', OPTION, IMPROVE), refusal('account'));
    assert.equal(state.sent.length, 0);
});

test('used up: the next text is not sent, and the reason is told', async () => {
    const { state, trial, ai, signIn } = phone({ tries: 1 });
    await signIn();
    state.answers.push(refusedAs('guest_ai_exhausted'));
    await assert.rejects(ai.extractTasks('text'), refusal('exhausted'));
    assert.deepEqual(plain(await trial.guestAiStatus()), { left: 0, refusal: 'exhausted' });
    await assert.rejects(ai.extractTasks('text'), refusal('exhausted'));
    assert.equal(state.sent.length, 1);
    assert.equal(state.dialogs, 0, 'the note screen shows the sign-in itself');
});

test('a pause of all guests and a failed answer keep the tries', async () => {
    const { state, trial, ai, signIn } = phone();
    await signIn();
    state.answers.push(refusedAs('guest_ai_paused'), answer(502, { detail: 'x' }));
    await assert.rejects(ai.extractTasks('text'), refusal('paused'));
    await assert.rejects(ai.extractTasks('text'), (error) => error.status === 502);
    assert.equal(await trial.guestAiCallsLeft(), 3);
});

test('a text over the limit stays on the phone', async () => {
    const { state, trial, ai, signIn } = phone({ maxChars: 10 });
    await signIn();
    await assert.rejects(ai.improveText('x'.repeat(11), OPTION, IMPROVE), (error) => refusal('text_too_long')(error) && error.maxChars === 10);
    assert.equal(state.sent.length, 0);
    assert.equal(await trial.guestAiCallsLeft(), 3);
});

test('an older server names no tries: the sign-in as before, and no text is sent to it', async () => {
    const { state, trial, ai } = phone({ tries: null });
    // The session is from before the update: asked once, then remembered.
    assert.deepEqual(plain(await trial.guestAiStatus()), { left: null, refusal: 'account' });
    assert.deepEqual(plain(await trial.guestAiStatus()), { left: null, refusal: 'account' });
    assert.equal(state.sessions, 1);
    await assert.rejects(ai.extractTasks('text'), refusal('account'));
    assert.equal(state.sent.length, 0);
});

test('tries switched off on the server meanwhile: a plain 401 ends the offer without an error', async () => {
    const { state, trial, ai, signIn } = phone();
    await signIn();
    state.answers.push(refusedAs(null));
    await assert.rejects(ai.extractTasks('text'), refusal('account'));
    assert.deepEqual(plain(await trial.guestAiStatus()), { left: null, refusal: 'account' });
    // Back on: known with the next session.
    await signIn();
    assert.equal((await trial.guestAiStatus()).refusal, null);
});

test('"Only on this device" or Cloud AI off: a guest with tries sends nothing, whatever the provider says', async () => {
    for (const setting of [{ onDevice: true }, { cloudOn: false }]) {
        const { state, trial, ai, signIn } = phone(setting);
        await signIn();
        assert.equal((await trial.guestAiStatus()).refusal, 'account');
        await assert.rejects(ai.extractTasks('text'), refusal('account'));
        await assert.rejects(ai.improveText('text', OPTION, IMPROVE), refusal('account'));
        assert.equal(state.sent.length, 0);
    }
});

test('a protected note goes to the model on the phone only, and costs no try', async () => {
    const { state, trial, ai, signIn } = phone();
    await signIn();
    await ai.extractTasks('text', undefined, { onDeviceOnly: true });
    await ai.improveText('text', OPTION, { ...IMPROVE, onDeviceOnly: true });
    assert.equal(state.onPhone, 2);
    assert.equal(state.sent.length, 0);
    assert.equal(await trial.guestAiCallsLeft(), 3);
});

test("Vaulto's own models on the server: one action is one request, so one try", async () => {
    const { state, trial, ai, signIn } = phone({ serverModels: 'vaulto_local', maxChars: 60000 });
    await signIn();
    await ai.extractTasks('Call the dentist');
    await ai.improveText('call dentist', OPTION, IMPROVE);
    assert.deepEqual(state.sent.map((body) => body.guest_feature), ['tasks', 'improve']);
    assert.equal(await trial.guestAiCallsLeft(), 1);
    // Longer than one part of a small model: it would cost several.
    const long = 'We walked along the river and talked about the house. '.repeat(400);
    await assert.rejects(ai.extractTasks(long), refusal('text_too_long'));
    await assert.rejects(ai.improveText(long, OPTION, IMPROVE), refusal('text_too_long'));
    assert.equal(state.sent.length, 2);
    // An account's long note still goes in parts.
    state.guest = false;
    await ai.extractTasks(long);
    assert.ok(state.sent.length > 3);
    assert.equal(state.sent.slice(2).some((body) => 'guest_feature' in body), false);
});

test('a try is not spent on what the person did not tap: meeting notes ask for the account', async () => {
    const { state, trial, ai, signIn } = phone();
    await signIn();
    state.answers.push(refusedAs(null));
    await assert.rejects(ai.improveText('transcript', OPTION), sessionErrors.isAccountRequiredError);
    assert.equal('guest_feature' in state.sent[0], false);
    assert.equal(state.dialogs, 1);
    assert.equal(await trial.guestAiCallsLeft(), 3);
});

test('requests of an account do not change, and another guest has its own tries', async () => {
    const { state, trial, ai, signIn } = phone();
    await signIn();
    state.guest = false;
    await ai.extractTasks('text');
    assert.deepEqual(Object.keys(state.sent[0]).sort(), ['json_mode', 'prompt', 'text']);
    assert.equal(await trial.guestAiStatus(), null);
    assert.equal(await trial.guestAiCallsLeft(), null);
    await trial.noteGuestSession({ user_id: 'g2', guest_ai_calls_left: 0, guest_ai_max_chars: 6000 });
    state.guest = true;
    assert.equal(await trial.guestAiCallsLeft(), null, 'what is stored is about g2');
});

test('every language has the strings, with their placeholders', () => {
    const dir = path.join(root, 'src/i18n/locales');
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.json'));
    assert.equal(files.length, 10);
    const english = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8')).guestAi;
    for (const file of files) {
        const strings = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).guestAi;
        assert.deepEqual(Object.keys(strings), Object.keys(english), file);
        assert.match(strings.left, /\{\{left\}\}/, file);
        assert.match(strings.tooLongText, /\{\{max\}\}/, file);
    }
});
