/**
 * Keeps home-screen widgets in step with the app: the words they show follow
 * the app's language, and widgets with note blocks get a fresh snapshot after
 * notes change and when the app goes to the background. Runs only while the
 * app is open and unlocked: with end-to-end encryption that is the only time
 * note text can be read, and the widget says when it was last updated.
 */
import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import i18n from 'i18next';
import type { Note } from '../api/notes';
import { storage } from '../utils/storage';
import { richContentToPlainText, richContentToTaskAwarePlainText } from '../utils/richContent';
import { stripStoredTitleMarkdown } from '../utils/markdownUtils';
import { getWidgetSnapshot, homeScreenWidgetsAvailable, listWidgets, pushWidgetStrings, setWidgetSnapshot, takeWidgetTicks } from './widgetBridge';
import { checkChecklistItemByText } from '../utils/checklistVoiceCommand';
import { buildWidgetSnapshot, decideSnapshot, isMeetingText, readCertainty, snapshotsAllowed, type SnapshotNote, type SnapshotReminder } from './widgetSnapshot';
import { usesNoteData } from './widgetSchema';
import { refreshWidgetData } from './widgetDataService';
import { syncService } from '../services/SyncService';
import { readNotesChecked } from '../services/DatabaseService';
import { subscribeMasterKey } from '../crypto/e2ee';
import { afterFirstScreen } from '../utils/firstScreen';

const DATA_POLL_MS = 15 * 60 * 1000;

// Same key as services/notifications.ts (task reminders registry), read-only here.
const TASK_REMINDERS_KEY = 'vaulto_task_reminders';
const DEBOUNCE_MS = 2500;

const time = (value?: string | null) => {
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
};

export const toSnapshotNote = (note: Note): SnapshotNote => {
    const active = note.improvements?.find(item => item.is_active);
    const shown = active?.content || note.content || '';
    const title = stripStoredTitleMarkdown(note.title || '').trim();
    const minutes = [...(note.improvements ?? [])].reverse().find(item => item.option_id === 'meeting' && !item.deleted && item.content);
    const plainText = active
        ? `${title}\n${richContentToPlainText(shown)}\n${richContentToPlainText(note.content || '')}`
        : `${title}\n${richContentToPlainText(shown)}`;
    return {
        id: note.id,
        title,
        plain: plainText,
        taskText: richContentToTaskAwarePlainText(shown),
        createdAt: time(note.created_at),
        updatedAt: time(note.content_updated_at) || time(note.updated_at),
        pinned: !!note.is_pinned,
        audioSeconds: Number(note.audio_duration) || 0,
        protected: !!note.is_protected,
        hidden: note.privacy === 'hidden',
        localOnly: note.storage_scope === 'local_only',
        // "[Encrypted]": a note that could not be decrypted (yet) - its text is unknown, not empty.
        locked: !!note.locked || note.content === '[Encrypted]',
        deleted: !!note.deleted || !!note.pending_delete,
        meeting: !!minutes || isMeetingText(plainText),
        ...(minutes && minutes !== active ? { meetingTaskText: richContentToTaskAwarePlainText(minutes.content || '') } : {}),
    };
};

const readReminders = async (userId: string | null): Promise<SnapshotReminder[]> => {
    try {
        const parsed = JSON.parse((await AsyncStorage.getItem(TASK_REMINDERS_KEY)) || '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(entry => entry && typeof entry.noteId === 'string' && (!userId || entry.userId === userId))
            .map(entry => ({ noteId: entry.noteId, title: String(entry.title ?? ''), at: time(entry.at) }))
            .filter(entry => entry.at > 0);
    } catch {
        return [];
    }
};

let running: Promise<void> = Promise.resolve();
let queued = false;
let queuedUser: string | null = null;
/** The end-to-end key's state (EncryptionContext), set by useHomeWidgets. */
let encryptionStatus: string | null = null;

/** Hidden notes never reach widgets (the notes list leaves them out too). */
const forWidgets = (note: Note) => note.privacy !== 'hidden';

/**
 * Writes the snapshot of every saved widget that shows note data, from a
 * fresh read of the notes database (not the screen's list, which can lag
 * behind or be half-read while the key loads and a sync writes). How far the
 * read can be trusted is decided once for the read (readCertainty) and decides
 * whether a block may become empty (decideSnapshot). Calls made while one runs
 * are folded into one more pass after it.
 */
export const refreshWidgetSnapshots = (forUser: string | null): Promise<void> => {
    queuedUser = forUser;
    if (queued) return running;
    queued = true;
    running = running.then(async () => {
        queued = false;
        const userId = queuedUser;
        if (!userId || !homeScreenWidgetsAvailable() || !snapshotsAllowed(encryptionStatus)) return;
        const widgets = (await listWidgets()).filter(widget => usesNoteData(widget.schema));
        if (!widgets.length) return;
        const syncingBefore = syncService.isSyncInProgress();
        const passesBefore = syncService.syncPassesStarted();
        const status = encryptionStatus;
        let read: Awaited<ReturnType<typeof readNotesChecked>> | null = null;
        try {
            read = await readNotesChecked(userId);
        } catch {
            read = null;
        }
        const certainty = readCertainty({
            encryptionStatus: status === encryptionStatus ? status : null,
            failed: !read,
            locked: read?.locked ?? 0,
            unreadable: read?.unreadable ?? 0,
            syncing: syncingBefore || syncService.isSyncInProgress() || passesBefore !== syncService.syncPassesStarted(),
        });
        const appLocked = await storage.getBiometricsEnabled(userId);
        const reminders = await readReminders(userId);
        const prepared = (read?.notes ?? []).filter(forWidgets).map(toSnapshotNote);
        const now = Date.now();
        for (const widget of widgets) {
            const fresh = buildWidgetSnapshot(widget.schema, prepared, reminders, { now, appLocked });
            if (!fresh) {
                await setWidgetSnapshot(widget.id, null).catch(() => undefined);
                continue;
            }
            const snapshot = decideSnapshot(await getWidgetSnapshot(widget.id), fresh, certainty);
            if (snapshot) await setWidgetSnapshot(widget.id, snapshot).catch(() => undefined);
        }
    }).catch(() => undefined);
    return running;
};

export type TickWriters = {
    updateNoteWith: (id: string, build: (latest: Note) => Partial<Note> | null) => Promise<Note | null>;
    updateImprovement: (noteId: string, improvementId: string, updates: { content?: string }) => Promise<unknown>;
};

/**
 * Tasks ticked on the home screen go into their notes: the shown version
 * first (meeting minutes are a version), then the others, then the original.
 * A note that is gone or locked keeps its task open.
 */
export const applyWidgetTicks = async (notes: Note[], writers: TickWriters): Promise<number> => {
    const ticks = await takeWidgetTicks();
    let applied = 0;
    for (const tick of ticks) {
        const note = notes.find(item => item.id === tick.n);
        if (!note || note.locked || note.deleted) continue;
        try {
            const versions = [...(note.improvements ?? [])]
                .filter(item => !item.deleted && item.content)
                .sort((a, b) => Number(!!b.is_active) - Number(!!a.is_active));
            let done = false;
            for (const version of versions) {
                const next = checkChecklistItemByText(version.content || '', tick.t);
                if (next) {
                    await writers.updateImprovement(note.id, version.id, { content: next });
                    done = true;
                    break;
                }
            }
            if (!done) {
                const saved = await writers.updateNoteWith(note.id, latest => {
                    const next = checkChecklistItemByText(latest.content || '', tick.t);
                    return next ? { content: next } : null;
                });
                done = !!saved;
            }
            if (done) applied++;
        } catch {
            // The tick is shown on the widget until the next snapshot; the task stays open in the note.
        }
    }
    return applied;
};

export function useHomeWidgets(
    notes: Note[], hydrated: boolean, userId: string | null, writers?: TickWriters, encryption?: string,
) {
    encryptionStatus = encryption ?? null;
    useEffect(() => {
        if (!homeScreenWidgetsAvailable()) return;
        void pushWidgetStrings();
        const onLanguage = () => { void pushWidgetStrings(); };
        i18n.on('languageChanged', onLanguage);
        return () => i18n.off('languageChanged', onLanguage);
    }, []);

    const latest = useRef({ notes, userId, writers });
    latest.current = { notes, userId, writers };

    // Ticks from the home screen: written into notes at start and on every return to the app.
    const applyTicks = () => {
        const { writers: w } = latest.current;
        if (!w) return;
        // A tick changes its note, and the changed note refreshes the snapshot (fingerprint below).
        void applyWidgetTicks(latest.current.notes, w);
    };
    useEffect(() => {
        // Ticks need the notes' text: only once the key is loaded.
        if (hydrated && userId && snapshotsAllowed(encryption) && homeScreenWidgetsAvailable()) applyTicks();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hydrated, userId, encryption]);

    // A cheap fingerprint: the list changes size, a note is edited, a note locks or
    // unlocks, or its text is decrypted after start (same dates, longer text).
    let newest = 0;
    let locked = 0;
    let textLength = 0;
    for (const note of notes) {
        newest = Math.max(newest, time(note.updated_at), time(note.content_updated_at));
        if (note.locked) locked++;
        textLength += (note.content?.length ?? 0) + (note.title?.length ?? 0);
    }
    const fingerprint = `${userId}:${notes.length}:${newest}:${locked}:${textLength}:${encryption}`;

    useEffect(() => {
        if (!hydrated || !homeScreenWidgetsAvailable()) return;
        // A full read of the notes: never under the splash, where it competed
        // with the first frame of the list (afterFirstScreen runs at once later).
        return afterFirstScreen(() => {
            void refreshWidgetSnapshots(latest.current.userId);
        }, DEBOUNCE_MS);
    }, [fingerprint, hydrated]);

    // Not on timers: React Native pauses them while the app is in the background,
    // which is when a sync started at launch often ends (seen: the widget stayed
    // as the half-read list left it until the app was opened again).
    useEffect(() => {
        if (!homeScreenWidgetsAvailable()) return;
        const refresh = () => {
            if (hydrated) void refreshWidgetSnapshots(latest.current.userId);
        };
        const subscription = AppState.addEventListener('change', state => {
            if (state === 'background') refresh();
            // Back in the app: a pass the background missed; ticks go into notes;
            // rates, weather and news that are due are asked for.
            if (state === 'active') {
                refresh();
                if (hydrated && snapshotsAllowed(encryptionStatus)) applyTicks();
                void refreshWidgetData();
            }
        });
        // A sync pass is over (no note is being written): the read is complete now.
        const unsubscribeSync = syncService.onSyncEnd(refresh);
        // The key arrived: locked notes can be read.
        const unsubscribeKey = subscribeMasterKey(available => { if (available) refresh(); });
        return () => {
            subscription.remove();
            unsubscribeSync();
            unsubscribeKey();
        };
    }, [hydrated]);

    // Rates, weather, news: at start and every 15 minutes while the app stays open
    // (each block waits at least as long as the server asks, 15 minutes or more).
    useEffect(() => {
        if (!homeScreenWidgetsAvailable() || !userId) return;
        void refreshWidgetData();
        const timer = setInterval(() => { void refreshWidgetData(); }, DATA_POLL_MS);
        return () => clearInterval(timer);
    }, [userId]);
}
