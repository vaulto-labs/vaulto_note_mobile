// "Find tasks" and "Improve" of a guest on the production note screen (tests/noteScreenApp.cjs):
// tries first, then the sign-in with its reason. Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle, stub } = require('./noteScreenApp.cjs');
const { USER } = require('./localWritesApp.cjs');
const { loadUtils } = require('./spokenRequestModule.cjs');

// Nothing in it that the phone's own rules find (utils/plainTasks).
const TEXT = 'We talked about the garden and Ann may paint the fence';
const GUEST = { useAuth: () => ({ userId: USER, isAuthenticated: false, isGuest: true, isLoading: false, user: null }) };
class Refused extends Error {
    constructor(reason) { super('account_required'); this.name = 'AccountRequiredError'; this.reason = reason; this.maxChars = 6000; }
}

const openNote = async (t, { isProtected = false, text = TEXT, offered = true } = {}) => {
    const guest = { offered, status: { left: 3, refusal: null }, left: 2, find: async () => [], improve: async () => 'Better text', requests: 0, ended: 0, hidden: [] };
    const app = await openApp(t, { modules: {
        'hooks/useAuth.ts': GUEST,
        'services/guestAiTrial.ts': { guestAiStatus: async () => guest.status, guestAiCallsLeft: async () => guest.left,
            guestAiOffered: async () => guest.offered },
        'components/FirstTextActions.tsx': {
            FirstTextActions: 'FirstTextActions',
            endFirstTextActions: async () => { guest.ended += 1; }, hideFirstTextActionsFor: async (id) => { guest.hidden.push(id); },
        },
        'services/AIService.ts': {
            loadImprovementOptions: async () => [], DEFAULT_IMPROVEMENT_OPTIONS: [], optionExpectsJson: () => false, ensureTemplateHasPlaceholder: (template) => template,
            saveImprovementOptions: async () => {}, extractGistAndTasks: async () => null,
            extractTasks: () => { guest.requests += 1; return guest.find(); },
            improveText: (_text, _option, options) => { guest.requests += 1; guest.feature = options.guestFeature; return guest.improve(); },
        },
    } });
    const { id } = await app.notes().createNote({ title: 'Day', content: `<p>${text}</p>`, is_protected: isProtected });
    await app.run(300);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(1500);
    const all = (element, type, into = []) => {
        if (Array.isArray(element)) element.forEach((child) => all(child, type, into));
        else if (element && typeof element === 'object') { if (typeof type === 'function' ? type(element) : element.type === type) into.push(element); all(element.children, type, into); }
        return into;
    };
    return {
        app, guest, id,
        strip: () => screen.find('FirstTextActions').props,
        sheet: () => screen.find('TasksSheet').props,
        signIn: () => all(screen.instance.output, 'SignInRequiredModal').map(({ props }) => props)[1],
        /** Taps an action in the Improve sheet. */
        preset: () => {
            const list = all(screen.instance.output, (item) => !!item.props?.onDragEnd)[0].props;
            const row = list.renderItem({ item: { id: 'fix', label: 'Fix', icon: 'x', prompt: 'Fix {text}' }, drag: () => {}, isActive: false });
            all(row, 'TouchableOpacity')[0].props.onPress();
        },
        preview: () => ({
            text: all(screen.instance.output, 'MarkdownPreview').map(({ props }) => props.content).filter(Boolean)[0] ?? null,
            retry: all(screen.instance.output, 'TouchableOpacity').map(({ props, children }) => ({ props, children }))
                .find(({ children }) => all(children, 'Text').some((item) => item.children.includes('edit.improvePreview.retry')))?.props.onPress ?? null,
        }),
        tap: async (run) => { run(); await settle(); await app.run(600); },
    };
};

test('a guest with tries finds tasks at once and reads how many are left', async (t) => {
    const { guest, strip, sheet, signIn, tap } = await openNote(t);
    await tap(strip().onFindTasks);
    assert.equal(guest.requests, 1);
    assert.equal(signIn().visible, false);
    assert.equal(sheet().visible, true);
    assert.equal(sheet().loading, false);
    assert.equal(sheet().footnote, 'Free AI without an account: {{left}} left');
    assert.equal(guest.ended, 1, 'a result ends the offer under the text');
});

for (const [name, options, offered] of [
    ['with tries: the strip points at the AI', {}, true],
    ['without tries: it does not', { offered: false }, false],
    ['a protected note: it does not, tries or not', { isProtected: true }, false],
]) {
    test(`a guest ${name}`, async (t) => {
        assert.equal((await openNote(t, options)).strip().offerActions, offered);
    });
}

test('no tries left: the sign-in says why, "Not now" hides the strip in this note only', async (t) => {
    const { guest, id, strip, sheet, signIn, tap } = await openNote(t);
    guest.status = { left: 0, refusal: 'exhausted' };
    await tap(strip().onFindTasks);
    assert.equal(guest.requests, 0);
    assert.equal(sheet().visible, false);
    assert.equal(signIn().visible, true);
    assert.match(signIn().title, /Keep using AI/);
    await tap(signIn().onClose);
    assert.equal(signIn().visible, false);
    assert.deepEqual(guest.hidden, [id]);
    assert.equal(guest.ended, 0);
});

test('an older server: the sign-in exactly as before', async (t) => {
    const { guest, strip, signIn, tap } = await openNote(t);
    guest.status = { left: null, refusal: 'account' };
    await tap(strip().onImprove);
    assert.equal(guest.requests, 0);
    assert.equal(signIn().visible, true);
    assert.equal(signIn().title, 'Sign in to use AI — it’s free');
});

test('refused by the server after the tap: the sheet closes and the sign-in opens with the reason', async (t) => {
    const { guest, strip, sheet, signIn, tap, app } = await openNote(t);
    guest.find = async () => { throw new Refused('text_too_long'); };
    await tap(strip().onFindTasks);
    assert.equal(sheet().visible, false);
    assert.equal(signIn().visible, true);
    assert.match(signIn().title, /too long/);
    assert.equal(guest.ended, 0);
    assert.deepEqual(app.shown.alerts, []);
});

test('a failed answer leaves "Try again" and the offer', async (t) => {
    const { guest, strip, sheet, signIn, tap } = await openNote(t);
    guest.find = async () => { throw new Error('LLM API error: 502'); };
    await tap(strip().onFindTasks);
    assert.ok(sheet().error);
    assert.equal(guest.ended, 0);
    guest.find = async () => [];
    await tap(sheet().onRetry);
    assert.equal(sheet().error, null);
    assert.equal(guest.requests, 2);
    assert.equal(guest.ended, 1);
    assert.equal(signIn().visible, false);
});

test('closed before the answer: no result was seen, so the offer stays', async (t) => {
    const { app, guest, strip, sheet, tap } = await openNote(t);
    let answer;
    guest.find = () => new Promise((resolve) => { answer = resolve; });
    await tap(strip().onFindTasks);
    assert.equal(sheet().loading, true);
    await tap(sheet().onClose);
    answer([]);
    await app.run(300);
    assert.equal(sheet().visible, false);
    assert.equal(guest.ended, 0);
});

test('what the note says plainly is found by the phone: no request, no try, no sign-in', async (t) => {
    const { guest, strip, sheet, signIn, tap } = await openNote(t, { text: 'Call mom tomorrow at 10:00' });
    guest.status = { left: 0, refusal: 'exhausted' };
    await tap(strip().onFindTasks);
    assert.equal(guest.requests, 0);
    assert.deepEqual(sheet().tasks.map((task) => task.title), ['Call mom']);
    assert.equal(sheet().footnote, null);
    assert.equal(signIn().visible, false);
});

test('a protected note: the download of the model is offered, not a try', async (t) => {
    const { app, guest, strip, sheet, signIn, tap } = await openNote(t, { isProtected: true });
    await tap(strip().onFindTasks);
    await tap(strip().onImprove);
    assert.equal(guest.requests, 0);
    assert.equal(sheet().visible, false);
    assert.equal(signIn().visible, false);
    assert.equal(app.shown.alerts.length, 2);
});

test('Improve: the result opens; the last try hides "Try again", a refused one keeps the result', async (t) => {
    const { app, guest, strip, tap, preset, preview, signIn } = await openNote(t);
    await tap(strip().onImprove);
    assert.equal(guest.requests, 0, 'the list of actions sends nothing');
    assert.equal(guest.ended, 0);
    await tap(preset);
    assert.equal(guest.feature, 'improve');
    assert.equal(guest.ended, 1);
    assert.equal(preview().text, 'Better text');
    assert.ok(preview().retry);
    // Another phone session of the same guest used up the rest.
    guest.improve = async () => { throw new Refused('exhausted'); };
    await tap(preview().retry);
    assert.equal(preview().text, 'Better text');
    assert.match(app.shown.alerts[0][0], /Keep using AI/);
    assert.equal(preview().retry, null, 'no tries: no "Try again"');
    assert.equal(signIn().visible, false, 'the sign-in window would open behind the preview');
});

// ---- Requests by voice are not part of the tries.
const say = async (t, heard) => {
    const calls = { cloud: 0, ai: 0 };
    const agent = loadUtils({
        '../utils/storage': { getAIProvider: async () => 'vaulto_ai', getOnDeviceTranscription: async () => false },
        '../utils/connectivity': { isDeviceOffline: async () => false },
        './cloudAIConsent': { getCloudAIEnabled: async () => true },
        './effectiveProvider': { isLocalLLMReady: async () => false },
        './LocalLLMService': { getSelectedLocalLLMModel: async () => ({ key: 'qwen3.5-4b' }), generateWithLocalLLM: async () => '' },
    })('services/voiceAgent');
    const app = await openApp(t, { modules: {
        'hooks/useAuth.ts': GUEST,
        'services/voiceAgent.ts': agent,
        'services/notifications.ts': stub({ reconcileReminders: async () => {}, getNoteReminderTitles: async () => [], scheduleSpokenReminder: async () => ({ id: 'r', at: new Date() }) }),
        'services/AIService.ts': stub({
            loadImprovementOptions: async () => [], DEFAULT_IMPROVEMENT_OPTIONS: [], optionExpectsJson: () => false, ensureTemplateHasPlaceholder: (template) => template,
            improveText: async () => { calls.ai += 1; return ''; }, extractTasks: async () => { calls.ai += 1; return []; },
        }),
        'services/TranscriptionService.ts': stub({
            transcribeAudio: async (_uri, _language, options) => { options?.onSent?.(); return { success: true, text: heard }; },
            isOnDeviceTranscriptionActive: async () => false, isLocalSpeechReady: async () => false, isLocalSpeechModelDownloaded: async () => false, isCloudTranscriptionAllowed: async () => true,
            processVoiceNote: async () => { calls.cloud += 1; return { success: false }; },
        }),
    } });
    const screen = await app.open({ initialRecording: { uri: 'file:///cache/voice.m4a', duration: 4 }, initialTranscribe: true });
    await screen.ready();
    await app.run(20000, 250);
    await screen.focus(false);
    await app.run(2000);
    return { app, calls, html: await app.stored(app.list()[0].id) };
};

test('a reminder asked for by voice is written by the rules of the phone', async (t) => {
    const { calls, html } = await say(t, 'Remind me to call mom tomorrow at 10:00');
    assert.match(html, /taskItem/);
    assert.doesNotMatch(html, /Remind me/);
    assert.deepEqual(calls, { cloud: 0, ai: 0 });
});

test('a free request by voice: a guest sends none, the words stay and nothing is refused', async (t) => {
    const { app, calls, html } = await say(t, 'Rewrite this note in a formal tone');
    assert.match(html, /Rewrite this note in a formal tone/);
    assert.deepEqual(calls, { cloud: 0, ai: 0 });
    assert.deepEqual(app.shown.alerts, []);
});
