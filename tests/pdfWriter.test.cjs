const test = require('node:test');
const assert = require('node:assert/strict');
const pdf = require('../.test-build/drawing/drawing/pdfWriter');

// A tiny valid JPEG (1x1, grey).
const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

test('base64 round-trips through binary for every length', () => {
    for (const s of ['', 'a', 'ab', 'abc', 'abcd', '\x00\xff\x80binary']) {
        const b64 = Buffer.from(s, 'latin1').toString('base64');
        assert.equal(pdf.base64ToBinary(b64), s);
        assert.equal(pdf.binaryToBase64(s), b64);
    }
});

test('the PDF has a page per image, a correct xref and the JPEG bytes intact', () => {
    const out = Buffer.from(pdf.buildImagePdf([
        { jpegBase64: JPEG, pixelWidth: 1, pixelHeight: 1, width: 595, height: 842 },
        { jpegBase64: JPEG, pixelWidth: 1, pixelHeight: 1, width: 595, height: 300.5 },
    ]), 'base64');
    const text = out.toString('latin1');
    assert.ok(text.startsWith('%PDF-1.4'));
    assert.ok(text.trimEnd().endsWith('%%EOF'));
    assert.match(text, /\/Count 2/);
    assert.match(text, /\/MediaBox \[0 0 595 300\.5\]/);
    assert.ok(text.includes(Buffer.from(JPEG, 'base64').toString('latin1')), 'JPEG embedded byte for byte');
    // Every xref offset points at "<id> 0 obj".
    const xrefAt = Number(/startxref\n(\d+)/.exec(text)[1]);
    const entries = text.slice(xrefAt).split('\n').slice(3).filter((line) => / 00000 n $/.test(line));
    assert.equal(entries.length, 8);
    entries.forEach((line, index) => {
        const offset = Number(line.slice(0, 10));
        assert.ok(text.startsWith(`${index + 1} 0 obj`, offset), `object ${index + 1} at ${offset}`);
    });
});

test('large streams retain the original PDF bytes across base64 block boundaries', () => {
    const pages = Array.from({ length: 20 }, (_, i) => ({
        jpegBase64: Buffer.from(Array.from({ length: 8191 + i }, (_, j) => (j * 31 + i) % 256)).toString('base64'),
        pixelWidth: 100, pixelHeight: 200, width: 595, height: 842,
    }));
    const bytes = Buffer.from(pdf.buildImagePdf(pages), 'base64');
    // Output from the previous writer, including its object offsets and stream lengths.
    assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
        'a49f0311a0898b76fca04fc8870ef06794971d7f4db2d23b571ad6a2da200769');
});

test('exports in the same millisecond have independent file names', () => {
    const { drawingExportName, pngNeedsResolutionWarning } = require('../.test-build/drawing/drawing/drawingExport');
    const first = drawingExportName('pdf', 123);
    const second = drawingExportName('pdf', 123);
    assert.notEqual(first, second);
    assert.match(first, /\.pdf$/);
    assert.match(drawingExportName('png', 123), /\.png$/);
    assert.equal(pngNeedsResolutionWarning(800, 8192), false);
    assert.equal(pngNeedsResolutionWarning(800, 23000), true);
});

test('PDF thumbnails cannot upscale a narrow or tall page beyond the thumbnail budget', () => {
    const { pdfThumbnailSize } = require('../.test-build/drawing/drawing/pdfImageSize');
    assert.deepEqual(pdfThumbnailSize(1400, 1981), { width: 360, height: 509 });
    assert.deepEqual(pdfThumbnailSize(1, 4096), { width: 1, height: 720 });
    assert.deepEqual(pdfThumbnailSize(4096, 1), { width: 360, height: 1 });
    assert.deepEqual(pdfThumbnailSize(80, 100), { width: 80, height: 100 });
});
