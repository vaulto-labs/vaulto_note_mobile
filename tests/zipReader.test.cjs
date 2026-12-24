// ZipReader.java reads the text files of an imported ZIP in place (java.util.zip.ZipFile):
// a Vaulto export with long recordings or a Takeout archive with photos must import its
// notes without the whole archive in memory (JSZip in JS ran out of it). Only note text
// (.md/.markdown/.txt/.json) is read, each file and all of them capped; recordings,
// pictures, HTML and macOS resource forks are never read. Needs a JDK (javac); skipped without one.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const JSZip = require('jszip');

const root = path.join(__dirname, '..');
const outDir = path.join(root, '.test-build', 'zipReader');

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
        path.join(root, 'android/app/src/main/java/com/vaultonotemobile/ZipReader.java'),
        path.join(root, 'tests/fixtures/ZipReaderCli.java')]);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipreader-'));
};

/** One JVM for all archives: [[zip, maxEntries, maxEntryBytes, maxTotalBytes], ...]. */
const runAll = (cases) => execFileSync(java, ['-cp', outDir, 'com.vaultonotemobile.ZipReaderCli'], {
    input: cases.map((args) => args.join('\t')).join('\n'),
    maxBuffer: 64 * 1024 * 1024,
}).toString().trim().split('\n').map((line) => {
    const result = JSON.parse(line);
    if (result.entries) result.entries = result.entries.map(([name, text]) => [Buffer.from(name, 'base64').toString('utf8'), Buffer.from(text, 'base64').toString('utf8')]);
    return result;
});

const MB = 1024 * 1024;

test('an export with a large recording: only the notes are read, in archive order', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const zip = new JSZip();
    zip.file('Лекция.md', '# Лекция\n\n![audio](recordings/Лекция.m4a)\n\nконспект');
    zip.file('recordings/Лекция.m4a', crypto.randomBytes(6 * MB), { compression: 'STORE' });
    zip.file('drawings/Sketch.png', crypto.randomBytes(5000), { compression: 'STORE' });
    zip.file('Takeout/Keep/Trip.json', JSON.stringify({ title: 'Trip', textContent: 'Pack' }));
    zip.file('Takeout/Keep/Trip.html', '<html></html>');
    zip.file('Ideas.TXT', 'line');
    zip.file('__MACOSX/._Лекция.md', Buffer.from([0, 5, 22, 7]));
    zip.file('notes/._Ideas.md', Buffer.from([0, 5, 22, 7]));
    zip.folder('empty');
    const file = path.join(tmp, 'export.zip');
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const [result] = runAll([[file, 100, 5 * MB, 32 * MB]]);
    assert.deepEqual(result.entries.map(([name]) => name), ['Лекция.md', 'Takeout/Keep/Trip.json', 'Ideas.TXT']);
    assert.equal(result.entries[0][1], '# Лекция\n\n![audio](recordings/Лекция.m4a)\n\nконспект');
    assert.deepEqual(JSON.parse(result.entries[1][1]), { title: 'Trip', textContent: 'Pack' });
    assert.equal(result.tooLarge, 0);
    assert.equal(result.truncated, false);
});

test('limits: a file over its cap is skipped and counted; count and total caps stop reading', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const zip = new JSZip();
    zip.file('a.md', 'a'.repeat(1000));
    // Compresses to almost nothing: its real size counts, not the archive's.
    zip.file('bomb.md', 'x'.repeat(3 * MB));
    zip.file('b.md', 'b'.repeat(1000));
    zip.file('c.md', 'c'.repeat(1000));
    const file = path.join(tmp, 'limits.zip');
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const [capped, counted, total] = runAll([
        [file, 100, MB, 32 * MB],
        [file, 2, MB, 32 * MB],
        [file, 100, MB, 2500],
    ]);
    assert.deepEqual(capped.entries.map(([name]) => name), ['a.md', 'b.md', 'c.md']);
    assert.equal(capped.tooLarge, 1);
    assert.equal(capped.truncated, false);
    assert.deepEqual(counted.entries.map(([name]) => name), ['a.md', 'b.md']);
    assert.equal(counted.truncated, true);
    assert.deepEqual(total.entries.map(([name]) => name), ['a.md', 'b.md']);
    assert.equal(total.truncated, true);
});

test('a header that understates the size cannot get past the cap', { skip: !javac && 'no JDK' }, async () => {
    setup();
    // Written streaming (sizes in a data descriptor), then the central directory's size lowered.
    const zip = new JSZip();
    zip.file('big.md', 'y'.repeat(2 * MB));
    zip.file('ok.md', 'fine');
    const buffer = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    for (let i = 0; i + 46 <= buffer.length; i++) {
        if (buffer.readUInt32LE(i) !== 0x02014b50) continue;
        const nameLength = buffer.readUInt16LE(i + 28);
        if (buffer.subarray(i + 46, i + 46 + nameLength).toString() === 'big.md') buffer.writeUInt32LE(100, i + 24);
        i += 45 + nameLength;
    }
    const file = path.join(tmp, 'lying.zip');
    fs.writeFileSync(file, buffer);
    const [result] = runAll([[file, 100, MB, 32 * MB]]);
    // Refused while read, past the cap: never 2 MB of text, and the rest still comes.
    assert.deepEqual(result.entries.map(([name]) => name), ['ok.md']);
    assert.equal(result.tooLarge, 1);
});

test('names not in UTF-8 are read anyway; a file that is not a ZIP fails', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const zip = new JSZip();
    zip.file('Заметка.md', 'текст');
    // An old Windows tool: CP866 names, no UTF-8 flag.
    const cp866 = (name) => Buffer.from([...name].map((ch) => {
        const code = ch.charCodeAt(0);
        if (code >= 0x410 && code <= 0x42f) return 0x80 + code - 0x410;
        if (code >= 0x430 && code <= 0x43f) return 0xa0 + code - 0x430;
        if (code >= 0x440 && code <= 0x44f) return 0xe0 + code - 0x440;
        return code;
    }));
    const file = path.join(tmp, 'cp866.zip');
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer', encodeFileName: cp866 }));
    const garbage = path.join(tmp, 'not-a.zip');
    fs.writeFileSync(garbage, 'hello, not a zip');
    const [legacy, broken] = runAll([[file, 100, MB, 32 * MB], [garbage, 100, MB, 32 * MB]]);
    assert.equal(legacy.entries.length, 1);
    assert.ok(legacy.entries[0][0].toLowerCase().endsWith('.md'));
    assert.equal(legacy.entries[0][1], 'текст');
    assert.equal(broken.error, 'io');
});

test('a damaged entry is counted and the other notes still come; its text is never taken', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const build = async (compression) => {
        const zip = new JSZip();
        zip.file('a.md', 'first note');
        zip.file('bad.md', 'damaged note '.repeat(50));
        zip.file('b.md', 'last note');
        const buffer = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression }));
        // The data of bad.md starts after its local header.
        const at = buffer.indexOf('bad.md') + 6;
        for (let i = 4; i < 12; i++) buffer[at + i] ^= 0xff;
        const file = path.join(tmp, `damaged-${compression}.zip`);
        fs.writeFileSync(file, buffer);
        return file;
    };
    const files = [await build('DEFLATE'), await build('STORE')];
    for (const result of runAll(files.map((file) => [file, 100, MB, 32 * MB]))) {
        assert.deepEqual(result.entries, [['a.md', 'first note'], ['b.md', 'last note']]);
        assert.equal(result.unreadable, 1);
        assert.equal(result.truncated, false);
    }
});

test('a bomb of many entries that lie about their size is given up, not unpacked to the end', { skip: !javac && 'no JDK' }, async () => {
    setup();
    const zip = new JSZip();
    for (let i = 0; i < 12; i++) zip.file(`${i}.md`, 'z'.repeat(2 * MB));
    const buffer = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    for (let i = 0; i + 46 <= buffer.length; i++) {
        if (buffer.readUInt32LE(i) === 0x02014b50) buffer.writeUInt32LE(10, i + 24);
    }
    const file = path.join(tmp, 'bomb.zip');
    fs.writeFileSync(file, buffer);
    const [result] = runAll([[file, 100, MB, MB]]);
    assert.equal(result.entries.length, 0);
    assert.equal(result.truncated, true);
    assert.ok(result.tooLarge < 6, String(result.tooLarge));
});

test.after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});
