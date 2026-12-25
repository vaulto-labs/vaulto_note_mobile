/**
 * Following a text the app loads into the editor page (a transcript, another
 * version) until the page really shows it. The command can get lost: a page
 * still starting listens to nothing, and on a busy phone the transcript of a
 * shared recording may come before that. The screen then believed the text was
 * shown; the page stayed empty, Back saved it empty and typing replaced it.
 * Pure: no React Native imports.
 */
import { isSameText } from './openNoteText';
import { isEditorRenderingOf } from './richContent';

export type EditorLoadStep =
    /** The page shows the loaded text. */
    | 'landed'
    /** The page answers and still shows the text from before: send it again. */
    | 'resend'
    /** No answer: the page is not listening yet. Ask again, send nothing. */
    | 'wait'
    /** Neither text: an edit made after the load. Never written over. */
    | 'edited';

export const editorLoadStep = (load: {
    loaded: string;
    before: string | null;
    /** What the page shows now; undefined when it did not answer. */
    shown: string | undefined;
}): EditorLoadStep => {
    if (load.shown === undefined) return 'wait';
    if (isEditorRenderingOf(load.loaded, load.shown)) return 'landed';
    // Perhaps as the page writes it: a stored Markdown list comes back as other HTML.
    return load.before !== null && isSameText(load.before, load.shown) ? 'resend' : 'edited';
};

/** How long the page has to answer one question. */
export const EDITOR_LOAD_ANSWER_MS = 1500;
const MAX_CHECKS = 40;

/** Pause before check number `attempt` (from 0), or null: give up. */
export const editorLoadCheckDelay = (attempt: number): number | null =>
    (attempt >= MAX_CHECKS ? null : Math.min(250 * 2 ** attempt, 2000));
