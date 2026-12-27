const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'react-native') {
        return {
            Text: () => null,
            StyleSheet: { flatten: (style) => style, create: (styles) => styles },
            Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove() {} }) },
        };
    }
    if (request === 'react') return { createElement: (...args) => ({ args }) };
    return originalLoad.apply(this, arguments);
};
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const speech = require('../.test-build/drawing/drawing/inkSpeech');
const { buildRecordingTimings, serializeTimings } = require('../.test-build/drawing/utils/phraseTiming');

const SEGMENTS = [
    { start: 1, end: 4, text: 'The exam is on the ninth of May.' },
    { start: 4.2, end: 8, text: 'Bring a calculator and two pens.' },
    { start: 20, end: 23, text: 'Now we turn to the second chapter.' },
];
const TEXT = SEGMENTS.map((segment) => segment.text).join(' ');
const timings = (text = TEXT, segments = SEGMENTS) => serializeTimings(buildRecordingTimings(text, segments, 'device'));
const recording = (extra = {}) => ({ file_path: '/data/audio/a.enc', transcription: TEXT, timings: timings(), ...extra });
const inDrawing = [{ path: '/data/audio/a.enc', duration: 30 }];
const quote = (at, known = [recording()], recordings = inDrawing, rec = 0) =>
    speech.quoteAt(speech.spokenPhrases(recordings, known), { rec, at });

test('a stroke shows the phrase that was being said', () => {
    assert.equal(quote(2000), SEGMENTS[0].text);
    assert.equal(quote(6000), SEGMENTS[1].text);
    assert.equal(quote(21000), SEGMENTS[2].text);
});

test('in a pause: the phrase that just ended, then nothing', () => {
    assert.equal(quote(9500), SEGMENTS[1].text, 'playing from the stroke still catches it');
    assert.equal(quote(12000), null);
    assert.equal(quote(19900), null, 'a phrase not said yet is not quoted');
    assert.equal(quote(500), null, 'before the first words');
    assert.equal(quote(29000), null, 'long after the last words');
});

test('words without a time are not a pause: the phrase before them is not quoted', () => {
    const text = `${SEGMENTS[0].text} ${SEGMENTS[1].text} Unheard mumbling somewhere between chapters here. ${SEGMENTS[2].text}`;
    const known = [recording({ transcription: text, timings: timings(text) })];
    assert.equal(quote(6000, known), SEGMENTS[1].text);
    assert.equal(quote(9000, known), null);
});

test('no transcript yet, no times, damaged times: nothing', () => {
    assert.equal(quote(2000, [recording({ transcription: undefined, timings: undefined })]), null);
    assert.equal(quote(2000, [recording({ transcription: undefined })]), null);
    assert.equal(quote(2000, [recording({ timings: undefined })]), null);
    assert.equal(quote(2000, [recording({ timings: '{"v":1,"phr' })]), null);
});

test('a recording deleted from the note, on another device or still being saved: nothing', () => {
    assert.equal(quote(2000, []), null);
    assert.equal(quote(2000, [recording({ file_path: '/data/audio/other.enc' })]), null);
    assert.equal(quote(2000, [recording({ file_path: '' })], [{ path: '', duration: 0 }]), null);
});

test('the same file is found with and without file://', () => {
    assert.equal(quote(2000, [recording({ file_path: 'file:///data/audio/a.enc' })]), SEGMENTS[0].text);
});

test('times left from an earlier transcript are not used for a new one', () => {
    assert.equal(quote(2000, [recording({ transcription: 'Der Test ist am neunten Mai.' })]), null);
    // Even where a phrase happens to be in both.
    assert.equal(quote(2000, [recording({ transcription: `${SEGMENTS[0].text} Something else entirely.` })]), null);
});

test('line breaks in the transcript do not matter', () => {
    assert.equal(quote(6000, [recording({ transcription: TEXT.replace(/\. /g, '.\n\n') })]), SEGMENTS[1].text);
});

test('several recordings: each stroke is matched in its own', () => {
    const other = [{ start: 0, end: 5, text: 'Dinner is at seven this evening.' }];
    const known = [
        recording({ file_path: '/data/audio/b.enc', transcription: other[0].text, timings: timings(other[0].text, other) }),
        recording(),
    ];
    const recordings = [...inDrawing, { path: '/data/audio/b.enc', duration: 5 }, { path: '/data/audio/gone.enc', duration: 5 }];
    assert.equal(quote(2000, known, recordings, 0), SEGMENTS[0].text);
    assert.equal(quote(2000, known, recordings, 1), other[0].text);
    assert.equal(quote(2000, known, recordings, 2), null);
    assert.equal(quote(2000, known, recordings, 7), null);
});

test('ink written outside a recording has no words', () => {
    const phrases = speech.spokenPhrases(inDrawing, [recording()]);
    assert.equal(speech.quoteAt(phrases, null), null);
    assert.equal(speech.hasSpokenInk([{ points: [] }], phrases), false);
    assert.equal(speech.hasSpokenInk([{ points: [], rec: 1, at: 5 }], phrases), false);
    assert.equal(speech.hasSpokenInk([{ points: [] }, { points: [], rec: 0, at: 5 }], phrases), true);
});

test('a few words stretched over minutes are not trusted', () => {
    const phrase = { text: 'Okay then.', start: 0, end: 60, wordsAfter: false };
    assert.equal(speech.phraseAt([phrase], 30000), null);
    assert.equal(speech.phraseAt([{ ...phrase, end: 3 }], 2000).text, 'Okay then.');
    assert.equal(speech.phraseAt([phrase], NaN), null);
});

test('a long phrase is cut around the words said at the moment', () => {
    const words = Array.from({ length: 100 }, (_, i) => `word${i}`);
    const phrase = { text: words.join(' '), start: 0, end: 100, wordsAfter: false };
    const start = speech.quoteOf(phrase, 0);
    const middle = speech.quoteOf(phrase, 50000);
    const end = speech.quoteOf(phrase, 100000);
    assert.match(start, /^word0 .*[^…]…$/);
    assert.match(middle, /^…word\d+ .*word50 .*word\d+…$/);
    assert.match(end, /^…word\d+ .*word99$/);
    for (const text of [start, middle, end]) {
        assert.ok(text.length <= speech.QUOTE_CHARS + 2);
        text.replace(/…/g, '').split(' ').forEach((word) => assert.ok(words.includes(word), word));
    }
    // Wide characters: a window that fits the same lines, still around the moment.
    const wideText = '今天我们讲第二章的内容，'.repeat(20);
    const chinese = speech.quoteOf({ ...phrase, text: wideText }, 50000);
    assert.ok(chinese.length <= 52 && chinese.startsWith('…') && chinese.endsWith('…'));
    // No spaces, and characters stored as two halves.
    const wide = speech.quoteOf({ ...phrase, text: '𠮷'.repeat(301) }, 33000);
    assert.doesNotMatch(wide, /(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF]([^\uDC00-\uDFFF]|$)/);
});

test('a two-hour transcript is matched quickly enough for a tap', () => {
    const segments = Array.from({ length: 1500 }, (_, i) => ({ start: i * 5, end: i * 5 + 4, text: `Sentence number ${i} of the lecture goes here.` }));
    const text = segments.map((segment) => segment.text).join(' ');
    const known = [recording({ transcription: text, timings: timings(text, segments) })];
    const started = Date.now();
    assert.equal(quote(1400 * 5000 + 1000, known), segments[1400].text);
    assert.ok(Date.now() - started < 10000);
});

test('every locale has the ink and speech copy', () => {
    const dir = path.join(__dirname, '../src/i18n/locales');
    const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).drawing;
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.json'));
    assert.equal(files.length, 10);
    const en = read('en.json');
    for (const file of files) {
        const copy = read(file);
        assert.match(copy.speechQuote, /\{\{quote\}\}/, file);
        for (const key of ['speechNone', 'speechTip', 'listenFromHere']) {
            assert.ok(copy[key]?.trim(), `${file} lacks drawing.${key}`);
            if (file !== 'en.json') assert.notEqual(copy[key], en[key], `${file} drawing.${key} is not translated`);
        }
    }
});
