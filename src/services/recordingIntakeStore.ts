import AsyncStorage from '@react-native-async-storage/async-storage';
import { parseIntakeJournal, type IntakeEntry } from '../utils/recordingIntake';

/** Where services/recordingIntake keeps its journal; one operation at a time. */
const KEY = 'vaulto_recording_intake_v1';

let writes: Promise<unknown> = Promise.resolve();
export const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = writes.then(operation, operation);
    writes = result.catch(() => undefined);
    return result;
};
export const readIntakes = async (): Promise<IntakeEntry[]> => parseIntakeJournal(await AsyncStorage.getItem(KEY));
export const writeIntakes = async (entries: IntakeEntry[]) => {
    if (entries.length) await AsyncStorage.setItem(KEY, JSON.stringify(entries));
    else await AsyncStorage.removeItem(KEY);
};

/**
 * "Delete from device": entries of these ids (one account may have had several
 * on this phone; none: everybody's), and those no account has yet, go;
 * without this they became a note of whoever came next. Returns what stays.
 */
export const eraseIntakes = (owners?: readonly string[]): Promise<IntakeEntry[]> => serialized(async () => {
    const kept = owners ? (await readIntakes()).filter((entry) => entry.owner && !owners.includes(entry.owner)) : [];
    await writeIntakes(kept);
    return kept;
});
