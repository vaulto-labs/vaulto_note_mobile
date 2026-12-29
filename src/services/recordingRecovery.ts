import { useEffect } from 'react';
import { Platform } from 'react-native';
import { StackActions } from '@react-navigation/native';
import * as FileSystem from 'expo-file-system/legacy';
import i18n from '../i18n';
import { appAlert } from '../components/AppAlert';
import { navigationRef } from '../navigation/deepLinks';
import { formatAppDate } from '../utils/dateFormat';
import { formatClock } from '../utils/audioSeek';
import {
    findRecoveryGroups,
    playableParts,
    pruneRecoveryState,
    recorderFolder,
    withHandled,
    withoutJournaledGroups,
    type RawAudioFile,
    type RecoveryGroup,
} from '../utils/recordingRecovery';
import { AudioService } from './AudioService';
import { Sound } from './audioPlayback';
import { loadRecoveryState, updateRecoveryState } from './recordingJournal';
import { journaledIntakeSources } from './recordingIntake';

/**
 * At start-up: a recording cut off by the app being killed (the system, a
 * crash, a swipe from recents) is offered back - "Save as a note" or "Delete" -
 * instead of being swept away unseen a day later. Only the parts that play are
 * saved: a meeting keeps every finished part; the part being written when the
 * app died (and a plain note, which is one file) has no index and cannot be
 * played. See utils/recordingRecovery for the rules.
 */

const recorderDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}${recorderFolder(Platform.OS)}` : null);

const listRecorderFiles = async (dir: string): Promise<RawAudioFile[]> => {
    const info = await FileSystem.getInfoAsync(dir).catch(() => null);
    if (!info?.exists) return [];
    const names = await FileSystem.readDirectoryAsync(dir).catch(() => [] as string[]);
    const files: RawAudioFile[] = [];
    for (const name of names) {
        const stat = await FileSystem.getInfoAsync(`${dir}${name}`).catch(() => null);
        const modifiedMs = stat && stat.exists && 'modificationTime' in stat ? (stat.modificationTime || 0) * 1000 : 0;
        files.push({ name, modifiedMs });
    }
    return files;
};

/** Length in ms, or null when the file does not play (a part cut off mid-write). */
const playableMs = async (uri: string): Promise<number | null> => {
    try {
        const { sound, status } = await Sound.createAsync({ uri });
        await sound.unloadAsync();
        return status.isLoaded && status.durationMillis ? status.durationMillis : null;
    } catch {
        return null;
    }
};

type Choice = 'save' | 'delete' | 'later';

const ask = (group: RecoveryGroup, seconds: number): Promise<Choice> => new Promise((resolve) => {
    const t = i18n.t.bind(i18n);
    const language = i18n.language;
    const started = new Date(group.startedAt);
    let time = '';
    try {
        time = started.toLocaleTimeString(language || undefined, { hour: '2-digit', minute: '2-digit' });
    } catch {
        time = started.toLocaleTimeString();
    }
    const when = `${formatAppDate(started, language)}, ${time}`;
    appAlert(
        t('recovery.title', 'Unfinished recording found'),
        t(group.meeting ? 'recovery.messageMeeting' : 'recovery.message', {
            defaultValue: group.meeting
                ? 'The app was closed while recording a meeting ({{when}}). {{length}} of it can be saved.'
                : 'The app was closed while recording ({{when}}). {{length}} of it can be saved.',
            when,
            length: formatClock(seconds),
        }),
        [
            { text: t('recovery.later', 'Later'), style: 'cancel', onPress: () => resolve('later') },
            { text: t('recovery.delete', 'Delete'), style: 'destructive', onPress: () => resolve('delete') },
            { text: t('recovery.save', 'Save as note'), onPress: () => resolve('save') },
        ],
        { cancelable: true, onDismiss: () => resolve('later') },
    );
});

const filesExist = async (uris: string[]): Promise<boolean> => {
    for (const uri of uris) {
        const info = await FileSystem.getInfoAsync(uri).catch(() => null);
        if (!info?.exists) return false;
    }
    return true;
};

const deleteFiles = async (uris: string[]) => {
    for (const uri of uris) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
};

/**
 * Hands the playable parts to the usual recording flow (stored, then
 * transcribed). Several parts are a meeting (summary, per-part transcription)
 * whatever the journal said: only a meeting is recorded in parts.
 * `sources`: every file of the group, marked as handled once the note stores it.
 */
const saveAsNote = async (uris: string[], sources: string[], seconds: number) => {
    let uri = uris[0];
    const meeting = uris.length > 1;
    if (uris.length > 1) {
        try {
            uri = await AudioService.concatSegments(uris);
        } catch (error) {
            // Every part is still transcribed; the card plays the first.
            console.warn('[RecordingRecovery] Could not join the parts', error);
        }
    }
    navigationRef.dispatch(StackActions.push('NoteEdit', {
        initialRecording: {
            uri,
            duration: seconds,
            mimeType: 'audio/m4a',
            ...(meeting ? { meeting: true, segments: uris } : {}),
            recoveredFrom: sources,
        },
        initialTranscribe: true,
        // Recovered speech is plain text, never voice commands.
        initialDictateOnly: true,
    }));
};

const recoverInterruptedRecordings = async () => {
    const dir = recorderDir();
    if (!dir) return;
    const now = Date.now();
    const files = await listRecorderFiles(dir);
    const existing = new Set(files.map((f) => f.name));
    await updateRecoveryState((state) => pruneRecoveryState(state, existing, now));
    const state = await loadRecoveryState();
    const groups = withoutJournaledGroups(
        findRecoveryGroups(files, state, now, AudioService.getFilesRecordedThisRun()),
        await journaledIntakeSources().catch(() => []),
    );
    if (!groups.length) return;

    for (let attempt = 0; attempt < 50 && !navigationRef.isReady(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const group of groups) {
        const uris = group.files.map((name) => `${dir}${name}`);
        const durations: Array<number | null> = [];
        for (const uri of uris) durations.push(await playableMs(uri));
        const { playable, broken, seconds } = playableParts(group.files, durations);
        // Nothing plays: nothing to offer (kept until the weekly limit, then swept).
        if (!playable.length) continue;
        // Recorded again in the meantime: these could be in use now.
        const active = AudioService.getFilesRecordedThisRun();
        if (group.files.some((name) => active.has(name))) continue;
        // Read again right before asking: the intake recovery runs at the same
        // time and finishes these itself (or has just done so and deleted them).
        if (!withoutJournaledGroups([group], await journaledIntakeSources().catch(() => [])).length) continue;
        if (!(await filesExist(uris))) continue;

        const choice = await ask(group, seconds);
        if (choice === 'later') continue;
        const brokenUris = broken.map((name) => `${dir}${name}`);
        if (choice === 'delete') {
            await deleteFiles(uris);
            await updateRecoveryState((s) => withHandled(s, group.files, Date.now()));
            continue;
        }
        // The part cut off mid-write cannot be played or repaired here.
        await deleteFiles(brokenUris);
        await updateRecoveryState((s) => withHandled(s, broken, Date.now()));
        // Every file of the group (and the join) is marked as handled when the
        // note stores the recording (NoteEditScreen, AudioService.saveAudioFile):
        // if the app dies before that, they are offered again next time.
        await saveAsNote(playable.map((name) => `${dir}${name}`), uris, seconds);
    }
};

let started = false;

/** Runs once per app start, after the notes are loaded and the app is unlocked. */
export const useRecordingRecovery = (ready: boolean) => {
    useEffect(() => {
        if (!ready || started || Platform.OS === 'web') return;
        started = true;
        void recoverInterruptedRecordings().catch((error) => {
            console.warn('[RecordingRecovery] Could not check for interrupted recordings', error);
        });
    }, [ready]);
};
