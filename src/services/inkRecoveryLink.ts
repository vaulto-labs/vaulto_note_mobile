import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { decrypt, encryptForDevice, V3_DEVICE_PREFIX } from '../crypto/encryption';

export type InkRecoveryLink = {
    owner: string;
    noteId: string;
    drawingId: string;
    variantId: string;
    sessionId: string;
    index: number;
    recordingId: string;
    source: string;
};

// Expo creates recording-<UUID>. The audio extension may change during remux.
const SOURCE = /^(recording-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(m4a|aac)$/i;
const LINK = /^(recording-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.link$/i;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const stem = (source: string): string => {
    const match = typeof source === 'string' ? SOURCE.exec(source) : null;
    if (!match) throw new Error('Invalid ink recording source');
    return match[1].toLowerCase();
};
const canonicalSource = (source: string): string => stem(source) + '.m4a';
const directory = (): string => {
    if (!FileSystem.documentDirectory) throw new Error('Ink recovery storage unavailable');
    return FileSystem.documentDirectory + 'drawing-checkpoints-v1/.links/';
};
const path = (source: string): string => directory() + stem(source) + '.link';
const validLink = (value: unknown): value is InkRecoveryLink => {
    if (!value || typeof value !== 'object') return false;
    const link = value as Partial<InkRecoveryLink>;
    return [link.owner, link.noteId, link.drawingId, link.variantId, link.sessionId, link.recordingId]
        .every(v => typeof v === 'string' && v.length > 0)
        && Number.isSafeInteger(link.index) && (link.index as number) >= 0
        && typeof link.source === 'string' && SOURCE.test(link.source) && canonicalSource(link.source) === link.source;
};

// Serialize writes, reads and sweeps so a cleanup cannot race a new binding.
let queue: Promise<unknown> = Promise.resolve();
const enqueue = <T,>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => undefined).then(operation);
    queue = next.catch(() => undefined);
    return next;
};

const read = async (source: string): Promise<InkRecoveryLink | null> => {
    const file = path(source);
    if (!(await FileSystem.getInfoAsync(file)).exists) return null;
    const ciphertext = await FileSystem.readAsStringAsync(file);
    // decrypt() accepts legacy plaintext, which is never valid for a link.
    if (!ciphertext.startsWith(V3_DEVICE_PREFIX)) throw new Error('Invalid ink recovery ciphertext');
    const value: unknown = JSON.parse(await decrypt(ciphertext));
    if (!validLink(value) || value.source !== canonicalSource(source)) throw new Error('Invalid ink recovery link');
    return value;
};

export const readInkRecoveryLink = (source: string): Promise<InkRecoveryLink | null> => enqueue(() => read(source));

export const writeInkRecoveryLink = (link: InkRecoveryLink): Promise<void> => enqueue(async () => {
    if (!validLink(link)) throw new Error('Invalid ink recovery link');
    const previous = await read(link.source);
    if (previous) {
        if (previous.owner !== link.owner || previous.noteId !== link.noteId || previous.drawingId !== link.drawingId
            || previous.variantId !== link.variantId || previous.sessionId !== link.sessionId
            || previous.index !== link.index || previous.recordingId !== link.recordingId) {
            throw new Error('Ink recovery source already bound');
        }
        return;
    }
    await FileSystem.makeDirectoryAsync(directory(), { intermediates: true });
    const ciphertext = await encryptForDevice(JSON.stringify(link));
    const file = path(link.source);
    if (Platform.OS === 'android') {
        const native = requireOptionalNativeModule<{ writeDrawingCheckpoint: (uri: string, ciphertext: string) => Promise<void> }>('InkInput');
        if (!native?.writeDrawingCheckpoint) throw new Error('Durable ink recovery storage unavailable');
        await native.writeDrawingCheckpoint(file, ciphertext);
    } else {
        await FileSystem.writeAsStringAsync(file, ciphertext);
    }
});

/** Every readable link of this owner, or of one drawing. A damaged one is left to the sweep. */
export const listInkRecoveryLinks = (owner: string, drawingId?: string): Promise<InkRecoveryLink[]> => enqueue(async () => {
    const dir = directory();
    if (!(await FileSystem.getInfoAsync(dir)).exists) return [];
    const links: InkRecoveryLink[] = [];
    for (const name of await FileSystem.readDirectoryAsync(dir)) {
        const match = LINK.exec(name);
        const link = match ? await read(match[1] + '.m4a').catch(() => null) : null;
        if (link && link.owner === owner && (!drawingId || link.drawingId === drawingId)) links.push(link);
    }
    return links;
});

export const removeInkRecoveryLink = (source: string): Promise<void> => enqueue(async () => {
    await FileSystem.deleteAsync(path(source), { idempotent: true });
});

export const sweepInkRecoveryLinks = (existing: ReadonlySet<string>): Promise<void> => enqueue(async () => {
    const dir = directory();
    if (!(await FileSystem.getInfoAsync(dir)).exists) return;
    const present = new Set<string>();
    for (const name of existing) if (SOURCE.test(name)) present.add(stem(name));
    for (const name of await FileSystem.readDirectoryAsync(dir)) {
        const match = LINK.exec(name);
        if (!match || present.has(match[1].toLowerCase())) continue;
        const file = dir + name;
        const info = await FileSystem.getInfoAsync(file);
        const modified = info.exists && 'modificationTime' in info ? info.modificationTime : null;
        if (typeof modified === 'number' && modified > 0 && Date.now() - modified * 1000 > WEEK_MS) {
            await FileSystem.deleteAsync(file, { idempotent: true });
        }
    }
});
