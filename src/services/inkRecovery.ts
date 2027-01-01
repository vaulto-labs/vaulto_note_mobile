import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import type { DrawingDocument } from '../drawing/drawingFormat';
import type { Note, NotePrivacy, StorageScope } from '../api/notes';
import { buildDrawingSrc, drawingHasContent, drawingSrcsIn, parseDrawingSrc, upsertDrawingInHtml } from '../drawing/drawingFormat';
import { linkRecordingAsNoteAudio } from '../utils/noteAudioLink';
import { RECOVERY_MAX_AGE_MS, recorderFolder, type RecordedNote } from '../utils/recordingRecovery';
import { hasMeaningfulRichContent } from '../utils/richContent';
import { generateUUID } from '../utils/uuid';
import { persistMeetingParts } from './meetingTranscription';
import { enqueuePendingTranscription, getPendingTranscriptions } from './pendingTranscriptions';
import { isSpeechModelMissing } from './TranscriptionService';
import { sameDrawingVersion } from '../utils/drawingCheckpointRecovery';
import { AudioService } from './AudioService';
import { Sound } from './audioPlayback';
import { getNoteById, getVoiceRecordingsLocal, saveVoiceRecordingLocal } from './DatabaseService';
import { loadRecoveryState, noteRecordingHandled } from './recordingJournal';
import { drawingFingerprint, listDrawingCheckpoints, removeDrawingCheckpoint, type DrawingCheckpoint } from './drawingCheckpointStore';
import { forgetInkRecovery } from './inkRecoveryCleanup';
import { listInkRecoveryLinks, removeInkRecoveryLink, writeInkRecoveryLink, type InkRecoveryLink } from './inkRecoveryLink';

/** The recording that starts now belongs to this place in the drawing. */
export const bindInkRecording = async (link: InkRecoveryLink): Promise<void> => {
    for (const old of await listInkRecoveryLinks(link.owner, link.drawingId)) {
        // A cancelled recording gave its place to this one.
        if (old.sessionId === link.sessionId && old.index === link.index) await removeInkRecoveryLink(old.source);
    }
    await writeInkRecoveryLink(link);
};

/**
 * The drawing as the note would hold it (the stored form rounds coordinates),
 * so a checkpoint left behind by a finished save is recognized as saved.
 */
export const isDrawingInNote = (inNote: DrawingDocument | null, checkpoint: DrawingDocument): boolean =>
    !!inNote && (sameDrawingVersion(inNote, checkpoint)
        || sameDrawingVersion(inNote, parseDrawingSrc(buildDrawingSrc(checkpoint))));

const recorderFile = async (name: string): Promise<string | null> => {
    if (!FileSystem.cacheDirectory) return null;
    const uri = `${FileSystem.cacheDirectory}${recorderFolder(Platform.OS)}${name}`;
    return (await FileSystem.getInfoAsync(uri)).exists ? uri : null;
};

const playableSeconds = async (uri: string): Promise<number | null> => {
    try {
        const { sound, status } = await Sound.createAsync({ uri });
        await sound.unloadAsync();
        return status.isLoaded && status.durationMillis ? status.durationMillis / 1000 : null;
    } catch {
        return null;
    }
};

/** Recordings of the drawing that were not stored when the app ended. */
export const unfinishedInkLinks = async (checkpoint: DrawingCheckpoint): Promise<InkRecoveryLink[]> => {
    const recordings = checkpoint.drawing.recordings ?? [];
    return (await listInkRecoveryLinks(checkpoint.owner, checkpoint.drawing.id))
        .filter((link) => link.sessionId === checkpoint.sessionId && recordings[link.index] && !recordings[link.index].path);
};

export type FoundInkRecording =
    | { kind: 'stored'; path: string; duration: number }
    | { kind: 'raw'; uri: string; duration: number; segments?: string[] };

/** The recorder files of the recording that began with `source`, in order. */
const partsFrom = async (source: string): Promise<string[]> =>
    (await loadRecoveryState()).sessions.find((item) => item.files.includes(source))?.files ?? [source];

/**
 * Recorded in parts (iOS): the link names the first one, the journal the rest.
 * The part cut off by the kill does not open; the ones before it are joined.
 */
const findInkParts = async (link: InkRecoveryLink): Promise<FoundInkRecording | null> => {
    const segments: string[] = [];
    let duration = 0;
    for (const name of await partsFrom(link.source)) {
        const uri = await recorderFile(name);
        const seconds = uri ? await playableSeconds(uri) : null;
        if (!uri || !seconds) continue;
        segments.push(uri);
        duration += seconds;
    }
    if (!segments.length) return null;
    if (segments.length === 1) return { kind: 'raw', uri: segments[0], duration };
    return { kind: 'raw', uri: await AudioService.concatSegments(segments), duration, segments };
};

/** Where the recording is now: already in the note, or still the recorder's file. */
export const findInkRecording = async (link: InkRecoveryLink): Promise<FoundInkRecording | null> => {
    const row = (await getVoiceRecordingsLocal(link.owner, link.noteId)).find((item) => item.id === link.recordingId);
    if (row) return { kind: 'stored', path: row.file_path, duration: row.duration };
    const stream = await recorderFile(link.source.replace(/\.m4a$/, '.aac'));
    // The parts are for the transcript of a long lecture.
    const closed = stream ? await AudioService.closeInkStream(stream, true) : null;
    if (!closed) return findInkParts(link);
    const duration = await playableSeconds(closed.uri);
    return duration ? { kind: 'raw', uri: closed.uri, duration, ...(closed.segments ? { segments: closed.segments } : {}) } : null;
};

export type RestoreContext = {
    owner: string;
    createNote: (data: {
        id?: string; title?: string; content: string; audio?: { filePath: string; duration: number };
        storage_scope?: StorageScope; privacy?: NotePrivacy; is_protected?: boolean;
    }) => Promise<Note>;
    updateNoteWith: (id: string, build: (latest: Note) => Promise<Partial<Note> | null>) => Promise<Note | null>;
    updateImprovement: (noteId: string, id: string, updates: { content: string }) => Promise<unknown>;
};

const versionOf = (note: Note, variantId: string) =>
    (variantId === 'original' ? undefined : note.improvements?.find((item) => item.id === variantId && !item.deleted));

/**
 * The text with the unfinished drawing in it. It takes its own place while the
 * drawing there is one this session knew (as opened, or as it wrote itself).
 * Changed or removed since (another device, the user): it goes beside, under an
 * id that stays the same if this is interrupted and done again.
 */
export const placeUnfinishedDrawing = async (html: string, checkpoint: DrawingCheckpoint, beside = true): Promise<string> => {
    const { drawing } = checkpoint;
    const current = drawingSrcsIn(html).map(parseDrawingSrc).find((doc) => doc?.id === drawing.id) ?? null;
    if (isDrawingInNote(current, drawing)) return html;
    const known = current
        ? [checkpoint.originalFingerprint, ...(checkpoint.noteVersions ?? [])].includes(await drawingFingerprint(current))
        : !checkpoint.originalHadContent;
    const src = (doc: DrawingDocument) => (drawingHasContent(doc) ? buildDrawingSrc(doc) : null);
    if (known) return upsertDrawingInHtml(html, drawing.id, src(drawing));
    if (!beside || !drawingHasContent(drawing)) return html;
    const copy = { ...drawing, id: `${drawing.id}-r${checkpoint.updatedAt.toString(36)}` };
    return upsertDrawingInHtml(html, copy.id, src(copy));
};

/** Its text waits like any recording's: in the background, or (in parts) for the note to be opened. */
const queueForText = async (owner: string, job: { noteId: string; recordingId: string; variantId: string }, parts?: string[]) => {
    const row = (await getVoiceRecordingsLocal(owner, job.noteId)).find((item) => item.id === job.recordingId);
    const queued = (await getPendingTranscriptions(owner, job.noteId)).some((item) => item.recordingId === job.recordingId);
    if (queued || row?.transcription?.trim()) return;
    const segments = parts && parts.length > 1 ? await persistMeetingParts(parts,
        (uri) => AudioService.saveAudioFile(uri, false), (uri) => AudioService.deleteAudioFile(uri)) : undefined;
    await enqueuePendingTranscription(owner, {
        ...job, micMode: 'force_text', ...(segments ? { segments, segmentsEncrypted: true } : {}),
        ...(await isSpeechModelMissing().catch(() => false) ? { failure: 'model' as const } : {}),
    });
};

/** Stores a recording the kill cut off in the drawing's note, under the id it was started with. */
const storeInkRecording = async (ctx: RestoreContext, link: InkRecoveryLink): Promise<{ path: string; duration: number } | null> => {
    const { owner } = ctx;
    const found = await findInkRecording(link);
    if (!found) return null;
    const { duration } = found;
    const path = found.kind === 'raw' ? await AudioService.saveAudioFile(found.uri, false) : found.path;
    if (found.kind === 'raw') {
        await saveVoiceRecordingLocal(owner, {
            id: link.recordingId, note_id: link.noteId, file_path: path, duration,
            created_at: new Date(Number(link.recordingId.slice(0, 13)) || Date.now()).toISOString(),
        });
    }
    await ctx.updateNoteWith(link.noteId, async (latest) => ({
        has_audio: true, ...(linkRecordingAsNoteAudio(latest, { filePath: path, duration }) ?? {}),
    }));
    const parts = found.kind === 'raw' ? found.segments : undefined;
    await queueForText(owner, { noteId: link.noteId, recordingId: link.recordingId, variantId: link.variantId }, parts);
    // The raw file is kept a day like any stored recording's, and not taken up again.
    await noteRecordingHandled(await partsFrom(link.source));
    for (const uri of parts ?? []) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    return { path, duration };
};

/**
 * A recording cut off by a kill becomes a note of its own, as "Save as note"
 * made it. The ids come from the recorder's file name, so a second kill in the
 * middle goes on with the same note instead of making another. False: the note
 * is there, the rest is left to the next start. Throws when there is no note.
 */
export const storeRecoveredRecording = async (ctx: RestoreContext, recording: {
    source: string; uri: string; duration: number; parts: string[]; note?: RecordedNote;
}): Promise<boolean> => {
    const { owner } = ctx;
    const noteId = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(recording.source)?.[0].toLowerCase() ?? await generateUUID();
    const note = await getNoteById(owner, noteId);
    // Saved by an earlier start and deleted by the user since.
    if (note?.deleted || note?.pending_delete) return true;
    const recordingId = noteId;
    const path = note?.audio_file_path || await AudioService.saveAudioFile(recording.uri, false);
    if (!note) await ctx.createNote({ id: noteId, title: '', content: '', audio: { filePath: path, duration: recording.duration },
        ...(recording.note?.protected ? { is_protected: true } : {}),
        ...(recording.note?.scope ? { storage_scope: recording.note.scope } : {}),
        ...(recording.note?.privacy ? { privacy: recording.note.privacy } : {}),
    });
    try {
        if (!(await getVoiceRecordingsLocal(owner, noteId)).some((item) => item.id === recordingId)) {
            await saveVoiceRecordingLocal(owner, {
                id: recordingId, note_id: noteId, file_path: path, duration: recording.duration, created_at: new Date().toISOString(),
            });
        }
        await queueForText(owner, { noteId, recordingId, variantId: 'original' }, recording.parts);
        return true;
    } catch (error) {
        console.warn('[InkRecovery] Could not finish the recovered note', error);
        return false;
    }
};

/** `checkpoint`: as it was found; what was written of it before its sound was stored is its own too. */
const placeInNote = async (ctx: RestoreContext, recovered: DrawingCheckpoint, checkpoint: DrawingCheckpoint, beside = true): Promise<void> => {
    const noteId = checkpoint.noteId as string;
    let version: { id: string; content: string } | null = null;
    await ctx.updateNoteWith(noteId, async (latest) => {
        const improvement = versionOf(latest, checkpoint.variantId);
        const text = improvement ? improvement.content || '' : latest.content || '';
        const content = await placeUnfinishedDrawing(text, { ...recovered, noteVersions: [
            ...(recovered.noteVersions ?? []), await drawingFingerprint(parseDrawingSrc(buildDrawingSrc(checkpoint.drawing)) ?? checkpoint.drawing),
        ] }, beside);
        version = improvement && content !== text ? { id: improvement.id, content } : null;
        return improvement || content === text ? null : { content };
    });
    const changed = version as { id: string; content: string } | null;
    if (changed) await ctx.updateImprovement(noteId, changed.id, { content: changed.content });
};

/**
 * Puts an unfinished drawing and its sound into the note: the user's own latest
 * work, so nothing is asked. Every step can be cut off and done again. False:
 * it has to wait (its note is locked, or in the trash).
 */
export const restoreInkDrawing = async (ctx: RestoreContext, checkpoint: DrawingCheckpoint, now: number = Date.now()): Promise<boolean> => {
    const { owner } = ctx;
    const { noteId, newNote } = checkpoint;
    if (!noteId) return false;
    const note = await getNoteById(owner, noteId);
    if (note?.locked || note?.deleted || note?.pending_delete) return false;
    if (!note) {
        if (!newNote) {
            // Deleted elsewhere: kept as long as other leftovers.
            if (now - checkpoint.updatedAt > RECOVERY_MAX_AGE_MS) await forgetInkRecovery(owner, checkpoint.drawing.id);
            return false;
        }
        const content = await placeUnfinishedDrawing(newNote.content, checkpoint);
        if (!newNote.title.trim() && !hasMeaningfulRichContent(content)) {
            // Everything was erased again: only sound may be left, offered as a recording.
            await removeDrawingCheckpoint(owner, checkpoint.drawing.id);
            return true;
        }
        await ctx.createNote({
            id: noteId, title: newNote.title, content,
            storage_scope: newNote.storageScope, privacy: newNote.privacy, is_protected: newNote.protected,
        });
    }
    let recovered = checkpoint;
    const links = await unfinishedInkLinks(checkpoint);
    // The ink first: closing an hour of sound takes a minute. Not beside another
    // form yet: that may be this one with its sound, from a start cut off at the end.
    if (note && links.length) await placeInNote(ctx, checkpoint, checkpoint, false);
    for (const link of links) {
        try {
            const stored = await storeInkRecording(ctx, link);
            if (!stored) continue;
            const recordings = (recovered.drawing.recordings ?? []).slice();
            recordings[link.index] = stored;
            recovered = { ...recovered, drawing: { ...recovered.drawing, recordings } };
        } catch (error) {
            // The ink is not held back; the raw file is offered as a recording.
            console.warn('[InkRecovery] Could not store the recording', error);
        }
    }
    await placeInNote(ctx, recovered, checkpoint);
    await forgetInkRecovery(owner, checkpoint.drawing.id);
    return true;
};

const restoring = new Map<string, Promise<unknown>>();

/** Every unfinished drawing of the account, once per start. */
export const restoreInkDrawings = (ctx: RestoreContext): Promise<void> => {
    const listed = listDrawingCheckpoints(ctx.owner);
    // Until the list is read, any drawing may be one of them.
    restoring.set('', listed);
    return (async () => {
        try {
            let last: Promise<unknown> = Promise.resolve();
            for (const checkpoint of await listed) {
                const { id } = checkpoint.drawing;
                last = last.then(() => restoreInkDrawing(ctx, checkpoint)).catch((error) => {
                    // Kept for the next start.
                    console.warn('[InkRecovery] Could not restore a drawing', error);
                }).finally(() => restoring.delete(id));
                restoring.set(id, last);
            }
            restoring.delete('');
            await last;
        } finally {
            restoring.delete('');
        }
    })();
};

/** The restore of this drawing under way, if there is one. */
export const inkRecoveryOf = (drawingId: string): Promise<unknown> | null => {
    const list = restoring.get('');
    if (!list) return restoring.get(drawingId) ?? null;
    return list.then(() => undefined, () => undefined)
        // The list is turned into restores right after it is read.
        .then(() => new Promise((resolve) => setTimeout(resolve, 0)))
        .then(() => restoring.get(drawingId));
};
