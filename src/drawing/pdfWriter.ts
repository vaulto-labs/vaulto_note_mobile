// A minimal PDF writer: one JPEG image filling each page. Enough to export a
// drawing as a document anyone can open or print, with no native library.
// Pure (strings in, base64 out), so it is unit-tested.

export type PdfPage = {
    /** JPEG bytes, base64. */
    jpegBase64: string;
    /** Image size in pixels. */
    pixelWidth: number;
    pixelHeight: number;
    /** Page size in points (1/72 inch). */
    width: number;
    height: number;
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 → "binary string" (one char per byte). */
export const base64ToBinary = (base64: string): string => {
    const clean = base64.replace(/[^A-Za-z0-9+/]/g, '');
    const parts: string[] = [];
    const block = new Uint8Array(8192);
    let used = 0;
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i += 1) {
        buffer = (buffer << 6) | B64.indexOf(clean[i]);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            block[used++] = (buffer >> bits) & 0xff;
            if (used === block.length) {
                parts.push(String.fromCharCode(...block));
                used = 0;
            }
        }
    }
    if (used) parts.push(String.fromCharCode(...block.subarray(0, used)));
    return parts.join('');
};

/** "Binary string" → base64. */
export const binaryToBase64 = (binary: string): string => {
    const parts: string[] = [];
    const block = new Uint8Array(8192);
    let used = 0;
    const put = (index: number) => {
        block[used++] = index === 64 ? 61 : B64.charCodeAt(index);
        if (used === block.length) {
            parts.push(String.fromCharCode(...block));
            used = 0;
        }
    };
    let i = 0;
    for (; i + 2 < binary.length; i += 3) {
        const n = (binary.charCodeAt(i) << 16) | (binary.charCodeAt(i + 1) << 8) | binary.charCodeAt(i + 2);
        put((n >> 18) & 63);
        put((n >> 12) & 63);
        put((n >> 6) & 63);
        put(n & 63);
    }
    const rest = binary.length - i;
    if (rest === 1) {
        const n = binary.charCodeAt(i) << 16;
        put((n >> 18) & 63);
        put((n >> 12) & 63);
        put(64);
        put(64);
    } else if (rest === 2) {
        const n = (binary.charCodeAt(i) << 16) | (binary.charCodeAt(i + 1) << 8);
        put((n >> 18) & 63);
        put((n >> 12) & 63);
        put((n >> 6) & 63);
        put(64);
    }
    if (used) parts.push(String.fromCharCode(...block.subarray(0, used)));
    return parts.join('');
};

const num = (value: number): string => (Math.round(value * 100) / 100).toString();

/** The PDF file, base64. */
export const buildImagePdf = (pages: PdfPage[]): string => {
    // Encode as we write, including JPEGs. The PDF byte offsets are counted
    // independently of the base64 output, so no full binary PDF is needed.
    const encoded: string[] = [];
    const block = new Uint8Array(8192);
    let used = 0;
    let bits = 0;
    let buffer = 0;
    let characters = 0;
    const emit = (index: number) => {
        block[used++] = index === 64 ? 61 : B64.charCodeAt(index);
        characters += 1;
        if (used === block.length) {
            encoded.push(String.fromCharCode(...block));
            used = 0;
        }
    };
    const byte = (value: number) => {
        buffer = (buffer << 8) | (value & 0xff);
        bits += 8;
        while (bits >= 6) {
            bits -= 6;
            emit((buffer >> bits) & 63);
        }
    };
    let length = 0;
    const offsets: number[] = [];
    const write = (text: string) => {
        length += text.length;
        for (let i = 0; i < text.length; i += 1) byte(text.charCodeAt(i));
    };
    const writeJpeg = (clean: string) => {
        let inputBuffer = 0;
        let inputBits = 0;
        for (let i = 0; i < clean.length; i += 1) {
            inputBuffer = (inputBuffer << 6) | B64.indexOf(clean[i]);
            inputBits += 6;
            if (inputBits >= 8) {
                inputBits -= 8;
                byte((inputBuffer >> inputBits) & 0xff);
                length += 1;
            }
        }
    };
    const object = (id: number, body: string) => {
        offsets[id] = length;
        write(`${id} 0 obj\n${body}\nendobj\n`);
    };
    write('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    // 1: catalog, 2: page tree, then per page: page, contents, image.
    const pageId = (i: number) => 3 + i * 3;
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    object(2, `<< /Type /Pages /Kids [${pages.map((_p, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`);
    pages.forEach((page, i) => {
        const id = pageId(i);
        const jpeg = page.jpegBase64.replace(/[^A-Za-z0-9+/]/g, '');
        const jpegLength = Math.floor(jpeg.length * 6 / 8);
        const draw = `q ${num(page.width)} 0 0 ${num(page.height)} 0 0 cm /Im0 Do Q`;
        object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
        object(id + 1, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
        offsets[id + 2] = length;
        write(`${id + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${page.pixelWidth} /Height ${page.pixelHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegLength} >>\nstream\n`);
        writeJpeg(jpeg);
        write('\nendstream\nendobj\n');
    });
    const count = 3 + pages.length * 3;
    const xref = length;
    write(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let id = 1; id < count; id += 1) {
        write(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
    }
    write(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    if (bits) emit((buffer << (6 - bits)) & 63);
    while (characters % 4) emit(64);
    if (used) encoded.push(String.fromCharCode(...block.subarray(0, used)));
    return encoded.join('');
};
