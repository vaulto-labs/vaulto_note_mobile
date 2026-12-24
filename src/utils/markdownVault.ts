/**
 * Pure parts of "Export for Obsidian": a folder of Markdown files the user owns,
 * one per note, with YAML front matter and attachments linked by relative path,
 * so any local tool or AI can read the notes without a server (notes are E2EE:
 * a cloud connector to them is exactly what Vaulto cannot offer).
 * No app imports here, so tests can load it.
 */
import { extractTags } from './tags';

/** Same marker as drawing/drawingFormat (DRAWING_MARKER); kept here to stay pure. */
const DRAWING_MARKER = '#vaulto-drawing=';
/** Placeholder a drawing <img> becomes before the HTML is turned into Markdown. */
export const VAULT_DRAWING_TOKEN = 'vaulto-drawing:';
export const VAULT_ATTACHMENTS_DIR = 'attachments';

// ---------------------------------------------------------------------------
// Front matter

/** A YAML scalar that is always read back as the same string. */
export const yamlString = (value: string): string =>
    `"${(value || '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r\n?|\n/g, '\\n')
        .replace(/\t/g, '\\t')
        // Other control characters are not allowed in YAML at all.
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')}"`;

export interface VaultFrontMatter {
    id: string;
    title: string;
    created?: string | null;
    updated?: string | null;
    tags: string[];
}

const validDate = (value?: string | null): string | null => {
    if (!value) return null;
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : new Date(time).toISOString();
};

/**
 * Obsidian "Properties": title, created, updated, tags (without "#", as
 * Obsidian wants them), id. Dates are ISO 8601 in UTC.
 */
export const buildFrontMatter = (data: VaultFrontMatter): string => {
    const lines = ['---', `title: ${yamlString(data.title)}`];
    const created = validDate(data.created);
    const updated = validDate(data.updated);
    if (created) lines.push(`created: ${created}`);
    if (updated) lines.push(`updated: ${updated}`);
    if (data.tags.length === 0) lines.push('tags: []');
    else lines.push('tags:', ...data.tags.map((tag) => `  - ${yamlString(tag)}`));
    lines.push(`id: ${yamlString(data.id)}`, 'source: vaulto', '---');
    return `${lines.join('\n')}\n`;
};

const unquoteYaml = (raw: string): string => {
    const value = raw.trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return value.slice(1, -1).replace(/\\(["\\nt])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch));
    }
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
    return value;
};

/**
 * A leading "---" YAML block split off a Markdown file (ours, Obsidian's or
 * another app's). Only flat "key: value" pairs are read; lists are skipped.
 * Null when the file has no front matter.
 */
export const splitFrontMatter = (text: string): { data: Record<string, string>; body: string } | null => {
    const match = (text || '').replace(/^\uFEFF/, '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
    if (!match) return null;
    const data: Record<string, string> = {};
    let keys = 0;
    for (const line of match[1].split(/\r?\n/)) {
        if (!line.trim() || /^\s*#/.test(line) || /^\s+\S/.test(line) || /^-\s/.test(line)) continue;
        const pair = line.match(/^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/);
        // Text between two "---" rules is the note's own text, not properties.
        if (!pair) return null;
        keys += 1;
        if (pair[2]) data[pair[1]] = unquoteYaml(pair[2]);
    }
    if (keys === 0) return null;
    return { data, body: text.replace(/^\uFEFF/, '').slice(match[0].length) };
};

// ---------------------------------------------------------------------------
// File names

/**
 * `value` cut to `max` UTF-16 units with no half of an emoji left (at the cut
 * or already in the text): encodeURI throws on one, and a single such title
 * failed the whole export.
 */
export const cutFileText = (value: string, max: number): string => value
    .slice(0, max)
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * A title made safe as one path segment: no separators, no "..", nothing
 * Windows or Obsidian links refuse. Attachments are named from it too.
 */
export const vaultFileStem = (title: string, fallback = 'Untitled'): string => {
    let base = cutFileText((title || '')
        .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(), 80)
        .replace(/^[. ]+/, '')
        .replace(/[. ]+$/, '');
    if (!base) base = fallback;
    if (WINDOWS_RESERVED.test(base)) base = `${base}_`;
    return base;
};

/**
 * A note file name that works on every OS and as an Obsidian link target
 * (no \ / : * ? " < > | # ^ [ ]), unique (case-insensitively) within `used`.
 */
export const vaultFileName = (title: string, used: Set<string>, extension = 'md', fallback = 'Untitled'): string => {
    const base = vaultFileStem(title, fallback);
    const ext = extension.replace(/^\./, '');
    let name = `${base}.${ext}`;
    let counter = 2;
    while (used.has(name.toLowerCase())) {
        name = `${base} ${counter}.${ext}`;
        counter += 1;
    }
    used.add(name.toLowerCase());
    return name;
};

/** A relative path for a Markdown link: each segment percent-encoded (spaces, brackets...). */
export const vaultLinkPath = (path: string): string =>
    path.split('/').map((segment) => encodeURIComponent(segment).replace(/[()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

/** The title of a note for its file name: the title, else its first line of text. */
export const vaultNoteTitle = (title: string, markdown: string): string =>
    title.trim() || (markdown.split('\n').find((line) => line.trim()) || '').replace(/^[#>*\-\s[\]x]+/, '').trim();

// ---------------------------------------------------------------------------
// Links

const DRAWING_IMG = /<img\b[^>]*?\bsrc=(["'])(data:image\/svg\+xml[^"']*?#vaulto-drawing=[^"']*)\1[^>]*>/gi;

/**
 * Each drawing <img> of note HTML becomes a placeholder paragraph that
 * survives the HTML -> Markdown conversion (which drops images), so the
 * drawing's picture is linked where the drawing was. Returns the drawings'
 * srcs in order: placeholder N is srcs[N].
 */
export const markDrawingImages = (html: string): { html: string; srcs: string[] } => {
    const srcs: string[] = [];
    if (!html || !html.includes(DRAWING_MARKER)) return { html: html || '', srcs };
    const next = html.replace(DRAWING_IMG, (_match, _quote: string, src: string) => {
        srcs.push(src);
        return `<p>![drawing](${VAULT_DRAWING_TOKEN}${srcs.length - 1})</p>`;
    });
    return { html: next, srcs };
};

/** One way to compare audio paths (as noteTransferFormat.normalizeAudioFilePath). */
const audioKey = (value: string): string => {
    let normalized = value.trim().replace(/^file:\/\/\/?/, '').replace(/\/+/g, '/');
    try {
        normalized = decodeURI(normalized);
    } catch {
        // Keep it as is.
    }
    return normalized.startsWith('/') ? normalized : `/${normalized}`;
};

export interface VaultLinks {
    /** Device audio path -> path of the copied file, relative to the note. */
    audio?: Map<string, string> | Record<string, string>;
    /** Drawing N -> relative path of its picture; null/missing: no picture. */
    drawings?: Array<string | null | undefined>;
    /** Shown instead of a recording that is not in the export. */
    audioMissingText?: string;
    /** Shown instead of a drawing that could not be written. */
    drawingMissingText?: string;
    /** Alt text of links. */
    audioAlt?: string;
    drawingAlt?: string;
}

const lookupAudio = (links: VaultLinks, path: string): string | undefined => {
    const map = links.audio;
    if (!map) return undefined;
    const key = audioKey(path);
    if (map instanceof Map) {
        for (const [from, to] of map) if (audioKey(from) === key) return to;
        return undefined;
    }
    const hit = Object.keys(map).find((from) => audioKey(from) === key);
    return hit ? map[hit] : undefined;
};

/**
 * Turns the app's internal references in exported Markdown into links into
 * the vault: recordings ("![audio](/data/...)", a device path that means
 * nothing elsewhere) and drawing placeholders become relative links to
 * attachments/, or a short note when the file is not in the export. Device
 * paths never stay in the text. Returns the text and the audio paths linked.
 */
export const rewriteVaultLinks = (markdown: string, links: VaultLinks): { markdown: string; linkedAudio: string[] } => {
    const linkedAudio: string[] = [];
    const audioAlt = links.audioAlt || 'Recording';
    const drawingAlt = links.drawingAlt || 'Drawing';
    const lines = (markdown || '').split('\n').flatMap((line): string[] => {
        // A recording still being processed has no file yet.
        if (/^\s*!\[processing\]\([^)]*\)\s*$/i.test(line)) return [];
        return [line];
    });
    const text = lines.join('\n')
        // A stored file name may hold balanced brackets ("Audio (1).opus").
        .replace(/!\[audio\]\(((?:[^()\n]|\([^()\n]*\))*)\)/gi, (_match, path: string) => {
            const target = path.trim() ? lookupAudio(links, path) : undefined;
            if (target) {
                linkedAudio.push(path.trim());
                return `![${audioAlt}](${vaultLinkPath(target)})`;
            }
            return links.audioMissingText ? `*${links.audioMissingText}*` : '';
        })
        .replace(new RegExp(`!\\[drawing\\]\\(${VAULT_DRAWING_TOKEN}(\\d+)\\)`, 'g'), (_match, index: string) => {
            const target = links.drawings?.[Number(index)];
            if (target) return `![${drawingAlt}](${vaultLinkPath(target)})`;
            return links.drawingMissingText ? `*${links.drawingMissingText}*` : '';
        });
    return { markdown: text.replace(/\n{3,}/g, '\n\n').trim(), linkedAudio };
};

// ---------------------------------------------------------------------------
// The note file

export interface VaultSection {
    heading: string;
    body: string;
}

export interface VaultNote {
    id: string;
    title: string;
    created?: string | null;
    updated?: string | null;
    /** The version shown in the app, links already rewritten. */
    body: string;
    /** The speech-to-text transcript, when it is not already the body. */
    transcript?: string | null;
    transcriptHeading?: string;
    /** Other versions (original, AI), each under its own heading. */
    versions?: VaultSection[];
    versionsHeading?: string;
    /** Recordings not linked from the text: relative paths. */
    recordings?: string[];
    recordingsHeading?: string;
    audioAlt?: string;
}

const squash = (value: string) => value.replace(/\s+/g, ' ').trim().toLocaleLowerCase();

/** True when the transcript adds something the body does not already say. */
export const transcriptAddsText = (transcript: string | null | undefined, body: string): boolean => {
    const spoken = squash(transcript || '');
    return !!spoken && !squash(body).includes(spoken);
};

/** Headings inside a section start below the section's own heading level. */
const nestHeadings = (markdown: string, minLevel: number): string => {
    let inFence = false;
    return markdown.split('\n').map((line) => {
        if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
        if (inFence) return line;
        const heading = line.match(/^(#{1,6})(\s.*)$/);
        if (!heading) return line;
        return `${'#'.repeat(Math.min(6, Math.max(heading[1].length, minLevel - 1) + 1))}${heading[2]}`;
    }).join('\n');
};

/**
 * One note as an Obsidian-ready Markdown file: front matter (tags from the
 * #tags in the title and text, which stay in the text too), the text, then
 * optional sections: recordings, transcript, other versions.
 */
export const buildVaultNote = (note: VaultNote): string => {
    const body = (note.body || '').trim();
    const tags = extractTags(`${note.title}\n${body}`);
    const parts: string[] = [buildFrontMatter({ id: note.id, title: note.title, created: note.created, updated: note.updated, tags })];
    if (body) parts.push(body);
    const recordings = (note.recordings || []).filter(Boolean);
    if (recordings.length > 0) {
        const alt = note.audioAlt || 'Recording';
        parts.push(`## ${note.recordingsHeading || 'Recordings'}\n\n${recordings.map((path) => `![${alt}](${vaultLinkPath(path)})`).join('\n')}`);
    }
    if (note.transcript && transcriptAddsText(note.transcript, body)) {
        parts.push(`## ${note.transcriptHeading || 'Transcript'}\n\n${note.transcript.trim()}`);
    }
    const versions = (note.versions || []).filter((version) => version.body.trim());
    if (versions.length > 0) {
        parts.push(`## ${note.versionsHeading || 'Other versions'}`);
        versions.forEach((version) => {
            parts.push(`### ${version.heading.replace(/\s+/g, ' ').trim() || 'Version'}\n\n${nestHeadings(version.body.trim(), 4)}`);
        });
    }
    // Front matter is followed directly by the text.
    return `${parts[0]}${parts.length > 1 ? `\n${parts.slice(1).join('\n\n')}\n` : ''}`;
};

/** "Vaulto notes 2026-12-23": the folder the ZIP unpacks into (the vault). */
export const vaultFolderName = (now: Date = new Date()): string => {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `Vaulto notes ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};
