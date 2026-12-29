const test = require('node:test');
const assert = require('node:assert/strict');
const { downloadInParts, isTooSlowForOneRequest, PART_BYTES, PART_RETRY_DELAYS_MS } = require('../.test-build/offlineChoice/downloadParts.js');

const disk = (start = 0) => {
    const state = { size: start, side: 0, ranges: [], waits: [], cancelled: false, fail: () => null };
    state.io = {
        size: async () => state.size,
        fetchPart: async (from, to) => {
            state.ranges.push([from, to]);
            const error = state.fail(state.ranges.length);
            if (error) throw error;
            state.side = to - from + 1;
            return state.side;
        },
        appendPart: async () => { state.size += state.side; state.side = 0; },
        wait: async (ms) => { state.waits.push(ms); },
        isCancelled: () => state.cancelled,
    };
    return state;
};
const TOTAL = PART_BYTES * 2 + 10;

test('the file arrives in parts without gaps or overlaps', async () => {
    const d = disk();
    const seen = [];
    assert.equal(await downloadInParts(TOTAL, d.io, (n) => seen.push(n)), true);
    assert.deepEqual(d.ranges, [[0, PART_BYTES - 1], [PART_BYTES, 2 * PART_BYTES - 1], [2 * PART_BYTES, TOTAL - 1]]);
    assert.equal(d.size, TOTAL);
    assert.equal(seen.at(-1), TOTAL);
});

test('a later try goes on from what is on disk', async () => {
    const d = disk(PART_BYTES + 5);
    assert.equal(await downloadInParts(TOTAL, d.io), true);
    assert.equal(d.ranges[0][0], PART_BYTES + 5);
    assert.equal(d.size, TOTAL);
});

test('an expired link (403) or a lost connection repeats only that part', async () => {
    const d = disk();
    d.fail = (n) => (n === 2 ? new Error('HTTP 403') : null);
    assert.equal(await downloadInParts(TOTAL, d.io), true);
    assert.deepEqual(d.ranges[1], d.ranges[2]);
    assert.deepEqual(d.waits, [PART_RETRY_DELAYS_MS[0]]);
    assert.equal(d.size, TOTAL);
});

test('no network: it stops after the pauses and keeps what arrived', async () => {
    const d = disk();
    d.fail = (n) => (n > 1 ? new Error('offline') : null);
    await assert.rejects(downloadInParts(TOTAL, d.io), /offline/);
    assert.deepEqual(d.waits, PART_RETRY_DELAYS_MS);
    assert.equal(d.size, PART_BYTES);
});

test('a short part is never appended; cancel stops without an error', async () => {
    const short = disk();
    const fetchPart = short.io.fetchPart;
    short.io.fetchPart = async (...a) => (await fetchPart(...a)) - 1;
    await assert.rejects(downloadInParts(TOTAL, short.io), /incomplete/);
    assert.equal(short.size, 0);
    const d = disk();
    d.fail = () => { d.cancelled = true; return new Error('cancelled'); };
    assert.equal(await downloadInParts(TOTAL, d.io), false);
    assert.deepEqual(d.waits, []);
});

test('one request is given up only when the hour would not be enough', () => {
    const total = 2_740_937_888;
    assert.equal(isTooSlowForOneRequest(10_000, 0, total), false);
    assert.equal(isTooSlowForOneRequest(30_000, 150_000_000, total), false);
    assert.equal(isTooSlowForOneRequest(30_000, 10_000_000, total), true);
    assert.equal(isTooSlowForOneRequest(30_000, 0, total), true);
});
