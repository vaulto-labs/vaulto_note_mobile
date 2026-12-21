// Long JS work (a recording's encrypted copy, a sync) takes turns for the event
// loop with a 0 ms timer. Android stops React Native's timers in the
// background: such a turn must not be waited for there (report 2026-12-21
// rel127, A: a shared recording's note and notification waited >3 min).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBreath, setBreath, breathe } = require('../.test-build/keepAlive/eventLoopBreath.js');

const fakeApp = (active = true) => {
    const timers = [];
    const listeners = new Set();
    const app = {
        active,
        timers,
        listeners,
        breath: createBreath({
            isActive: () => app.active,
            onLeave: (onLeave) => {
                listeners.add(onLeave);
                return () => listeners.delete(onLeave);
            },
            // Timers never fire on their own here: as in the background on Android.
            schedule: (run) => { timers.push(run); },
        }),
        leave: () => { app.active = false; [...listeners].forEach((onLeave) => onLeave()); },
    };
    return app;
};

const settledWithin = async (promise) => {
    let done = false;
    promise.then(() => { done = true; });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    return done;
};

test('in the foreground a turn waits for the timer', async () => {
    const app = fakeApp(true);
    const turn = app.breath();
    assert.equal(app.timers.length, 1);
    assert.equal(await settledWithin(turn), false);
    app.timers[0]();
    assert.equal(await settledWithin(turn), true);
    assert.equal(app.listeners.size, 0, 'no listener is left behind');
});

test('in the background no timer is waited for', async () => {
    const app = fakeApp(false);
    assert.equal(await settledWithin(app.breath()), true);
    assert.equal(app.timers.length, 0);
});

test('a turn waited for when the app leaves ends then, once', async () => {
    const app = fakeApp(true);
    const first = app.breath();
    const second = app.breath();
    app.leave();
    assert.equal(await settledWithin(first), true);
    assert.equal(await settledWithin(second), true);
    assert.equal(app.listeners.size, 0);
    // The timer that comes later (the app is back) changes nothing.
    app.timers.forEach((run) => run());
    assert.equal(await settledWithin(app.breath()), true);
});

test('long work goes on in the background without a turn', async () => {
    const app = fakeApp(true);
    let slices = 0;
    const work = (async () => {
        for (let i = 0; i < 4; i += 1) {
            slices += 1;
            await app.breath();
        }
    })();
    await Promise.resolve();
    assert.equal(slices, 1);
    app.leave();
    assert.equal(await settledWithin(work), true);
    assert.equal(slices, 4);
});

test('breathe() uses the breath set at start-up; null puts back the timer', async () => {
    let calls = 0;
    setBreath(() => { calls += 1; return Promise.resolve(); });
    await breathe();
    assert.equal(calls, 1);
    setBreath(null);
    await breathe();
    assert.equal(calls, 1);
});
