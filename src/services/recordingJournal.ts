import AsyncStorage from '@react-native-async-storage/async-storage';
import {
    fileNameOf,
    parseRecoveryState,
    withHandled,
    withJoin,
    withSessionFile,
    type RecordingSession,
    withSessionMode,
    type RecordingMode,
    type RecoveryState,
} from '../utils/recordingRecovery';

/**
 * Which recorder files belong to which recording, and which of them a note
 * already holds: what lets an interrupted recording be offered back after the
 * app was killed (see utils/recordingRecovery). Writes are queued, so a part
 * added while another write is under way is not lost.
 */
const KEY = 'vaulto_recording_recovery_v1';

let queue: Promise<unknown> = Promise.resolve();

export const loadRecoveryState = async (): Promise<RecoveryState> => {
    await queue.catch(() => undefined);
    return parseRecoveryState(await AsyncStorage.getItem(KEY).catch(() => null));
};

export const updateRecoveryState = (change: (state: RecoveryState) => RecoveryState): Promise<void> => {
    const next = queue.catch(() => undefined).then(async () => {
        const state = parseRecoveryState(await AsyncStorage.getItem(KEY));
        await AsyncStorage.setItem(KEY, JSON.stringify(change(state)));
    });
    queue = next.catch((error) => console.warn('[RecordingJournal] Could not update', error));
    return queue as Promise<void>;
};

/** The recorder started writing a file (a new recording, or a meeting's next part). */
export const noteRecordingPart = (
    session: Omit<RecordingSession, 'files'>,
    uri: string,
): Promise<void> => updateRecoveryState((state) => withSessionFile(state, session, fileNameOf(uri)));

/** These recorder files are stored in a note, discarded, or decided about. */
export const noteRecordingHandled = (uris: Array<string | null | undefined>): Promise<void> => {
    const names = uris.filter((u): u is string => !!u).map(fileNameOf);
    if (!names.length) return Promise.resolve();
    return updateRecoveryState((state) => withHandled(state, names, Date.now()));
};

/**
 * The recording became a meeting (or back) while it was running: the "Meeting"
 * switch, "Continue as a meeting". Its recovery follows the new mode.
 */
export const noteRecordingMode = (sessionId: string, mode: RecordingMode): Promise<void> =>
    updateRecoveryState((state) => withSessionMode(state, sessionId, mode));

/** `joinedUri` was made from these recorder parts: storing it stores them. */
export const noteRecordingJoin = (joinedUri: string, partUris: string[]): Promise<void> => {
    const parts = partUris.filter(Boolean).map(fileNameOf);
    if (!joinedUri || !parts.length) return Promise.resolve();
    return updateRecoveryState((state) => withJoin(state, fileNameOf(joinedUri), parts, Date.now()));
};
