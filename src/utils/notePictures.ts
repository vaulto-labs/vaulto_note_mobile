/**
 * The pictures in a note's text, for the exports: drawings, and pictures pasted
 * from elsewhere. Every export reads them here, so none sees fewer than another
 * ("Export for Obsidian" had a search of its own that found no real drawing:
 * the SVG in a drawing's src quotes its attributes with ').
 */
import { DRAWING_MARKER, drawingHasContent, parseDrawingSrc, type DrawingDocument } from '../drawing/drawingFormat';

export type NotePicture =
    /** `doc` null: the drawing's data is damaged. */
    | { kind: 'drawing'; src: string; doc: DrawingDocument | null }
    /** A picture kept in the note itself (a data: address). */
    | { kind: 'embedded'; src: string; alt: string }
    /** A picture on the web; `url` is ready for a Markdown link. */
    | { kind: 'link'; src: string; url: string; alt: string };

// Quoted values are skipped whole (a ">" in an alt text does not end the tag),
// and a tag cut off at the end of the text still counts. No two parts can match
// the same character, so a src of any length is read in one pass.
const IMG_TAG = /<img\b[^<>"']*(?:(?:"[^"]*(?:"|$)|'[^']*(?:'|$))[^<>"']*)*(?:>|$)/gi;
/** Recordings and "still processing" cards: richContentToMarkdown and the audio links handle them. */
const AUDIO_TAG = /#vaulto-audio=|\bvaulto-(?:audio|processing):|\salt=["']audio-preview["']|\sdata-audio-/i;

/** The editor's HTML escapes a few characters in attributes; a label's no-break space is one of them. */
const decodeAttribute = (value: string): string => (value.includes('&')
    ? value
        .replace(/&nbsp;/gi, '\u00a0')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&(?:#39|#x27|apos);/gi, "'")
        .replace(/&#96;/g, '`')
        // Last on purpose: "&amp;lt;" is "&lt;", not "<".
        .replace(/&amp;/gi, '&')
    : value);

const attribute = (tag: string, name: string): string => {
    const match = new RegExp(`\\s${name}=(?:"([^"]*)|'([^']*))`, 'i').exec(tag);
    return decodeAttribute(match?.[1] ?? match?.[2] ?? '');
};

/** The picture of an <img> tag; null for a tag that is none (a recording), 'empty' for a drawing with nothing in it. */
const pictureOf = (tag: string): NotePicture | 'empty' | null => {
    const src = attribute(tag, 'src');
    if (src.includes(DRAWING_MARKER)) {
        const doc = parseDrawingSrc(src);
        return doc && !drawingHasContent(doc) ? 'empty' : { kind: 'drawing', src, doc };
    }
    if (AUDIO_TAG.test(tag)) return null;
    if (/^data:image\//i.test(src)) return { kind: 'embedded', src, alt: attribute(tag, 'alt') };
    if (/^https?:\/\//i.test(src)) {
        const url = src.trim().replace(/[\s()<>\\]/g, (ch) => (ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch)));
        return { kind: 'link', src, url, alt: attribute(tag, 'alt') };
    }
    return null;
};

/**
 * Takes the pictures out of note HTML. Each one that `keepsPlace` leaves a
 * mark where it was, which survives the conversion to Markdown (images do
 * not) and which fillPictures turns into a link: mark N is pictures[N].
 */
export const takeNotePictures = (
    html: string,
    keepsPlace: (picture: NotePicture) => boolean = () => true,
): { html: string; pictures: NotePicture[] } => {
    const pictures: NotePicture[] = [];
    if (!/<img\b/i.test(html || '')) return { html: html || '', pictures };
    const next = html.replace(IMG_TAG, (tag) => {
        const picture = pictureOf(tag);
        if (!picture) return tag;
        if (picture === 'empty') return '';
        pictures.push(picture);
        return keepsPlace(picture) ? `<p>![picture](vaulto-picture:${pictures.length - 1})</p>` : '';
    });
    return { html: next, pictures };
};

/** Puts `texts[N]` (a link, or words saying what is missing) where picture N was. */
export const fillPictures = (markdown: string, texts: string[]): string =>
    markdown.replace(/!\[picture\]\(vaulto-picture:(\d+)\)/g, (_match, index: string) => texts[Number(index)] ?? '');

/** A Markdown picture link. An alt text of "audio" would read as one of the app's recordings. */
export const pictureLink = (alt: string, target: string): string => {
    const text = alt.replace(/[[\]\\\s]+/g, ' ').trim();
    return `![${/^(?:audio|processing)$/i.test(text) ? '' : text}](${target})`;
};

export interface PictureFile {
    ext: string;
    data: string;
    /** `data` is base64, otherwise text (SVG). */
    base64: boolean;
}

const EXTENSIONS: Record<string, string> = { jpeg: 'jpg', 'svg+xml': 'svg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' };

/** The file inside a data:image/… address; null when it cannot be read. */
export const embeddedPictureFile = (src: string): PictureFile | null => {
    const head = /^data:image\/([a-z0-9.+-]+)([^,]*),/i.exec(src);
    if (!head) return null;
    const type = head[1].toLowerCase();
    const ext = EXTENSIONS[type] || type.replace(/[^a-z0-9]/g, '');
    try {
        const body = src.slice(head[0].length);
        if (/;\s*base64\s*$/i.test(head[2])) {
            const data = (body.includes('%') ? decodeURIComponent(body) : body).replace(/\s+/g, '');
            return data && !/[^A-Za-z0-9+/=]/.test(data) ? { ext, data, base64: true } : null;
        }
        // Only SVG is text.
        return ext === 'svg' && body ? { ext, data: decodeURIComponent(body), base64: false } : null;
    } catch {
        return null;
    }
};
