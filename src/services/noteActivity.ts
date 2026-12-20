/**
 * "A note was just written": the notes hook tells, the daily reminder and the
 * return prompts listen. No dependencies, so the notes hook stays free of
 * notification code (and loadable in tests).
 */
type NoteWrittenListener = (text: string) => void;

const listeners = new Set<NoteWrittenListener>();

export const onNoteWritten = (listener: NoteWrittenListener): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

/** The note's plain text after a save that changed what it says. Never throws. */
export const noteWritten = (text: string): void => {
    for (const listener of listeners) {
        try {
            listener(text);
        } catch {
            // A listener must not disturb saving the note.
        }
    }
};
