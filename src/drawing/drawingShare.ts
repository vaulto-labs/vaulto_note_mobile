import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { InkImage, InkStroke, InkText } from './ink';
import { PaperStyle } from './paper';
import { renderDrawingForExport } from './DrawingCanvas';
import { buildImagePdf } from './pdfWriter';
import { drawingExportName, pngNeedsResolutionWarning } from './drawingExport';
import { drawingBounds } from './drawingFormat';
import { appAlert } from '../components/AppAlert';
import i18n from 'i18next';

/** A4 width in points; pages keep the drawing's own proportions (its pages are √2, as A4). */
const PDF_PAGE_WIDTH = 595;

type Content = { strokes: InkStroke[]; texts: InkText[]; paper: PaperStyle; images?: InkImage[] };

/**
 * Shares the drawing through the system sheet: a PDF with one page per page
 * (a canvas is one page around what is drawn), or a PNG cropped to the ink.
 * The file is a plain copy outside the app's encryption, made at the user's request.
 */
export const shareDrawing = async (content: Content, docWidth: number, kind: 'pdf' | 'png', title: string): Promise<void> => {
    if (kind === 'png' && content.paper.layout === 'pages') {
        const bounds = drawingBounds(content.strokes, content.texts, content.images);
        // PNG export frames the drawing with 24 units of padding on each side.
        if (bounds && pngNeedsResolutionWarning(bounds.maxX - bounds.minX + 48, bounds.maxY - bounds.minY + 48)) {
            const choice = await new Promise<'pdf' | 'png' | null>((resolve) => {
                appAlert(
                    String(i18n.t('drawing.pngResolutionTitle', 'Large drawing')),
                    String(i18n.t('drawing.pngResolutionBody', 'A single image will be reduced to fit. A PDF keeps pages separate and easier to read.')),
                    [
                        { text: String(i18n.t('common.cancel', 'Cancel')), style: 'cancel', onPress: () => resolve(null) },
                        { text: String(i18n.t('drawing.sharePng', 'Image (PNG)')), onPress: () => resolve('png') },
                        { text: String(i18n.t('drawing.sharePdf', 'PDF document')), onPress: () => resolve('pdf') },
                    ],
                    { cancelable: true, onDismiss: () => resolve(null) },
                );
            });
            if (!choice) return;
            kind = choice;
        }
    }
    const dir = `${FileSystem.cacheDirectory}share/`;
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
    const uri = `${dir}${drawingExportName(kind)}`;
    const mimeType = kind === 'pdf' ? 'application/pdf' : 'image/png';
    try {
        if (kind === 'pdf') {
            const pages = renderDrawingForExport(content, docWidth, 'jpeg');
            const pdf = buildImagePdf(pages.map((page) => ({
                jpegBase64: page.base64,
                pixelWidth: page.width,
                pixelHeight: page.height,
                width: PDF_PAGE_WIDTH,
                height: (PDF_PAGE_WIDTH * page.docHeight) / page.docWidth,
            })));
            await FileSystem.writeAsStringAsync(uri, pdf, { encoding: FileSystem.EncodingType.Base64 });
        } else {
            const [page] = renderDrawingForExport({ ...content, paper: { ...content.paper, layout: 'canvas' } }, docWidth, 'png');
            await FileSystem.writeAsStringAsync(uri, page.base64, { encoding: FileSystem.EncodingType.Base64 });
        }
        await Sharing.shareAsync(uri, { mimeType, dialogTitle: title, UTI: kind === 'pdf' ? 'com.adobe.pdf' : 'public.png' });
    } finally {
        // The share sheet has its own copy (or the user cancelled): leave no plain file behind for long.
        setTimeout(() => { void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined); }, 60_000);
    }
};
