/**
 * Guards for the small pure helpers that shape the editor and the AI plumbing.
 *
 * Build first:
 *   npx tsc --ignoreConfig src/utils/checklistScale.ts src/utils/openaiCompat.ts \
 *     src/utils/errorMessage.ts --target ES2020 --module commonjs \
 *     --outDir .test-build/utils --skipLibCheck --esModuleInterop
 */
const assert = require('node:assert/strict');
const test = require('node:test');

const {
    countChecklistItems,
    resolveChecklistScaleFactor,
    resolveChecklistScaleForContent,
} = require('../.test-build/utils/checklistScale.js');

const {
    DEFAULT_OPENAI_BASE_URL,
    buildOpenAICompatibleUrl,
    modelSupportsTemperature,
    normalizeOpenAIBaseUrl,
    speechModelFields,
} = require('../.test-build/utils/openaiCompat.js');

const { getErrorMessage, isNetworkError } = require('../.test-build/utils/errorMessage.js');

// --- checklist scaling ------------------------------------------------------

test('checklist items are counted in the visual editor HTML', () => {
    const html = '<ul><li data-type="taskItem">a</li><li data-type="taskItem">b</li></ul>';
    assert.equal(countChecklistItems(html), 2);
});

test('checklist items are counted in raw markdown, checked or not', () => {
    assert.equal(countChecklistItems('- [ ] a\n- [x] b\n- [X] c'), 3);
    assert.equal(countChecklistItems('* [ ] a\n* [x] b'), 2);
});

test('an empty checkbox with no trailing space still counts', () => {
    assert.equal(countChecklistItems('- [ ]'), 1);
});

test('plain bullets and prose are not mistaken for a checklist', () => {
    assert.equal(countChecklistItems('- just a bullet\n- another'), 0);
    assert.equal(countChecklistItems('a [x] in a sentence'), 0);
    assert.equal(countChecklistItems(''), 0);
});

test('HTML task items win over any markdown lookalike in the same content', () => {
    const mixed = '<li data-type="taskItem">a</li>\n- [ ] b\n- [ ] c';
    assert.equal(countChecklistItems(mixed), 1);
});

test('short checklists are scaled up, long ones are left alone', () => {
    assert.equal(resolveChecklistScaleFactor(1, true), 1.25);
    assert.equal(resolveChecklistScaleFactor(8, true), 1.25);
    assert.equal(resolveChecklistScaleFactor(9, true), 1.15);
    assert.equal(resolveChecklistScaleFactor(15, true), 1.15);
    assert.equal(resolveChecklistScaleFactor(16, true), 1);
});

test('scaling is a no-op when disabled or when there is nothing to scale', () => {
    assert.equal(resolveChecklistScaleFactor(5, false), 1);
    assert.equal(resolveChecklistScaleFactor(0, true), 1);
});

test('content without a checklist reports no scale at all, not a scale of 1', () => {
    assert.equal(resolveChecklistScaleForContent('plain note', true), null);
    assert.equal(resolveChecklistScaleForContent('- [ ] a', true), 1.25);
    assert.equal(resolveChecklistScaleForContent('- [ ] a', false), 1);
});

// --- OpenAI-compatible endpoints -------------------------------------------

test('an empty or blank base URL falls back to the OpenAI default', () => {
    assert.equal(normalizeOpenAIBaseUrl(''), DEFAULT_OPENAI_BASE_URL);
    assert.equal(normalizeOpenAIBaseUrl('   '), DEFAULT_OPENAI_BASE_URL);
    assert.equal(normalizeOpenAIBaseUrl(null), DEFAULT_OPENAI_BASE_URL);
    assert.equal(normalizeOpenAIBaseUrl(undefined), DEFAULT_OPENAI_BASE_URL);
});

test('a custom base URL keeps its path but loses trailing slashes', () => {
    assert.equal(normalizeOpenAIBaseUrl('  https://llm.local/v1///  '), 'https://llm.local/v1');
});

test('joining a base and a path never doubles or drops the slash', () => {
    assert.equal(
        buildOpenAICompatibleUrl('https://llm.local/v1/', '/chat/completions'),
        'https://llm.local/v1/chat/completions',
    );
    assert.equal(
        buildOpenAICompatibleUrl('https://llm.local/v1', 'chat/completions'),
        'https://llm.local/v1/chat/completions',
    );
});

test('only OpenAI itself is asked for the successor of whisper-1', () => {
    assert.deepEqual(speechModelFields(DEFAULT_OPENAI_BASE_URL, 'ru'), [['model', 'gpt-transcribe'], ['languages[]', 'ru']]);
    assert.deepEqual(speechModelFields('', null), [['model', 'gpt-transcribe']], 'the empty address is OpenAI');
    assert.deepEqual(speechModelFields('https://API.openai.com', 'jw'), [['model', 'gpt-transcribe'], ['languages[]', 'jv']]);
    assert.deepEqual(speechModelFields(DEFAULT_OPENAI_BASE_URL, 'haw'), [['model', 'gpt-transcribe']], 'a code OpenAI refuses is left out');
    for (const other of ['https://llm.local/v1', 'https://api.openai.com.evil.test/v1', 'https://proxy.test/api.openai.com']) {
        assert.deepEqual(speechModelFields(other, 'ru'), [['model', 'whisper-1'], ['language', 'ru']]);
    }
});

test('reasoning models are not sent a temperature they would reject', () => {
    assert.equal(modelSupportsTemperature('gpt-5.4-mini'), false);
    assert.equal(modelSupportsTemperature('o1-preview'), false);
    assert.equal(modelSupportsTemperature('o3-mini'), false);
    assert.equal(modelSupportsTemperature('o4'), false);
    assert.equal(modelSupportsTemperature('  GPT-5  '), false, 'matching must ignore case and padding');
});

test('ordinary chat models still get a temperature', () => {
    assert.equal(modelSupportsTemperature('gpt-4o-mini'), true);
    assert.equal(modelSupportsTemperature('llama-3.1-8b'), true);
    assert.equal(modelSupportsTemperature(''), true);
    assert.equal(modelSupportsTemperature(null), true);
});

// --- user-facing error messages --------------------------------------------

test("the backend's detail field is preferred over the transport message", () => {
    const axiosLike = { message: 'Request failed with status code 402', response: { data: { detail: 'Out of minutes.' } } };
    assert.equal(getErrorMessage(axiosLike), 'Out of minutes.');
});

test('a raw OpenAI error envelope is unwrapped to its message', () => {
    const raw = 'API Error: 400 - {"error":{"message":"Unsupported parameter: temperature","type":"invalid_request_error"}}';
    assert.equal(getErrorMessage(raw), 'Unsupported parameter: temperature');
});

test('billing and key failures become advice instead of provider jargon', () => {
    const quota = 'API Error: 429 - {"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}';
    assert.match(getErrorMessage(quota), /run out of credits/);

    const badKey = 'API Error: 401 - {"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}';
    assert.match(getErrorMessage(badKey), /API Key is invalid/);
});

test('an unparseable API error is relabelled rather than shown as-is', () => {
    assert.equal(getErrorMessage('API Error: 500 - Internal Server Error'), 'Server Error 500 - Internal Server Error');
});

test('a tunnel outage tells the user their note is safe', () => {
    assert.match(getErrorMessage('API Error: 503 - upstream down'), /note is safe/);
    assert.match(getErrorMessage('ngrok tunnel limit_exceeded'), /connection limit exceeded/i);
});

test('transport failures are translated into something actionable', () => {
    assert.match(getErrorMessage('Network Error'), /No internet connection/);
    assert.match(getErrorMessage('fetch failed: java.net.UnknownHostException: Unable to resolve host "api.vaultonote.com"'), /No internet connection/);
    assert.match(getErrorMessage('timeout of 30000ms exceeded'), /took too long/);
    assert.match(getErrorMessage({ message: 'Request failed with status code 502', response: { status: 502, data: {} } }), /temporarily unavailable/);
    assert.equal(isNetworkError({ message: 'Network Error' }), true);
    assert.equal(isNetworkError({ message: 'Network Error', response: { status: 500 } }), false);
});

test('an unusable error falls back to the caller-supplied message', () => {
    assert.equal(getErrorMessage(null, 'Could not save'), 'Could not save');
    assert.equal(getErrorMessage({}, 'Could not save'), 'Could not save');
    assert.equal(getErrorMessage({ message: '   ' }, 'Could not save'), 'Could not save');
    assert.equal(getErrorMessage(undefined), 'Something went wrong');
});

test('whisper sound captions on their own line are dropped, brackets inside speech kept', () => {
    const { stripWhisperHallucinations } = require('../.test-build/utils/whisperText');
    assert.strictEqual(stripWhisperHallucinations('Hello team.\n[Birds chirping]\nNext point.'), 'Hello team. Next point.');
    assert.strictEqual(stripWhisperHallucinations('Купить хлеб (белый) и молоко'), 'Купить хлеб (белый) и молоко');
});

test('whisper silence hallucinations are dropped, real speech kept', () => {
    const { stripWhisperHallucinations } = require('../.test-build/utils/whisperText');
    assert.equal(stripWhisperHallucinations('Купить молоко. Продолжение следует...'), 'Купить молоко.');
    assert.equal(stripWhisperHallucinations('Субтитры сделал DimaTorzok'), '');
    assert.equal(stripWhisperHallucinations('Добавил субтитры DimaTorzok'), '');
    assert.equal(stripWhisperHallucinations('Добавил субтитры к видео'), 'Добавил субтитры к видео');
    assert.equal(stripWhisperHallucinations('Call Anna tomorrow. Thanks for watching!'), 'Call Anna tomorrow.');
    assert.equal(stripWhisperHallucinations('[Music]'), '');
    assert.equal(stripWhisperHallucinations('Позвонить стоматологу завтра в десять'), 'Позвонить стоматологу завтра в десять');
});

test('a whisper decoding loop keeps one copy of the repeated phrase', () => {
    const { stripWhisperHallucinations, collapseRepeatedPhrases } = require('../.test-build/utils/whisperText');
    assert.equal(
        stripWhisperHallucinations('Купить хлеб. И потом мы пошли домой. И потом мы пошли домой. И потом мы пошли домой. И потом мы пошли домой.'),
        'Купить хлеб. И потом мы пошли домой.'
    );
    assert.equal(stripWhisperHallucinations('Thank you. Thank you. Thank you. Thank you.'), 'Thank you.');
    assert.equal(collapseRepeatedPhrases('и и и и и и и вот'), 'и вот');
});

test('auto language detection is retried only when it lands outside the user languages', () => {
    const { pickRetryLanguage, toWhisperLanguages } = require('../.test-build/utils/whisperText');
    assert.deepEqual(toWhisperLanguages(['ru-RU', 'en', 'ru', 'nb-NO', null]), ['ru', 'en', 'no']);
    // Russian with English names misread as Ukrainian: one more pass in Russian.
    assert.equal(pickRetryLanguage('uk', ['ru', 'en']), 'ru');
    assert.equal(pickRetryLanguage('uk', ['en', 'ru']), 'ru');
    // Expected languages, English included, are kept as they are.
    assert.equal(pickRetryLanguage('ru', ['ru']), null);
    assert.equal(pickRetryLanguage('en', ['ru']), null);
    // Nothing to compare against, or an English-only phone: keep the result.
    assert.equal(pickRetryLanguage('uk', []), null);
    assert.equal(pickRetryLanguage('de', ['en']), null);
    assert.equal(pickRetryLanguage(undefined, ['ru']), null);
});

test('ordinary repetition in speech is not collapsed', () => {
    const { stripWhisperHallucinations, collapseRepeatedPhrases } = require('../.test-build/utils/whisperText');
    assert.equal(stripWhisperHallucinations('Очень очень очень хорошо получилось'), 'Очень очень очень хорошо получилось');
    assert.equal(stripWhisperHallucinations('Нет, нет. Я сказал нет, нет.'), 'Нет, нет. Я сказал нет, нет.');
    assert.equal(collapseRepeatedPhrases('Line one\nLine two'), 'Line one\nLine two');
});

// --- note card preview --------------------------------------------------------

test('an untitled checklist card lists its items without a boxed bold lead', () => {
    const { layoutCardPreview } = require('../.test-build/utils/cardPreview.js');
    const preview = '☐ Eggs\n☐ Tea\n☑ Milk';
    assert.deepEqual(layoutCardPreview(preview, 'Eggs', false), { mode: 'list', leadLine: '', previewString: preview });
    // A stored title that only repeats the first item is not shown either.
    assert.equal(layoutCardPreview(preview, 'Eggs', true).mode, 'list');
});

test('untitled text leads with its first line; a real title stays', () => {
    const { layoutCardPreview, uncheckedFirst } = require('../.test-build/utils/cardPreview.js');
    assert.deepEqual(layoutCardPreview('Shop\n☐ Eggs\n☐ Tea', 'Shop', false), { mode: 'lead', leadLine: 'Shop', previewString: '☐ Eggs\n☐ Tea' });
    assert.deepEqual(layoutCardPreview('Milk\n☐ Eggs', 'Shop', true), { mode: 'title', leadLine: '', previewString: 'Milk\n☐ Eggs' });
    assert.equal(layoutCardPreview('Call Anna about the plan', 'Call Anna about the', true).mode, 'lead');
    assert.equal(uncheckedFirst('☑ Milk\n☐ Eggs\nText\n☑ A\n☐ B'), '☐ Eggs\n☑ Milk\nText\n☐ B\n☑ A');
});

// --- formatting toolbar -------------------------------------------------------

test('the Aa panel collapses to one row only when little room is left above the keyboard', () => {
    const { shouldUseCompactPanel } = require('../.test-build/utils/toolbarLayout.js');
    assert.equal(shouldUseCompactPanel(800, 380), true, 'tablet landscape with keyboard');
    assert.equal(shouldUseCompactPanel(411, 250), true, 'phone landscape');
    assert.equal(shouldUseCompactPanel(915, 330), false, 'phone portrait');
    assert.equal(shouldUseCompactPanel(1280, 420), false, 'tablet portrait');
    assert.equal(shouldUseCompactPanel(800, 0), false, 'no keyboard (hardware keyboard)');
});
test('provider recovery message works for both saved notes and temporary voice instructions', () => {
    const { getErrorMessage } = require('../.test-build/utils/errorMessage');
    assert.equal(getErrorMessage('transcription_provider_error'), 'Could not transcribe the audio. Please try again.');
});

// --- my words (Whisper prompt) ------------------------------------------------

test('my words: split on commas and lines, trimmed, deduplicated, capped', () => {
    const { normalizeVocabulary, vocabularyPrompt, formatVocabulary, VOCABULARY_MAX_CHARS } = require('../.test-build/utils/whisperText');
    assert.deepEqual(normalizeVocabulary('Vaulto, Кубернетес,  Анна   Ковальчук.'), ['Vaulto', 'Кубернетес', 'Анна Ковальчук']);
    assert.deepEqual(normalizeVocabulary('Vaulto\n\n- Кубернетес;vaulto, ,Ёлка, елка'), ['Vaulto', 'Кубернетес', 'Ёлка']);
    assert.deepEqual(normalizeVocabulary('   '), []);
    assert.deepEqual(normalizeVocabulary(null), []);
    const many = normalizeVocabulary(Array.from({ length: 200 }, (_, i) => `term${i}`).join(', '));
    assert.ok(formatVocabulary(many).length <= VOCABULARY_MAX_CHARS);
    assert.ok(many.length > 10);
    assert.equal(vocabularyPrompt(['Vaulto', 'Анна Ковальчук']), 'Vaulto, Анна Ковальчук.');
    assert.equal(vocabularyPrompt([]), '');
});

test('my words: terms past the limit are reported as dropped, not lost silently', () => {
    const { checkVocabulary, normalizeVocabulary, formatVocabulary, VOCABULARY_MAX_CHARS } = require('../.test-build/utils/whisperText');
    const short = checkVocabulary('Vaulto, Анна Ковальчук, vaulto');
    assert.deepEqual(short.terms, ['Vaulto', 'Анна Ковальчук']);
    assert.deepEqual(short.dropped, []);
    assert.equal(short.length, 'Vaulto, Анна Ковальчук'.length);
    // 8 terms of 48 characters joined with ", " take 398 of 400.
    const base = Array.from({ length: 8 }, (_, i) => `${'x'.repeat(47)}${i}`);
    const raw = [...base, 'Redash', 'Go'].join(', ');
    const check = checkVocabulary(raw);
    assert.equal(formatVocabulary(base).length, 398);
    assert.deepEqual(check.terms, base);
    // "Redash" does not fit; "Go" would, but the list is kept in order, so it goes too and is named.
    assert.deepEqual(check.dropped, ['Redash', 'Go']);
    assert.equal(check.length, raw.length);
    assert.ok(check.length > VOCABULARY_MAX_CHARS);
    assert.deepEqual(normalizeVocabulary(raw), check.terms);
    // Duplicates past the limit are not reported as dropped: they are already in the list.
    assert.deepEqual(checkVocabulary(`${raw}, ${base[0].toUpperCase()}, redash`).dropped, ['Redash', 'Go']);
    // Exactly at the limit: nothing dropped.
    const exact = [...base.slice(0, 7), 'x'.repeat(50)];
    assert.equal(formatVocabulary(exact).length, VOCABULARY_MAX_CHARS);
    assert.deepEqual(checkVocabulary(exact.join(', ')).dropped, []);
});

test('my words: the prompt read back on silence is dropped, real speech with the words kept', () => {
    const { stripPromptEcho } = require('../.test-build/utils/whisperText');
    const terms = ['Vaulto', 'Кубернетес', 'Анна Ковальчук'];
    assert.equal(stripPromptEcho('Vaulto, Кубернетес, Анна Ковальчук.', terms), '');
    assert.equal(stripPromptEcho(' vaulto кубернетес анна ковальчук ', terms), '');
    assert.equal(stripPromptEcho('Кубернетес, Vaulto.', terms), '');
    assert.equal(stripPromptEcho('Позвонить Анне. Vaulto, Кубернетес, Анна Ковальчук.', terms), 'Позвонить Анне.');
    assert.equal(stripPromptEcho('Анна Ковальчук', terms), 'Анна Ковальчук');
    assert.equal(stripPromptEcho('Обновить Vaulto в Кубернетес завтра', terms), 'Обновить Vaulto в Кубернетес завтра');
    assert.equal(stripPromptEcho('Позвонить Анне Ковальчук', terms), 'Позвонить Анне Ковальчук');
    assert.equal(stripPromptEcho('Vaulto.', ['Vaulto']), '');
    assert.equal(stripPromptEcho('Vaulto is great', ['Vaulto']), 'Vaulto is great');
    assert.equal(stripPromptEcho('Hello', []), 'Hello');
    assert.equal(stripPromptEcho('Встреча с C++ командой', ['C++', 'Go']), 'Встреча с C++ командой');
});

const LOCALE_NAMES = ['en', 'ru', 'de', 'es', 'fr', 'pt', 'hi', 'ja', 'zh', 'ar'];
const localeStrings = (key) => LOCALE_NAMES.map((lang) => {
    const tree = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, `../src/i18n/locales/${lang}.json`), 'utf8'));
    return [lang, key.split('.').reduce((node, part) => (node == null ? node : node[part]), tree)];
});
const assertInEveryLocale = (keys) => {
    for (const key of keys) {
        for (const [lang, value] of localeStrings(key)) {
            assert.equal(typeof value, 'string', `${lang}: ${key}`);
            assert.ok(value.trim(), `${lang}: ${key}`);
            if (lang === 'ar') {
                // Laid out right to left only when the first strong letter is Arabic.
                const first = value.replace(/\{\{[^}]*\}\}/g, '').match(/[A-Za-z\u00C0-\u024F\u0600-\u06FF]/);
                assert.match(first[0], /[\u0600-\u06FF]/, `${lang}: ${key}`);
            } else if (lang !== 'en') {
                const en = localeStrings(key)[0][1];
                assert.notEqual(value, en, `${lang}: ${key} is not translated`);
            }
        }
    }
};

test('recovery key: the phone unlock is asked when one is set, a warning otherwise', () => {
    const { recoveryKeyGate, afterDeviceUnlock } = require('../.test-build/utils/recoveryKeyGate.js');
    assert.equal(recoveryKeyGate(1), 'deviceLock'); // PIN / pattern
    assert.equal(recoveryKeyGate(3), 'deviceLock'); // strong biometrics
    assert.equal(recoveryKeyGate(0), 'confirm'); // no screen lock
    assert.equal(recoveryKeyGate(null), 'confirm'); // could not be read
    assert.equal(afterDeviceUnlock({ success: true }), 'show');
    assert.equal(afterDeviceUnlock({ success: false, error: 'user_cancel' }), 'cancel');
    assert.equal(afterDeviceUnlock({ success: false, error: 'authentication_failed' }), 'cancel');
    assert.equal(afterDeviceUnlock({ success: false, error: 'lockout' }), 'cancel');
    assert.equal(afterDeviceUnlock(null), 'cancel');
    // The lock was removed after the level was read: warn instead of a dead end.
    assert.equal(afterDeviceUnlock({ success: false, error: 'passcode_not_set' }), 'confirm');
    assert.equal(afterDeviceUnlock({ success: false, error: 'not_enrolled' }), 'confirm');
});

test('recovery key warning exists in every language', () => {
    assertInEveryLocale(['settings.recovery.confirmTitle', 'settings.recovery.confirmNoLock', 'settings.recovery.confirmShow']);
});

test('the Cloud AI switch replaces the permission reset, in every language', () => {
    assertInEveryLocale(['cloudAI.toggle', 'cloudAI.onDesc', 'cloudAI.onDescCustom', 'cloudAI.offDesc', 'cloudAI.offError', 'cloudAI.offSaved', 'cloudAI.turnOn', 'recordingStatus.note.cloudOff', 'widgets.errorCloudOff']);
    const fs = require('node:fs');
    const path = require('node:path');
    const settings = fs.readFileSync(path.join(__dirname, '../src/screens/SettingsScreen.tsx'), 'utf8');
    assert.ok(settings.includes("t('cloudAI.toggle', 'Cloud AI')"));
    // A custom OpenAI-compatible server is not "Vaulto servers".
    assert.match(settings, /usingOpenAI\s*\? t\('cloudAI\.onDescCustom'/);
    assert.ok(!settings.includes('resetCloudAIConsent'), 'no "Reset cloud AI permission" row');
    // No question about the cloud is left anywhere in the app's texts.
    for (const file of fs.readdirSync(path.join(__dirname, '../src/i18n/locales'))) {
        const locale = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/i18n/locales', file), 'utf8'));
        assert.equal(locale.cloudAIConsent, undefined, file);
        for (const key of ['privateProtectionTitle', 'privateProtectionDesc', 'allowOnce', 'alwaysAllowPrivate']) {
            assert.equal(locale.edit[key], undefined, `${file}: edit.${key}`);
        }
    }
});

test('texts people see name no other company or model: it is Vaulto AI', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const ts = require('typescript');
    const NAMES = /open\s?ai|anthropic|claude|\bgpt|whisper|विस्पर|qwen/i;
    // Your own server and key: there the other company is the person's own choice.
    const OWN_SERVER = /custom/i;
    const src = path.join(__dirname, '../src');
    const named = [];
    const look = (place, key, text) => { if (NAMES.test(text) && !OWN_SERVER.test(key)) named.push(`${place} ${key}: ${text}`); };

    const walk = (place, texts, prefix = '') => {
        for (const [key, value] of Object.entries(texts)) {
            if (typeof value === 'string') look(place, prefix + key, value);
            else walk(place, value, `${prefix}${key}.`);
        }
    };
    for (const file of fs.readdirSync(path.join(src, 'i18n/locales'))) {
        walk(file, JSON.parse(fs.readFileSync(path.join(src, 'i18n/locales', file), 'utf8')));
    }

    // The fallback texts in the code: t('key', 'text') and { defaultValue: 'text' }.
    for (const file of fs.readdirSync(src, { recursive: true }).filter((name) => /\.tsx?$/.test(name))) {
        const code = fs.readFileSync(path.join(src, file), 'utf8');
        if (!NAMES.test(code)) continue;
        const visit = (node) => {
            if (ts.isCallExpression(node) && /(^|\.)(t|translate)$/.test(node.expression.getText())) {
                const [key, ...rest] = node.arguments.map((argument) => argument.getText());
                for (const text of rest) look(file, key, text.replace(/\$\{[^}]*\}|\b\w*(?:model|status)\w*\.[\w.]+/gi, ''));
            }
            ts.forEachChild(node, visit);
        };
        visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    }
    assert.deepEqual(named, []);
});

test('voice card length comes from stored metadata, the recording row filling in', () => {
    const { pickVoiceDuration, formatVoiceDuration } = require('../.test-build/utils/voiceDuration.js');
    assert.equal(pickVoiceDuration({ noteDuration: 18 }), 18);
    assert.equal(pickVoiceDuration({ noteDuration: 0, embeddedDuration: 7 }), 7);
    // Stored as 0 / null (synced or older notes): the recording row has it.
    const recordings = [
        { file_path: 'file:///data/rec-b.m4a', duration: 42, created_at: '2026-12-18T10:05:00Z' },
        { file_path: 'file:///data/rec-a.m4a', duration: 11, created_at: '2026-12-18T10:00:00Z' },
    ];
    assert.equal(pickVoiceDuration({ noteDuration: 0, audioPath: '/cache/rec-b.m4a', recordings }), 42);
    assert.equal(pickVoiceDuration({ noteDuration: null, audioPath: null, recordings }), 11);
    assert.equal(pickVoiceDuration({ recordings: [{ file_path: 'x.m4a', duration: 0 }] }), 0);
    assert.equal(pickVoiceDuration({ noteDuration: Number.NaN, recordings: null }), 0);
    assert.equal(formatVoiceDuration(0), '');
    assert.equal(formatVoiceDuration(0.2), '');
    assert.equal(formatVoiceDuration(11), '0:11');
    assert.equal(formatVoiceDuration(750.4), '12:30');
});
