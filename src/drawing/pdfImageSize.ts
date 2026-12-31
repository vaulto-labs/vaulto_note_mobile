/** Keep PDF thumbnails small even for very tall, narrow pages. */
export const pdfThumbnailSize = (width: number, height: number): { width: number; height: number } => {
    const scale = Math.min(1, 360 / width, 720 / height);
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
};
