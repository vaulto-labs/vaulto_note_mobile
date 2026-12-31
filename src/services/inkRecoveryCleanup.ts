import { Platform } from 'react-native';
import { eraseDrawingCheckpoints, listDrawingCheckpoints, removeDrawingCheckpoint, saveDrawingCheckpoint } from './drawingCheckpointStore';
import { listInkRecoveryLinks, removeInkRecoveryLink, writeInkRecoveryLink } from './inkRecoveryLink';

/**
 * The recovery copies of drawings follow the notes they belong to: gone with
 * the account's data and with a note deleted for good, moved with a guest's
 * notes. Kept apart from inkRecovery.ts, which reads the database.
 */

/** The drawing is stored in its note, or was discarded. */
export const forgetInkRecovery = async (owner: string, drawingId: string, sessionId?: string): Promise<void> => {
    await removeDrawingCheckpoint(owner, drawingId, sessionId);
    for (const link of await listInkRecoveryLinks(owner, drawingId)) {
        if (!sessionId || link.sessionId === sessionId) await removeInkRecoveryLink(link.source);
    }
};

export const eraseInkRecovery = async (owners?: readonly string[]): Promise<void> => {
    if (Platform.OS === 'web') return;
    for (const owner of owners ?? []) {
        for (const link of await listInkRecoveryLinks(owner)) await removeInkRecoveryLink(link.source);
    }
    await eraseDrawingCheckpoints(owners);
};

export const eraseInkRecoveryForNotes = async (owner: string, noteIds: readonly string[]): Promise<void> => {
    if (Platform.OS === 'web' || !noteIds.length) return;
    for (const checkpoint of await listDrawingCheckpoints(owner)) {
        if (checkpoint.noteId && noteIds.includes(checkpoint.noteId)) await removeDrawingCheckpoint(owner, checkpoint.drawing.id);
    }
    for (const link of await listInkRecoveryLinks(owner)) {
        if (noteIds.includes(link.noteId)) await removeInkRecoveryLink(link.source);
    }
};

/** A guest's notes moved to another id: an unfinished drawing is looked for under that one. */
export const moveInkRecovery = async (from: string, to: string): Promise<void> => {
    if (Platform.OS === 'web') return;
    for (const link of await listInkRecoveryLinks(from)) {
        await removeInkRecoveryLink(link.source);
        await writeInkRecoveryLink({ ...link, owner: to });
    }
    const present = new Map((await listDrawingCheckpoints(to)).map((item) => [item.drawing.id, item.updatedAt]));
    for (const checkpoint of await listDrawingCheckpoints(from)) {
        // The open canvas may already have written a newer one under the new id.
        if ((present.get(checkpoint.drawing.id) ?? 0) < checkpoint.updatedAt) await saveDrawingCheckpoint({ ...checkpoint, owner: to });
        await removeDrawingCheckpoint(from, checkpoint.drawing.id);
    }
};
