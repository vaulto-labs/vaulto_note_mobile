const test = require('node:test');
const assert = require('node:assert/strict');
const {
    languageCode,
    speakerLanguages,
    rememberHeard,
    pickLiveLanguage,
    canTrustLiveText,
    languageFromText,
    misheardLanguage,
    retryLanguage,
    knownLanguages,
    heardLanguageOf,
    OTHER_LANGUAGE,
    HEARD_HISTORY_SIZE,
} = require('../.test-build/speechLanguage/speechLanguage');

test('language codes: tags, underscores, Whisper names and aliases', () => {
    assert.equal(languageCode('ru-RU'), 'ru');
    assert.equal(languageCode('en_US'), 'en');
    assert.equal(languageCode('Russian'), 'ru');
    assert.equal(languageCode('cmn-Hans-CN'), 'zh');
    assert.equal(languageCode(''), '');
    assert.equal(languageCode(undefined), '');
    assert.deepEqual(speakerLanguages(['ru-RU', 'en-US', 'ru-BY']), ['ru', 'en']);
});

test('live language: settings first, then the last confirmed, then the phone', () => {
    assert.equal(pickLiveLanguage('de', ['ru-RU'], ['ru']), 'de');
    assert.equal(pickLiveLanguage('auto', ['en-US'], ['ru', 'ru']), 'ru');
    assert.equal(pickLiveLanguage('auto', ['en-US'], ['ru', OTHER_LANGUAGE]), 'ru');
    assert.equal(pickLiveLanguage('auto', ['en-US', 'ru-RU'], []), 'en');
    assert.equal(pickLiveLanguage('auto', [], []), 'auto');
});

test('history keeps the last few confirmations', () => {
    let history = [];
    for (let i = 0; i < HEARD_HISTORY_SIZE + 2; i++) history = rememberHeard(history, i % 2 ? 'ru' : 'en-US');
    assert.equal(history.length, HEARD_HISTORY_SIZE);
    assert.equal(history.at(-1), 'en');
    assert.equal(rememberHeard([], '').at(-1), OTHER_LANGUAGE);
});

test('trust: a chosen language is always trusted', () => {
    assert.equal(canTrustLiveText({ setting: 'ru', liveLanguage: 'ru', history: [] }), true);
});

test('trust: a new user waits for Whisper until the language is confirmed three times', () => {
    const base = { setting: 'auto', liveLanguage: 'ru' };
    assert.equal(canTrustLiveText({ ...base, history: [] }), false);
    assert.equal(canTrustLiveText({ ...base, history: ['ru', 'ru'] }), false);
    assert.equal(canTrustLiveText({ ...base, history: ['ru', 'ru', 'ru'] }), true);
});

test('trust: someone switching languages keeps Whisper', () => {
    const base = { setting: 'auto', liveLanguage: 'ru' };
    assert.equal(canTrustLiveText({ ...base, history: ['ru', 'ru', 'en', 'ru', 'ru'] }), false);
    assert.equal(canTrustLiveText({ ...base, history: ['ru', 'ru', OTHER_LANGUAGE] }), false);
    assert.equal(canTrustLiveText({ ...base, liveLanguage: 'en', history: ['ru', 'ru', 'ru'] }), false);
});

test('trust: the recognizer’s own confident detection (Android 14+)', () => {
    const base = { setting: 'auto', liveLanguage: 'en-US', history: [] };
    assert.equal(canTrustLiveText({ ...base, detected: { language: 'en-US', confidence: 0.8 } }), true);
    assert.equal(canTrustLiveText({ ...base, detected: { language: 'en-US', confidence: 0.5 } }), false);
    assert.equal(canTrustLiveText({ ...base, detected: { language: 'ru-RU', confidence: 1 } }), false);
});

test('trust: no live language, no trust', () => {
    assert.equal(canTrustLiveText({ setting: 'auto', liveLanguage: 'auto', history: ['ru', 'ru', 'ru'] }), false);
    assert.equal(canTrustLiveText({ setting: 'auto', liveLanguage: '', history: ['ru', 'ru', 'ru'] }), false);
});

test('language from text: script plus the person’s languages', () => {
    assert.equal(languageFromText('Завтра позвонить Андрею', ['en-US']), 'ru');
    assert.equal(languageFromText('Завтра подзвонити Андрію', ['en-US', 'uk-UA']), 'uk');
    assert.equal(languageFromText('Call Andrew tomorrow', ['ru-RU']), 'en');
    assert.equal(languageFromText('Morgen Andreas anrufen', ['ru-RU', 'de-DE']), 'de');
    assert.equal(languageFromText('明日アンドリューに電話する', []), 'ja');
    assert.equal(languageFromText('明天给安德鲁打电话', ['en-US']), 'zh');
    assert.equal(languageFromText('123 !!', ['ru-RU']), '');
    assert.equal(languageFromText('ок', ['ru-RU']), '');
    // Evenly mixed scripts say nothing.
    assert.equal(languageFromText('deadline дедлайн', ['ru-RU']), '');
});

test('heard language: Whisper’s own report wins over the script', () => {
    assert.equal(heardLanguageOf('Привет всем', 'uk', ['ru-RU']), 'uk');
    assert.equal(heardLanguageOf('Привет всем', 'russian', []), 'ru');
    assert.equal(heardLanguageOf('Привет всем', undefined, ['en-US']), 'ru');
});

test('mishearing: Russian written out as Polish or Czech is caught, real text is not', () => {
    const known = ['ru', 'en'];
    assert.equal(misheardLanguage('Kupiłem kurczaka i zadzwoniłem do Andrzeja, żeby wysłać umowę', known), 'pl');
    assert.equal(misheardLanguage('Zítra musím zavolat Ondřejovi a poslat mu smlouvu před polednem', known), 'cs');
    assert.equal(misheardLanguage('Завтра нужно позвонить Андрею', known), '');
    assert.equal(misheardLanguage('Tomorrow I need to call Andrew', known), '');
    // A borrowed word or two is not a language.
    assert.equal(misheardLanguage('A naïve café in Zürich', known), '');
    assert.equal(misheardLanguage('明日アンドリューに電話する', known), 'ja');
    // A Czech speaker writing Czech is fine.
    assert.equal(misheardLanguage('Zítra musím zavolat Ondřejovi a poslat mu smlouvu', ['cs', 'en']), '');
    // Nothing known: nothing to judge by.
    assert.equal(misheardLanguage('Kupiłem kurczaka żeby źle', []), '');
});

test('a foreign name in a long recording is not a mishearing; a long text in another language still is', () => {
    const french = 'Nous avons parlé du projet avec toute l’équipe et décidé de continuer la semaine prochaine. '.repeat(40);
    assert.equal(misheardLanguage(`${french} Monsieur Müller a répondu à Madame Müller.`, ['fr']), '');
    assert.equal(misheardLanguage(`${french} Dvořák, Kovář et Malmö, Åre.`, ['fr', 'en']), '');
    const german = 'Wir müssen morgen früh die Verträge prüfen und später mit den Kollegen über die Lösung sprechen. '.repeat(40);
    assert.equal(misheardLanguage(german, ['fr']), 'de');
    const polish = 'Kupiłem kurczaka i zadzwoniłem do Andrzeja, żeby wysłać umowę jeszcze przed południem. '.repeat(40);
    assert.equal(misheardLanguage(polish, ['ru', 'en']), 'pl');
});

test('retry language: a Slavic mishearing goes back to the person’s Slavic language', () => {
    assert.equal(retryLanguage('pl', ['en', 'ru'], ['en', 'en']), 'ru');
    assert.equal(retryLanguage('cs', ['en', 'uk'], ['uk']), 'uk');
    assert.equal(retryLanguage('ja', ['en', 'ru'], ['ru', 'en']), 'en');
    assert.equal(retryLanguage('ja', ['de'], []), 'de');
});

test('known languages: the phone’s plus those heard twice', () => {
    assert.deepEqual(knownLanguages(['en-US'], ['ru', 'cs', 'ru']), ['en', 'ru']);
    assert.deepEqual(knownLanguages(['en-US', 'ru-RU'], ['?', '?']), ['en', 'ru']);
});
