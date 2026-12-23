import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import JSZip from 'jszip';
import type { Note } from '../api/notes';
import { richContentToMarkdown } from '../utils/richContent';
import { stripStoredTitleMarkdown } from '../utils/markdownUtils';
import { extractAudioEmbedPaths } from '../utils/audioEmbeds';
import { audioExtension, audioMimeType } from '../utils/audioFormat';
import { AudioService } from './AudioService';
import { drawingHasContent, drawingSrcsIn, parseDrawingSrc, buildDrawingSvg, type DrawingDocument } from '../drawing/drawingFormat';
import { DEFAULT_PAPER } from '../drawing/paper';
import { renderDrawingForExport } from '../drawing/DrawingCanvas';
import { getVoiceRecordingsLocal } from './DatabaseService';
import {
    audioEntryNames,
    audioFileBaseName,
    estimatedAudioBytes,
    ExportSummary,
    ImportedNote,
    noteToMarkdownFile,
    parseKeepNote,
    parseTextNote,
    pickNoteAudioFiles,
    normalizeAudioFilePath,
    rewriteExportAudioLinks,
    safeFileName,
    summarizeExport,
} from '../utils/noteTransferFormat';
import {
    buildVaultNote,
    markDrawingImages,
    rewriteVaultLinks,
    VAULT_ATTACHMENTS_DIR,
    vaultFileName,
    vaultFileStem,
    vaultFolderName,
    vaultNoteTitle,
    type VaultSection,
} from '../utils/markdownVault';
import { buildVariantDisplayLabels } from '../i18n/variantLabels';
import type { TFunction } from 'i18next';

const MAX_IMPORT = 1000;

export interface ExportResult {
    exported: number;
    /** Protected notes are never written out in plain text. */
    skippedProtected: number;
    /** Recordings added to the ZIP (only when asked for). */
    audioFiles?: number;
    /** Drawings added to the ZIP as pictures. */
    drawings?: number;
}

export interface ExportOptions {
    /** Add the recordings stored on this device, decrypted, under recordings/. */
    includeAudio?: boolean;
    /** Owner of the local voice_recordings rows. */
    userId?: string | null;
}

const toFileUri = (path: string): string => (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) ? path : `file://${path}`);

/** Notes whose text (and recordings) may leave the app in plain form. */
const isReadableForExport = (note: Note): boolean =>
    !note.deleted && !note.pending_delete && !note.locked && !note.is_protected;

/** Stored size of each recording file that is really on this device. */
const presentAudioFiles = async (paths: string[]): Promise<Array<{ path: string; size: number }>> => {
    const present: Array<{ path: string; size: number }> = [];
    for (const path of paths) {
        const info = await FileSystem.getInfoAsync(toFileUri(path)).catch(() => null);
        if (info?.exists && !info.isDirectory) present.push({ path, size: 'size' in info ? info.size || 0 : 0 });
    }
    return present;
};

/**
 * Every recording of a note: its own, the ones added later (voice_recordings)
 * and audio cards in the text of any version. Paths only; files may be gone.
 */
export const noteAudioPaths = async (note: Note, userId?: string | null): Promise<string[]> => {
    const recordings = userId ? await getVoiceRecordingsLocal(userId, note.id).catch(() => []) : [];
    const texts = [note.content || '', ...(note.improvements || []).filter((v) => !v.deleted).map((v) => v.content || '')];
    return pickNoteAudioFiles({
        mainPath: note.audio_file_path,
        recordings: [...(note.voice_files || []), ...recordings],
        embeddedPaths: texts.flatMap((text) => extractAudioEmbedPaths(text)),
    });
};

export interface AudioExportPlan {
    files: number;
    /** Approximate size of the recordings once decrypted. */
    bytes: number;
    /** Notes with at least one recording on this device. */
    noteIds: string[];
}

/** How many recordings an export "with recordings" would add, and roughly how big. */
export const planNotesAudio = async (notes: Note[], userId?: string | null): Promise<AudioExportPlan> => {
    let files = 0;
    let stored = 0;
    const noteIds: string[] = [];
    for (const note of notes) {
        if (!isReadableForExport(note)) continue;
        const present = await presentAudioFiles(await noteAudioPaths(note, userId));
        if (present.length > 0) noteIds.push(note.id);
        files += present.length;
        stored += present.reduce((sum, file) => sum + file.size, 0);
    }
    return { files, bytes: estimatedAudioBytes(stored), noteIds };
};

const SHARE_DIR = () => `${FileSystem.cacheDirectory}audio-share/`;
// The receiving app has read the file long before this.
const scheduleDelete = (uri: string) => {
    setTimeout(() => { void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined); }, 60_000);
};

export type ShareAudioResult = 'shared' | 'missing';

/**
 * Hands a note's own recording(s) to the share sheet under a readable name
 * ("<title> <date>.m4a"). Recordings are stored encrypted, so each one is
 * decrypted into a private cache folder that is cleared afterwards. Several
 * recordings (a note with added takes) go out as one ZIP, since a share sheet
 * takes a single file. A meeting is already one joined file.
 * Returns 'missing' when none of the files is on this device (not downloaded
 * yet, or deleted).
 */
export const shareNoteAudio = async (input: { title: string; createdAt?: string | null; paths: string[] }): Promise<ShareAudioResult> => {
    const present = await presentAudioFiles(input.paths);
    if (present.length === 0) return 'missing';
    if (!FileSystem.cacheDirectory) throw new Error('Export cache unavailable');
    const dir = SHARE_DIR();
    // Leftovers of an earlier share: plaintext audio never stays around.
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    const base = audioFileBaseName(input.title, input.createdAt);

    let uri: string;
    let mimeType: string;
    if (present.length === 1) {
        const plain = await AudioService.readAudioBase64(present[0].path);
        const [name] = audioEntryNames(base, [audioExtension(plain, present[0].path)]);
        uri = `${dir}${encodeURIComponent(name)}`;
        mimeType = audioMimeType(plain, present[0].path);
        await FileSystem.writeAsStringAsync(uri, plain, { encoding: FileSystem.EncodingType.Base64 });
    } else {
        const zip = new JSZip();
        const payloads: string[] = [];
        for (const file of present) payloads.push(await AudioService.readAudioBase64(file.path));
        const names = audioEntryNames(base, payloads.map((plain, index) => audioExtension(plain, present[index].path)));
        // Audio is already compressed: store it as is.
        payloads.forEach((plain, index) => zip.file(names[index], plain, { base64: true, compression: 'STORE' }));
        const archive = await zip.generateAsync({ type: 'base64' });
        uri = `${dir}${encodeURIComponent(`${base}.zip`)}`;
        mimeType = 'application/zip';
        await FileSystem.writeAsStringAsync(uri, archive, { encoding: FileSystem.EncodingType.Base64 });
    }
    try {
        await Sharing.shareAsync(uri, {
            mimeType,
            dialogTitle: 'Vaulto',
            ...(mimeType === 'application/zip' ? { UTI: 'public.zip-archive' } : {}),
        });
    } finally {
        scheduleDelete(uri);
    }
    return 'shared';
};

/** The content of the version shown in the app (the one that is exported). */
const exportedContent = (note: Note): string =>
    note.improvements?.find((improvement) => improvement.is_active)?.content || note.content || '';

/**
 * `markdown`: the text with no audio cards (a device path must not leave the
 * phone); `withAudio(entries)`: the text with its cards linked to the
 * recordings added to the archive.
 */
const exportedText = (note: Note) => {
    const title = stripStoredTitleMarkdown(note.title || '').trim();
    const raw = richContentToMarkdown(exportedContent(note)).trim();
    const markdown = rewriteExportAudioLinks(raw);
    const withAudio = (entries: Array<{ path: string; entry: string }>) => rewriteExportAudioLinks(raw, entries);
    return { title, markdown, withAudio };
};

/** Drawings with anything in them, in the exported version of the note. */
const exportedDrawings = (note: Note): DrawingDocument[] =>
    drawingSrcsIn(exportedContent(note))
        .map((src) => parseDrawingSrc(src))
        .filter((doc): doc is DrawingDocument => !!doc && drawingHasContent(doc));

/**
 * A drawing as a picture, as "Share as PNG" in the drawing makes it: cropped
 * to the ink, light theme. Falls back to the SVG the note already carries if
 * the renderer is not available.
 */
const drawingPicture = (doc: DrawingDocument): { ext: 'png' | 'svg'; data: string; base64: boolean } => {
    const paper = { ...(doc.paper || DEFAULT_PAPER), layout: 'canvas' as const };
    try {
        const [page] = renderDrawingForExport({ strokes: doc.strokes, texts: doc.texts || [], images: doc.images, paper }, doc.width, 'png');
        if (page?.base64) return { ext: 'png', data: page.base64, base64: true };
    } catch (error) {
        console.warn('[NotesTransfer] Could not render a drawing, writing SVG', error);
    }
    return { ext: 'svg', data: buildDrawingSvg({ ...doc, paper }), base64: false };
};

/**
 * What exportNotesAsZip would write, without writing it: shown to the user
 * before the export so a ZIP of texts is not mistaken for a full backup, and
 * so every note left out is accounted for. `recordedNoteIds`: notes with a
 * recording on this device (planNotesAudio).
 */
export const planNotesExport = (notes: Note[], recordedNoteIds?: string[]): ExportSummary => {
    const recorded = recordedNoteIds ? new Set(recordedNoteIds) : null;
    return summarizeExport(notes, {
        hasText: (note) => {
            const { title, markdown } = exportedText(note);
            return !!(title || markdown);
        },
        drawings: (note) => exportedDrawings(note).length,
        hasRecording: (note) => (recorded ? recorded.has(note.id) : !!note.has_audio),
    });
};

/**
 * All readable notes as Markdown files in one ZIP, handed to the share sheet
 * (Files, Drive, mail...). Each note uses its active version. Drawings go
 * in as pictures under drawings/; recordings are added (decrypted, under
 * recordings/) only with includeAudio; the other versions stay in the app.
 */
export const exportNotesAsZip = async (notes: Note[], options: ExportOptions = {}): Promise<ExportResult> => {
    const zip = new JSZip();
    const used = new Set<string>();
    const usedAudio = new Set<string>();
    const usedDrawings = new Set<string>();
    let exported = 0;
    let skippedProtected = 0;
    let audioFiles = 0;
    let drawings = 0;
    for (const note of notes) {
        if (note.deleted || note.pending_delete || note.locked) continue;
        if (note.is_protected) {
            skippedProtected += 1;
            continue;
        }
        const { title, markdown, withAudio } = exportedText(note);
        let stem = '';
        let mdName: string | null = null;
        if (title || markdown) {
            mdName = safeFileName(title || markdown.split('\n')[0].replace(/^[#>*\-\s[\]x]+/, ''), used);
            stem = mdName.replace(/\.md$/, '');
            exported += 1;
        }
        // Drawings as pictures next to the text: "Sketch.md" and drawings/"Sketch.png".
        const pictures = exportedDrawings(note).map(drawingPicture);
        if (pictures.length > 0) {
            const names = audioEntryNames(
                stem || audioFileBaseName('', note.created_at, 'Vaulto drawing'),
                pictures.map((picture) => picture.ext),
                usedDrawings,
            );
            pictures.forEach((picture, index) => zip.file(
                `drawings/${names[index]}`,
                picture.data,
                // PNG is already compressed.
                picture.base64 ? { base64: true, compression: 'STORE' } : {},
            ));
            drawings += pictures.length;
        }
        // Recordings sit next to their note's text: "Call.md" and recordings/"Call.m4a";
        // the text's audio cards link to them instead of this phone's paths.
        const linked: Array<{ path: string; entry: string }> = [];
        if (options.includeAudio) {
            const present = await presentAudioFiles(await noteAudioPaths(note, options.userId));
            const read: Array<{ path: string; plain: string }> = [];
            for (const file of present) {
                try {
                    read.push({ path: file.path, plain: await AudioService.readAudioBase64(file.path) });
                } catch (error) {
                    console.warn('[NotesTransfer] Could not read a recording', error);
                }
            }
            if (read.length > 0) {
                const names = audioEntryNames(
                    stem || audioFileBaseName('', note.created_at),
                    read.map(({ plain }) => audioExtension(plain)),
                    usedAudio,
                );
                read.forEach(({ path, plain }, index) => {
                    const entry = `recordings/${names[index]}`;
                    zip.file(entry, plain, { base64: true, compression: 'STORE' });
                    linked.push({ path, entry });
                });
                audioFiles += read.length;
            }
        }
        if (mdName) zip.file(mdName, noteToMarkdownFile(title, linked.length > 0 ? withAudio(linked) : markdown, note.created_at));
    }
    if (exported === 0 && audioFiles === 0 && drawings === 0) return { exported, skippedProtected, audioFiles, drawings };

    const base64 = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
    const stamp = new Date().toISOString().slice(0, 10);
    const uri = `${FileSystem.cacheDirectory}Vaulto-notes-${stamp}.zip`;
    await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 });
    try {
        await Sharing.shareAsync(uri, { mimeType: 'application/zip', dialogTitle: 'Vaulto', UTI: 'public.zip-archive' });
    } finally {
        // The share sheet has its own copy by now.
        setTimeout(() => { void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined); }, 60_000);
    }
    return { exported, skippedProtected, audioFiles, drawings };
};

export interface VaultExportOptions extends ExportOptions {
    /** Other versions (the original, AI versions) as sections of each note. */
    includeVersions?: boolean;
    /** For section headings and version names in the user's language. */
    t: TFunction;
}

/** Writes the archive to the cache and hands it to the share sheet. */
const shareZip = async (zip: JSZip, fileName: string) => {
    const base64 = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
    const uri = `${FileSystem.cacheDirectory}${encodeURIComponent(fileName)}`;
    await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 });
    try {
        await Sharing.shareAsync(uri, { mimeType: 'application/zip', dialogTitle: 'Vaulto', UTI: 'public.zip-archive' });
    } finally {
        // The share sheet has its own copy by now; plaintext notes never stay around.
        setTimeout(() => { void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined); }, 60_000);
    }
};

/**
 * "Export for Obsidian": every readable note as its own Markdown file with
 * YAML front matter (title, created, updated, tags, id), in one folder the
 * user owns, so any local tool or AI can read it. Drawings are linked where
 * they are in the text, as pictures in attachments/; recordings are copied
 * there (decrypted) only with includeAudio; the transcript and, with
 * includeVersions, the other versions follow the text as sections.
 * Protected notes stay out, as in the plain export. Nothing leaves the device
 * except through the share sheet.
 */
export const exportNotesAsVault = async (notes: Note[], options: VaultExportOptions): Promise<ExportResult> => {
    const { t } = options;
    const folder = vaultFolderName();
    const zip = new JSZip();
    const usedNotes = new Set<string>();
    const usedAttachments = new Set<string>();
    let exported = 0;
    let skippedProtected = 0;
    let audioFiles = 0;
    let drawings = 0;
    const audioAlt = t('data.vaultRecording', 'Recording');
    const drawingAlt = t('data.vaultDrawing', 'Drawing');
    for (const note of notes) {
        if (note.deleted || note.pending_delete || note.locked) continue;
        if (note.is_protected) {
            skippedProtected += 1;
            continue;
        }
        const title = stripStoredTitleMarkdown(note.title || '').trim();
        const marked = markDrawingImages(exportedContent(note));
        const draft = richContentToMarkdown(marked.html).trim();
        const fileTitle = vaultNoteTitle(title, draft.replace(/!\[(?:audio|drawing|processing)\]\([^)]*\)/gi, ''));
        // Attachments are named after the note: one safe path segment.
        const stem = fileTitle ? vaultFileStem(fileTitle) : audioFileBaseName('', note.created_at, 'Vaulto note');

        // Drawings: pictures next to the note, linked where each one was.
        const drawingLinks = marked.srcs.map((src) => {
            const doc = parseDrawingSrc(src);
            if (!doc || !drawingHasContent(doc)) return null;
            const picture = drawingPicture(doc);
            const [name] = audioEntryNames(`${stem} - ${drawingAlt}`, [picture.ext], usedAttachments);
            zip.file(`${folder}/${VAULT_ATTACHMENTS_DIR}/${name}`, picture.data, picture.base64 ? { base64: true, compression: 'STORE' } : {});
            drawings += 1;
            return `${VAULT_ATTACHMENTS_DIR}/${name}`;
        });

        // Recordings: copied only when asked for; each linked once.
        const audioMap = new Map<string, string>();
        if (options.includeAudio) {
            const present = await presentAudioFiles(await noteAudioPaths(note, options.userId));
            for (const file of present) {
                try {
                    const plain = await AudioService.readAudioBase64(file.path);
                    const [name] = audioEntryNames(stem, [audioExtension(plain, file.path)], usedAttachments);
                    zip.file(`${folder}/${VAULT_ATTACHMENTS_DIR}/${name}`, plain, { base64: true, compression: 'STORE' });
                    audioMap.set(file.path, `${VAULT_ATTACHMENTS_DIR}/${name}`);
                    audioFiles += 1;
                } catch (error) {
                    console.warn('[NotesTransfer] Could not read a recording', error);
                }
            }
        }
        const missing = {
            audioMissingText: t('data.vaultRecordingNotIncluded', 'Recording (kept in Vaulto)'),
            drawingMissingText: t('data.vaultDrawingNotIncluded', 'Drawing (kept in Vaulto)'),
            audioAlt,
            drawingAlt,
        };
        const { markdown: body, linkedAudio } = rewriteVaultLinks(draft, { ...missing, audio: audioMap, drawings: drawingLinks });
        const linkedKeys = new Set(linkedAudio.map((path) => normalizeAudioFilePath(path)));
        const recordings = Array.from(audioMap).filter(([path]) => !linkedKeys.has(normalizeAudioFilePath(path))).map(([, rel]) => rel);

        let versions: VaultSection[] = [];
        if (options.includeVersions) {
            const live = (note.improvements || []).filter((version) => !version.deleted);
            const active = live.find((version) => version.is_active);
            const labels = buildVariantDisplayLabels(live, t, {}, (index) => `${t('edit.improvement', 'Version')} ${index + 1}`);
            const sources: Array<{ heading: string; content: string }> = [
                ...(active && note.content ? [{ heading: t('data.vaultOriginal', 'Original'), content: note.content }] : []),
                ...live.filter((version) => version !== active).map((version) => ({ heading: labels[version.id] || '', content: version.content || '' })),
            ];
            versions = sources.map((source) => {
                const html = markDrawingImages(source.content).html;
                // Links into attachments are made once, for the shown text; versions only say what is missing.
                const { markdown } = rewriteVaultLinks(richContentToMarkdown(html).trim(), { ...missing, audio: audioMap });
                return { heading: source.heading, body: markdown };
            }).filter((version) => version.body);
        }

        const transcript = (note.transcription || '').trim();
        if (!body && !recordings.length && !versions.length && !transcript && !drawingLinks.some(Boolean)) continue;
        const name = vaultFileName(stem, usedNotes);
        zip.file(`${folder}/${name}`, buildVaultNote({
            id: note.id,
            title: title || fileTitle,
            created: note.created_at,
            updated: note.content_updated_at || note.updated_at,
            body,
            transcript,
            transcriptHeading: t('data.vaultTranscript', 'Transcript'),
            versions,
            versionsHeading: t('data.vaultVersions', 'Other versions'),
            recordings,
            recordingsHeading: t('data.vaultRecordings', 'Recordings'),
            audioAlt,
        }));
        exported += 1;
    }
    if (exported === 0) return { exported, skippedProtected, audioFiles, drawings };
    await shareZip(zip, `${folder}.zip`);
    return { exported, skippedProtected, audioFiles, drawings };
};

const parseEntry = (name: string, text: string): ImportedNote | null => {
    if (/\.json$/i.test(name)) return parseKeepNote(text);
    if (/\.(md|markdown|txt)$/i.test(name)) return parseTextNote(text, name.split('/').pop() || name);
    return null;
};

/**
 * Lets the user pick files (.md, .txt, .zip, Google Keep Takeout .json or a
 * Takeout .zip) and returns the notes found. Nothing is created here.
 */
export const pickNotesToImport = async (): Promise<ImportedNote[] | null> => {
    const picked = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
        type: ['text/*', 'application/zip', 'application/json', 'application/octet-stream', 'text/markdown'],
    });
    if (picked.canceled) return null;

    const notes: ImportedNote[] = [];
    for (const asset of picked.assets) {
        const name = asset.name || asset.uri;
        try {
            if (/\.zip$/i.test(name) || asset.mimeType === 'application/zip') {
                const base64 = await FileSystem.readAsStringAsync(asset.uri, { encoding: FileSystem.EncodingType.Base64 });
                const zip = await JSZip.loadAsync(base64, { base64: true });
                for (const entry of Object.values(zip.files)) {
                    if (entry.dir || notes.length >= MAX_IMPORT) continue;
                    // Takeout ships HTML twins of every Keep note; the JSON is enough.
                    if (/\.(json|md|markdown|txt)$/i.test(entry.name)) {
                        const note = parseEntry(entry.name, await entry.async('string'));
                        if (note) notes.push(note);
                    }
                }
            } else {
                const note = parseEntry(name, await FileSystem.readAsStringAsync(asset.uri));
                if (note) notes.push(note);
            }
        } catch (error) {
            console.warn('[NotesTransfer] Could not read', name, error);
        }
        if (notes.length >= MAX_IMPORT) break;
    }
    return notes.slice(0, MAX_IMPORT);
};
