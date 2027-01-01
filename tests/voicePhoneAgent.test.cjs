// What a finished recording does to the note when the phone's own model takes part:
// in place of a cloud that cannot answer, in a language the rules do not know, and
// what stays when nobody can. Production screen, rules and on-device agent; the model
// and the server are tables (tests/noteScreenApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openApp } = require('./noteScreenApp.cjs');
const { loadUtils } = require('./spokenRequestModule.cjs');

const plain = (html) => (html ?? '').replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{2,}/g, '\n').trim();
const count = (text, part) => text.split(part).length - 1;

/**
 * `route`: who carries requests out; `model`: what the phone's model answers (null: not
 * downloaded); `cloud`: what the server answers; `heard`: the transcript, or a failure.
 */
const speak = async (t, { route = 'device', model = null, cloud = null, heard, live = '', duration = 4, note = null, commands = true }) => {
    const calls = { cloud: 0, device: 0, model: 0, reminders: 0 };
    const agent = loadUtils({
        '../utils/storage': { getAIProvider: async () => 'vaulto_ai', getOnDeviceTranscription: async () => false },
        '../utils/connectivity': { isDeviceOffline: async () => false },
        './cloudAIConsent': { getCloudAIEnabled: async () => true },
        './effectiveProvider': { isLocalLLMReady: async () => !!model },
        './LocalLLMService': {
            getSelectedLocalLLMModel: async () => ({ key: 'qwen3.5-4b' }),
            generateWithLocalLLM: async (prompt, options) => { calls.model += 1; return model(prompt, options); },
        },
    })('services/voiceAgent');
    const app = await openApp(t, {
        modules: {
            'services/effectiveProvider.ts': { getEffectiveAIProvider: async () => 'vaulto_ai', isLocalLLMReady: async () => !!model },
            'services/LocalLLMService.ts': { isLocalLLMRuntimeAvailable: () => !!model, getSelectedLocalLLMModel: async () => ({ key: 'qwen3.5-4b' }), isLocalLLMModelSupportedByDevice: async () => true },
            'services/voiceAgent.ts': { ...agent, resolveVoiceAgentRoute: async () => route },
            'services/TranscriptionService.ts': new Proxy({
                transcribeAudio: async (_uri, _language, options) => { options?.onSent?.(); return typeof heard === 'string' ? { success: true, text: heard } : { success: false, text: '', ...heard }; },
                isOnDeviceTranscriptionActive: async () => false, isLocalSpeechReady: async () => false, isLocalSpeechModelDownloaded: async () => false, isCloudTranscriptionAllowed: async () => true,
                processVoiceNote: async (_uri, _language, content, transcript, _history, options) => {
                    if (options.onDevice) { calls.device += 1; return agent.processVoiceNoteOnDevice(transcript, content, options); }
                    calls.cloud += 1;
                    if (!cloud) return new Promise(() => {});
                    return { originalText: transcript, ...cloud };
                },
            }, { get: (target, name) => target[name] ?? (/^on[A-Z]/.test(String(name)) ? { emit: () => {}, subscribe: () => () => {} } : async () => undefined) }),
        },
    });
    app.voiceCommands = commands;
    let noteId;
    if (note) {
        const first = await app.open({});
        await first.ready();
        await first.edit(note);
        await app.run(3000);
        await first.back();
        await app.run(500);
        noteId = app.list()[0].id;
    }
    const screen = await app.open({ ...(noteId ? { noteId } : {}), initialRecording: { uri: 'file:///cache/voice.m4a', duration, ...(live ? { liveText: live } : {}) }, initialTranscribe: true });
    await app.run(500);
    await screen.ready();
    await app.run(30000, 250);
    await screen.focus(false);
    await app.run(2000);
    const row = app.list()[0];
    return { app, screen, calls, row, text: plain(await app.stored(row.id)), shown: screen.text() };
};

const json = (value) => JSON.stringify({ items: [], when: '', title: '', ...value });
/** Reads the request as `value`, then writes `written`. */
const reads = (value, written = '') => (_prompt, options) => (options?.responseSchema || options?.jsonSchema || options?.responseFormat || /<words>/.test(_prompt) ? json(value) : written);

test('a request the cloud does not answer is carried out by the phone, once', async (t) => {
    const { calls, text } = await speak(t, {
        route: 'cloud', cloud: { success: false, hasInstruction: false, error: 'Agent request failed (503)', failure: { status: 503 } },
        model: reads({ action: 'write', title: 'Поздравление' }, 'Мама, с днём рождения!'), heard: 'Напиши поздравление маме',
    });
    assert.deepEqual([calls.cloud, calls.device], [1, 1]);
    assert.equal(count(text, 'Мама, с днём рождения!'), 1, text);
    assert.equal(count(text, 'Напиши поздравление'), 0, text);
});

test('a cloud that hangs gives way after 20 seconds; its late answer is not waited for', async (t) => {
    const { calls, text } = await speak(t, {
        route: 'cloud', model: reads({ action: 'write' }, 'Dear boss, I am ill.'), heard: 'Write an email to my boss that I am ill',
    });
    assert.deepEqual([calls.cloud, calls.device], [1, 1]);
    assert.equal(count(text, 'Dear boss, I am ill.'), 1, text);
});

test('the AI allowance used up: the phone carries the request out', async (t) => {
    const { calls, text } = await speak(t, {
        route: 'cloud', cloud: { success: false, hasInstruction: false, error: 'Usage limit reached', limitReason: 'llm_limit', failure: { name: 'UsageLimitError' } },
        model: reads({ action: 'write' }, 'Мама, с днём рождения!'), heard: 'Напиши поздравление маме',
    });
    assert.deepEqual([calls.cloud, calls.device], [1, 1]);
    assert.equal(text, 'Мама, с днём рождения!');
});

test('a sign-in that is needed is not the phone\'s to answer', async (t) => {
    const { calls, text } = await speak(t, {
        route: 'cloud', cloud: { success: false, hasInstruction: false, error: 'Session expired', failure: { status: 401 } },
        model: reads({ action: 'write' }, 'НЕТ'), heard: 'Напиши поздравление маме',
    });
    assert.deepEqual([calls.cloud, calls.device], [1, 0]);
    assert.equal(text, 'Напиши поздравление маме');
});

test('nobody could do it: the words stay in the note', async (t) => {
    const { calls, text } = await speak(t, {
        route: 'cloud', cloud: { success: false, hasInstruction: false, error: 'Agent request failed (503)', failure: { status: 503 } }, heard: 'Напиши поздравление маме',
    });
    assert.deepEqual([calls.cloud, calls.device], [1, 0]);
    assert.equal(text, 'Напиши поздравление маме');
});

test('dictation never reaches the phone\'s model', async (t) => {
    const { calls, text } = await speak(t, { model: reads({ action: 'write' }, 'НЕТ'), heard: 'Надо написать письмо начальнику про отпуск' });
    assert.equal(calls.model, 0);
    assert.equal(text, 'Надо написать письмо начальнику про отпуск');
});

test('without a transcript the words heard live are the note, also offline', async (t) => {
    const { text } = await speak(t, { route: null, heard: { error: 'Network request failed', errorKind: 'network' }, live: 'купить билеты на поезд' });
    assert.equal(count(text.toLowerCase(), 'купить билеты на поезд'), 1, text);
});

test('a language the rules do not know: the open list changes in place', async (t) => {
    const { calls, text } = await speak(t, {
        note: '<ul data-type="taskList"><li data-checked="false" data-type="taskItem"><label><input type="checkbox"></label><div><p>Milch</p></div></li></ul>',
        model: reads({ action: 'add', items: ['Käse'] }), heard: 'Füge Käse hinzu',
    });
    assert.equal(calls.model, 1);
    assert.equal(count(text, 'Käse'), 1, text);
    assert.equal(count(text, 'Milch'), 1, text);
    assert.equal(count(text, 'hinzu'), 0, text);
});

test('a text written into a note that has its own words goes under them', async (t) => {
    const { text } = await speak(t, { note: '<p>Мама любит пионы</p>', model: reads({ action: 'write' }, 'Мама, с праздником!'), heard: 'Напиши поздравление маме' });
    assert.equal(text, 'Мама любит пионы\nМама, с праздником!');
});

test('half of a long recording waits for its whole text when the network is to blame', async (t) => {
    const { text } = await speak(t, { route: null, duration: 90, heard: { error: 'Network request failed', errorKind: 'network' }, live: 'купить билеты' });
    assert.equal(count(text.toLowerCase(), 'купить билеты'), 0, text);
});

const BREAD = '<ul data-type="taskList"><li data-checked="false" data-type="taskItem"><label><input type="checkbox"></label><div><p>Хлеб</p></div></li></ul>';
for (const [commands, heard, expected] of [
    [true, 'Добавь сыр', 'Хлеб|Сыр'],
    [false, 'Добавь сыр', 'Хлеб|Добавь сыр'],
    [false, 'Напомни завтра в девять позвонить маме', 'Хлеб|Напомни завтра в девять позвонить маме'],
]) {
    test(`voice commands switched ${commands ? 'on' : 'off'}: «${heard}» (review 2027-01-01)`, async (t) => {
        const { calls, text } = await speak(t, { note: BREAD, commands, model: reads({ action: 'write' }, 'НЕТ'), heard });
        assert.deepEqual([calls.cloud, calls.device, calls.model], [0, 0, 0]);
        assert.equal(text.replace(/\n+/g, '|'), expected);
    });
}

test('whoever had voice commands switched off in 1.0.133 keeps them off (review 2027-01-01)', async () => {
    const launched = async (stored) => {
        const disk = new Map(Object.entries(stored));
        const AsyncStorage = {
            getItem: async (key) => disk.get(key) ?? null,
            setItem: async (key, value) => void disk.set(key, value),
            removeItem: async (key) => void disk.delete(key),
            multiGet: async (keys) => keys.map((key) => [key, disk.get(key) ?? null]),
            multiSet: async (pairs) => pairs.forEach(([key, value]) => disk.set(key, value)),
        };
        const settings = loadUtils({
            '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
            'expo-secure-store': { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} },
        })('utils/storage');
        await new Promise(setImmediate);
        return settings;
    };
    const old = { vaulto_agent_mode_enabled: 'false', vaulto_agent_mode_reset_v3: 'done' };
    const off = await launched(old);
    assert.equal(off.getVoiceCommandsEnabledCached(), false);
    await off.setVoiceCommandsEnabled(true);
    assert.equal(await off.getVoiceCommandsEnabled(), true);
    assert.equal((await launched({})).getVoiceCommandsEnabledCached(), true);
    assert.equal((await launched({ vaulto_agent_mode_enabled: 'false' })).getVoiceCommandsEnabledCached(), true, 'an older switch does not count');
    const first = await launched({});
    await first.setVoiceCommandsEnabled(false);
    assert.equal(await first.getVoiceCommandsEnabled(), false, 'switched off on a new phone');

    // The live words, a retry and the background pass ask the switch too; it is in Settings beside the clean-up.
    const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(source('src/services/pendingTranscriptionRetry.ts'), /const wordForWord = job\.micMode === 'force_text' \|\| !\(await getVoiceCommandsEnabled\(\)\);/);
    assert.match(source('src/screens/NoteEditScreen.tsx'), /structure: getVoiceCommandsEnabledCached\(\),/);
    assert.match(source('src/screens/NoteEditScreen.tsx'), /getVoiceCommandsEnabledCached\(\) \? options : \{ \.\.\.options, micMode: 'force_text' \}/);
    assert.match(source('src/screens/SettingsScreen.tsx'), /page === 'voice' && \(\s*<Section>\s*<Row\s*title=\{t\('settings\.voice\.commands'/);
});
