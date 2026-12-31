/**
 * When the words heard while recording become the note's text (src/utils/liveWords.ts).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { useOfLiveWords } = require('../.test-build/liveWords/liveWords');

const use = (over = {}) => useOfLiveWords({
    heard: 'купить молоко и хлеб', durationSeconds: 5, transcribed: false, yielded: false, comesByItself: false, ...over,
});

test('without a transcript the words heard go in at once: offline, out of minutes, no model', () => {
    assert.equal(use(), 'use');
    assert.equal(use({ comesByItself: true }), 'use');
});

test('a proper answer wins, also an empty one; nothing heard changes nothing', () => {
    assert.equal(use({ transcribed: true }), 'no');
    assert.equal(use({ heard: '  ' }), 'no');
    assert.equal(use({ yielded: true }), 'no');
});

test('half of a long recording waits for the whole text, or says that it is not all', () => {
    assert.equal(use({ durationSeconds: 60, comesByItself: true }), 'no');
    assert.equal(use({ durationSeconds: 60 }), 'usePartial');
    assert.equal(use({ durationSeconds: 60, heard: Array(80).fill('слово').join(' ') }), 'use');
    assert.equal(use({ durationSeconds: 30, heard: '今天我和妈妈去了超市买了牛奶和面包然后回家做饭看电视' }), 'use', 'no spaces in Chinese');
});
