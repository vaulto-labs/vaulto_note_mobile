// Repeated reads of the notes after a launch: the decrypted-text cache, the
// "nothing changed, keep the list" check and the reuse of unchanged notes.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const build = path.join(__dirname, '..', '.test-build', 'fastStartReads');
const load = (name) => require(path.join(build, `${name}.js`));

const NONCE = 'a'.repeat(24);
const text = (body, prefix = 'v3m.', nonce = NONCE) => `${prefix}${nonce}.${body}${'f'.repeat(32)}`;

test('cache keys: nonce, tag and length of the known formats only', () => {
    const { readCacheKeyOf } = load('crypto/readTextCache');
    assert.equal(readCacheKeyOf(''), null);
    assert.equal(readCacheKeyOf('plain legacy text'), null);
    assert.equal(readCacheKeyOf('v3m.short'), null);
    assert.equal(readCacheKeyOf(`v3m.${NONCE}.abcd`), null, 'shorter than a tag');
    const a = readCacheKeyOf(text('00'));
    const b = readCacheKeyOf(text('01'.repeat(2)));
    assert.ok(a && b && a !== b, 'different lengths, different keys');
    assert.notEqual(readCacheKeyOf(text('00', 'v3m.', 'b'.repeat(24))), a, 'another nonce');
    assert.notEqual(readCacheKeyOf(text('00', 'v3d.')), a, 'another format');
    for (const prefix of ['v3m.', 'v3d.', 'v3.', 'v2m.', 'v2d.', 'v2.']) {
        assert.ok(readCacheKeyOf(text('00', prefix, 'c'.repeat(48))), prefix);
    }
});

test('a known text is answered without decrypting; locked is never kept', async () => {
    const { ReadTextCache, cachedDecrypt } = load('crypto/readTextCache');
    const cache = new ReadTextCache();
    const key = {};
    cache.useScope({ owner: 'u1', masterKey: key, mode: 'e2ee' });
    let calls = 0;
    const decrypt = async (t) => { calls++; return `plain:${t.length}`; };
    const t1 = text('0011');
    assert.equal(await cachedDecrypt(cache, t1, decrypt), `plain:${t1.length}`);
    assert.equal(await cachedDecrypt(cache, t1, decrypt), `plain:${t1.length}`);
    assert.equal(calls, 1);

    // Plaintext (legacy) is never kept: decrypt() decides every time.
    await cachedDecrypt(cache, 'legacy', decrypt);
    await cachedDecrypt(cache, 'legacy', decrypt);
    assert.equal(calls, 3);

    const locked = text('22');
    let lockedCalls = 0;
    const lockedDecrypt = async () => { lockedCalls++; throw new Error('E2EE locked'); };
    await assert.rejects(cachedDecrypt(cache, locked, lockedDecrypt), /E2EE locked/);
    await assert.rejects(cachedDecrypt(cache, locked, lockedDecrypt), /E2EE locked/);
    assert.equal(lockedCalls, 2, 'locked is tried again');

    const damaged = text('33');
    let damagedCalls = 0;
    const failing = async () => { damagedCalls++; throw new Error('aes/gcm: invalid ghash tag'); };
    await assert.rejects(cachedDecrypt(cache, damaged, failing), /ghash/);
    await assert.rejects(cachedDecrypt(cache, damaged, failing), /ghash/);
    assert.equal(damagedCalls, 1, 'a damaged text is not tried on every read');
});

test('another owner, key (or none) or mode forgets everything', async () => {
    const { ReadTextCache, cachedDecrypt } = load('crypto/readTextCache');
    const cache = new ReadTextCache();
    const keyA = {};
    const t1 = text('44');
    let calls = 0;
    const decrypt = async () => { calls++; return 'secret'; };
    const scopes = [
        { owner: 'u1', masterKey: keyA, mode: 'e2ee' },
        { owner: 'u1', masterKey: null, mode: 'e2ee' },
        { owner: 'u1', masterKey: keyA, mode: 'e2ee' },
        { owner: 'u2', masterKey: keyA, mode: 'e2ee' },
        { owner: 'u2', masterKey: keyA, mode: 'local' },
    ];
    for (const scope of scopes) {
        cache.useScope(scope);
        await cachedDecrypt(cache, t1, decrypt);
        await cachedDecrypt(cache, t1, decrypt);
    }
    assert.equal(calls, scopes.length);
});

test('an answer worked out under an older scope is not kept', async () => {
    const { ReadTextCache, cachedDecrypt } = load('crypto/readTextCache');
    const cache = new ReadTextCache();
    const key = {};
    cache.useScope({ owner: 'u1', masterKey: key, mode: 'e2ee' });
    const t1 = text('55');
    let release;
    const slow = () => new Promise((resolve) => { release = () => resolve('secret'); });
    const pending = cachedDecrypt(cache, t1, slow);
    // The key goes away (lock, sign-out) while the text is being decrypted.
    cache.useScope({ owner: 'u1', masterKey: null, mode: 'e2ee' });
    release();
    assert.equal(await pending, 'secret');
    assert.equal(cache.lookup(t1), undefined);
});

test('the cache starts over past its size limits', () => {
    const { ReadTextCache, READ_CACHE_MAX_CHARS } = load('crypto/readTextCache');
    const cache = new ReadTextCache();
    cache.useScope({ owner: 'u1', masterKey: null, mode: 'local' });
    cache.remember(text('66'), 'x'.repeat(READ_CACHE_MAX_CHARS - 1));
    assert.equal(cache.size, 1);
    cache.remember(text('6677'), 'yy');
    assert.equal(cache.size, 1);
    assert.equal(cache.lookup(text('66')), undefined);
    assert.deepEqual(cache.lookup(text('6677')), { plain: 'yy' });
});

test('the list keeps its read only when nothing that decides it changed', () => {
    const { canReuseLocalRead } = load('utils/localReadReuse');
    const key = {};
    const base = { owner: 'u1', stamp: '1:10:3', key, mode: 'e2ee' };
    assert.equal(canReuseLocalRead(null, base), false, 'no read yet');
    assert.equal(canReuseLocalRead(base, { ...base }), true);
    assert.equal(canReuseLocalRead(base, { ...base, stamp: '1:11:3' }), false, 'a row written');
    assert.equal(canReuseLocalRead(base, { ...base, stamp: '2:10:3' }), false, 'reopened database');
    assert.equal(canReuseLocalRead(base, { ...base, stamp: null }), false, 'stamp unknown');
    assert.equal(canReuseLocalRead({ ...base, stamp: null }, { ...base, stamp: null }), false);
    assert.equal(canReuseLocalRead(base, { ...base, owner: 'u2' }), false, 'another account');
    assert.equal(canReuseLocalRead(base, { ...base, key: {} }), false, 'another key');
    assert.equal(canReuseLocalRead(base, { ...base, key: null }), false, 'key gone');
    assert.equal(canReuseLocalRead(base, { ...base, mode: 'local' }), false, 'mode changed');
});

test('unchanged notes keep their objects, changed ones are new', () => {
    const { reuseUnchangedNotes, sameNoteData } = load('utils/stableNotes');
    const note = (id, extra = {}) => ({
        id, title: `t${id}`, content: `c${id}`, is_pinned: false,
        improvements: [{ id: `${id}-v`, content: 'v', is_active: true }],
        voice_files: [],
        ...extra,
    });
    const previous = [note('a'), note('b'), note('c')];
    const next = [note('a'), note('b', { content: 'edited' }), note('c', { improvements: [{ id: 'c-v', content: 'v2', is_active: true }] }), note('d')];
    const out = reuseUnchangedNotes(previous, next);
    assert.equal(out[0], previous[0]);
    assert.equal(out[1], next[1]);
    assert.equal(out[2], next[2], 'a changed version');
    assert.equal(out[3], next[3]);
    assert.equal(reuseUnchangedNotes([], next), next);

    assert.equal(sameNoteData(note('a'), note('a', { extra: undefined })), false, 'a field more');
    assert.equal(sameNoteData(note('a', { voice_files: [{ id: 'r', transcription: 'x' }] }), note('a', { voice_files: [{ id: 'r', transcription: 'y' }] })), false);
    assert.equal(sameNoteData(note('a', { meta: { x: 1 } }), note('a', { meta: { x: 1 } })), false, 'deeper objects count as changed');
    assert.equal(sameNoteData(note('a', { is_pinned: true }), note('a')), false);
});
