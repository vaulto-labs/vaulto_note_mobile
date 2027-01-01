const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function load(file, imports = {}, globals = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: (name) => { if (!(name in imports)) throw Error(`Unexpected dependency ${name}`); return imports[name]; }, console, setTimeout, clearTimeout, AbortController, ...globals }, { filename: file });
  return exports;
}
const policy = load('src/services/offlineModelPolicy.ts');
const sessionErrors = load('src/utils/sessionErrors.ts');
const guestSession = load('src/utils/guestSession.ts', {}, { Promise, setTimeout, clearTimeout });
const caps = (ram, low = false) => ({ totalMemoryBytes: ram, cpuCount: 4, isLowRamDevice: low });
test('automatic offline downloads keep weak/unknown devices to speech, without blocking explicit capable-device AI', () => {
  assert.equal(policy.recommendSpeechModel(caps(0)), 'base');
  assert.equal(policy.recommendOfflineAI(caps(0)), false);
  assert.equal(policy.recommendSpeechModel(caps(1.5e9)), 'tiny');
  assert.equal(policy.hasLocalAIMemoryBudget(caps(1.5e9)), false);
  assert.equal(policy.recommendSpeechModel(caps(2.5e9)), 'base');
  assert.equal(policy.recommendOfflineAI(caps(2.5e9)), false);
  assert.equal(policy.hasLocalAIMemoryBudget(caps(2.5e9)), true);
  assert.equal(policy.hasLocalAIMemoryBudget(caps(2.5e9), 1280835840), false);
  assert.equal(policy.hasLocalAIMemoryBudget(caps(4e9), 1280835840), true);
  assert.equal(policy.hasLocalAIMemoryBudget(caps(4e9), 2740937888), false);
  assert.equal(policy.recommendOfflineAI(caps(8e9, true)), false);
  assert.equal(policy.recommendSpeechModel(caps(8e9, true)), 'tiny');
  assert.equal(policy.recommendOfflineAI(caps(4e9)), true);
});
test('speech models follow the platform: Turbo only where whisper runs on the GPU', () => {
  assert.equal(JSON.stringify(policy.speechModelLineup('ios')), '["turbo","small","base"]');
  assert.equal(JSON.stringify(policy.speechModelLineup('android')), '["small","base","tiny"]');
  // Android decodes on the CPU: a capable phone gets Small, never Turbo.
  assert.equal(policy.recommendSpeechModel(caps(8e9), 'android'), 'small');
  assert.equal(policy.recommendSpeechModel(caps(3e9), 'android'), 'base');
  assert.equal(policy.recommendSpeechModel(caps(1.5e9), 'android'), 'tiny');
  // iPhones: Metal makes Turbo fast; smaller ones still get Small rather than Base.
  assert.equal(policy.recommendSpeechModel(caps(6e9), 'ios'), 'turbo');
  assert.equal(policy.recommendSpeechModel(caps(3e9), 'ios'), 'small');
  assert.equal(policy.recommendSpeechModel(caps(0), 'ios'), 'small');
  assert.equal(policy.recommendSpeechModel(caps(2e9), 'ios'), 'base');
  // Android flagships (8 GB, 8 cores) may pick Turbo by hand; Small stays the default.
  const flagship = { totalMemoryBytes: 12e9, cpuCount: 8, isLowRamDevice: false };
  assert.equal(policy.isAndroidFlagship(flagship), true);
  assert.equal(policy.isAndroidFlagship({ ...flagship, cpuCount: 6 }), false);
  assert.equal(policy.isAndroidFlagship({ ...flagship, totalMemoryBytes: 6e9 }), false);
  assert.equal(JSON.stringify(policy.speechModelLineup('android', flagship)), '["turbo","small","base"]');
  assert.equal(JSON.stringify(policy.speechModelLineup('android', caps(12e9))), '["small","base","tiny"]');
  assert.equal(policy.recommendSpeechModel(flagship, 'android'), 'small');
  for (const platform of ['ios', 'android']) {
    for (const ram of [0, 1.5e9, 3e9, 8e9]) {
      assert.ok(policy.speechModelLineup(platform).includes(policy.recommendSpeechModel(caps(ram), platform)));
    }
  }
});
function queueStore() {
  const values = new Map();
  let failWrite = false;
  const storage = {
    getItem: async (key) => { await new Promise(r => setTimeout(r, 2)); return values.get(key) ?? null; },
    setItem: async (key, value) => { if (failWrite) throw Error('storage full'); values.set(key, value); },
    removeItem: async (key) => { values.delete(key); }, getAllKeys: async () => [...values.keys()],
  };
  return { values, fail: () => { failWrite = true; }, restart: () => load('src/services/pendingTranscriptions.ts', { '@react-native-async-storage/async-storage': storage, '../utils/pendingRetryPlan': load('src/utils/pendingRetryPlan.ts', { './unreadableNote': load('src/utils/unreadableNote.ts') }), '../utils/pendingQueueLink': load('src/utils/pendingQueueLink.ts'), '../utils/localOwner': load('src/utils/localOwner.ts') }) };
}
const plain = (value) => JSON.parse(JSON.stringify(value));
test('pending recordings survive cold module restart and keep their original target version', async () => {
  const store = queueStore(); const queue = store.restart();
  await queue.enqueuePendingTranscription('a', { noteId: 'note', recordingId: 'r', variantId: 'summary' });
  const reloaded = store.restart();
  assert.deepEqual(plain(await reloaded.getPendingTranscriptions('a', 'note')), [{ noteId: 'note', recordingId: 'r', variantId: 'summary' }]);
});
test('a transcript kept for the note survives a cold restart, encrypted, and is not overwritten by a later failure', async () => {
  const store = queueStore(); const queue = store.restart();
  await queue.enqueuePendingTranscription('a', { noteId: 'note', recordingId: 'r', variantId: 'original' });
  assert.equal(await queue.keepPendingTranscript('a', 'note', 'gone', 'v3d.x'), false);
  assert.equal(await queue.keepPendingTranscript('a', 'note', 'r', 'v3d.ciphertext'), true);
  // Only the caller's ciphertext is stored; this module never sees the words.
  assert.ok(!store.values.get('vaulto_pending_transcriptions_v1:a').includes('make a list'));
  const reloaded = store.restart();
  await reloaded.markPendingTranscriptionFailed('a', 'note', 'r', 'error');
  assert.deepEqual(plain(await reloaded.getPendingTranscriptions('a', 'note')), [{ noteId: 'note', recordingId: 'r', variantId: 'original', transcript: 'v3d.ciphertext', failure: 'awaitingNote' }]);
  // A damaged entry loses only the unreadable field.
  store.values.set('vaulto_pending_transcriptions_v1:b', JSON.stringify([{ noteId: 'n', recordingId: 'q', variantId: 'original', transcript: 42 }]));
  assert.deepEqual(plain(await reloaded.getPendingTranscriptions('b')), [{ noteId: 'n', recordingId: 'q', variantId: 'original' }]);
});
test('concurrent recording/reconnect writes do not lose jobs; acknowledgements are scoped and idempotent', async () => {
  const store = queueStore(); const queue = store.restart();
  await Promise.all(Array.from({ length: 12 }, (_, i) => queue.enqueuePendingTranscription('a', { noteId: 'n', recordingId: `r${i}`, variantId: 'original' })));
  await queue.enqueuePendingTranscription('a', { noteId: 'other', recordingId: 'r0', variantId: 'original' });
  await queue.enqueuePendingTranscription('b', { noteId: 'n', recordingId: 'r0', variantId: 'original' });
  assert.equal((await queue.getPendingTranscriptions('a', 'n')).length, 12);
  await Promise.all([queue.removePendingTranscription('a', 'n', 'r0'), queue.removePendingTranscription('a', 'n', 'r0')]);
  assert.equal((await queue.getPendingTranscriptions('a', 'n')).length, 11);
  assert.equal((await queue.getPendingTranscriptions('a', 'other')).length, 1);
  await queue.clearPendingTranscriptions('a');
  assert.equal((await queue.getPendingTranscriptions('a', 'n')).length, 0);
  assert.equal((await queue.getPendingTranscriptions('b', 'n')).length, 1);
});
test('failed persistence rejects instead of promising a durable retry', async () => {
  const store = queueStore(); store.fail();
  await assert.rejects(store.restart().enqueuePendingTranscription('a', { noteId: 'n', recordingId: 'r', variantId: 'original' }), /storage full/);
  assert.equal((await store.restart().getPendingTranscriptions('a', 'n')).length, 0);
});
function transcription(options = {}) {
  const state = { downloaded: false, offline: false, privateMode: false, localEnabled: true, converted: false, limited: false, networkFailure: false, status: 200, provider: 'vaulto_ai', ...options };
  const calls = { cloud: 0, local: 0, limit: 0, keys: [], timings: [], uploads: [], keepAlive: [], progress: [], events: [], pauses: [] };
  class CloudAIDisabled extends Error {}
  class CloudAIProviderUnavailable extends Error {}
  const imports = {
    axios: { isAxiosError: () => false },
    'expo-file-system/legacy': { getInfoAsync: async (uri) => ({ exists: true, size: state.sizeBytes ?? (uri.endsWith('.wav') ? 44 + 32 * 5000 : 100) }), deleteAsync: async () => {} },
    'expo-file-system': { File: class File { constructor(uri) { this.name = uri.split('/').pop(); } async bytes() { calls.events.push('read'); return new Uint8Array(4); } } },
    // No AppState unless a test sets one: the quick second try needs the app in the foreground.
    'react-native': { Platform: { OS: 'android' }, get AppState() { return state.appState ? { currentState: state.appState } : undefined; } },
    '../utils/env': { API_URL: 'https://qa.invalid' },
    '../utils/storage': { storage: { getToken: async () => 'synthetic-token' }, getAIProvider: async () => state.provider, getOnDeviceTranscription: async () => state.privateMode, getLocalModelsEnabled: async () => state.localEnabled, getTranscriptionLanguage: async () => 'auto', getSpeechVocabulary: async () => state.vocabulary ?? '', getOpenAIApiKey: async () => 'synthetic-key', getOpenAIBaseUrl: async () => state.baseUrl ?? 'https://qa.invalid' },
    '../utils/featureFlags': { LOCAL_WHISPER_ENABLED: true },
    '../utils/whisperText': {
      stripWhisperHallucinations: (text) => text, toWhisperLanguages: () => [],
      normalizeVocabulary: (raw) => (raw || '').split(',').map((term) => term.trim()).filter(Boolean),
      vocabularyPrompt: (terms) => (terms.length ? `${terms.join(', ')}.` : ''),
      stripPromptEcho: (text, terms) => (terms.length && text === `${terms.join(', ')}.` ? '' : text),
    },
    '../utils/checklistCleanup': load('src/utils/checklistCleanup.ts'),
    'expo-localization': { getLocales: () => [] },
    '../utils/openaiCompat': load('src/utils/openaiCompat.ts'), '../utils/richContent': {},
    '../utils/uuid': { generateUUID: async () => 'qa-request' },
    '../utils/authEvents': {}, '../utils/deviceIdentity': {},
    // The upload asks for a token renewed ahead of expiry; the account check is the real, dependency-free code.
    '../api/tokenRefresh': { freshAccessToken: async () => 'synthetic-token', REQUEST_REFRESH_MARGIN_MS: 60000 },
    '../utils/sessionErrors': sessionErrors,
    '../utils/cloudAudioLimit': load('src/utils/cloudAudioLimit.ts'),
    '../utils/guestSession': guestSession,
    '../utils/connectivity': { isDeviceOffline: async () => state.offline },
    '../utils/limitEvents': { onLimitReached: { emit: () => { calls.limit++; } } },
    '../utils/audioRejected': load('src/utils/audioRejected.ts'),
    '../utils/transportFailure': {
      ...load('src/utils/transportFailure.ts', { './errorMessage': load('src/utils/errorMessage.ts', { './cloudAudioLimit': load('src/utils/cloudAudioLimit.ts'), './audioRejected': load('src/utils/audioRejected.ts') }) }),
      pauseBeforeCloudRetry: async (ms) => { calls.pauses.push(ms); state.duringPause?.(state); },
    },
    '../utils/aiLimitState': { clearAiLimit: () => {}, isLlmLimitReason: () => false, markAiLimitReached: () => {} },
    './cloudAIConsent': {
      CloudAIDisabled,
      CloudAIProviderUnavailable,
      authorizeVaultoAIRequest: async () => {
        if (state.cloudOff) throw new CloudAIDisabled('Cloud AI is off in Settings.');
        if (state.providerUnavailable) throw new CloudAIProviderUnavailable('Could not verify the cloud AI provider.');
        return () => ({ 'X-Vaulto-AI-Provider': 'vaulto_local' });
      },
      requireCloudAI: async () => {
        if (state.cloudOff) throw new CloudAIDisabled('Cloud AI is off in Settings.');
        return () => {};
      },
      isCloudAIAllowed: async () => !state.cloudOff,
      forgetCloudAIProvider: () => {},
    },
    './heardLanguages': { noteHeardSpeech: async () => {}, getHeardLanguages: async () => [], phoneLocaleTags: () => ['ru-RU'] },
    '../utils/speechLanguage': { knownLanguages: () => ['ru'], misheardLanguage: (text) => (state.misheard && text === 'Kupiłem kurczaka' ? 'pl' : ''), retryLanguage: () => 'ru' },
    './localSpeechSpeed': { recordLocalTranscription: async (elapsedMs, audioMs) => { calls.timings.push({ elapsedMs, audioMs }); } },
    '../utils/transcriptionKeepAlive': load('src/utils/transcriptionKeepAlive.ts'),
    '../utils/filesInUse': { holdFile: () => () => {} },
    './transcriptionForeground': {
      shouldKeepAliveForUpload: (size) => size >= (state.keepAliveBytes ?? 1_000_000),
      withTranscriptionKeepAlive: async (task) => {
        const hold = { released: false };
        calls.keepAlive.push(hold);
        try { return await task((percent) => calls.progress.push(percent)); } finally { hold.released = true; }
      },
    },
    './LocalWhisperService': {
      getLocalWhisperModelStatus: async () => {
        if (state.modelStatusError) throw Error('Model storage is unavailable');
        return { isDownloaded: state.downloaded };
      },
      prepareAudioForLocalWhisper: async (uri) => (state.converted ? 'file://converted.wav' : uri),
      transcribeWithLocalWhisperTimed: async (_uri, options) => {
        calls.local++;
        calls.localOptions = options;
        calls.background = [...(calls.background || []), !!options?.background];
        if (state.localYields) throw Error('local_whisper_yielded');
        options?.onProgress?.(50);
        if (state.localThrows) throw Error('whisper crashed');
        return { text: 'Local transcript', segments: [{ text: 'Local transcript', start: 0, end: 1.2 }] };
      },
    },
  };
  const service = load('src/services/TranscriptionService.ts', imports, {
    Error, TypeError,
    FormData: class { append(field, value, filename) { if (field === 'file') { calls.uploads.push(filename); calls.filePart = value; } if (field === 'model' || field.startsWith('language')) calls.modelFields = [...(calls.modelFields || []), [field, value]]; if (field === 'language') calls.formLanguage = value; if (field === 'prompt') calls.prompts = [...(calls.prompts || []), value]; } },
    fetch: async (_url, init) => {
      // Like expo/fetch: the file part is read, then the body goes to the native request.
      if (state.readsBody) { await calls.filePart.bytes(); calls.events.push('native request started'); await new Promise((resolve) => setTimeout(resolve, 5)); }
      calls.cloud++; calls.keys.push(init.headers['Idempotency-Key']);
      if (state.networkFailure === 'timeout') { const error = new Error('Aborted'); error.name = 'AbortError'; throw error; }
      if (state.networkFailure) { if (state.networkFailures !== undefined && state.networkFailures-- <= 0) state.networkFailure = false; else throw new TypeError('Network request failed'); }
      const status = state.limited ? 403 : (state.statuses?.length ? state.statuses.shift() : state.status);
      calls.languages = [...(calls.languages || []), calls.formLanguage];
      const misheardFirst = state.misheard && calls.cloud === 1;
      return { status, ok: status === 200, headers: { get: (name) => (name === 'retry-after' ? (state.retryAfter ?? null) : 'application/json') }, json: async () => ({ text: misheardFirst ? 'Kupiłem kurczaka' : (state.cloudText ?? 'Cloud transcript'), detail: state.detail ?? 'Rejected request', ...(status === 409 && state.code ? { code: state.code } : {}), ...(state.serverSegments || {}) }) };
    },
  });
  return { service, calls, state };
}
test('"request sent" comes once the upload is with the native request, once per transcription, never for the phone', async () => {
  const cloud = transcription({ readsBody: true, statuses: [412] });
  const result = await cloud.service.transcribeAudio('file:///cache/a.m4a', undefined, { onSent: () => cloud.calls.events.push('sent') });
  assert.equal(result.success, true);
  // Sent again (the server switched providers, 412): the signal has already gone.
  assert.deepEqual(cloud.calls.events, ['read', 'native request started', 'sent', 'read', 'native request started']);
  const custom = transcription({ readsBody: true, provider: 'openai' });
  await custom.service.transcribeAudio('file:///cache/a.m4a', undefined, { onSent: () => custom.calls.events.push('sent') });
  assert.deepEqual(custom.calls.events, ['read', 'native request started', 'sent']);
  const phone = transcription({ readsBody: true, privateMode: true, downloaded: true });
  await phone.service.transcribeAudio('file:///cache/a.m4a', undefined, { onSent: () => phone.calls.events.push('sent') });
  assert.deepEqual(phone.calls.events, []);
  const plainUpload = transcription({ readsBody: true });
  await plainUpload.service.transcribeAudio('file:///cache/a.m4a');
  assert.deepEqual(plainUpload.calls.events, ['read', 'native request started'], 'without a listener nothing changes');
});
test('cloud AI is used without asking; switched off, the phone transcribes or nothing is sent', async () => {
  assert.equal(await transcription().service.isCloudTranscriptionAllowed(), true);
  assert.equal(await transcription({ provider: 'openai' }).service.isCloudTranscriptionAllowed(), true);
  assert.equal(await transcription({ cloudOff: true }).service.isCloudTranscriptionAllowed(), false);
  // On by default: straight to the cloud.
  const cloud = transcription();
  const sent = await cloud.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(sent.success, true);
  assert.equal(cloud.calls.cloud, 1);
  // Off, model on the phone: the phone transcribes, nothing is sent.
  const off = transcription({ cloudOff: true, downloaded: true });
  const result = await off.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(off.calls.cloud, 0);
  assert.equal(off.calls.local, 1);
  assert.equal(result.success, true);
  // Off, no model: kept as audio ('cloudOff'), nothing is sent.
  const noModel = transcription({ cloudOff: true });
  const kept = await noModel.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(kept.errorKind, 'cloudOff');
  assert.equal(noModel.calls.cloud, 0);
  // The same for a custom server.
  const custom = transcription({ cloudOff: true, provider: 'openai' });
  const customKept = await custom.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(customKept.errorKind, 'cloudOff');
  assert.equal(custom.calls.cloud, 0);
});
test('own key: OpenAI gets the successor of whisper-1, other servers keep the Whisper name', async () => {
  const official = transcription({ provider: 'openai', baseUrl: 'https://api.openai.com/v1/' });
  assert.equal((await official.service.transcribeAudio('file:///cache/a.m4a', 'pl')).text, 'Cloud transcript');
  assert.deepEqual(official.calls.modelFields, [['model', 'gpt-transcribe'], ['languages[]', 'pl']]);
  const other = transcription({ provider: 'openai' });
  await other.service.transcribeAudio('file:///cache/a.m4a', 'pl');
  assert.deepEqual(other.calls.modelFields, [['model', 'whisper-1'], ['language', 'pl']]);
});
test('phrase times the server estimated from pauses are read like any other', async () => {
  const segments = [{ start: 0.5, end: 2.7, text: 'Cloud transcript' }];
  const result = await transcription({ serverSegments: { segments, segments_source: 'aligned', segments_method: 'pauses', duration: 6 } }).service.transcribeAudio('file:///cache/a.m4a');
  assert.deepEqual(plain(result.segments), segments);
  assert.equal(result.segmentsSource, 'aligned');
  assert.equal(result.durationSeconds, 6);
  // A silent meeting part: no phrases, but its length still places the next part.
  const silent = await transcription({ cloudText: '', serverSegments: { duration: 4 } }).service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(silent.segments, undefined);
  assert.equal(silent.durationSeconds, 4);
});
test('phrase timestamps: requested opt-in, read when the server sends them, absent otherwise', async () => {
  const old = transcription();
  const plainResult = await old.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(plainResult.success, true);
  assert.equal(plainResult.segments, undefined);
  const timed = transcription({ serverSegments: { segments: [{ start: 0, end: 1.5, text: 'Cloud transcript' }, { start: 'x', end: 2, text: 'bad' }], segments_source: 'aligned', duration: 1.5 } });
  const timedResult = await timed.service.transcribeAudio('file:///cache/a.m4a');
  assert.deepEqual(plain(timedResult.segments), [{ start: 0, end: 1.5, text: 'Cloud transcript' }]);
  assert.equal(timedResult.segmentsSource, 'aligned');
  assert.equal(timedResult.durationSeconds, 1.5);
  const local = transcription({ downloaded: true, privateMode: true, converted: true });
  const localResult = await local.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(localResult.segmentsSource, 'device');
  assert.equal(localResult.durationSeconds, 5);
});
test('long work holds the background keep-alive and always lets it go', async () => {
  const local = transcription({ downloaded: true, privateMode: true });
  assert.equal((await local.service.transcribeAudio('file:///cache/a.m4a')).success, true);
  assert.equal(local.calls.keepAlive.length, 1, 'on-device transcription is held');
  assert.equal(local.calls.keepAlive[0].released, true);
  assert.deepEqual(local.calls.progress, [50], 'Whisper progress reaches the notification');

  const failed = transcription({ downloaded: true, privateMode: true, localThrows: true });
  assert.equal((await failed.service.transcribeAudio('file:///cache/a.m4a')).success, false);
  assert.equal(failed.calls.keepAlive[0].released, true, 'released on failure too');

  const shortCloud = transcription();
  await shortCloud.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(shortCloud.calls.keepAlive.length, 0, 'a short upload shows no notification');

  const longCloud = transcription({ keepAliveBytes: 100 });
  assert.equal((await longCloud.service.transcribeAudio('file:///cache/a.m4a')).text, 'Cloud transcript');
  assert.equal(longCloud.calls.keepAlive.length, 1, 'a long upload is held');
  assert.equal(longCloud.calls.keepAlive[0].released, true);
});
test('my words go to the recognizer as its prompt, and the prompt read back on silence is no transcript', async () => {
  const none = transcription();
  await none.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(none.calls.prompts, undefined, 'no words, no prompt field');

  const cloud = transcription({ vocabulary: 'Vaulto, Анна Ковальчук' });
  const said = await cloud.service.transcribeAudio('file:///cache/a.m4a');
  assert.deepEqual(cloud.calls.prompts, ['Vaulto, Анна Ковальчук.']);
  assert.equal(said.text, 'Cloud transcript');

  const echo = transcription({ vocabulary: 'Vaulto, Анна Ковальчук', cloudText: 'Vaulto, Анна Ковальчук.', serverSegments: { segments: [{ start: 0, end: 2, text: 'Vaulto, Анна Ковальчук.' }] } });
  const silent = await echo.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(silent.text, '');
  assert.equal(silent.segments, undefined, 'the read-back hint has no phrases to tap');

  const custom = transcription({ provider: 'openai', vocabulary: 'Vaulto' });
  await custom.service.transcribeAudio('file:///cache/a.m4a');
  assert.deepEqual(custom.calls.prompts, ['Vaulto.']);

  const local = transcription({ downloaded: true, privateMode: true, vocabulary: 'Vaulto, Кубернетес' });
  await local.service.transcribeAudio('file:///cache/a.m4a');
  assert.deepEqual(plain(local.calls.localOptions.vocabulary), ['Vaulto', 'Кубернетес']);
});
test('a misheard language is asked for once more in the person’s language', async () => {
  const { service, calls } = transcription({ misheard: true });
  const result = await service.transcribeAudio('file:///cache/a.m4a', undefined, { idempotencyKey: 'rec-1' });
  assert.equal(result.text, 'Cloud transcript');
  assert.equal(result.language, 'ru');
  assert.equal(calls.cloud, 2);
  assert.deepEqual(calls.keys, ['rec-1', 'rec-1-ru'], 'the retry is a new request, not a replay');
  assert.equal(calls.languages[1], 'ru');

  const plainRun = transcription();
  await plainRun.service.transcribeAudio('file:///cache/a.m4a');
  assert.equal(plainRun.calls.cloud, 1, 'a normal transcript is sent once');
});
test('a recording key used for another request goes once more under a key for this one; other refusals carry their status', async () => {
  // The language changed since the first attempt: the server answers 409
  // idempotency_key_reused for the recording id forever. One more request
  // under recording + language (charged once, replayed after that).
  const reused = transcription({ statuses: [409], code: 'idempotency_key_reused' });
  const result = await reused.service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
  assert.equal(result.success, true);
  assert.deepEqual(reused.calls.keys, ['rec-1', 'rec-1:rekey:ru']);
  // The new key refused too: no third request, the refusal says what it was.
  const twice = transcription({ statuses: [409, 409], code: 'idempotency_key_reused' });
  const refused = await twice.service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
  assert.equal(refused.success, false);
  assert.equal(twice.calls.cloud, 2);
  assert.equal(refused.httpStatus, 409);
  assert.equal(refused.errorCode, 'idempotency_key_reused');
  // Still running on the server: no new key, the caller tries later.
  const running = transcription({ statuses: [409], code: 'idempotency_request_in_progress' });
  const later = await running.service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
  assert.equal(running.calls.cloud, 1);
  assert.equal(later.errorCode, 'idempotency_request_in_progress');
  const serverError = transcription({ status: 500 });
  assert.equal((await serverError.service.transcribeAudio('file:///cache/a.m4a', 'ru')).httpStatus, 500);
});
test('transcription uploads preserve the materialized audio filename for every container', async () => {
  const { service, calls } = transcription();
  for (const name of ['legacy-retry.wav', 'native-recording.m4a', 'imported.mp3']) {
    await service.transcribeAudio(`file:///cache/${name}`);
  }
  assert.deepEqual(calls.uploads, ['legacy-retry.wav', 'native-recording.m4a', 'imported.mp3']);
});
test('an upstream rejection keeps the recording recoverable and has an actionable error', async () => {
  // A 500 keeps its behaviour; a gateway down for a moment (502/503/504) is a
  // lost connection, so a ready model on the phone takes over.
  const { service, calls } = transcription({ status: 500, detail: 'External provider error', downloaded: true });
  const result = await service.transcribeAudio('file:///cache/recording.wav');
  assert.equal(result.success, false);
  assert.equal(result.error, 'transcription_provider_error');
  assert.equal(calls.cloud, 1);
  assert.equal(calls.local, 0);
  const gateway = transcription({ status: 502, detail: 'External provider error', downloaded: true });
  const fallback = await gateway.service.transcribeAudio('file:///cache/recording.wav');
  assert.equal(fallback.success, true);
  assert.equal(gateway.calls.local, 1);
});
test('a gateway restarting (502/503/504, a dropped connection) gets one quick second try before the phone\'s model', async () => {
  // Back after the pause: the cloud's text, same key, the phone's model never started.
  for (const status of [502, 503, 504]) {
    const { service, calls } = transcription({ statuses: [status, 200], downloaded: true, appState: 'active' });
    const result = await service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
    assert.equal(result.success, true, String(status));
    assert.equal(result.text, 'Cloud transcript');
    assert.equal(calls.cloud, 2);
    assert.deepEqual(calls.keys, ['rec-1', 'rec-1'], 'the gateway dedups by key: no double charge');
    assert.deepEqual(calls.pauses, [2500]);
    assert.equal(calls.local, 0);
  }
  // Still down: only one more try, then the phone's model as before.
  const down = transcription({ status: 502, downloaded: true, appState: 'active', retryAfter: '30' });
  const fallback = await down.service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
  assert.equal(fallback.success, true);
  assert.equal(down.calls.cloud, 2);
  assert.deepEqual(down.calls.pauses, [5000], 'Retry-After, at most 5 s');
  assert.equal(down.calls.local, 1);
  // Without a model: the second try's answer goes to the caller (the queue), not a third.
  const noModel = transcription({ status: 503, appState: 'active' });
  assert.equal((await noModel.service.transcribeAudio('file:///cache/a.m4a', 'ru')).httpStatus, 503);
  assert.equal(noModel.calls.cloud, 2);
  // A dropped connection that comes back.
  const dropped = transcription({ networkFailure: true, networkFailures: 1, downloaded: true, appState: 'active' });
  const back = await dropped.service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
  assert.equal(back.text, 'Cloud transcript');
  assert.equal(dropped.calls.cloud, 2);
  assert.equal(dropped.calls.local, 0);
  // The second try finds the first still running on the gateway (409 in progress):
  // the first failure stays the answer, so the model (or the queue) takes over.
  for (const downloaded of [true, false]) {
    const busy = transcription({ statuses: [502, 409], code: 'idempotency_request_in_progress', downloaded, appState: 'active' });
    const answer = await busy.service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
    assert.equal(busy.calls.cloud, 2);
    if (downloaded) assert.equal(busy.calls.local, 1);
    else assert.equal(answer.httpStatus, 502, 'kept as a transport failure for the queue');
  }
  // The provider check unreachable (nothing sent): tried again too.
  const provider = transcription({ providerUnavailable: true, downloaded: true, appState: 'active', duringPause: (s) => { s.providerUnavailable = false; } });
  assert.equal((await provider.service.transcribeAudio('file:///cache/a.m4a', 'ru')).text, 'Cloud transcript');
  assert.equal(provider.calls.local, 0);
});
test('no second cloud try for a 500, refused audio, limits, 413, a timeout, the queue, the background or offline', async () => {
  const cases = [
    { status: 500, detail: 'External provider error' },
    { status: 422, code: 'invalid_audio' },
    { limited: true },
    { status: 413 },
    { networkFailure: 'timeout' },
    { status: 502, appState: 'background' },
    { status: 502, appState: undefined },
    { status: 502, duringPause: (s) => { s.offline = true; } },
  ];
  for (const patch of cases) {
    const { service, calls } = transcription({ downloaded: true, appState: 'active', ...patch });
    await service.transcribeAudio('file:///cache/a.m4a', 'ru', { idempotencyKey: 'rec-1' });
    assert.equal(calls.cloud, 1, JSON.stringify(patch));
  }
  // The background queue tries again on its own schedule.
  const queued = transcription({ status: 502, appState: 'active' });
  await queued.service.transcribeAudio('file:///cache/a.m4a', 'ru', { cloudOnly: true, idempotencyKey: 'rec-1' });
  assert.equal(queued.calls.cloud, 1);
  assert.deepEqual(queued.calls.pauses, []);
});
test('protected audio never falls back to the cloud, including when no model is available', async () => {
  for (const downloaded of [false, true]) {
    const { service, calls } = transcription({ downloaded });
    const result = await service.transcribeAudio('file://fictional.m4a', undefined, { onDeviceOnly: true });
    assert.equal(calls.cloud, 0);
    assert.equal(result.success, downloaded);
    assert.equal(calls.local, downloaded ? 1 : 0);
    if (!downloaded) assert.equal(result.error, service.ON_DEVICE_MODEL_REQUIRED);
  }
});
test('the background retry on the phone: the note\'s Whisper path, marked as background, never an upload', async () => {
  for (const patch of [{ privateMode: true }, { provider: 'local' }, { offline: true }, {}]) {
    const { service, calls } = transcription({ downloaded: true, ...patch });
    const result = await service.transcribeAudio('file://fictional.m4a', undefined, { onDeviceOnly: true, background: true, idempotencyKey: 'rec-1' });
    assert.equal(result.success, true, JSON.stringify(patch));
    assert.equal(calls.cloud, 0);
    assert.deepEqual(calls.background, [true]);
    assert.equal(calls.keepAlive.length, 1, 'held like the note\'s own run');
  }
  // Giving the model to the person comes back as that error, not as an upload.
  const yielded = transcription({ downloaded: true, privateMode: true, localYields: true });
  const result = await yielded.service.transcribeAudio('file://fictional.m4a', undefined, { onDeviceOnly: true, background: true });
  assert.equal(result.success, false);
  assert.equal(result.error, 'local_whisper_yielded');
  assert.equal(yielded.calls.cloud, 0);
  // The note's own runs are not background ones.
  const screen = transcription({ downloaded: true, privateMode: true });
  await screen.service.transcribeAudio('file://fictional.m4a');
  assert.deepEqual(screen.calls.background, [false]);
});
test('phone-only preference never uploads audio when the downloaded model becomes unavailable', async () => {
  for (const provider of ['vaulto_ai', 'openai', 'local']) {
    for (const unavailable of [{ downloaded: false }, { downloaded: true, modelStatusError: true }]) {
      const { service, calls } = transcription({ privateMode: true, provider, ...unavailable });
      const modes = [];
      const result = await service.transcribeAudio('file://fictional.m4a', undefined, { onMode: mode => modes.push(mode) });
      assert.equal(calls.cloud, 0, `Privacy preference must survive a missing model (${provider})`);
      assert.equal(calls.local, 0);
      assert.equal(result.success, false);
      assert.equal(result.error, service.ON_DEVICE_MODEL_REQUIRED);
      assert.deepEqual(modes, ['device']);
    }
  }
});
test('phone-only voice never selects the cloud command agent, even with only speech installed', async () => {
  const state = { privateMode: false, offline: false, ready: true, model: 'qwen3.5-2b' };
  const { resolveVoiceAgentRoute } = load('src/services/voiceAgent.ts', {
    '../utils/storage': { getAIProvider: async () => 'vaulto_ai', getOnDeviceTranscription: async () => state.privateMode },
    '../utils/connectivity': { isDeviceOffline: async () => state.offline },
    './effectiveProvider': { isLocalLLMReady: async () => state.ready },
    './cloudAIConsent': { getCloudAIEnabled: async () => !state.cloudOff },
    '../utils/spokenRequest': {},
    './LocalLLMService': { getSelectedLocalLLMModel: async () => ({ key: state.model }) },
    '../utils/voiceCommand': load('src/utils/voiceCommand.ts'),
    '../utils/checklistCleanup': load('src/utils/checklistCleanup.ts'),
  });
  assert.equal(await resolveVoiceAgentRoute({ signedIn: true }), 'cloud');
  state.cloudOff = true;
  assert.equal(await resolveVoiceAgentRoute({ signedIn: true }), 'device', '"Cloud AI" off never asks the server');
  state.cloudOff = false;
  state.privateMode = true;
  assert.equal(await resolveVoiceAgentRoute({ signedIn: true }), 'device');
  state.model = 'qwen3.5-0.8b';
  assert.equal(await resolveVoiceAgentRoute({ signedIn: true }), null);
  state.ready = false;
  assert.equal(await resolveVoiceAgentRoute({ signedIn: true }), null);
  state.privateMode = false;
  assert.equal(await resolveVoiceAgentRoute({ signedIn: true, protectedNote: true }), null);
});
test('a downloaded model stays a backup online, activates offline or by choice, and handles exhausted cloud minutes', async () => {
  for (const options of [ {}, { offline: true }, { privateMode: true }, { limited: true } ]) {
    const { service, calls } = transcription({ downloaded: true, ...options });
    const modes = [];
    const result = await service.transcribeAudio('file://fictional.m4a', undefined, { idempotencyKey: 'recording-42', onMode: (mode) => modes.push(mode) });
    assert.equal(result.success, true);
    const directLocal = options.offline || options.privateMode;
    assert.equal(calls.cloud, directLocal ? 0 : 1);
    assert.equal(calls.local, directLocal || options.limited ? 1 : 0);
    assert.equal(calls.limit, 0);
    assert.deepEqual(calls.keys, directLocal ? [] : ['recording-42']);
    assert.deepEqual(modes, directLocal ? ['device'] : options.limited ? ['cloud', 'device'] : ['cloud']);
  }
});

test('online → offline → online switches each new recording automatically without sticking to local processing', async () => {
  const { service, calls, state } = transcription({ downloaded: true });
  const modes = [];
  for (const offline of [false, true, false]) {
    state.offline = offline;
    const result = await service.transcribeAudio('file://fictional.m4a', undefined, { onMode: mode => modes.push(mode) });
    assert.equal(result.success, true);
  }
  assert.deepEqual(modes, ['cloud', 'device', 'cloud']);
  assert.equal(calls.cloud, 2); assert.equal(calls.local, 1);
  state.privateMode = true;
  await service.transcribeAudio('file://fictional.m4a');
  assert.equal(calls.cloud, 2); assert.equal(calls.local, 2);
});

test('a transport failure after the online check uses the downloaded model; reconnection restores cloud', async () => {
  const { service, calls, state } = transcription({ downloaded: true, networkFailure: true });
  const modes = [];
  let result = await service.transcribeAudio('file://fictional.m4a', undefined, { onMode: mode => modes.push(mode) });
  assert.equal(result.success, true); assert.equal(result.text, 'Local transcript');
  assert.deepEqual(modes, ['cloud', 'device']);
  state.networkFailure = false;
  result = await service.transcribeAudio('file://fictional.m4a');
  assert.equal(result.text, 'Cloud transcript');
  assert.equal(calls.local, 1); assert.equal(calls.cloud, 2);
});

test('cloud timeouts and custom-service transport failures also fall back to downloaded speech', async () => {
  for (const options of [{ networkFailure: 'timeout' }, { provider: 'openai', networkFailure: true }]) {
    const { service, calls } = transcription({ downloaded: true, ...options });
    const result = await service.transcribeAudio('file://fictional.m4a');
    assert.equal(result.success, true); assert.equal(result.text, 'Local transcript');
    assert.equal(calls.cloud, 1); assert.equal(calls.local, 1);
  }
});

test('missing offline models and rejected HTTP requests are not disguised as successful local transcription', async () => {
  const missing = transcription({ networkFailure: true });
  const failed = await missing.service.transcribeAudio('file://fictional.m4a');
  assert.equal(failed.success, false); assert.equal(failed.errorKind, 'network'); assert.equal(missing.calls.local, 0);
  for (const status of [400, 422, 500]) {
    const { service, calls } = transcription({ downloaded: true, status });
    assert.equal((await service.transcribeAudio('file://fictional.m4a')).success, false);
    assert.equal(calls.local, 0);
  }
});

test('text improvements return to the chosen cloud after reconnecting and respect an explicit local choice', async () => {
  const state = { provider: 'vaulto_ai', offline: false, downloaded: true, privateMode: false, localEnabled: true, guest: false, cloudOff: false };
  const { getEffectiveAIProvider } = load('src/services/effectiveProvider.ts', {
    './cloudAIConsent': { getCloudAIEnabled: async () => !state.cloudOff },
    '../utils/storage': {
      getAIProvider: async () => state.provider,
      getOnDeviceTranscription: async () => state.privateMode,
      getLocalModelsEnabled: async () => state.localEnabled,
      storage: { getUserProfile: async () => (state.guest ? { is_verified: false, provider: 'anonymous' } : { is_verified: true, provider: 'email' }) },
    },
    '../utils/connectivity': { isDeviceOffline: async () => state.offline },
    '../utils/featureFlags': { LOCAL_MODELS_ENABLED: true },
    './LocalLLMService': { isLocalLLMRuntimeAvailable: () => true, getLocalLLMModelStatus: async () => ({ isDownloaded: state.downloaded }) },
  });
  for (const offline of [false, true, false]) {
    state.offline = offline;
    assert.equal(await getEffectiveAIProvider(), offline ? 'local' : 'vaulto_ai');
  }
  state.provider = 'local';
  assert.equal(await getEffectiveAIProvider(), 'local');
  // "Cloud AI" off in Settings: the downloaded model answers, online too.
  state.provider = 'vaulto_ai'; state.cloudOff = true;
  assert.equal(await getEffectiveAIProvider(), 'local');
  state.cloudOff = false;
  state.provider = 'vaulto_ai'; state.privateMode = true;
  assert.equal(await getEffectiveAIProvider(), 'local');
  state.privateMode = false;
  // Local models switched off: the files stay, but offline AI does not use them.
  state.offline = true; state.localEnabled = false;
  assert.equal(await getEffectiveAIProvider(), 'vaulto_ai');
  state.localEnabled = true;
  state.provider = 'vaulto_ai'; state.offline = true; state.downloaded = false;
  assert.equal(await getEffectiveAIProvider(), 'vaulto_ai');
  // A guest (no cloud AI) with the model on the phone uses it online too...
  state.offline = false; state.guest = true; state.downloaded = true;
  assert.equal(await getEffectiveAIProvider(), 'local');
  // ...but not without the model, nor with the models switched off.
  state.downloaded = false;
  assert.equal(await getEffectiveAIProvider(), 'vaulto_ai');
  state.downloaded = true; state.localEnabled = false;
  assert.equal(await getEffectiveAIProvider(), 'vaulto_ai');
  // A signed-in user online keeps the cloud they chose.
  state.localEnabled = true; state.guest = false;
  assert.equal(await getEffectiveAIProvider(), 'vaulto_ai');
});

test('the cloud is the default; downloaded models take over offline only while switched on', async () => {
  // Fresh install: no models, online -> cloud.
  let run = transcription();
  assert.equal((await run.service.transcribeAudio('file://fictional.m4a')).text, 'Cloud transcript');
  assert.equal(run.calls.local, 0);
  // Models on the phone and online: still the cloud.
  run = transcription({ downloaded: true });
  assert.equal((await run.service.transcribeAudio('file://fictional.m4a')).text, 'Cloud transcript');
  // Offline (airplane mode) with models: the phone, no upload attempt.
  run = transcription({ downloaded: true, offline: true });
  assert.equal((await run.service.transcribeAudio('file://fictional.m4a')).text, 'Local transcript');
  assert.equal(run.calls.cloud, 0);
  // Switched off: the files are kept but not used, offline or on a network failure.
  run = transcription({ downloaded: true, offline: true, localEnabled: false });
  assert.equal(await run.service.isOnDeviceTranscriptionActive(), false);
  run = transcription({ downloaded: true, localEnabled: false, networkFailure: true });
  await run.service.transcribeAudio('file://fictional.m4a');
  assert.equal(run.calls.local, 0);
  // Protected notes never upload, so they still use the model on the phone.
  run = transcription({ downloaded: true, localEnabled: false });
  assert.equal((await run.service.transcribeAudio('file://fictional.m4a', undefined, { onDeviceOnly: true })).text, 'Local transcript');
  assert.equal(run.calls.cloud, 0);
});

test('on-device runs report how long they took against the recording length', async () => {
  const run = transcription({ downloaded: true, privateMode: true, converted: true });
  await run.service.transcribeAudio('file://fictional.m4a');
  assert.equal(run.calls.timings.length, 1);
  assert.equal(run.calls.timings[0].audioMs, 5000);
  assert.ok(run.calls.timings[0].elapsedMs >= 0);
});


test('guest migration moves pending identifiers to the same owner as the recordings', async () => {
  const store = queueStore(); const queue = store.restart();
  await queue.enqueuePendingTranscription('guest', { noteId: 'n', recordingId: 'r', variantId: 'original', segments: ['file://cached-part'] });
  await queue.enqueuePendingTranscription('other', { noteId: 'other-n', recordingId: 'other-r', variantId: 'original' });
  await queue.movePendingTranscriptions('guest', 'account');
  assert.equal((await queue.getPendingTranscriptions('guest', 'n')).length, 0);
  assert.deepEqual(plain(await store.restart().getPendingTranscriptions('account', 'n'))[0].segments, ['file://cached-part']);
  assert.equal((await queue.getPendingTranscriptions('other', 'other-n')).length, 1);
});

test('plain dictation and encrypted meeting retry metadata survive cold restart', async () => {
  const store = queueStore(); const q = store.restart();
  await q.enqueuePendingTranscription('a', { noteId: 'n', recordingId: 'r', variantId: 'original', micMode: 'force_text', segments: ['file://encrypted-part'], segmentsEncrypted: true });
  const [job] = await store.restart().getPendingTranscriptions('a', 'n');
  assert.equal(job.micMode, 'force_text'); assert.equal(job.segmentsEncrypted, true);
  const paths = await q.clearPendingTranscriptions('a');
  assert.deepEqual(plain(paths), ['file://encrypted-part']);
});

test('a failed meeting part is never acknowledged as complete and decrypted temporary files are removed', async () => {
  const { transcribeMeetingParts } = load('src/services/meetingTranscription.ts');
  const calls = [], removed = [];
  const deps = {
    exists: async () => true,
    decrypt: async (uri) => 'plain:' + uri,
    remove: async (uri) => { removed.push(uri); },
    onPart() {},
    transcribe: async (uri, key) => { calls.push([uri, key]); return key.endsWith(':0') ? { success: true, text: 'First part' } : { success: false, text: '', error: 'network failed' }; },
  };
  const result = await transcribeMeetingParts(['encrypted:a', 'encrypted:b'], 'recording', true, deps);
  assert.equal(result.success, false); assert.equal(result.text, '');
  assert.equal(result.error, 'network failed');
  assert.deepEqual(calls, [['plain:encrypted:a', 'recording:part:0'], ['plain:encrypted:b', 'recording:part:1']]);
  assert.deepEqual(removed, ['plain:encrypted:a', 'plain:encrypted:b']);
  deps.transcribe = async (_uri, key) => ({ success: true, text: key.endsWith(':0') ? 'First part' : 'Second part' });
  const retried = await transcribeMeetingParts(['encrypted:a', 'encrypted:b'], 'recording', true, deps);
  assert.equal(retried.success, true); assert.equal(retried.text, 'First part\n\nSecond part');
});

test('silent meeting segments do not discard later speech, and all-silence meetings finish once', async () => {
  const { transcribeMeetingParts } = load('src/services/meetingTranscription.ts');
  for (const texts of [['', ' Opening ', '  ', 'Closing', ''], ['', ' \n ', '']]) {
    const calls = [], removed = [], progress = [];
    const paths = texts.map((_, index) => `encrypted:${index}`);
    const result = await transcribeMeetingParts(paths, 'meeting', true, {
      exists: async () => true,
      decrypt: async (uri) => `plain:${uri}`,
      remove: async (uri) => { removed.push(uri); },
      onPart: (part, total) => { progress.push([part, total]); },
      transcribe: async (uri, key) => {
        calls.push([uri, key]);
        return { success: true, text: texts[calls.length - 1] };
      },
    });
    assert.equal(result.success, true);
    assert.equal(result.text, texts.some((text) => text.trim()) ? 'Opening\n\nClosing' : '');
    assert.deepEqual(calls, paths.map((uri, index) => [`plain:${uri}`, `meeting:part:${index}`]));
    assert.deepEqual(removed, paths.map((uri) => `plain:${uri}`));
    assert.deepEqual(progress, paths.map((_, index) => [index + 1, paths.length]));
  }
});

test('a real failure after a successful silent meeting segment retains the retry and hides partial text', async () => {
  const { transcribeMeetingParts } = load('src/services/meetingTranscription.ts');
  const calls = [], removed = [];
  const results = [{ success: true, text: '' }, { success: true, text: 'Opening' }, { success: false, text: '', error: 'upstream unavailable' }];
  const result = await transcribeMeetingParts(['a', 'b', 'c', 'd'], 'meeting', true, {
    exists: async () => true,
    decrypt: async (uri) => `plain:${uri}`,
    remove: async (uri) => { removed.push(uri); },
    onPart() {},
    transcribe: async (_uri, key) => { calls.push(key); return results[calls.length - 1]; },
  });
  assert.equal(result.success, false);
  assert.equal(result.text, '');
  assert.equal(result.error, 'upstream unavailable');
  assert.deepEqual(calls, ['meeting:part:0', 'meeting:part:1', 'meeting:part:2']);
  assert.deepEqual(removed, ['plain:a', 'plain:b', 'plain:c']);
});

test('cloud meeting parts run in parallel, keep their order, and stop launching after a failure', async () => {
  const { transcribeMeetingParts } = load('src/services/meetingTranscription.ts');
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  const gates = [0, 1, 2, 3].map(deferred);
  let inFlight = 0, peak = 0;
  const removed = [];
  const run = transcribeMeetingParts(['a', 'b', 'c', 'd'], 'm', true, {
    concurrency: 3,
    exists: async () => true,
    decrypt: async (uri) => `plain:${uri}`,
    remove: async (uri) => { removed.push(uri); },
    onPart() {},
    transcribe: async (_uri, key) => {
      const index = Number(key.split(':').pop());
      inFlight++; peak = Math.max(peak, inFlight);
      await gates[index].promise;
      inFlight--;
      return { success: true, text: `Part ${index}`, durationSeconds: index + 1 };
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(peak, 3);
  // Finish out of order: the text still follows the recording.
  for (const index of [2, 0, 1, 3]) { gates[index].resolve(); await new Promise((r) => setTimeout(r, 0)); }
  const result = await run;
  assert.equal(result.success, true);
  assert.equal(result.text, 'Part 0\n\nPart 1\n\nPart 2\n\nPart 3');
  assert.equal(JSON.stringify(result.parts.map((part) => part.durationSeconds)), "[1,2,3,4]");
  assert.equal(removed.length, 4);

  const calls = [];
  const failed = await transcribeMeetingParts(['a', 'b', 'c', 'd', 'e'], 'm', false, {
    concurrency: 2,
    exists: async () => true,
    remove: async () => {},
    onPart() {},
    transcribe: async (_uri, key) => {
      calls.push(key);
      return key.endsWith(':0') ? { success: false, text: '', error: 'upstream unavailable' } : { success: true, text: 'ok' };
    },
  });
  assert.equal(failed.success, false);
  assert.equal(failed.error, 'upstream unavailable');
  assert.equal(failed.text, '');
  assert.ok(!calls.includes('m:part:4'), 'no new part starts after a failure');
});

test('an incomplete encrypted meeting save preserves raw input and cleans only its attempted copies', async () => {
  const { persistMeetingParts, transcribeMeetingParts } = load('src/services/meetingTranscription.ts');
  const removed = [];
  await assert.rejects(persistMeetingParts(['raw:a', 'raw:b'], async (uri) => {
    if (uri === 'raw:b') throw Error('disk full'); return 'encrypted:a';
  }, async (uri) => { removed.push(uri); }), /disk full/);
  assert.deepEqual(removed, ['encrypted:a']);
  let requests = 0;
  const missing = await transcribeMeetingParts(['missing:a'], 'r', true, {
    exists: async () => false, onPart() {}, transcribe: async () => { requests++; },
  });
  assert.equal(missing.success, false); assert.equal(requests, 0);
});
test('slow on-device transcription suggests the cloud only when it is really slow, and rarely', async () => {
  const values = new Map();
  const storage = { getItem: async (k) => values.get(k) ?? null, setItem: async (k, v) => { values.set(k, v); } };
  const speed = load('src/services/localSpeechSpeed.ts', { '@react-native-async-storage/async-storage': storage });
  // Short waits and faster-than-real-time runs are fine.
  assert.equal(speed.isSlowRun(8000, 2000), false);
  assert.equal(speed.isSlowRun(20000, 60000), false);
  assert.equal(speed.isSlowRun(20000, 15000), true);
  // One slow run is not enough (a hot phone); unknown length is not counted.
  await speed.recordLocalTranscription(30000, 10000);
  await speed.recordLocalTranscription(30000, 0);
  assert.equal(await speed.takeSlowTranscriptionHint(1000), false);
  await speed.recordLocalTranscription(30000, 10000);
  const now = 15 * 24 * 3600 * 1000;
  assert.equal(await speed.takeSlowTranscriptionHint(now), true);
  // Shown once, then quiet for two weeks even if it stays slow.
  await speed.recordLocalTranscription(30000, 10000);
  await speed.recordLocalTranscription(30000, 10000);
  assert.equal(await speed.takeSlowTranscriptionHint(now + 1000), false);
  assert.equal(await speed.takeSlowTranscriptionHint(now + 15 * 24 * 3600 * 1000), true);
  // Two fast runs push the slow ones out of the window.
  await speed.recordLocalTranscription(30000, 10000);
  await speed.recordLocalTranscription(3000, 10000);
  await speed.recordLocalTranscription(3000, 10000);
  assert.equal(await speed.takeSlowTranscriptionHint(now * 10), false);
});
test('"no internet" from Android is confirmed against our server before recordings skip the cloud', async () => {
  const net = { isConnected: true, isInternetReachable: false };
  const server = { up: true, probes: 0 };
  const connectivity = () => load('src/utils/connectivity.ts', {
    '@react-native-community/netinfo': { fetch: async () => net },
    './env': { API_URL: 'https://qa.invalid' },
  }, { fetch: async (url) => { server.probes++; assert.equal(url, 'https://qa.invalid/health'); if (!server.up) throw TypeError('Network request failed'); return { ok: true }; } });

  // Google's check is blocked, our server answers: online, and the answer is reused.
  let c = connectivity();
  assert.equal(await c.isDeviceOffline(), false);
  assert.equal(await c.isDeviceOffline(), false);
  assert.equal(server.probes, 1);

  server.up = false;
  c = connectivity();
  assert.equal(await c.isDeviceOffline(), true);

  // No network at all or no verdict yet: no probe.
  server.probes = 0;
  net.isConnected = false;
  assert.equal(await connectivity().isDeviceOffline(), true);
  net.isConnected = true; net.isInternetReachable = null;
  assert.equal(await connectivity().isDeviceOffline(), false);
  assert.equal(server.probes, 0);
});

test('inline player dispatches distinct waveform, track, speed and transport actions at phone widths', () => {
  const theme = load('src/theme/colors.ts');
  const embeds = load('src/utils/audioEmbeds.ts', { '../theme/colors': theme });
  const bridge = load('src/components/richTextAudioBridge.ts', {
    '@10play/tentap-editor': {},
    '../utils/audioEmbeds': embeds,
  });
  for (const [scheme, width] of [['light', 288], ['dark', 400]]) {
    theme.setColorScheme(scheme);
    let src = embeds.buildAudioEmbedPreviewSrc({ path: 'voice.m4a', duration: 120 });
    const rect = { left: 12, top: 105, width, height: width * 176 / 680 };
    const image = {
      closest: () => image,
      getAttribute: () => src,
      setAttribute: (_, value) => { src = value; },
      getBoundingClientRect: () => rect,
    };
    const handlers = {};
    const messages = [];
    const window = { ReactNativeWebView: { postMessage: message => messages.push(JSON.parse(message)) } };
    const document = {
      querySelectorAll: () => [image],
      addEventListener: (type, listener) => { handlers[type] = listener; },
    };
    vm.runInNewContext(bridge.getAudioEmbedRuntimeJs(), { window, document });
    for (const [x, y, action] of [[94, 88, 'toggle'], [360, 58, 'seek'], [360, 109, 'seek'], [600, 88, 'speed']]) {
      handlers.click({
        target: image, clientX: rect.left + x * rect.width / 680, clientY: rect.top + y * rect.height / 176,
        preventDefault() {}, stopPropagation() {},
      });
      const payload = messages.pop().payload;
      assert.equal(payload.action, action);
      assert.equal(payload.path, 'voice.m4a');
      if (action === 'seek') assert.ok(Math.abs(payload.seekRatio - 0.5) < 0.001);
    }
    window.__vaultoAudioPreviewApi.setState({ path: 'voice.m4a', position: 31, isPlaying: true });
    const svg = decodeURIComponent(src.split(embeds.AUDIO_PREVIEW_MARKER)[0]);
    assert.ok(svg.includes('>0:31</text>') && svg.includes('>−1:29</text>'));
    assert.ok(svg.includes(theme.colors.surface));
  }
});

function cloudAIHarness(platform = 'android', currentProvider = 'vaulto_local', initial = null) {
  const lookups = { count: 0 };
  // No question about cloud AI is ever shown, on any platform.
  const dialog = { shown: [] };
  const store = new Map(initial ? Object.entries(initial) : []);
  // currentProvider: a provider's name, or the server's whole answer.
  const answer = { current: typeof currentProvider === 'string' ? { provider: currentProvider } : currentProvider };
  const storage = {
    getItem: async (key) => (store.has(key) ? store.get(key) : null),
    setItem: async (key, value) => { store.set(key, value); },
    removeItem: async (key) => { store.delete(key); },
  };
  const device = load('src/utils/onDeviceOnly.ts', {
    '@react-native-async-storage/async-storage': storage,
    react: { useSyncExternalStore: (_subscribe, read) => read() },
    'react-native': { Platform: { OS: platform } },
  });
  const cloud = load('src/services/cloudAIConsent.ts', {
    '@react-native-async-storage/async-storage': storage,
    '../utils/onDeviceOnly': device,
    i18next: { t: (key, fallback) => (typeof fallback === 'string' ? fallback : key) },
    'react-native': {
      Platform: { OS: platform },
      Alert: {
        alert: (title, message) => { dialog.shown.push({ title, message }); },
      },
    },
    '../utils/env': { API_URL: 'https://qa.invalid' },
    '../utils/cachedLookup': load('src/utils/cachedLookup.ts'),
  }, {
    URL,
    fetch: async (url, options) => {
      lookups.count += 1;
      assert.equal(url, 'https://qa.invalid/ai/provider');
      assert.equal(options.body, undefined);
      return { ok: true, json: async () => answer.current };
    },
  });
  return { cloud, lookups, store, dialog, device, answer };
}

test('cloud AI is on by default for everyone and Android never shows a dialog', async () => {
  const { cloud, dialog } = cloudAIHarness('android');
  assert.equal(await cloud.getCloudAIEnabled(), true);
  assert.equal(await cloud.isCloudAIAllowed(), true);
  const check = await cloud.requireCloudAI();
  assert.doesNotThrow(check);
  const headers = await cloud.authorizeVaultoAIRequest();
  assert.equal(headers()['X-Vaulto-AI-Provider'], 'vaulto_local');
  await cloud.setCloudAIEnabled(false);
  assert.equal(await cloud.setCloudAIEnabled(true), true);
  assert.equal(dialog.shown.length, 0);
});

const OWN_MODELS = { provider: 'openai', vaulto_local: true };
const askServer = async (cloud) => { cloud.prefetchCloudAIProvider(); await new Promise((r) => setTimeout(r, 20)); };

test('iOS sends nothing to a server without Vaulto models, whatever an earlier version stored', async () => {
  for (const current of ['openai', { provider: 'openai', vaulto_local: false }]) {
    for (const initial of [null, { vaulto_cloud_ai_ios_providers_consent_v1: 'true', vaulto_cloud_ai_consent_v2: '["openai"]' }]) {
      const { cloud, dialog, device } = cloudAIHarness('ios', current, initial);
      await askServer(cloud);
      assert.equal(device.isOnDeviceAIOnly(), true);
      assert.equal(await cloud.getCloudAIEnabled(), false);
      assert.equal(await cloud.isCloudAIAllowed(), false);
      assert.equal(await cloud.setCloudAIEnabled(true), false);
      await assert.rejects(cloud.requireCloudAI(), { name: 'CloudAIDisabled' });
      await assert.rejects(cloud.requireCloudAI('https://other.test'), { name: 'CloudAIDisabled' });
      await assert.rejects(cloud.authorizeVaultoAIRequest(), { name: 'CloudAIDisabled' });
      assert.equal(dialog.shown.length, 0);
    }
  }
});

test('iOS uses the server once it runs Vaulto models, and every request demands them', async () => {
  const { cloud, dialog, device, store } = cloudAIHarness('ios', OWN_MODELS);
  let announced = 0;
  cloud.subscribeCloudAIEnabled(() => { announced += 1; });
  await askServer(cloud);
  assert.equal(announced, 1, 'recordings that waited for a model go now');
  assert.equal(device.isOnDeviceAIOnly(), false);
  assert.equal(await cloud.isCloudAIAllowed(), true);
  assert.equal(await cloud.isCloudAIAllowed('https://api.openai.com/v1'), false, 'never an outside server');
  // The server's own default is OpenAI: the app still names Vaulto's models.
  assert.equal((await cloud.authorizeVaultoAIRequest())()['X-Vaulto-AI-Provider'], 'vaulto_local');
  assert.equal(store.get('vaulto_on_device_transcription'), undefined);
  assert.equal(dialog.shown.length, 0);
});

test('iOS goes back to the device when the server stops running Vaulto models', async () => {
  const { cloud, device, answer } = cloudAIHarness('ios', OWN_MODELS, { vaulto_own_ai_server_v1: 'true' });
  await cloud.authorizeVaultoAIRequest();
  answer.current = { provider: 'openai', vaulto_local: false };
  cloud.forgetCloudAIProvider(); // the server refused with 412
  await assert.rejects(cloud.authorizeVaultoAIRequest(), { name: 'CloudAIProviderUnavailable' });
  assert.equal(device.isOnDeviceAIOnly(), true);
  await assert.rejects(cloud.authorizeVaultoAIRequest(), { name: 'CloudAIDisabled' });
});

test('iOS: someone with models downloaded stays on the device when the server models appear', async () => {
  const { cloud, store } = cloudAIHarness('ios', OWN_MODELS, { vaulto_local_models_enabled_v1: 'true' });
  await askServer(cloud);
  assert.equal(store.get('vaulto_on_device_transcription'), 'true');
});

test('Android is not touched by the server having Vaulto models too', async () => {
  const { cloud, device, store } = cloudAIHarness('android', OWN_MODELS);
  assert.equal((await cloud.authorizeVaultoAIRequest())()['X-Vaulto-AI-Provider'], 'openai');
  assert.equal(device.isOnDeviceAIOnly(), false);
  assert.equal(store.has('vaulto_own_ai_server_v1'), false);
});

test('iOS calls it "Vaulto AI" in every language and names no other company; Android texts are unchanged', () => {
  const { platformTexts } = load('src/i18n/platformTexts.ts');
  for (const locale of ['ar', 'de', 'en', 'es', 'fr', 'hi', 'ja', 'pt', 'ru', 'zh']) {
    const texts = require(`../src/i18n/locales/${locale}.json`);
    const ios = platformTexts(texts, 'ios');
    assert.equal(ios.cloudAI.toggle, 'Vaulto AI');
    for (const text of [ios.cloudAI.offError, ios.cloudAI.offSaved, ios.cloudAI.turnOn, ios.voice.bgSavingHint, ios.recordingStatus.note.cloudOff]) {
      assert.match(text, /Vaulto AI/, locale);
    }
    delete ios.ios;
    // "OpenAI-compatible" (your own server) exists on Android only.
    assert.doesNotMatch(JSON.stringify(ios.cloudAI), /OpenAI|Anthropic/, locale);
    assert.equal(Object.keys(ios.voice).length, Object.keys(texts.voice).length);
    assert.equal(platformTexts(texts, 'android'), texts);
    assert.match(texts.cloudAI.onDesc, /OpenAI[^]*Anthropic/, locale);
  }
});

test('iOS answers with the models on the device until the server runs Vaulto models, also after an update from a cloud version', async () => {
  const stored = { vaulto_ai_provider: 'vaulto_ai', vaulto_local_models_enabled_v1: 'false', vaulto_on_device_transcription: 'false' };
  const read = (os) => load('src/utils/storage.ts', {
    '@react-native-async-storage/async-storage': { getItem: async (key) => stored[key] ?? null, setItem: async () => {} },
    'expo-secure-store': {}, 'react-native': { Platform: { OS: os } }, '../api/auth': {}, '../crypto/e2ee': {},
    './featureFlags': load('src/utils/featureFlags.ts'), './openaiCompat': {},
  });
  const ios = read('ios');
  assert.equal(await ios.getAIProvider(), 'local');
  assert.equal(await ios.getOnDeviceTranscription(), true, 'a missing model asks for a download, never an upload');
  assert.equal(await ios.getLocalModelsEnabled(), true);
  stored.vaulto_own_ai_server_v1 = 'true';
  assert.equal(await ios.getAIProvider(), 'vaulto_ai');
  assert.equal(await ios.getOnDeviceTranscription(), false);
  const android = read('android');
  assert.equal(await android.getAIProvider(), 'vaulto_ai');
  assert.equal(await android.getOnDeviceTranscription(), false);
  assert.equal(await android.getLocalModelsEnabled(), false);
});

test('every AI request to the server, the drawing assistant included, passes the cloud AI check', () => {
  const ai = fs.readFileSync(path.join(root, 'src/services/AIService.ts'), 'utf8');
  const ink = ai.slice(ai.indexOf('export async function askInkAssistant'));
  assert.ok(ink.indexOf('await authorizeVaultoAIRequest()') > 0 && ink.indexOf('...providerHeaders()') > 0 && ink.indexOf('await authorizeVaultoAIRequest()') < ink.indexOf('fetchWithSession(BACKEND_INK_URL'));
});

test('an old "Allow cloud AI?" answer or reset changes nothing: still on', async () => {
  // Someone who pressed Cancel or reset the permission before has no stored grant.
  const { cloud } = cloudAIHarness('android', 'vaulto_local', { vaulto_cloud_ai_consent_v2: '[]' });
  assert.equal(await cloud.isCloudAIAllowed(), true);
  await cloud.requireCloudAI();
});

test('switched off in Settings: refused without asking the server, also for checks already passed', async () => {
  const { cloud, lookups, store } = cloudAIHarness('android');
  const passed = await cloud.requireCloudAI();
  await cloud.setCloudAIEnabled(false);
  assert.equal(store.get('vaulto_cloud_ai_disabled_v1'), 'true');
  assert.throws(passed, { name: 'CloudAIDisabled' });
  assert.equal(await cloud.isCloudAIAllowed(), false);
  await assert.rejects(cloud.requireCloudAI(), { name: 'CloudAIDisabled' });
  await assert.rejects(cloud.authorizeVaultoAIRequest(), { name: 'CloudAIDisabled' });
  assert.equal(lookups.count, 0, 'nothing is asked of the server while off');
  // Read back after a restart.
  const restarted = cloudAIHarness('android', 'vaulto_local', Object.fromEntries(store));
  assert.equal(await restarted.cloud.getCloudAIEnabled(), false);
});

test('switching it back on announces it, so waiting recordings go at once', async () => {
  const { cloud, store } = cloudAIHarness('android', 'vaulto_local', { vaulto_cloud_ai_disabled_v1: 'true' });
  const heard = [];
  const unsubscribe = cloud.subscribeCloudAIEnabled(() => heard.push(1));
  await cloud.setCloudAIEnabled(false);
  assert.equal(heard.length, 0, 'turning it off announces nothing');
  await cloud.setCloudAIEnabled(true);
  assert.equal(heard.length, 1);
  assert.equal(store.has('vaulto_cloud_ai_disabled_v1'), false);
  assert.equal(await cloud.isCloudAIAllowed(), true);
  unsubscribe();
});

test('custom servers: any usable address on Android', async () => {
  const android = cloudAIHarness('android').cloud;
  assert.equal(await android.isCloudAIAllowed('https://example.test/api'), true);
  await android.requireCloudAI('https://example.test/api');
  assert.equal(await android.isCloudAIAllowed('https://user:pw@example.test/api'), false);
  assert.equal(await android.isCloudAIAllowed('ftp://example.test'), false);
  await assert.rejects(android.requireCloudAI('not a url'), { name: 'CloudAIDisabled' });
});

test('an unreachable provider check falls back to the downloaded speech model', async () => {
  const none = transcription({ providerUnavailable: true });
  const failed = await none.service.transcribeAudio('file://recording.m4a');
  assert.equal(failed.success, false);
  assert.equal(failed.errorKind, 'network');
  assert.equal(none.calls.cloud, 0);

  const local = transcription({ providerUnavailable: true, downloaded: true });
  const transcript = await local.service.transcribeAudio('file://recording.m4a');
  assert.equal(transcript.text, 'Local transcript');
  assert.equal(local.calls.cloud, 0);
});

test('cloud AI off blocks audio uploads and preserves available local transcription', async () => {
  const denied = transcription({ cloudOff: true });
  const rejected = await denied.service.transcribeAudio('file://recording.m4a');
  assert.equal(rejected.errorKind, 'cloudOff');
  assert.equal(denied.calls.cloud, 0);

  const local = transcription({ cloudOff: true, downloaded: true });
  const transcript = await local.service.transcribeAudio('file://recording.m4a');
  assert.equal(transcript.text, 'Local transcript');
  assert.equal(local.calls.cloud, 0);
});

test('the provider is asked ahead once and reused; a 412 makes the next request ask again', async () => {
  const run = cloudAIHarness('android', 'vaulto_local');
  run.cloud.prefetchCloudAIProvider();
  const first = run.cloud.authorizeVaultoAIRequest().catch((error) => error);
  const second = run.cloud.authorizeVaultoAIRequest().catch((error) => error);
  await Promise.all([first, second]);
  assert.equal(run.lookups.count, 1, 'the prefetch is joined, not repeated');
  await run.cloud.authorizeVaultoAIRequest().catch(() => undefined);
  assert.equal(run.lookups.count, 1, 'reused while fresh');
  run.cloud.forgetCloudAIProvider();
  await run.cloud.authorizeVaultoAIRequest().catch(() => undefined);
  assert.equal(run.lookups.count, 2);
});

test('an unknown provider sends nothing', async () => {
  const unknown = cloudAIHarness('android', 'something_else');
  await assert.rejects(unknown.cloud.authorizeVaultoAIRequest(), { name: 'CloudAIProviderUnavailable' });
});

test('content is sent when discovery confirms the Vaulto server provider', async () => {
  const own = cloudAIHarness();
  const headers = await own.cloud.authorizeVaultoAIRequest();
  assert.equal(headers()['X-Vaulto-AI-Provider'], 'vaulto_local');
});

test('plain words go in at once; anything that may ask for something waits for the voice agent', () => {
  const { mayBeRequest } = load('src/utils/voiceCommand.ts');
  const note = '<p>Some text</p>';
  for (const said of [
    'Слушай, а можешь это всё на английский перевести', 'Хочу чтобы это было как письмо начальнику', 'А теперь то же самое, но официальным тоном',
    'Последнее предложение лишнее, выкинь его', 'И по-немецки', 'Придумай план тренировок на неделю', 'Теперь весело и с эмодзи',
    'Could you translate it to German', 'This should sound more formal', 'Get rid of the last sentence', 'I need a packing plan for Italy',
    // No word lists for these: the agent decides.
    'Wir haben heute mit dem Kunden gesprochen und er war zufrieden', 'Зустрілися з клієнтом і обговорили бюджет на рік',
  ]) assert.equal(mayBeRequest(said, note), true, said);
  for (const said of [
    'Сегодня встретились с Андреем и обсудили бюджет на следующий квартал.', 'Погода была отличная, мы гуляли по набережной до вечера.',
    'We met with the client today and they liked the second option.', 'The weather was great so we walked along the river until late.',
  ]) assert.equal(mayBeRequest(said, note), false, said);
  // In a list "the milk is sorted" may be a tick.
  assert.equal(mayBeRequest('Погода была отличная, мы гуляли до вечера', '<ul data-type="taskList"><li data-type="taskItem"><p>Молоко</p></li></ul>'), true);
  // A long dictation that ends with a request.
  assert.equal(mayBeRequest(`${'Мы долго говорили о работе и о погоде. '.repeat(8)} И сделай из этого письмо.`, note), true);
});
