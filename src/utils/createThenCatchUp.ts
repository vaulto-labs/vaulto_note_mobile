/**
 * Creating a new note takes a while (database, encryption), and the user keeps
 * typing meanwhile. Saves that arrive during the creation must not create a
 * second note, so they only raise a "pending" flag; the creator then has to
 * write whatever was typed meanwhile into the note it created.
 *
 * The creator used to check once, right after the create, and then write the
 * latest text with the lock still held: a save that arrived during that write
 * set the flag again and nobody looked at it, so the last keystrokes of a fast
 * typist stayed unsaved (smoke test of 1.0.126). Here the check repeats until
 * nothing new arrived, all under the same lock, so the latest text always wins
 * and there is never a second note.
 */
export interface CreateThenCatchUpOptions<S> {
    /** The latest text on screen, read fresh each time. */
    read: () => S;
    /** Whether two snapshots save the same thing. */
    same: (a: S, b: S) => boolean;
    /** Creates the note from `snapshot`, resolving to its id. */
    create: (snapshot: S) => Promise<string>;
    /** Runs once after the create, before the catch-up (e.g. bind the id). */
    afterCreate?: (id: string, snapshot: S) => void | Promise<void>;
    /** Writes `snapshot` into the created note. */
    update: (id: string, snapshot: S) => Promise<void>;
    /** Returns whether a save was skipped meanwhile, and clears the flag. */
    takePending: () => boolean;
    /** Called before each catch-up write (logging). */
    onCatchUp?: (info: { round: number; pending: boolean }) => void;
    /** Safety stop for a writer that never settles; default 20. */
    maxRounds?: number;
}

export interface CreateThenCatchUpResult<S> {
    id: string;
    /** What the note holds now: the last snapshot written. */
    saved: S;
    /** How many catch-up writes followed the create. */
    rounds: number;
}

export const createThenCatchUp = async <S>(
    options: CreateThenCatchUpOptions<S>,
): Promise<CreateThenCatchUpResult<S>> => {
    const maxRounds = options.maxRounds ?? 20;
    const initial = options.read();
    // Saves skipped before the create started are covered by the snapshot.
    options.takePending();
    const id = await options.create(initial);
    if (options.afterCreate) {
        await options.afterCreate(id, initial);
    }

    let saved = initial;
    let rounds = 0;
    while (rounds < maxRounds) {
        const pending = options.takePending();
        const latest = options.read();
        if (options.same(latest, saved)) {
            // A skipped save whose text is already in the note: nothing to write.
            break;
        }
        rounds += 1;
        options.onCatchUp?.({ round: rounds, pending });
        await options.update(id, latest);
        saved = latest;
    }

    return { id, saved, rounds };
};

/**
 * Waits while `busy()` holds, at most `maxMs`; resolves to whether it ended.
 * Leaving a new note while its creation is still running (it reloads the list,
 * seconds on a busy phone) used to leave at once: the note was in the list with
 * its first letters ("Plu") and the rest followed seconds later, lost if the
 * app was closed meanwhile. Leaving now waits for the creation, which writes
 * the latest text, within a bound so a stuck write cannot trap the user.
 */
export const waitWhile = async (
    busy: () => boolean,
    maxMs: number,
    stepMs = 50,
): Promise<boolean> => {
    const deadline = Date.now() + maxMs;
    while (busy()) {
        if (Date.now() >= deadline) {
            return false;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, stepMs));
    }
    return true;
};
