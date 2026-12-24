import { AppState, NativeModules, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import JSZip from 'jszip';
import type { Note } from '../api/notes';
import { richContentToMarkdown } from '../utils/richContent';
import { stripStoredTitleMarkdown } from '../utils/markdownUtils';
import { extractAudioEmbedPaths } from '../utils/audioEmbeds';
import { audioExtension, audioMimeType } from '../utils/audioFormat';
import { storedAudioBytes } from '../utils/audioSizeLimit';
import { AudioService } from './AudioService';
import { buildDrawingSvg, type DrawingDocument } from '../drawing/drawingFormat';
import { DEFAULT_PAPER } from '../drawing/paper';
import { renderDrawingForExport } from '../drawing/DrawingCanvas';
import { getVoiceRecordingsLocal, noteHasVoiceRecordings } from './DatabaseService';
import { publishSharedAudio, sweepSharedAudio } from './audioShareFiles';
import { withExportTemp } from './exportTemp';
import {
    archiveEntriesProblem,
    archiveFitsInJs,
    archiveWontFit,
    emptyImportProblems,
    IMPORT_ZIP_LIMITS,
    IMPORT_ZIP_SUFFIXES,
    isImportableZipEntry,
    isNoSpaceError,
    missingRecordingCount,
    noSpaceError,
    zipImportRoute,
    type ImportProblems,
    recordingSkipReason,
    type ArchiveEntry,
    type SkippedRecording,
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
    sharedAudioWontFit,
    summarizeExport,
} from '../utils/noteTransferFormat';
import { embeddedPictureFile, fillPictures, pictureLink, takeNotePictures, type NotePicture, type PictureFile } from '../utils/notePictures';
import {
    buildVaultNote,
    rewriteVaultLinks,
    VAULT_ATTACHMENTS_DIR,
    vaultFileName,
    vaultFileStem,
    vaultFolderName,
    vaultLinkPath,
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
    /** Drawings (and pasted pictures) added to the ZIP as pictures. */
    drawings?: number;
    /** Drawings and pictures that could not be added: the user is told of which notes. */
    skippedPictures?: SkippedRecording[];
    /** Recordings asked for that could not be added: the user is told which. */
    skippedAudio?: SkippedRecording[];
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
export const noteAudioPaths = async (note: Note, userId?: string | null): Promise<string[]> =>
    (await noteAudioSources(note, userId)).paths;

const noteAudioSources = async (note: Note, userId?: string | null) => {
    const recordings = userId ? await getVoiceRecordingsLocal(userId, note.id).catch(() => []) : [];
    const texts = [note.content || '', ...(note.improvements || []).filter((v) => !v.deleted).map((v) => v.content || '')];
    const embeddedPaths = texts.flatMap((text) => extractAudioEmbedPaths(text));
    const paths = pickNoteAudioFiles({
        mainPath: note.audio_file_path,
        recordings: [...(note.voice_files || []), ...recordings],
        embeddedPaths,
    });
    return { recordings, embeddedPaths, paths };
};

interface NoteAudioFiles {
    present: Array<{ path: string; size: number }>;
    /** Recordings of the note with no file on this device. */
    missing: number;
    /** The list of added recordings could not be read (the database was busy). */
    unlisted: boolean;
}

/** A note's recordings that are on this device, and how many are not. */
const noteAudioFiles = async (note: Note, userId?: string | null): Promise<NoteAudioFiles> => {
    const { recordings, embeddedPaths, paths } = await noteAudioSources(note, userId);
    const present = await presentAudioFiles(paths);
    const missing = missingRecordingCount({
        hasAudio: note.has_audio,
        remote: !!note.audio_remote,
        mainPath: note.audio_file_path,
        embeddedPaths,
        paths,
        present: present.map((file) => file.path),
    });
    // getVoiceRecordingsLocal gives an empty list for a failed read too.
    const unlisted = !!userId && !!note.has_audio && recordings.length === 0 && !(note.voice_files || []).length
        && await noteHasVoiceRecordings(userId, note.id);
    return { present, missing, unlisted };
};

export interface AudioExportPlan {
    files: number;
    /** Approximate size of the recordings once decrypted. */
    bytes: number;
    /** Recordings with no file on this device: an export with recordings names them. */
    missing: number;
    /** Notes with at least one recording on this device. */
    noteIds: string[];
}

/** How many recordings an export "with recordings" would add, and roughly how big. */
export const planNotesAudio = async (notes: Note[], userId?: string | null): Promise<AudioExportPlan> => {
    let files = 0;
    let stored = 0;
    let missing = 0;
    const noteIds: string[] = [];
    for (const note of notes) {
        if (!isReadableForExport(note)) continue;
        const audio = await noteAudioFiles(note, userId);
        const { present } = audio;
        missing += audio.missing + (audio.unlisted ? 1 : 0);
        if (present.length > 0) noteIds.push(note.id);
        files += present.length;
        stored += present.reduce((sum, file) => sum + file.size, 0);
    }
    return { files, bytes: estimatedAudioBytes(stored), missing, noteIds };
};

/** Temp names unique across exports and shares: two at once use the same export-tmp/ (withExportTemp). */
let recordingSeq = 0;

/** Android drops a share sheet opened from the background, and its result never comes: wait for the app. */
const untilAppVisible = async (): Promise<void> => {
    if (AppState.currentState !== 'background') return;
    await new Promise<void>((resolve) => {
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'background') return;
            subscription.remove();
            resolve();
        });
    });
};

export interface ShareAudioResult {
    /**
     * 'missing': none of the files is on this device (not downloaded yet, or
     * deleted). 'busy': another recording is still being prepared.
     */
    status: 'shared' | 'missing' | 'busy';
    /** Of several recordings, how many could not be read and were left out. */
    skipped: number;
}

let preparingShare = false;

/**
 * Hands a note's own recording(s) to the share sheet under a readable name
 * ("<title> <date>.m4a"). Recordings are stored encrypted, so each one is
 * decrypted from file to file, whatever its size, into the export's temp folder
 * and then moved to a private cache folder of its own (audioShareFiles, which
 * also says when it is deleted). Several recordings (a note with added takes)
 * go out as one ZIP, since a share sheet takes a single file. A meeting is
 * already one joined file. One share is prepared at a time. `onPrepared`: the
 * file is ready and the share sheet is about to open. Errors: shareAudioProblem.
 */
export const shareNoteAudio = async (input: {
    title: string;
    createdAt?: string | null;
    paths: string[];
    onPrepared?: () => void;
}): Promise<ShareAudioResult> => {
    if (preparingShare) return { status: 'busy', skipped: 0 };
    preparingShare = true;
    let prepared: Awaited<ReturnType<typeof prepareSharedAudio>>;
    try {
        prepared = await prepareSharedAudio(input);
    } finally {
        preparingShare = false;
    }
    if (!prepared) return { status: 'missing', skipped: 0 };
    const { uri, mimeType, skipped, discard } = prepared;
    input.onPrepared?.();
    try {
        await Sharing.shareAsync(uri, {
            mimeType,
            dialogTitle: 'Vaulto',
            ...(mimeType === 'application/zip' ? { UTI: 'public.zip-archive' } : {}),
        });
    } catch (error) {
        // The sheet did not open: nobody reads the file.
        await discard();
        throw error;
    }
    return { status: 'shared', skipped };
};

/** The decrypted file for the share sheet; null when no recording is on this device. */
const prepareSharedAudio = async (input: { title: string; createdAt?: string | null; paths: string[] }) => {
    const present = await presentAudioFiles(input.paths);
    if (present.length === 0) return null;
    await sweepSharedAudio().catch(() => undefined);
    // Said now, not after filling the disk.
    const bytes = present.reduce((sum, file) => sum + storedAudioBytes(file.size), 0);
    if (sharedAudioWontFit(bytes, await FileSystem.getFreeDiskStorageAsync().catch(() => null))) throw noSpaceError();
    const base = audioFileBaseName(input.title, input.createdAt);

    return withExportTemp(async (tempDir) => {
        let tempUri: string;
        let fileName: string;
        let mimeType: string;
        let skipped = 0;
        if (present.length === 1) {
            const { path } = present[0];
            tempUri = `${tempDir}r${++recordingSeq}.audio`;
            const head = await AudioService.decryptAudioTo(path, tempUri);
            [fileName] = audioEntryNames(base, [audioExtension(head, path)]);
            mimeType = audioMimeType(head, path);
        } else {
            const archive = new ExportArchive(tempDir);
            const read: Array<{ ext: string; add: (entryPath: string) => void }> = [];
            for (const file of present) {
                const recording = await archive.recording(file.path, base);
                if (recording) read.push(recording);
            }
            if (read.length === 0) throw archive.firstError;
            const names = audioEntryNames(base, read.map(({ ext }) => ext));
            read.forEach(({ add }, index) => add(names[index]));
            skipped = archive.skipped.length;
            tempUri = (await archive.write(`r${++recordingSeq}.zip`, tempDir)).uri;
            fileName = `${base}.zip`;
            mimeType = 'application/zip';
        }
        await untilAppVisible();
        return { ...(await publishSharedAudio(tempUri, fileName)), mimeType, skipped };
    });
};

/** The content of the version shown in the app (the one that is exported). */
const exportedContent = (note: Note): string =>
    note.improvements?.find((improvement) => improvement.is_active)?.content || note.content || '';

/**
 * `markdown`: the text with no audio cards (a device path must not leave the
 * phone); `withAudio(entries)`: the text with its cards linked to the
 * recordings added to the archive. `pictures`: the drawings and pasted
 * pictures, which go in as files; one on the web stays in the text as a link.
 */
const exportedText = (note: Note) => {
    const title = stripStoredTitleMarkdown(note.title || '').trim();
    const { html, pictures } = takeNotePictures(exportedContent(note), (picture) => picture.kind === 'link');
    const links = pictures.map((picture) => (picture.kind === 'link' ? pictureLink(picture.alt, picture.url) : ''));
    const raw = richContentToMarkdown(html).trim();
    const withAudio = (entries: Array<{ path: string; entry: string }>) => fillPictures(rewriteExportAudioLinks(raw, entries), links);
    return { title, markdown: withAudio([]), withAudio, pictures: pictures.filter((picture) => picture.kind !== 'link') };
};

/**
 * A drawing as a picture, as "Share as PNG" in the drawing makes it: cropped
 * to the ink, light theme. Falls back to an SVG if the renderer is not
 * available.
 */
const drawingPicture = (doc: DrawingDocument): PictureFile => {
    const paper = { ...(doc.paper || DEFAULT_PAPER), layout: 'canvas' as const };
    try {
        const [page] = renderDrawingForExport({ strokes: doc.strokes, texts: doc.texts || [], images: doc.images, paper }, doc.width, 'png');
        if (page?.base64) return { ext: 'png', data: page.base64, base64: true };
    } catch (error) {
        console.warn('[NotesTransfer] Could not render a drawing, writing SVG', error);
    }
    return { ext: 'svg', data: buildDrawingSvg({ ...doc, paper }, true), base64: false };
};

/**
 * What exportNotesAsZip would write, without writing it: shown to the user
 * before the export so a ZIP of texts is not mistaken for a full backup, and
 * so every note left out is accounted for. `recordedNoteIds`: notes with a
 * recording on this device (planNotesAudio). `vault`: exportNotesAsVault
 * instead, which also writes transcripts, and a file for a voice note whose
 * recording is not here (vaultNoteCount).
 */
export const planNotesExport = (notes: Note[], recordedNoteIds?: string[], vault = false): ExportSummary => {
    const recorded = recordedNoteIds ? new Set(recordedNoteIds) : null;
    // summarizeExport asks for a note's pictures, then its text: read once.
    let read: { note: Note; text: ReturnType<typeof exportedText> } | null = null;
    const textOf = (note: Note) => {
        if (read?.note !== note) read = { note, text: exportedText(note) };
        return read.text;
    };
    return summarizeExport(notes, {
        hasText: (note) => {
            const { title, markdown } = textOf(note);
            return !!(title || markdown || (vault && (note.transcription || '').trim()));
        },
        drawings: (note) => textOf(note).pictures.length,
        hasRecording: (note) => (recorded ? recorded.has(note.id) || (vault && !!note.has_audio) : !!note.has_audio),
    });
};

type CheckedAudio = { head: string; size: number; crc: number };
type NativeZipWriter = {
    writeZip(dst: string, entries: ArchiveEntry[]): Promise<number>;
    checkEncryptedAudio(src: string, keyHex: string): Promise<CheckedAudio>;
};

/** ZipWriterModule (Android): the archive written from file to file. Missing on iOS and old dev builds. */
const nativeZipWriter = (): NativeZipWriter | null => {
    if (Platform.OS !== 'android') return null;
    const candidate = NativeModules.VaultoZipWriter as Partial<NativeZipWriter> | undefined;
    return candidate?.writeZip && candidate.checkEncryptedAudio ? candidate as NativeZipWriter : null;
};

/**
 * AudioService.readAudioBase64, refusing a result that is no base64: a file in
 * no known format comes back as it is, and a decoder that skips stray
 * characters would put noise into the archive under the recording's name.
 */
const readPlainBase64 = async (path: string): Promise<string> => {
    const plain = await AudioService.readAudioBase64(path);
    if (!plain || /[^A-Za-z0-9+/=\s]/.test(plain)) throw new Error('Not a stored recording');
    return plain;
};

/**
 * The files of one export, written in one go at the end. With the native
 * writer a recording is decrypted straight from its stored file into its ZIP
 * entry: no decrypted copy on disk, nothing in JS memory, any size. Its tag is
 * checked first (checkEncryptedAudio), so a damaged recording is left out and
 * named while the rest goes in; the writer checks it again as it writes and
 * drops the whole archive if it fails then. Only a recording the native code
 * does not read (an old format) is decrypted in JS, within its memory limit,
 * into the export's temp folder. Without the native writer (iOS, old builds)
 * the archive is built with JSZip, and only recordings small enough for JS
 * memory go in. Every recording that cannot be added is noted in `skipped`,
 * every drawing or picture in `skippedPictures`; a full disk stops the export
 * (isNoSpaceError).
 */
class ExportArchive {
    readonly entries: ArchiveEntry[] = [];
    readonly skipped: SkippedRecording[] = [];
    readonly skippedPictures: SkippedRecording[] = [];
    /** Why the first of `skipped` could not be read. */
    firstError: unknown = null;
    private readonly native = nativeZipWriter();

    constructor(private readonly tempDir: string) {}

    text(path: string, data: string) {
        this.entries.push({ path, kind: 'text', data });
    }

    /** A drawing or picture of `note` as a file; null, noted in `skippedPictures`, when it cannot be made. */
    readPicture(picture: NotePicture, note: string): PictureFile | null {
        try {
            const file = picture.kind === 'drawing' ? picture.doc && drawingPicture(picture.doc) : embeddedPictureFile(picture.src);
            if (file) return file;
        } catch (error) {
            console.warn('[NotesTransfer] Could not add a drawing', error);
        }
        this.skippedPictures.push({ note, reason: 'unreadable' });
        return null;
    }

    picture(path: string, picture: PictureFile) {
        // PNG is already compressed.
        if (picture.base64) this.entries.push({ path, kind: 'base64', data: picture.data, store: true });
        else this.text(path, picture.data);
    }

    /** Notes the recordings that are not here to be read: the user is told. */
    absent(note: string, audio: NoteAudioFiles) {
        for (let i = 0; i < audio.missing; i++) this.skipped.push({ note, reason: 'notOnDevice' });
        if (audio.unlisted) this.skipped.push({ note, reason: 'unreadable' });
    }

    /**
     * A recording checked for the archive: its format (for the entry's
     * extension) and `add(entryPath)` to put it in. Null, noted in `skipped`
     * under `note`, when it cannot be read. A full disk is thrown.
     */
    async recording(path: string, note: string): Promise<{ ext: string; add: (entryPath: string) => void } | null> {
        try {
            const native = this.native;
            if (native) {
                const streamed = await AudioService.withNativeAudioKey(path, async (fileUri, key) => {
                    const checked = await native.checkEncryptedAudio(fileUri, key);
                    return { fileUri, key, checked };
                });
                if (streamed) {
                    const { fileUri, key, checked } = streamed;
                    return {
                        ext: audioExtension(checked.head, path),
                        add: (entryPath) => {
                            this.entries.push({ path: entryPath, kind: 'encryptedAudio', data: fileUri, key, size: checked.size, crc: checked.crc, store: true });
                        },
                    };
                }
                // A format only the JS code reads: within its memory limit, out of JS memory at once.
                const temp = `${this.tempDir}r${++recordingSeq}.audio`;
                const plain = await readPlainBase64(path);
                const ext = audioExtension(plain, path);
                const size = Math.ceil((plain.length * 3) / 4);
                await FileSystem.writeAsStringAsync(temp, plain, { encoding: FileSystem.EncodingType.Base64 });
                return { ext, add: (entryPath) => { this.entries.push({ path: entryPath, kind: 'file', data: temp, store: true, size }); } };
            }
            const plain = await readPlainBase64(path);
            return {
                ext: audioExtension(plain, path),
                add: (entryPath) => { this.entries.push({ path: entryPath, kind: 'base64', data: plain, store: true }); },
            };
        } catch (error) {
            // The archive would not fit either: said as such, not as an unreadable recording.
            if (isNoSpaceError(error)) throw noSpaceError();
            console.warn('[NotesTransfer] Could not add a recording', error);
            if (this.skipped.length === 0) this.firstError = error;
            const reason = recordingSkipReason(error);
            const bytes = (error as { sizeBytes?: unknown } | null)?.sizeBytes;
            this.skipped.push({ note, reason, ...(reason === 'tooLarge' && typeof bytes === 'number' && bytes > 0 ? { bytes } : {}) });
            return null;
        }
    }

    /**
     * Writes the ZIP into the app cache; returns its URI and size. Temp files may
     * go after this. `targetDir`: a caller's folder instead of the exports' own;
     * that caller has checked the free space.
     */
    async write(fileName: string, dir: string): Promise<{ uri: string; bytes: number }> {
        const problem = archiveEntriesProblem(this.entries);
        if (problem) throw new Error(problem);
        const uri = `${dir}${encodeURIComponent(fileName)}`;
        try {
            if (this.native) {
                const bytes = await this.native.writeZip(uri, this.entries);
                return { uri, bytes };
            }
            if (!archiveFitsInJs(this.entries)) throw new Error('Export archive needs the native writer');
            const zip = new JSZip();
            for (const entry of this.entries) {
                if (entry.kind === 'text') zip.file(entry.path, entry.data);
                else if (entry.kind === 'base64') zip.file(entry.path, entry.data, { base64: true, ...(entry.store ? { compression: 'STORE' as const } : {}) });
            }
            const base64 = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
            await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 });
            return { uri, bytes: Math.floor((base64.length * 3) / 4) };
        } catch (error) {
            if (!isNoSpaceError(error)) throw error;
            // Half a ZIP (JSZip path; the native writer deletes its own) frees the space it took.
            await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
            throw noSpaceError();
        }
    }
}

/**
 * A finished export in a folder of its own for the share sheet, once the app is
 * in front (a sheet opened from the background never appears). Kept and deleted
 * as a shared recording is (audioShareFiles): the receiving app may ask for a
 * folder first and upload for long, and a later export of the same day must
 * neither replace the file nor be readable by the app that got this one.
 */
const publishArchive = async (archive: ExportArchive, tempDir: string, fileName: string) => {
    await sweepSharedAudio().catch(() => undefined);
    // A ZIP that surely does not fit: said now, not after filling the disk.
    const free = await FileSystem.getFreeDiskStorageAsync().catch(() => null);
    if (archiveWontFit(archive.entries, free)) throw noSpaceError();
    const { uri } = await archive.write(`r${++recordingSeq}.zip`, tempDir);
    await untilAppVisible();
    return publishSharedAudio(uri, fileName);
};

const shareArchive = async ({ uri, discard }: Awaited<ReturnType<typeof publishSharedAudio>>) => {
    try {
        await Sharing.shareAsync(uri, { mimeType: 'application/zip', dialogTitle: 'Vaulto', UTI: 'public.zip-archive' });
    } catch (error) {
        // The sheet did not open: nobody reads the file.
        await discard();
        throw error;
    }
};

/**
 * All readable notes as Markdown files in one ZIP, handed to the share sheet
 * (Files, Drive, mail...). Each note uses its active version. Drawings go
 * in as pictures under drawings/; recordings are added (decrypted, under
 * recordings/) only with includeAudio; the other versions stay in the app.
 */
export const exportNotesAsZip = async (notes: Note[], options: ExportOptions = {}): Promise<ExportResult> => {
    const built = await withExportTemp(async (tempDir) => {
        const archive = new ExportArchive(tempDir);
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
            const { title, markdown, withAudio, pictures: notePictures } = exportedText(note);
            let stem = '';
            let mdName: string | null = null;
            if (title || markdown) {
                // A picture's web address is no name for a file.
                const firstLine = markdown.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '').trim().split('\n')[0];
                mdName = safeFileName(title || firstLine.replace(/^[#>*\-\s[\]x]+/, ''), used);
                stem = mdName.replace(/\.md$/, '');
                exported += 1;
            }
            // Drawings as pictures next to the text: "Sketch.md" and drawings/"Sketch.png".
            const drawingBase = stem || audioFileBaseName('', note.created_at, 'Vaulto drawing');
            const pictures = notePictures
                .map((picture) => archive.readPicture(picture, drawingBase))
                .filter((picture): picture is PictureFile => !!picture);
            if (pictures.length > 0) {
                const names = audioEntryNames(
                    drawingBase,
                    pictures.map((picture) => picture.ext),
                    usedDrawings,
                );
                pictures.forEach((picture, index) => archive.picture(`drawings/${names[index]}`, picture));
                drawings += pictures.length;
            }
            // Recordings sit next to their note's text: "Call.md" and recordings/"Call.m4a";
            // the text's audio cards link to them instead of this phone's paths.
            const linked: Array<{ path: string; entry: string }> = [];
            if (options.includeAudio) {
                const audio = await noteAudioFiles(note, options.userId);
                const { present } = audio;
                const base = stem || audioFileBaseName('', note.created_at);
                archive.absent(base, audio);
                const read: Array<{ path: string; ext: string; add: (entryPath: string) => void }> = [];
                for (const file of present) {
                    const recording = await archive.recording(file.path, base);
                    if (recording) read.push({ path: file.path, ...recording });
                }
                if (read.length > 0) {
                    const names = audioEntryNames(base, read.map(({ ext }) => ext), usedAudio);
                    read.forEach(({ path, add }, index) => {
                        const entry = `recordings/${names[index]}`;
                        add(entry);
                        linked.push({ path, entry });
                    });
                    audioFiles += read.length;
                }
            }
            if (mdName) archive.text(mdName, noteToMarkdownFile(title, linked.length > 0 ? withAudio(linked) : markdown, note.created_at));
        }
        const result: ExportResult = { exported, skippedProtected, audioFiles, drawings, skippedAudio: archive.skipped, skippedPictures: archive.skippedPictures };
        if (exported === 0 && audioFiles === 0 && drawings === 0) return { result, file: null };
        const stamp = new Date().toISOString().slice(0, 10);
        return { result, file: await publishArchive(archive, tempDir, `Vaulto-notes-${stamp}.zip`) };
    });
    if (built.file) await shareArchive(built.file);
    return built.result;
};

export interface VaultExportOptions extends ExportOptions {
    /** Other versions (the original, AI versions) as sections of each note. */
    includeVersions?: boolean;
    /** For section headings and version names in the user's language. */
    t: TFunction;
}

/**
 * "Export for Obsidian": every readable note as its own Markdown file with
 * YAML front matter (title, created, updated, tags, id), in one folder the
 * user owns, so any local tool or AI can read it. Drawings are linked where
 * they are in the text, as pictures in attachments/ (one that cannot be
 * written leaves words there, and is named in the result); recordings are
 * copied there (decrypted) only with includeAudio; the transcript and, with
 * includeVersions, the other versions follow the text as sections, with their
 * drawings. Protected notes stay out, as in the plain export. Nothing leaves
 * the device except through the share sheet.
 */
export const exportNotesAsVault = async (notes: Note[], options: VaultExportOptions): Promise<ExportResult> => {
    const { t } = options;
    const folder = vaultFolderName();
    const built = await withExportTemp(async (tempDir) => {
        const archive = new ExportArchive(tempDir);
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
            const { html, pictures } = takeNotePictures(exportedContent(note));
            const draft = richContentToMarkdown(html).trim();
            const fileTitle = vaultNoteTitle(title, draft.replace(/!\[(?:audio|picture|processing)\]\((?:[^()\n]|\([^()\n]*\))*\)/gi, ''));
            // Attachments are named after the note: one safe path segment.
            const stem = fileTitle ? vaultFileStem(fileTitle) : audioFileBaseName('', note.created_at, 'Vaulto note');

            // Drawings: pictures next to the note, linked where each one was.
            const linkPicture = (picture: NotePicture): string => {
                if (picture.kind === 'link') return pictureLink(picture.alt, picture.url);
                const file = archive.readPicture(picture, stem);
                if (!file) return `*${t('data.vaultDrawingNotIncluded', 'Drawing (kept in Vaulto)')}*`;
                const drawn = picture.kind === 'drawing';
                const [name] = audioEntryNames(drawn ? `${stem} - ${drawingAlt}` : stem, [file.ext], usedAttachments);
                archive.picture(`${folder}/${VAULT_ATTACHMENTS_DIR}/${name}`, file);
                drawings += 1;
                return pictureLink(drawn ? drawingAlt : picture.alt, vaultLinkPath(`${VAULT_ATTACHMENTS_DIR}/${name}`));
            };
            const pictureLinks = pictures.map(linkPicture);
            /** Other versions mostly hold the same drawings: one file for both. */
            const linkBySrc = new Map(pictures.map((picture, index) => [picture.src, pictureLinks[index]]));

            // Recordings: copied only when asked for; each linked once.
            const audioMap = new Map<string, string>();
            if (options.includeAudio) {
                const audio = await noteAudioFiles(note, options.userId);
                archive.absent(stem, audio);
                for (const file of audio.present) {
                    const recording = await archive.recording(file.path, stem);
                    if (!recording) continue;
                    const [name] = audioEntryNames(stem, [recording.ext], usedAttachments);
                    recording.add(`${folder}/${VAULT_ATTACHMENTS_DIR}/${name}`);
                    audioMap.set(file.path, `${VAULT_ATTACHMENTS_DIR}/${name}`);
                    audioFiles += 1;
                }
            }
            const missing = {
                audioMissingText: t('data.vaultRecordingNotIncluded', 'Recording (kept in Vaulto)'),
                audioAlt,
            };
            const { markdown: linkedText, linkedAudio } = rewriteVaultLinks(draft, { ...missing, audio: audioMap });
            const text = fillPictures(linkedText, pictureLinks);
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
                    const version = takeNotePictures(source.content);
                    const { markdown } = rewriteVaultLinks(richContentToMarkdown(version.html).trim(), { ...missing, audio: audioMap });
                    const links = version.pictures.map((picture) => {
                        const link = linkBySrc.get(picture.src) ?? linkPicture(picture);
                        linkBySrc.set(picture.src, link);
                        return link;
                    });
                    return { heading: source.heading, body: fillPictures(markdown, links) };
                }).filter((version) => version.body);
            }

            const transcript = (note.transcription || '').trim();
            let body = text;
            if (!body && !recordings.length && !versions.length && !transcript) {
                // A title alone is a note too; a voice note without text says that its recording is not here.
                if (note.has_audio || (await noteAudioFiles(note, options.userId)).present.length > 0) body = `*${missing.audioMissingText}*`;
                else if (!title) continue;
            }
            const name = vaultFileName(stem, usedNotes);
            archive.text(`${folder}/${name}`, buildVaultNote({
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
        const result: ExportResult = { exported, skippedProtected, audioFiles, drawings, skippedAudio: archive.skipped, skippedPictures: archive.skippedPictures };
        if (exported === 0) return { result, file: null };
        return { result, file: await publishArchive(archive, tempDir, `${folder}.zip`) };
    });
    if (built.file) await shareArchive(built.file);
    return built.result;
};

const parseEntry = (name: string, text: string): ImportedNote | null => {
    if (/\.json$/i.test(name)) return parseKeepNote(text);
    if (/\.(md|markdown|txt)$/i.test(name)) return parseTextNote(text, name.split('/').pop() || name);
    return null;
};

type NativeZipReader = {
    readTextEntries(uri: string, options: { suffixes: string[]; maxEntries: number; maxEntryBytes: number; maxTotalBytes: number }):
        Promise<{ entries: Array<{ name: string; text: string }>; tooLarge: number; unreadable?: number; truncated: boolean }>;
};

/** ZipReaderModule (Android): an imported ZIP read in place. Missing on iOS and old dev builds. */
const nativeZipReader = (): NativeZipReader | null => {
    if (Platform.OS !== 'android') return null;
    const candidate = NativeModules.VaultoZipReader as Partial<NativeZipReader> | undefined;
    return candidate?.readTextEntries ? candidate as NativeZipReader : null;
};

export interface ImportPick {
    notes: ImportedNote[];
    /** What could not be read: the user is told. */
    problems: ImportProblems;
}

/**
 * The text files of an imported ZIP: natively from the file whatever its size
 * (an export with long recordings, a Takeout archive with photos), recordings
 * and pictures never read; without the native reader with JSZip, which holds
 * the whole archive in JS memory, so only when it is small. Null for an
 * archive too large for that (the user is told).
 */
const readZipTexts = async (uri: string, size: number | null, room: number, problems: ImportProblems, name: string): Promise<Array<{ name: string; text: string }> | null> => {
    const reader = nativeZipReader();
    const route = zipImportRoute(!!reader, size);
    if (route === 'tooLarge') {
        problems.tooLargeArchives.push(name);
        return null;
    }
    if (reader) {
        // Room for entries that are not notes (Takeout's other JSON).
        const read = await reader.readTextEntries(uri, { suffixes: IMPORT_ZIP_SUFFIXES, maxEntries: room * 3, ...IMPORT_ZIP_LIMITS });
        problems.tooLargeEntries += read.tooLarge;
        problems.notImported += read.unreadable || 0;
        if (read.truncated) problems.truncatedArchives.push(name);
        return read.entries.filter((entry) => isImportableZipEntry(entry.name));
    }
    const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
    const zip = await JSZip.loadAsync(base64, { base64: true });
    const texts: Array<{ name: string; text: string }> = [];
    for (const entry of Object.values(zip.files)) {
        if (entry.dir || !isImportableZipEntry(entry.name)) continue;
        texts.push({ name: entry.name, text: await entry.async('string') });
    }
    return texts;
};

/**
 * Lets the user pick files (.md, .txt, .zip, Google Keep Takeout .json or a
 * Takeout .zip) and returns the notes found, and what could not be read.
 * Nothing is created here. Recordings and pictures in a ZIP (a Vaulto export)
 * are not imported: only the notes' text.
 */
export const pickNotesToImport = async (): Promise<ImportPick | null> => {
    const picked = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
        type: ['text/*', 'application/zip', 'application/json', 'application/octet-stream', 'text/markdown'],
    });
    if (picked.canceled) return null;

    const notes: ImportedNote[] = [];
    const problems = emptyImportProblems();
    for (const [index, asset] of picked.assets.entries()) {
        const name = asset.name || asset.uri;
        if (notes.length >= MAX_IMPORT) {
            problems.notImported += picked.assets.length - index;
            break;
        }
        try {
            if (/\.zip$/i.test(name) || asset.mimeType === 'application/zip') {
                let size = typeof asset.size === 'number' && asset.size > 0 ? asset.size : null;
                if (size === null) {
                    const info = await FileSystem.getInfoAsync(asset.uri).catch(() => null);
                    size = info?.exists && 'size' in info && info.size ? info.size : null;
                }
                const texts = await readZipTexts(asset.uri, size, MAX_IMPORT - notes.length, problems, name);
                for (const entry of texts || []) {
                    // Takeout ships HTML twins of every Keep note; the JSON is enough.
                    const note = parseEntry(entry.name, entry.text);
                    if (!note) continue;
                    if (notes.length >= MAX_IMPORT) {
                        if (!problems.truncatedArchives.includes(name)) problems.truncatedArchives.push(name);
                        break;
                    }
                    notes.push(note);
                }
            } else {
                const note = parseEntry(name, await FileSystem.readAsStringAsync(asset.uri));
                if (note) notes.push(note);
            }
        } catch (error) {
            console.warn('[NotesTransfer] Could not read', name, error);
            problems.unreadableFiles.push(name);
        }
    }
    // The picker's copies: a Vaulto export holds decrypted notes and recordings.
    const cache = FileSystem.cacheDirectory;
    for (const { uri } of picked.assets) {
        if (cache && uri.startsWith(cache)) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    }
    return { notes, problems };
};
