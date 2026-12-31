// For tests/drawingToolPick.test.cjs: the production DrawingEditor and DrawingCanvas
// on a small React (hooks only), with the UI thread and the JS thread kept apart.
// Touches run the canvas's own gesture callbacks at once, as the UI thread does;
// button taps, runOnJS calls and the native ink layer's events wait in one queue, in
// order, until the test lets the JS thread run. Host tests, NOT Android/UI tests:
// the native ink layer is a stand-in that draws with the last config it was sent.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const compiled = new Map();
const compile = (file) => {
    if (!compiled.has(file)) {
        compiled.set(file, ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            fileName: file,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText);
    }
    return compiled.get(file);
};

/** Stands in for anything whose behaviour these tests do not look at (Skia, icons, services). */
const anything = () => {
    const known = new Map();
    const proxy = new Proxy(function stub() {}, {
        get(_target, key) {
            if (key === Symbol.toPrimitive) return () => 0;
            if (key === Symbol.iterator || key === 'then') return undefined;
            if (key === '__esModule') return true;
            if (!known.has(key)) known.set(key, anything());
            return known.get(key);
        },
        set(_target, key, value) { known.set(key, value); return true; },
        apply: () => proxy,
        construct: () => proxy,
    });
    return proxy;
};

const createReact = () => {
    let current = null;
    const same = (a, b) => !!a && !!b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
    const slot = (make) => {
        const i = current.cursor++;
        if (!(i in current.slots)) current.slots[i] = make();
        return current.slots[i];
    };
    const app = { dirty: false, effects: [] };
    const effect = (order) => (run, deps) => {
        const own = slot(() => ({ deps: null, cleanup: undefined, first: true }));
        if (own.first || !deps || !same(own.deps, deps)) {
            own.first = false;
            own.deps = deps;
            app.effects.push({ order, run: () => { own.cleanup?.(); own.cleanup = run() || undefined; } });
        }
    };
    const useMemo = (make, deps) => {
        const own = slot(() => ({ deps: null }));
        if (!same(own.deps, deps)) { own.value = make(); own.deps = deps; }
        return own.value;
    };
    const React = {
        createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }),
        Fragment: 'Fragment',
        memo: (type) => type,
        forwardRef: (render) => { const type = (props) => render(props, props.ref ?? null); return type; },
        useRef: (value) => slot(() => ({ current: value })),
        useState: (value) => {
            const own = slot(() => ({ value: typeof value === 'function' ? value() : value }));
            own.set ??= (next) => {
                const result = typeof next === 'function' ? next(own.value) : next;
                if (!Object.is(result, own.value)) { own.value = result; app.dirty = true; }
            };
            return [own.value, own.set];
        },
        useMemo,
        useCallback: (fn, deps) => useMemo(() => fn, deps),
        useEffect: effect(1),
        useLayoutEffect: effect(0),
        useImperativeHandle: (ref, make, deps) => effect(0)(() => {
            const handle = make();
            if (typeof ref === 'function') ref(handle); else if (ref) ref.current = handle;
        }, deps),
        useContext: () => anything(),
        createContext: () => anything(),
    };
    React.default = React;
    React.__esModule = true;
    // Rebuilt from the top each time; an instance is known by its place in the tree.
    const instances = new Map();
    const expand = (element, at) => {
        if (Array.isArray(element)) return element.map((child, i) => expand(child, `${at}/${child?.props?.key ?? i}`));
        if (!element || typeof element !== 'object') return element;
        if (typeof element.type === 'function') {
            const key = `${at}<${element.type.displayName || element.type.name}>`;
            if (!instances.has(key)) instances.set(key, { slots: [] });
            const outer = current;
            current = instances.get(key);
            current.cursor = 0;
            const output = element.type(element.props);
            current = outer;
            return expand(output, key);
        }
        return { ...element, children: expand(element.props.children, `${at}/c`) };
    };
    app.React = React;
    app.render = (element) => {
        app.dirty = false;
        app.tree = expand(element, '');
        const effects = app.effects;
        app.effects = [];
        effects.filter((item) => item.order === 0).forEach((item) => item.run());
        effects.filter((item) => item.order === 1).forEach((item) => item.run());
    };
    return app;
};

const openEditor = async ({ os, strokes = [] }) => {
    const native = os === 'android';
    const react = createReact();
    const jsQueue = [];
    const uiQueue = [];
    const clock = { now: 1000 };
    const saved = [];
    globalThis._getAnimationTimestamp = () => clock.now;
    const flushUi = () => { while (uiQueue.length) uiQueue.shift()(); };

    // ---- the gesture library: the canvas's callbacks, called by touch() below
    const gestures = [];
    const builder = () => {
        const calls = {};
        const chain = new Proxy({}, { get: (_t, name) => (fn) => { if (typeof fn === 'function') calls[name] = fn; return chain; } });
        gestures.push(calls);
        return chain;
    };
    const Gesture = { Pan: builder, Pinch: builder, Tap: builder, Hover: builder, Simultaneous: () => ({}) };

    // ---- the native ink layer
    const layer = { config: null, nextId: 1, shown: new Set(), loop: null, props: null };
    const layerHandle = {
        setConfig: async (config) => { uiQueue.push(() => { layer.config = config; }); },
        setTransform: async () => undefined,
        release: async (ids) => { ids.forEach((id) => layer.shown.delete(id)); },
        clearLasso: async (id) => { if (layer.loop === id) layer.loop = null; },
    };
    const InkLiveView = (props) => {
        layer.props = props;
        react.React.useLayoutEffect(() => { props.ref(layerHandle); }, []);
        return null;
    };

    const shared = (value) => ({ value, modify(change) { if (change) this.value = change(this.value); } });
    const mocks = {
        react: react.React,
        'react-native': new Proxy({}, { get: (_t, name) => ({
            __esModule: true,
            Platform: { OS: os, select: (options) => options[os] ?? options.default },
            PixelRatio: { get: () => 1 },
            StyleSheet: { create: (styles) => styles, absoluteFill: {} },
            AppState: { addEventListener: () => ({ remove() {} }), currentState: 'active' },
            Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
            useWindowDimensions: () => ({ width: 1280, height: 900, fontScale: 1, scale: 1 }),
            NativeModules: {},
        }[name] ?? String(name)) }),
        '@shopify/react-native-skia': Object.assign(anything(), Object.fromEntries(['Canvas', 'Group', 'Path', 'Picture', 'Image', 'Circle', 'Rect', 'Fill'].map((name) => [name, name]))),
        'react-native-gesture-handler': { __esModule: true, Gesture, GestureDetector: 'GestureDetector', GestureHandlerRootView: 'Root', PointerType: { TOUCH: 0, STYLUS: 1 } },
        'react-native-reanimated': {
            __esModule: true,
            cancelAnimation() {}, withDecay: () => 0, useAnimatedReaction() {}, useFrameCallback() {},
            runOnJS: (fn) => (...args) => { const copy = structuredClone(args); jsQueue.push(() => fn(...copy)); },
            runOnUI: (fn) => (...args) => { uiQueue.push(() => fn(...args)); },
            useSharedValue: (value) => react.React.useMemo(() => shared(value), []),
            useDerivedValue: (read) => ({ get value() { return read(); } }),
        },
        'react-native-worklets': {
            __esModule: true,
            runOnUISync: (fn) => { flushUi(); return fn(); },
            createSynchronizable: (value) => { let kept = value; return { setBlocking: (next) => { kept = next; }, getBlocking: () => kept }; },
        },
        'react-native-safe-area-context': { __esModule: true, SafeAreaProvider: 'Safe', SafeAreaView: 'Safe', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
        'react-i18next': { __esModule: true, useTranslation: () => ({ t: (key, fallback) => (typeof fallback === 'string' ? fallback : key), i18n: { language: 'en' } }) },
        '../../modules/ink-input': { __esModule: true, NATIVE_INK: native, ERASER_PRESSURE: -2, InkInputView: 'InkInputView', InkLiveView, takeUnfinishedInk: () => layer.unfinished?.() ?? [] },
    };
    // Production code of the editor itself; its panels, sound and services are stand-ins.
    const real = new Set(['DrawingEditor', 'DrawingCanvas', 'toolPick', 'penTool', 'nativeLayerSync', 'ink', 'drawingModel', 'inkChunks', 'sceneCache', 'drawingFormat',
        'paper', 'grain', 'colorMath', 'handwriting', 'inkAudio', 'inkSpeech', 'singleFlight', 'drawingHeaderLayout', 'drawingToolRowLayout', 'inkAnswer', 'inkAssist',
        'toolbarLayout', 'drawingAutosave', 'richContent']);
    const standIns = {
        useInkAudio: { useInkRecorder: () => ({ state: 'idle', positionMs: () => null, cancel: async () => undefined, start: async () => false, stop: async () => null }), useInkPlayer: () => ({ playback: null, close: async () => undefined, playAt: async () => true }) },
        drawingPrefs: { loadDrawingPrefs: async () => null, saveDrawingPrefs: async () => undefined, getInkAiHintSeen: async () => true, setInkAiHintSeen: async () => undefined, markStylusSeenEver() {} },
        recognizer: { recognitionAvailable: () => false, handwritingTag: () => 'en' },
        textLayout: { measureText: () => ({ width: 40, height: 20 }), paragraphFor: () => anything(), LABEL_LAYOUT_WIDTH: 1000 },
        tabletWindow: { isTabletWindow: () => true },
        insertImages: { pdfImportAvailable: () => false, PDF_MAX_PAGES: 1 },
        useInkAssistant: { useInkAssistant: () => anything() },
        InkAssistantSheet: { InkAssistantSheet: 'InkAssistantSheet' },
        useColorLabel: { useColorLabel: () => (color) => color },
        ColorPanel: { ColorPanel: 'ColorPanel' },
        useColorLabel: { useColorLabel: () => (value) => value },
        PaperPicker: { PaperPicker: 'PaperPicker' },
        HandwritingLanguageRow: { HandwritingLanguageRow: 'HandwritingLanguageRow' },
        createStyles: { createStyles: (make) => make(anything()) },
        colors: { colors: new Proxy({}, { get: () => '#888888' }), getColorScheme: () => 'light', isDarkScheme: () => false },
        drawingCheckpointQueue: { createDrawingCheckpointTimer: () => ({ schedule() {}, flush() {}, cancel() {}, touch() {}, changed() {} }) },
        onDeviceOnly: { isOnDeviceAIOnly: () => false },
    };
    const loaded = new Map();
    const load = (file) => {
        if (!loaded.has(file)) {
            const mod = new Module(file, module);
            loaded.set(file, mod);
            mod.filename = file;
            mod.require = (name) => {
                if (Object.hasOwn(mocks, name)) return mocks[name];
                const base = path.basename(name);
                if (name.startsWith('.') && Object.hasOwn(standIns, base)) return { __esModule: true, ...standIns[base] };
                if (name.startsWith('.') && real.has(base)) {
                    const target = path.resolve(path.dirname(file), name);
                    return load(['.ts', '.tsx'].map((ext) => target + ext).find((item) => fs.existsSync(item)));
                }
                return anything();
            };
            // (On the test's clock; the editor's timers must not keep the test process alive.)
            mod._compile(`const setInterval = (...args) => globalThis.setInterval(...args).unref();class Date extends globalThis.Date { static now() { return _getAnimationTimestamp(); } }${compile(file)}`, file);
        }
        return loaded.get(file).exports;
    };
    const { DrawingEditor } = load(path.join(root, 'src/drawing/DrawingEditor.tsx'));
    const document = { id: 'd1', width: 1000, strokes, texts: [], paper: { layout: 'canvas', pattern: 'none', color: null } };
    const props = { visible: true, document, onSave: (doc) => { saved.push(doc); }, onCheckpoint: async () => undefined, onDiscard() {}, onAutosave() {}, onClose() {} };
    const settle = () => {
        for (let i = 0; react.dirty; i += 1) {
            if (i > 50) throw new Error('renders without end');
            react.render(react.React.createElement(DrawingEditor, props));
        }
        flushUi();
    };
    const walk = (match, node, found) => {
        if (Array.isArray(node)) node.forEach((child) => walk(match, child, found));
        else if (node && typeof node === 'object') { if (match(node)) found.push(node); walk(match, node.children, found); }
        return found;
    };
    const all = (match) => walk(match, react.tree, []);
    const button = (label) => {
        const found = all((node) => node.props.accessibilityLabel === label && node.props.onPress)[0];
        if (!found) throw new Error(`No button ${label}: ${all((n) => n.props.onPress).map((n) => n.props.accessibilityLabel).join(', ')}`);
        return found;
    };

    const app = {
        layer,
        /** The JS thread is free: it does all that waits for it, in order. */
        js: async () => {
            do {
                while (jsQueue.length) { jsQueue.shift()(); settle(); }
                await new Promise((resolve) => setImmediate(resolve));
                settle();
            } while (jsQueue.length);
        },
        /** A finger taps a button: the handler waits for the JS thread. */
        tap: (label) => {
            clock.now += 60;
            const timestamp = clock.now;
            jsQueue.push(() => button(label).props.onPress({ nativeEvent: { timestamp } }));
        },
        /**
         * Taps whose handlers run in one go, before React renders (one batch of native
         * events); `withPrevious`: in one go with what already waits, too.
         */
        tapTogether: (labels, { withPrevious = false } = {}) => {
            const before = withPrevious ? jsQueue.splice(0) : [];
            const handlers = labels.map((label) => {
                clock.now += 60;
                const { onPress } = button(label).props;
                const timestamp = clock.now;
                return () => onPress({ nativeEvent: { timestamp } });
            });
            jsQueue.push(() => [...before, ...handlers].forEach((run) => run()));
        },
        /** Colour of the line under the pen on the canvas. */
        liveColor: () => all((node) => node.type === 'Path' && node.props.blendMode)[0]?.props.color.value,
        /** The pen draws through `points` ([[x, y], ...]); down, moves, lift. */
        down: (points, { pressure = 0.5 } = {}) => {
            flushUi();
            clock.now += 40;
            const [pan] = gestures;
            const event = ([x, y]) => ({ x, y, pointerType: 1, stylusData: { pressure }, changeX: 0, changeY: 0, velocityX: 0, velocityY: 0 });
            const cfg = layer.config;
            if (native && cfg?.enabled && pressure >= 0) {
                const id = layer.nextId++;
                const began = clock.now;
                const flat = cfg.lasso ? points.flat() : points.flatMap(([x, y]) => [x, y - 12, pressure]);
                const loop = points.flatMap(([x, y]) => [x, y - 12]);
                const event2 = cfg.lasso
                    ? { id, rev: cfg.rev, began, points: loop }
                    : { id, rev: cfg.rev, began, tool: cfg.tool, color: cfg.color, size: cfg.size, shape: false, points: flat };
                if (cfg.lasso) layer.loop = id; else { layer.shown.add(id); layer.unfinished = () => [event2]; }
                return { lift: () => {
                    clock.now += 100;
                    jsQueue.push(() => (cfg.lasso ? layer.props.onLasso : layer.props.onInkStroke)({ nativeEvent: event2 }));
                } };
            }
            pan.onBegin(event(points[0]));
            points.slice(1).forEach((point) => { clock.now += 30; flushUi(); pan.onUpdate(event(point)); });
            const last = event(points.at(-1));
            return { lift: () => {
                flushUi();
                clock.now += 30;
                if (points.length > 1) pan.onEnd(last, true);
                pan.onFinalize(last, true);
            } };
        },
        draw: (points, options) => app.down(points, options).lift(),
        press: (label) => { app.tap(label); return app.js(); },
        selected: (label) => button(label).props.accessibilityState?.selected,
        /** Handles of a selection are drawn: something is selected. */
        hasSelection: () => all((node) => node.props.accessibilityLabel === 'Deselect').length > 0,
        /** Done, and the strokes that were saved. */
        done: async () => { await app.press('Done'); return saved.at(-1).strokes; },
    };
    react.render(react.React.createElement(DrawingEditor, props));
    await app.js();
    all((node) => node.type === 'View' && node.props.onLayout && node.props.collapsable === false)
        .forEach((node) => node.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 1000, height: 800 } } }));
    settle();
    await app.js();
    return app;
};

module.exports = { openEditor };
