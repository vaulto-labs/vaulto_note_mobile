// The editor page's WebView dies (Android kills its renderer under load) or
// never gets ready: when a new page is mounted, how often, and what it shows.
const assert = require('node:assert/strict');
const test = require('node:test');

const {
    MAX_AUTOMATIC_REMOUNTS,
    STABLE_PAGE_MS,
    contentForNewPage,
    editorReadyTimeout,
    editorRecoveryAction,
} = require('../.test-build/editor/utils/editorRecovery');

const NOW = 1_000_000;

test('a dead renderer gets a new page on its own, twice, then "Reload editor" is offered', () => {
    let state = { automaticRemounts: 0, readyAt: null };
    const actions = [];
    for (let i = 0; i < MAX_AUTOMATIC_REMOUNTS + 2; i++) {
        const decision = editorRecoveryAction(state, 'processGone', NOW + i * 1000);
        actions.push(decision.action);
        state = { automaticRemounts: decision.automaticRemounts, readyAt: null };
    }
    assert.equal(MAX_AUTOMATIC_REMOUNTS, 2);
    assert.deepEqual(actions, ['remount', 'remount', 'offerReload', 'offerReload']);
});

test('a page that never gets ready is replaced the same way, with longer waits for later pages', () => {
    assert.equal(editorReadyTimeout(0), 15_000);
    assert.equal(editorReadyTimeout(1), 25_000);
    assert.equal(editorReadyTimeout(7), 25_000);
    assert.ok(editorReadyTimeout(0) > 5_000, 'a slow first load on a busy phone is not cut short');
    assert.deepEqual(editorRecoveryAction({ automaticRemounts: 0, readyAt: null }, 'readyTimeout', NOW), { action: 'remount', automaticRemounts: 1 });
    assert.deepEqual(editorRecoveryAction({ automaticRemounts: 2, readyAt: null }, 'readyTimeout', NOW), { action: 'offerReload', automaticRemounts: 2 });
});

test('a page that worked for a while starts the count again; a crash loop does not', () => {
    // Ready and up for over a minute, then killed: a fresh start, not a loop.
    assert.deepEqual(
        editorRecoveryAction({ automaticRemounts: 2, readyAt: NOW - STABLE_PAGE_MS }, 'processGone', NOW),
        { action: 'remount', automaticRemounts: 1 },
    );
    // Ready, then killed seconds later, again and again: the count holds.
    assert.deepEqual(
        editorRecoveryAction({ automaticRemounts: 2, readyAt: NOW - 5_000 }, 'processGone', NOW),
        { action: 'offerReload', automaticRemounts: 2 },
    );
    // A watchdog is about a page that is not ready: readyAt says nothing then.
    assert.deepEqual(
        editorRecoveryAction({ automaticRemounts: 2, readyAt: NOW - STABLE_PAGE_MS * 2 }, 'readyTimeout', NOW),
        { action: 'offerReload', automaticRemounts: 2 },
    );
});

test('the new page gets the newest text the old one held, typed input included', () => {
    // The page pushed its own copy after the last keys; the debounced report lagged.
    assert.equal(contentForNewPage({ primerHolds: false, unconfirmedHandover: null, snapshot: '<p>typed just now</p>', latest: '<p>typed</p>' }), '<p>typed just now</p>');
    // No push since the last load (a transcript that never reached the page): the loaded text.
    assert.equal(contentForNewPage({ primerHolds: false, unconfirmedHandover: null, snapshot: null, latest: '<p>And so, my fellow Americans</p>' }), '<p>And so, my fellow Americans</p>');
});

test('a new note: the primer hands its own text over to the new page, never twice', () => {
    // Still typing in the primer: it hands over itself once the new page is ready.
    assert.equal(contentForNewPage({ primerHolds: true, unconfirmedHandover: null, snapshot: null, latest: '<p>hello</p>' }), null);
    // Handed to the page that died before it showed it: that text goes in.
    assert.equal(contentForNewPage({ primerHolds: false, unconfirmedHandover: '<p>hello world</p>', snapshot: '<p></p>', latest: '<p>hello</p>' }), '<p>hello world</p>');
});

test('a page that loaded but is slow to start its editor gets up to 45 s before it is replaced', () => {
    const { editorReadyExtension, LOADED_PAGE_READY_MS } = require('../.test-build/editor/utils/editorRecovery');
    assert.equal(LOADED_PAGE_READY_MS, 45_000);
    // The document never loaded (the renderer did not attach): replaced at once.
    assert.equal(editorReadyExtension(false, 15_000), 0);
    // Loaded: waits for the rest of the 45 s, then no longer.
    assert.equal(editorReadyExtension(true, 15_000), 30_000);
    assert.equal(editorReadyExtension(true, 25_000), 20_000);
    assert.equal(editorReadyExtension(true, 45_000), 0);
    assert.equal(editorReadyExtension(true, 60_000), 0);
});
