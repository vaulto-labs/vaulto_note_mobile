import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import { SaveFormat, manipulateAsync } from 'expo-image-manipulator';
import { pdfPages } from '../../modules/ink-input';
import { InkImage } from './ink';
import { pdfThumbnailSize } from './pdfImageSize';

// Photos and PDF pages for a drawing. They live inside the drawing (and so
// inside the note's encrypted content), so they are shrunk to what a page
// needs: a full copy for the canvas and a small one for the note's preview.

/** Longest edge of a placed photo, in pixels. */
const FULL_EDGE = 1600;
/** Width of the copy shown in the note's preview picture. */
const THUMB_WIDTH = 360;
/** Pixel width of a rendered PDF page, and the most pages one import brings in. */
export const PDF_PAGE_PIXELS = 1400;
export const PDF_MAX_PAGES = 20;

export const pdfImportAvailable = (): boolean => pdfPages !== null;

type Prepared = { data: string; thumb: string; width: number; height: number };

const prepare = async (uri: string, width: number, height: number, quality = 0.75): Promise<Prepared> => {
    const longest = Math.max(width, height);
    const resize = longest > FULL_EDGE
        ? [{ resize: width >= height ? { width: FULL_EDGE } : { height: FULL_EDGE } }]
        : [];
    const full = await manipulateAsync(uri, resize, { compress: quality, format: SaveFormat.JPEG, base64: true });
    const thumb = await manipulateAsync(full.uri, [{ resize: { width: Math.min(THUMB_WIDTH, full.width) } }], { compress: 0.55, format: SaveFormat.JPEG, base64: true });
    await FileSystem.deleteAsync(full.uri, { idempotent: true }).catch(() => undefined);
    await FileSystem.deleteAsync(thumb.uri, { idempotent: true }).catch(() => undefined);
    return { data: full.base64 || '', thumb: thumb.base64 || '', width: full.width, height: full.height };
};

/**
 * A photo from the library, placed at `at` (document units) and at most
 * `maxWidth` wide; null if the user picked nothing.
 */
export const pickPhoto = async (at: { x: number; y: number }, maxWidth: number): Promise<InkImage | null> => {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1, allowsMultipleSelection: false });
    const asset = result.canceled ? null : result.assets[0];
    if (!asset) {
        return null;
    }
    const picture = await prepare(asset.uri, asset.width || FULL_EDGE, asset.height || FULL_EDGE);
    if (!picture.data) {
        return null;
    }
    const width = Math.min(maxWidth, picture.width);
    return { x: at.x, y: at.y, width, height: (width * picture.height) / picture.width, data: picture.data, thumb: picture.thumb };
};

export type PdfImport = { pages: { data: string; thumb: string; width: number; height: number }[]; total: number };

/** Pages of a PDF the user picks (up to PDF_MAX_PAGES), or null if they picked nothing. */
export const pickPdf = async (): Promise<PdfImport | null> => {
    if (!pdfPages) {
        return null;
    }
    const result = await DocumentPicker.getDocumentAsync({ type: 'application/pdf', copyToCacheDirectory: true, multiple: false });
    const asset = result.canceled ? null : result.assets[0];
    if (!asset) {
        return null;
    }
    let pageUris: string[] = [];
    try {
        const rendered = await pdfPages.renderPdfPages(asset.uri, PDF_PAGE_PIXELS, PDF_MAX_PAGES, 70);
        pageUris = rendered.pages.map((page) => page.uri);
        const pages: PdfImport['pages'] = [];
        for (const page of rendered.pages) {
            // Already JPEG at the right size: only the small copy is made.
            const data = await FileSystem.readAsStringAsync(page.uri, { encoding: FileSystem.EncodingType.Base64 });
            const thumb = await manipulateAsync(page.uri, [{ resize: pdfThumbnailSize(page.width, page.height) }], { compress: 0.55, format: SaveFormat.JPEG, base64: true });
            await FileSystem.deleteAsync(thumb.uri, { idempotent: true }).catch(() => undefined);
            pages.push({ data, thumb: thumb.base64 || '', width: page.width, height: page.height });
        }
        return { pages, total: rendered.total };
    } finally {
        for (const uri of pageUris) {
            await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
        }
        await FileSystem.deleteAsync(asset.uri, { idempotent: true }).catch(() => undefined);
    }
};

/**
 * Where PDF pages go: on pages paper, one per page from `firstPage`, fitted
 * into the page and centred; on a canvas, stacked down from `top`.
 */
export const placePdfPages = (
    pages: PdfImport['pages'],
    layout: { pages: boolean; docWidth: number; pageHeight: number; pitch: number; firstPage: number; top: number },
): InkImage[] => {
    let y = layout.top;
    return pages.map((page, index) => {
        const aspect = page.height / page.width;
        if (layout.pages) {
            const fitWidth = Math.min(layout.docWidth, layout.pageHeight / aspect);
            const height = fitWidth * aspect;
            const pageTop = (layout.firstPage + index) * layout.pitch;
            return {
                x: (layout.docWidth - fitWidth) / 2,
                y: pageTop + (layout.pageHeight - height) / 2,
                width: fitWidth,
                height,
                data: page.data,
                thumb: page.thumb,
            };
        }
        const height = layout.docWidth * aspect;
        const placed = { x: 0, y, width: layout.docWidth, height, data: page.data, thumb: page.thumb };
        y += height + 24;
        return placed;
    });
};
