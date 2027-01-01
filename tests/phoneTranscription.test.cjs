// "Keep it on this phone instead" on the first screen: the real offlineMode and
// phoneTranscription code over a fake phone (storage, settings, model files).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
function load(file, imports = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, Error, Promise, Set, Map,
    require: (name) => { if (!(name in imports)) throw Error(`Unexpected dependency ${name}`); return imports[name]; },
    console: { log: () => {}, warn: () => {}, error: () => {} },
  }, { filename: file });
  return exports;
}

const SPEECH = 181e6;
const AI = 2700e6;
const flush = async () => { for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** What outlives the process: settings, storage, files. */
const newDisk = () => ({
  stored: new Map(), provider: 'vaulto_ai', privateMode: false, cloudAI: true, localModels: false,
  files: new Set(), free: 10e9,
});

/** One run of the app on that disk. */
function launch(disk, { os = 'android' } = {}) {
  let transfer = null;
  const log = [];
  const whisper = {
    getAvailableLocalWhisperModels: () => [{ key: 'small', sizeBytes: SPEECH }],
    getLocalWhisperModelStatus: async () => ({ isDownloaded: disk.files.has('small'), selectedModel: { key: 'small', sizeBytes: SPEECH } }),
    isLocalWhisperModelSupportedByDevice: async (key) => key === 'small',
    setSelectedLocalWhisperModel: async () => {},
    deleteLocalWhisperModel: async () => {},
    downloadLocalWhisperModel: (key, onProgress) => new Promise((resolve, reject) => {
      log.push('speech');
      transfer = {
        progress: (loaded) => onProgress(loaded / SPEECH, loaded, SPEECH),
        finish: () => { disk.files.add(key); resolve(); },
        fail: (message) => reject(new Error(message)),
      };
    }),
    cancelLocalWhisperDownload: async () => { transfer?.fail('Download cancelled'); },
  };
  const llm = {
    getAvailableLocalLLMModels: () => [{ key: 'qwen3.5-2b', sizeBytes: AI }],
    getLocalLLMModelStatus: async () => ({ isDownloaded: disk.files.has('qwen3.5-2b'), selectedModel: { key: 'qwen3.5-2b', sizeBytes: AI } }),
    getRecommendedLocalLLMModelKey: async () => 'qwen3.5-2b',
    isLocalLLMModelSupportedByDevice: async (key) => key === 'qwen3.5-2b',
    isLocalLLMRuntimeAvailable: () => true,
    setSelectedLocalLLMModel: async () => {}, deleteLocalLLMModel: async () => {}, cancelLocalLLMDownload: async () => {},
    downloadLocalLLMModel: async (key) => { log.push('ai'); disk.files.add(key); },
  };
  const storage = {
    getAIProvider: async () => disk.provider, setAIProvider: async (value) => { disk.provider = value; },
    getOnDeviceTranscription: async () => disk.privateMode, setOnDeviceTranscription: async (value) => { disk.privateMode = value; },
    setLocalModelsEnabled: async (value) => { disk.localModels = value; },
  };
  const AsyncStorage = {
    getItem: async (key) => disk.stored.get(key) ?? null,
    setItem: async (key, value) => { disk.stored.set(key, value); },
    removeItem: async (key) => { disk.stored.delete(key); },
  };
  const reactNative = { Platform: { OS: os } };
  const offline = load('src/services/offlineMode.ts', {
    './LocalWhisperService': whisper, './LocalLLMService': llm,
    './modelDownload': { hasRoomForModel: async (bytes) => disk.free >= bytes * 1.08 },
    './DeviceCapabilities': { getDeviceCapabilities: async () => ({ totalMemoryBytes: 6e9, cpuCount: 8, isLowRamDevice: false }) },
    './offlineModelPolicy': load('src/services/offlineModelPolicy.ts'),
    'react-native': reactNative, '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage }, '../utils/storage': storage,
  });
  const phone = load('src/services/phoneTranscription.ts', {
    './offlineMode': offline, 'react-native': reactNative,
    '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage }, '../utils/storage': storage,
    '../utils/featureFlags': { LOCAL_WHISPER_ENABLED: true },
    './cloudAIConsent': { getCloudAIEnabled: async () => disk.cloudAI, setCloudAIEnabled: async (value) => { disk.cloudAI = value; return value; } },
  });
  return { offline, phone, log, transfer: () => transfer, state: () => phone.getPhoneSwitch() };
}

/** The app with the first screen's button tapped and its download under way. */
const tapped = async (disk) => {
  const app = launch(disk);
  void app.phone.startPhoneTranscription((await app.phone.readPhoneOffer()).plan);
  await flush();
  return app;
};

const inCloud = (disk) => !disk.privateMode && disk.cloudAI && disk.provider === 'vaulto_ai';
const onPhone = (disk) => disk.privateMode && !disk.cloudAI;

test('the first screen offers the speech model alone, with its own size', async () => {
  const app = launch(newDisk());
  const { plan } = await app.phone.readPhoneOffer();
  assert.equal(plan.llmKey, null);
  assert.equal(plan.downloadBytes, SPEECH);
});

test('no line about the cloud where recordings do not go there, and never on iOS', async () => {
  assert.equal(await launch(newDisk(), { os: 'ios' }).phone.readPhoneOffer(), null);
  assert.equal(await launch({ ...newDisk(), privateMode: true }).phone.readPhoneOffer(), null);
  assert.equal(await launch({ ...newDisk(), cloudAI: false }).phone.readPhoneOffer(), null);
  assert.equal(await launch({ ...newDisk(), provider: 'openai' }).phone.readPhoneOffer(), null);
});

test('no room for the model: the line stays, there is nothing to download', async () => {
  assert.equal((await launch({ ...newDisk(), free: 20e6 }).phone.readPhoneOffer()).plan, null);
});

test('one tap: the choice holds at once, only speech is downloaded, then it is confirmed', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  // A recording made now must wait for the phone, not go to the cloud.
  assert.ok(onPhone(disk));
  assert.equal(app.phone.isPhoneModelComing(), true);
  app.transfer().progress(SPEECH / 2);
  assert.equal(app.state().kind, 'downloading');
  assert.equal(app.state().loaded, SPEECH / 2);
  app.transfer().finish();
  await flush();
  assert.equal(app.state().kind, 'ready');
  assert.deepEqual(app.log, ['speech']);
  assert.ok(onPhone(disk) && disk.localModels);
  assert.equal(disk.provider, 'vaulto_ai', 'AI is not pointed at a model that is not there');
  assert.equal(app.phone.isPhoneModelComing(), false);
  await app.phone.dismissPhoneReady();
  assert.equal(app.state().kind, 'idle');
  await app.phone.refreshPhoneSwitch();
  assert.equal(app.state().kind, 'idle', 'confirmed once');
});

test('Cancel goes back to the cloud, and late progress does not bring the bar back', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  const { progress } = app.transfer();
  await app.phone.backToCloudTranscription();
  progress(SPEECH / 2);
  await flush();
  assert.equal(app.state().kind, 'idle');
  assert.ok(inCloud(disk));
  assert.equal(disk.stored.size, 0, 'nothing is left to resume');
  assert.notEqual(await app.phone.readPhoneOffer(), null);
});

test('a download that stops by itself never brings the cloud back; Retry finishes it', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  app.transfer().fail('The download failed (code 1004).');
  await flush();
  assert.deepEqual({ ...app.state() }, { kind: 'stopped', noSpace: false });
  assert.ok(onPhone(disk));
  void app.phone.startPhoneTranscription(await app.phone.planPhoneTranscription());
  await flush();
  assert.equal(app.state().kind, 'downloading');
  app.transfer().finish();
  await flush();
  assert.equal(app.state().kind, 'ready');
});

test('cancelled outside the first screen (Settings, the notification): the same, the person decides', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  await app.offline.cancelOfflineDownload();
  await flush();
  assert.equal(app.state().kind, 'stopped');
  assert.ok(onPhone(disk));
  await app.phone.backToCloudTranscription();
  assert.equal(app.state().kind, 'idle');
  assert.ok(inCloud(disk));
});

test('the space ran out during the download: said so', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  disk.free = 20e6;
  app.transfer().fail('The download failed (code 1006).');
  await flush();
  assert.deepEqual({ ...app.state() }, { kind: 'stopped', noSpace: true });
});

test('the app was closed during the download: the next launch goes on and confirms', async () => {
  const disk = newDisk();
  await tapped(disk);
  const next = launch(disk);
  assert.ok(onPhone(disk));
  // The app start and the first screen both resume it: one download.
  void next.offline.startPendingOfflineDownload();
  void next.phone.refreshPhoneSwitch();
  await flush();
  assert.equal(next.state().kind, 'downloading');
  assert.deepEqual(next.log, ['speech']);
  next.transfer().finish();
  await flush();
  assert.equal(next.state().kind, 'ready');
});

test('closed right after the file arrived: the next launch switches it on', async () => {
  const disk = newDisk();
  await tapped(disk);
  disk.files.add('small');
  disk.stored.delete('vaulto_offline_download_plan_v1');
  const next = launch(disk);
  await next.phone.refreshPhoneSwitch();
  assert.equal(next.state().kind, 'ready');
  assert.equal(disk.localModels, true);
});

test('the cloud chosen in Settings meanwhile wins over the switch', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  await app.offline.applyPrivateMode(false);
  disk.cloudAI = true;
  await app.phone.refreshPhoneSwitch();
  assert.equal(app.state().kind, 'idle');
  app.transfer().finish();
  await flush();
  assert.equal(app.state().kind, 'idle');
  assert.ok(inCloud(disk), 'the finished model does not turn the phone back on');
});

test('AI from the confirmation: downloaded on its own, then used on the phone', async () => {
  const disk = newDisk();
  const app = await tapped(disk);
  app.transfer().finish();
  await flush();
  const plan = await app.offline.planOfflineModels();
  assert.equal(plan.downloadBytes, AI);
  await app.phone.startPhoneAI(plan);
  await flush();
  assert.deepEqual(app.log, ['speech', 'ai']);
  assert.equal(disk.provider, 'local');
  assert.equal(app.state().kind, 'idle');
});

test('the texts are there in every language, with their placeholders', () => {
  const dir = path.join(root, 'src/i18n/locales');
  const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8'));
  const holes = (text) => (text.match(/{{\w+}}/g) ?? []).sort().join();
  for (const file of fs.readdirSync(dir)) {
    const locale = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const [key, text] of Object.entries(en.phoneSwitch)) {
      assert.equal(typeof locale.phoneSwitch[key], 'string', `${file} ${key}`);
      assert.equal(holes(locale.phoneSwitch[key]), holes(text), `${file} ${key}`);
    }
    assert.match(locale.phoneSwitch.cloudLine, /Vaulto AI/, file);
    // The button in the text is the button on the screen; the switch is named as in Settings.
    if (file !== 'en.json') assert.ok(locale.phoneSwitch.noteChoose.includes(locale.recordingStatus.retry), file);
    if (file !== 'ru.json') assert.ok(locale.phoneSwitch.readyNoAI.includes(locale.cloudAI.toggle), file);
    for (const key of ['cloudVaultoAI', 'onPhone', 'onPhoneLater']) assert.ok(locale.voice.routeShort[key], `${file} ${key}`);
  }
});

test('words half heard live do not stand for a recording the arriving model will transcribe whole', () => {
  const { useOfLiveWords } = load('src/utils/liveWords.ts');
  const half = { heard: 'купить молоко', durationSeconds: 120, transcribed: false, yielded: false };
  assert.equal(useOfLiveWords({ ...half, comesByItself: true }), 'no');
  assert.equal(useOfLiveWords({ ...half, comesByItself: false }), 'usePartial');
  const editor = fs.readFileSync(path.join(root, 'src/screens/NoteEditScreen.tsx'), 'utf8');
  assert.match(editor, /comesByItself: [^}]*\(result\.error === ON_DEVICE_MODEL_REQUIRED && isPhoneModelComing\(\)\)/);
});
