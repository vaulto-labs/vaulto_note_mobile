// ZipWriter.java writes the notes export ZIP natively, recordings copied from
// their decrypted temp files a piece at a time (no size limit, nothing in JS
// memory). Its archives must open in JSZip (our own import), keep UTF-8 names,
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
        path.join(root, 'tests/fixtures/ZipWriterCli.java')]);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipwriter-'));
};

const b64 = (value) => Buffer.from(value).toString('base64');
const text = (p, value) => `text:0:${b64(p)}:${b64(value)}`;
const bytes = (p, value, store = true) => `bytes:${store ? 1 : 0}:${b64(p)}:${Buffer.from(value).toString('base64')}`;
const file = (p, filePath, store = true) => `file:${store ? 1 : 0}:${b64(p)}:${filePath}`;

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

test.after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});
