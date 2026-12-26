import { stripMarkdownSyntax } from './markdownUtils';
import { normalizeHighlightColorForCss } from './highlightColors';
import { markdownToTiptapHtml } from './tiptapMarkdownAdapter';
import {
    applyAudioSourceMapToHtml,
    extractAudioEmbedPaths,
    getAudioEmbedAttributesFromHtml,
    hasAudioEmbeds,
    removeAudioEmbedFromContent,
    stripTransientAudioEmbedState,
} from './audioEmbeds';

const HTML_TAG_REGEX = /<\/?[a-z][\s\S]*>/i;
const TRAILING_IMG_TAG_REGEX = /<img\b[^>]*>\s*$/i;
/** An <li> with no further <li> inside it - i.e. the innermost item. */
const LEAF_LIST_ITEM_REGEX = /<li\b([^>]*)>((?:(?!<li\b)[\s\S])*?)<\/li>/i;

const escapeHtml = (text: string): string =>
    text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

const decodeHtmlEntities = (text: string): string =>
    text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        // Last on purpose: decoding it earlier would turn "&amp;lt;" into "<".
        .replace(/&amp;/gi, '&');

const LIST_LINE_REGEX = /^[ \t]*(?:[-*]\s|\d+[.)]\s)/;

/**
 * Collapses runs of spaces without touching the indentation that carries list
 * nesting - a blanket "\n[ \t]+" strip used to flatten every nested bullet.
 */
const normalizeAgentTextWhitespace = (text: string): string => {
    let insideList = false;

    return text
        .replace(/\u00a0/g, ' ')
        .split('\n')
        .map((line) => {
            const body = line.trim().replace(/[ \t]{2,}/g, ' ');
            if (!body) {
                insideList = false;
                return '';
            }

            const isListLine = LIST_LINE_REGEX.test(line);
            const isIndentedContinuation = insideList && /^[ \t]/.test(line);
            if (!isListLine && !isIndentedContinuation) {
                insideList = false;
                return body;
            }

            insideList = true;
            const indent = (line.match(/^[ \t]*/)?.[0] || '').replace(/\t/g, '  ');
            return `${indent}${body}`;
        })
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
};

const richHtmlFragmentToRawText = (html: string): string =>
    html
        .replace(/<img\b[^>]*>/gi, (match) => (getAudioEmbedAttributesFromHtml(match) ? ' ' : match))
        .replace(/<div\b[^>]*data-audio-player=(["'])true\1[^>]*><\/div>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|blockquote|h[1-6]|li)>/gi, '\n')
        .replace(/<li\b[^>]*>/gi, ' ')
        .replace(/<label\b[^>]*>/gi, '')
        .replace(/<\/label>/gi, ' ')
        .replace(/<input\b[^>]*>/gi, '')
        .replace(/<[^>]+>/g, '');

/**
 * Same cleanup, but line breaks survive and entities stay encoded, so the text
 * can be spliced back into the HTML that is still being processed.
 */
const richHtmlFragmentToRawLines = (html: string): string[] =>
    richHtmlFragmentToRawText(html || '')
        .split('\n')
        .map((line) => {
            // Leading whitespace is kept: on a line this function is re-reading,
            // it is the indentation of an already converted nested list item.
            const indent = line.match(/^[ \t]*/)?.[0] || '';
            const body = line.slice(indent.length).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
            return body ? `${indent}${body}` : '';
        })
        .filter((line) => line.length > 0);

/** Nesting level of the <li> that starts at `index`, counted in open lists. */
const listDepthAt = (html: string, index: number): number => {
    const prefix = html.slice(0, index);
    const opened = (prefix.match(/<(?:ul|ol)\b/gi) || []).length;
    const closed = (prefix.match(/<\/(?:ul|ol)>/gi) || []).length;
    return Math.max(0, opened - closed - 1);
};

const ITEM_NUMBER_ATTRIBUTE = 'data-md-number';

/**
 * Writes on each item of a numbered list the number the reader sees. Done before
 * the items are rewritten one by one: by then their neighbours are gone.
 */
const numberOrderedItems = (html: string): string => {
    if (!/<ol\b/i.test(html)) {
        return html;
    }
    // One entry per open list: the next number, or null in a bulleted list.
    const lists: (number | null)[] = [];
    return html.replace(/<(\/?)(ul|ol|li)\b([^>]*)>/gi, (tag, slash: string, name: string, attributes: string) => {
        const kind = name.toLowerCase();
        if (kind !== 'li') {
            if (slash) {
                lists.pop();
            } else {
                const start = /\bstart=(["']?)(\d+)\1/i.exec(attributes);
                lists.push(kind === 'ol' ? Number(start?.[2] ?? 1) : null);
            }
            return tag;
        }
        const number = lists[lists.length - 1];
        if (slash || number === null || number === undefined) {
            return tag;
        }
        lists[lists.length - 1] = number + 1;
        return `<li ${ITEM_NUMBER_ATTRIBUTE}="${number}"${attributes}>`;
    });
};

/**
 * Rewrites list items innermost-first, so a nested list keeps its own lines and
 * its indentation instead of being glued onto the end of its parent bullet
 * ("- Top Child"), which is what a single flat regex pass produced.
 */
const convertListItemsToMarkdown = (html: string): string => {
    let current = numberOrderedItems(html);

    // Each pass removes one <li>, so the loop always terminates; the bound is
    // only a backstop for pathological input.
    for (let guard = 0; guard < 2000; guard += 1) {
        const match = LEAF_LIST_ITEM_REGEX.exec(current);
        if (!match) {
            break;
        }

        const [block, attributes, inner] = match;
        const isTask = /data-type=(["'])taskItem\1/i.test(attributes);
        const checked = /data-checked=(["'])true\1/i.test(attributes);
        const number = new RegExp(`${ITEM_NUMBER_ATTRIBUTE}="(\\d+)"`).exec(attributes)?.[1];
        const marker = isTask ? `- [${checked ? 'x' : ' '}] ` : number ? `${number}. ` : '- ';
        const indent = '  '.repeat(listDepthAt(current, match.index));

        const lines = richHtmlFragmentToRawLines(inner);
        const ownText = (lines.shift() || '').trim();
        // Wrapped lines of the same item are indented under its text; lines that
        // are already list items keep the indentation they were rendered with.
        const continuation = lines.map((line) => (
            LIST_LINE_REGEX.test(line) ? line : `${indent}${' '.repeat(marker.length)}${line}`
        ));
        const rendered = ownText || continuation.length > 0
            ? [`${indent}${marker}${ownText}`.trimEnd(), ...continuation].join('\n')
            : '';

        // Leading break only: a trailing one would put a blank line between
        // every pair of items once the next item is spliced in.
        current = `${current.slice(0, match.index)}\n${rendered}${current.slice(match.index + block.length)}`;
    }

    return current;
};

export const stripAudioEmbedsFromRichContent = (content: string): string => {
    if (!content) {
        return '';
    }

    const next = stripTransientAudioEmbedState(content);

    if (isRichHtmlContent(next)) {
        return next.trim() || '<p></p>';
    }

    return next.replace(/\n{3,}/g, '\n\n').trim();
};

export const isRichHtmlContent = (content: string): boolean =>
    HTML_TAG_REGEX.test(content || '');

export const normalizeRichHighlightColors = (content: string): string =>
    content.replace(/<mark\b[^>]*>/gi, (tag) => {
        let nextTag = tag.replace(
            /data-color=(["'])([^"']+)\1/gi,
            (_match, quote: string, value: string) => `data-color=${quote}${normalizeHighlightColorForCss(value, value)}${quote}`
        );

        nextTag = nextTag.replace(
            /background-color\s*:\s*([^;"']+)/gi,
            (_match, value: string) => `background-color: ${normalizeHighlightColorForCss(value, value)}`
        );

        return nextTag;
    });

const ensureTrailingEditorParagraph = (html: string): string => {
    const trimmed = (html || '').trim();
    const trailingImageMatch = trimmed.match(TRAILING_IMG_TAG_REGEX);
    if (!trailingImageMatch) {
        return trimmed;
    }

    const trailingImageHtml = trailingImageMatch[0].trim();
    if (!getAudioEmbedAttributesFromHtml(trailingImageHtml)) {
        return trimmed;
    }

    return `${trimmed}<p></p>`;
};

export const richContentToEditorHtml = (
    content: string
): string => {
    const sanitizedContent = stripAudioEmbedsFromRichContent(content);

    if (!sanitizedContent || sanitizedContent === '<p></p>') {
        return '<p></p>';
    }

    if (isRichHtmlContent(sanitizedContent)) {
        return ensureTrailingEditorParagraph(
            normalizeRichHighlightColors(applyAudioSourceMapToHtml(sanitizedContent))
        );
    }

    return ensureTrailingEditorParagraph(
        applyAudioSourceMapToHtml(markdownToTiptapHtml(sanitizedContent))
    );
};

export const richContentToPlainText = (content: string): string => {
    if (!content) {
        return '';
    }

    let normalized = content;

    if (isRichHtmlContent(normalized)) {
        normalized = normalized
            .replace(/<img\b[^>]*>/gi, (match) => (getAudioEmbedAttributesFromHtml(match) ? '\n' : match))
            .replace(/<div\b[^>]*data-audio-player=(["'])true\1[^>]*><\/div>/gi, '\n')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<br\s*\/?>/gi, '\n')
            // A paragraph that only wraps a list item must not contribute its own
            // line break, otherwise every bullet is followed by a blank line.
            .replace(/(?:<\/(?:p|div)>\s*)+(?=<\/li>)/gi, '')
            .replace(/<\/(p|div|li|blockquote|h[1-6])>/gi, '\n')
            .replace(/<(li)\b[^>]*>/gi, '- ')
            .replace(/<\/(ul|ol)>/gi, '\n')
            .replace(/<[^>]+>/g, '');
        normalized = decodeHtmlEntities(normalized);
    }

    return stripMarkdownSyntax(normalized.replace(/!\[audio\]\([^)]+\)/gi, ' '))
        .replace(/\u00a0/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
};

// Private-use sentinels for a checklist marker while the rest of the Markdown is stripped.
const TASK_OPEN_TOKEN = '';
const TASK_DONE_TOKEN = '';
const BULLET_TOKEN = '\uf8fd';
const NUMBER_TOKEN = '\uf8fc';

/**
 * Plain text like richContentToPlainText, but a checklist item keeps its state
 * as "- [ ] item" / "- [x] item". Plain text drops the checkbox, so a ticked
 * and an unticked item read the same: comparing versions showed no change and
 * an instruction such as "keep only what is not done" could not see what was
 * done. Used where the state matters (version compare, text sent to the AI);
 * search, previews and tags keep using the plain text.
 */
const taskAwareText = (
    content: string,
    marks: { open: string; done: string; bullet?: string },
): string => {
    if (!content) {
        return '';
    }
    const sanitized = stripAudioEmbedsFromRichContent(content);
    const markdown = isRichHtmlContent(sanitized)
        ? richContentToAgentMarkdown(sanitized)
        : sanitized;
    let marked = markdown.replace(
        /^([ \t]*)[-*+][ \t]*\[([ xX])?\](?:[ \t]+|$)/gm,
        (_match, indent: string, mark?: string) => `${indent}${mark && mark.toLowerCase() === 'x' ? TASK_DONE_TOKEN : TASK_OPEN_TOKEN}`
    );
    if (marks.bullet) {
        marked = marked
            .replace(/^([ \t]*)[-*+][ \t]+(?=\S)/gm, (_match, indent: string) => `${indent}${BULLET_TOKEN}`)
            // "1." numbers stay: they are what the reader sees in a numbered list.
            .replace(/^([ \t]*)(\d+)[.)][ \t]+(?=\S)/gm, (_match, indent: string, number: string) => `${indent}${NUMBER_TOKEN}${number}${NUMBER_TOKEN}`);
    }
    return stripMarkdownSyntax(marked.replace(/!\[audio\]\([^)]+\)/gi, ' '))
        .split(TASK_OPEN_TOKEN).join(marks.open)
        .split(TASK_DONE_TOKEN).join(marks.done)
        .split(BULLET_TOKEN).join(marks.bullet || '')
        .replace(new RegExp(`${NUMBER_TOKEN}(\\d+)${NUMBER_TOKEN}`, 'g'), '$1. ')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
};

export const richContentToTaskAwarePlainText = (content: string): string =>
    taskAwareText(content, { open: '- [ ] ', done: '- [x] ' });

/**
 * The text as a reader sees it, for Compare: a task reads "☐ milk" / "☑ milk"
 * and a bullet "• milk", never "- [ ]" or other Markdown (UX review
 * 2026-11-20, P2-8). Ticking an item still shows as ☐ → ☑.
 */
export const richContentToReadableText = (content: string): string =>
    taskAwareText(content, { open: '☐ ', done: '☑ ', bullet: '• ' });

/** Same as DRAWING_MARKER in drawing/drawingFormat.ts (not imported: this file stays dependency-light). */
const DRAWING_MARKER = '#vaulto-drawing=';

/**
 * The words a drawing src carries: its typed labels and the handwriting the
 * device recognized (payload keys `t` and `r`, see drawingFormat.ts).
 */
export const drawingWords = (src: string): string => {
    const at = (src || '').indexOf(DRAWING_MARKER);
    if (at === -1) return '';
    try {
        const payload = JSON.parse(decodeURIComponent(src.slice(at + DRAWING_MARKER.length)));
        const labels: string[] = Array.isArray(payload?.t)
            ? payload.t.map((raw: unknown) => (Array.isArray(raw) && typeof raw[4] === 'string' ? raw[4] : ''))
            : [];
        const recognized = Array.isArray(payload?.r) && typeof payload.r[1] === 'string' ? payload.r[1] : '';
        return [...labels, recognized].map((part) => part.trim()).filter(Boolean).join('\n');
    } catch {
        return '';
    }
};

/** The words of every drawing in note HTML, for search (one drawing per paragraph). */
export const drawingWordsIn = (html: string): string => {
    if (!html || html.indexOf(DRAWING_MARKER) === -1) return '';
    const out: string[] = [];
    html.replace(/<img\b[^>]*>/gi, (tag) => {
        const src = /\ssrc=(["'])(.*?)\1/i.exec(tag);
        const words = src ? drawingWords(src[2]) : '';
        if (words) out.push(words);
        return tag;
    });
    return out.join('\n\n');
};

export const richContentToAgentMarkdown = (content: string): string => {
    if (!content) {
        return '';
    }

    const sanitizedContent = stripAudioEmbedsFromRichContent(content);
    if (!isRichHtmlContent(sanitizedContent)) {
        return sanitizedContent.trim();
    }

    let normalized = sanitizedContent
        .replace(/<img\b[^>]*>/gi, (match) => {
            if (getAudioEmbedAttributesFromHtml(match)) return '\n';
            // A drawing reaches the AI as its labels and recognized handwriting.
            const src = /\ssrc=(["'])(.*?)\1/i.exec(match);
            if (src && src[2].includes(DRAWING_MARKER)) {
                const words = drawingWords(src[2]);
                return words ? `<p>[Handwritten: ${escapeHtml(words).replace(/\n/g, ' / ')}]</p>` : '\n';
            }
            return match;
        })
        .replace(/<div\b[^>]*data-audio-player=(["'])true\1[^>]*><\/div>/gi, '\n')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '');

    normalized = convertListItemsToMarkdown(normalized);

    normalized = decodeHtmlEntities(
        normalized
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/(p|div|blockquote|h[1-6])>/gi, '\n')
            .replace(/<\/(ul|ol)>/gi, '\n')
            .replace(/<[^>]+>/g, '')
    );

    return normalizeAgentTextWhitespace(normalized);
};

// Private-use sentinels: underline has no Markdown syntax, so the adapter keeps
// it as literal <u>...</u>, which the blanket tag strip below would eat.
const UNDERLINE_OPEN_TOKEN = '\uE000';
const UNDERLINE_CLOSE_TOKEN = '\uE001';

const convertInlineMarksToMarkdown = (html: string): string =>
    html
        .replace(/<a\b[^>]*\bhref=(["'])([^"']*)\1[^>]*>([\s\S]*?)<\/a>/gi, (_match, _quote, href: string, text: string) => (
            href ? `[${text}](${href})` : text
        ))
        .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
        .replace(/<mark\b[^>]*>([\s\S]*?)<\/mark>/gi, '==$1==')
        .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
        .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, '_$2_')
        .replace(/<(s|del|strike)\b[^>]*>([\s\S]*?)<\/\1>/gi, '~~$2~~')
        .replace(/<u\b[^>]*>/gi, UNDERLINE_OPEN_TOKEN)
        .replace(/<\/u>/gi, UNDERLINE_CLOSE_TOKEN);

/**
 * Stored rich HTML as Markdown in the adapter's dialect (one line per block, an
 * empty line per empty paragraph). The live editor serializes its own document
 * more precisely; this is the fallback for when it is not mounted, e.g. while
 * the raw view is open or when copying a note.
 */
export const richContentToMarkdown = (content: string): string => {
    if (!content) {
        return '';
    }

    const sanitizedContent = stripAudioEmbedsFromRichContent(content);
    if (!isRichHtmlContent(sanitizedContent)) {
        return sanitizedContent.trim();
    }

    let normalized = sanitizedContent
        .replace(/<img\b[^>]*>/gi, (match) => {
            const audio = getAudioEmbedAttributesFromHtml(match);
            return audio?.path ? `<p>![audio](${audio.path})</p>` : '';
        })
        .replace(/<div\b[^>]*data-audio-player=(["'])true\1[^>]*><\/div>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '');

    normalized = convertInlineMarksToMarkdown(normalized)
        .replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `${'#'.repeat(Number(level))} `)
        .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_match, inner: string) => (
            inner
                .replace(/<p\b[^>]*>/gi, '> ')
                .replace(/<\/p>/gi, '\n')
        ));

    normalized = convertListItemsToMarkdown(normalized);

    normalized = decodeHtmlEntities(
        normalized
            // An empty paragraph is one empty line, not its <br> plus its close.
            .replace(/<p\b[^>]*>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>/gi, '\n')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/(p|div|h[1-6])>/gi, '\n')
            .replace(/<\/(ul|ol)>/gi, '\n')
            .replace(/<[^>]+>/g, '')
    );

    return normalized
        .split(UNDERLINE_OPEN_TOKEN).join('<u>')
        .split(UNDERLINE_CLOSE_TOKEN).join('</u>')
        .replace(/\u00a0/g, ' ')
        // A list is closed right after its last item's line break.
        .replace(/\n\n(?=\s*(?:[-*]\s|\d+[.)]\s))/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n+$/, '')
        .replace(/^\n+/, '');
};

/**
 * Short multi-line preview for note cards: keeps line structure and shows
 * checklist state instead of folding everything into one run-on sentence.
 */
export const richContentToPreviewText = (content: string, maxLines: number = 8, maxLength: number = 220): string => {
    const markdown = richContentToMarkdown(content);
    const lines: string[] = [];
    let length = 0;

    for (const rawLine of markdown.split('\n')) {
        if (lines.length >= maxLines || length >= maxLength) {
            break;
        }
        if (/^\s*!\[(?:audio|processing)\]\([^)]*\)\s*$/i.test(rawLine)) {
            continue;
        }

        const indent = (rawLine.match(/^\s*/)?.[0].length || 0) >= 2 ? '  ' : '';
        const task = rawLine.match(/^\s*[-*]\s*\[([ xX]?)\]\s*(.*)$/);
        const bullet = task ? null : rawLine.match(/^\s*[-*+]\s+(.*)$/);
        const ordered = task || bullet ? null : rawLine.match(/^\s*(\d+[.)])\s+(.*)$/);
        const body = task?.[2] ?? bullet?.[1] ?? ordered?.[2] ?? rawLine.replace(/^\s*(?:#{1,6}\s+|>\s?)/, '');
        const text = stripMarkdownSyntax(body).replace(/<\/?u>/gi, '').replace(/\s+/g, ' ').trim();
        if (!text) {
            continue;
        }

        const marker = task
            ? (task[1].trim() ? '☑ ' : '☐ ')
            : bullet
                ? '• '
                : ordered
                    ? `${ordered[1]} `
                    : '';
        const line = `${indent}${marker}${text}`;
        lines.push(line);
        length += line.length;
    }

    const preview = lines.join('\n');
    return preview.length > maxLength ? `${preview.slice(0, maxLength).trimEnd()}…` : preview;
};

/**
 * Title shown for an untitled note, taken from its first line so a heading
 * like "Weekend plan" does not borrow words from the list below it. A short
 * first sentence is used whole; a longer one is cut to its first words with
 * an ellipsis, so the title never reads as a finished phrase ("Ship v2 is").
 */
const LEADING_LIST_MARKER_REGEX = /^(?:[-*+•]\s+|[☐☑]\s*|[-*+]?\s*\[[ xX]?\]\s+|\d+[.)]\s+)/;

/**
 * A line without its list marker: checkbox glyphs (☐ ☑), "- [ ]", bullets and
 * "1." numbers belong to the list, not to a title made from the line.
 */
export const stripLeadingListMarker = (line: string): string => {
    let result = (line || '').trim();
    for (let guard = 0; guard < 4; guard += 1) {
        const next = result.replace(LEADING_LIST_MARKER_REGEX, '').trim();
        if (next === result) break;
        result = next;
    }
    return result;
};

export const deriveAutoTitleFromPlainText = (plainText: string, maxWords: number = 6): string => {
    const firstLine = (plainText || '')
        .split('\n')
        .map((line) => stripLeadingListMarker(line))
        .find(Boolean) || '';
    const sentence = firstLine.split(/(?<=[.!?。！？])\s|[:;]\s/)[0].replace(/[.!?。！？:;,]+$/, '');
    const words = sentence
        .split(/\s+/)
        // List markers and #tags are not part of a title.
        .filter((token) => token && !/^[-*_•☐☑]+$/.test(token) && !/^#[\p{L}\p{N}]/u.test(token));

    if (words.length <= maxWords) {
        const title = words.join(' ');
        // Scripts without spaces (Chinese, Japanese) arrive as one long token.
        return title.length > 40 ? `${title.slice(0, 24).trimEnd()}…` : title;
    }
    return `${words.slice(0, Math.min(4, maxWords)).join(' ').replace(/[,;:]+$/, '')}…`;
};

/** Words that open spoken sentences without saying what the note is about. */
const SPOKEN_CONNECTIVES = new Set([
    'and', 'so', 'well', 'ok', 'okay', 'right', 'then', 'now', 'um', 'uh', 'erm', 'hmm', 'like', 'basically',
    'actually', 'anyway', 'also', 'but', 'yeah', 'yes', 'oh', 'alright',
    'и', 'а', 'но', 'ну', 'так', 'вот', 'итак', 'короче', 'значит', 'типа', 'в', 'общем', 'слушай', 'смотри',
    'короч', 'ладно', 'да', 'э', 'эм', 'ой', 'кстати', 'потом', 'теперь',
]);

const isConnectiveOnly = (words: string[]): boolean =>
    words.every((word) => SPOKEN_CONNECTIVES.has(word.toLocaleLowerCase().replace(/[^\p{L}]/gu, '')));

/**
 * Connectives that also carry meaning at the start of a title ("Then and now",
 * "Вот так вот, жизнь", "А, Б и В варианты"): an opening made of them stays.
 * "в" counts only as part of "в общем".
 */
const AMBIGUOUS_OPENERS = new Set(['then', 'now', 'а', 'в', 'вот', 'так']);

const isSpokenOpening = (words: string[]): boolean => {
    const plain = words.map((word) => word.toLocaleLowerCase().replace(/[^\p{L}]/gu, ''));
    return plain.length > 0 && plain.every((word, index) => SPOKEN_CONNECTIVES.has(word)
        && (!AMBIGUOUS_OPENERS.has(word) || (word === 'в' && plain[index + 1] === 'общем')));
};

/**
 * A title for a guest's voice note, made on the device (guests have no cloud
 * LLM). Unlike deriveAutoTitleFromPlainText it prefers a natural break - the
 * first sentence, else its first clause - over words cut mid-phrase. When the
 * opening runs on, the note stays untitled (the list shows its text): the
 * first words cut with "…" only repeated the text below (review 2026-11-20, P3-4).
 */
export const deriveTitleFromTranscript = (text: string, maxWords: number = 8): string => {
    const firstLine = (text || '')
        .split('\n')
        .map((line) => stripLeadingListMarker(line))
        .find(Boolean) || '';
    const tokens = (value: string) => value
        .split(/\s+/)
        .filter((token) => token && !/^[-*_•☐☑]+$/.test(token) && !/^#[\p{L}\p{N}]/u.test(token));
    const clean = (value: string) => value.replace(/[\s.!?。！？:;,，、…—–-]+$/, '').trim();
    const capitalize = (value: string) => value.charAt(0).toLocaleUpperCase() + value.slice(1);

    let sentenceEnd = firstLine.length;
    for (let index = 0; index < firstLine.length; index += 1) {
        const char = firstLine[index];
        const numericDot = char === '.' && /\d/.test(firstLine[index - 1] || '') && /\d/.test(firstLine[index + 1] || '');
        if (/[.!?。！？]/.test(char) && !numericDot) {
            sentenceEnd = index + 1;
            break;
        }
    }
    // A spoken opening ("And so,", "Well, okay,", "Ну, короче,") is not a title:
    // leading clauses made only of such words are dropped.
    let sentence = clean(firstLine.slice(0, sentenceEnd));
    for (let guard = 0; guard < 4; guard += 1) {
        // A dash counts only between spaces: "So -5 degrees" keeps its minus.
        const opening = sentence.match(/^([^,;:，；：—–]*?)\s*(?:[,;:，；：]|\s[—–-](?=\s))\s*(?=\S)/u);
        if (!opening || !isSpokenOpening(tokens(opening[1]))) break;
        sentence = sentence.slice(opening[0].length);
    }
    const words = tokens(sentence);
    if (words.length === 0 || isConnectiveOnly(words)) return '';
    // Scripts without spaces (Chinese, Japanese) arrive as one long token.
    if (words.length === 1 && words[0].length > 30) {
        const clause = clean(words[0].split(/[，、：；,;:]/)[0] || '');
        return clause.length <= 30 ? clause : '';
    }
    if (words.length <= maxWords && sentence.length <= 60) {
        return capitalize(words.join(' '));
    }
    const clause = tokens(clean(sentence.split(/[,;:，；：]\s|\s[—–-]\s/)[0] || ''));
    if (clause.length >= 2 && clause.length <= maxWords && !isConnectiveOnly(clause)) {
        return capitalize(clause.join(' '));
    }
    return '';
};

const SCRIPT_RANGES: Array<[string, RegExp]> = [
    ['latin', /[A-Za-z\u00c0-\u024f]/],
    ['cyrillic', /[\u0400-\u04ff]/],
    ['greek', /[\u0370-\u03ff]/],
    ['arabic', /[\u0600-\u06ff]/],
    ['hebrew', /[\u0590-\u05ff]/],
    ['devanagari', /[\u0900-\u097f]/],
    ['kana', /[\u3040-\u30ff]/],
    ['han', /[\u3400-\u4dbf\u4e00-\u9fff]/],
    ['hangul', /[\uac00-\ud7af]/],
];

const scriptsIn = (text: string): Set<string> => {
    const found = new Set<string>();
    for (const char of text || '') {
        for (const [name, regex] of SCRIPT_RANGES) {
            if (regex.test(char)) {
                found.add(name);
                break;
            }
        }
    }
    return found;
};

/**
 * True when every writing system used by `title` also appears in `context`.
 * The agent is told to keep the note's language but occasionally answers an
 * English checklist with a Russian title; such a title is dropped so the
 * caller falls back to one derived from the content itself.
 */
export const titleMatchesContextScript = (title: string, context: string): boolean => {
    const titleScripts = scriptsIn(title);
    if (titleScripts.size === 0) {
        return true;
    }
    const contextScripts = scriptsIn(context);
    if (contextScripts.size === 0) {
        return true;
    }
    for (const script of titleScripts) {
        if (!contextScripts.has(script)) {
            return false;
        }
    }
    return true;
};

const STRUCTURAL_MARKDOWN_LINE_REGEX = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/;

/**
/** Trailing spaces of every line (Markdown hard breaks) in model output; HTML is left alone. */
export const stripTrailingLineSpaces = (text: string): string =>
    !text || isRichHtmlContent(text) ? (text || '') : text.replace(/[ \t]+$/gm, '');

/**
 * Model output is CommonMark, where a blank line merely separates blocks. The
 * editor adapter makes every line its own paragraph (with the paragraph's own
 * spacing) and every blank line an empty paragraph, so "One.\n\nTwo." showed a
 * double gap the preview did not have. A single blank line is only a separator
 * and is dropped; a run of two or more blank lines between plain paragraphs is
 * deliberate spacing and keeps one empty line. Blank lines next to headings,
 * list items and quotes are always dropped.
 */
export const normalizeModelMarkdownForEditor = (markdown: string): string => {
    if (!markdown || isRichHtmlContent(markdown)) {
        return markdown || '';
    }

    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const result: string[] = [];
    let insideFence = false;

    lines.forEach((line, index) => {
        if (/^\s*```/.test(line)) {
            insideFence = !insideFence;
        }

        if (insideFence) {
            result.push(line);
            return;
        }
        if (line.trim() !== '') {
            // Models end lines with Markdown's two-space break; each line already
            // becomes its own paragraph, so the spaces would only linger as text.
            result.push(line.replace(/[ \t]+$/, ''));
            return;
        }

        const previous = result[result.length - 1];
        const next = lines.slice(index + 1).find((candidate) => candidate.trim() !== '');
        if (previous === undefined || next === undefined || previous.trim() === '') {
            return;
        }

        if (STRUCTURAL_MARKDOWN_LINE_REGEX.test(previous) || STRUCTURAL_MARKDOWN_LINE_REGEX.test(next)) {
            return;
        }

        // Only the second blank line of a run counts: one is a mere separator.
        const followedByBlank = index + 1 < lines.length && lines[index + 1].trim() === '';
        if (followedByBlank) {
            result.push('');
        }
    });

    return result.join('\n');
};

/**
 * Whether the HTML the editor reports is its rendering of the HTML it was just
 * given. Tiptap rewrites what it loads (task items gain a checkbox, attribute
 * order and empty paragraphs change), so for Markdown-born content, such as an
 * accepted AI version, the two never matched exactly and every later edit was
 * held back as "still loading": a ticked box was neither saved nor undoable.
 */
export const isEditorRenderingOf = (expectedHtml: string, reportedHtml: string): boolean =>
    expectedHtml === reportedHtml
    || richContentToMarkdown(expectedHtml) === richContentToMarkdown(reportedHtml);

/**
 * Whether `next` is only the editor's own rendering of `previous`: Markdown
 * loaded into the visual editor comes back as HTML with the same document.
 * Recording that echo as an undo step made Undo right after a new version
 * "do nothing" (it went back to the same text in Markdown form). Only a
 * Markdown -> HTML pair can be an echo; HTML carries details (highlight colours,
 * drawings) that the Markdown comparison would not see.
 */
export const isEditorEchoOf = (previous: string, next: string): boolean => {
    if (previous === next) {
        return true;
    }
    if (!previous || !next || isRichHtmlContent(previous) || !isRichHtmlContent(next)) {
        return false;
    }
    return richContentToMarkdown(richContentToEditorHtml(previous)) === richContentToMarkdown(next);
};

/**
 * Whether the text the editor reports is only its own rendering of `content`
 * (what the screen holds: the stored note, or the editor's last reported
 * edit), not an edit. Tiptap turns stored Markdown or plain text into HTML and
 * rewrites attributes; saving that form on a mere open and Back moved the
 * note's date every time and synced it as changed (redroid check of rc127).
 * Real edits reach the screen through onChange before a flush returns, so
 * there the texts are equal; on a late answer, the pushed copy that holds
 * unreported keystrokes differs in its words and is kept.
 */
export const isUneditedRenderingOf = (content: string, reported: string): boolean => {
    const base = stripAudioEmbedsFromRichContent(content);
    const next = stripAudioEmbedsFromRichContent(reported);
    if (base === next) {
        return true;
    }
    const rendered = stripAudioEmbedsFromRichContent(richContentToEditorHtml(base));
    return rendered === next || isEditorRenderingOf(rendered, next);
};

export const hasMeaningfulRichContent = (content: string): boolean => {
    const sanitizedContent = stripAudioEmbedsFromRichContent(content);

    if (!sanitizedContent || sanitizedContent === '<p></p>') {
        return false;
    }

    if (richContentToPlainText(sanitizedContent).trim().length > 0) {
        return true;
    }

    // An empty checklist item ("Checklist" tapped, nothing typed) is not
    // content: it left blank ghost notes in the list.
    return /<img\b/i.test(sanitizedContent) || hasAudioEmbeds(sanitizedContent);
};

const TRAILING_EMPTY_PARAGRAPHS_REGEX = /(?:<p(?:\s[^>]*)?>(?:\s|&nbsp;|<br\s*[^>]*>)*<\/p>\s*)+$/i;

export const appendPlainTextSnippetToRichContent = (base: string, snippet: string): string => {
    const normalizedSnippet = (snippet || '').trim();
    if (!normalizedSnippet) {
        return base || '';
    }

    if (!base) {
        return isRichHtmlContent(base) ? `<p>${escapeHtml(normalizedSnippet)}</p>` : normalizedSnippet;
    }

    if (!isRichHtmlContent(base)) {
        const normalizedBase = base.replace(/\s+$/g, '');
        if (!normalizedBase) {
            return normalizedSnippet;
        }
        if (normalizedBase.endsWith('\n')) {
            return `${normalizedBase}${normalizedSnippet}`;
        }
        return `${normalizedBase}\n${normalizedSnippet}`;
    }

    // Empty paragraphs at the end (an empty first line, Enter pressed before
    // recording) would leave a blank line above the inserted text, as plain
    // text bases drop their trailing whitespace above.
    const trimmedBase = base.trim().replace(TRAILING_EMPTY_PARAGRAPHS_REGEX, '');
    const snippetHtml = isRichHtmlContent(normalizedSnippet)
        ? normalizedSnippet.trim()
        : markdownToTiptapHtml(normalizedSnippet);
    return `${trimmedBase}${snippetHtml}`;
};

export const removeAudioFromRichContent = (content: string, audioPath: string): string => {
    return removeAudioEmbedFromContent(content, audioPath);
};

export const extractEmbeddedAudioPaths = (content: string): string[] =>
    extractAudioEmbedPaths(stripAudioEmbedsFromRichContent(content));
