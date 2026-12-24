/**
 * Pure conversions for export/import (no app imports, so tests can load it).
 */
import { cutFileText, splitFrontMatter } from './markdownVault';

export interface ImportedNote {
    title: string;
    content: string;
}

const MAX_TITLE = 100;

/** A file name that works on every OS, unique within `used`. */
export const safeFileName = (title: string, used: Set<string>, fallback = 'note'): string => {
    const base = cutFileText((title || '')
        .replace(/[\\/:*?"<>|#\u0000-\u001f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(), 60)
        .replace(/[. ]+$/, '') || fallback;
    let name = `${base}.md`;
    let counter = 2;
    while (used.has(name.toLowerCase())) {
        name = `${base} (${counter}).md`;
        counter += 1;
    }
    used.add(name.toLowerCase());
    return name;
};

/** One Markdown file per note: the title as a heading, then the text. */
export const noteToMarkdownFile = (title: string, markdown: string, createdAt?: string): string => {
    const parts: string[] = [];
    if (title.trim()) parts.push(`# ${title.trim()}`);
    if (createdAt) parts.push(`<!-- created: ${createdAt} -->`);
    if (markdown.trim()) parts.push(markdown.trim());
    return `${parts.join('\n\n')}\n`;
};

// An audio card as richContentToMarkdown writes it ("![audio](<stored path>)"),
// and a recording still being processed (no file yet). The path is written as
// stored, so it may hold balanced brackets: a shared file keeps its own name
// ("WhatsApp Audio (1).opus").
const AUDIO_LINK = /!\[audio\]\(((?:[^()\n]|\([^()\n]*\))*)\)/gi;
const PROCESSING_LINK = /!\[processing\]\((?:[^()\n]|\([^()\n]*\))*\)/gi;

/**
 * Rewrites the audio links of each line; a line that held only links and is
 * empty afterwards goes (with no blank line left in its place), other lines and
 * the user's own blank lines stay as they were.
 */
const replaceLinksByLine = (markdown: string, replaceAudio: (path: string) => string): string => {
    const out: string[] = [];
    let dropped = false;
    for (const line of markdown.split('\n')) {
        const hasLink = /!\[(?:audio|processing)\]\(/i.test(line);
        const next = hasLink
            ? line.replace(PROCESSING_LINK, '').replace(AUDIO_LINK, (_match, path: string) => replaceAudio(path))
            : line;
        if (hasLink && !next.trim()) {
            dropped = true;
            continue;
        }
        // The blank line that separated a dropped card from the text is not doubled.
        if (dropped && !next.trim() && out.length > 0 && !out[out.length - 1].trim()) continue;
        dropped = false;
        out.push(next);
    }
    return out.join('\n').trim();
};

const audioKey = (path: string): string | null => {
    let value = path.trim();
    try {
        value = decodeURI(value);
    } catch {
        // A stray "%" is part of the name.
    }
    return normalizeAudioFilePath(value);
};

/** A relative Markdown link to an archive entry ("recordings/Call - 1.m4a"). */
const archiveLink = (entry: string): string =>
    encodeURI(entry).replace(/\(/g, '%28').replace(/\)/g, '%29');

/**
 * The exported text of a note never carries a path of this device
 * ("![audio](file:///data/user/0/…)" means nothing anywhere else and shows
 * where the app keeps its files): a recording added to the archive links to
 * its entry ("![audio](recordings/Call.m4a)"), any other audio card and a
 * recording still being processed are left out. `entries`: stored path → archive
 * entry name, for the recordings written to the ZIP.
 */
export const rewriteExportAudioLinks = (markdown: string, entries: Array<{ path: string; entry: string }> = []): string => {
    if (!/!\[(?:audio|processing)\]\(/i.test(markdown || '')) return markdown || '';
    const byKey = new Map<string, string>();
    entries.forEach(({ path, entry }) => {
        const key = audioKey(path);
        if (key && !byKey.has(key)) byKey.set(key, entry);
    });
    return replaceLinksByLine(markdown, (path) => {
        const key = path.trim() ? audioKey(path) : null;
        const entry = key ? byKey.get(key) : undefined;
        return entry ? `![audio](${archiveLink(entry)})` : '';
    });
};

/**
 * Audio cards in an imported file are dropped: the import takes text only, and
 * the path (a device path in older exports, an archive entry in newer ones)
 * would give the new note a player for a file it does not own.
 */
export const stripImportedAudioLinks = (text: string): string => {
    if (!/!\[(?:audio|processing)\]\(/i.test(text)) return text;
    return replaceLinksByLine(text, () => '');
};

/** A Markdown/text file back into a note: a leading "# heading" becomes the title. */
export const parseTextNote = (text: string, fileName: string): ImportedNote | null => {
    // Obsidian (and our own "Export for Obsidian") files start with YAML front matter.
    const front = splitFrontMatter(text || '');
    if (front) {
        const note = parseTextNote(front.body, fileName);
        const title = (front.data.title || '').trim().slice(0, MAX_TITLE);
        if (!title) return note;
        if (!note) return { title, content: '' };
        // A heading repeating the title stays the title, not the first line of the text.
        return { title, content: note.title === title ? note.content : stripImportedAudioLinks(front.body.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()) };
    }
    const clean = stripImportedAudioLinks((text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/<!-- created: [^>]*-->\n*/g, ''));
    const lines = clean.split('\n');
    const first = lines.findIndex((line) => line.trim());
    if (first === -1) return null;
    const heading = lines[first].match(/^#\s+(.+)$/);
    if (heading) {
        const body = lines.slice(first + 1).join('\n').trim();
        return { title: heading[1].trim().slice(0, MAX_TITLE), content: body };
    }
    const isMarkdownName = /\.(md|markdown)$/i.test(fileName);
    const fromName = fileName.replace(/\.[^.]+$/, '').trim();
    return {
        // A named .md file keeps its name as the title; plain text stays untitled.
        title: isMarkdownName && !/^(untitled|note)\b/i.test(fromName) ? fromName.slice(0, MAX_TITLE) : '',
        content: clean.trim(),
    };
};

interface KeepNote {
    title?: string;
    textContent?: string;
    listContent?: Array<{ text?: string; isChecked?: boolean }>;
    labels?: Array<{ name?: string }>;
    isTrashed?: boolean;
}

const toTag = (label: string) => `#${label.trim().replace(/\s+/g, '_')}`;

/** A Google Keep Takeout JSON note (labels become #tags). Null when not a Keep note. */
export const parseKeepNote = (json: string): ImportedNote | null => {
    let data: KeepNote;
    try {
        data = JSON.parse(json);
    } catch {
        return null;
    }
    if (!data || typeof data !== 'object' || (!('textContent' in data) && !('listContent' in data))) return null;
    if (data.isTrashed) return null;
    const body = Array.isArray(data.listContent)
        ? data.listContent
            .filter((item) => item?.text?.trim())
            .map((item) => `- [${item.isChecked ? 'x' : ' '}] ${item.text!.trim()}`)
            .join('\n')
        : (data.textContent || '').trim();
    const tags = (data.labels || []).map((label) => label?.name || '').filter(Boolean).map(toTag);
    const content = [body, tags.join(' ')].filter(Boolean).join('\n\n');
    const title = (data.title || '').trim().slice(0, MAX_TITLE);
    return title || content ? { title, content } : null;
};

/** The fields of a note that decide whether and how it is exported. */
export interface ExportCandidate {
    deleted?: boolean;
    pending_delete?: boolean;
    locked?: boolean;
    is_protected?: boolean;
    has_audio?: boolean;
    improvements?: Array<{ deleted?: boolean }> | null;
}

/** What the ZIP will hold, told to the user before anything is shared. */
export interface ExportSummary {
    /** Notes written out as Markdown: the version shown in the app. */
    exportable: number;
    /** Protected notes never leave the device unencrypted. */
    skippedProtected: number;
    /** Not decrypted on this device yet (no key): nothing readable to write. */
    skippedLocked: number;
    /** Exported notes whose recordings stay in the app. */
    withAudio: number;
    /** Exported notes that have other versions (original or AI), which stay in the app. */
    withOtherVersions: number;
    /** Drawings (and pasted pictures) of readable notes, written as pictures (a drawing-only note too). */
    drawings: number;
    /** Readable notes with drawings and no text. */
    drawingOnly: number;
    /**
     * Readable notes with no text or drawing whose recording is on this device:
     * they can only go out as audio ("With recordings").
     */
    voiceOnly: number;
    /** Readable notes with nothing to write: no text, drawing or recording on this device. */
    skippedNoContent: number;
}

/** What the export can write for one readable note, besides the skip reasons. */
export interface ExportContent<T> {
    /** A title or text for a Markdown file. */
    hasText: (note: T) => boolean;
    /** Drawings in the version that is exported. */
    drawings?: (note: T) => number;
    /** A recording of the note is on this device (defaults to has_audio). */
    hasRecording?: (note: T) => boolean;
}

/**
 * Counts what an export will contain and what is left out, and why: no note
 * disappears silently (exploratory QA 2026-12-17: a list of voice notes
 * without text was reported as "no notes").
 */
export const summarizeExport = <T extends ExportCandidate>(
    notes: T[],
    content: ((note: T) => boolean) | ExportContent<T>,
): ExportSummary => {
    const { hasText, drawings = () => 0, hasRecording = (note: T) => !!note.has_audio }: ExportContent<T> =
        typeof content === 'function' ? { hasText: content } : content;
    const summary: ExportSummary = {
        exportable: 0, skippedProtected: 0, skippedLocked: 0, withAudio: 0, withOtherVersions: 0,
        drawings: 0, drawingOnly: 0, voiceOnly: 0, skippedNoContent: 0,
    };
    for (const note of notes) {
        if (note.deleted || note.pending_delete) continue;
        if (note.is_protected) {
            summary.skippedProtected += 1;
            continue;
        }
        if (note.locked) {
            summary.skippedLocked += 1;
            continue;
        }
        const pictures = Math.max(0, drawings(note) || 0);
        summary.drawings += pictures;
        if (!hasText(note)) {
            if (pictures > 0) summary.drawingOnly += 1;
            else if (hasRecording(note)) summary.voiceOnly += 1;
            else summary.skippedNoContent += 1;
            continue;
        }
        summary.exportable += 1;
        if (note.has_audio) summary.withAudio += 1;
        if ((note.improvements || []).some((version) => !version.deleted)) summary.withOtherVersions += 1;
    }
    return summary;
};

/** How many notes "Export for Obsidian" writes: one file for every note with anything in it. */
export const vaultNoteCount = (summary: ExportSummary): number =>
    summary.exportable + summary.drawingOnly + summary.voiceOnly;

/** What the export dialog offers for a summary and the recordings found on this device. */
export interface ExportChoice {
    /** "Export": Markdown files and drawings. */
    plain: boolean;
    /** "With recordings". */
    withAudio: boolean;
    /**
     * Why there is nothing to offer: 'empty' only when there are no notes at
     * all; 'unreadable' when every note is protected or locked; 'noContent'
     * when some readable note has nothing that can be written out.
     */
    nothing: null | 'empty' | 'unreadable' | 'noContent';
}

export const exportChoice = (summary: ExportSummary, audioFiles: number): ExportChoice => {
    const plain = summary.exportable > 0 || summary.drawings > 0;
    const withAudio = audioFiles > 0;
    if (plain || withAudio) return { plain, withAudio, nothing: null };
    if (summary.voiceOnly > 0 || summary.skippedNoContent > 0) return { plain, withAudio, nothing: 'noContent' };
    if (summary.skippedProtected > 0 || summary.skippedLocked > 0) return { plain, withAudio, nothing: 'unreadable' };
    return { plain, withAudio, nothing: 'empty' };
};

// ---------------------------------------------------------------------------
// Audio: taking the user's own recordings out of the app.

const pad2 = (value: number) => String(value).padStart(2, '0');

/** "YYYY-MM-DD" in the device's time zone, or '' for a missing/invalid date. */
export const localDateStamp = (iso?: string | null): string => {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
};

/**
 * A readable file name (no extension) for a note's recording: the title and
 * the day it was made, e.g. "Standup with Anna 2026-12-17". Characters that
 * break file systems or share targets are dropped; letters of any script stay.
 */
export const audioFileBaseName = (title: string, createdAt?: string | null, fallback = 'Vaulto recording'): string => {
    const cleanTitle = cutFileText((title || '')
        .replace(/[\\/:*?"<>|#%&{}$!'`@=+\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(), 60)
        .replace(/[. ]+$/, '')
        .replace(/^[. ]+/, '');
    const stamp = localDateStamp(createdAt);
    return [cleanTitle || fallback, stamp].filter(Boolean).join(' ');
};

/** One way to compare audio paths: no file:// scheme, single slashes, absolute. */
export const normalizeAudioFilePath = (value?: string | null): string | null => {
    if (!value || !value.trim()) return null;
    let normalized = value.trim().replace(/^file:\/\/\/?/, '').replace(/\/+/g, '/');
    if (!normalized.startsWith('/')) normalized = `/${normalized}`;
    return normalized;
};

export interface NoteAudioSources {
    /** The note's own recording (notes.audio_file_path). */
    mainPath?: string | null;
    /** Rows of voice_recordings: recordings added to the note later. */
    recordings?: Array<{ file_path?: string | null; created_at?: string | null }>;
    /** Audio cards found in the note's text, in reading order. */
    embeddedPaths?: Array<string | null | undefined>;
}

/**
 * Every recording of a note once, oldest first: the note's own recording,
 * then the ones added later, then any audio card only the text knows about.
 * Paths are returned as stored (first spelling seen).
 */
export const pickNoteAudioFiles = (sources: NoteAudioSources): string[] => {
    const seen = new Set<string>();
    const picked: string[] = [];
    const add = (path?: string | null) => {
        const key = normalizeAudioFilePath(path);
        if (!key || seen.has(key)) return;
        seen.add(key);
        picked.push((path as string).trim());
    };
    add(sources.mainPath);
    const recordings = [...(sources.recordings || [])].sort((a, b) => {
        const left = a.created_at ? Date.parse(a.created_at) : 0;
        const right = b.created_at ? Date.parse(b.created_at) : 0;
        return (Number.isNaN(left) ? 0 : left) - (Number.isNaN(right) ? 0 : right);
    });
    recordings.forEach((recording) => add(recording.file_path));
    (sources.embeddedPaths || []).forEach(add);
    return picked;
};

/**
 * How many recordings of a note have no file on this device (not downloaded
 * yet, only on another device, or lost), so an export with recordings names
 * them instead of leaving them out unsaid. `paths`: pickNoteAudioFiles;
 * `present`: those of them whose file is here. A note marked with audio that
 * has no path counts as one. A card in the text may still name the file the
 * note's own audio had before it was downloaded again: with that audio here,
 * one card of a missing file is taken for it unless another card names it.
 */
export const missingRecordingCount = (note: {
    hasAudio?: boolean;
    /** The note's audio is on the server. */
    remote?: boolean;
    mainPath?: string | null;
    embeddedPaths?: Array<string | null | undefined>;
    paths: string[];
    present: string[];
}): number => {
    const here = new Set(note.present.map(normalizeAudioFilePath));
    const missing = note.paths.filter((path) => !here.has(normalizeAudioFilePath(path)));
    const main = normalizeAudioFilePath(note.mainPath);
    if (!main) {
        const unnamed = !!note.hasAudio && (!!note.remote || note.paths.length === 0);
        return unnamed ? Math.max(1, missing.length) : missing.length;
    }
    const cards = new Set((note.embeddedPaths || []).map(normalizeAudioFilePath));
    const staleCard = here.has(main) && !cards.has(main) && missing.some((path) => cards.has(normalizeAudioFilePath(path)));
    return missing.length - (staleCard ? 1 : 0);
};

/**
 * File names for a note's recordings: "<base>.m4a" for one, "<base> - 1.m4a",
 * "<base> - 2.ogg"... for several. `used` (lower-cased names) keeps them
 * unique across notes in one archive.
 */
export const audioEntryNames = (base: string, extensions: string[], used: Set<string> = new Set()): string[] => {
    const several = extensions.length > 1;
    return extensions.map((extension, index) => {
        const ext = (extension || 'm4a').replace(/^\./, '').toLowerCase();
        const stem = several ? `${base} - ${index + 1}` : base;
        let name = `${stem}.${ext}`;
        let counter = 2;
        while (used.has(name.toLowerCase())) {
            name = `${stem} (${counter}).${ext}`;
            counter += 1;
        }
        used.add(name.toLowerCase());
        return name;
    });
};

/**
 * Recordings are stored as hex of AES-GCM over base64 audio: about 8/3 of the
 * audio's size on disk. Turns the stored size back into the audio's size.
 */
export const estimatedAudioBytes = (storedBytes: number): number =>
    storedBytes > 0 ? Math.round((storedBytes * 3) / 8) : 0;

/** "about 12 MB" style size for a confirmation dialog: "<1 MB", "12 MB", "1.4 GB". */
export const formatApproxSize = (bytes: number): string => {
    const mb = bytes / (1024 * 1024);
    if (mb < 1) return '<1 MB';
    if (mb < 1024) return `${Math.round(mb)} MB`;
    return `${(mb / 1024).toFixed(1)} GB`;
};

// ---------------------------------------------------------------------------
// Export archive

/**
 * One file of an export ZIP, in the form the native writer takes
 * (ZipWriterModule): text (deflated), base64 bytes, a file in the app cache
 * copied a piece at a time (a recording only the JS side could decrypt), or a
 * stored recording decrypted straight into the archive (`key` in hex, `size`
 * and `crc` from ZipWriterModule.checkEncryptedAudio). `store`: already
 * compressed (audio, PNG), written as is.
 */
export type ArchiveEntry =
    | { path: string; kind: 'text'; data: string }
    | { path: string; kind: 'base64'; data: string; store?: boolean }
    | { path: string; kind: 'file'; data: string; store?: boolean; size?: number }
    | { path: string; kind: 'encryptedAudio'; data: string; key: string; size: number; crc: number; store?: boolean };

/**
 * Why the archive cannot be written as planned, or null: a name an unzip tool
 * would write outside its folder (as ZipWriter.checkPath refuses), or two
 * names that are one file on Windows and macOS.
 */
export const archiveEntriesProblem = (entries: ArchiveEntry[]): string | null => {
    const seen = new Set<string>();
    for (const entry of entries) {
        const path = entry.path || '';
        if (!path || path.length > 1024 || path.startsWith('/') || path.endsWith('/') || /[\\\u0000]/.test(path) || /^[A-Za-z]:/.test(path)
            || path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
            return `Bad entry name: ${path}`;
        }
        const key = path.toLowerCase();
        if (seen.has(key)) return `Duplicate entry: ${path}`;
        seen.add(key);
    }
    return null;
};

/** JSZip (the fallback without the native writer) holds every entry in memory: no file entries. */
export const archiveFitsInJs = (entries: ArchiveEntry[]): boolean =>
    entries.every((entry) => entry.kind === 'text' || entry.kind === 'base64');

/** Per-entry headers and the central directory, generously. */
const ARCHIVE_OVERHEAD_PER_ENTRY = 256;

/**
 * At most how many bytes the archive takes on disk: recordings and pictures
 * stored as they are, text at worst undeflated (UTF-8, up to 3 bytes a char).
 */
export const archiveBytesUpperBound = (entries: ArchiveEntry[]): number => entries.reduce((sum, entry) => {
    const body = entry.kind === 'text'
        ? entry.data.length * 3
        : entry.kind === 'base64'
            ? Math.ceil((entry.data.length * 3) / 4)
            : entry.size || 0;
    return sum + body + ARCHIVE_OVERHEAD_PER_ENTRY + entry.path.length * 2;
}, 1024);

/** Room left for everything else on the phone, beyond the archive itself. */
export const EXPORT_FREE_SPACE_MARGIN = 32 * 1024 * 1024;

/**
 * Whether the archive surely does not fit in `freeBytes` (what the system
 * reports, null when unknown): the export then stops before writing anything
 * and says why, instead of filling the disk and failing at the end.
 */
export const archiveWontFit = (entries: ArchiveEntry[], freeBytes: number | null | undefined): boolean => {
    if (typeof freeBytes !== 'number' || !Number.isFinite(freeBytes) || freeBytes <= 0) return false;
    return archiveBytesUpperBound(entries) + EXPORT_FREE_SPACE_MARGIN > freeBytes;
};

export const NO_SPACE = 'no_space';

/** The error an export throws when the disk is full (or would be). */
export const noSpaceError = (): Error => Object.assign(new Error(NO_SPACE), { code: 'NO_SPACE' });

/**
 * A full disk, from the native writer (NO_SPACE), the system's own text
 * (ENOSPC, as expo-file-system passes it on) or noSpaceError.
 */
export const isNoSpaceError = (error: unknown): boolean => {
    const value = error as { code?: unknown; message?: unknown } | null | undefined;
    if (!value) return false;
    if (value.code === 'NO_SPACE' || value.message === NO_SPACE) return true;
    return typeof value.message === 'string' && /ENOSPC|No space left on device/i.test(value.message);
};

/**
 * Whether decrypted recordings of `bytes` surely do not fit in `freeBytes`
 * (null when unknown). Leaves room for the rest of the phone, but no more than
 * the recordings' own size: a short one is still sent from a nearly full phone.
 */
export const sharedAudioWontFit = (bytes: number, freeBytes: number | null | undefined): boolean => {
    if (typeof freeBytes !== 'number' || !Number.isFinite(freeBytes) || freeBytes <= 0) return false;
    return bytes + Math.min(bytes, EXPORT_FREE_SPACE_MARGIN) > freeBytes;
};

export type ShareAudioProblem = 'noSpace' | 'locked' | 'missing' | 'tooLarge' | 'unreadable' | 'failed';

/** Why a recording could not be sent, from the native code's error codes and the JS side's messages. */
export const shareAudioProblem = (error: unknown): ShareAudioProblem => {
    if (isNoSpaceError(error)) return 'noSpace';
    const value = error as { code?: unknown; message?: unknown } | null | undefined;
    const message = typeof value?.message === 'string' ? value.message : '';
    if (/E2EE locked|Master key missing|key ?store|secure ?store/i.test(message)) return 'locked';
    if (/ENOENT|No such file/i.test(message)) return 'missing';
    if (recordingSkipReason(error) === 'tooLarge' || /OutOfMemoryError|Out of memory|Failed to allocate a \d+ byte allocation/i.test(message)) return 'tooLarge';
    if (value?.code === 'BAD_TAG' || value?.code === 'UNSUPPORTED' || /invalid (ciphertext|tag|hex)|ghash tag|\bEIO\b|\bEACCES\b/i.test(message)) return 'unreadable';
    return 'failed';
};

export type RecordingSkipReason = 'tooLarge' | 'unreadable' | 'notOnDevice';

/** A recording (or a drawing, a picture) that could not be added to an export. */
export interface SkippedRecording {
    /** The note's name in the archive (or the recording's fallback name). */
    note: string;
    reason: RecordingSkipReason;
    /** The audio's size when known (too large). */
    bytes?: number;
}

/** AudioTooLargeError (utils/audioSizeLimit) without importing it: anything else is "unreadable". */
export const recordingSkipReason = (error: unknown): RecordingSkipReason => {
    const value = error as { code?: unknown; message?: unknown } | null | undefined;
    return value && (value.code === 'audio_too_large' || value.message === 'audio_too_large') ? 'tooLarge' : 'unreadable';
};

export interface SkippedRecordingsNotice {
    /** Recordings left out in all. */
    count: number;
    /** Those of them with no file on this device. */
    notOnDevice: number;
    /** One line per note and reason, the first `maxListed` of them. */
    listed: Array<{ note: string; reason: RecordingSkipReason; count: number; bytes: number }>;
    /** Lines not listed. */
    more: number;
}

/** What the user is told after an export that left recordings out; null when none was. */
export const skippedRecordingsNotice = (skipped: SkippedRecording[] | undefined, maxListed = 5): SkippedRecordingsNotice | null => {
    if (!skipped || skipped.length === 0) return null;
    const lines: SkippedRecordingsNotice['listed'] = [];
    const byKey = new Map<string, SkippedRecordingsNotice['listed'][number]>();
    for (const item of skipped) {
        const key = `${item.reason}\u0000${item.note}`;
        const line = byKey.get(key);
        if (line) {
            line.count += 1;
            line.bytes += item.bytes || 0;
        } else {
            const added = { note: item.note, reason: item.reason, count: 1, bytes: item.bytes || 0 };
            byKey.set(key, added);
            lines.push(added);
        }
    }
    return { count: skipped.length, notOnDevice: skipped.filter((item) => item.reason === 'notOnDevice').length, listed: lines.slice(0, maxListed), more: Math.max(0, lines.length - maxListed) };
};

type Translate = (key: string, fallback: string, values?: Record<string, unknown>) => string;

/** One line per note and reason; `several`: the words for a note with more than one. */
const skippedLines = (notice: SkippedRecordingsNotice, t: Translate, several: (note: string, count: number) => string): string[] => {
    const lines = notice.listed.map((line) => {
        const what = line.count > 1
            ? several(line.note, line.count)
            : t('data.exportAudioSkippedNote', '“{{note}}”', { note: line.note });
        const why = line.reason === 'tooLarge'
            ? (line.bytes > 0
                ? t('data.exportAudioSkippedTooLargeSize', 'too large to export on this device ({{size}})', { size: formatApproxSize(line.bytes) })
                : t('data.exportAudioSkippedTooLarge', 'too large to export on this device'))
            : line.reason === 'notOnDevice'
                ? t('data.exportAudioSkippedNotOnDevice', 'no file on this device (not downloaded yet, or lost)')
                : t('data.exportAudioSkippedUnreadable', 'could not be read');
        return `• ${what}: ${why}`;
    });
    if (notice.more > 0) lines.push(t('data.exportAudioSkippedMore', '…and more: {{count}}', { count: notice.more }));
    return lines;
};

/**
 * The notice in words: "Recordings not included: 2. They stay in Vaulto. —
 * “Lecture” (2 recordings, 340 MB): too large for this device", in the
 * user's language through `t`.
 */
export const formatSkippedRecordings = (notice: SkippedRecordingsNotice, t: Translate): string => [
    // "They stay on this device" is not said of recordings that are not on it.
    notice.notOnDevice > 0
        ? t('data.exportAudioSkippedTotal', 'Recordings not included in the export: {{count}}.', { count: notice.count })
        : t('data.exportAudioSkippedCount', 'Recordings not included in the export: {{count}}. They stay in Vaulto on this device.', { count: notice.count }),
    ...skippedLines(notice, t, (note, count) => t('data.exportAudioSkippedNoteCount', '“{{note}}” (recordings: {{count}})', { note, count })),
].join('\n');

/** The same notice for drawings and pictures (skippedRecordingsNotice of ExportResult.skippedPictures). */
export const formatSkippedPictures = (notice: SkippedRecordingsNotice, t: Translate): string => [
    t('data.exportPicturesSkippedCount', 'Drawings and pictures not included in the export: {{count}}. They stay in Vaulto on this device.', { count: notice.count }),
    ...skippedLines(notice, t, (note, count) => t('data.exportPicturesSkippedNoteCount', '“{{note}}” (pictures: {{count}})', { note, count })),
].join('\n');

// ---------------------------------------------------------------------------
// Import of a ZIP

/** JSZip reads the whole archive into JS memory (base64 and its bytes): only small ones. */
export const IMPORT_ZIP_JS_MAX_BYTES = 20 * 1024 * 1024;

/** The text files an import reads from a ZIP; Takeout's HTML twins of Keep notes are skipped. */
export const IMPORT_ZIP_SUFFIXES = ['.json', '.md', '.markdown', '.txt'];

/** Limits of the native reader: one note's file, and all of them together. */
export const IMPORT_ZIP_LIMITS = { maxEntryBytes: 5 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024 };

/** Whether an entry of an imported ZIP is a text file to parse (no folder, no macOS resource fork). */
export const isImportableZipEntry = (name: string): boolean => {
    if (!name || name.endsWith('/')) return false;
    const segments = name.split('/');
    if (segments.includes('__MACOSX')) return false;
    const base = segments[segments.length - 1];
    if (base.startsWith('._')) return false;
    const lower = base.toLowerCase();
    return IMPORT_ZIP_SUFFIXES.some((suffix) => lower.endsWith(suffix));
};

export type ZipImportRoute = 'native' | 'js' | 'tooLarge';

/**
 * How to read an imported ZIP of `bytes` (null when unknown): natively when the
 * reader is there, whatever its size; else with JSZip only when it is small
 * enough for JS memory. An archive of unknown size is tried with JSZip, as before.
 */
export const zipImportRoute = (nativeReader: boolean, bytes: number | null | undefined): ZipImportRoute => {
    if (nativeReader) return 'native';
    if (typeof bytes === 'number' && bytes > IMPORT_ZIP_JS_MAX_BYTES) return 'tooLarge';
    return 'js';
};

/** What an import could not read, for the user. */
export interface ImportProblems {
    /** ZIPs too large to read on this device (no native reader). */
    tooLargeArchives: string[];
    /** Text files inside archives over the size limit, left out. */
    tooLargeEntries: number;
    /** Archives with more text than the limits: the rest was not read. */
    truncatedArchives: string[];
    /** Files that are damaged or no ZIP at all. */
    unreadableFiles: string[];
    /** Notes and files left out one by one: damaged inside an archive, over the count limit, not saved. */
    notImported: number;
}

export const emptyImportProblems = (): ImportProblems => ({
    tooLargeArchives: [], tooLargeEntries: 0, truncatedArchives: [], unreadableFiles: [], notImported: 0,
});

/** The problems in words, one line each, through `t`; empty when none. */
export const formatImportProblems = (problems: ImportProblems, t: Translate): string[] => [
    ...problems.tooLargeArchives.map((name) => t('data.importZipTooLarge', '“{{name}}” is too large to import on this device.', { name })),
    ...(problems.tooLargeEntries > 0
        ? [t('data.importEntriesTooLarge', 'Files too large to import were skipped: {{count}}.', { count: problems.tooLargeEntries })]
        : []),
    ...problems.truncatedArchives.map((name) => t('data.importZipTruncated', 'Only part of “{{name}}” was imported: it holds more notes than can be imported at once.', { name })),
    ...problems.unreadableFiles.map((name) => t('data.importUnreadable', '“{{name}}” could not be read.', { name })),
    ...(problems.notImported > 0
        ? [t('data.importNotImported', 'Notes or files not imported: {{count}}.', { count: problems.notImported })]
        : []),
];
