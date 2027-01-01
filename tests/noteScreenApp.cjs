// For tests/openNoteText.test.cjs: the production NoteEditScreen, RichTextEditor,
// useNotes and DatabaseService together, on a small React (hooks only), real SQLite
// and an editor page that is a list of paragraphs. The server, the microphone, the
// audio files and the other screens are stubs. Time is node:test's mock clock.
// Host tests, NOT Android/UI tests.
const fs = require('node:fs');
const path = require('node:path');
const { phone, USER } = require('./localWritesApp.cjs');
const { loadedHtml, runInPage } = require('./pageDocument.cjs');

const root = path.resolve(__dirname, '..');
globalThis.__DEV__ = false;
const macrotask = () => new Promise((resolve) => setImmediate(resolve));
/** Promises, SQLite and the renders they cause; no time passes. */
const settle = async () => { for (let i = 0; i < 12; i += 1) await macrotask(); };

const never = () => {};
const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));

/**
 * Hooks of several mounted components; a component's output is not rendered further by itself.
 * `lags()`: ms from a new state to its render, and from a commit to its useEffect effects. On a
 * phone both are tasks of their own: a timer, a database answer or the editor page's message
 * runs ahead of them, with the refs of now and the effects of the render before.
 */
const smallReact = (lags = () => ({ render: 0, effects: 0 })) => {
    let current = null;
    let committing = false;
    let waiting = [];
    /** React runs what is left of the last commit before it renders again. */
    const runEffects = () => { const runs = waiting; waiting = []; runs.forEach((run) => run()); };
    const slot = (make) => {
        const index = current.cursor;
        current.cursor += 1;
        if (!(index in current.hooks)) current.hooks[index] = make();
        return current.hooks[index];
    };
    const render = (instance) => {
        if (!committing) runEffects();
        const outer = current;
        instance.dirty = false;
        instance.cursor = 0;
        instance.effects = [];
        instance.layoutEffects = [];
        current = instance;
        try {
            instance.output = instance.component();
        } finally {
            current = outer;
        }
        instance.layoutEffects.forEach((run) => run());
        const late = lags().effects;
        const parent = committing;
        committing = late > 0;
        try { instance.onRender?.(); } finally { committing = parent; }
        const { effects } = instance;
        if (late > 0) {
            waiting.push(() => { if (instance.mounted) effects.forEach((run) => run()); });
            if (!committing) setTimeout(runEffects, late);
        } else effects.forEach((run) => run());
    };
    const schedule = (instance) => {
        if (instance.dirty || !instance.mounted) return;
        // Part of its parent's commit.
        if (committing) { render(instance); return; }
        instance.dirty = true;
        const run = () => { if (instance.mounted && instance.dirty) render(instance); };
        const late = lags().render;
        if (late > 0) setTimeout(run, late);
        else queueMicrotask(run);
    };
    const useState = (initial) => {
        const instance = current;
        const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
        state.set ??= (next) => {
            const value = typeof next === 'function' ? next(state.value) : next;
            if (Object.is(value, state.value)) return;
            state.value = value;
            schedule(instance);
        };
        return [state.value, state.set];
    };
    const useMemo = (make, deps) => {
        const memo = slot(() => ({}));
        if (!sameDeps(memo.deps, deps)) { memo.value = make(); memo.deps = deps; }
        return memo.value;
    };
    const effectHook = (list) => (run, deps) => {
        const effect = slot(() => ({}));
        if (deps && sameDeps(effect.deps, deps)) return;
        effect.deps = deps;
        current[list].push(() => { effect.clean?.(); effect.clean = run() || undefined; });
    };
    const useRef = (initial) => slot(() => ({ current: initial }));
    const React = {
        Fragment: 'Fragment',
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        forwardRef: (component) => component,
        memo: (component) => component,
        createContext: () => ({ Provider: 'Provider' }),
        useState,
        useRef,
        useMemo,
        useCallback: (fn, deps) => useMemo(() => fn, deps),
        useEffect: effectHook('effects'),
        useLayoutEffect: effectHook('layoutEffects'),
        useImperativeHandle: (ref, make) => { if (ref) ref.current = make(); },
        useSyncExternalStore: (subscribe, read) => {
            const [, tick] = useState(0);
            effectHook('effects')(() => subscribe(() => tick((n) => n + 1)), []);
            return read();
        },
        useContext: () => undefined,
        useReducer: (reduce, initial) => { const [value, set] = useState(initial); return [value, (action) => set((now) => reduce(now, action))]; },
        useId: () => 'id',
    };
    const mount = (component, onRender) => {
        const instance = { component, onRender, hooks: [], mounted: true, dirty: false };
        render(instance);
        return Object.assign(instance, {
            update: () => schedule(instance),
            unmount: () => { instance.mounted = false; instance.hooks.forEach((hook) => hook?.clean?.()); },
        });
    };
    return { React: Object.assign(React, { default: React }), mount };
};

/** Any export: a component or constant by its name, a hook giving nothing, an async function giving nothing. */
const stub = (known = {}) => new Proxy(known, {
    get: (target, name) => {
        if (name in target || typeof name === 'symbol') return target[name];
        if (name === '__esModule') return true;
        if (name === 'default') return stub({});
        if (/^use[A-Z]/.test(name)) return () => undefined;
        if (/^[A-Z]/.test(name)) return name;
        return async () => undefined;
    },
    has: () => true,
});

const paragraphs = (html) => (html.match(/<(p|h[1-6]|ul|ol|blockquote)\b[\s\S]*?<\/\1>|<img\b[^>]*>/g) ?? ['<p></p>']);

/**
 * `modules`: replaces more modules, by path under src. `app.userId`: who is signed in.
 * `t`: the test (its clock is mocked). `pageLag`: ms the editor page takes for each command.
 * `app.reportLag`: ms until what the page says reaches the app, in order; a number or a function.
 * `app.reactLag`: see smallReact; none unless a test sets it.
 * `app.newEditorEachRender`: as tentap does, so effects that depend on the editor run after every render.
 */
const openApp = async (t, { e2ee = false, pageLag = 5, modules = {} } = {}) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-24T09:00:00Z') });
    const { React, mount } = smallReact(() => app.reactLag);
    const app = {
        logs: [], screens: [], pageLag, reportLag: 0, reactLag: { render: 0, effects: 0 }, newEditorEachRender: false, tiptap: loadedHtml,
        /** What the server answers: resolve it with app.answer(text). */
        answer: null,
        shown: { alerts: [] },
    };

    // ---- The editor page (tentap): one per mounted page.
    const { useState, useEffect, useMemo } = React;
    const createBridge = (options) => {
        const bridge = { options, refresh: new Set(), state: {}, page: null };
        const deliver = (type, payload) => options.bridgeExtensions.forEach((extension) => extension.onEditorMessage?.({ type, payload }, bridge));
        const lagOf = (lag) => (typeof lag === 'function' ? lag() : lag);
        /** From the page to the app: late on a busy phone, one by one, never out of order. */
        let heard = 0;
        const out = (run) => {
            const wait = lagOf(app.reportLag);
            if (!wait && heard <= Date.now()) { run(); return; }
            heard = Math.max(heard + 1, Date.now() + wait);
            setTimeout(run, heard - Date.now());
        };
        const send = (type, payload) => out(() => deliver(type, payload));
        const newPage = () => {
            let blocks = paragraphs(app.tiptap(options.initialContent || '<p></p>'));
            const page = { ready: false, alive: true, focused: false, free: 0, caret: blocks.length - 1 };
            const memory = {};
            const report = () => {
                const { ready, focused } = page;
                out(() => {
                    bridge.state = { ...bridge.state, isReady: ready, isFocused: focused };
                    bridge.refresh.forEach((run) => run());
                });
            };
            const changed = () => { send(app.snapshotType, page.html()); report(); };
            const queue = (run) => {
                if (!page.ready || !page.alive) return;
                page.free = Math.max(page.free, Date.now()) + lagOf(app.pageLag);
                setTimeout(() => { if (page.alive) run(); }, page.free - Date.now());
            };
            return Object.assign(page, {
                html: () => blocks.join(''),
                queue,
                load: (html) => { blocks = paragraphs(app.tiptap(html)); page.caret = blocks.length - 1; changed(); },
                inject: (js) => {
                    // tiptap tells of the change in a task after the script's own answer.
                    const after = runInPage(js, { html: page.html(), caret: page.caret, memory, post: ({ type, payload }) => send(type, payload) });
                    page.adopts += 1;
                    if (!after.changed) return;
                    blocks = paragraphs(after.html);
                    page.caret = after.caret;
                    changed();
                },
                adopts: 0,
                /** A key at the caret (the end of its block): a loaded text puts it at the end. */
                key: (text) => page.type(text, page.caret),
                /** Keys come ahead of the waiting commands, at the end of the text (or of block `at`). */
                type: (text, at = blocks.length - 1) => {
                    blocks[at] = blocks[at].replace(/(<\/[a-z0-9]+>)$/, `${text}$1`);
                    changed();
                },
                edit: (html) => { blocks = paragraphs(html); page.caret = blocks.length - 1; changed(); },
                focus: (on) => { page.focused = on; report(); },
                becomeReady: () => { page.ready = true; page.free = Date.now(); send('editor-ready'); report(); },
            });
        };
        const ask = (read) => new Promise((resolve) => { bridge.page.queue(() => { const answer = read(); out(() => resolve(answer)); }); });
        return Object.assign(bridge, {
            newPage: () => { bridge.page = newPage(); return bridge.page; },
            webviewRef: { current: { requestFocus: never } },
            /** Of the injected scripts only the ones that put a text into the note are run. */
            injectJS: (js) => { if (/vaultoAdopted|vaultoStep/.test(js)) bridge.page.queue(() => bridge.page.inject(js)); }, injectCSS: never, setPlaceholder: never, updateScrollThresholdAndMargin: never, setSelection: never,
            focus: never,
            blur: () => bridge.page.queue(() => { if (bridge.page.focused) bridge.page.focus(false); }),
            setContent: (html) => bridge.page.queue(() => bridge.page.load(html)),
            getHTML: () => ask(() => bridge.page.html()),
            getText: () => ask(() => bridge.page.html().replace(/<\/p>/g, '\n').replace(/<[^>]+>/g, '').trim()),
            getJSON: () => ask(() => ({ type: 'doc', content: [] })),
        });
    };
    const tentap = {
        BridgeExtension: class { constructor(config) { Object.assign(this, config); } },
        PlaceholderBridge: { name: 'placeholder', configureExtension: () => ({}) },
        TaskListBridge: { name: 'taskList', configureCSS: () => ({}) },
        TenTapStartKit: [],
        RichText: 'RichText',
        editorHtml: '<html><head></head></html>',
        useEditorBridge: (options) => { const bridge = useMemo(() => createBridge(options), []); Object.assign(bridge.options, options); app.lastBridge = bridge;
            return app.newEditorEachRender ? Object.create(bridge) : bridge; },
        useBridgeState: (bridge) => {
            const [value, set] = useState({});
            useEffect(() => { const run = () => set(bridge.state); bridge.refresh.add(run); return () => bridge.refresh.delete(run); }, []);
            return value;
        },
        useEditorContent: (bridge, { type, debounceInterval }) => {
            const [value, set] = useState();
            useEffect(() => {
                let timer = null;
                const run = () => {
                    clearTimeout(timer);
                    timer = setTimeout(async () => set(await (type === 'html' ? bridge.getHTML() : bridge.getText())), debounceInterval);
                };
                bridge.refresh.add(run);
                return () => { clearTimeout(timer); bridge.refresh.delete(run); };
            }, []);
            return value;
        },
    };

    // ---- Native modules, other screens' components, the server.
    const animation = { start: (done) => done?.({ finished: true }), stop: never };
    class AnimatedValue { constructor(value) { this.value = value; } setValue(value) { this.value = value; } interpolate() { return this; } addListener() { return 'id'; } removeListener() {} stopAnimation() {} }
    const appStateListeners = new Set();
    const keyboardListeners = new Set();
    const reactNative = {
        Platform: { OS: 'android', select: (options) => options.android ?? options.default },
        NativeModules: {}, PermissionsAndroid: {},
        AppState: { currentState: 'active', addEventListener: (_type, run) => { appStateListeners.add(run); return { remove: () => appStateListeners.delete(run) }; } },
        StyleSheet: { create: (styles) => styles, absoluteFillObject: {}, hairlineWidth: 1, flatten: (style) => style },
        Keyboard: {
            dismiss: never,
            isVisible: () => false,
            addListener: (name, listener) => {
                const entry = { name, listener };
                keyboardListeners.add(entry);
                return { remove: () => keyboardListeners.delete(entry) };
            },
        },
        Dimensions: { get: () => ({ width: 400, height: 800 }), addEventListener: () => ({ remove: never }) },
        useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 }),
        Animated: { Value: AnimatedValue, View: 'Animated.View', timing: () => animation, spring: () => animation, sequence: () => animation, parallel: () => animation, loop: () => animation },
        Linking: { openURL: async () => {} },
        InteractionManager: { runAfterInteractions: (run) => { run?.(); return { cancel: never }; } },
        AccessibilityInfo: { isScreenReaderEnabled: async () => false, addEventListener: () => ({ remove: never }), announceForAccessibility: never },
        I18nManager: { isRTL: false },
        TextInput: Object.assign(function TextInput() {}, { State: { currentlyFocusedInput: () => null } }),
        ...Object.fromEntries(['View', 'Text', 'Pressable', 'TouchableOpacity', 'TouchableWithoutFeedback', 'ActivityIndicator', 'ScrollView', 'KeyboardAvoidingView', 'Modal', 'Image', 'FlatList'].map((name) => [name, name])),
    };
    const translate = (_key, fallback) => (typeof fallback === 'string' ? fallback : _key);
    const i18n = { language: 'en', t: translate, use: () => i18n, init: async () => {}, on: never, off: never };
    const colors = new Proxy({}, { get: () => '#000000' });
    const extra = {
        react: React,
        'react-native': reactNative,
        'react-i18next': { useTranslation: () => ({ t: translate, i18n }), initReactI18next: {} },
        '@10play/tentap-editor': tentap,
        '@react-navigation/native': {
            useNavigation: () => app.rendering.navigation,
            useRoute: () => app.rendering.route,
            useFocusEffect: (run) => useEffect(run, [run]),
            CommonActions: { setParams: (params) => ({ type: 'SET_PARAMS', payload: { params } }) },
        },
        'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
        '@react-native-community/netinfo': { __esModule: true, default: { addEventListener: () => never, fetch: async () => ({ isConnected: true }) }, addEventListener: () => never, useNetInfo: () => ({ isConnected: true }) },
        'expo-file-system/legacy': stub({ cacheDirectory: 'file:///cache/', documentDirectory: 'file:///docs/', getInfoAsync: async () => ({ exists: true, size: 1000 }) }),
        'theme/colors.ts': { colors, isDarkScheme: () => false, onColorSchemeChange: () => never },
        'theme/createStyles.ts': { createStyles: (make) => make() },
        'theme/ThemeContext.tsx': { useTheme: () => ({ scheme: 'light', preference: 'system' }) },
        'contexts/NotesContext.tsx': { useNotesContext: () => app.notes() },
        'hooks/useAuth.ts': { useAuth: () => ({ userId: app.userId ?? USER, isAuthenticated: false, isGuest: false, isLoading: false, user: null }) },
        'services/AudioService.ts': { AudioService: stub({
            saveAudioFile: () => app.saveAudio(), getFileSize: async () => 1000, markRecordingHandled: async () => {}, cleanupTempFiles: async () => {}, sweepStaleRawAudio: async () => {},
        }) },
        'services/TranscriptionService.ts': stub({
            transcribeAudio: (_uri, _language, options) => { options?.onSent?.(); return new Promise((resolve) => { app.answer = (text) => resolve({ success: true, text }); }); },
            isOnDeviceTranscriptionActive: async () => false, isLocalSpeechReady: async () => false, isLocalSpeechModelDownloaded: async () => false,
            isCloudTranscriptionAllowed: async () => true, processVoiceNote: async () => ({ success: false }),
        }),
        'services/transcriptionForeground.ts': stub({ hasSharedAudioKeepAlive: () => false, holdTranscriptionKeepAlive: () => ({ release: never }), releaseSharedAudioKeepAlive: never, shouldKeepAliveForRecording: () => false }),
        'services/transcriptionResume.ts': stub({ watchTranscriptionForResume: () => never }),
        'services/recordingIntake.ts': stub({ isIntakeInFlight: () => false }),
        'services/voiceAgent.ts': stub({ resolveVoiceAgentRoute: async () => null, isDeviceAgentCandidate: () => false }),
        'services/AIService.ts': stub({ loadImprovementOptions: async () => [], DEFAULT_IMPROVEMENT_OPTIONS: [], optionExpectsJson: () => false, ensureTemplateHasPlaceholder: (template) => template }),
        'services/LocalWhisperService.ts': stub({ subscribeLocalWhisperModelDownloaded: () => never }), 'services/LocalLLMService.ts': stub({ isLocalLLMRuntimeAvailable: () => false }),
        'services/audioPlayback.ts': stub(), 'services/notesTransfer.ts': stub(), 'services/shareText.ts': stub(),
        'services/noteShortcuts.ts': { noteShortcuts: null, shortcutLabel: () => '' },
        'services/returnPrompts.ts': stub({ noteTranscribed: never }), 'services/dailyNudges.ts': stub({ isDailyNudgeOn: async () => false }), 'services/firstAiCard.ts': stub({ claimFirstAiCard: async () => false }),
        'services/notifications.ts': stub({ reconcileReminders: async () => {}, getNoteReminderTitles: async () => [] }),
        'services/noteActivity.ts': { noteWritten: never, onNoteWritten: () => never },
        'services/pendingTranscriptionRetry.ts': stub({ requestPendingTranscriptionRetry: never }),
        'services/effectiveProvider.ts': stub({ getEffectiveAIProvider: async () => 'vaulto_ai' }),
        'services/offlineMode.ts': stub({ getOfflineStatus: async () => ({}), getOfflineDownloadProgress: () => null, subscribeOfflineDownload: () => never }),
        'services/cloudAIConsent.ts': stub({ getCloudAIEnabled: async () => true, isCloudAIAllowed: async () => true, subscribeCloudAIEnabled: () => never }),
        'services/temporaryFiles.ts': stub({ deleteSharedFileLater: never }),
        'services/silentRecordings.ts': stub({ silentRecordingPaths: async () => new Set() }),
        'services/versionSources.ts': stub({ loadVersionSources: async () => ({}) }),
        'services/localSpeechSpeed.ts': stub({ takeSlowTranscriptionHint: () => false }),
        'services/aiSignInPromptCounts.ts': stub(),
        'utils/connectivity.ts': stub({ isDeviceOffline: async () => false }),
        'utils/haptics.ts': { haptics: new Proxy({}, { get: () => never }) },
        'utils/notesPendingDelete.ts': { notesPendingDelete: { schedule: never } },
        'utils/storage.ts': stub({
            storage: stub({ getUserId: async () => USER, getDeviceKey: async () => app.deviceKey ?? null, setDeviceKey: async (key) => { app.deviceKey = key; }, getKeyEpoch: async () => 0, getVaultGeneration: async () => 0, getEncryptionMigrationState: async () => null, getEncryptionTransitionToken: async () => null }),
            hasPendingDecryptSync: async () => false,
            peekTextAppearance: () => null, getFontSize: async () => 16, getAutoScalingEnabled: async () => false, getChecklistScaleLocks: async () => ({}), getTranscriptionEnabled: async () => true,
            getOnDeviceTranscription: async () => false, getAIProvider: async () => 'vaulto_ai', getAgentModeEnabled: async () => false, getAgentModeEnabledCached: () => false,
            getDictationCleanupEnabledCached: () => false, getVersionSwipeHintSeen: async () => true, getMicHintSeen: async () => true, incrementRecordingsCount: async () => 0,
        }),
        'components/AppAlert.tsx': { appAlert: (...args) => app.shown.alerts.push(args) },
        'components/statusPill.ts': stub({ useSettledVisibility: (visible) => visible }),
        'i18n/index.ts': { __esModule: true, default: i18n },
        'drawing/DrawingEditor.tsx': stub(),
        ...modules,
    };
    // Every other component only by its name.
    const components = path.join(root, 'src/components');
    for (const file of fs.readdirSync(components)) {
        if (file.endsWith('.tsx') && file !== 'RichTextEditor.tsx') extra[`components/${file}`] ??= stub();
    }
    const quiet = { log: console.log, warn: console.warn, error: console.error };
    for (const level of Object.keys(quiet)) console[level] = (...args) => app.logs.push(`${level}: ${args.map((arg) => (arg instanceof Error ? arg.stack : typeof arg === 'object' ? JSON.stringify(arg) : arg)).join(' ')}`);
    t.after(() => { Object.assign(console, quiet); app.close(); });
    app.saveAudio = async () => 'file:///docs/voice.enc';
    app.rendering = null;
    const device = phone({ extra, mountsHooks: true, native: () => stub() });
    app.device = device;
    if (e2ee) device.turnOnE2EE();
    app.snapshotType = device.load('src/components/editorSnapshot.ts').EDITOR_SNAPSHOT_MESSAGE_TYPE;
    const { NoteEditScreen } = device.load('src/screens/NoteEditScreen.tsx');
    const { RichTextEditor } = device.load('src/components/RichTextEditor.tsx');
    const { useNotes } = device.load('src/hooks/useNotes.ts');
    device.load('src/services/SyncService.ts').syncService.scheduleAutoSync = never;

    const provider = mount(useNotes, () => app.screens.forEach((screen) => screen.instance?.update()));
    app.notes = () => provider.output;

    const findBy = (element, matches) => {
        if (!element || typeof element !== 'object') return null;
        if (Array.isArray(element)) { for (const child of element) { const found = findBy(child, matches); if (found) return found; } return null; }
        return matches(element) ? element : findBy(element.children, matches);
    };
    const find = (element, type) => findBy(element, (item) => item.type === type);

    /** Opens the note screen with these route params. */
    const open = async (params = {}) => {
        const listeners = new Set();
        const screen = { left: false, editor: null, bridge: null, props: null };
        const route = { key: `NoteEdit-${app.screens.length}`, name: 'NoteEdit', params };
        const remove = (action) => {
            let prevented = false;
            listeners.forEach((run) => run({ preventDefault: () => { prevented = true; }, data: { action } }));
            if (prevented) return;
            screen.left = true;
            screen.editor?.unmount();
            // As useImperativeHandle does when its component goes.
            if (screen.props?.ref) screen.props.ref.current = null;
            screen.instance.unmount();
        };
        const navigation = {
            getState: () => ({ routes: screen.left ? [] : [route] }),
            canGoBack: () => true,
            goBack: () => remove({ type: 'GO_BACK' }),
            dispatch: (action) => {
                if (action.type === 'SET_PARAMS') { route.params = { ...route.params, ...action.payload.params }; screen.instance?.update(); } else remove(action);
            },
            reset: () => remove({ type: 'RESET' }),
            addListener: (type, run) => { if (type !== 'beforeRemove') return never; listeners.add(run); return () => listeners.delete(run); },
            setOptions: never,
        };
        const renderEditor = () => {
            const element = find(screen.instance.output, RichTextEditor);
            if (!element) { screen.editor?.unmount(); screen.editor = null; return; }
            screen.props = element.props;
            if (screen.editor) { screen.editor.update(); return; }
            let pageKey = null;
            screen.editor = mount(() => {
                const output = RichTextEditor(screen.props, screen.props.ref);
                // A new key is a new page (the editor gave up on the old one).
                const { key } = find(output, 'RichText').props;
                if (key !== pageKey) { pageKey = key; screen.bridge = app.lastBridge; screen.bridge.newPage(); }
                return output;
            });
        };
        const component = () => { app.rendering = { navigation, route }; return NoteEditScreen(); };
        app.screens.push(screen);
        screen.instance = mount(component, () => { if (screen.instance) renderEditor(); });
        renderEditor();
        Object.assign(screen, {
            page: () => screen.bridge.page,
            /** The text on the editor's page. */
            text: () => screen.bridge.page.html().replace(/<\/(p|li|h[1-6])>/g, '\n').replace(/<[^>]+>/g, '').trim(),
            noteId: () => route.params.noteId,
            setParams: (params) => navigation.dispatch({ type: 'SET_PARAMS', payload: { params } }),
            back: async () => { navigation.goBack(); await settle(); },
            ready: async () => { screen.page().becomeReady(); await settle(); },
            focus: async (on = true) => { screen.page().focus(on); await settle(); },
            type: async (text, at) => { if (!screen.page().focused) await screen.focus(); screen.page().type(text, at); await settle(); },
            edit: async (html) => { if (!screen.page().focused) await screen.focus(); screen.page().edit(html); await settle(); },
            /** Hide keyboard, on the toolbar over the keyboard. */
            done: async () => {
                for (const { name, listener } of [...keyboardListeners]) if (name === 'keyboardDidShow') listener({ endCoordinates: { height: 300, screenY: 500 } });
                await settle();
                const toolbar = () => findBy(screen.instance.output, (item) => item.props?.onHeightChange && item.props.onFormat);
                for (let i = 0; i < 100 && !toolbar(); i += 1) await app.run(100);
                toolbar().props.onFormat('dismiss');
                for (const { name, listener } of [...keyboardListeners]) if (name === 'keyboardDidHide') listener();
            },
            find: (type) => find(screen.instance.output, type),
            button: (label) => findBy(screen.instance.output, (item) => item.props?.accessibilityLabel === label).props,
        });
        await settle();
        return screen;
    };

    Object.assign(app, {
        open,
        /** The hook reads who is signed in again (app.userId). */
        signedInAs: async (userId) => { app.userId = userId; provider.update(); await settle(); },
        run: async (ms, step = 50) => { for (let i = 0; i < ms; i += step) { t.mock.timers.tick(step); await settle(); } },
        appState: async (state) => { reactNative.AppState.currentState = state; appStateListeners.forEach((run) => run(state)); await settle(); },
        list: () => app.notes().notes,
        stored: (id) => device.text(id),
        /** The recording flow starts as from a shared file. */
        share: () => open({ initialRecording: { uri: 'file:///cache/shared.m4a', duration: 11 }, initialTranscribe: true, initialDictateOnly: true }),
        close: () => { app.screens.forEach((screen) => { if (!screen.left) { screen.editor?.unmount(); screen.instance.unmount(); } }); provider.unmount(); device.close(); },
    });
    await settle();
    await app.run(100);
    return app;
};

module.exports = { openApp, settle, smallReact, stub };
