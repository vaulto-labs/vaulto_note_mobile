const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../src/drawing/drawingAutosave.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const exportsObject = {};
new Function('exports', compiled)(exportsObject);
const { sameDrawingAutosave } = exportsObject;

// Exercise the same immutable reducer used by the canvas without a native UI.
const modules = new Map();
function loadDrawingModule(name) {
    if (modules.has(name)) return modules.get(name);
    const output = {};
    modules.set(name, output);
    const source = fs.readFileSync(path.join(__dirname, '../src/drawing', `${name}.ts`), 'utf8');
    const code = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    new Function('exports', 'require', code)(output, (relative) => loadDrawingModule(relative.replace(/^\.\//, '')));
    return output;
}
const { drawingReducer, initialDrawingState } = loadDrawingModule('drawingModel');

test('edits at the history limit and undo/redo change the saved content', () => {
    const content = { strokes: Array(100).fill({}), texts: [] };
    const snapshot = { content, pendingText: '', recordings: '[]' };
    assert.equal(sameDrawingAutosave(snapshot, { ...snapshot }), true);
    assert.equal(sameDrawingAutosave(snapshot, { ...snapshot, content: { ...content, strokes: [...content.strokes, {}] } }), false);
    assert.equal(sameDrawingAutosave(snapshot, { ...snapshot, content: { ...content, strokes: [] } }), false);
});

test('typing or finishing a recording changes the snapshot without a history step', () => {
    const snapshot = { content: { strokes: [], texts: [] }, pendingText: '', recordings: '[{"path":"","duration":0}]' };
    assert.equal(sameDrawingAutosave(snapshot, { ...snapshot, pendingText: 'label' }), false);
    assert.equal(sameDrawingAutosave(snapshot, { ...snapshot, recordings: '[{"path":"audio.m4a","duration":2}]' }), false);
});

test('the actual reducer changes content at the history limit and across delete/undo', () => {
    const stroke = { tool: 'ballpoint', color: '#000', size: 2, points: [1, 2, 0.5, 3, 4, 0.5] };
    const snapshot = (state) => ({ content: state.content, pendingText: '', recordings: '[]' });
    let state = initialDrawingState();
    for (let i = 0; i < 100; i++) state = drawingReducer(state, { type: 'addStroke', stroke });
    const saved = snapshot(state);
    state = drawingReducer(state, { type: 'addStroke', stroke });
    assert.equal(state.undo.length, 100);
    assert.equal(sameDrawingAutosave(saved, snapshot(state)), false);
    const beforeDelete = snapshot(state);
    state = drawingReducer(state, { type: 'deleteSelection', selection: { strokes: Array.from({ length: 101 }, (_, i) => i), texts: [] } });
    assert.equal(state.content.strokes.length, 0);
    assert.equal(sameDrawingAutosave(beforeDelete, snapshot(state)), false);
    const empty = snapshot(state);
    state = drawingReducer(state, { type: 'undo' });
    assert.equal(state.content.strokes.length, 101);
    assert.equal(sameDrawingAutosave(empty, snapshot(state)), false);
});
