/** src/utils/spokenRequest.ts with everything it imports, straight from the sources (no .test-build). */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const SRC = path.resolve(__dirname, '../src');
const STUBS = {
    'react-native': { Platform: { OS: 'android' }, StyleSheet: { create: (styles) => styles }, Text: 'Text', View: 'View' },
    react: { createElement: (...args) => ({ args }) },
};

/** `stubs`: more modules by the name they are imported by. */
const loadUtils = (stubs = {}) => {
    const loaded = new Map();
    const loadFrom = (folder) => (name) => {
        if (stubs[name] ?? STUBS[name]) return stubs[name] ?? STUBS[name];
        if (!name.startsWith('.')) return require(name);
        const file = ['.ts', '.tsx', '/index.ts'].map((ending) => path.resolve(folder, name) + ending).find((candidate) => fs.existsSync(candidate));
        if (!file) throw new Error(`No source for ${name} in ${folder}`);
        if (loaded.has(file)) return loaded.get(file);
        const exports = {};
        loaded.set(file, exports);
        const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true },
        }).outputText;
        vm.runInThisContext(`(function (exports, require, module) {${code}\n})`, { filename: file })(exports, loadFrom(path.dirname(file)), { exports });
        return exports;
    };
    return (name) => loadFrom(SRC)(`./${name}`);
};

/** `loadUtils()('utils/name')`: modules asked of one loader share what they import. */

exports.loadSpokenRequest = () => loadUtils()('utils/spokenRequest');
exports.loadUtils = loadUtils;
