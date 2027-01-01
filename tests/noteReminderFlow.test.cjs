// The reminder set from under a note's text, through the production
// services/notifications.ts with a pretend phone: which windows come up, what
// the notification shows, cancelling, protection, another time zone. Host test.
process.env.TZ = 'Europe/Berlin';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

const phone = ({ apiLevel = 34, permission = { granted: false, canAskAgain: true }, exact = false, system = true, explain = true } = {}) => {
    const stored = new Map();
    const app = { windows: [], scheduled: new Map(), permission, exact, stored, nextId: 1, foreground: null, dialogs: 0 };
    const appAlert = (title, _message, buttons) => {
        app.windows.push(title);
        if (title === 'Allow notifications?') buttons.find((button) => (button.style === 'cancel') !== explain).onPress();
    };
    const modules = {
        react: { useEffect: (run) => { run(); } },
        'react-native': {
            Platform: { OS: 'android', Version: apiLevel },
            AppState: { addEventListener: (_type, listener) => { app.foreground = () => listener('active'); return { remove() {} }; } },
        },
        'expo-notifications': {
            setNotificationHandler() {}, AndroidImportance: {}, SchedulableTriggerInputTypes: { DATE: 'date' },
            setNotificationChannelAsync: async () => {},
            getPermissionsAsync: async () => app.permission,
            requestPermissionsAsync: async () => { app.dialogs += 1; app.permission = { granted: system, canAskAgain: true }; return app.permission; },
            scheduleNotificationAsync: async (request) => {
                const id = request.identifier ?? `n${app.nextId++}`;
                app.scheduled.set(id, request);
                return id;
            },
            cancelScheduledNotificationAsync: async (id) => { app.scheduled.delete(id); },
            getAllScheduledNotificationsAsync: async () => [...app.scheduled].map(([identifier, request]) => ({ identifier, content: request.content })),
            getLastNotificationResponseAsync: async () => null,
            addNotificationResponseReceivedListener: () => ({ remove() {} }),
        },
        '@react-native-async-storage/async-storage': { __esModule: true, default: {
            getItem: async (key) => stored.get(key) ?? null, setItem: async (key, value) => { stored.set(key, value); }, multiSet: async (pairs) => { pairs.forEach(([key, value]) => stored.set(key, value)); }, removeItem: async (key) => { stored.delete(key); },
        } },
        i18next: { __esModule: true, default: { language: 'en', t: (_key, fallback) => fallback } },
        '../navigation/deepLinks': { handleDeepLink() {} },
        '../components/AppAlert': { appAlert },
        '../../modules/exact-alarm': { canScheduleExactAlarms: () => app.exact, openExactAlarmSettings: () => true },
    };
    const load = (file) => {
        const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        }).outputText;
        const module = { exports: {} };
        const require = (name) => modules[name] ?? load(path.resolve(path.dirname(file), `${name}.ts`));
        vm.runInThisContext(`(function (module, exports, require) {${code}\n})`, { filename: file })(module, module.exports, require);
        return module.exports;
    };
    app.service = load(path.join(root, 'src/services/notifications.ts'));
    app.remind = (over = {}) => app.service.scheduleTaskReminder({
        title: 'Call the dentist', taskTitle: 'Call the dentist', wholeNote: true, date: '2099-01-01', time: '10:00', noteId: 'note1', userId: 'u1', ...over,
    });
    app.shown = () => [...app.scheduled.values()].map((request) => request.content.title);
    return app;
};
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const EXACT = 'Ring exactly on time?';

test('Android 14: the first reminder explains and asks once; exact time is offered with the next one', async () => {
    const app = phone();
    const result = await app.remind();
    await settle();
    assert.equal(result.at.getHours(), 10);
    assert.deepEqual(app.windows, ['Allow notifications?']);
    assert.equal(app.dialogs, 1);
    const [request] = app.scheduled.values();
    assert.equal(request.content.data.url, 'vaultonote://note/note1');
    assert.equal(request.content.title, 'Call the dentist');
    await app.remind({ noteId: 'note2' });
    await settle();
    assert.deepEqual(app.windows, ['Allow notifications?', EXACT]);
});

test('exact time allowed later: the reminder set without asking becomes exact too', async () => {
    const app = phone();
    await app.remind();
    await settle();
    app.service.useNotificationRouting();
    await settle();
    let again = 0;
    const [id] = app.scheduled.keys();
    app.scheduled.set = function (key, value) { again += 1; return Map.prototype.set.call(this, key, value); };
    app.exact = true;
    app.foreground();
    await settle();
    assert.equal(again, 1);
    assert.deepEqual([...app.scheduled.keys()], [id]);
});

test('"Not now", or a refusal in the system dialog: nothing is set and no other window follows', async () => {
    for (const options of [{ explain: false }, { system: false }]) {
        const app = phone(options);
        assert.deepEqual(await app.remind(), { error: 'declined' });
        await settle();
        assert.deepEqual(app.windows, ['Allow notifications?']);
        assert.equal(app.scheduled.size, 0);
        assert.equal(await app.service.getNoteReminderAt('note1'), null);
    }
});

test('notifications blocked for good: the caller is told, to point at Settings', async () => {
    const app = phone({ permission: { granted: false, canAskAgain: false } });
    assert.deepEqual(await app.remind(), { error: 'permission' });
    assert.equal(app.dialogs, 0);
    assert.deepEqual(app.windows, []);
});

test('set twice, the note still has one reminder; Undo takes it away and leaves its tasks alone', async () => {
    const app = phone({ permission: { granted: true }, exact: true });
    await app.remind();
    await app.remind({ time: '17:00', title: 'Call the dentist (edited)', taskTitle: 'Call the dentist (edited)' });
    // A task of the same words is another reminder.
    await app.remind({ wholeNote: false });
    assert.deepEqual(app.shown(), ['Call the dentist (edited)', 'Call the dentist']);
    assert.equal((await app.service.getNoteReminderAt('note1')).getHours(), 17);
    assert.equal(await app.service.cancelTaskReminder('note1', null), true);
    assert.deepEqual(app.shown(), ['Call the dentist']);
    assert.deepEqual(await app.service.getNoteReminderTitles('note1'), ['Call the dentist']);
    assert.equal(await app.service.getNoteReminderAt('note1'), null);
    assert.equal(await app.service.cancelTaskReminder('note1', null), false);
});

test('a time that has passed is not set', async () => {
    const app = phone({ permission: { granted: true }, exact: true });
    assert.deepEqual(await app.remind({ date: '2020-01-01' }), { error: 'past' });
});

test('the note protected later: its words leave the notification, the reminder stays', async () => {
    const app = phone({ permission: { granted: true }, exact: true });
    await app.remind();
    await app.service.reconcileReminders('u1', () => ({ kind: 'readable', texts: ['Call the dentist'], hidden: true }));
    assert.deepEqual(app.shown(), ['Reminder from a protected note']);
    const [request] = app.scheduled.values();
    assert.equal(request.content.data.url, 'vaultonote://note/note1');
    assert.equal(request.trigger.date.getHours(), 10);
    assert.ok(await app.service.getNoteReminderAt('note1'));
});

test('its lines do not matter; the note deleted: no notification; restored: it rings again', async () => {
    const app = phone({ permission: { granted: true }, exact: true });
    await app.remind();
    const ticked = { kind: 'readable', texts: ['- [x] Call the dentist'] };
    await app.service.reconcileReminders('u1', () => ticked);
    assert.deepEqual(app.shown(), ['Call the dentist']);
    await app.service.reconcileReminders('u1', () => ({ kind: 'deleted' }));
    assert.equal(app.scheduled.size, 0);
    assert.equal(await app.service.getNoteReminderAt('note1'), null);
    await app.service.restoreNoteReminders('u1', 'note1', 'note2', ticked);
    assert.deepEqual(app.shown(), ['Call the dentist']);
    assert.equal([...app.scheduled.values()][0].content.data.url, 'vaultonote://note/note2');
    assert.equal((await app.service.getNoteReminderAt('note2')).getHours(), 10);
});

test('after a flight 10:00 is 10:00 there, once the notes are looked at; already past there, it keeps its moment', async () => {
    const state = () => ({ kind: 'readable', texts: ['Call the dentist'] });
    const moment = (app) => [...app.scheduled.values()][0].trigger.date.getTime();
    const app = phone({ permission: { granted: true }, exact: true });
    await app.remind();
    const before = moment(app);
    const near = phone({ permission: { granted: true }, exact: true });
    const inAnHour = new Date(Date.now() + 3600_000);
    const pad = (value) => String(value).padStart(2, '0');
    await near.remind({
        date: `${inAnHour.getFullYear()}-${pad(inAnHour.getMonth() + 1)}-${pad(inAnHour.getDate())}`, time: `${pad(inAnHour.getHours())}:${pad(inAnHour.getMinutes())}`,
    });
    const soon = moment(near);
    try {
        process.env.TZ = 'America/New_York';
        await app.service.reconcileReminders('u1', state);
        assert.equal(moment(app) - before, 6 * 3600_000);
        assert.deepEqual(app.shown(), ['Call the dentist']);
        assert.equal((await app.service.getNoteReminderAt('note1')).getHours(), 10);
        process.env.TZ = 'Asia/Tokyo';
        await near.service.reconcileReminders('u1', state);
        assert.equal(moment(near), soon);
    } finally {
        process.env.TZ = 'Europe/Berlin';
    }
});

test('set before the sign-in: after it the reminder still goes with its note', async () => {
    for (const moved of [true, false]) {
        const app = phone({ permission: { granted: true }, exact: true });
        await app.remind();
        // A version before this one left it with the guest: it is taken over once the note is read.
        if (moved) await app.service.moveRemindersToAccount('u1', 'account');
        else await app.service.reconcileReminders('account', () => ({ kind: 'readable', texts: ['Call the dentist'] }));
        // The guest's list, read before the move, is looked at only now.
        if (moved) await app.service.reconcileReminders('u1', () => ({ kind: 'readable', texts: ['Call the dentist'] }));
        assert.deepEqual(app.shown(), ['Call the dentist']);
        assert.equal(JSON.parse(app.stored.get('vaulto_task_reminders'))[0].userId, 'account');
        await app.service.reconcileReminders('account', () => ({ kind: 'readable', texts: ['Call the dentist'], hidden: true }));
        assert.deepEqual(app.shown(), ['Reminder from a protected note']);
        await app.service.reconcileReminders('account', () => ({ kind: 'deleted' }));
        assert.equal(app.scheduled.size, 0);
    }
});

test('a reminder of another account on this phone is left alone', async () => {
    const app = phone({ permission: { granted: true }, exact: true });
    await app.remind();
    await app.service.reconcileReminders('someone else', () => ({ kind: 'deleted' }));
    assert.deepEqual(app.shown(), ['Call the dentist']);
});
