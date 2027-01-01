/**
 * What a finished recording does to the note at once, before any AI answers:
 * no model and no network, so the same on every phone and route (cloud, phone
 * model, guest, protected note, offline).
 *
 * - "Я купил помидоры" in a note with that checklist item ticks it;
 * - "Добавь сыр", "Убери хлеб" change that checklist, "Переименуй заметку в Дача"
 *   renames the note (utils/localVoiceCommand);
 * - "Список покупок: молоко, хлеб, яйца" goes in as a checklist;
 * - "Напомни завтра в девять позвонить маме" goes in as a task with its reminder
 *   (utils/spokenReminder), "Перенеси на десять" moves it (utils/spokenReminderChange);
 * - anything else goes in cleaned: fillers out, marked self-corrections
 *   resolved, punctuation tidied (src/utils/dictationCleanup.ts).
 *
 * The cloud agent, when there is one, still looks at the recording afterwards
 * (requests, title, tags, a finer clean-up). The raw transcript stays with the
 * recording either way.
 */
import { cleanDictation, detectDictatedList, dictatedListToMarkdown, DictatedList, splitLastItem } from './dictationCleanup';
import { resolvePureChecklistTick } from './checklistVoiceCommand';
import { resolveLocalListEdit, resolveLocalRename } from './localVoiceCommand';
import { contentWithDictation } from './dictationInsert';
import { parseSpokenTasks, type SpokenReminder } from './spokenReminder';
import { resolveReminderChange } from './spokenReminderChange';

export type InstantVoiceResult =
    | {
        kind: 'tick';
        /** The note with the named items ticked. */
        content: string;
    }
    | {
        kind: 'edit';
        edit: 'add' | 'remove' | 'move' | 'cancel';
        /** The note with the named items added or taken out, or a reminder's time changed or removed. */
        content: string;
        /** 'move': the reminder at its new time, to be set once the line says it. */
        reminder?: SpokenReminder;
    }
    | {
        kind: 'rename';
        title: string;
    }
    | {
        kind: 'text';
        /** What goes into the note: cleaned text, or a list as markdown. */
        noteText: string;
        /** What the voice agent is given: the cleaned words, never markdown. */
        agentText: string;
        /** A dictated list found here; the agent must not make another of it. */
        list: DictatedList | null;
        /** The words asked for a reminder: set it once the task is in the note. */
        reminder?: SpokenReminder;
    };

/** What a reminder's new time is read with: when it was said, and the line in the person's language. */
export type ReminderReading = {
    saidAt?: Date;
    formatReminder?: (reminder: SpokenReminder) => string;
};

/**
 * The note after a phrase that only changes its checklist (ticked, added,
 * removed, a reminder moved), or null. Run again on the text being written,
 * which may be newer than what the phrase was first read against.
 */
export const applyInstantChange = (content: string, transcript: string, reading: ReminderReading = {}): string | null =>
    resolveReminderChange(content, transcript, reading)?.content
        ?? resolvePureChecklistTick(content, transcript) ?? resolveLocalListEdit(content, transcript)?.content ?? null;

/** The same for a stored note: its new text or title, or null when the phrase changes nothing in it. */
export const instantNoteChange = (
    note: { content?: string | null },
    transcript: string,
    title: string,
    reading: ReminderReading = {},
): { content: string } | { title: string } | null => {
    if (title) return { title };
    const content = applyInstantChange(note.content || '', transcript, reading);
    return content === null ? null : { content };
};

/**
 * A change made with nobody looking at the note (in the background, after it was
 * left): its words go in as well. The phrase may have been read wrong and there is
 * no one to notice, so nothing said is ever missing from the note.
 */
export const changeWithWords = (
    content: string,
    change: { content: string } | { title: string },
    words: string,
): { content: string; title?: string } => ({
    ...('title' in change ? { title: change.title } : {}),
    content: contentWithDictation('title' in change ? content : change.content, words),
});

/** "Milk, eggs, butter. Remove eggs" in one breath: the last words take an item back, they are not one. */
const withoutTakenBack = (list: DictatedList | null): DictatedList | null => {
    if (list?.kind !== 'todo' || list.items.length < 3) return list;
    let kept = list.items.slice(0, -1);
    // "…сыр. Ой, убери молоко"
    while (kept.length && /^(?:ой|нет|стоп|хотя|а нет|oh|oops|no|wait|actually)$/iu.test(kept[kept.length - 1])) kept.pop();
    kept = splitLastItem(kept);
    const edit = resolveLocalListEdit(kept.map((item) => `- [ ] ${item}`).join('\n'), list.items[list.items.length - 1]);
    if (edit?.edit !== 'remove') return list;
    return { ...list, items: edit.content.split('\n').map((line) => line.replace(/^- \[ \] /, '')).filter(Boolean) };
};

export const instantVoicePass = (
    transcript: string,
    noteContent: string,
    options: {
        /** The "Clean up dictation" setting. Off: the words go in exactly as heard. */
        cleanup: boolean;
        /** Lists and ticks: not for "dictation only" (hold to dictate) or meetings. */
        structure: boolean;
        /** When it was said: a recording transcribed later still means that "tomorrow". */
        saidAt?: Date;
        /** The task line with its time in the person's language. */
        formatReminder?: (reminder: SpokenReminder) => string;
    },
): InstantVoiceResult => {
    const raw = (transcript || '').trim();
    // A plain request is carried out whether or not dictation is cleaned up.
    if (options.structure && raw) {
        const change = resolveReminderChange(noteContent, raw, options);
        if (change) return { kind: 'edit', ...change };
        const listEdit = resolveLocalListEdit(noteContent, raw);
        if (listEdit) return { kind: 'edit', ...listEdit };
        // An empty note has nothing to rename: the words are its first text.
        const title = noteContent.trim() ? resolveLocalRename(raw) : null;
        if (title) return { kind: 'rename', title };
        const tasks = parseSpokenTasks(raw, options.saidAt);
        if (tasks) {
            const items = tasks.map((task) => (task.date ? options.formatReminder?.(task) ?? task.task : task.task));
            const reminder = tasks.find((task) => task.date);
            return {
                kind: 'text',
                noteText: items.map((item) => `- [ ] ${item}`).join('\n'),
                agentText: raw,
                list: { kind: 'todo', heading: null, items },
                ...(reminder ? { reminder } : {}),
            };
        }
    }
    if (!options.cleanup || !raw) {
        return { kind: 'text', noteText: raw, agentText: raw, list: null };
    }
    if (options.structure) {
        const ticked = resolvePureChecklistTick(noteContent, raw);
        if (ticked !== null) return { kind: 'tick', content: ticked };
    }
    const cleaned = cleanDictation(raw);
    const list = options.structure ? withoutTakenBack(detectDictatedList(cleaned)) : null;
    return {
        kind: 'text',
        noteText: list ? dictatedListToMarkdown(list) : cleaned,
        agentText: cleaned,
        list,
    };
};
