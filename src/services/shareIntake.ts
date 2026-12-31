import { useEffect } from 'react';
import { StackActions } from '@react-navigation/native';
import { AppState, NativeEventEmitter, NativeModules } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import i18n from 'i18next';
import { appAlert } from '../components/AppAlert';
import { getErrorMessage } from '../utils/errorMessage';
import { isLocalSaveError } from '../utils/localSaveError';
import { navigationRef } from '../navigation/deepLinks';
import { finishIntake, journaledIntakeSources, readAudioDuration, recordIntake, releaseIntake, takeInSharedAudio, tooLargeMessage } from './recordingIntake';
import { nativeAudioFiles } from '../crypto/nativeAudioFile';
import { AudioTooLargeError, checkAudioSize } from '../utils/audioSizeLimit';
import { haptics } from '../utils/haptics';
import { createShareDrain, planOrphanedShares, sharedAudioMimeType, type OrphanedShare } from '../utils/shareDrain';
import { holdSharedAudioKeepAlive, releaseSharedAudioKeepAlive, settleSharedAudioKeepAlive } from './transcriptionForeground';
import { quietForShare } from '../utils/returnPrompts';

type SharedPayload =
    | { kind: 'text'; text: string; subject?: string | null }
    | { kind: 'audio'; path: string; mimeType?: string | null; name?: string | null }
    // The shared file could not be copied: no permission on its URI, or it was empty.
    | { kind: 'error'; reason?: 'unreadable' | 'empty' | string | null };

const native = NativeModules.VaultoShareIntent as
    | {
        takePendingShare: () => Promise<SharedPayload | null>;
        /** Older native builds lack it. */
        takeOrphanedShares?: () => Promise<OrphanedShare[] | null>;
    }
    | undefined;

const SUBJECT_MAX = 100;

type CreateNote = (data: { title?: string; content: string }) => Promise<{ id: string }>;

/** The latest createNote from the screen (it is a new function on every render of the notes). */
let createNoteForShare: CreateNote | null = null;

/**
 * Shared files an earlier run copied but never imported (the app was killed
 * before it took them): looked up once per process, after the live queue.
 */
let orphans: SharedPayload[] | null = null;
const nextOrphan = async (): Promise<SharedPayload | null> => {
    if (!orphans) {
        orphans = [];
        if (native?.takeOrphanedShares) {
            try {
                const files = (await native.takeOrphanedShares()) || [];
                if (files.length) {
                    const { importPaths, removePaths } = planOrphanedShares(files, await journaledIntakeSources(), Date.now());
                    for (const path of removePaths) await FileSystem.deleteAsync(path, { idempotent: true }).catch(() => undefined);
                    orphans = importPaths.map((path) => ({ kind: 'audio' as const, path, mimeType: sharedAudioMimeType(path) }));
                    if (importPaths.length) console.log(`[ShareIntake] Importing ${importPaths.length} shared file(s) a previous run left`);
                }
            } catch (error) {
                console.warn('[ShareIntake] Could not look for shared files a previous run left', error);
            }
        }
    }
    return orphans.shift() ?? null;
};

const importShare = async (payload: SharedPayload) => {
    let heldPath: string | null = null;
    let audioPath: string | null = null;
    try {
        if (payload.kind === 'audio') {
            // Before anything slow: moved out of the cache and written down,
            // so a killed app finishes the import at the next start
            // (services/recordingIntake) instead of losing the file.
            audioPath = await takeInSharedAudio(payload.path, payload.mimeType);
            // Too large to keep: said now, before minutes of work end in an error.
            const info = await FileSystem.getInfoAsync(audioPath).catch(() => null);
            try {
                checkAudioSize(info?.exists && 'size' in info ? info.size : undefined, !!(await nativeAudioFiles()));
            } catch (error) {
                if (!(error instanceof AudioTooLargeError)) throw error;
                console.warn('[ShareIntake] Shared audio is too large to keep', { sizeBytes: error.sizeBytes, limitBytes: error.limitBytes });
                await finishIntake(audioPath);
                // The original is still in the app it was shared from.
                await FileSystem.deleteAsync(audioPath, { idempotent: true }).catch(() => undefined);
                audioPath = null;
                for (let attempt = 0; attempt < 30 && !navigationRef.isReady(); attempt += 1) {
                    await new Promise((resolve) => setTimeout(resolve, 100));
                }
                haptics.warning();
                appAlert(i18n.t('shareIntake.failedTitle', 'Couldn’t open the shared file'), tooLargeMessage(error));
                return;
            }
            // Copying, converting and transcribing a shared file takes a minute or
            // more, and users often leave right after sharing (no-op on iOS). Android lets the
            // foreground service start only now, while Vaulto is in front.
            heldPath = audioPath;
            holdSharedAudioKeepAlive(audioPath);
        }
        // The navigator mounts a moment after the providers.
        for (let attempt = 0; attempt < 30 && !navigationRef.isReady(); attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (payload.kind === 'error') {
            // The native side could not copy the file (no permission on its URI, or empty).
            haptics.warning();
            appAlert(
                i18n.t('shareIntake.failedTitle', 'Couldn’t open the shared file'),
                payload.reason === 'empty'
                    ? i18n.t('shareIntake.emptyFile', 'The file is empty. Check it in the app you shared from and try again.')
                    : i18n.t('shareIntake.unreadableFile', 'Vaulto couldn’t read this file. Save it to your device first, then share it again.'),
            );
        } else if (payload.kind === 'text') {
            if (!createNoteForShare) throw new Error('Notes are not ready');
            const text = payload.text.trim();
            const subject = (payload.subject || '').trim();
            const title = subject && !text.startsWith(subject) ? subject.slice(0, SUBJECT_MAX) : undefined;
            const note = await createNoteForShare({ title, content: text });
            haptics.success();
            (navigationRef.navigate as any)('NoteEdit', { noteId: note.id });
        } else if (payload.kind === 'audio' && audioPath) {
            const duration = await readAudioDuration(audioPath);
            if (duration) void recordIntake({ sourceUri: audioPath, duration });
            // A short file lets go now: no service, no notification for it.
            settleSharedAudioKeepAlive(audioPath, duration);
            navigationRef.dispatch(StackActions.push('NoteEdit', {
                initialRecording: { uri: audioPath, duration, mimeType: payload.mimeType || 'audio/m4a' },
                initialTranscribe: true,
                initialDictateOnly: true,
            }));
        }
    } catch (error) {
        releaseSharedAudioKeepAlive(heldPath);
        // Still written down: the next start imports it.
        if (audioPath) releaseIntake(audioPath);
        console.warn('[ShareIntake] Could not import shared content', error);
        // Shared text is written down nowhere else: it stays here while the
        // person frees space and tries again.
        if (payload.kind === 'text' && isLocalSaveError(error)) {
            haptics.warning();
            appAlert(i18n.t('edit.saveFailed.title', 'Not saved'), getErrorMessage(error), [
                { text: i18n.t('edit.saveFailed.retry', 'Try again'), onPress: () => { void importShare(payload); } },
                { text: i18n.t('common.cancel', 'Cancel'), style: 'cancel' },
            ]);
        }
    }
};

let importing = false;
let lastShareAt: number | null = null;

/** A share is being imported, or arrived moments ago: no return prompt now. */
export const isShareIntakeActive = (): boolean => quietForShare(importing, lastShareAt, Date.now());

/** One share from the native queue (or a file an earlier run left); false when there is none. */
const takeOne = async (): Promise<boolean> => {
    if (!native?.takePendingShare) return false;
    const payload = (await native.takePendingShare()) ?? (await nextOrphan());
    if (!payload) return false;
    importing = true;
    lastShareAt = Date.now();
    try {
        await importShare(payload);
    } finally {
        lastShareAt = Date.now();
        importing = false;
    }
    return true;
};

/**
 * One drain for the whole app: an event (or a mount, or the app coming back)
 * while a share is being imported makes it look again afterwards, so a share
 * is never left in the native queue until the next one (utils/shareDrain).
 */
const drain = createShareDrain(takeOne);

/**
 * "Share -> Vaulto": text from another app becomes a new note (its subject, if
 * any, the title); an audio file goes through the normal recording flow, so it
 * is transcribed and kept as a playable card. On iOS audio files only, opened
 * from another app (ios/VaultoNote/ShareIntentModule.swift).
 *
 * The listener is set up once and never re-subscribed: createNote changes on
 * every render of the notes (constantly during a sync), and re-running the
 * effect each time started a check beside the one the event asked for, which
 * then gave up as "busy" and left the share in the native queue.
 */
export const useShareIntake = (createNote: CreateNote) => {
    createNoteForShare = createNote;

    useEffect(() => {
        if (!native?.takePendingShare) return undefined;
        const emitter = new NativeEventEmitter(NativeModules.VaultoShareIntent);
        const subscription = emitter.addListener('VaultoShareReceived', () => { void drain.request(); });
        // An event sent while no listener was there (a reload, the app in the background) is not lost.
        const appStateSub = AppState.addEventListener('change', (state) => {
            if (state === 'active') void drain.request();
        });
        void drain.request();
        return () => {
            subscription.remove();
            appStateSub.remove();
        };
    }, []);
};
