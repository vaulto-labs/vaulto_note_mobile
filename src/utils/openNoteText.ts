/**
 * The text of a note that is open in the editor, when the stored note changes
 * without it: the transcript of a recording whose screen was left, a sync, an
 * AI result, the background retry, a widget.
 *
 * The editor remembers the stored text its own text comes from (`OpenText`).
 * Every save is compared with what is stored at that moment: a stored text the
 * editor has not seen is never replaced, both changes are kept
 * (`mergeNoteText`). Without this, a transcript that arrived while its note was
 * open empty was replaced by the first typed word. Pure: tested under node.
 */
import { getAudioEmbedAttributesFromHtml } from './audioEmbeds';
import {
    isEditorRenderingOf,
    isRichHtmlContent,
    isUneditedRenderingOf,
    richContentToEditorHtml,
    richContentToMarkdown,
    richContentToPlainText,
    stripAudioEmbedsFromRichContent,
} from './richContent';
import { stripStoredTitleMarkdown } from './markdownUtils';

/**
 * What the editor's text of a note (or version) was last in step with: read
 * from the note, or saved into it. Only the note's write queue (hooks/useNotes)
 * and the screen that shows a text moves it. Kept as one object per opened
 * text, so that a save waiting in the queue sees what the one before it stored.
 */
export type OpenText = {
    text: string;
    /** Absent for a version: its title is only sent when it was changed. */
    title?: string;
};

export const openTextOf = (stored?: { title?: string | null; content?: string | null } | null): Required<OpenText> => ({
    title: stripStoredTitleMarkdown(stored?.title || ''),
    text: stripAudioEmbedsFromRichContent(stored?.content || ''),
});

/** What is stored is the text the editor's own comes from. The usual case: no parsing when nothing else wrote the note. */
export const isOpenText = (open: OpenText, stored?: string | null): boolean =>
    (stored || '') === open.text || stripAudioEmbedsFromRichContent(stored || '') === open.text;

/** Titles are stored trimmed; the field may still hold the space just typed. */
export const isSameTitle = (a: string, b: string): boolean =>
    stripStoredTitleMarkdown(a || '').trim() === stripStoredTitleMarkdown(b || '').trim();

/**
 * What a save of the editor's text must store. `text`: the editor's, or both
 * texts when the stored one has something the editor never showed. `title`: the
 * stored one unless it was changed in the editor.
 */
export const textToStore = (
    open: OpenText,
    stored: { title?: string | null; content?: string | null },
    mine: { title?: string; content?: string },
): { title?: string; content?: string } => ({
    ...(mine.title === undefined ? {} : {
        title: open.title !== undefined && isSameTitle(mine.title, open.title) ? stored.title || '' : mine.title,
    }),
    ...(mine.content === undefined ? {} : {
        content: isOpenText(open, stored.content)
            ? mine.content
            : mergeNoteText({ base: open.text, mine: mine.content, theirs: stripAudioEmbedsFromRichContent(stored.content || '') }),
    }),
});

type Block = {
    html: string;
    /** The list a list item stands in: its opening tag, and whether the item starts it. */
    list: string | null;
    startsList: boolean;
    /** Blank paragraphs after it. */
    blank: string;
    /** What the block says, compared across Markdown and the editor's HTML. */
    key: string;
};

const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'wbr']);

/** Top-level elements (and loose text) of a piece of HTML, in order. */
const topLevelParts = (html: string): Array<{ tag: string; html: string }> => {
    const parts: Array<{ tag: string; html: string }> = [];
    const tags = /<(\/?)([a-z][a-z0-9]*)\b(?:"[^"]*"|'[^']*'|[^'">])*?(\/?)>/gi;
    let depth = 0;
    let start = 0;
    let tag = '';
    let match: RegExpExecArray | null;
    const push = (end: number) => {
        if (html.slice(start, end).trim()) parts.push({ tag, html: html.slice(start, end) });
        start = end;
        tag = '';
    };
    while ((match = tags.exec(html))) {
        const closing = match[1] === '/';
        const name = match[2].toLowerCase();
        const single = !!match[3] || VOID_TAGS.has(name);
        if (closing && !single) {
            depth = Math.max(0, depth - 1);
            if (depth === 0) push(tags.lastIndex);
        } else if (depth === 0) {
            push(match.index);
            tag = name;
            if (single) push(tags.lastIndex);
            else depth = 1;
        } else if (!single) {
            depth += 1;
        }
    }
    push(html.length);
    return parts;
};

const wordsOf = (block: Block): string =>
    richContentToPlainText(block.html).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Pictures, drawings and highlights say something Markdown does not carry. */
const marksOf = (html: string): string => (html.match(/\b(?:src|data-color)="[^"]*"|<u\b/g) ?? []).join(' ');

/** `keys`: shared by the texts of one merge, which are mostly the same blocks. */
const blocksOf = (content: string, keys = new Map<string, string>()): Block[] => {
    const html = richContentToEditorHtml(content);
    const blocks: Block[] = [];
    const keyOf = (part: string): string => {
        let key = keys.get(part);
        if (key === undefined) {
            const markdown = richContentToMarkdown(part).trim();
            const marks = marksOf(part);
            // An item's number depends on the items around it.
            key = markdown || marks ? `${markdown.replace(/^\d+([.)])/, '1$1')}\n${marks}` : '';
            keys.set(part, key);
        }
        return key;
    };
    const add = (part: string, list: string | null, startsList: boolean) => {
        const key = keyOf(list ? `${list}${part}</${list.slice(1, 3)}>` : part);
        if (!key && !list) {
            if (blocks.length) blocks[blocks.length - 1].blank += part;
            return;
        }
        blocks.push({ html: part, list, startsList, blank: '', key });
    };
    for (const { tag, html: part } of topLevelParts(html)) {
        const list = tag === 'ul' || tag === 'ol' ? /^\s*<[ou]l\b[^>]*>/i.exec(part) : null;
        if (!list) {
            add(part, null, false);
            continue;
        }
        const items = topLevelParts(part.slice(list[0].length).replace(/<\/[ou]l>\s*$/i, ''));
        items.forEach((item, index) => add(item.html, list[0].trim(), index === 0));
    }
    return blocks;
};

const htmlOf = (blocks: Block[]): string => {
    let html = '';
    let list: string | null = null;
    const kind = (tag: string | null) => tag && `${tag.slice(1, 3)} ${/data-type="[^"]*"/.exec(tag)?.[0] ?? ''}`;
    const close = () => {
        if (list) html += `</${list.slice(1, 3)}>`;
        list = null;
    };
    for (const block of blocks) {
        if (list && (kind(block.list) !== kind(list) || block.startsList)) close();
        if (block.list && !list) {
            html += block.list;
            list = block.list;
        }
        html += block.html;
        if (block.blank) {
            close();
            html += block.blank;
        }
    }
    close();
    return html;
};

/** Beyond this many cells the middle of two long texts is not aligned: it counts as changed. */
const MAX_ALIGN_CELLS = 4_000_000;

/** For each block of `base`, its index in `next`, or -1 when it was changed or removed there. */
const alignBlocks = (base: Block[], next: Block[]): number[] => {
    const at = new Array<number>(base.length).fill(-1);
    let start = 0;
    while (start < base.length && start < next.length && base[start].key === next[start].key) {
        at[start] = start;
        start += 1;
    }
    let baseEnd = base.length;
    let nextEnd = next.length;
    while (baseEnd > start && nextEnd > start && base[baseEnd - 1].key === next[nextEnd - 1].key) {
        baseEnd -= 1;
        nextEnd -= 1;
        at[baseEnd] = nextEnd;
    }
    const rows = baseEnd - start;
    const columns = nextEnd - start;
    if (!rows || !columns || rows * columns > MAX_ALIGN_CELLS) return at;
    // Longest common subsequence.
    const width = columns + 1;
    const lengths = new Uint32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i -= 1) {
        for (let j = columns - 1; j >= 0; j -= 1) {
            lengths[i * width + j] = base[start + i].key === next[start + j].key
                ? lengths[(i + 1) * width + j + 1] + 1
                : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
        }
    }
    for (let i = 0, j = 0; i < rows && j < columns;) {
        if (base[start + i].key === next[start + j].key) {
            at[start + i] = start + j;
            i += 1;
            j += 1;
        } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) i += 1;
        else j += 1;
    }
    return at;
};

/** The blocks `next` has of its own, by the base block they stand before. */
const addedBlocks = (at: number[], next: Block[]): Block[][] => {
    const added: Block[][] = at.map(() => []);
    added.push([]);
    const known = new Map<number, number>();
    at.forEach((index, baseIndex) => { if (index >= 0) known.set(index, baseIndex); });
    let slot = 0;
    next.forEach((block, index) => {
        const baseIndex = known.get(index);
        if (baseIndex === undefined) added[slot].push(block);
        else slot = baseIndex + 1;
    });
    return added;
};

/**
 * `block` is already said inside `other` (a transcript next to what was typed
 * in the same paragraph). A few words found in a longer text prove nothing.
 */
const isSaidIn = (block: Block, other: Block): boolean => {
    if (block.html.includes('<img')) return false;
    const words = wordsOf(block);
    const text = wordsOf(other);
    return !!words && (words === text || (words.split(' ').length >= 4 && ` ${text} `.includes(` ${words} `)));
};

/** What both sides added in the same place: the same blocks once, the others all, mine first. */
const bothAdded = (mine: Block[], theirs: Block[]): Block[] => {
    if (!mine.length || !theirs.length) return [...mine, ...theirs];
    const at = alignBlocks(mine, theirs);
    const same = new Set(at);
    const mineOnly = mine.filter((_, index) => at[index] < 0);
    const kept = theirs.map((block, index) => same.has(index) || !mineOnly.some((other) => isSaidIn(block, other)));
    const theirsOnly = theirs.filter((_, index) => kept[index] && !same.has(index));
    const merged: Block[] = [];
    let next = 0;
    const theirsUpTo = (end: number) => {
        for (; next < end; next += 1) if (kept[next] && !same.has(next)) merged.push(theirs[next]);
    };
    mine.forEach((block, index) => {
        if (at[index] >= 0) {
            theirsUpTo(at[index]);
            next = at[index] + 1;
            merged.push(block);
        // Typed words are left out only where nearly all of the other text is them.
        } else if (!theirsOnly.some((other) => isSaidIn(block, other) && wordsOf(block).length * 2 >= wordsOf(other).length)) {
            merged.push(block);
        }
    });
    theirsUpTo(theirs.length);
    return merged;
};

/**
 * One text out of two that both come from `base`: what either side added is
 * kept, what one side changed or removed and the other left alone is changed
 * or removed. A paragraph changed on both sides stays in both forms, `mine`
 * first; the same addition on both sides is there once. Returns `mine` or
 * `theirs` itself when that one already is the result.
 */
export const mergeNoteText = ({ base, mine, theirs }: { base: string; mine: string; theirs: string }): string => {
    if (theirs === base || theirs === mine) return mine;
    if (mine === base) return theirs;
    // The editor's form of a stored Markdown text is not a change.
    if (isSameText(theirs, mine)) return mine;
    if (isSameText(base, theirs)) return mine;
    if (isSameText(base, mine)) return theirs;

    const keys = new Map<string, string>();
    const [from, my, their] = [base, mine, theirs].map((text) => blocksOf(text, keys));
    const myAt = alignBlocks(from, my);
    const theirAt = alignBlocks(from, their);
    const myAdded = addedBlocks(myAt, my);
    const theirAdded = addedBlocks(theirAt, their);
    const merged: Block[] = [];
    for (let i = 0; i <= from.length; i += 1) {
        merged.push(...bothAdded(myAdded[i], theirAdded[i]));
        if (i < from.length && myAt[i] >= 0 && theirAt[i] >= 0) {
            const [mineBlock, theirBlock] = [my[myAt[i]], their[theirAt[i]]];
            // A change the key does not show (an attribute) is on the side that has it.
            const block = mineBlock.html === from[i].html ? theirBlock : mineBlock;
            merged.push({ ...block, startsList: mineBlock.startsList && theirBlock.startsList });
        }
    }
    const isAll = (blocks: Block[]) => merged.length === blocks.length && merged.every((block, index) => block.key === blocks[index].key);
    if (isAll(my)) return mine;
    if (isAll(their)) return theirs;
    return htmlOf(merged);
};

/** A drawing or photo; Markdown has a form only for audio cards. */
const hasPicture = (html: string): boolean =>
    html.includes('<img') && (html.match(/<img\b[^>]*>/gi) ?? []).some((tag) => !getAudioEmbedAttributesFromHtml(tag));

/**
 * The same text, one of them perhaps as the editor writes it. HTML must match
 * with its colours and pictures; a picture beside a Markdown (or empty) text is
 * an addition the comparison as Markdown does not see.
 */
export const isSameText = (stored: string, other: string): boolean =>
    isUneditedRenderingOf(stored, other)
    && (isRichHtmlContent(stored) ? marksOf(stored) === marksOf(other) : !hasPicture(other));

/** The size of one edit that turns `a` into `b`: the characters outside their common start and end. */
const editSize = (a: string, b: string): number => {
    const shorter = Math.min(a.length, b.length);
    let start = 0;
    while (start < shorter && a[start] === b[start]) start += 1;
    let end = 0;
    while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
    return a.length + b.length - 2 * (start + end);
};

/**
 * The page reported an edit while texts from the note were on their way to it.
 * `loads`: what it showed before them, each of them, and each edit it reported
 * since; it takes the texts in turn, and keys typed meanwhile went into the one
 * it showed. Returns the last one with those keys, the last one itself when
 * nothing was typed, or null when the page already shows it (an edit like any
 * other).
 */
export const editDuringLoads = (loads: string[], reported: string): string | null => {
    const last = loads[loads.length - 1];
    if (isEditorRenderingOf(last, reported)) return null;
    if (loads.some((shown) => isEditorRenderingOf(shown, reported))) return last;
    const page = richContentToMarkdown(reported);
    const changes = loads.map((shown) => editSize(richContentToMarkdown(shown), page));
    const typedInto = changes.lastIndexOf(Math.min(...changes));
    if (typedInto === loads.length - 1) return null;
    return mergeNoteText({ base: loads[typedInto], mine: reported, theirs: last });
};

/**
 * The page is on its way from the text of one version (`before`) to another's
 * (`next`) and reported this: were keys typed into the first? Not when it is one
 * of the two itself, or as near to the second.
 */
export const isEditOfTextBefore = (before: string, next: string, reported: string): boolean => {
    if (isEditorRenderingOf(next, reported)) return false;
    const page = richContentToMarkdown(reported);
    return editSize(richContentToMarkdown(before), page) < editSize(richContentToMarkdown(next), page);
};
