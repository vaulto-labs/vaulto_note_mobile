import type { Note } from '../api/notes';
import { hasMeaningfulRichContent, richContentToPlainText } from './richContent';
import { extractTags } from './tags';

/** What the notes list needs of a note's texts besides its card. */
export type NoteListFacts = {
    /** It has a title, text, picture or recording: a note without any is not listed. */
    hasContent: boolean;
    /** Its #tags. The original's count too: AI tags are written there, also when an AI version is shown. */
    tags: string[];
};

const known = new WeakMap<Note, NoteListFacts>();

/**
 * Worked out once per note: the list asks for every note each time it is drawn
 * (each letter of a search, each selected card, each saved word), and long
 * notes were read through again every time. A changed note is a new object
 * (utils/stableNotes keeps the unchanged ones).
 */
export const noteListFacts = (note: Note): NoteListFacts => {
    let facts = known.get(note);
    if (!facts) {
        const activeChild = note.improvements?.find((imp) => imp.is_active);
        const title = (activeChild?.title || activeChild?.label || note.title || '').trim();
        const shown = activeChild?.content || note.content || '';
        const texts = activeChild ? [shown, note.content || ''] : [shown];
        facts = {
            hasContent: title.length > 0 || !!note.has_audio || hasMeaningfulRichContent(shown),
            tags: extractTags([note.title || '', ...texts.map(tagText)].join('\n')),
        };
        known.set(note, facts);
    }
    return facts;
};

/** Plain text for tags: a text without "#" has none (an entity like "&#39;" only costs the look). */
const tagText = (content: string): string => (content.includes('#') ? richContentToPlainText(content) : '');
