import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import * as Crypto from 'expo-crypto';
import { drawingVersionText } from '../utils/drawingCheckpointRecovery';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { decrypt, encryptForDevice } from '../crypto/encryption';
import type { DrawingDocument } from '../drawing/drawingFormat';
import type { NotePrivacy } from '../api/notes';
import { createDrawingCheckpointQueue } from '../utils/drawingCheckpointQueue';
import { applyDrawingCheckpointDelta, drawingCheckpointDelta, type DrawingCheckpointDelta } from '../utils/drawingCheckpointDelta';

export type DrawingCheckpoint = {
    version: 1;
    owner: string;
    noteId: string | null;
    variantId: string;
    sessionId: string;
    drawing: DrawingDocument;
    original: DrawingDocument | null;
    /** A digest avoids storing a second copy of large imported pages and old ink. */
    originalFingerprint?: string;
    originalHadContent?: boolean;
    /** Digests of the forms this session wrote into the note itself (on the way to the background). */
    noteVersions?: string[];
    newNote?: {
        title: string;
        content: string;
        storageScope: 'sync' | 'local_only';
        privacy: NotePrivacy;
        protected: boolean;
    };
    updatedAt: number;
};

type Base = { generation: number; checkpoint: DrawingCheckpoint };
type Patch = { generation: number; sequence: number; delta: DrawingCheckpointDelta };
type Cursor = Base & { slot: number; sequence: number; bytes: number };
const fingerprints = new WeakMap<DrawingDocument, Promise<string>>();
export const drawingFingerprint = (doc: DrawingDocument): Promise<string> => {
    let result = fingerprints.get(doc);
    if (!result) {
        result = Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, drawingVersionText(doc));
        fingerprints.set(doc, result);
        void result.catch(() => fingerprints.delete(doc));
    }
    return result;
};

const compactOriginal = async (checkpoint: DrawingCheckpoint): Promise<DrawingCheckpoint> => {
    const original = checkpoint.original;
    if (!original) return checkpoint;
    return {
        ...checkpoint, original: null, originalFingerprint: await drawingFingerprint(original),
        originalHadContent: !!(original.strokes.length || original.texts?.length || original.images?.length),
    };
};

const enqueue = createDrawingCheckpointQueue();
const cursors = new Map<string, Cursor>();
/** Patches after a full copy; then a new full copy is written. */
const MAX_PATCHES = 256;
const key = (owner: string, id: string) => JSON.stringify([owner, id]);
const root = () => {
    if (!FileSystem.documentDirectory) throw new Error('Drawing checkpoint storage unavailable');
    return FileSystem.documentDirectory + 'drawing-checkpoints-v1/';
};
const directory = (owner: string) => root() + encodeURIComponent(owner) + '/';
const base = (owner: string, id: string, slot: number) => directory(owner) + encodeURIComponent(id) + '.' + slot;
const patch = (owner: string, id: string, generation: number, sequence: number) =>
    directory(owner) + encodeURIComponent(id) + '.p' + generation + '.' + sequence;
const native = Platform.OS === 'android'
    ? requireOptionalNativeModule<{
        writeDrawingCheckpoint: (uri: string, ciphertext: string) => Promise<void>;
        removeDrawingCheckpoint: (uri: string) => Promise<void>;
    }>('InkInput')
    : null;

const write = async (path: string, value: unknown): Promise<number> => {
    const ciphertext = await encryptForDevice(JSON.stringify(value));
    if (Platform.OS === 'android') {
        if (!native?.writeDrawingCheckpoint) throw new Error('Durable drawing storage requires an updated native build');
        await native.writeDrawingCheckpoint(path, ciphertext);
    } else {
        await FileSystem.writeAsStringAsync(path, ciphertext);
    }
    return ciphertext.length;
};
const read = async <T,>(path: string): Promise<T | null> => {
    if (!(await FileSystem.getInfoAsync(path)).exists) return null;
    try {
        return JSON.parse(await decrypt(await FileSystem.readAsStringAsync(path))) as T;
    } catch {
        // An interrupted write cannot authenticate. Keep the preceding generation.
        return null;
    }
};
const readLatest = async (owner: string, id: string): Promise<Cursor | null> => {
    const slots = await Promise.all([read<Base>(base(owner, id, 0)), read<Base>(base(owner, id, 1))]);
    const valid = (v: Base | null): v is Base => !!v && Number.isSafeInteger(v.generation)
        && v.checkpoint?.version === 1 && v.checkpoint.owner === owner
        && v.checkpoint.drawing?.id === id && Array.isArray(v.checkpoint.drawing.strokes);
    let cursor: Cursor | null = null;
    slots.forEach((value, slot) => {
        if (valid(value) && (!cursor || value.generation > cursor.generation)) {
            cursor = { ...value, slot, sequence: 0, bytes: 0 };
        }
    });
    if (!cursor) return null;
    const current = cursor as Cursor;
    // Stop at the first missing or damaged patch, preserving the valid prefix.
    for (let sequence = 1; sequence <= MAX_PATCHES; sequence++) {
        const p = await read<Patch>(patch(owner, id, current.generation, sequence));
        if (!p || p.generation !== current.generation || p.sequence !== sequence) break;
        try {
            current.checkpoint = applyDrawingCheckpointDelta(current.checkpoint, p.delta);
            current.sequence = sequence;
        } catch { break; }
    }
    return current;
};

/** Base files alternate. Small encrypted patches avoid repeatedly serializing PDFs and old ink. */
export const saveDrawingCheckpoint = (checkpoint: DrawingCheckpoint): Promise<void> => {
    if (!checkpoint.owner || !checkpoint.drawing.id) return Promise.reject(new Error('Missing checkpoint identity'));
    const { owner } = checkpoint;
    const id = checkpoint.drawing.id;
    return enqueue(async () => {
        checkpoint = await compactOriginal(checkpoint);
        await FileSystem.makeDirectoryAsync(directory(owner), { intermediates: true });
        const k = key(owner, id);
        const previous = cursors.get(k) ?? await readLatest(owner, id);
        if (!previous || previous.sequence >= MAX_PATCHES || previous.bytes >= 4 * 1024 * 1024) {
            const generation = (previous?.generation ?? 0) + 1;
            const slot = previous ? 1 - previous.slot : 0;
            await write(base(owner, id, slot), { generation, checkpoint } satisfies Base);
            cursors.set(k, { generation, checkpoint, slot, sequence: 0, bytes: 0 });
            if (previous) {
                // The new base is durable before old patches are removed.
                await Promise.all(Array.from({ length: previous.sequence }, (_, index) =>
                    FileSystem.deleteAsync(patch(owner, id, previous.generation, index + 1), { idempotent: true }).catch(() => undefined)));
            }
            return;
        }
        const delta = drawingCheckpointDelta(previous.checkpoint, checkpoint);
        const sequence = previous.sequence + 1;
        const bytes = await write(patch(owner, id, previous.generation, sequence), {
            generation: previous.generation, sequence, delta,
        } satisfies Patch);
        cursors.set(k, { ...previous, checkpoint, sequence, bytes: previous.bytes + bytes });
    });
};

export const removeDrawingCheckpoint = (owner: string, id: string, sessionId?: string): Promise<void> => enqueue(async () => {
    const k = key(owner, id);
    if (sessionId) {
        const current = cursors.get(k) ?? await readLatest(owner, id);
        if (current && current.checkpoint.sessionId !== sessionId) return;
    }
    cursors.delete(k);
    if (Platform.OS === 'android') {
        if (!native?.removeDrawingCheckpoint) throw new Error('Durable drawing storage requires an updated native build');
        await native.removeDrawingCheckpoint(base(owner, id, 0));
        return;
    }
    const dir = directory(owner);
    if (!(await FileSystem.getInfoAsync(dir)).exists) return;
    const stem = encodeURIComponent(id);
    const names = (await FileSystem.readDirectoryAsync(dir)).filter(name =>
        name === stem + '.0' || name === stem + '.1' || name.startsWith(stem + '.p'));
    await Promise.all(names.map(name => FileSystem.deleteAsync(dir + name, { idempotent: true })));
});

export const listDrawingCheckpoints = (owner: string): Promise<DrawingCheckpoint[]> => enqueue(async () => {
    const dir = directory(owner);
    if (!(await FileSystem.getInfoAsync(dir)).exists) return [];
    const names = await FileSystem.readDirectoryAsync(dir);
    const ids = new Set<string>();
    for (const name of names) {
        if (!/\.[01]$/.test(name)) continue;
        try { ids.add(decodeURIComponent(name.slice(0, -2))); } catch { /* ignore invalid filename */ }
    }
    const result: DrawingCheckpoint[] = [];
    for (const id of ids) {
        const k = key(owner, id);
        const cursor = cursors.get(k) ?? await readLatest(owner, id);
        if (cursor) {
            cursors.set(k, cursor);
            result.push(cursor.checkpoint);
        }
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
});

/** Everything kept for these owners (all of them when omitted), whether it can be read or not. */
export const eraseDrawingCheckpoints = (owners?: readonly string[]): Promise<void> => enqueue(async () => {
    if (!owners) {
        cursors.clear();
        await FileSystem.deleteAsync(root(), { idempotent: true });
        return;
    }
    for (const owner of new Set(owners)) {
        for (const [k, cursor] of cursors) if (cursor.checkpoint.owner === owner) cursors.delete(k);
        await FileSystem.deleteAsync(directory(owner), { idempotent: true });
    }
});
