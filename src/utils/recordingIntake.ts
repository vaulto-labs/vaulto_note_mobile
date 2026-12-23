/**
 * The journal of audio on its way into a note (services/recordingIntake.ts).
 *
 * A shared file or a finished recording becomes safe in steps: the encrypted
 * copy (natively from file to file; by JS, the whole file in memory, without
 * the native module), the note, the recording's row,
 * then its place in the pending-transcription queue. The process can die
 * between any two of them (the person swipes the app away, Android kills it).
 * Each step is written down as it completes, starting before the first, so the
 * next start finishes the ones left (`intakeRecoverySteps`) instead of losing
 * the file or leaving a recording nobody transcribes.
 *
 * Pure: tested under node (tests/recordingIntake.test.cjs).
 */

export type IntakeKind = 'shared' | 'recording';

export type IntakeEntry = {
    /** The unencrypted source file (file:// URI); also the entry's key. */
    sourceUri: string;
    kind: IntakeKind;
    receivedAt: number;
    mimeType?: string;
    /** Seconds; 0 or missing when not known yet. */
    duration?: number;
    /** The local owner (user id) the note belongs to, once known. */
    owner?: string;
    /** The id the recording's row gets (chosen before anything is written). */
    recordingId?: string;
    /** The note it goes into: an existing note, or the one created for it. */
    noteId?: string;
    /** The encrypted copy, once written. */
    savedPath?: string;
    variantId?: string;
    micMode?: 'agent' | 'force_text';
    /** False: kept as audio only ("To text" off): never queued for text. */
    transcribe?: boolean;
    /** For a note still to be created: how the screen would have created it. */
    storageScope?: 'sync' | 'local_only';
    isProtected?: boolean;
    /**
     * Times the start-up recovery began to store the file. Counted before it
     * starts, so a run that dies in the middle (out of memory) counts too.
     */
    saveAttempts?: number;
};

/**
 * The start-up recovery stores a file once. A file that failed (or killed the
 * app) then is not tried at every start: a 29 MB WAV ran out of memory for
 * minutes at each launch. The entry goes; a recording's file is then offered
 * back at start (services/recordingRecovery), a shared file stays in the app
 * it came from.
 */
export const MAX_RECOVERY_SAVE_ATTEMPTS = 1;

const KINDS: ReadonlySet<unknown> = new Set<IntakeKind>(['shared', 'recording']);

const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined;

/** Unreadable or foreign entries are dropped, never thrown on: a bad journal must not stop the app. */
export const parseIntakeJournal = (raw: string | null | undefined): IntakeEntry[] => {
    if (!raw) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const entries: IntakeEntry[] = [];
    for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const value = item as Record<string, unknown>;
        const sourceUri = optionalString(value.sourceUri);
        if (!sourceUri || seen.has(sourceUri) || !KINDS.has(value.kind)) continue;
        seen.add(sourceUri);
        entries.push({
            sourceUri,
            kind: value.kind as IntakeKind,
            receivedAt: typeof value.receivedAt === 'number' && Number.isFinite(value.receivedAt) ? value.receivedAt : 0,
            mimeType: optionalString(value.mimeType),
            duration: typeof value.duration === 'number' && Number.isFinite(value.duration) && value.duration > 0 ? value.duration : undefined,
            owner: optionalString(value.owner),
            recordingId: optionalString(value.recordingId),
            noteId: optionalString(value.noteId),
            savedPath: optionalString(value.savedPath),
            variantId: optionalString(value.variantId),
            micMode: value.micMode === 'agent' || value.micMode === 'force_text' ? value.micMode : undefined,
            transcribe: typeof value.transcribe === 'boolean' ? value.transcribe : undefined,
            storageScope: value.storageScope === 'sync' || value.storageScope === 'local_only' ? value.storageScope : undefined,
            isProtected: typeof value.isProtected === 'boolean' ? value.isProtected : undefined,
            saveAttempts: typeof value.saveAttempts === 'number' && Number.isInteger(value.saveAttempts) && value.saveAttempts > 0 ? value.saveAttempts : undefined,
        });
    }
    return entries;
};

/** Adds the entry, or merges the patch into the one with the same source. */
export const withIntake = (
    entries: readonly IntakeEntry[],
    entry: Pick<IntakeEntry, 'sourceUri'> & Partial<IntakeEntry>,
): IntakeEntry[] => {
    const existing = entries.find((item) => item.sourceUri === entry.sourceUri);
    const defined = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as Partial<IntakeEntry>;
    if (existing) {
        return entries.map((item) => (item.sourceUri === entry.sourceUri ? { ...item, ...defined } : item));
    }
    if (!entry.kind) return [...entries];
    return [...entries, { receivedAt: 0, ...defined, sourceUri: entry.sourceUri, kind: entry.kind }];
};

export const withoutIntake = (entries: readonly IntakeEntry[], sourceUri: string): IntakeEntry[] =>
    entries.filter((item) => item.sourceUri !== sourceUri);

/** What the next start finds about an entry left in the journal. */
export type IntakeFacts = {
    /** The account signed in now (local owner), or null. */
    currentOwner: string | null;
    sourceExists: boolean;
    savedExists: boolean;
    /**
     * The note that holds the audio: the entry's note, else a note whose audio
     * is the entry's encrypted copy (created right before the process died,
     * before the journal heard of it). Null when there is none.
     */
    noteId: string | null;
    /** The recording's row is in that note. */
    recordingExists: boolean;
    /** The row already has its text. */
    recordingHasText: boolean;
    /** It is in the pending-transcription queue. */
    queued: boolean;
};

export type IntakeStep = 'save' | 'createNote' | 'saveRecording' | 'enqueue';

export type IntakeRecovery =
    /**
     * Nothing to finish (or nothing left to finish it from, or storing it
     * already failed at a start: MAX_RECOVERY_SAVE_ATTEMPTS): the entry goes.
     */
    | { kind: 'drop'; reason: 'done' | 'lost' | 'failed' }
    /** Another account's, or no account yet: left for later. */
    | { kind: 'wait' }
    | { kind: 'finish'; steps: IntakeStep[] };

/**
 * The steps still to do for an entry the last run left, in order. Never a
 * second copy, note or row: what exists is reused (`facts`).
 */
export const intakeRecoverySteps = (entry: IntakeEntry, facts: IntakeFacts): IntakeRecovery => {
    if (!facts.currentOwner) return { kind: 'wait' };
    if (entry.owner && entry.owner !== facts.currentOwner) return { kind: 'wait' };
    const steps: IntakeStep[] = [];
    const saved = !!entry.savedPath && facts.savedExists;
    if (!saved) {
        // Not stored yet: only the source can still be stored.
        if (!facts.sourceExists) return { kind: 'drop', reason: 'lost' };
        if ((entry.saveAttempts ?? 0) >= MAX_RECOVERY_SAVE_ATTEMPTS) return { kind: 'drop', reason: 'failed' };
        // A recording into an existing note goes into that note, if it is still there.
        steps.push('save', ...(facts.noteId ? [] : ['createNote' as const]), 'saveRecording');
    } else if (!facts.noteId) {
        steps.push('createNote', 'saveRecording');
    } else if (!facts.recordingExists) {
        steps.push('saveRecording');
    }
    const wantsText = entry.transcribe !== false && !facts.recordingHasText;
    const freshRow = steps.includes('saveRecording');
    if (wantsText && (freshRow || !facts.queued)) steps.push('enqueue');
    return steps.length ? { kind: 'finish', steps } : { kind: 'drop', reason: 'done' };
};

/**
 * Entries to look at now: not being handled in this process, and only those
 * of the current account or of none yet.
 */
export const intakesToRecover = (
    entries: readonly IntakeEntry[],
    inFlight: ReadonlySet<string>,
): IntakeEntry[] => entries.filter((entry) => !inFlight.has(entry.sourceUri));

/**
 * Raw copies of shared files (the app's own "incoming" folder) that no entry
 * names and that are older than `maxAgeMs`: left by a flow that finished (the
 * note holds the encrypted copy) but died before deleting its raw file.
 */
export const staleIncomingFiles = (
    files: ReadonlyArray<{ uri: string; modifiedMs: number }>,
    entries: readonly IntakeEntry[],
    now: number,
    maxAgeMs: number,
): string[] => {
    const named = new Set(entries.map((entry) => entry.sourceUri));
    return files
        .filter((file) => !named.has(file.uri) && file.modifiedMs > 0 && now - file.modifiedMs > maxAgeMs)
        .map((file) => file.uri);
};
