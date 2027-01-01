import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { deleteWhenUnused } from '../utils/filesInUse';

/**
 * Everything the app writes unencrypted outside its database, and when it goes.
 * Each writer deletes its own file; these sweeps are for what stays when the
 * process is killed first, and for "Delete from device".
 *
 * Cache root:
 *   <prefix>_<time>_<n>.<audio>|.decrypting   AudioService.readAudioFile: preview, phrase, inkplay, embed, temp, transcription_<id>
 *   audioup_*.bin, audiodl_*.bin              SyncService (plain audio without E2EE)
 *   temp_<uuid>.pcm                           speech recognition (patches/expo-speech-recognition)
 *   meeting_<time>.m4a                        joined meeting parts (AudioService.sweepStaleRawAudio: a day)
 *   <title>_<date>.md, Vaulto notes*.zip      exports, handed to another app
 *   ReactNative-snapshot-image*.png           "Share as image" (the library clears them at start)
 *   Audio/.remux_*.tmp                        a recording being closed (AudioConcatModule.kt)
 * Folders: see below. files/incoming: shared audio on its way into a note.
 */
const AUDIO = '(?:m4a|wav|mp3|aac|ogg|flac|webm|amr)';
const DECRYPTED_COPY = new RegExp(`^(?!meeting_|shared_)[a-z0-9_-]+_\\d{13}(?:_\\d+)?\\.(?:${AUDIO}|decrypting)$`, 'i');
const SYNC_COPY = /^audio(?:up|dl)_.+\.bin$/;
const SPEECH_COPY = /^temp_[0-9a-f-]{36}\.pcm$/i;
const EXPORT = /^(?:.*_\d{4}-\d{2}-\d{2}\.md|Vaulto(?:-|%20| )notes.*\.zip|ReactNative-snapshot-image.*)$/i;
const REMUX = /^\.remux_.*\.tmp$/;
const MEETING = new RegExp(`^(?:meeting|diag)_.*\\.${AUDIO}$`, 'i');

/** Read only by the process that wrote them. */
const OWN_FOLDERS = ['whisper-audio', 'pdf-pages', 'ImageManipulator', 'ImagePicker', 'DocumentPicker'];
/** Handed to another app, which may still be reading. */
const SHARED_FOLDERS = ['share'];
/** With rules of their own while the account stays (sweepStaleRawAudio, recordingRecovery). */
const OTHER_FOLDERS = ['shared', 'audio-share', 'export-tmp'];

/** How long a file handed to another app stays: that app may upload it for a while. */
export const SHARED_FILE_KEEP_MS = 60 * 60 * 1000;

const list = (dir: string): Promise<string[]> => FileSystem.readDirectoryAsync(dir).catch(() => [] as string[]);

const modifiedMs = async (uri: string): Promise<number> => {
    const info = await FileSystem.getInfoAsync(uri).catch(() => null);
    return info?.exists && 'modificationTime' in info ? (info.modificationTime || 0) * 1000 : 0;
};

const handedOut = new Set<string>();

/** After the share sheet: the file goes an hour later, at the first start after that, or with the account's data. */
export const deleteSharedFileLater = (uri: string): void => {
    handedOut.add(uri);
    const timer = setTimeout(() => {
        handedOut.delete(uri);
        void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    }, SHARED_FILE_KEEP_MS);
    (timer as { unref?: () => void }).unref?.();
};

/**
 * Once per start, after the first screen: what a killed run left behind.
 * `startedAt` is when this run began; anything newer is its own work.
 */
export const sweepLeftoverFiles = async (startedAt: number, now: number = Date.now()): Promise<number> => {
    const cache = FileSystem.cacheDirectory;
    if (Platform.OS === 'web' || !cache) return 0;
    let removed = 0;
    const sweep = async (dir: string, name: string, before: number) => {
        const uri = `${dir}${encodeURIComponent(name)}`;
        const modified = await modifiedMs(uri);
        // An unknown time is left alone: it could be in use.
        if (modified && modified < before && await deleteWhenUnused(uri)) removed += 1;
    };
    const sharedBefore = Math.min(startedAt, now - SHARED_FILE_KEEP_MS);
    for (const name of await list(cache)) {
        if (DECRYPTED_COPY.test(name) || SYNC_COPY.test(name) || SPEECH_COPY.test(name)) await sweep(cache, name, startedAt);
        else if (EXPORT.test(name)) await sweep(cache, name, sharedBefore);
    }
    for (const folder of OWN_FOLDERS) for (const name of await list(`${cache}${folder}/`)) await sweep(`${cache}${folder}/`, name, startedAt);
    for (const name of await list(`${cache}Audio/`)) if (REMUX.test(name)) await sweep(`${cache}Audio/`, name, startedAt);
    for (const folder of SHARED_FOLDERS) for (const name of await list(`${cache}${folder}/`)) await sweep(`${cache}${folder}/`, name, sharedBefore);
    return removed;
};

/**
 * "Delete from device": all of it, whatever its age. Only a file being played
 * or transcribed this moment waits for that to end (utils/filesInUse).
 * `recording`: the microphone is on, its file is left to the recorder.
 * `keepIncoming`: shared files on their way into another account's note.
 */
export const eraseTemporaryFiles = async (options: { recording?: boolean; keepIncoming?: ReadonlySet<string> } = {}): Promise<void> => {
    const cache = FileSystem.cacheDirectory;
    if (Platform.OS === 'web' || !cache) return;
    for (const uri of handedOut) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    handedOut.clear();
    for (const name of await list(cache)) {
        if ([DECRYPTED_COPY, SYNC_COPY, SPEECH_COPY, EXPORT, MEETING].some((pattern) => pattern.test(name))) {
            await deleteWhenUnused(`${cache}${encodeURIComponent(name)}`);
        }
    }
    const folders = [...OWN_FOLDERS, ...SHARED_FOLDERS, ...OTHER_FOLDERS, ...(options.recording ? [] : ['Audio', 'ExpoAudio'])];
    for (const folder of folders) {
        for (const name of await list(`${cache}${folder}/`)) await deleteWhenUnused(`${cache}${folder}/${encodeURIComponent(name)}`);
    }
    const incoming = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}incoming/` : null;
    if (!incoming) return;
    for (const name of await list(incoming)) {
        if (!options.keepIncoming?.has(name)) await deleteWhenUnused(`${incoming}${encodeURIComponent(name)}`);
    }
};
