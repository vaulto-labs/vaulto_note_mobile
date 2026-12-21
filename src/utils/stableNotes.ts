/**
 * A new read of the notes builds new objects for every note, so every card
 * in the list (memoised on its note) drew itself again after each read, even
 * when one note or none had changed. Notes equal to the ones already on
 * screen keep the old object; only changed ones are new.
 *
 * Equal means: the same own fields, each the same value (===); arrays of rows
 * (versions, recordings) the same length with each row's fields the same.
 * Anything deeper counts as changed, so a doubt costs a redraw, never a
 * stale card.
 */
type Row = Record<string, unknown>;

const sameRow = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
    const aKeys = Object.keys(a as Row);
    if (aKeys.length !== Object.keys(b as Row).length) return false;
    for (const key of aKeys) {
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        if ((a as Row)[key] !== (b as Row)[key]) return false;
    }
    return true;
};

const sameValue = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, index) => sameRow(item, b[index]));
    }
    return false;
};

export const sameNoteData = (a: object, b: object): boolean => {
    if (a === b) return true;
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    for (const key of aKeys) {
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        if (!sameValue((a as Row)[key], (b as Row)[key])) return false;
    }
    return true;
};

/** `next`, with each note equal to the one of the same id in `previous` replaced by that one. */
export const reuseUnchangedNotes = <T extends { id: string }>(previous: readonly T[], next: T[]): T[] => {
    if (previous.length === 0) return next;
    const byId = new Map(previous.map((note) => [note.id, note]));
    let reused = 0;
    const out = next.map((note) => {
        const old = byId.get(note.id);
        if (old && sameNoteData(old, note)) {
            reused++;
            return old;
        }
        return note;
    });
    return reused > 0 ? out : next;
};
