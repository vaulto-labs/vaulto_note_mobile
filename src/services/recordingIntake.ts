/**
 * Audio on its way into a note, written down from the first moment, so that a
 * killed app neither loses a shared file nor leaves a recording that nobody
 * transcribes (utils/recordingIntake has the rules).
 *
 * "Share -> Vaulto" with audio: the copy Android hands us (in the cache) is
 * moved into the app's own files and registered before anything slow starts
 * (reading its length, the encrypted copy, the note). One too large to keep is
 * refused at once, in words (utils/audioSizeLimit). A recording is
 * registered before its encrypted copy is written. The note screen records each
 * step; once the recording is in the pending-transcription queue (or kept as
 * audio only) the entry goes. At the next start, after the notes are loaded and
 * the account is unlocked, whatever an entry still lacks is done here, without
 * opening anything: the note is created, the recording saved and queued, and
 * the background retry (services/pendingTranscriptionRetry) transcribes it.
 */
import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { useAuth } from '../hooks/useAuth';
import { useEncryption } from '../context/EncryptionContext';
import { useNotesContext } from '../contexts/NotesContext';
import type { Note } from '../api/notes';
import type { NoteAudio } from '../hooks/useNotes';
import { AudioService } from './AudioService';
import { Sound } from './audioPlayback';
import { findNoteIdByAudioPath, getNoteById, getVoiceRecordingsLocal, saveVoiceRecordingLocal } from './DatabaseService';
import { enqueuePendingTranscription, getPendingTranscriptions, markPendingTranscriptionFailed } from './pendingTranscriptions';
import { isLocalSpeechModelDownloaded, isSpeechModelMissing } from './TranscriptionService';
import { exceedsCloudAudioLimit } from '../utils/cloudAudioLimit';
import { AUDIO_MAX_BYTES, isAudioTooLarge, megabytes } from '../utils/audioSizeLimit';
import { requestPendingTranscriptionRetry } from './pendingTranscriptionRetry';
import { currentLocalOwner } from '../utils/localOwner';
import { linkRecordingAsNoteAudio } from '../utils/noteAudioLink';
import { storage } from '../utils/storage';
import i18n from 'i18next';
import { appAlert } from '../components/AppAlert';
import {
    intakeRecoverySteps,
    intakesToRecover,
    staleIncomingFiles,
    withIntake,
    withoutIntake,
    type IntakeEntry,
} from '../utils/recordingIntake';
import { readIntakes, serialized, writeIntakes as write } from './recordingIntakeStore';

/** Raw copies the journal no longer names are kept this long, then swept. */
const INCOMING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The journal, each file named where it is now: iOS moves the app's folder on an update. */
const read = async (): Promise<IntakeEntry[]> => {
    const entries = await readIntakes();
    if (Platform.OS !== 'ios') return entries;
    return entries.map((entry) => ({
        ...entry,
        sourceUri: AudioService.currentPath(entry.sourceUri),
        ...(entry.savedPath ? { savedPath: AudioService.currentPath(entry.savedPath) } : {}),
    }));
};

/** Sources being handled in this process right now: the start-up recovery leaves them alone. */
const inFlight = new Set<string>();

/**
 * Writes the entry down (or adds to it) and marks it as handled here. Awaited
 * before the slow work: if this write fails, the caller still goes on (the
 * file is not lost any more than before), it just has no safety net.
 */
export const recordIntake = (entry: Pick<IntakeEntry, 'sourceUri'> & Partial<IntakeEntry>): Promise<void> => {
    inFlight.add(entry.sourceUri);
    return serialized(async () => {
        await write(withIntake(await read(), entry));
    }).catch((error) => console.warn('[RecordingIntake] Could not write the journal', error));
};

/** The recording is safe (queued, or kept as audio only): its entry goes. */
export const finishIntake = (sourceUri: string): Promise<void> => {
    inFlight.delete(sourceUri);
    return serialized(async () => {
        await write(withoutIntake(await read(), sourceUri));
    }).catch((error) => console.warn('[RecordingIntake] Could not update the journal', error));
};

/** Every source the journal names (a file it names is finished by the start-up recovery). */
export const journaledIntakeSources = async (): Promise<Set<string>> =>
    new Set((await serialized(read)).map((entry) => entry.sourceUri));

/** Written down and being handled in this process (a shared file on its way to its note). */
export const isIntakeInFlight = (sourceUri: string): boolean => inFlight.has(sourceUri);

/** This process stops handling it (the flow failed midway): the next start may finish it. */
export const releaseIntake = (sourceUri: string): void => {
    inFlight.delete(sourceUri);
};

const incomingDir = (): string | null =>
    (FileSystem.documentDirectory ? `${FileSystem.documentDirectory}incoming/` : null);

/**
 * A shared file arrived (in the cache, where Android may clear it): moved into
 * the app's own files and written down, before its length is read or anything
 * else is done with it. Returns where it is now.
 */
export const takeInSharedAudio = async (path: string, mimeType?: string | null): Promise<string> => {
    let uri = path;
    const dir = incomingDir();
    if (dir && Platform.OS !== 'web') {
        try {
            await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
            const target = `${dir}${path.split('/').pop() || `shared_${Date.now()}`}`;
            await FileSystem.moveAsync({ from: path, to: target });
            uri = target;
        } catch (error) {
            // Kept where it is: still registered below.
            console.warn('[RecordingIntake] Could not move the shared file', error);
        }
    }
    await recordIntake({ sourceUri: uri, kind: 'shared', receivedAt: Date.now(), mimeType: mimeType || undefined, micMode: 'force_text', variantId: 'original', transcribe: true });
    return uri;
};

const exists = async (uri: string | undefined): Promise<boolean> => {
    if (!uri) return false;
    const info = await FileSystem.getInfoAsync(uri).catch(() => null);
    return !!info?.exists;
};

/** Length in seconds, or 0; never waits for long (a damaged file can stall the player). */
export const readAudioDuration = async (uri: string, timeoutMs = 10_000): Promise<number> => {
    const load = (async () => {
        try {
            const { sound, status } = await Sound.createAsync({ uri });
            await sound.unloadAsync().catch(() => undefined);
            return status.isLoaded && status.durationMillis ? Math.round(status.durationMillis / 1000) : 0;
        } catch {
            return 0;
        }
    })();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<number>((resolve) => { timer = setTimeout(() => resolve(0), timeoutMs); });
    try {
        return await Promise.race([load, timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
};

type RecoveryContext = {
    owner: string;
    createNote: (data: {
        title?: string; content: string; audio?: NoteAudio; storage_scope?: 'sync' | 'local_only'; is_protected?: boolean;
    }) => Promise<Note>;
    updateNote: (id: string, updates: Partial<Note>) => Promise<Note>;
};

/** Finishes one entry the last run left. True when something was queued for text. */
const recoverOne = async (ctx: RecoveryContext, entry: IntakeEntry): Promise<boolean> => {
    const { owner } = ctx;
    const savedExists = await exists(entry.savedPath);
    let noteId: string | null = null;
    let noteDeleted = false;
    if (entry.noteId) {
        const note = await getNoteById(owner, entry.noteId);
        if (note) {
            noteId = note.id;
            noteDeleted = !!note.deleted || !!note.pending_delete;
        }
    }
    if (!noteId && entry.savedPath && savedExists) {
        noteId = await findNoteIdByAudioPath(owner, entry.savedPath);
    }
    const recordingId = entry.recordingId || `${Date.now()}${Math.random().toString(36).slice(2)}`;
    const rows = noteId ? await getVoiceRecordingsLocal(owner, noteId) : [];
    const row = rows.find((item) => item.id === recordingId)
        || (entry.savedPath ? rows.find((item) => item.file_path === entry.savedPath) : undefined);
    const queued = noteId && row
        ? (await getPendingTranscriptions(owner, noteId)).some((job) => job.recordingId === row.id)
        : false;

    // Deleted by the person meanwhile: not brought back.
    if (noteDeleted) {
        await finishIntake(entry.sourceUri);
        return false;
    }

    const plan = intakeRecoverySteps(entry, {
        currentOwner: owner,
        sourceExists: await exists(entry.sourceUri),
        savedExists,
        noteId,
        recordingExists: !!row,
        recordingHasText: !!row?.transcription?.trim(),
        queued,
    });
    if (plan.kind === 'wait') return false;
    if (plan.kind === 'drop') {
        if (plan.reason === 'lost') console.warn('[RecordingIntake] An interrupted recording could not be found any more');
        // Kept where it is: a recording is offered back at start (services/recordingRecovery).
        if (plan.reason === 'failed') console.warn('[RecordingIntake] Storing an interrupted recording failed at an earlier start; not tried again');
        await finishIntake(entry.sourceUri);
        if (plan.reason === 'done') await FileSystem.deleteAsync(entry.sourceUri, { idempotent: true }).catch(() => undefined);
        return false;
    }

    let savedPath = entry.savedPath;
    let duration = entry.duration || 0;
    let queuedNow = false;
    for (const step of plan.steps) {
        if (step === 'save') {
            // Counted first: a run that dies while storing it does not start again at every launch.
            await recordIntake({ sourceUri: entry.sourceUri, saveAttempts: (entry.saveAttempts ?? 0) + 1 });
            if (!duration) duration = await readAudioDuration(entry.sourceUri);
            savedPath = await AudioService.saveAudioFile(entry.sourceUri, false);
            await recordIntake({ sourceUri: entry.sourceUri, savedPath, duration: duration || undefined, owner });
        } else if (step === 'createNote') {
            const note = await ctx.createNote({
                title: '',
                content: '',
                audio: { filePath: savedPath!, duration },
                storage_scope: entry.storageScope,
                is_protected: entry.isProtected,
            });
            noteId = note.id;
            await recordIntake({ sourceUri: entry.sourceUri, noteId, owner });
        } else if (step === 'saveRecording') {
            await saveVoiceRecordingLocal(owner, {
                id: recordingId,
                note_id: noteId!,
                file_path: savedPath!,
                duration,
                created_at: new Date(entry.receivedAt || Date.now()).toISOString(),
            });
            // An existing note gets the microphone mark; a new one has it already.
            // One without audio of its own (the editor created it first) gets this
            // recording as its audio, so the sync uploads it (utils/noteAudioLink).
            const current = await getNoteById(owner, noteId!).catch(() => null);
            const linked = linkRecordingAsNoteAudio(current, { filePath: savedPath, duration });
            await ctx.updateNote(noteId!, { has_audio: true, ...(linked ?? {}) }).catch(() => undefined);
        } else if (step === 'enqueue') {
            await enqueuePendingTranscription(owner, {
                noteId: noteId!,
                recordingId: row?.id ?? recordingId,
                variantId: entry.variantId || 'original',
                micMode: entry.micMode ?? 'force_text',
                ...(await isSpeechModelMissing().catch(() => false) ? { failure: 'model' as const } : {}),
            });
            queuedNow = true;
            await markTooLongForCloud(owner, noteId!, row?.id ?? recordingId, entry.sourceUri, duration);
        }
    }
    await finishIntake(entry.sourceUri);
    // Stored encrypted now; the raw copy is not needed any more.
    await FileSystem.deleteAsync(entry.sourceUri, { idempotent: true }).catch(() => undefined);
    return queuedNow;
};

/**
 * Longer than the cloud takes in one request and no speech model on the phone:
 * the note says so from the start ("too long for cloud transcription", with the
 * model offered) instead of the generic "its text isn't ready yet" until a retry
 * found out. Same rule as the transcription (utils/cloudAudioLimit).
 */
const markTooLongForCloud = async (owner: string, noteId: string, recordingId: string, sourceUri: string, duration: number) => {
    try {
        const info = await FileSystem.getInfoAsync(sourceUri);
        const sizeBytes = info.exists && 'size' in info ? info.size : undefined;
        if (!exceedsCloudAudioLimit({ sizeBytes, durationSeconds: duration || undefined })) return;
        if (await isLocalSpeechModelDownloaded()) return;
        await markPendingTranscriptionFailed(owner, noteId, recordingId, 'model');
    } catch (error) {
        console.warn('[RecordingIntake] Could not check the length of a recovered recording', error);
    }
};

/** The words for a file over utils/audioSizeLimit, with its size and the limit. */
export const tooLargeMessage = (error: { sizeBytes?: number; limitBytes?: number }): string =>
    i18n.t('shareIntake.tooLarge', {
        size: megabytes(error.sizeBytes || 0),
        limit: megabytes(error.limitBytes || AUDIO_MAX_BYTES),
        defaultValue: 'This audio file ({{size}} MB) is too large for Vaulto to keep on this phone: the limit is {{limit}} MB. Share a shorter file or split it into parts.',
    });

/** Too large to keep (utils/audioSizeLimit): said once, the entry goes, never tried again. */
const giveUpTooLarge = async (entry: IntakeEntry, error: { sizeBytes?: number; limitBytes?: number }) => {
    await finishIntake(entry.sourceUri);
    // A shared file is still in the app it came from; the copy here is not needed.
    if (entry.kind === 'shared') {
        await FileSystem.deleteAsync(entry.sourceUri, { idempotent: true }).catch(() => undefined);
        appAlert(i18n.t('shareIntake.failedTitle', 'Couldn’t open the shared file'), tooLargeMessage(error));
    }
};

const sweepIncoming = async (entries: IntakeEntry[]) => {
    const dir = incomingDir();
    if (!dir) return;
    const info = await FileSystem.getInfoAsync(dir).catch(() => null);
    if (!info?.exists) return;
    const names = await FileSystem.readDirectoryAsync(dir).catch(() => [] as string[]);
    const files: Array<{ uri: string; modifiedMs: number }> = [];
    for (const name of names) {
        const stat = await FileSystem.getInfoAsync(`${dir}${name}`).catch(() => null);
        const modifiedMs = stat && stat.exists && 'modificationTime' in stat ? (stat.modificationTime || 0) * 1000 : 0;
        files.push({ uri: `${dir}${name}`, modifiedMs });
    }
    for (const uri of staleIncomingFiles(files, entries, Date.now(), INCOMING_MAX_AGE_MS)) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    }
};

/** Finishes every entry the last run left (exported for the start-up hook). */
export const recoverInterruptedIntakes = async (ctx: RecoveryContext): Promise<void> => {
    const entries = await serialized(read);
    let queued = false;
    for (const entry of intakesToRecover(entries, inFlight)) {
        // Signed out or switched meanwhile: stop, the rest waits for its account.
        if (await storage.getUserId() !== ctx.owner) return;
        try {
            if (await recoverOne(ctx, entry)) queued = true;
        } catch (error) {
            if (isAudioTooLarge(error)) {
                console.warn('[RecordingIntake] An interrupted recording is too large to keep');
                await giveUpTooLarge(entry, error).catch(() => undefined);
                continue;
            }
            // Kept: the next start finishes what is stored; storing is not tried again (MAX_RECOVERY_SAVE_ATTEMPTS).
            console.warn('[RecordingIntake] Could not finish an interrupted recording', error);
            releaseIntake(entry.sourceUri);
        }
    }
    await sweepIncoming(await serialized(read)).catch(() => undefined);
    if (queued) void requestPendingTranscriptionRetry('start');
};

let recoveredFor: string | null = null;

/** Mounted once under the providers (navigation/RootNavigator): runs once per account and app start. */
export const useRecordingIntakeRecovery = (): void => {
    const { userId } = useAuth();
    const { status } = useEncryption();
    const { createNote, updateNote, isHydrated } = useNotesContext();
    const ready = !!userId && status === 'ready' && isHydrated && Platform.OS !== 'web';
    useEffect(() => {
        if (!ready || !userId) return;
        const owner = currentLocalOwner(userId);
        if (recoveredFor === owner) return;
        recoveredFor = owner;
        void recoverInterruptedIntakes({ owner, createNote, updateNote }).catch((error) => {
            console.warn('[RecordingIntake] Recovery failed', error);
        });
        // The functions are read when it runs; a new account runs it again.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, userId]);
};
