// Host tests, NOT Android: how the trash is read. Hundreds of deleted notes are
// decrypted in native batches, and what the batch leaves out goes the old way.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createDecipheriv } = require('node:crypto');
const { phone, USER } = require('./localWritesApp.cjs');

/** What VaultoTextCrypto does on Android: null for a text it cannot open or that has a NUL. */
const nativeDecrypt = (calls) => async (key, texts) => {
    calls.push(texts.length);
    return texts.map((text) => {
        const [, nonce, sealed] = text.split('.');
        const data = Buffer.from(sealed, 'hex');
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(nonce, 'hex'));
        decipher.setAuthTag(data.subarray(-16));
        try {
            const plain = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString();
            return plain.includes('\u0000') ? null : plain;
        } catch { return null; }
    });
};

test('the trash is read in one batch, in order, without the damaged entry', async () => {
    const p = phone();
    try {
        for (let i = 0; i < 30; i++) {
            await p.db.saveTrashEntry(USER, {
                id: `t${i}`, title: `Title ${i}`, content: `text ${i}`, recordings: [], improvements: [],
                deleted_at: new Date(Date.now() - i * 60000).toISOString(),
            });
        }
        const plain = await p.db.getTrashEntries(USER);
        assert.deepEqual(plain.map((entry) => entry.id), Array.from({ length: 30 }, (_, i) => `t${i}`));

        const calls = [];
        p.load('src/crypto/encryption.ts').setNativeTextDecrypt(nativeDecrypt(calls));
        assert.deepEqual(await p.db.getTrashEntries(USER), plain, 'the same as one by one');
        assert.ok(calls.includes(30), `all at once: ${calls}`);

        const { payload } = p.row("SELECT payload FROM trash WHERE id = 't3'");
        const damaged = payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0');
        p.change("UPDATE trash SET payload = ? WHERE id = 't3'", damaged);
        const left = await p.db.getTrashEntries(USER);
        assert.equal(left.length, 29);
        assert.ok(!left.some((entry) => entry.id === 't3'));
    } finally { p.close(); }
});
