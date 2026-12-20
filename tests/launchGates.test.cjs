const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const build = path.join(__dirname, '..', '.test-build', 'launchGates');
const fresh = (name) => {
    const file = path.join(build, `${name}.js`);
    delete require.cache[require.resolve(file)];
    return require(file);
};

test('launch work waits for the first screen, then runs once after its delay', async () => {
    const fs = fresh('firstScreen');
    const ran = [];
    fs.afterFirstScreen(() => ran.push('a'), 0);
    const cancel = fs.afterFirstScreen(() => ran.push('cancelled'), 0);
    cancel();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ran, []);
    fs.markFirstScreenReady();
    fs.markFirstScreenReady();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ran, ['a']);
    // Asked after the screen is up: runs at once (after its delay).
    fs.afterFirstScreen(() => ran.push('late'), 0);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ran, ['a', 'late']);
    assert.equal(fs.isFirstScreenReady(), true);
});

test('the splash hears about the layout reported before or after it listens', () => {
    const fs = fresh('firstScreen');
    let early = 0;
    const off = fs.onFirstScreenLaidOut(() => { early += 1; });
    fs.reportFirstScreenLaidOut();
    fs.reportFirstScreenLaidOut();
    off();
    assert.equal(early, 1);
    let late = 0;
    fs.onFirstScreenLaidOut(() => { late += 1; });
    assert.equal(late, 1);
});

test('the first read of notes waits for the account key, not another account', async () => {
    const gate = fresh('launchKeyGate');
    gate.resetLaunchKey('u1');
    let done = false;
    const waiting = gate.waitForLaunchKey('u1', 1000).then(() => { done = true; });
    gate.settleLaunchKey('u2');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(done, false);
    gate.settleLaunchKey('u1');
    await waiting;
    assert.equal(done, true);
    // Already settled: no wait.
    const t0 = Date.now();
    await gate.waitForLaunchKey('u1', 1000);
    assert.ok(Date.now() - t0 < 50);
    // Loading again for the same account: waits until settled or the limit.
    gate.resetLaunchKey('u1');
    assert.equal(gate.isLaunchKeySettled('u1'), false);
    const t1 = Date.now();
    await gate.waitForLaunchKey('u1', 40);
    assert.ok(Date.now() - t1 >= 35);
});
