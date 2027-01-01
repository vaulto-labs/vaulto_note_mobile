// "Only on this device" in Settings (the production SettingsScreen on a small React, with
// the production offlineMode, the queue of recordings without text and its background retry)
// over a fake phone: settings, model files, the cloud. Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { phone, USER } = require('./localWritesApp.cjs');
const { openApp, settle, smallReact, stub } = require('./noteScreenApp.cjs');

const never = () => {};
const SPEECH = 181e6;
const en = require('../src/i18n/locales/en.json');
const words = (key) => key.split('.').reduce((value, part) => value?.[part], en);

/** What outlives the process: settings and files. */
const newDisk = (state = {}) => ({ provider: 'vaulto_ai', privateMode: false, cloudAI: true, files: new Set(), free: 10e9, mobileData: false, ...state });

/** Settings opened at "AI", and the background retry running beside it. */
async function openSettings(t, disk) {
    const { React, mount } = smallReact();
    const cloudListeners = new Set();
    const shown = { alerts: [], sent: [] };
    let transfer = null;
    const navigation = { navigate: never, push: never, goBack: never, canGoBack: () => true, setOptions: never, addListener: () => never };
    const hooksOf = (values) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, () => value]));
    const translate = (key, fallback, values) => {
        const text = words(key) ?? (typeof fallback === 'string' ? fallback : key);
        return String(text).replace(/\{\{(\w+)\}\}/g, (_, name) => (values ?? {})[name] ?? '');
    };
    const auth = { userId: USER, isAuthenticated: true, isGuest: false, user: { id: USER }, refreshProfile: async () => {}, signOut: async () => {} };
    const model = { key: 'small', sizeBytes: SPEECH, label: 'Small' };
    const reactNative = stub({
        Platform: { OS: 'android', select: (options) => options.android },
        StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
        AppState: { currentState: 'active', addEventListener: () => ({ remove: never }) },
        useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
    });
    const extra = {
        react: React, 'react-native': reactNative,
        'react-i18next': { useTranslation: () => ({ t: translate, i18n: { language: 'en' } }) },
        i18next: { __esModule: true, default: { language: 'en', t: translate } },
        '@react-navigation/native': { useNavigation: () => navigation, useRoute: () => ({ params: { page: 'ai' } }), useFocusEffect: (run) => React.useEffect(run, [run]) },
        'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
        '@react-native-community/netinfo': { __esModule: true, default: { addEventListener: () => never, fetch: async () => ({ isConnected: true, type: disk.mobileData ? 'cellular' : 'wifi' }) } },
        'expo-file-system/legacy': stub(), '../../assets/icon.png': 1,
        'theme/colors.ts': { colors: new Proxy({}, { get: () => '#000000' }), isDarkScheme: () => false, onColorSchemeChange: () => never },
        'theme/createStyles.ts': { createStyles: (make) => make() },
        'theme/ThemeContext.tsx': { useTheme: () => ({ scheme: 'light', preference: 'system', setPreference: never }) },
        'i18n/index.ts': { __esModule: true, default: { language: 'en', t: translate }, changeAppLanguage: never },
        'i18n/direction.ts': { rtlFlip: null, applyLayoutDirection: async () => {} },
        'hooks/useAuth.ts': { useAuth: () => auth },
        'hooks/useFormKeyboard.ts': stub({ useFormKeyboard: () => ({}) }),
        'context/EncryptionContext.tsx': { ...hooksOf({ useEncryption: { status: 'ready', mode: 'device' } }), ProtectedNotesDecisionNeededError: class extends Error {} },
        'context/SubscriptionContext.tsx': hooksOf({ useSubscription: { isPro: false, subscriptionStatus: null, isLoading: false, proTrial: { active: false } } }),
        'contexts/NotesContext.tsx': { useNotesContext: () => ({ isHydrated: true, getAllNotes: () => [], notes: [], updateNoteWith: async (id, build) => build({ id, content: '' }) }) },
        'utils/onDeviceOnly.ts': { isOnDeviceAIOnly: () => false, useOnDeviceAIOnly: () => false },
        'utils/haptics.ts': { haptics: new Proxy({}, { get: () => never }) },
        'utils/connectivity.ts': { isDeviceOffline: async () => false },
        'utils/localOwner.ts': { currentLocalOwner: (id) => id },
        'utils/storage.ts': stub({
            storage: stub({ getUserId: async () => USER }),
            hasPendingDecryptSync: async () => false,
            getAIProvider: async () => disk.provider, setAIProvider: async (value) => { disk.provider = value; },
            getOnDeviceTranscription: async () => disk.privateMode, setOnDeviceTranscription: async (value) => { disk.privateMode = value; },
            getLocalModelsEnabled: async () => true, getDictationCleanupEnabled: async () => false, getTranscriptionLanguage: async () => 'auto', getSpeechVocabulary: async () => '',
        }),
        'services/cloudAIConsent.ts': {
            getCloudAIEnabled: async () => disk.cloudAI,
            setCloudAIEnabled: async (value) => { disk.cloudAI = value; if (value) cloudListeners.forEach((run) => run()); return value; },
            subscribeCloudAIEnabled: (run) => { cloudListeners.add(run); return () => cloudListeners.delete(run); },
        },
        'services/LocalWhisperService.ts': stub({
            getAvailableLocalWhisperModels: () => [model],
            getLocalWhisperModelStatus: async () => ({ isDownloaded: disk.files.has('small'), selectedModel: model }),
            isLocalWhisperModelSupportedByDevice: async (key) => key === 'small',
            downloadLocalWhisperModel: () => new Promise((resolve, reject) => {
                transfer = { finish: () => { disk.files.add('small'); resolve(); }, fail: (message) => reject(new Error(message)) };
            }),
            cancelLocalWhisperDownload: async () => { transfer?.fail('Download cancelled'); },
            isLocalWhisperBusy: () => false, subscribeLocalWhisperModelDownloaded: () => never,
        }),
        'services/LocalLLMService.ts': stub({ isLocalLLMRuntimeAvailable: () => false, getAvailableLocalLLMModels: () => [] }),
        'services/modelDownload.ts': { hasRoomForModel: async (bytes) => disk.free >= bytes },
        'services/DeviceCapabilities.ts': { getDeviceCapabilities: async () => ({ totalMemoryBytes: 6e9, cpuCount: 8, isLowRamDevice: false }) },
        'services/offlineModelPolicy.ts': { recommendOfflineAI: () => false, recommendSpeechModel: () => 'small', speechModelLineup: () => ['small'] },
        'services/TranscriptionService.ts': stub({
            isLocalSpeechModelDownloaded: async () => disk.files.has('small'), isLocalSpeechReady: async () => disk.files.has('small'),
            isCloudTranscriptionAllowed: async () => disk.cloudAI,
            transcribeAudio: async (uri, _language, options) => { shown.sent.push(options.cloudOnly ? 'cloud' : 'phone'); return { success: true, text: 'words' }; },
        }),
        'services/DatabaseService.ts': stub({
            getNoteById: async (_owner, id) => ({ id, content: '', privacy: 'normal' }),
            getVoiceRecordingsLocal: async (_owner, noteId) => [{ id: `${noteId}-rec`, note_id: noteId, file_path: 'a.enc', duration: 5, created_at: '2026-12-24T09:00:00Z' }],
        }),
        'services/SyncService.ts': { syncService: stub() },
        'services/AudioService.ts': { AudioService: stub({ readAudioFile: async () => 'file:///cache/a.m4a' }) },
        'services/transcriptionForeground.ts': stub({ holdTranscriptionKeepAlive: () => ({ release: never }), shouldKeepAliveForRecording: () => false }),
        'services/transcriptionResume.ts': stub({ watchTranscriptionForResume: () => never }),
        'services/voiceAgent.ts': stub({ resolveVoiceAgentRoute: async () => null, isDeviceAgentCandidate: () => false }),
        'services/notifications.ts': stub(), 'services/silentRecordings.ts': stub(), 'services/handedOffTranscripts.ts': stub(),
        'services/dailyNudges.ts': stub({ getDailyNudgeSettings: async () => null }),
        'services/returnPrompts.ts': stub(), 'services/notesTransfer.ts': stub(),
        'api/auth.ts': stub(), 'api/subscription.ts': stub(),
        'components/AppAlert.tsx': { appAlert: (...args) => shown.alerts.push(args) },
        'components/OnDeviceModelSection.tsx': { formatModelSize: (bytes) => `${Math.round(bytes / 1e6)} MB` },
    };
    const fs = require('node:fs');
    for (const file of fs.readdirSync(require('node:path').join(__dirname, '../src/components'))) if (file.endsWith('.tsx')) extra[`components/${file}`] ??= stub();
    const device = phone({ extra, mountsHooks: true, native: () => stub() });
    const queue = device.load('src/services/pendingTranscriptions.ts');
    const retry = device.load('src/services/pendingTranscriptionRetry.ts');
    const { SettingsScreen } = device.load('src/screens/SettingsScreen.tsx');
    const background = mount(() => { retry.usePendingTranscriptionRetry(); return null; });
    let screen = mount(SettingsScreen);
    t.after(() => { screen.unmount(); background.unmount(); device.close(); });
    await settle();

    const all = (element, matches, found = []) => {
        if (Array.isArray(element)) element.forEach((child) => all(child, matches, found));
        else if (element && typeof element === 'object') {
            if (matches(element)) found.push(element);
            all(element.children, matches, found);
        }
        return found;
    };
    const textOf = (element) => (Array.isArray(element) ? element.map(textOf).join('') : element && typeof element === 'object' ? textOf(element.children) : typeof element === 'string' ? element : '');
    const where = (matches) => all(screen.output, matches)[0];
    const row = (title) => where((item) => item.props.title === title && 'selected' in item.props);
    return {
        disk, shown, queue, transfer: () => transfer,
        cloud: () => row(words('cloudAI.toggle')).props,
        onDevice: () => row(words('settings.voice.private')).props,
        sheet: () => where((item) => 'onUseCloud' in item.props && 'onApply' in item.props).props,
        says: (key) => textOf(screen.output).includes(words(key)),
        button: (key) => where((item) => item.props.accessibilityRole === 'button' && textOf(item) === words(key))?.props,
        press: async (props) => { props.onPress(); await settle(); await settle(); },
        /** The Models sheet, as its own buttons call it. */
        close: async () => { where((item) => 'onApply' in item.props).props.onClose(); await new Promise((resolve) => setTimeout(resolve, 5)); await settle(); },
        download: async () => {
            const { onClose, onApply } = where((item) => 'onApply' in item.props).props;
            onClose(); onApply({ whisperKey: 'small', llmKey: null, downloadBytes: SPEECH });
            await new Promise((resolve) => setTimeout(resolve, 5)); await settle();
        },
        /** A recording made now, queued without a reason (the app closed before one was known). */
        record: (noteId, failure) => queue.enqueuePendingTranscription(USER, { noteId, recordingId: `${noteId}-rec`, variantId: 'original', micMode: 'force_text', ...(failure ? { failure } : {}) }),
        reopen: async () => { screen.unmount(); screen = mount(SettingsScreen); await settle(); },
        settle,
    };
}

const onPhone = (disk) => disk.privateMode && !disk.cloudAI;
const inCloud = (disk) => !disk.privateMode && disk.cloudAI;

for (const [how, message] of [['cancelled', 'Download cancelled'], ['failed', 'no space left']]) {
    test(`a started download ${how}: the choice stays, a recording made meanwhile is not sent, both ways are offered`, async (t) => {
        const app = await openSettings(t, newDisk());
        await app.press(app.onDevice());
        assert.equal(app.sheet().visible, true);
        await app.download();
        await app.record('n1');
        app.transfer().fail(message);
        await settle(); await settle();
        assert.ok(onPhone(app.disk), 'still only on this device');
        assert.deepEqual(app.shown.sent, [], 'nothing went to the cloud');
        assert.equal(app.onDevice().selected, true);
        assert.ok(app.says('phoneSwitch.stopped'));

        await app.press(app.button('recordingStatus.retry'));
        assert.ok(!app.says('phoneSwitch.stopped'), 'the progress is shown instead');
        app.transfer().finish();
        await settle(); await settle();
        assert.ok(onPhone(app.disk));
        assert.equal(app.button('recordingStatus.retry'), undefined);
        assert.ok(!app.says('phoneSwitch.noModel'));
    });
}

test('"Use the cloud" after a stopped download is the tap that brings it back', async (t) => {
    const app = await openSettings(t, newDisk());
    await app.press(app.onDevice());
    await app.download();
    app.transfer().fail('Download cancelled');
    await settle(); await settle();
    await app.record('n1', 'model');
    await app.press(app.button('phoneSwitch.useCloud'));
    assert.ok(inCloud(app.disk));
    assert.equal(app.cloud().selected, true);
    assert.equal(app.button('phoneSwitch.useCloud'), undefined);
    assert.deepEqual(app.shown.sent, [], 'a recording that waited for the phone is sent only by Retry in its note');
});

test('Retry on mobile data asks first', async (t) => {
    const app = await openSettings(t, newDisk());
    await app.press(app.onDevice());
    await app.download();
    const first = app.transfer();
    first.fail('Download cancelled');
    await settle(); await settle();
    app.disk.mobileData = true;
    await app.press(app.button('recordingStatus.retry'));
    assert.equal(app.shown.alerts.length, 1);
    assert.equal(app.transfer(), first, 'no second download before the answer');
});

test('the models closed without a download: back to the cloud, unless a recording waits for the phone', async (t) => {
    const app = await openSettings(t, newDisk());
    await app.press(app.onDevice());
    assert.ok(onPhone(app.disk));
    await app.close();
    assert.ok(inCloud(app.disk));

    await app.press(app.onDevice());
    await app.record('n1');
    await app.close();
    assert.ok(onPhone(app.disk));
    assert.deepEqual(app.shown.sent, []);
    assert.ok(app.says('phoneSwitch.noModel'));
    // Nothing remembered to retry: the choice of models.
    await app.press(app.button('localAI.download'));
    assert.equal(app.sheet().visible, true);
    await app.close();
    assert.ok(onPhone(app.disk), 'closing it again changes nothing');
});

test('opening Settings never hands a phone-only setup without its model to the cloud', async (t) => {
    const app = await openSettings(t, newDisk({ provider: 'local', privateMode: true, cloudAI: true }));
    await app.record('n1');
    await app.reopen();
    assert.equal(app.disk.provider, 'local');
    assert.equal(app.disk.privateMode, true);
    assert.ok(app.says('phoneSwitch.noModel'));
});

test('"only voice here" of an earlier version says AI uses the cloud, and a tap turns that off', async (t) => {
    const app = await openSettings(t, newDisk({ privateMode: true, files: new Set(['small']) }));
    assert.equal(app.onDevice().detail, words('settings.voice.privateVoiceDesc'));
    assert.match(app.onDevice().detail, /AI sends text to the cloud/);
    assert.ok(app.disk.cloudAI, 'opening Settings changes nothing');
    await app.press(app.onDevice());
    assert.ok(onPhone(app.disk));
    assert.equal(app.onDevice().detail, words('settings.voice.privateDesc'));
    assert.equal(app.sheet().visible, false);
});

test('the same without a speech model: closing the models does not turn voice over to the cloud', async (t) => {
    const app = await openSettings(t, newDisk({ privateMode: true }));
    await app.press(app.onDevice());
    assert.equal(app.sheet().visible, true);
    await app.close();
    assert.ok(onPhone(app.disk));
});

test('a recording made with "Only on this device" and no model waits for the model from its first write', async (t) => {
    const app = await openApp(t, { modules: { 'services/TranscriptionService.ts': stub({
        transcribeAudio: (_uri, _language, options) => { options?.onSent?.(); return new Promise(never); }, isSpeechModelMissing: async () => true,
        isOnDeviceTranscriptionActive: async () => false, isLocalSpeechReady: async () => false, isLocalSpeechModelDownloaded: async () => false,
        isCloudTranscriptionAllowed: async () => true,
    }) } });
    const note = await app.share();
    await app.run(1500);
    await note.ready();
    await app.run(500);
    const [job] = await app.device.load('src/services/pendingTranscriptions.ts').getPendingTranscriptions(USER);
    assert.equal(job.failure, 'model');
});

test('so does one found again after the app was closed before it was queued', async (t) => {
    const values = new Map([['vaulto_recording_intake_v1', JSON.stringify([{
        sourceUri: 'file:///docs/shared.m4a', kind: 'recording', receivedAt: 1, owner: USER, savedPath: 'file:///docs/a.enc', duration: 5, noteId: 'n1',
    }])]]);
    const device = phone({ mountsHooks: true, native: () => stub(), disk: { values }, extra: {
        'expo-file-system/legacy': stub({ documentDirectory: 'file:///docs/', getInfoAsync: async () => ({ exists: true, size: 10 }), readDirectoryAsync: async () => [] }),
        'hooks/useAuth.ts': stub(), 'context/EncryptionContext.tsx': stub(), 'contexts/NotesContext.tsx': stub(),
        'services/DatabaseService.ts': stub({ getNoteById: async (_owner, id) => ({ id, content: '' }), getVoiceRecordingsLocal: async () => [], findNoteIdByAudioPath: async () => null }),
        'services/SyncService.ts': { syncService: stub() }, 'services/pendingTranscriptionRetry.ts': stub(),
        'services/TranscriptionService.ts': stub({ isSpeechModelMissing: async () => true, isLocalSpeechModelDownloaded: async () => false }),
        'components/AppAlert.tsx': stub(), i18next: stub(),
    } });
    t.after(device.close);
    await device.load('src/services/recordingIntake.ts').recoverInterruptedIntakes({ owner: USER, createNote: never, updateNote: async () => null });
    const [job] = await device.load('src/services/pendingTranscriptions.ts').getPendingTranscriptions(USER);
    assert.equal(job.failure, 'model');
});

test('the speech model is missing only where the phone alone may transcribe', async (t) => {
    const missing = (disk) => {
        const device = phone({ mountsHooks: true, native: () => stub(), extra: {
            'utils/storage.ts': stub({ storage: stub(), getOnDeviceTranscription: async () => disk.privateMode, getAIProvider: async () => disk.provider }),
            'services/LocalWhisperService.ts': stub({ getLocalWhisperModelStatus: async () => ({ isDownloaded: disk.files.has('small') }) }),
            'services/SyncService.ts': { syncService: stub() }, 'services/cloudAIConsent.ts': stub(), 'api/tokenRefresh.ts': stub(),
            'utils/env.ts': { API_URL: 'https://example.test' }, axios: stub({ isAxiosError: () => false }), 'expo-file-system': { File: class {} },
        } });
        t.after(device.close);
        return device.load('src/services/TranscriptionService.ts').isSpeechModelMissing();
    };
    assert.equal(await missing(newDisk()), false, 'the cloud transcribes');
    assert.equal(await missing(newDisk({ privateMode: true })), true);
    assert.equal(await missing(newDisk({ provider: 'local' })), true);
    assert.equal(await missing(newDisk({ privateMode: true, files: new Set(['small']) })), false);
});
