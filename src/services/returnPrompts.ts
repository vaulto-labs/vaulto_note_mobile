import AsyncStorage from '@react-native-async-storage/async-storage';
import { Linking, Platform } from 'react-native';
import * as StoreReview from 'expo-store-review';
import { noteShortcuts } from './noteShortcuts';
import { onNoteWritten } from './noteActivity';
import { isDailyNudgeOn } from './dailyNudges';
import { notificationsBlocked } from './notifications';
import { isMeaningfulNoteText } from '../utils/dailyNudges';
import {
    dailyNudgeStillOpen,
    markDailyNudgeAnswered,
    markReminderAsked,
    markReturnPromptShown,
    parseReturnPromptState,
    pickReturnPrompt,
    recordTranscription,
    recordTranscriptionFailed,
    storeReviewUrls,
    type QuickAccessSupport,
    type ReturnPrompt,
    type ReturnPromptState,
} from '../utils/returnPrompts';

/**
 * The daily reminder card, the one-tap record button offer and the store
 * rating request: see utils/returnPrompts.ts for when each is due. The counters
 * stay on the phone.
 */
const STORAGE_KEY = 'vaulto_return_prompts_v1';

let queue: Promise<unknown> = Promise.resolve();

/** One read-modify-write at a time, so two finished transcriptions both count. */
function update(change: (state: ReturnPromptState) => ReturnPromptState): Promise<void> {
    const next = queue.then(async () => {
        const state = parseReturnPromptState(await AsyncStorage.getItem(STORAGE_KEY));
        const changed = change(state);
        if (changed !== state) await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(changed));
    });
    queue = next.catch(() => {});
    return next;
}

/**
 * The daily reminder card follows a note written away from the list (in the
 * editor, the recorder), never one saved while the list was showing: at
 * start-up a background transcription may finish, and that is not a moment
 * to ask anything.
 */
let lastNoteAt: number | null = null;
let listLeftAt: number | null = null;
onNoteWritten((text) => {
    if (isMeaningfulNoteText(text)) lastNoteAt = Date.now();
});

/** The list lost focus (a note or the recorder opened over it). */
export function notesListLeft(): void {
    listLeftAt = Date.now();
}

/** A transcription produced this text. Never throws: it must not disturb saving the note. */
export function noteTranscribed(text: string): void {
    if (isMeaningfulNoteText(text)) lastNoteAt = Date.now();
    void update(state => recordTranscription(state, text, new Date())).catch(() => {});
}

/** A transcription ended without text, or (false) a retry brought it after all. Never throws. */
export function noteTranscriptionFailed(failed = true): void {
    void update(state => recordTranscriptionFailed(state, failed)).catch(() => {});
}

/** How many transcriptions produced real text on this phone so far (0 when unknown). */
export async function transcriptionSuccesses(): Promise<number> {
    try {
        await queue;
        return parseReturnPromptState(await AsyncStorage.getItem(STORAGE_KEY)).successes;
    } catch {
        return 0;
    }
}

export async function recordButtonSupport(): Promise<QuickAccessSupport> {
    const none = { canPinWidget: false, canAddTile: false };
    if (Platform.OS !== 'android' || !noteShortcuts?.getRecordButtonSupport) return none;
    try {
        const support = await noteShortcuts.getRecordButtonSupport();
        return { canPinWidget: !!support.widget, canAddTile: !!support.tile };
    } catch {
        return none;
    }
}

/** The prompt that is due now, if any, with what the phone supports. Shows and stores nothing. */
export async function dueReturnPrompt(): Promise<{ prompt: ReturnPrompt; support: QuickAccessSupport } | null> {
    try {
        await queue;
        const state = parseReturnPromptState(await AsyncStorage.getItem(STORAGE_KEY));
        const freshNote = dailyNudgeStillOpen(state) && lastNoteAt !== null && listLeftAt !== null && lastNoteAt >= listLeftAt;
        if (state.successes < 1 && !freshNote) return null;
        const canNudge = freshNote && !(await isDailyNudgeOn().catch(() => true)) && !(await notificationsBlocked());
        const support = await recordButtonSupport();
        // The store's own card only: no fallback that opens the store uninvited. False in TestFlight.
        const canReview = await StoreReview.isAvailableAsync().catch(() => false);
        const prompt = pickReturnPrompt(state, { ...support, canReview, canNudge }, Date.now());
        return prompt ? { prompt, support } : null;
    } catch {
        return null;
    }
}

/** Call when the prompt is actually put on screen, so it is not repeated. */
export function returnPromptShown(prompt: ReturnPrompt): Promise<void> {
    return update(state => markReturnPromptShown(state, prompt, Date.now())).catch(() => {});
}

/**
 * "No, thanks" or a time was chosen on the reminder card: it is not shown again.
 * Closing it any other way only puts it off (see utils/returnPrompts.ts).
 */
export function dailyNudgeAnswered(): Promise<void> {
    return update(state => markDailyNudgeAnswered(state, Date.now())).catch(() => {});
}

/** "Remind me" was tapped and answered, whatever the answer: no other question right after it. */
export function reminderAsked(): Promise<void> {
    return update(state => markReminderAsked(state, Date.now())).catch(() => {});
}

export async function pinRecordWidget(): Promise<boolean> {
    try {
        return !!(await noteShortcuts?.requestPinRecordWidget?.());
    } catch {
        return false;
    }
}

export async function addRecordTile(): Promise<boolean> {
    try {
        return !!(await noteShortcuts?.requestAddRecordTile?.());
    } catch {
        return false;
    }
}

/** Google Play or the App Store decides whether its rating card appears; nothing is asked before or after it. */
export async function askForReview(): Promise<void> {
    try {
        await StoreReview.requestReview();
    } catch {
        // No store, or its quota is used up: nothing to show.
    }
}

/** "Rate Vaulto" in Settings: opens the store page. False when nothing could open it. */
export async function openStoreReviewPage(): Promise<boolean> {
    for (const url of storeReviewUrls(Platform.OS)) {
        try {
            await Linking.openURL(url);
            return true;
        } catch {
            // No store app on this device: the next address, in the browser.
        }
    }
    return false;
}
