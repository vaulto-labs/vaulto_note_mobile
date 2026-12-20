// A meeting whose parts came back only in part: the text that is there goes in,
// with markers for the missing parts, and a retry fills them in without sending
// the transcribed parts again (utils/meetingPartial, services/meetingTranscription).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function load(file, imports = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: (name) => { if (!(name in imports)) throw Error(`Unexpected dependency ${name}`); return imports[name]; }, console, setTimeout }, { filename: file });
  return exports;
}
const mp = load('src/utils/meetingPartial.ts', { './usageLimitError': load('src/utils/usageLimitError.ts') });
const { transcribeMeetingParts } = load('src/services/meetingTranscription.ts');
const plain = (value) => JSON.parse(JSON.stringify(value));

// The screen's words, in short; spans of 270 s like the recorder's parts.
const markerWith = (spans, reason = 'no cloud minutes') => (from, to) => {
  const label = mp.meetingGapLabel(from, to, spans);
  return `[${label.several ? 'Parts' : 'Part'} ${label.parts} (${label.start}–${label.end}) not transcribed — ${reason}]`;
};
const headingWith = (spans) => (from, to) => { const l = mp.meetingGapLabel(from, to, spans); return `Part ${l.parts} (${l.start}–${l.end})`; };
// Like markdownToTiptapHtml: one paragraph per block, a blank paragraph between.
const toHtml = (markdown) => markdown.split('\n\n').map((block) => `<p>${block.replace(/'/g, '&#39;')}</p>`).join('<p><br></p>');

test('clock and part spans: measured lengths where known, the nominal cut otherwise, the last part ends with the recording', () => {
  assert.equal(mp.formatMeetingClock(810), '13:30');
  assert.equal(mp.formatMeetingClock(65), '1:05');
  assert.equal(mp.formatMeetingClock(3750), '1:02:30');
  const spans = mp.meetingPartSpans([270.4, undefined, undefined, 268], 270, 900);
  assert.deepEqual(plain(spans.map((s) => [Math.round(s.start), Math.round(s.end)])), [[0, 270], [270, 540], [540, 810], [810, 900]]);
  assert.deepEqual(plain(mp.meetingGapLabel(2, 2, spans)), { parts: '3', several: false, start: '9:00', end: '13:30' });
  assert.deepEqual(plain(mp.meetingGapLabel(1, 3, spans)), { parts: '2–4', several: true, start: '4:30', end: '15:00' });
});

test('the reason follows the failure: minutes, connection, phone model, other', () => {
  assert.equal(mp.meetingGapReason('Usage limit reached', undefined), 'limit');
  assert.equal(mp.meetingGapReason('Not enough transcription minutes', undefined), 'limit');
  assert.equal(mp.meetingGapReason('transcription_exhausted', undefined), 'limit');
  // A bare 403 is not a limit: a guest needing an account, a missing consent, a custom server's wrong key.
  assert.equal(mp.meetingGapReason('Transcription request failed (403)', undefined), 'error');
  assert.equal(mp.meetingGapReason('Forbidden (403): invalid API key', undefined), 'error');
  assert.equal(mp.meetingGapReason('fetch failed', 'network'), 'network');
  assert.equal(mp.meetingGapReason('Transcription request timed out. Please try again.', undefined), 'network');
  assert.equal(mp.meetingGapReason('MODEL', undefined, 'MODEL'), 'model');
  assert.equal(mp.meetingGapReason('transcription_provider_error', undefined), 'error');
});

test('partial text keeps the order, a marker stands for each run of missing parts, silence adds nothing', () => {
  const spans = mp.meetingPartSpans([270, 270, 270, 270, 270, 100], 270);
  const texts = ['Opening', '', undefined, 'Budget', undefined, undefined];
  const { text, gaps } = mp.assembleMeetingText(texts, markerWith(spans));
  assert.equal(text, 'Opening\n\n[Part 3 (9:00–13:30) not transcribed — no cloud minutes]\n\nBudget\n\n[Parts 5–6 (18:00–24:10) not transcribed — no cloud minutes]');
  assert.deepEqual(plain(gaps.map((g) => [g.from, g.to])), [[2, 2], [4, 5]]);
  assert.equal(mp.hasMeetingText(texts), true);
  assert.equal(mp.hasMeetingText(['', undefined, ' ']), false);
});

test('a retry puts the text where the marker is, in an editor note and in a plain one', () => {
  const spans = mp.meetingPartSpans([270, 270, 270, 270], 270);
  const marker = markerWith(spans);
  const first = mp.assembleMeetingText(['Opening', undefined, undefined, 'Closing'], marker);
  // The user wrote above and below the meeting meanwhile.
  const html = `<p>My intro</p>${toHtml(first.text)}<p>Later thought</p>`;
  // Part 2 came back; part 3 still missing (no minutes yet).
  const step = mp.fillMeetingGaps(html, first.gaps, ['Opening', 'Second', undefined, 'Closing'], marker, toHtml, headingWith(spans));
  assert.equal(step.content, '<p>My intro</p><p>Opening</p><p><br></p><p>Second</p><p><br></p><p>[Part 3 (9:00–13:30) not transcribed — no cloud minutes]</p><p><br></p><p>Closing</p><p>Later thought</p>');
  assert.deepEqual(plain(step.gaps.map((g) => [g.from, g.to])), [[2, 2]]);
  assert.deepEqual(plain(step.appended), []);
  // All in: no marker left, nothing appended, nothing said twice.
  const done = mp.fillMeetingGaps(step.content, step.gaps, ['Opening', 'Second', 'Third', 'Closing'], marker, toHtml, headingWith(spans));
  assert.equal(done.content, '<p>My intro</p><p>Opening</p><p><br></p><p>Second</p><p><br></p><p>Third</p><p><br></p><p>Closing</p><p>Later thought</p>');
  assert.equal(done.gaps.length, 0);
  // Plain text notes: the marker line is replaced the same way.
  const plainNote = `Intro\n${first.text}`;
  const filled = mp.fillMeetingGaps(plainNote, first.gaps, ['Opening', 'Second', 'Third', 'Closing'], marker, toHtml, headingWith(spans));
  assert.equal(filled.content, 'Intro\nOpening\n\nSecond\n\nThird\n\nClosing');
});

test('nothing new keeps the marker; a silent part removes it; a marker edited away appends the text with its place', () => {
  const spans = mp.meetingPartSpans([270, 270, 270], 270);
  const marker = markerWith(spans);
  const first = mp.assembleMeetingText(['A', undefined, 'C'], marker);
  const html = toHtml(first.text);
  const same = mp.fillMeetingGaps(html, first.gaps, ['A', undefined, 'C'], marker, toHtml, headingWith(spans));
  assert.equal(same.content, html); assert.deepEqual(plain(same.gaps), plain(first.gaps));
  const silent = mp.fillMeetingGaps(html, first.gaps, ['A', '', 'C'], marker, toHtml, headingWith(spans));
  assert.equal(silent.content, '<p>A</p><p><br></p><p>C</p>');
  assert.equal(mp.replaceMeetingMarker(`A\n\n${first.gaps[0].marker}\n\nC`, first.gaps[0].marker, '', toHtml), 'A\n\nC');
  // The user deleted the marker: the words are not lost.
  const edited = mp.fillMeetingGaps('<p>A</p><p>C</p>', first.gaps, ['A', 'B', 'C'], marker, toHtml, headingWith(spans));
  assert.equal(edited.content, '<p>A</p><p>C</p>');
  assert.deepEqual(plain(edited.appended), ['Part 2 (4:30–9:00)\n\nB']);
  assert.equal(edited.gaps.length, 0);
});

test('a marker with an apostrophe (French) is found in the editor HTML', () => {
  const marker = "[Partie 2 (4:30–9:00) n'est pas transcrite]";
  const html = `<p>A</p><p><br></p><p dir="auto">${marker.replace(/'/g, '&#39;')}</p>`;
  assert.equal(mp.replaceMeetingMarker(html, marker, 'B', toHtml), '<p>A</p><p><br></p><p>B</p>');
  assert.equal(mp.replaceMeetingMarker('<p>A</p>', marker, 'B', toHtml), null);
});

test('a failed part keeps the parts that came back; a retry sends only the missing ones', async () => {
  const calls = [], saved = [];
  const deps = (results) => ({
    exists: async () => true,
    decrypt: async (uri) => `plain:${uri}`,
    remove: async () => {},
    onPart() {},
    onPartDone: (index, part) => { saved.push([index, part.text]); },
    transcribe: async (_uri, key) => { calls.push(key); return results[Number(key.split(':').pop())]; },
  });
  const first = await transcribeMeetingParts(['a', 'b', 'c', 'd'], 'm', true, deps([
    { success: true, text: ' Opening ', durationSeconds: 270 },
    { success: true, text: 'Second' },
    { success: false, text: '', error: 'Usage limit reached' },
    { success: true, text: 'never sent' },
  ]));
  assert.equal(first.success, false); assert.equal(first.text, '');
  assert.equal(first.error, 'Usage limit reached');
  assert.deepEqual(plain(first.partial.map((part) => part && part.text)), ['Opening', 'Second', null, null]);
  assert.equal(first.partial[0].timing.durationSeconds, 270);
  assert.deepEqual(saved, [[0, 'Opening'], [1, 'Second']]);
  assert.deepEqual(calls, ['m:part:0', 'm:part:1', 'm:part:2']);

  calls.length = 0;
  const retried = await transcribeMeetingParts(['a', 'b', 'c', 'd'], 'm', true, {
    ...deps([undefined, undefined, { success: true, text: 'Third' }, { success: true, text: 'Closing' }]),
    concurrency: 3,
    known: first.partial,
    // A part already transcribed may have had its file cleaned up.
    exists: async (uri) => uri !== 'a',
  });
  assert.deepEqual(calls.sort(), ['m:part:2', 'm:part:3'], 'transcribed parts are not uploaded (or billed) again');
  assert.equal(retried.success, true);
  assert.equal(retried.text, 'Opening\n\nSecond\n\nThird\n\nClosing');
  assert.deepEqual(plain(retried.partTexts), ['Opening', 'Second', 'Third', 'Closing']);
  assert.equal(retried.parts.length, 4);
});
