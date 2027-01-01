// The production recorder components on the small React of noteScreenApp: the
// microphone, the files and every other module are stubs. Host tests, NOT
// Android tests: whether Android records with the screen off is not shown here.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { smallReact, stub, settle } = require('./noteScreenApp.cjs');

const root = path.resolve(__dirname, '..');
const never = () => {};
const animation = { start: (done) => done?.({ finished: false }), stop: never };
class AnimatedValue { constructor(value) { this.value = value; } setValue(value) { this.value = value; } interpolate() { return this; } stopAnimation() {} }

/** `real`: source files (from src/) loaded as they are; `modules`: by source file or package name. */
const loader = ({ real, modules, React, width = 400 }) => {
    const cache = new Map();
    const translate = (key, fallback) => (typeof fallback === 'string' ? fallback : key);
    const known = {
        react: React,
        'react-native': stub({
            Platform: { OS: 'android', select: (options) => options.android ?? options.default }, NativeModules: {},
            AppState: { currentState: 'active', addEventListener: () => ({ remove: never }) },
            StyleSheet: { create: (styles) => styles, flatten: (style) => style, absoluteFill: {}, absoluteFillObject: {}, hairlineWidth: 1 },
            Dimensions: { get: () => ({ width, height: 800 }) }, StatusBar: { setBarStyle: never },
            Keyboard: { dismiss: never, addListener: () => ({ remove: never }) },
            Easing: { linear: never }, AccessibilityInfo: { announceForAccessibility: never },
            useWindowDimensions: () => ({ width, height: 800, scale: 2, fontScale: 1 }),
            Animated: { Value: AnimatedValue, View: 'Animated.View', Text: 'Animated.Text', timing: () => animation, sequence: () => animation, parallel: () => animation, loop: () => animation, createAnimatedComponent: (type) => type },
        }),
        'react-i18next': { useTranslation: () => ({ t: translate, i18n: { language: 'en' } }) },
        'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
        '@react-native-community/netinfo': { __esModule: true, default: { addEventListener: () => never } },
        'theme/createStyles.ts': { createStyles: (make) => make() },
        ...modules,
    };
    const load = (file) => {
        if (cache.has(file)) return cache.get(file);
        const exports = {};
        cache.set(file, exports);
        const code = ts.transpileModule(fs.readFileSync(path.join(root, 'src', file), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText;
        const require = (name) => {
            if (!name.startsWith('.')) return known[name] ?? stub();
            const base = path.posix.join(path.posix.dirname(file), name);
            const found = ['.ts', '.tsx', '/index.ts'].map((end) => base + end).find((item) => fs.existsSync(path.join(root, 'src', item)));
            if (found && known[found]) return known[found];
            return found && real.includes(found) ? load(found) : stub();
        };
        vm.runInThisContext(`(function (exports, require) {${code}\n})`, { filename: file })(exports, require);
        return exports;
    };
    return load;
};

/**
 * A microphone whose clock is the mocked Date. With the screen off nothing in JS
 * runs: `screenOff(ms)` moves the clock without firing one timer.
 */
const microphone = () => {
    let started = null;
    let files = 0;
    let done = 0;
    const mic = { log: [], broken: false, splits: {}, on: () => started !== null };
    /** `pieces` as AudioService gives them: `splits` names those of a file. */
    const close = (cutOverSeconds = Infinity) => {
        const uri = `file:///cache/Audio/rec${files}.m4a`;
        const long = Date.now() - started > cutOverSeconds * 1000;
        done += Date.now() - started;
        started = null;
        return { uri, ...(long && mic.splits[`rec${files}.m4a`] ? { pieces: mic.splits[`rec${files}.m4a`] } : {}) };
    };
    const open = () => { files += 1; started = Date.now(); };
    mic.service = {
        requestPermissions: async () => true,
        startRecording: async () => { mic.log.push('start'); done = 0; open(); },
        getRecordedMs: () => (started === null ? 0 : done + Date.now() - started),
        getRecordingStatus: async () => (started === null ? null : { canRecord: !mic.broken }),
        setRecordingMode: never,
        rollSegment: async () => { mic.log.push('roll'); const part = close(9 * 60); open(); return { ...part, restarted: true }; },
        stopRecording: async (cutOverSeconds) => { if (started === null) return null; mic.log.push('stop'); const part = close(cutOverSeconds); return { ...part, duration: Math.round(done / 1000), mimeType: 'audio/m4a' }; },
        cancelRecording: async () => { if (started !== null) { mic.log.push('cancel'); started = null; } },
        concatSegments: async (uris) => { mic.log.push(`join ${uris.length}`); return 'file:///cache/meeting_1.m4a'; },
        onInterruption: never,
        deleteAudioFile: async (uri) => { mic.log.push(`delete ${uri.split('/').pop()}`); },
    };
    return mic;
};

const find = (element, matches) => {
    if (!element || typeof element !== 'object') return null;
    if (Array.isArray(element)) { for (const child of element) { const found = find(child, matches); if (found) return found; } return null; }
    return matches(element) ? element : find(element.children, matches);
};

module.exports = { loader, microphone, find, settle, smallReact, stub };
