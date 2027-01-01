// The strip under the first texts: the production FirstTextActions on the small
// React of noteScreenApp.cjs. Host test, NOT an Android/UI test.
process.env.TZ = 'Europe/Berlin';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { settle, smallReact, stub } = require('./noteScreenApp.cjs');

const root = path.resolve(__dirname, '..');
const NOON = Date.parse('2026-12-31T11:00:00Z');

const openStrip = (t, { stored = null, plainText = 'Buy milk, bread and eggs for the weekend, please', reminders = {}, remind } = {}) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOON });
    const { React, mount } = smallReact();
    const app = { alerts: [], reminded: [], cancelled: [], saved: null, reminders, active: null, tasks: 0, instance: null };
    const modules = {
        react: React,
        'react-native': stub({
            Keyboard: { isVisible: () => false, addListener: () => ({ remove() {} }) },
            AppState: { addEventListener: (_type, listener) => { app.active = () => listener('active'); return { remove() { app.active = null; } }; } },
            Platform: { OS: 'android' }, Text: 'Text', View: 'View', TouchableOpacity: 'TouchableOpacity',
        }),
        'react-native-reanimated': { __esModule: true, default: { View: 'Animated.View' } },
        '@react-native-async-storage/async-storage': { __esModule: true, default: { getItem: async () => stored && JSON.stringify(stored), setItem: async (_key, value) => { app.saved = JSON.parse(value); } } },
        '@expo/vector-icons': { MaterialIcons: 'MaterialIcons' },
        'react-i18next': { useTranslation: () => ({ i18n: { language: 'en-GB' }, t: (_key, fallback, values = {}) => fallback.replace(/\{\{(\w+)\}\}/g, (_all, name) => values[name]) }) },
        'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
        '../theme/colors': { colors: {} }, '../theme/ThemeContext': { useTheme: () => ({}) }, '../theme/createStyles': { createStyles: (make) => make() }, './statusPill': {},
        '../services/returnPrompts': { transcriptionSuccesses: async () => 1 },
        '../services/notifications': { getNoteReminderAt: async (noteId) => app.reminders[noteId] ?? null },
        './AppAlert': { appAlert: (title, _message, buttons) => app.alerts.push({ title, buttons }) },
    };
    const load = (file) => {
        const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true }, fileName: file,
        }).outputText;
        const module = { exports: {} };
        const require = (name) => modules[name] ?? load(path.resolve(path.dirname(file), `${name}.ts`));
        vm.runInThisContext(`(function (module, exports, require) {${code}\n})`, { filename: file })(module, module.exports, require);
        return module.exports;
    };
    const { FirstTextActions, endFirstTextActions } = load(path.join(root, 'src/components/FirstTextActions.tsx'));
    app.gotResult = async () => { await endFirstTextActions(); app.instance.update(); await settle(); };
    const props = {
        noteId: 'a', plainText, busy: false, offerActions: true, offerReminder: true, reserveEnd: 0, onFindTasks: () => { app.tasks += 1; }, onImprove() {}, createdAt: new Date(NOON).toISOString(),
        onRemind: remind ?? (async (noteId, title, moment) => {
            app.reminded.push([noteId, title, `${moment.date} ${moment.time}`]);
            return (app.reminders[noteId] = new Date(`${moment.date}T${moment.time}`));
        }),
        onCancelReminder: async (noteId) => { app.cancelled.push(noteId); delete app.reminders[noteId]; },
    };
    app.instance = mount(() => FirstTextActions(props));
    app.set = async (change) => { Object.assign(props, change); app.instance.update(); await settle(); };
    const words = (node) => [node].flat(Infinity).map((item) => (item && typeof item === 'object' ? words(item.children) : typeof item === 'string' ? item : '')).join('');
    const buttons = (node) => [node].flat(Infinity).flatMap((item) => (!item || typeof item !== 'object' ? []
        : item.type === 'TouchableOpacity' ? [{ label: words(item.children) || '×', press: item.props.onPress }] : buttons(item.children)));
    app.buttons = () => buttons(app.instance.output).map(({ label }) => label);
    app.text = () => words(app.instance.output);
    app.press = async (label) => { buttons(app.instance.output).find((button) => button.label === label).press(); await settle(); };
    t.after(() => app.instance.unmount());
    return app;
};

test('one tap: tomorrow at 10:00, said with Undo; the AI actions stay', async (t) => {
    const app = openStrip(t);
    await settle();
    assert.deepEqual(app.buttons(), ['Remind me tomorrow', 'Find tasks', 'Improve text', '×']);
    await app.press('Remind me tomorrow');
    assert.deepEqual(app.reminded, [['a', 'Buy milk, bread and eggs for the weekend, please', '2027-01-01 10:00']]);
    assert.match(app.text(), /Reminder set for tomorrow, 10:00/);
    assert.deepEqual(app.buttons(), ['Undo', 'Find tasks', 'Improve text', '×']);
    await app.press('Undo');
    assert.deepEqual(app.cancelled, ['a']);
    assert.deepEqual(app.buttons(), ['Remind me tomorrow', 'Find tasks', 'Improve text', '×']);
});

test('the time the text names is on the button; several are asked about', async (t) => {
    const app = openStrip(t, { plainText: 'Dentist tomorrow at 3 pm' });
    await settle();
    // Too short for the AI actions: × stays beside the reminder.
    assert.deepEqual(app.buttons(), ['Remind me tomorrow, 15:00', '×']);
    await app.set({ plainText: 'Call the bank on Monday at 9 am. Dentist on Monday at 3 pm.' });
    assert.equal(app.buttons()[0], 'Remind me');
    await app.press('Remind me');
    assert.equal(app.reminded.length, 0);
    const [{ title, buttons }] = app.alerts;
    assert.equal(title, 'When should we remind you?');
    assert.deepEqual(buttons.map(({ text }) => text).slice(0, 2), ['Cancel', 'Tomorrow, 10:00']);
    assert.equal(buttons.length, 4);
    buttons[3].onPress();
    await settle();
    assert.equal(app.reminded[0][2], '2027-01-04 09:00');
});

test('no AI yet, or a list: the reminder alone; a protected note: no reminder', async (t) => {
    const app = openStrip(t);
    await app.set({ offerActions: false });
    assert.deepEqual(app.buttons(), ['Remind me tomorrow', '×']);
    assert.deepEqual(app.saved, { noteIds: [], done: false, remind: { noteIds: ['a'], done: false } });
    await app.set({ offerActions: true, offerReminder: false });
    assert.deepEqual(app.buttons(), ['Find tasks', 'Improve text', '×']);
});

test('a reminder said by voice stands in the text already: no second one is offered', async (t) => {
    const app = openStrip(t, { plainText: 'Call the dentist — Fri, Jan 1, 10:00' });
    await settle();
    assert.equal(app.instance.output, null);
    await app.set({ noteId: 'b', plainText: 'Buy milk, bread and eggs' });
    assert.deepEqual(app.buttons(), ['Remind me tomorrow', '×']);
    assert.deepEqual(app.saved.remind.noteIds, ['b']);
});

test('a second tap while the notification questions are up does nothing; refused, the button is back', async (t) => {
    let asked = 0;
    let answer;
    const app = openStrip(t, { remind: () => { asked += 1; return new Promise((resolve) => { answer = resolve; }); } });
    await settle();
    await app.press('Remind me tomorrow');
    await app.press('Remind me tomorrow');
    assert.equal(asked, 1);
    answer(null);
    await settle();
    assert.equal(app.buttons()[0], 'Remind me tomorrow');
    await app.press('Remind me tomorrow');
    assert.equal(asked, 2);
});

test('left open past midnight, a tap first shows what the button means now', async (t) => {
    const app = openStrip(t, { plainText: 'Dentist tomorrow at 3 pm' });
    await settle();
    t.mock.timers.setTime(NOON + 24 * 3600_000);
    await app.press('Remind me tomorrow, 15:00');
    assert.deepEqual(app.reminded, []);
    assert.equal(app.buttons()[0], 'Remind me tomorrow');
    await app.press('Remind me tomorrow');
    assert.equal(app.reminded[0][2], '2027-01-02 10:00');
});

test('the result of "Find tasks" leaves the reminder, × takes both away for good', async (t) => {
    const app = openStrip(t);
    await settle();
    await app.press('Find tasks');
    assert.equal(app.tasks, 1);
    assert.deepEqual(app.buttons(), ['Remind me tomorrow', 'Find tasks', 'Improve text', '×'], 'a tap without a result ends nothing');
    await app.gotResult();
    assert.deepEqual(app.buttons(), ['Remind me tomorrow', '×']);
    await app.press('×');
    assert.equal(app.instance.output, null);
    assert.deepEqual(app.saved, { noteIds: ['a'], done: true, remind: { noteIds: ['a'], done: true } });
    await app.set({ noteId: 'b' });
    assert.equal(app.instance.output, null);
});

test('after the offer is over a reminder still waiting can be taken back in its note', async (t) => {
    const over = { noteIds: ['a'], done: true, remind: { noteIds: ['a'], done: true } };
    const app = openStrip(t, { stored: over, reminders: { a: new Date('2027-01-04T10:00') } });
    await settle();
    assert.deepEqual(app.buttons(), ['Undo', '×']);
    await app.press('Undo');
    assert.deepEqual(app.cancelled, ['a']);
    assert.equal(app.instance.output, null);
});

test('nothing while the note is busy (typing, transcribing, protected)', async (t) => {
    const app = openStrip(t);
    await app.set({ busy: true });
    assert.equal(app.instance.output, null);
    await app.set({ busy: false });
    assert.equal(app.buttons()[0], 'Remind me tomorrow');
});
