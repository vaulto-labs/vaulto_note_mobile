/**
 * A transcript the background retry got but left for its note (the words
 * sound like a request for the note's AI, or the note could not be written at
 * the time). It is kept with the recording's queue entry, encrypted with the
 * device key like the recording's own transcript, so the note inserts it when
 * opened - even after the app was closed - and the audio is never sent again.
 */
import { decrypt, encryptForDevice } from '../crypto/encryption';
import type { TranscriptionResult } from './TranscriptionService';
import {
    enqueuePendingTranscription,
    getPendingTranscriptions,
    handOffTranscript,
    keepPendingTranscript,
    removePendingTranscription,
    takeHandedOffTranscript,
    type PendingTranscription,
} from './pendingTranscriptions';
import type { Note } from '../api/notes';
import type { NoteUpdateBuilder } from '../hooks/useNotes';
import { backgroundMayWriteNote, bodyHasTranscript, transcriptDeliveryAfterLeaving } from '../utils/pendingRetryPlan';
import { contentWithDictation } from '../utils/dictationInsert';
import { changeWithWords } from '../utils/instantVoice';
import { richContentToPlainText } from '../utils/richContent';

/** What is kept: the words and their timings, never an error. */
const keptPart = (result: TranscriptionResult): TranscriptionResult => ({
    text: result.text,
    success: true,
    ...(result.segments ? { segments: result.segments } : {}),
    ...(result.segmentsSource ? { segmentsSource: result.segmentsSource } : {}),
    ...(result.durationSeconds ? { durationSeconds: result.durationSeconds } : {}),
    ...(result.language ? { language: result.language } : {}),
});

/**
 * Keeps the transcript for the note and tells an open note to take it.
 * False when the recording left the queue meanwhile (nothing is kept then).
 */
export const keepTranscriptForNote = async (
    owner: string,
    job: { noteId: string; recordingId: string },
    result: TranscriptionResult,
): Promise<boolean> => {
    const ciphertext = await encryptForDevice(JSON.stringify(keptPart(result)));
    const kept = await keepPendingTranscript(owner, job.noteId, job.recordingId, ciphertext);
    if (kept) handOffTranscript(job.recordingId, { noteId: job.noteId, result: keptPart(result) });
    return kept;
};

/**
 * A transcript that came back after the person left its note (the editor that
 * would insert it is gone): the words go into the stored note directly, at the
 * end of its original text as the editor would add them, encrypted like any
 * note write, in the note's write queue against its latest copy; or they are
 * kept with the queue entry and the note inserts them when opened (another
 * version, a request for the note's AI, a note that may not be written now).
 * Never twice: a note that already has the words is left as it is. The
 * recording itself already holds the words (the caller saved them).
 */
export const deliverTranscriptAfterLeaving = async (args: {
    owner: string;
    job: { noteId: string; recordingId: string; variantId: string; micMode?: 'agent' | 'force_text' };
    /** The words as they go into the note (cleaned, a list). */
    noteText: string;
    result: TranscriptionResult;
    forNoteAI: boolean;
    updateNoteWith: (id: string, build: NoteUpdateBuilder) => Promise<Note | null>;
    /** The words only change the note (tick, add or remove an item, rename): what to write beside them; null: only the words. */
    change?: (note: Note) => { content: string } | { title: string } | null;
}): Promise<'inBody' | 'written' | 'keptForNote'> => {
    const { owner, job, noteText, result } = args;
    if (transcriptDeliveryAfterLeaving({ variantId: job.variantId, forNoteAI: args.forNoteAI, textInBody: false }) === 'write') {
        let inBody = false;
        try {
            const saved = await args.updateNoteWith(job.noteId, async (latest) => {
                inBody = false;
                // Never a deleted, locked or hidden note, nor one this phone cannot read.
                if (!(await backgroundMayWriteNote(latest, 'device'))) return null;
                const delivery = transcriptDeliveryAfterLeaving({
                    variantId: job.variantId,
                    forNoteAI: false,
                    textInBody: bodyHasTranscript(richContentToPlainText(latest.content || ''), noteText),
                });
                if (delivery === 'inBody') {
                    inBody = true;
                    return null;
                }
                const change = args.change?.(latest);
                if (change) return changeWithWords(latest.content || '', change, noteText);
                return { content: contentWithDictation(latest.content || '', noteText) };
            });
            if (saved || inBody) {
                await removePendingTranscription(owner, job.noteId, job.recordingId);
                return saved ? 'written' : 'inBody';
            }
        } catch (error) {
            console.warn('[Transcription] Could not write the text into the note; kept for when it is opened', error);
        }
    }
    // The entry may be gone already (or hold meeting parts that are deleted by
    // now): put back as a plain entry, then the words are kept with it.
    await enqueuePendingTranscription(owner, {
        noteId: job.noteId,
        recordingId: job.recordingId,
        variantId: job.variantId,
        ...(job.micMode ? { micMode: job.micMode } : {}),
    });
    await keepTranscriptForNote(owner, job, result);
    return 'keptForNote';
};

const parseKept = (plaintext: string): TranscriptionResult | null => {
    const value: unknown = JSON.parse(plaintext);
    if (!value || typeof value !== 'object') return null;
    const result = value as Partial<TranscriptionResult>;
    if (typeof result.text !== 'string' || !result.text.trim()) return null;
    return { ...(result as TranscriptionResult), success: true, error: undefined, errorKind: undefined };
};

/**
 * The transcript kept for this recording, or null (none, or it can no longer
 * be read: the note then transcribes the recording as usual). It stays kept
 * until the note removes the queue entry after inserting it.
 */
export const takeTranscriptForNote = async (
    owner: string | null | undefined,
    recordingId: string,
    entry?: Pick<PendingTranscription, 'recordingId' | 'transcript'> | null,
): Promise<TranscriptionResult | null> => {
    const inMemory = takeHandedOffTranscript(recordingId);
    if (inMemory) return inMemory;
    let ciphertext = entry?.recordingId === recordingId ? entry.transcript : undefined;
    if (!ciphertext && owner) {
        ciphertext = (await getPendingTranscriptions(owner).catch(() => []))
            .find((item) => item.recordingId === recordingId && item.transcript)?.transcript;
    }
    if (!ciphertext) return null;
    try {
        return parseKept(await decrypt(ciphertext));
    } catch (error) {
        console.warn('[Transcription] A kept transcript could not be read; the recording is transcribed again', error);
        return null;
    }
};
