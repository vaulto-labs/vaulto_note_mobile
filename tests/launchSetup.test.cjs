// What must run first at launch does run first. Metro inlines requires
// (metro.config.js); a bare import stays eager only if its file imports nothing by
// name from the same module, otherwise the two are folded into one inlined require.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const importsOf = (source) => [...source.matchAll(/^import\s+(?:([^'";]+?)\s+from\s+)?['"]([^'"]+)['"]/gm)]
    .map(([, names, from]) => ({ named: !!names, from }));

test('App.tsx loads launchSetup before anything else, and only bare', () => {
    const imports = importsOf(read('App.tsx'));
    assert.deepEqual(imports[0], { named: false, from: './src/launchSetup' });
    assert.equal(imports.filter((entry) => entry.from === './src/launchSetup').length, 1);
    // Any other bare import here would again look eager next to a named one.
    assert.deepEqual(imports.filter((entry) => !entry.named).map((entry) => entry.from), ['./src/launchSetup']);
});

test('launchSetup has bare imports only: the clock, the native setup, then the launch reads', () => {
    const imports = importsOf(read('src/launchSetup.ts'));
    assert.deepEqual(imports.filter((entry) => entry.named), []);
    assert.deepEqual(imports.map((entry) => entry.from), [
        './utils/startupTrace',
        'react-native-gesture-handler',
        'react-native-reanimated',
        './i18n',
        './theme/ThemeContext',
        './utils/launchPrefs',
        './utils/screenReader',
    ]);
});

test('launch upkeep that nobody sees waits for the first screen', () => {
    const notes = read('src/hooks/useNotes.ts');
    assert.match(notes, /afterFirstScreen\(\(\) => \{\s*void reconcileReminders\(/);
    const nudges = read('src/services/dailyNudges.ts');
    assert.match(nudges, /useEffect\(\(\) => afterFirstScreen\(\(\) => \{\s*void serial\(scheduleRecapForToday\)/);
});
