/**
 * Recovery of recordings cut off by the app being killed (by the system, a
 * crash or a swipe from recents) while the microphone was on.
 *
 * The recorder writes into the cache (`cache/Audio/`); a file is only playable
 * once the recorder is stopped (the m4a index is written last). Android ink
 * recordings instead use self-contained ADTS frames. The startup scan remuxes
 * the complete frames before grouping them with other files. Leftovers that were
 * never stored in a note are offered back to the user instead of being swept
 * away unseen. Pure, so tests can load it.
 */

/** Leftovers the user has decided about (or that a note already holds) go after a day. */
export const RAW_AUDIO_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Leftovers nobody decided about are offered, and kept, this long. */
export const RECOVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A file written to this recently may still be in use: not offered yet. */
export const RECOVERY_SETTLE_MS = 2 * 60 * 1000;

const RECORDER_OUTPUT = /\.(m4a|aac|mp4|3gp|wav|caf)$/i;

export type RecordingMode = 'note' | 'meeting';

/** How private the note being recorded for is; a recording without it is not made a note unasked. */
export type RecordedNote = {
    protected?: boolean;
    scope?: 'sync' | 'local_only';
    privacy?: 'normal' | 'hidden';
};

/** One recording as it was started: a meeting has several parts, in order. */
export type RecordingSession = {
    id: string;
    startedAt: number;
    mode: RecordingMode;
    /** File names in `cache/Audio/`. */
    files: string[];
    note?: RecordedNote;
};

export type RecoveryState = {
    /** Recordings whose parts are not stored in a note yet. */
    sessions: RecordingSession[];
    /** File name -> when it was stored in a note, discarded or decided about. */
    handled: Record<string, number>;
    /**
     * A file joined from recorder parts (a meeting's `meeting_*.m4a`) -> those
     * parts: storing (or discarding) the join decides about the parts too, so
     * they are not offered back as an unfinished recording.
     */
    joins: Record<string, { files: string[]; at: number }>;
};

export type RawAudioFile = { name: string; modifiedMs: number };

export type RecoveryGroup = {
    /** File names, in recording order. */
    files: string[];
    meeting: boolean;
    startedAt: number;
    /** Known only for a recording the journal holds with it. */
    note?: RecordedNote;
};

export const emptyRecoveryState = (): RecoveryState => ({ sessions: [], handled: {}, joins: {} });

export const fileNameOf = (uri: string): string => {
    const clean = uri.split('?')[0];
    return clean.slice(clean.lastIndexOf('/') + 1);
};

/** The recorder's folder in the cache: expo-audio names it differently on iOS. */
export const recorderFolder = (platform: string): string => (platform === 'ios' ? 'ExpoAudio/' : 'Audio/');

/** An audio file in the recorder's own folder (`recorderFolder`). */
export const isRecorderOutputName = (name: string): boolean => RECORDER_OUTPUT.test(name);

const parseRecordedNote = (value: any): RecordedNote | undefined => (value && typeof value === 'object' ? {
    protected: value.protected === true,
    ...(value.scope === 'sync' || value.scope === 'local_only' ? { scope: value.scope } : {}),
    ...(['normal', 'hidden'].includes(value.privacy) ? { privacy: value.privacy } : {}),
} : undefined);

/** Reads the stored state, tolerating anything malformed. */
export const parseRecoveryState = (raw: string | null | undefined): RecoveryState => {
    if (!raw) return emptyRecoveryState();
    try {
        const value = JSON.parse(raw);
        const sessions = Array.isArray(value?.sessions)
            ? value.sessions.filter((s: any) => s && typeof s.id === 'string' && Array.isArray(s.files))
                .map((s: any): RecordingSession => ({
                    id: s.id,
                    startedAt: Number(s.startedAt) || 0,
                    mode: s.mode === 'meeting' ? 'meeting' : 'note',
                    files: s.files.filter((f: unknown) => typeof f === 'string'),
                    ...(s.note ? { note: parseRecordedNote(s.note) } : {}),
                }))
            : [];
        const handled: Record<string, number> = {};
        if (value?.handled && typeof value.handled === 'object') {
            for (const [name, at] of Object.entries(value.handled)) {
                if (typeof at === 'number' && Number.isFinite(at)) handled[name] = at;
            }
        }
        const joins: RecoveryState['joins'] = {};
        if (value?.joins && typeof value.joins === 'object') {
            for (const [name, join] of Object.entries<any>(value.joins)) {
                if (!join || !Array.isArray(join.files)) continue;
                const files = join.files.filter((f: unknown): f is string => typeof f === 'string');
                if (files.length) joins[name] = { files, at: Number(join.at) || 0 };
            }
        }
        return { sessions, handled, joins };
    } catch {
        return emptyRecoveryState();
    }
};

/** A new part of a recording started (the first part starts the session). */
export const withSessionFile = (
    state: RecoveryState,
    session: Omit<RecordingSession, 'files'>,
    name: string,
): RecoveryState => {
    const existing = state.sessions.find((s) => s.id === session.id);
    const sessions = existing
        ? state.sessions.map((s) => (s.id === session.id && !s.files.includes(name) ? { ...s, files: [...s.files, name] } : s))
        : [...state.sessions, { ...session, files: [name] }];
    return { ...state, sessions };
};

/**
 * The recording turned into another kind while it was running (the "Meeting"
 * switch turned on mid-recording, or "Continue as a meeting"): its later parts
 * and its recovery follow the new mode.
 */
export const withSessionMode = (state: RecoveryState, sessionId: string, mode: RecordingMode): RecoveryState => {
    if (!state.sessions.some((s) => s.id === sessionId && s.mode !== mode)) return state;
    return { ...state, sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, mode } : s)) };
};

/** `joined` was made from these recorder parts (in order). */
export const withJoin = (state: RecoveryState, joined: string, parts: string[], now: number): RecoveryState => {
    const files = parts.filter((f) => f && f !== joined);
    if (!joined || !files.length) return state;
    return { ...state, joins: { ...state.joins, [joined]: { files, at: now } } };
};

/** The names plus the parts any of them was joined from. */
const withJoinedParts = (state: RecoveryState, names: string[]): string[] => {
    const all = new Set(names);
    for (const name of names) state.joins[name]?.files.forEach((f) => all.add(f));
    return [...all];
};

/**
 * The files are in a note now, or the user discarded or decided about them.
 * A join decides about the parts it was made from as well.
 */
export const withHandled = (state: RecoveryState, names: string[], now: number): RecoveryState => {
    if (!names.length) return state;
    const all = withJoinedParts(state, names);
    const set = new Set(all);
    const handled = { ...state.handled };
    for (const name of all) handled[name] = now;
    const sessions = state.sessions
        .map((s) => (s.files.some((f) => set.has(f)) ? { ...s, files: s.files.filter((f) => !set.has(f)) } : s))
        .filter((s) => s.files.length > 0);
    return { ...state, sessions, handled };
};

/** Forgets files that are gone and sessions too old to be offered. */
export const pruneRecoveryState = (state: RecoveryState, existing: Set<string>, now: number): RecoveryState => {
    const handled: Record<string, number> = {};
    for (const [name, at] of Object.entries(state.handled)) {
        // Joins live outside the recorder directory. Keep their decision while
        // their source files exist, including after a crash between journal writes.
        if (existing.has(name) || state.joins[name]?.files.some((file) => existing.has(file))) handled[name] = at;
    }
    const sessions = state.sessions
        .filter((s) => now - s.startedAt <= RECOVERY_MAX_AGE_MS + RAW_AUDIO_MAX_AGE_MS)
        .map((s) => ({ ...s, files: s.files.filter((f) => existing.has(f)) }))
        .filter((s) => s.files.length > 0);
    // A join lives outside the recorder folder: kept while one of its parts is.
    const joins: RecoveryState['joins'] = {};
    for (const [name, join] of Object.entries(state.joins)) {
        if (now - join.at <= RECOVERY_MAX_AGE_MS + RAW_AUDIO_MAX_AGE_MS && join.files.some((f) => existing.has(f))) {
            joins[name] = join;
        }
    }
    return { sessions, handled, joins };
};

/**
 * Whether the daily sweep removes a recorder file: one that nobody decided
 * about is kept for the user to see (up to RECOVERY_MAX_AGE_MS).
 */
export const shouldSweepRecorderOutput = (file: RawAudioFile, handled: boolean, now: number): boolean => {
    if (!file.modifiedMs) return false;
    const age = now - file.modifiedMs;
    return age > (handled ? RAW_AUDIO_MAX_AGE_MS : RECOVERY_MAX_AGE_MS);
};

/**
 * Leftovers to offer back: recorder files of earlier runs that no note holds
 * and nobody decided about. Parts of one recording stay together, in order;
 * files without a known recording (older app versions) are offered one by one.
 * `active`: files recorded since this run started (never offered).
 */
export const findRecoveryGroups = (
    files: RawAudioFile[],
    state: RecoveryState,
    now: number,
    active: Set<string> = new Set(),
    closed: ReadonlySet<string> = new Set(),
): RecoveryGroup[] => {
    // Parts of a join that is stored in a note count as stored.
    const decided = new Set(Object.keys(state.handled));
    for (const [name, join] of Object.entries(state.joins)) {
        if (state.handled[name] !== undefined) join.files.forEach((f) => decided.add(f));
    }
    const eligible = new Map<string, RawAudioFile>();
    for (const file of files) {
        if (!isRecorderOutputName(file.name) || active.has(file.name) || decided.has(file.name)) continue;
        if (!file.modifiedMs) continue;
        const age = now - file.modifiedMs;
        if ((age < RECOVERY_SETTLE_MS && !closed.has(file.name)) || age > RECOVERY_MAX_AGE_MS) continue;
        eligible.set(file.name, file);
    }
    const groups: RecoveryGroup[] = [];
    const used = new Set<string>();
    for (const session of [...state.sessions].sort((a, b) => a.startedAt - b.startedAt)) {
        // A session with a part still being written (active) is the current one.
        if (session.files.some((f) => active.has(f))) {
            session.files.forEach((f) => used.add(f));
            continue;
        }
        // A directly handled part covers only itself. A handled join covers its
        // recorded source files through `decided` above. Keep any remaining
        // parts available if only a prefix was stored before the app stopped.
        const names = session.files.filter((f) => !decided.has(f) && eligible.has(f) && !used.has(f));
        if (!names.length) continue;
        names.forEach((f) => used.add(f));
        // Only a meeting is recorded in parts: several parts are a meeting even
        // when the journal still says otherwise (switched on mid-recording).
        groups.push({ files: names, meeting: session.mode === 'meeting' || names.length > 1, startedAt: session.startedAt, ...(session.note ? { note: session.note } : {}) });
    }
    for (const file of eligible.values()) {
        if (used.has(file.name)) continue;
        groups.push({ files: [file.name], meeting: false, startedAt: file.modifiedMs });
    }
    return groups.sort((a, b) => a.startedAt - b.startedAt);
};

/**
 * Groups the intake journal still names are left to it (services/recordingIntake
 * finishes them at start-up under the recording's own id, the one the cloud
 * request already went out with): offering them here as well would make a
 * second note and a second paid request. `journaled`: the journal's sources
 * (URIs); only those in a recorder folder (`.../Audio/`) can be one of these.
 */
export const withoutJournaledGroups = (groups: RecoveryGroup[], journaled: Iterable<string>): RecoveryGroup[] => {
    const names = new Set<string>();
    for (const uri of journaled) {
        const clean = uri.split('?')[0];
        const dir = clean.slice(0, clean.lastIndexOf('/') + 1);
        if (/\/(?:Expo)?Audio\/$/.test(dir)) names.add(fileNameOf(clean));
    }
    if (!names.size) return groups;
    return groups.filter((group) => !group.files.some((name) => names.has(name)));
};

/**
 * What can be saved from a group: the parts that play (a part cut off by the
 * kill has no index and reports no length), and their total length.
 */
export const playableParts = (
    files: string[],
    durationsMs: Array<number | null | undefined>,
): { playable: string[]; broken: string[]; seconds: number } => {
    const playable: string[] = [];
    const broken: string[] = [];
    let totalMs = 0;
    files.forEach((name, index) => {
        const ms = durationsMs[index];
        if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
            playable.push(name);
            totalMs += ms;
        } else {
            broken.push(name);
        }
    });
    return { playable, broken, seconds: Math.round(totalMs / 1000) };
};
