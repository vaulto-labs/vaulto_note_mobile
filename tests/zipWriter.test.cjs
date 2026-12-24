// ZipWriter.java writes the notes export ZIP natively, recordings decrypted
// from their stored files straight into their entries (no size limit, nothing
// in JS memory, no decrypted copy on disk); a recording whose tag fails never
// leaves its plaintext in a finished archive. Its archives must open in JSZip (our own import), keep UTF-8 names,
// store audio/PNG as is and deflate text, and never leave a half-written file
// under the archive's name or write outside the folder it is unzipped into.
// Needs a JDK (javac); skipped without one.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const JSZip = require('jszip');

const root = path.join(__dirname, '..');
const outDir = path.join(root, '.test-build', 'zipWriter');

const findJavac = () => {
    const candidates = [
        process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', 'javac'),
        path.join(os.homedir(), '.cache', 'javacheck', 'jdk', 'bin', 'javac'),
    ].filter(Boolean);
    for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
    try {
        execFileSync('javac', ['-version'], { stdio: 'ignore' });
        return 'javac';
    } catch {
        return null;
    }
};

const javac = findJavac();
const java = javac === 'javac' ? 'java' : javac && path.join(path.dirname(javac), 'java');

let tmp;
const setup = () => {
    if (tmp) return;
    fs.mkdirSync(outDir, { recursive: true });
    execFileSync(javac, ['-d', outDir,
        path.join(root, 'android/app/src/main/java/com/vaultonotemobile/ZipWriter.java'),
        path.join(root, 'android/app/src/main/java/com/vaultonotemobile/AudioFileGcm.java'),
        path.join(root, 'tests/fixtures/ZipWriterCli.java')]);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipwriter-'));
};

const b64 = (value) => Buffer.from(value).toString('base64');
const text = (p, value) => `text:0:${b64(p)}:${b64(value)}`;
const bytes = (p, value, store = true) => `bytes:${store ? 1 : 0}:${b64(p)}:${Buffer.from(value).toString('base64')}`;
const file = (p, filePath, store = true) => `file:${store ? 1 : 0}:${b64(p)}:${filePath}`;

const enc = (p, filePath, keyHex, size, crc) => `enc:1:${b64(p)}:${filePath}|${keyHex}|${size}|${crc}`;

/** encrypt(base64) of src/crypto/encryption.ts: the phone's stored recording. */
const jsLocal = (raw, key, prefix = 'v3m.') => {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const sealed = Buffer.concat([cipher.update(Buffer.from(raw.toString('base64'), 'utf8')), cipher.final(), cipher.getAuthTag()]);
    return `${prefix}${nonce.toString('hex')}.${sealed.toString('hex')}`;
};

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
const crc32 = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};

/** One JVM for all archives: [[dst, ...entries], ...] -> results in order. */
const runAll = (archives) => execFileSync(java, ['-cp', outDir, 'com.vaultonotemobile.ZipWriterCli'], {
    input: archives.map((args) => args.join('\t')).join('\n'),
}).toString().trim().split('\n').map((line) => JSON.parse(line));

/** Name -> compression method (0 stored, 8 deflated) from the central directory. */
const methods = (buffer) => {
    const out = {};
    for (let i = 0; i + 46 <= buffer.length; i++) {
        if (buffer.readUInt32LE(i) !== 0x02014b50) continue;
        const flags = buffer.readUInt16LE(i + 8);
        const method = buffer.readUInt16LE(i + 10);
        const nameLength = buffer.readUInt16LE(i + 28);
        const name = buffer.subarray(i + 46, i + 46 + nameLength).toString(flags & 0x800 ? 'utf8' : 'latin1');
        out[name] = { method, utf8: !!(flags & 0x800) };
        i += 45 + nameLength;
    }
    return out;
};

test('text, pictures and a large recording file: JSZip reads them back byte for byte', { skip: !javac && 'no JDK' }, async () => {
    setup();
    // Larger than the 12 MB JS limit and not a multiple of the copy buffer.
    const audio = crypto.randomBytes(13 * 1024 * 1024 + 4321);
    const audioPath = path.join(tmp, 'r1.audio');
    fs.writeFileSync(audioPath, audio);
    const png = crypto.randomBytes(3000);
    const note = '# Лекция\n\n![audio](recordings/Лекция 2026-12-24.m4a)\n' + 'повтор '.repeat(2000);
    const dst = path.join(tmp, 'out', 'Vaulto notes 2026-12-24.zip');
    const [result] = runAll([[dst,
        text('Лекция.md', note),
        file('recordings/Лекция 2026-12-24.m4a', audioPath),
        bytes('drawings/Sketch.png', png),
        text('Vaulto notes/attachments/svg.svg', '<svg/>'),
    ]]);
    assert.equal(result.partLeft, false);
    const zipBytes = fs.readFileSync(dst);
    assert.equal(result.size, zipBytes.length);
    const zip = await JSZip.loadAsync(zipBytes, { checkCRC32: true });
    assert.deepEqual(Object.keys(zip.files).sort(), ['Vaulto notes/attachments/svg.svg', 'drawings/Sketch.png', 'recordings/Лекция 2026-12-24.m4a', 'Лекция.md'].sort());
    assert.equal(await zip.file('Лекция.md').async('string'), note);
    assert.ok((await zip.file('recordings/Лекция 2026-12-24.m4a').async('nodebuffer')).equals(audio));
    assert.ok((await zip.file('drawings/Sketch.png').async('nodebuffer')).equals(png));
    const m = methods(zipBytes);
    assert.equal(m['Лекция.md'].method, 8);
    assert.equal(m['Лекция.md'].utf8, true);
    assert.equal(m['recordings/Лекция 2026-12-24.m4a'].method, 0);
    assert.equal(m['drawings/Sketch.png'].method, 0);
    // Stored audio: the archive is barely larger than the recording.
    assert.ok(zipBytes.length < audio.length + 64 * 1024);
});

test('notes come before recordings and pictures: unzip refuses a deflated entry that starts past 4 GB', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const dst = path.join(tmp, 'order.zip');
    runAll([[dst, bytes('recordings/a.m4a', 'aa'), text('A.md', 'a'), bytes('recordings/b.m4a', 'bb'), text('B.md', 'b')]]);
    assert.deepEqual(Object.keys(methods(fs.readFileSync(dst))), ['A.md', 'B.md', 'recordings/a.m4a', 'recordings/b.m4a']);
});

test('an empty recording file and a replaced archive', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const empty = path.join(tmp, 'empty.audio');
    fs.writeFileSync(empty, '');
    const dst = path.join(tmp, 'again.zip');
    fs.writeFileSync(dst, 'old archive');
    const [result] = runAll([[dst, file('recordings/empty.m4a', empty), bytes('a.bin', Buffer.alloc(0), false)]]);
    assert.equal(result.size, fs.statSync(dst).size);
    const zip = await JSZip.loadAsync(fs.readFileSync(dst), { checkCRC32: true });
    assert.equal((await zip.file('recordings/empty.m4a').async('nodebuffer')).length, 0);
    assert.equal((await zip.file('a.bin').async('nodebuffer')).length, 0);
});

test('unsafe or duplicate names and missing files: nothing written, no .part left', { skip: !javac && 'no JDK' }, () => {
    setup();
    const cases = [
        [text('../evil.md', 'x'), 'bad'],
        [text('/abs.md', 'x'), 'bad'],
        [text('a/../../b.md', 'x'), 'bad'],
        [text('a\\b.md', 'x'), 'bad'],
        [text('dir/', 'x'), 'bad'],
        [text('C:/x.md', 'x'), 'bad'],
        [`${text('Note.md', 'a')}\t${text('note.MD', 'b')}`, 'bad'],
        [file('recordings/gone.m4a', path.join(tmp, 'no-such-file')), 'io'],
    ];
    const results = runAll(cases.map(([entries], index) => [path.join(tmp, `bad${index}.zip`), ...entries.split('\t')]));
    results.forEach((result, index) => {
        assert.equal(result.error, cases[index][1], cases[index][0]);
        assert.equal(result.partLeft, false);
        assert.equal(fs.existsSync(path.join(tmp, `bad${index}.zip`)), false);
    });
});

test('a stored recording goes into the ZIP decrypted, with no decrypted copy anywhere', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const key = crypto.randomBytes(32);
    // Not a multiple of the decrypter's or the ZIP's pieces.
    const audio = Buffer.concat([Buffer.from('....ftypM4A '), crypto.randomBytes(2 * 1024 * 1024 + 777)]);
    const stored = path.join(tmp, 'audio_1.m4a');
    fs.writeFileSync(stored, jsLocal(audio, key));
    const short = crypto.randomBytes(5);
    const storedShort = path.join(tmp, 'audio_2.m4a');
    fs.writeFileSync(storedShort, jsLocal(short, key, 'v3d.'));
    const [checked, checkedShort] = runAll([['check', stored, key.toString('hex')], ['check', storedShort, key.toString('hex')]]);
    assert.deepStrictEqual(checked, { size: audio.length, crc: crc32(audio), head: audio.subarray(0, 48).toString('base64') });
    assert.deepStrictEqual(checkedShort, { size: 5, crc: crc32(short), head: short.toString('base64') });

    const before = new Set(fs.readdirSync(tmp));
    const dst = path.join(tmp, 'enc', 'Vaulto notes.zip');
    const [result] = runAll([[dst,
        text('Call.md', '# Call'),
        enc('recordings/Call.m4a', stored, key.toString('hex'), checked.size, checked.crc),
        enc('recordings/Call (2).m4a', storedShort, key.toString('hex'), checkedShort.size, checkedShort.crc),
    ]]);
    assert.equal(result.partLeft, false);
    const zipBytes = fs.readFileSync(dst);
    assert.equal(result.size, zipBytes.length);
    const zip = await JSZip.loadAsync(zipBytes, { checkCRC32: true });
    assert.ok((await zip.file('recordings/Call.m4a').async('nodebuffer')).equals(audio));
    assert.ok((await zip.file('recordings/Call (2).m4a').async('nodebuffer')).equals(short));
    assert.equal(methods(zipBytes)['recordings/Call.m4a'].method, 0);
    assert.ok(zipBytes.length < audio.length + 64 * 1024);
    // Nothing but the archive's folder appeared next to the recordings; the originals are untouched.
    assert.deepStrictEqual([...new Set(fs.readdirSync(tmp))].filter((name) => !before.has(name)), ['enc']);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'enc')), ['Vaulto notes.zip']);
    assert.ok(fs.readFileSync(stored, 'utf8').startsWith('v3m.'));
});

test('a damaged or wrongly keyed recording: refused by the check, and no ZIP ever holds its plaintext', { skip: !javac && 'no JDK' }, () => {
    setup();
    const key = crypto.randomBytes(32);
    const audio = crypto.randomBytes(700_001);
    const good = jsLocal(audio, key);
    const stored = path.join(tmp, 'audio_ok.m4a');
    fs.writeFileSync(stored, good);
    // The last hex digit is in the tag; one in the middle is in the ciphertext.
    const flip = (text, at) => text.slice(0, at) + (text[at] === '0' ? '1' : '0') + text.slice(at + 1);
    const badTag = path.join(tmp, 'audio_badtag.m4a');
    fs.writeFileSync(badTag, flip(good, good.length - 1));
    const badBody = path.join(tmp, 'audio_badbody.m4a');
    fs.writeFileSync(badBody, flip(good, Math.floor(good.length / 2)));
    const notOurs = path.join(tmp, 'audio_old.m4a');
    fs.writeFileSync(notOurs, 'v2:something');
    const hex = key.toString('hex');
    const checks = runAll([
        ['check', badTag, hex],
        ['check', badBody, hex],
        ['check', stored, crypto.randomBytes(32).toString('hex')],
        ['check', notOurs, hex],
        ['check', stored, hex],
    ]);
    assert.deepStrictEqual(checks.slice(0, 4).map((c) => c.error), ['tag', 'tag', 'tag', 'unsupported']);
    const ok = checks[4];
    assert.equal(ok.size, audio.length);

    // Checked when it was fine, damaged (or re-encrypted) before the archive is written:
    // the plaintext already in the .part goes with it, and no archive appears.
    const cases = [
        [enc('recordings/a.m4a', badTag, hex, ok.size, ok.crc), 'tag'],
        [enc('recordings/a.m4a', badBody, hex, ok.size, ok.crc), 'tag'],
        [enc('recordings/a.m4a', stored, crypto.randomBytes(32).toString('hex'), ok.size, ok.crc), 'tag'],
        [enc('recordings/a.m4a', stored, hex, ok.size, (ok.crc + 1) % 0x100000000), 'io'],
        [enc('recordings/a.m4a', stored, hex, ok.size - 1, ok.crc), 'io'],
        [enc('recordings/a.m4a', notOurs, hex, ok.size, ok.crc), 'unsupported'],
        [enc('recordings/a.m4a', path.join(tmp, 'gone.m4a'), hex, ok.size, ok.crc), 'io'],
        [enc('recordings/a.m4a', stored, hex, -1, ok.crc), 'bad'],
    ];
    const results = runAll(cases.map(([entry], index) => [path.join(tmp, `tampered${index}.zip`), text('A.md', 'a'), entry, text('B.md', 'b')]));
    results.forEach((result, index) => {
        assert.equal(result.error, cases[index][1], `case ${index}`);
        assert.equal(result.partLeft, false, `case ${index}`);
        assert.equal(fs.existsSync(path.join(tmp, `tampered${index}.zip`)), false, `case ${index}`);
    });
});

test('a full disk is recognised in the error or its causes', { skip: !javac && 'no JDK' }, () => {
    setup();
    const results = runAll([['nospace', 'android'], ['nospace', 'wrapped'], ['nospace', 'other'], ['nospace', 'null']]);
    assert.deepStrictEqual(results.map((r) => r.noSpace), [true, true, false, false]);
});

test.after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});
