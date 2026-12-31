// For tests/newNoteEditor.test.cjs: the production RichTextEditor component on a
// small React (hooks only) with a page that is a real ProseMirror document
// behind a queue, as slow as the test wants. Time is node:test's mock clock.
// Host tests, NOT Android/UI tests.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');
const { Schema } = require('prosemirror-model');
const { EditorState } = require('prosemirror-state');
const { splitBlock, liftEmptyBlock, chainCommands, joinBackward, lift, selectNodeBackward } = require('prosemirror-commands');
const { liftListItem, splitListItem } = require('prosemirror-schema-list');
const { inputRulesPlugin, textblockTypeInputRule, wrappingInputRule } = require('@tiptap/core');

const root = path.resolve(__dirname, '..');
const sources = new Map();
const compiled = (file) => {
    if (!sources.has(file)) {
        sources.set(file, ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            fileName: file,
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText);
    }
    return sources.get(file);
};

const schema = new Schema({
    nodes: {
        doc: { content: 'block+' },
        paragraph: { group: 'block', content: 'text*' },
        heading: { group: 'block', content: 'text*', attrs: { level: {} } },
        blockquote: { group: 'block', content: 'block+' },
        bulletList: { group: 'block', content: 'listItem+' },
        orderedList: { group: 'block', content: 'listItem+' },
        taskList: { group: 'block', content: 'taskItem+' },
        listItem: { content: 'paragraph block*' },
        taskItem: { content: 'paragraph block*', attrs: { checked: { default: false } } },
        image: { group: 'block', atom: true, attrs: { src: {} } },
        text: {},
    },
});
const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const typeOf = (tag, attrs) => {
    if (/^h\d$/.test(tag)) return ['heading', { level: Number(tag[1]) }];
    if (tag === 'ul') return [attrs.includes('taskList') ? 'taskList' : 'bulletList'];
    if (tag === 'li') return attrs.includes('taskItem') ? ['taskItem', { checked: attrs.includes('data-checked="true"') }] : ['listItem'];
    return [{ p: 'paragraph', ol: 'orderedList', blockquote: 'blockquote' }[tag]];
};
/** As a browser parses it: spaces at the ends of a line go, a run of them is one. */
const parse = (html) => {
    const open = [{ blocks: [] }];
    for (const [, end, tag, attrs, text] of html.matchAll(/<(\/?)([a-z]+\d?)\b([^>]*)>|([^<]+)/g)) {
        const inside = open.at(-1);
        if (text !== undefined) { inside.text = (inside.text ?? '') + text; continue; }
        if (tag === 'img') { inside.blocks.push(schema.nodes.image.create({ src: unescape(/\bsrc="([^"]*)"/.exec(attrs)[1]) })); continue; }
        const [name, nodeAttrs] = typeOf(tag, attrs);
        if (!name) continue;
        if (!end) { open.push({ blocks: [], name, nodeAttrs }); continue; }
        open.pop();
        const type = schema.nodes[inside.name];
        const words = unescape(inside.text ?? '').replace(/ +/g, ' ').trim();
        open.at(-1).blocks.push(type.create(inside.nodeAttrs, type.isTextblock ? (words ? schema.text(words) : null) : inside.blocks));
    }
    const { blocks } = open[0];
    return schema.nodes.doc.create(null, blocks.length ? blocks : [schema.nodes.paragraph.create()]);
};
const TAGS = { bulletList: 'ul', orderedList: 'ol', listItem: 'li', blockquote: 'blockquote' };
const serialize = (doc) => {
    let html = '';
    doc.forEach((node) => {
        const { name } = node.type;
        if (TAGS[name]) html += `<${TAGS[name]}>${serialize(node)}</${TAGS[name]}>`;
        else if (name === 'taskList') html += `<ul data-type="taskList">${serialize(node)}</ul>`;
        else if (name === 'taskItem') html += `<li data-checked="${node.attrs.checked}" data-type="taskItem"><div>${serialize(node)}</div></li>`;
        else if (name === 'image') html += `<img src="${node.attrs.src}">`;
        else { const tag = name === 'heading' ? `h${node.attrs.level}` : 'p'; html += `<${tag}>${escape(node.textContent)}</${tag}>`; }
    });
    return html;
};
/** A text as a person sees it: "☐ milk|☐ eggs|after". */
const linesOf = (doc) => {
    const lines = [];
    const walk = (node, mark) => node.forEach((child, _offset, index) => {
        const { name } = child.type;
        if (child.isTextblock) lines.push((name === 'heading' ? `${'#'.repeat(child.attrs.level)} ` : index === 0 || node.type.name === 'blockquote' ? mark : '') + child.textContent);
        else if (name === 'image') lines.push('[image]');
        else walk(child, { bulletList: '• ', orderedList: `${index + 1}. `, taskList: '☐ ', blockquote: '> ' }[node.type.name] ?? { blockquote: '> ' }[name] ?? '');
    });
    walk(doc, '');
    return lines.join('|');
};
const enter = chainCommands(splitListItem(schema.nodes.listItem), splitListItem(schema.nodes.taskItem), liftEmptyBlock, splitBlock);
const backspace = chainCommands(joinBackward, selectNodeBackward);

const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

/**
 * `lag`: ms the page takes for each command, a number or a function of the clock.
 * `saves`: the screen saves by itself 0.5 s after a report, as NoteEditScreen does
 * (flushVisualEditorContent): it asks the editor, waits 0.9 s, then takes the text
 * the editor last had, and keeps what it got as its own state.
 * `lateKeys`: how many keys still reach the field after focus moved to the page.
 */
const openNewNote = async (t, { lag = 5, props = {}, saves = false, lateKeys = 0, os = 'android' } = {}) => {
    let scheme = 'light';
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
    const start = Date.now();
    const clock = () => Date.now() - start;

    // ---- React: hooks of one component.
    const hooks = [];
    let cursor = 0;
    let dirty = false;
    let mounted = true;
    let effects = [];
    const same = (a, b) => !!a && !!b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
    const slot = (make) => { const index = cursor; cursor += 1; if (!(index in hooks)) hooks[index] = make(); return hooks[index]; };
    const useState = (initial) => {
        const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
        state.set ??= (next) => {
            const value = typeof next === 'function' ? next(state.value) : next;
            if (!Object.is(value, state.value)) { state.value = value; rerender(); }
        };
        return [state.value, state.set];
    };
    const useMemo = (make, deps) => {
        const memo = slot(() => ({}));
        if (!same(memo.deps, deps)) { memo.value = make(); memo.deps = deps; }
        return memo.value;
    };
    const useEffect = (run, deps) => {
        const effect = slot(() => ({}));
        if (deps && same(effect.deps, deps)) return;
        effect.deps = deps;
        effects.push(() => { effect.clean?.(); effect.clean = run() || undefined; });
    };
    const React = {
        createElement: (type, elementProps, ...children) => ({ type, props: elementProps ?? {}, children }),
        forwardRef: (render) => render,
        memo: (component) => component,
        useState,
        useRef: (current) => slot(() => ({ current })),
        useMemo,
        useCallback: (fn, deps) => useMemo(() => fn, deps),
        useEffect,
        useImperativeHandle: (ref, make) => { ref.current = make(); },
    };

    // ---- React Native: which field has the focus.
    let focusedField = null;
    const title = { name: 'title' };
    const primer = {
        name: 'primer',
        isFocused: () => focusedField === primer,
        focus: () => app.focus(primer),
        blur: () => app.focus(null),
        setSelection: (from, to) => { primer.selection = { start: from, end: to }; field()?.props.onSelectionChange?.({ nativeEvent: { selection: primer.selection } }); },
        text: '',
    };

    // ---- The page.
    const bridge = {};
    let extensions = [];
    let editorState = {};
    let refresh = [];
    const send = (type, payload) => {
        const message = { type, payload };
        extensions.forEach((extension) => extension.onEditorMessage?.(message, bridge));
    };
    const newPage = () => {
        const editor = { extensionManager: { commands: {} } };
        // Tiptap's own rules.
        const rules = inputRulesPlugin({ editor, rules: [
            wrappingInputRule({ find: /^\s*([-+*])\s$/, type: schema.nodes.bulletList }),
            wrappingInputRule({ find: /^(\d+)\.\s$/, type: schema.nodes.orderedList }),
            wrappingInputRule({ find: /^\s*(\[([( |x])?\])\s$/, type: schema.nodes.taskItem }),
            wrappingInputRule({ find: /^\s*>\s$/, type: schema.nodes.blockquote }),
            textblockTypeInputRule({ find: /^(#{1,6})\s$/, type: schema.nodes.heading, getAttributes: (match) => ({ level: match[1].length }) }),
        ] });
        let state = EditorState.create({ doc: parse(bridge.initialContent), plugins: [rules] });
        let focused = false;
        const page = { ready: false, alive: true, free: 0, scripts: 0 };
        const report = () => {
            editorState = { ...editorState, isReady: true, isFocused: focused && page.androidFocus === true };
            refresh.forEach((run) => run());
        };
        const view = {
            get state() { return state; },
            dispatch: (tr) => {
                state = state.apply(tr);
                if (tr.docChanged) send(EDITOR_SNAPSHOT_MESSAGE_TYPE, serialize(state.doc));
                report();
            },
            focus: () => { focused = true; report(); },
            hasFocus: () => focused,
            someProp: (name, run) => run(rules.props[name].bind(rules)),
        };
        Object.assign(editor, { view, commands: {
            enter: () => enter(state, view.dispatch),
            liftListItem: (name) => liftListItem(schema.nodes[name])(state, view.dispatch),
            lift: () => lift(state, view.dispatch),
        } });
        const window = { ReactNativeWebView: { postMessage: (data) => { const { type, payload } = JSON.parse(data); send(type, payload); } } };
        const document = { querySelector: () => ({ editor }) };
        /** Commands wait for each other; a page that is not up yet hears nothing. */
        const queue = (run) => {
            if (!page.ready || !page.alive) return;
            const cost = typeof lag === 'function' ? lag(clock()) : lag;
            page.free = Math.max(page.free, clock()) + cost;
            setTimeout(() => { if (page.alive) run(); }, page.free - clock());
        };
        Object.assign(page, {
            view,
            html: () => serialize(state.doc),
            lines: () => linesOf(state.doc),
            text: () => state.doc.textBetween(0, state.doc.content.size, '\n', '#'),
            // The primer's scripts and the caret's; styles and listeners have no DOM here.
            js: (code) => {
                if (!/vaulto-primer-handover|Repeating a primer edit|A primer shortcut|Placing the caret/.test(code)) return;
                page.scripts += 1;
                queue(() => new Function('window', 'document', 'console', code)(window, document, quiet));
            },
            queue,
            load: (html) => view.dispatch(state.tr.replaceWith(0, state.doc.content.size, parse(html).content)),
            // The keyboard: ahead of the commands waiting, as Chromium does.
            key: (key) => {
                if (!focused) return;
                if (key === '\n') { enter(state, view.dispatch); return; }
                if (key === '\b') {
                    if (state.selection.$head.parentOffset > 0) view.dispatch(state.tr.delete(state.selection.head - 1, state.selection.head));
                    else backspace(state, view.dispatch, { endOfTextblock: () => true });
                    return;
                }
                const { from, to } = state.selection;
                if (!view.someProp('handleTextInput', (type) => type(view, from, to, key))) view.dispatch(state.tr.insertText(key));
            },
            // The WebView reads its initial content when the page starts, not when it is
            // mounted (react-native-webview, onPageStarted).
            start: () => {
                page.started = true;
                state = EditorState.create({ doc: parse(bridge.initialContent), plugins: [rules] });
            },
            becomeReady: () => {
                if (!page.started) page.start();
                page.ready = true; page.free = clock(); send('editor-ready');
                report();
            },
        });
        return page;
    };
    Object.assign(bridge, {
        webviewRef: { current: { requestFocus: () => { app.page.androidFocus = true; app.focus('page'); } } },
        injectJS: (code) => app.page.js(code),
        injectCSS: (css, tag) => { app.css[tag] = css; }, setPlaceholder() {}, updateScrollThresholdAndMargin() {}, focus() {}, blur() {},
        setContent: (html) => app.page.queue(() => app.page.load(html)),
        getHTML: () => new Promise((resolve) => { app.page.queue(() => resolve(app.page.html())); }),
        getText: () => new Promise((resolve) => { app.page.queue(() => resolve(app.page.text())); }),
        toggleBold: () => app.page.queue(() => { app.commands.push({ command: 'bold', text: app.page.text() }); }),
    });
    const tentap = {
        BridgeExtension: class { constructor(config) { Object.assign(this, config); } },
        PlaceholderBridge: { name: 'placeholder', configureExtension: () => ({}) },
        TaskListBridge: { name: 'taskList', configureCSS: () => ({}) },
        TenTapStartKit: [],
        RichText: 'RichText',
        editorHtml: '<html><head><script type="module">editor()</script></head></html>',
        useEditorBridge: (options) => { bridge.initialContent = options.initialContent; extensions = options.bridgeExtensions; app.pageOptions = options; return Object.create(bridge); },
        useBridgeState: () => { const [value, set] = useState({}); useEffect(() => { refresh.push(() => set(editorState)); }, []); return value; },
        // As tentap's: the page is asked `debounceInterval` after its last change.
        useEditorContent: (editor, { type, debounceInterval }) => {
            const [value, set] = useState();
            useEffect(() => {
                let timer = null;
                refresh.push(() => {
                    clearTimeout(timer);
                    timer = setTimeout(async () => set(await (type === 'html' ? editor.getHTML() : editor.getText())), debounceInterval);
                });
            }, []);
            return value;
        },
    };

    const overrides = {
        react: React,
        'react-native': {
            AppState: { currentState: 'active' },
            Keyboard: { addListener: () => ({ remove() {} }) },
            Platform: { OS: os }, NativeModules: {},
            TextInput: Object.assign(function TextInput() {}, { State: { currentlyFocusedInput: () => (focusedField === 'page' ? null : focusedField) } }),
            KeyboardAvoidingView: 'KeyboardAvoidingView', Pressable: 'Pressable', Text: 'Text', View: 'View',
        },
        'react-i18next': { useTranslation: () => ({ t: (key, fallback) => fallback ?? key }) },
        '@10play/tentap-editor': tentap,
    };
    const colors = new Proxy({}, { get: () => (scheme === 'dark' ? '#eeeeee' : '#000000') });
    overrides[path.join(root, 'src/theme/ThemeContext')] = { useTheme: () => ({ scheme }) };
    overrides[path.join(root, 'src/components/EditorPageIos')] = { EditorPageIos: 'RichText' };
    overrides[path.join(root, 'src/theme/colors')] = { colors, isDarkScheme: () => scheme === 'dark', onColorSchemeChange: () => () => {} };
    overrides[path.join(root, 'src/theme/createStyles')] = { createStyles: (make) => make() };
    overrides[path.join(root, 'src/components/MarkdownToolbar')] = { MarkdownToolbar: 'MarkdownToolbar' };
    const cache = new Map();
    const quiet = { ...console, log() {}, warn: (...args) => app.warnings.push(args.join(' ')) };
    const load = (file) => {
        if (cache.has(file)) return cache.get(file).exports;
        const module = { exports: {} };
        cache.set(file, module);
        const nodeRequire = createRequire(file);
        const localRequire = (request) => {
            if (request in overrides) return overrides[request];
            if (!request.startsWith('.')) return nodeRequire(request);
            const target = path.resolve(path.dirname(file), request);
            if (target in overrides) return overrides[target];
            const found = ['.ts', '.tsx', '.js', '/index.ts'].map((end) => target + end).find((name) => fs.existsSync(name));
            return load(found ?? target);
        };
        vm.runInThisContext(`(function (exports, require, module, __DEV__, console) {${compiled(file)}\n})`, { filename: file })(module.exports, localRequire, module, false, quiet);
        return module.exports;
    };

    const ref = { current: null };
    const app = {
        /** The page's own commands, and what it was started with (a new object at every render, as tentap's). */
        bridge, pageOptions: null,
        ref, primer, title, warnings: [], commands: [], css: {},
        /** The system's theme changes (at sunset). */
        setTheme: async (next) => { scheme = next; rerender(); await settle(); },
        /** What the screen was told, in order; the last one is what it saves. */
        reports: [], focusEvents: [],
        page: null,
        saved: () => app.reports.at(-1),
        /** What the screen wrote into the note, and how often it did not wait for the page. */
        written: null, unanswered: 0,
        writtenLines: () => linesOf(parse(app.written ?? '')),
    };
    let saveTimer = null;
    const save = async () => {
        const timeout = ref.current.holdsPrimerText() ? 1900 : 900;
        let html = await Promise.race([ref.current.flushPendingChanges(), new Promise((resolve) => { setTimeout(() => resolve(null), timeout); })]);
        if (!mounted) return;
        if (html === null) { app.unanswered += 1; html = ref.current.latestReportedContent(); }
        app.written = html;
        editorProps.initialContent = html;
        rerender();
    };
    const editorProps = {
        initialContent: '',
        reparseTrigger: 0,
        autoFocus: true,
        placeholder: 'Start typing...',
        ...props,
        onChange: (html) => {
            app.reports.push(html);
            editorProps.initialContent = html;
            rerender();
            if (saves) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 500); }
        },
        onFocus: () => app.focusEvents.push('focus'),
        onBlur: () => app.focusEvents.push('blur'),
    };
    const { EDITOR_SNAPSHOT_MESSAGE_TYPE } = load(path.join(root, 'src/components/editorSnapshot.ts'));
    const { RichTextEditor } = load(path.join(root, 'src/components/RichTextEditor.tsx'));
    let tree = null;
    let pageKey = null;
    const find = (element, type) => {
        if (!element || typeof element !== 'object') return null;
        if (Array.isArray(element)) return element.map((child) => find(child, type)).find(Boolean) ?? null;
        return element.type === type ? element : find(element.children, type);
    };
    const field = () => find(tree, overrides['react-native'].TextInput);
    const render = () => {
        dirty = false;
        cursor = 0;
        effects = [];
        tree = RichTextEditor(editorProps, ref);
        const input = field();
        if (input) input.props.ref.current = primer;
        else if (focusedField === primer) focusedField = null;
        // UIKit: a field inside a view that takes no touches loses the keyboard.
        const inside = (element, out) => {
            if (!element || typeof element !== 'object') return false;
            if (Array.isArray(element)) return element.some((child) => inside(child, out));
            if (element === input) return out;
            return inside(element.children, out || element.props?.pointerEvents === 'none');
        };
        if (os === 'ios' && input && focusedField === primer && inside(tree, false)) app.focus(null);
        // On iOS the page starts after the keyboard is there.
        const key = find(tree, 'RichText')?.props.key;
        if (key && key !== pageKey) { pageKey = key; editorState = { ...editorState }; app.page = newPage(); }
        effects.forEach((run) => run());
    };
    function rerender() {
        if (dirty) return;
        dirty = true;
        queueMicrotask(() => { if (mounted) render(); });
    }

    Object.assign(app, {
        run: async (ms) => { for (let i = 0; i < ms; i += 10) { t.mock.timers.tick(10); await settle(); } },
        focus: (next) => {
            const before = focusedField;
            if (before === next) return;
            focusedField = next;
            if (before === primer && !(next === 'page' && lateKeys > 0)) field()?.props.onBlur?.();
            if (next === primer) field()?.props.onFocus?.();
        },
        focused: () => focusedField,
        primerShown: () => !!field(),
        /** Keys from the keyboard (\b: backspace), `gap` ms apart, to whatever has the focus. */
        type: async (text, gap = 40) => {
            for (const key of text) {
                const late = focusedField === 'page' && lateKeys > 0 && !!field();
                if (focusedField === primer || late) {
                    const { start: from, end: to } = primer.selection ?? { start: primer.text.length, end: primer.text.length };
                    const typed = key === '\b' ? '' : key;
                    const start = key === '\b' && from === to ? Math.max(0, from - 1) : from;
                    primer.text = primer.text.slice(0, start) + typed + primer.text.slice(to);
                    primer.selection = { start: start + typed.length, end: start + typed.length };
                    field().props.onChangeText(primer.text);
                    field()?.props.onSelectionChange?.({ nativeEvent: { selection: primer.selection } });
                    if (late) {
                        lateKeys -= 1;
                        if (lateKeys === 0) field()?.props.onBlur?.();
                    }
                } else if (focusedField === 'page') app.page.key(key);
                await app.run(gap);
            }
        },
        setPrimer: async (text) => { primer.text = text; primer.selection = { start: text.length, end: text.length }; field().props.onChangeText(text); await settle(); },
        ready: async () => { app.page.becomeReady(); await settle(); },
        /** The document of the page finished loading (react-native-webview onLoadEnd). */
        loaded: async () => { find(tree, 'RichText').props.onLoadEnd?.(); await settle(); },
        killPage: async () => { app.page.alive = false; find(tree, 'RichText').props.onRenderProcessGone({}); await settle(); },
        /** The screen loads a text, as syncVisibleContent does. */
        load: async (html) => { editorProps.initialContent = html; ref.current.setContent(html); rerender(); await settle(); },
        unmount: () => { mounted = false; hooks.forEach((hook) => hook.clean?.()); },
    });
    render();
    app.focus(primer);
    await settle();
    return app;
};

module.exports = { openNewNote, settle };
