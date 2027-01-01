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
import { LONG_MEETING_PART_SECONDS, OVERGROWN_NOTE_SECONDS } from '../utils/recordingClock';
import { AudioService } from './AudioService';
import { Sound } from './audioPlayback';
import { loadRecoveryState, updateRecoveryState } from './recordingJournal';
import { journaledIntakeSources } from './recordingIntake';
import { currentLocalOwner } from '../utils/localOwner';
import { listDrawingCheckpoints } from './drawingCheckpointStore';
import { restoreInkDrawings, storeRecoveredRecording, unfinishedInkLinks, type RestoreContext } from './inkRecovery';
import { sweepInkRecoveryLinks } from './inkRecoveryLink';

/**
 * At start-up: a recording cut off by the app being killed (the system, a
 * crash, a swipe from recents) becomes a note by itself. The user is asked -
 * "Save as a note" or "Delete" - only if that fails. Only the parts that play are
 * saved. Android drawing audio can be remuxed up to its last complete frame.
 * An unfinished drawing goes back into its note first, with its sound and
 * without a question (services/inkRecovery).
 */

const recorderDir = (): string | null => (FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}${recorderFolder(Platform.OS)}` : null);
const launchedAt = Date.now();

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
 * `pieces`: the same audio with long parts cut up for the transcript.
 */
const saveAsNote = async (uris: string[], sources: string[], seconds: number, pieces: string[] = uris) => {
    let uri = uris[0];
    const meeting = pieces.length > 1;
    if (uris.length > 1) {
        try {
            uri = await AudioService.concatSegments(uris);
        } catch (error) {
            // Don't consume the other originals for a note that can only play
            // the first. Offer each of them separately on the next launch.
            console.warn('[RecordingRecovery] Could not join the parts', error);
            const duration = await playableMs(uris[0]);
            if (duration) await saveAsNote([uris[0]], [uris[0]], Math.round(duration / 1000));
            return;
        }
    }
    navigationRef.dispatch(StackActions.push('NoteEdit', {
        initialRecording: {
            uri,
            duration: seconds,
            mimeType: 'audio/m4a',
            ...(meeting ? { meeting: true, segments: pieces } : {}),
            recoveredFrom: sources,
        },
        initialTranscribe: true,
        // Recovered speech is plain text, never voice commands.
        initialDictateOnly: true,
    }));
};

type RecoveryContext = { userId: string | null } & Omit<RestoreContext, 'owner'>;

/** Shorter leftovers are a slip of the finger, as in the recorder (VoiceRecorder's QUIET_KEEP_MIN_SECONDS). */
const MIN_RECOVERED_SECONDS = 3;

const recoverInterruptedRecordings = async (ctx: RecoveryContext | null) => {
    const dir = recorderDir();
    if (!dir) return;
    const owner = ctx?.userId ? currentLocalOwner(ctx.userId) : null;
    // The sound of a drawing that has to wait comes back with it, not as a note of its own.
    const withDrawing = new Set<string>();
    if (ctx && owner) {
        await restoreInkDrawings({ ...ctx, owner });
        for (const checkpoint of await listDrawingCheckpoints(owner)) {
            for (const link of await unfinishedInkLinks(checkpoint)) withDrawing.add(link.source);
        }
    }
    const now = Date.now();
    const activeAtStart = AudioService.getFilesRecordedThisRun();
    const raw = await listRecorderFiles(dir);
    const closed = new Set<string>();
    const streams = new Map<string, RawAudioFile>();
    // Recorded with the screen off, a part can be an hour long (utils/recordingClock).
    const cut = new Map<string, string[]>();
    // The pieces are plain sound in the cache: whatever did not take them over, they go.
    const dropPieces = async (names: string[]) => {
        for (const name of names) {
            await deleteFiles(cut.get(name) ?? []);
            cut.delete(name);
        }
    };
    const worthCutting = async (uri: string) => {
        const length = await playableMs(uri);
        return length === null || length > LONG_MEETING_PART_SECONDS * 1000;
    };
    for (const file of raw) {
        if (Platform.OS !== 'android' || !/^recording-[\w-]+\.aac$/.test(file.name)) continue;
        const output = file.name.replace(/\.aac$/, '.m4a');
        if (withDrawing.has(output)) continue;
        streams.set(output, file);
        if (activeAtStart.has(file.name) || AudioService.getFilesRecordedThisRun().has(file.name)) continue;
        try {
            const { segments } = await AudioService.closeInkStream(dir + file.name, worthCutting);
            if (segments) cut.set(output, segments);
            closed.add(output);
        } catch (error) {
            // A failed remux keeps the original. Never send an unfinished ADTS
            // stream to the ordinary M4A intake or delete it as a broken part.
            console.warn('[RecordingRecovery] Could not recover drawing audio', error);
        }
    }
    const files = (streams.size ? await listRecorderFiles(dir) : raw)
        .filter((f) => !streams.has(f.name.replace(/\.aac$/, '.m4a')) || !f.name.endsWith('.aac'))
        .map((f) => ({ ...f, modifiedMs: streams.get(f.name)?.modifiedMs || f.modifiedMs }));
    await updateRecoveryState((state) => {
        // A stream that is still recording, did not convert this time or waits for
        // its drawing counts under its final name: its session says how private the
        // note is, and without it the recording came back as an ordinary one.
        const existing = new Set([...files, ...raw].map((f) => f.name).concat([...AudioService.getFilesRecordedThisRun()])
            .flatMap((name) => [name, name.replace(/\.aac$/, '.m4a')]));
        return pruneRecoveryState(state, existing, now);
    });
    const state = await loadRecoveryState();
    // A journal entry from a previous process is closed even when restarted
    // immediately. A cold-start-only scan used to skip it for 2 min (and on iOS
    // to split a meeting: its older parts were taken, the newest left out).
    for (const s of state.sessions) {
        if (s.startedAt < launchedAt) s.files.forEach(name => closed.add(name));
    }
    await sweepInkRecoveryLinks(new Set(raw.map((file) => file.name))).catch(() => undefined);
    const groups = withoutJournaledGroups(
        findRecoveryGroups(files, state, now, AudioService.getFilesRecordedThisRun(), closed),
        await journaledIntakeSources().catch(() => []),
    ).filter((group) => !group.files.some((name) => withDrawing.has(name.replace(/\.aac$/, '.m4a'))));

    await dropPieces([...cut.keys()].filter((name) => !groups.some((group) => group.files.includes(name))));
    if (!groups.length) return;

    for (let attempt = 0; attempt < 50 && !navigationRef.isReady(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const group of groups) {
        const uris = group.files.map((name) => `${dir}${name}`);
        const durations: Array<number | null> = [];
        for (const uri of uris) durations.push(await playableMs(uri));
        const { playable, seconds } = playableParts(group.files, durations);
        // Nothing plays: nothing to offer (kept until the weekly limit, then swept).
        if (!playable.length) continue;
        // Recorded again in the meantime: these could be in use now.
        const active = AudioService.getFilesRecordedThisRun();
        if (group.files.some((name) => active.has(name))) continue;
        // Read again right before asking: the intake recovery runs at the same
        // time and finishes these itself (or has just done so and deleted them).
        if (!withoutJournaledGroups([group], await journaledIntakeSources().catch(() => [])).length) continue;
        if (!(await filesExist(uris))) continue;

        if (seconds < MIN_RECOVERED_SECONDS) {
            await updateRecoveryState((s) => withHandled(s, group.files, Date.now()));
            continue;
        }
        const parts = playable.map((name) => `${dir}${name}`);
        const longSeconds = group.meeting ? LONG_MEETING_PART_SECONDS : OVERGROWN_NOTE_SECONDS;
        const pieces = playable.flatMap((name) => {
            const long = (durations[group.files.indexOf(name)] ?? 0) > longSeconds * 1000;
            return (long && cut.get(name)) || [`${dir}${name}`];
        });
        // Where it was recorded is not known (an older version): asked, as before.
        if (group.note) try {
            if (!ctx || !owner) throw new Error('No account yet');
            const uri = parts.length > 1 ? await AudioService.concatSegments(parts) : parts[0];
            const whole = await storeRecoveredRecording({ ...ctx, owner }, { source: playable[0], uri, duration: seconds, parts: pieces, note: group.note });
            if (!whole) continue;
            await deleteFiles(pieces.filter((piece) => !parts.includes(piece)));
            // Parts that did not play may play next time (a failed probe can be transient).
            await updateRecoveryState((s) => withHandled(s, playable, Date.now()));
            continue;
        } catch (error) {
            console.warn('[RecordingRecovery] Could not save the recording by itself', error);
            // Never offered as an ordinary note: tried again at the next start.
            if (group.note.protected || group.note.scope === 'local_only' || group.note.privacy === 'hidden') continue;
        }

        const choice = await ask(group, seconds);
        if (choice === 'later') continue;
        if (choice === 'delete') {
            await deleteFiles(uris);
            await updateRecoveryState((s) => withHandled(s, group.files, Date.now()));
            continue;
        }
        // A failed probe can be transient. Keep unplayed parts eligible for a retry.
        // Every file of the group (and the join) is marked as handled when the
        // note stores the recording (NoteEditScreen, AudioService.saveAudioFile):
        // if the app dies before that, they are offered again next time.
        const playableUris = playable.map((name) => `${dir}${name}`);
        // The note transcribes them and removes them itself.
        for (const name of playable) if (pieces.includes(cut.get(name)?.[0] ?? '')) cut.delete(name);
        await saveAsNote(playableUris, playableUris, seconds, pieces);
    }
    await dropPieces([...cut.keys()]);
};

let started = false;

/** Runs once per app start, after the notes are loaded and the app is unlocked. */
export const useRecordingRecovery = (ready: boolean, ctx: RecoveryContext) => {
    useEffect(() => {
        if (!ready || started || Platform.OS === 'web') return;
        started = true;
        void recoverInterruptedRecordings(ctx).catch((error) => {
            console.warn('[RecordingRecovery] Could not check for interrupted recordings', error);
        });
        // The functions are read when it runs, once.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready]);
};
