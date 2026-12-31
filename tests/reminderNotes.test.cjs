// Task reminders with the production useNotes, database and notifications service;
// only the system's notifications are a stub (tests/localWritesApp.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { phone, USER } = require('./localWritesApp.cjs');

const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
const DAY = 24 * 3600_000;
const soon = new Date(Date.now() + 40 * DAY);
const date = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, '0')}-${String(soon.getDate()).padStart(2, '0')}`;

/** `ringing`: what the system would show, by id. */
const open = (disk) => {
    const ringing = disk?.ringing ?? new Map();
    const values = disk?.values ?? new Map();
    let count = 0;
    const app = phone({
        disk,
        extra: {
            'services/notifications.ts': null,
            'expo-notifications': {
                setNotificationHandler: () => {},
                setNotificationChannelAsync: async () => {},
                getPermissionsAsync: async () => ({ granted: true }),
                scheduleNotificationAsync: async ({ identifier = `n${ringing.size}-${count++}`, content, trigger }) => {
                    ringing.set(identifier, { title: content.title, at: trigger.date, url: content.data.url });
                    return identifier;
                },
                cancelScheduledNotificationAsync: async (id) => { ringing.delete(id); },
                getAllScheduledNotificationsAsync: async () => [],
                AndroidImportance: {},
                SchedulableTriggerInputTypes: { DATE: 'date' },
            },
            '@react-native-async-storage/async-storage': {
                getItem: async (key) => values.get(key) ?? null,
                setItem: async (key, value) => { values.set(key, value); },
                multiSet: async (pairs) => { pairs.forEach(([key, value]) => values.set(key, value)); },
                removeItem: async (key) => { values.delete(key); },
                getAllKeys: async () => [...values.keys()],
                multiRemove: async (keys) => { keys.forEach((key) => values.delete(key)); },
            },
            i18next: { __esModule: true, default: { t: (_key, fallback) => fallback, language: 'ru' } },
            'navigation/deepLinks.ts': { handleDeepLink: () => {} },
            'components/AppAlert.tsx': { appAlert: () => {} },
            [require('node:path').resolve(__dirname, '../modules/exact-alarm/index.ts')]: { canScheduleExactAlarms: () => true, openExactAlarmSettings: () => {} },
        },
    });
    app.load('src/utils/firstScreen.ts').markFirstScreenReady();
    const service = app.load('src/services/notifications.ts');
    const { spokenReminderLine } = app.load('src/utils/spokenReminder.ts');
    const remind = async (over = {}) => {
        const reminder = { task: 'Позвонить врачу', date, time: '09:00' };
        const note = await app.notes.createNote({ title: 'Дела', content: `- [ ] ${spokenReminderLine(reminder, 'ru')}`, ...over });
        await service.scheduleSpokenReminder(reminder, { noteId: note.id, userId: USER, protectedNote: !!over.is_protected });
        return note;
    };
    return { ...app, disk: { ...app.disk, ringing, values }, ringing, remind, service };
};
const times = (app) => [...app.ringing.values()].map(({ title, at }) => `${title} ${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`);

test('a note restored from the trash, after a relaunch too, rings again and opens the restored note', async () => {
    const app = open();
    const note = await app.remind();
    assert.deepEqual(times(app), ['Позвонить врачу 9:00']);
    await app.notes.deleteNote(note.id);
    await wait();
    assert.deepEqual(times(app), []);

    const later = open(app.disk);
    const id = await later.notes.restoreFromTrash(note.id);
    await wait();
    assert.deepEqual(times(later), ['Позвонить врачу 9:00']);
    assert.equal([...later.ringing.values()][0].url, `vaultonote://note/${id}`);
    // The restored line still leads it.
    await later.notes.updateNote(id, { content: (await later.text(id)).replace('09:00', '09:45') });
    await wait();
    assert.deepEqual(times(later), ['Позвонить врачу 9:45']);
    app.close();
});

test('a protected note restored: its words stay out of the notification', async () => {
    const app = open();
    const note = await app.remind({ is_protected: true });
    await app.notes.deleteNote(note.id);
    await wait();
    await app.notes.restoreFromTrash(note.id);
    await wait();
    assert.deepEqual(times(app), ['Reminder from a protected note 9:00']);
    app.close();
});

test('the time edited, taken out, the box ticked and unticked', async () => {
    const app = open();
    const note = await app.remind();
    const written = await app.text(note.id);
    const save = async (content) => {
        await app.notes.updateNote(note.id, { content });
        await wait();
        return times(app);
    };
    assert.deepEqual(await save(written.replace('09:00', '10:30')), ['Позвонить врачу 10:30']);
    assert.deepEqual(await save('- [ ] Позвонить врачу'), []);
    assert.deepEqual(await save(written), ['Позвонить врачу 9:00']);
    assert.deepEqual(await save(written.replace('[ ]', '[x]')), []);
    assert.deepEqual(await save(written), ['Позвонить врачу 9:00']);
    assert.deepEqual(await save(written.replace('врачу', 'стоматологу')), ['Позвонить стоматологу 9:00']);
    app.close();
});

test('moved by voice: one reminder, at the new time, whichever comes first', async () => {
    const app = open();
    const note = await app.remind();
    const { spokenReminderLine } = app.load('src/utils/spokenReminder.ts');
    const { resolveReminderChange } = app.load('src/utils/spokenReminderChange.ts');
    const change = resolveReminderChange(await app.text(note.id), 'Перенеси на десять утра', { formatReminder: (reminder) => spokenReminderLine(reminder, 'ru') });
    await app.service.scheduleSpokenReminder(change.reminder, { noteId: note.id, userId: USER });
    await app.notes.updateNote(note.id, { content: change.content });
    await wait();
    assert.deepEqual(times(app), ['Позвонить врачу 10:00']);
    const cancel = resolveReminderChange(change.content, 'Отмени напоминание');
    await app.notes.updateNote(note.id, { content: cancel.content });
    await wait();
    assert.deepEqual(times(app), []);
    app.close();
});

test('a task that came by sync with its time gets no reminder here; the trash emptied forgets', async () => {
    const app = open();
    await app.notes.createNote({ title: 'Дела', content: '- [ ] Сдать отчёт — пт, 1 янв., 10:00' });
    await wait();
    assert.deepEqual(times(app), []);
    const note = await app.remind();
    await app.notes.deleteNote(note.id);
    await wait();
    assert.match(app.disk.values.get('vaulto_task_reminders_waiting'), /врачу/);
    await app.notes.deleteFromTrash();
    await wait();
    assert.equal(app.disk.values.get('vaulto_task_reminders_waiting'), '[]');
    app.close();
});
