/**
 * "Every failure ends in a clear sentence and a next step" (UX review, 20 Nov 2026):
 * server text never reaches the user, an expired access token is renewed and the
 * request sent once more, a known AI limit is answered without a request, an
 * unlock always reports what it achieved, dates follow the app language.
 *
 * Build first: see "test:errors" in package.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const build = '../.test-build/errorPaths';
const { getErrorMessage, describeServerStatus, isWrongSecretError } = require(`${build}/errorMessage.js`);
const { setErrorMessageTranslator } = require(`${build}/errorMessage.js`);
const { createSessionFetch } = require(`${build}/sessionRetry.js`);
const { SessionExpiredError, isSessionExpiredError, isServerUnreachableError, isAccountRequiredError, isAccountRequiredAnswer, isAccountRequiredResponse } = require(`${build}/sessionErrors.js`);
const { accessTokenExpiresAt, expiresWithin, createFreshTokenGetter } = require(`${build}/tokenExpiry.js`);
const { createGuestRenewal, GUEST_RENEWAL_RETRY_AFTER_MS } = require(`${build}/guestRenewal.js`);
const limit = require(`${build}/aiLimitState.js`);
const { isUsageLimitError } = require(`${build}/usageLimitError.js`);
const { formatAppDate, formatAppDateTime } = require(`${build}/dateFormat.js`);
const { conflictCopyTitle, parseServerTime } = require(`${build}/conflictCopy.js`);
const { isUnreadableNote, summarizeUnlock } = require(`${build}/unreadableNote.js`);
const { estimateSecondsLeft, roundTimeLeft } = require(`${build}/progressEstimate.js`);
const { waitForSyncSettled } = require(`${build}/syncSettled.js`);

// --- plain words instead of server text ------------------------------------------

test('empty AI results use the localized retry message', () => {
    setErrorMessageTranslator((key, fallback) => key === 'errors.aiEmpty' ? 'Попробуйте ещё раз.' : fallback);
    try {
        assert.equal(getErrorMessage(new Error('LLM returned empty response')), 'Попробуйте ещё раз.');
    } finally {
        setErrorMessageTranslator((_key, fallback) => fallback);
    }
});

test('the AI endpoint\'s "Invalid credentials" never reaches the user', () => {
    const raw = 'LLM API error: 401 - {"detail":"Invalid credentials"}';
    assert.match(getErrorMessage(raw), /session has expired/i);
    assert.doesNotMatch(getErrorMessage(raw), /Invalid credentials/);
    assert.match(getErrorMessage(new Error('LLM API error: 401')), /Sign in again/);
});

test('statuses of our own services map to calm copy, never the body', () => {
    assert.match(getErrorMessage(new Error('LLM API error: 500 - {"detail":"Traceback ..."}')), /temporarily unavailable/);
    assert.match(getErrorMessage(new Error('LLM API error: 429')), /Too many requests/);
    assert.match(getErrorMessage(new Error('Agent request failed (413)')), /too long/);
    // A shared file over the cloud's limit says which limit and what to do.
    assert.match(getErrorMessage('audio_too_long_for_cloud'), /30 minutes or 25 MB.*speech model/);
    assert.match(getErrorMessage(new Error('Transcription request failed (422)')), /Something went wrong/);
    // A file the server cannot read as audio says so, not "try again later".
    assert.match(getErrorMessage('audio_unreadable'), /can’t be read as audio/);
    // A custom (own-key) provider's 400: points at Settings, keeps the provider's reason, no raw JSON.
    const custom = getErrorMessage('API error: 400 - {"error":{"message":"Invalid model name","type":"invalid_request_error"}}');
    assert.match(custom, /AI provider refused the request.*API key, model and server address.*Retry/);
    assert.match(custom, /\(Invalid model name\)$/);
    assert.doesNotMatch(custom, /[{}]/);
    assert.match(getErrorMessage('API error: 415 - <html><body>Unsupported</body></html>'), /refused the request\. Check .*Retry\.$/);
    assert.match(getErrorMessage('API error: 422 - '), /refused the request\. Check .*Retry\.$/);
    // A provider quoting the key back: the key never reaches the screen.
    const quoted = getErrorMessage('API error: 400 - {"error":{"message":"Invalid key sk-proj-AbCdEf1234567890xyz for model whisper-1"}}');
    assert.doesNotMatch(quoted, /AbCdEf1234567890/);
    assert.match(quoted, /whisper-1/);
    assert.doesNotMatch(getErrorMessage('API error: 400 - token Bearer abc.def.ghi rejected'), /abc\.def/);
    assert.doesNotMatch(getErrorMessage('API error: 400 - bad 0123456789abcdef0123456789abcdef99'), /0123456789abcdef0123/);
    assert.match(getErrorMessage('Session expired. Please sign in again.'), /Sign in again to continue/);
    assert.match(getErrorMessage(new Error('LLM returned empty response')), /sent back nothing/);
    assert.match(describeServerStatus(503), /temporarily unavailable/);
});

test('an expired session on any API call reads as such, but a wrong password at sign-in does not', () => {
    const apiCall = { message: 'Request failed with status code 401', response: { status: 401, data: { detail: 'Invalid credentials' } }, config: { url: '/sync/notes' } };
    assert.match(getErrorMessage(apiCall), /session has expired/i);
    const login = { message: 'Request failed with status code 401', response: { status: 401, data: { detail: 'Invalid credentials' } }, config: { url: '/auth/login' } };
    assert.doesNotMatch(getErrorMessage(login), /session has expired/i);
});

test('the session errors are recognised by name and by message', () => {
    assert.ok(isSessionExpiredError(new SessionExpiredError()));
    assert.ok(isSessionExpiredError({ message: 'session_expired' }));
    assert.ok(!isSessionExpiredError(new Error('Usage limit reached')));
    assert.ok(isServerUnreachableError({ name: 'ServerUnreachableError' }));
    assert.match(getErrorMessage(new SessionExpiredError()), /Sign in again/);
    assert.match(getErrorMessage({ name: 'ServerUnreachableError', message: 'server_unreachable' }), /Could not reach the server/);
    // The limit errors keep their message: screens recognise it.
    assert.equal(getErrorMessage(new limit.UsageLimitError('llm_tokens_exhausted')), 'Usage limit reached');
});

test('a manual sync during the key check reads as a plain sentence, not the internal code', () => {
    const error = new Error('encryption_check_in_progress');
    error.name = 'EncryptionCheckInProgressError';
    assert.match(getErrorMessage(error), /encryption key is still being checked/);
    assert.match(getErrorMessage({ message: 'encryption_check_in_progress' }), /Sync will start by itself/);
    assert.doesNotMatch(getErrorMessage(error), /encryption_check_in_progress/);
});

// Every coded error SyncService throws for a screen that waits for a sync (syncError there).
const SYNC_ERRORS = {
    encryption_check_in_progress: ['EncryptionCheckInProgressError', 'encryptionChecking', /encryption key is still being checked/],
    sync_in_progress: ['SyncInProgressError', 'syncInProgress', /already running\. Try again in a moment/],
    sync_timeout: ['SyncTimeoutError', 'syncTimeout', /longer than usual\. Your notes are safe/],
    sync_sign_in_required: ['SyncSignInRequiredError', 'syncSignIn', /Sign in to sync/],
    sync_disabled: ['SyncDisabledError', 'syncDisabled', /turned off\. Turn it on in Settings/],
    encryption_locked: ['EncryptionLockedError', 'encryptionLocked', /locked on this phone\. Unlock it/],
    encryption_setup_in_progress: ['EncryptionSetupInProgressError', 'encryptionSettingUp', /being set up.*start by itself/],
    encryption_migration_pending: ['EncryptionMigrationPendingError', 'encryptionMigrationPending', /still being encrypted.*by itself/],
    encryption_changed: ['EncryptionChangedError', 'encryptionChanged', /changed, perhaps on another device/],
    protected_copy_incomplete: ['ProtectedCopyIncompleteError', 'protectedCopyIncomplete', /full copy of a protected note.*nothing was deleted/],
    audio_not_downloaded: ['AudioNotDownloadedError', 'audioNotDownloaded', /not downloaded to this phone yet/],
};

test('sync failures a screen shows read as plain sentences, by name and by code', () => {
    for (const [code, [name, , copy]] of Object.entries(SYNC_ERRORS)) {
        const error = new Error(code);
        error.name = name;
        assert.match(getErrorMessage(error), copy, code);
        assert.match(getErrorMessage({ message: code }), copy, code);
        assert.doesNotMatch(getErrorMessage(error), new RegExp(code), code);
    }
    // "sync_timeout" must not fall through to the generic request timeout.
    assert.doesNotMatch(getErrorMessage({ message: 'sync_timeout' }), /request took too long/);
});

test('every error SyncService throws for a screen has plain copy, none is an English sentence', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/services/SyncService.ts'), 'utf8');
    const thrown = [...source.matchAll(/syncError\('([a-z_]+)', '([A-Za-z]+)'\)/g)];
    assert.ok(thrown.length >= 10);
    for (const [, code, name] of thrown) {
        assert.deepEqual(SYNC_ERRORS[code]?.[0], name, `${code} is not covered here`);
    }
    // The sync gate and the waits only throw coded errors.
    const gate = source.slice(source.indexOf('public async syncNowAndWait('), source.indexOf('// 1. Gather local changes'));
    assert.doesNotMatch(gate, /throw new Error\(/);
});

test('every locale has the sync error copy next to the other error strings', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, '../src/i18n/locales');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 10);
    const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8')).errors;
    for (const file of files) {
        const errors = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).errors ?? {};
        for (const [code, [, key]] of Object.entries(SYNC_ERRORS)) {
            const copy = errors[key];
            assert.ok(typeof copy === 'string' && copy.trim().length > 0, `${file} lacks errors.${key}`);
            assert.doesNotMatch(copy, new RegExp(code), `${file} errors.${key} shows the code`);
            if (file === 'ar.json') assert.match(copy, /^[\u0600-\u06FF]/, `Arabic errors.${key} starts with an Arabic word`);
            if (file !== 'en.json') assert.notEqual(copy, en[key], `${file} errors.${key} is not translated`);
        }
    }
    // The English file and the built-in fallback say the same thing.
    for (const [code, [, key]] of Object.entries(SYNC_ERRORS)) {
        assert.equal(getErrorMessage({ message: code }), en[key], `errors.${key} differs from its fallback`);
    }
});

// Every coded error EncryptionContext throws to the encryption screens (encryptionError
// there) that is not one of the sync codes above.
const ENCRYPTION_ERRORS = {
    encryption_sign_in_required: ['EncryptionSignInRequiredError', 'encryptionSignIn', /Sign in to your account to use encrypted sync/],
    encryption_already_on: ['EncryptionAlreadyOnError', 'encryptionAlreadyOn', /already turned on.*Unlock it on this phone/],
    encryption_busy: ['EncryptionBusyError', 'encryptionBusy', /already being changed on this phone\. Wait/],
    encryption_turning_off: ['EncryptionTurningOffError', 'encryptionTurningOff', /still being turned off/],
    encryption_busy_elsewhere: ['EncryptionBusyElsewhereError', 'encryptionBusyElsewhere', /changed on another device\. Wait for it to finish there/],
    encryption_enabled_elsewhere: ['E2EEEnableConflictError', 'encryptionEnabledElsewhere', /turned on .* from another device at the same time/],
    encryption_server_failed: ['EncryptionServerError', 'encryptionServer', /Could not finish the encryption change with the server/],
    encryption_rescue_incomplete: ['EncryptionRescueIncompleteError', 'encryptionRescueIncomplete', /your encryption key was kept and nothing is lost/],
    versions_in_trash: ['VersionsInTrashError', 'versionsInTrash', /Restore those notes or empty the trash.*Nothing has changed yet/],
    wrong_passphrase: ['WrongPassphraseError', 'wrongPassphrase', /passphrase didn’t match/],
    wrong_recovery_key: ['WrongRecoveryKeyError', 'wrongRecoveryKey', /recovery key does not match your account/],
    unlock_failed: ['UnlockFailedError', 'unlockFailed', /Couldn’t unlock right now/],
    reset_archive_choice_needed: ['ResetArchiveChoiceNeededError', 'resetArchiveChoice', /choose in Settings what to do with the notes kept/],
    previous_key_needed: ['PreviousKeyNeededError', 'previousKeyNeeded', /still locked with your previous passphrase/],
};

test('encryption failures a screen shows read as plain sentences, by name and by code', () => {
    for (const [code, [name, , copy]] of Object.entries(ENCRYPTION_ERRORS)) {
        const error = new Error(code);
        error.name = name;
        assert.match(getErrorMessage(error), copy, code);
        assert.match(getErrorMessage({ message: code }), copy, code);
        assert.doesNotMatch(getErrorMessage(error), new RegExp(code), code);
    }
    // The server's own text for a concurrent enable is not shown either.
    const conflict = new Error('Encryption was enabled concurrently on another device.');
    conflict.name = 'E2EEEnableConflictError';
    assert.match(getErrorMessage(conflict), ENCRYPTION_ERRORS.encryption_enabled_elsewhere[2]);
});

test('a wrong passphrase or recovery key is told from other unlock failures by its code', () => {
    for (const code of ['wrong_passphrase', 'wrong_recovery_key']) {
        const error = new Error(code);
        error.name = ENCRYPTION_ERRORS[code][0];
        assert.equal(isWrongSecretError(error), true, code);
        assert.equal(isWrongSecretError({ message: code }), true, code);
    }
    const failed = new Error('unlock_failed');
    failed.name = 'UnlockFailedError';
    assert.equal(isWrongSecretError(failed), false);
    assert.equal(isWrongSecretError(new Error('Network Error')), false);
    // The old English sentences no longer mean anything.
    assert.equal(isWrongSecretError(new Error('Incorrect passphrase.')), false);
});

test('every error EncryptionContext throws to a screen has plain copy, none is an English sentence', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/context/EncryptionContext.tsx'), 'utf8');
    const thrown = [...source.matchAll(/encryptionError\('([a-z_]+)', '([A-Za-z0-9]+)'\)/g)];
    assert.ok(thrown.length >= 30, `only ${thrown.length} coded errors`);
    const known = { ...SYNC_ERRORS, ...ENCRYPTION_ERRORS };
    const used = new Set();
    for (const [, code, name] of thrown) {
        assert.deepEqual(known[code]?.[0], name, `${code} (${name}) is not covered here`);
        used.add(code);
    }
    for (const code of Object.keys(ENCRYPTION_ERRORS)) {
        if (code === 'encryption_enabled_elsewhere') continue; // the E2EEEnableConflictError class
        assert.ok(used.has(code), `${code} is no longer thrown`);
    }
    // The actions the screens call (enable … force reset) throw only coded errors;
    // the passphrase rules (getSecretValidationError) and an empty secret are
    // checked by the screens before they call, so those never show.
    const actions = source.slice(source.indexOf('const enableE2EE = useCallback('), source.indexOf('const lock = useCallback('));
    const sentences = [...actions.matchAll(/throw new Error\(([^)]*)\)/g)].map((m) => m[1]);
    assert.deepEqual(sentences.filter((arg) => arg !== 'validationError'), ["'Access key is required.'"]);
    // A concurrent enable (adopted or not) is the coded E2EEEnableConflictError.
    assert.match(source, /active server key is unavailable\.'\);\s*throw new E2EEEnableConflictError\(\);/);
});

test('the e2ee API throws codes, not English sentences, for what the screens show', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '../src/api/e2ee.ts'), 'utf8');
    assert.match(source, /super\('encryption_enabled_elsewhere'\)/);
    assert.doesNotMatch(source, /Server rejected key bundle'\)/);
    const store = source.slice(source.indexOf('storeKeyBundle:'), source.indexOf('deleteKeyBundle:'));
    assert.match(store, /new Error\('encryption_changed'\)/);
    assert.match(store, /error\.name = 'EncryptionChangedError'/);
    assert.match(store, /console\.warn\(/);
});

test('no screen or service compares the text of an encryption error', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const old = [
        'Incorrect passphrase', 'incorrect passphrase', 'recovery code does not match', 'Recovery code does not match',
        'Encryption setup is already pending', 'Encryption migration is pending', 'Encryption is already enabled for this account',
        'Encryption setup is already running', 'Encryption disable is already in progress', 'Another encryption transition',
        'Another device is changing encryption', 'Encryption setup is still being completed', 'Server encryption state is unavailable',
        'Server encryption state changed. Refresh', 'Could not reach the server to', 'Server could not confirm deletion',
        'Unlock encryption on this device', 'Sync key is locked', 'Finish unlocking the retained vault', 'Choose how to recover the local',
        'Enter the previous encryption passphrase', 'Key bundle missing', 'Failed to unlock\'', 'Sign in required to enable sync',
        'Sign in required to change', 'Sign in required to recover sync', 'Sign in required to reset', 'User not available',
        'Server rejected key bundle', 'Encryption was enabled concurrently', 'Concurrent encryption setup was detected, but',
    ];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
    });
    for (const file of walk(path.join(__dirname, '../src'))) {
        const text = fs.readFileSync(file, 'utf8')
            // Log lines may keep the details.
            .split('\n').filter((line) => !/console\.(warn|log|error)\(/.test(line)).join('\n');
        for (const sentence of old) {
            assert.ok(!text.includes(sentence), `${path.relative(path.join(__dirname, '..'), file)} still has "${sentence}"`);
        }
    }
});

test('every locale has the encryption error copy next to the other error strings', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, '../src/i18n/locales');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 10);
    const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8')).errors;
    for (const file of files) {
        const locale = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        const errors = locale.errors ?? {};
        for (const [code, [, key]] of Object.entries(ENCRYPTION_ERRORS)) {
            const copy = errors[key];
            assert.ok(typeof copy === 'string' && copy.trim().length > 0, `${file} lacks errors.${key}`);
            assert.doesNotMatch(copy, new RegExp(code), `${file} errors.${key} shows the code`);
            if (file === 'ar.json') assert.match(copy, /^[\u0600-\u06FF]/, `Arabic errors.${key} starts with an Arabic word`);
            if (file !== 'en.json') assert.notEqual(copy, en[key], `${file} errors.${key} is not translated`);
        }
        // The same words the unlock screen already uses for these two.
        assert.equal(errors.wrongPassphrase, locale.aux.passphraseMismatch, `${file} errors.wrongPassphrase`);
        assert.equal(errors.unlockFailed, locale.aux.unlockFailedRetry, `${file} errors.unlockFailed`);
    }
    // The English file and the built-in fallback say the same thing.
    for (const [code, [, key]] of Object.entries(ENCRYPTION_ERRORS)) {
        assert.equal(getErrorMessage({ message: code }), en[key], `errors.${key} differs from its fallback`);
    }
});

// --- 401: renew silently, retry once ------------------------------------------------

const sessionHarness = (statuses, refresh) => {
    const sent = [];
    let expired = 0;
    const fetchWithSession = createSessionFetch({
        getToken: async () => 'old-token',
        refresh: async () => refresh,
        send: async (url, init) => {
            sent.push(init.headers.Authorization);
            return { status: statuses.shift() };
        },
        onExpired: () => { expired += 1; },
    });
    const call = () => fetchWithSession('https://api.invalid/ai/improve', (token) => ({ headers: { Authorization: `Bearer ${token}` } }));
    return { call, sent, get expired() { return expired; } };
};

test('a stale access token is renewed and the request sent once more', async () => {
    const h = sessionHarness([401, 200], { kind: 'success', accessToken: 'new-token' });
    const response = await h.call();
    assert.equal(response.status, 200);
    assert.deepEqual(h.sent, ['Bearer old-token', 'Bearer new-token']);
    assert.equal(h.expired, 0);
});

test('a session that cannot be renewed asks for a sign-in, once', async () => {
    const h = sessionHarness([401], { kind: 'invalid_refresh' });
    await assert.rejects(h.call(), (error) => isSessionExpiredError(error));
    assert.equal(h.sent.length, 1, 'no retry with the dead token');
    assert.equal(h.expired, 1);
});

test('a renewed token refused again is not retried forever', async () => {
    const h = sessionHarness([401, 401], { kind: 'success', accessToken: 'new-token' });
    await assert.rejects(h.call(), (error) => isSessionExpiredError(error));
    assert.equal(h.sent.length, 2);
});

test('offline during the renewal is not a sign-out', async () => {
    const h = sessionHarness([401], { kind: 'transient_failure' });
    await assert.rejects(h.call(), (error) => isServerUnreachableError(error));
    assert.equal(h.expired, 0);
});

test('other answers pass through untouched', async () => {
    for (const status of [200, 403, 500]) {
        const h = sessionHarness([status], { kind: 'invalid_refresh' });
        assert.equal((await h.call()).status, status);
        assert.equal(h.sent.length, 1);
    }
});

// --- a guest and cloud AI: "needs an account", not "session expired" -------------------

test('no session yet (first seconds after install) offers the sign-in instead of a bare error', async () => {
    let account = 0;
    let sent = 0;
    const fetchWithSession = createSessionFetch({
        getToken: async () => null,
        refresh: async () => ({ kind: 'invalid_refresh' }),
        send: async () => { sent += 1; return { status: 200 }; },
        onExpired: () => { throw new Error('not expired'); },
        onAccountRequired: () => { account += 1; },
    });
    const build = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
    await assert.rejects(fetchWithSession('https://api.invalid/ai/improve', build), (error) => isAccountRequiredError(error));
    assert.equal(account, 1, 'the sign-in prompt is offered');
    assert.equal(sent, 0, 'nothing is sent without a token');
    // A widget refreshing itself: no dialog, just a failure.
    await assert.rejects(fetchWithSession('https://api.invalid/widgets/data', build, { background: true }), /Sign in required/);
    assert.equal(account, 1);
});

const jsonResponse = (status, body) => ({ status, clone: () => ({ json: async () => body }) });

test('the gateway refusal of a guest is told from an expired token', () => {
    assert.equal(isAccountRequiredAnswer(401, { detail: 'Authentication required' }), true);
    assert.equal(isAccountRequiredAnswer(401, { detail: 'Authentication required to access encryption state' }), true);
    assert.equal(isAccountRequiredAnswer(403, { detail: 'Authentication required.' }), true);
    assert.equal(isAccountRequiredAnswer(403, { detail: { reason: 'account_required' } }), true);
    assert.equal(isAccountRequiredAnswer(403, { code: 'account_required' }), true);
    assert.equal(isAccountRequiredAnswer(403, { meta: { reason: 'account_required' } }), true);
    assert.equal(isAccountRequiredAnswer(401, { detail: 'Invalid credentials' }), false);
    assert.equal(isAccountRequiredAnswer(403, { detail: { meta: { reason: 'llm_tokens_exhausted' } } }), false);
    assert.equal(isAccountRequiredAnswer(500, { detail: 'Authentication required' }), false);
    assert.equal(isAccountRequiredAnswer(401, undefined), false);
});

const accountHarness = (responses, { guest = false, refresh = { kind: 'success', accessToken: 'new-token' }, renewGuest } = {}) => {
    const sent = [];
    const seen = { expired: 0, account: 0, refreshes: 0 };
    if (renewGuest) seen.guestRenewals = 0;
    const fetchWithSession = createSessionFetch({
        getToken: async () => 'old-token',
        refresh: async () => { seen.refreshes += 1; return refresh; },
        send: async (url, init) => { sent.push(init.headers.Authorization); return responses.shift(); },
        onExpired: () => { seen.expired += 1; },
        isAccountRequired: isAccountRequiredResponse,
        isGuest: async () => guest,
        renewGuest: renewGuest && (async () => { seen.guestRenewals += 1; return renewGuest(); }),
        onAccountRequired: () => { seen.account += 1; },
    });
    const call = () => fetchWithSession('https://api.invalid/ai/improve', (token) => ({ headers: { Authorization: `Bearer ${token}` } }));
    return { call, sent, seen, fetchWithSession };
};

test('a guest refused cloud AI is offered a sign-in, and the guest session is kept', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Authentication required' })], { guest: true });
    await assert.rejects(h.call(), (error) => isAccountRequiredError(error) && !isSessionExpiredError(error));
    assert.deepEqual(h.seen, { expired: 0, account: 1, refreshes: 0 });
    assert.equal(h.sent.length, 1);
    assert.match(getErrorMessage(new Error('account_required')), /Sign in to use Vaulto AI/);
});

test('a caller with its own sign-in prompt gets the refusal back, with no dialog', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Authentication required', code: 'guest_ai_exhausted' })], { guest: true });
    const build = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await h.fetchWithSession('https://api.invalid/ai/improve', build, { ownPrompt: true })).status, 401);
    assert.deepEqual(h.seen, { expired: 0, account: 0, refreshes: 0 });
    // Its expired token is renewed as for any request.
    const stale = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' }), { status: 200 }], { guest: true, renewGuest: () => 'renewed' });
    assert.equal((await stale.fetchWithSession('https://api.invalid/ai/improve', build, { ownPrompt: true })).status, 200);
    assert.deepEqual(stale.sent, ['Bearer old-token', 'Bearer renewed']);
});

test('"Authentication required" is not an expired session even when the profile is not yet known as a guest', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Authentication required' })]);
    await assert.rejects(h.call(), (error) => isAccountRequiredError(error));
    assert.deepEqual(h.seen, { expired: 0, account: 1, refreshes: 0 });
});

test('a future 403 account_required is not taken for a used-up limit', async () => {
    const h = accountHarness([jsonResponse(403, { detail: { reason: 'account_required' } })]);
    await assert.rejects(h.call(), (error) => isAccountRequiredError(error));
    assert.equal(h.seen.account, 1);
});

test('a guest with an expired token is not told the session expired either', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' })], { guest: true, refresh: { kind: 'invalid_refresh' } });
    await assert.rejects(h.call(), (error) => isAccountRequiredError(error));
    assert.deepEqual(h.seen, { expired: 0, account: 1, refreshes: 0 });
});

test('an account whose token expired is still renewed silently, and a limit 403 passes through', async () => {
    const renewed = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' }), jsonResponse(200, {})]);
    assert.equal((await renewed.call()).status, 200);
    assert.deepEqual(renewed.sent, ['Bearer old-token', 'Bearer new-token']);
    assert.deepEqual(renewed.seen, { expired: 0, account: 0, refreshes: 1 });
    const limited = accountHarness([jsonResponse(403, { detail: { meta: { reason: 'llm_tokens_exhausted' } } })]);
    assert.equal((await limited.call()).status, 403);
    assert.equal(limited.seen.account, 0);
});

test('a background request (widget data) of a guest with a refused token opens no dialog and keeps the session', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' })], { guest: true, refresh: { kind: 'invalid_refresh' } });
    const response = await h.fetchWithSession('https://api.invalid/widgets/data', (token) => ({ headers: { Authorization: `Bearer ${token}` } }), { background: true });
    assert.equal(response.status, 401);
    assert.deepEqual(h.seen, { expired: 0, account: 0, refreshes: 0 });
    assert.equal(h.sent.length, 1, 'asked once, not in a loop');
    const asked = accountHarness([jsonResponse(403, { detail: { reason: 'account_required' } })]);
    const answer = await asked.fetchWithSession('https://api.invalid/widgets/data', (token) => ({ headers: { Authorization: `Bearer ${token}` } }), { background: true });
    assert.equal(answer.status, 403);
    assert.equal(asked.seen.account, 0);
});

test('a background request of an account with an expired token is renewed silently as usual', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' }), jsonResponse(200, { items: [] })]);
    const response = await h.fetchWithSession('https://api.invalid/widgets/data', (token) => ({ headers: { Authorization: `Bearer ${token}` } }), { background: true });
    assert.equal(response.status, 200);
    assert.deepEqual(h.sent, ['Bearer old-token', 'Bearer new-token']);
    assert.deepEqual(h.seen, { expired: 0, account: 0, refreshes: 1 });
});

// A guest's access token lives 30 minutes and has no refresh token: on 401 the
// same guest is signed in again (same device key) and the request sent once more.
test('a guest whose token ran out is renewed quietly and the request repeated (widget data)', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' }), jsonResponse(200, { items: [] })], { guest: true, renewGuest: async () => 'guest-new' });
    const response = await h.fetchWithSession('https://api.invalid/widgets/data', (token) => ({ headers: { Authorization: `Bearer ${token}` } }), { background: true });
    assert.equal(response.status, 200);
    assert.deepEqual(h.sent, ['Bearer old-token', 'Bearer guest-new']);
    assert.deepEqual(h.seen, { expired: 0, account: 0, refreshes: 0, guestRenewals: 1 });
});

test('a guest asking for account-only AI with a dead token: renewed once, then the real account_required answer', async () => {
    const h = accountHarness([
        jsonResponse(401, { detail: 'Invalid credentials' }),
        jsonResponse(401, { detail: 'Authentication required' }),
    ], { guest: true, renewGuest: async () => 'guest-new' });
    await assert.rejects(h.call(), (error) => isAccountRequiredError(error) && !isSessionExpiredError(error));
    assert.deepEqual(h.seen, { expired: 0, account: 1, refreshes: 0, guestRenewals: 1 });
    assert.equal(h.sent.length, 2, 'asked twice, not in a loop');
});

test('a real account_required answer renews nothing', async () => {
    const h = accountHarness([jsonResponse(401, { detail: 'Authentication required' })], { guest: true, renewGuest: async () => 'guest-new' });
    await assert.rejects(h.call(), (error) => isAccountRequiredError(error));
    assert.deepEqual(h.seen, { expired: 0, account: 1, refreshes: 0, guestRenewals: 0 });
});

test('a failed guest renewal, or a renewed token refused again, ends as before: no expiry, no loop', async () => {
    const failed = accountHarness([jsonResponse(401, { detail: 'Invalid credentials' })], { guest: true, renewGuest: async () => null });
    await assert.rejects(failed.call(), (error) => isAccountRequiredError(error) && !isSessionExpiredError(error));
    assert.deepEqual(failed.seen, { expired: 0, account: 1, refreshes: 0, guestRenewals: 1 });
    assert.equal(failed.sent.length, 1);
    const refusedAgain = accountHarness([
        jsonResponse(401, { detail: 'Invalid credentials' }),
        jsonResponse(401, { detail: 'Invalid credentials' }),
    ], { guest: true, renewGuest: async () => 'guest-new' });
    const response = await refusedAgain.fetchWithSession('https://api.invalid/widgets/data', (token) => ({ headers: { Authorization: `Bearer ${token}` } }), { background: true });
    assert.equal(response.status, 401);
    assert.deepEqual(refusedAgain.seen, { expired: 0, account: 0, refreshes: 0, guestRenewals: 1 });
    assert.equal(refusedAgain.sent.length, 2);
});

const guestRenewalHarness = ({ answers, guest = true, userId = 'guest-1' } = {}) => {
    const state = { saved: [], signIns: 0, other: 0, now: 1_000_000, guest, userId };
    const renew = createGuestRenewal({
        isGuest: async () => state.guest,
        currentUserId: async () => state.userId,
        signInAgain: async () => {
            state.signIns += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            const answer = answers.shift();
            if (answer instanceof Error) throw answer;
            return answer;
        },
        saveToken: async (token) => { state.saved.push(token); },
        onOtherUser: () => { state.other += 1; },
        now: () => state.now,
    });
    return { renew, state };
};

test('guest renewal: parallel callers share one sign-in, and the token is saved', async () => {
    const h = guestRenewalHarness({ answers: [{ access_token: 'g2', user_id: 'guest-1' }] });
    assert.deepEqual(await Promise.all([h.renew(), h.renew(), h.renew()]), ['g2', 'g2', 'g2']);
    assert.equal(h.state.signIns, 1);
    assert.deepEqual(h.state.saved, ['g2']);
});

test('guest renewal: a failure is not asked again at once (no loop), later it is', async () => {
    const h = guestRenewalHarness({ answers: [new Error('offline'), { access_token: 'g3', user_id: 'guest-1' }] });
    assert.equal(await h.renew(), null);
    assert.equal(await h.renew(), null);
    assert.equal(h.state.signIns, 1);
    h.state.now += GUEST_RENEWAL_RETRY_AFTER_MS + 1;
    assert.equal(await h.renew(), 'g3');
    assert.equal(h.state.signIns, 2);
});

test('guest renewal: not a guest, or another user answered: nothing is swapped behind the app', async () => {
    const account = guestRenewalHarness({ answers: [], guest: false });
    assert.equal(await account.renew(), null);
    assert.equal(account.state.signIns, 0);
    const other = guestRenewalHarness({ answers: [{ access_token: 'x', user_id: 'guest-2' }] });
    assert.equal(await other.renew(), null);
    assert.deepEqual(other.state.saved, []);
    assert.equal(other.state.other, 1, 'handed to the full guest-session path');
});

// --- renewing the access token before it expires --------------------------------------

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwtExpiring = (expMs, name = 'a') => `${b64url({ alg: 'HS256' })}.${b64url({ sub: name, exp: Math.floor(expMs / 1000) })}.sig`;

test('the expiry is read from the token itself', () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    assert.equal(accessTokenExpiresAt(jwtExpiring(now + 60_000)), now + 60_000);
    assert.equal(accessTokenExpiresAt('not-a-jwt'), null);
    assert.equal(accessTokenExpiresAt(`a.${b64url({ sub: 'x' })}.c`), null);
    assert.equal(expiresWithin(jwtExpiring(now + 90_000), 120_000, now), true);
    assert.equal(expiresWithin(jwtExpiring(now + 10 * 60_000), 120_000, now), false);
    assert.equal(expiresWithin(jwtExpiring(now - 1000), 0, now), true);
    assert.equal(expiresWithin('opaque', 120_000, now), false, 'unknown expiry: leave it to the 401 path');
});

const freshHarness = ({ token, refreshToken = 'r1', results, now = Date.parse('2026-12-17T10:00:00Z'), guestTokens }) => {
    const state = { token, refreshToken, refreshes: 0, guestRenewals: 0, now };
    const getFresh = createFreshTokenGetter({
        getToken: async () => state.token,
        getRefreshToken: async () => state.refreshToken,
        refresh: async () => {
            state.refreshes += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            const result = results.shift() ?? { kind: 'transient_failure' };
            if (result.kind === 'success') state.token = result.accessToken;
            return result;
        },
        renewGuest: guestTokens && (async () => {
            state.guestRenewals += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            const next = guestTokens.shift() ?? null;
            if (next) state.token = next;
            return next;
        }),
        now: () => state.now,
    });
    return { getFresh, state };
};

test('coming back after 30 minutes: one refresh for the whole batch, before it goes out', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const renewed = jwtExpiring(now + 30 * 60_000, 'new');
    const h = freshHarness({ token: jwtExpiring(now - 5 * 60_000), results: [{ kind: 'success', accessToken: renewed }], now });
    const tokens = await Promise.all([h.getFresh(120_000), h.getFresh(60_000), h.getFresh(60_000)]);
    assert.deepEqual(tokens, [renewed, renewed, renewed]);
    assert.equal(h.state.refreshes, 1);
    assert.equal(await h.getFresh(120_000), renewed);
    assert.equal(h.state.refreshes, 1, 'the renewed token has time left');
});

test('a token with time left, a guest without a refresh token and an opaque token are left alone', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    for (const [token, refreshToken] of [[jwtExpiring(now + 20 * 60_000), 'r1'], [jwtExpiring(now - 1000), null], ['opaque', 'r1']]) {
        const h = freshHarness({ token, refreshToken, results: [], now });
        assert.equal(await h.getFresh(120_000), token);
        assert.equal(h.state.refreshes, 0);
    }
});

test('a guest token about to expire is renewed by signing the guest in again, once for the batch', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const renewed = jwtExpiring(now + 30 * 60_000, 'guest-new');
    const h = freshHarness({ token: jwtExpiring(now - 60_000, 'guest'), refreshToken: null, results: [], now, guestTokens: [renewed] });
    assert.deepEqual(await Promise.all([h.getFresh(60_000), h.getFresh(60_000)]), [renewed, renewed]);
    assert.equal(h.state.guestRenewals, 1);
    assert.equal(h.state.refreshes, 0, 'a guest has no refresh token to spend');
    assert.equal(await h.getFresh(60_000), renewed);
    assert.equal(h.state.guestRenewals, 1);
});

test('a failed guest renewal sends the current token and is not retried on every request', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const old = jwtExpiring(now - 60_000, 'guest');
    const h = freshHarness({ token: old, refreshToken: null, results: [], now, guestTokens: [] });
    assert.equal(await h.getFresh(60_000), old);
    assert.equal(await h.getFresh(60_000), old);
    assert.equal(h.state.guestRenewals, 1);
});

test('a failed renewal sends the current token and does not retry on every request', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const old = jwtExpiring(now + 30_000);
    const h = freshHarness({ token: old, results: [{ kind: 'transient_failure' }], now });
    assert.equal(await h.getFresh(120_000), old);
    assert.equal(await h.getFresh(120_000), old);
    assert.equal(h.state.refreshes, 1);
});

test('a device clock far ahead does not turn into a refresh per request', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    // The clock is 40 minutes ahead: even a token minted just now looks expired.
    const h = freshHarness({ token: jwtExpiring(now - 40 * 60_000), results: [{ kind: 'success', accessToken: jwtExpiring(now - 10 * 60_000, 'new') }], now });
    await h.getFresh(60_000);
    await h.getFresh(60_000);
    await h.getFresh(60_000);
    assert.equal(h.state.refreshes, 1);
});

test('once the clock is right again, renewing ahead of expiry comes back', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const h = freshHarness({
        token: jwtExpiring(now - 40 * 60_000),
        results: [{ kind: 'success', accessToken: jwtExpiring(now - 10 * 60_000, 'skewed') }, { kind: 'success', accessToken: jwtExpiring(now + 30 * 60_000, 'later') }],
        now,
    });
    await h.getFresh(60_000);
    assert.equal(h.state.refreshes, 1, 'the clock is taken for wrong');
    // The 401 path renewed the token and it has time left: the clock is fine.
    h.state.token = jwtExpiring(now + 30 * 60_000, 'via-401');
    await h.getFresh(60_000);
    h.state.now = now + 30 * 60_000;
    assert.equal(await h.getFresh(60_000), jwtExpiring(now + 30 * 60_000, 'later'));
    assert.equal(h.state.refreshes, 2, 'an expiring token is renewed ahead again');
});

test('a request with a short timeout does not wait longer than its own budget for the renewal', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z');
    const old = jwtExpiring(now + 1000);
    let finish;
    const slow = createFreshTokenGetter({
        getToken: async () => old,
        getRefreshToken: async () => 'r1',
        // A stalled network: the renewal answers only when the test lets it.
        refresh: () => new Promise((resolve) => { finish = resolve; }),
        now: () => now,
    });
    assert.equal(await slow(60_000, 20), old, 'sent with the current token after 20 ms');
    finish({ kind: 'success', accessToken: 'late' });
});

// --- the AI limit known up front --------------------------------------------------------

test('usage figures of the profile make the limit known, with its reset date', () => {
    limit.resetAiLimitStateForTests();
    const now = Date.parse('2026-11-20T10:00:00Z');
    limit.noteAiTokensRemaining(0, '2026-12-01T00:00:00Z', now);
    assert.equal(limit.isAiLimitKnown(now), true);
    assert.equal(limit.aiLimitResetAt(now), Date.parse('2026-12-01T00:00:00Z'));
    // A later refusal without a date keeps the date already known.
    limit.markAiLimitReached(null, now + 1000);
    assert.equal(limit.aiLimitResetAt(now + 1000), Date.parse('2026-12-01T00:00:00Z'));
    // Tokens back (a new period, an upgrade): no longer limited.
    limit.noteAiTokensRemaining(5000, '2026-12-01T00:00:00Z', now);
    assert.equal(limit.isAiLimitKnown(now), false);
    assert.equal(limit.aiLimitResetAt(now), null);
});

// --- dates in the app language ------------------------------------------------------------

test('dates follow the app language, not the device locale', () => {
    const now = new Date(2026, 10, 20);
    assert.equal(formatAppDate(new Date(2026, 11, 1, 12), 'ru', now), '1 декабря');
    assert.equal(formatAppDate(new Date(2026, 11, 1, 12), 'en', now), 'December 1');
    assert.match(formatAppDate(new Date(2027, 0, 5, 12), 'de', now), /5\. Januar 2027/);
    assert.equal(formatAppDate(null, 'ru', now), '');
    assert.equal(formatAppDate('not a date', 'ru', now), '');
});

test('a date with the time of day follows the app language too', () => {
    const now = new Date(2026, 11, 20);
    assert.equal(formatAppDateTime(new Date(2026, 11, 23, 10, 14), 'ru', now), '23 декабря, 10:14');
    assert.match(formatAppDateTime(new Date(2026, 11, 23, 10, 14), 'en', now), /^December 23, 10:14/);
    assert.equal(formatAppDateTime('not a date', 'en', now), '');
});

test('a conflict copy is named in the app language, never with the raw server time', () => {
    const now = new Date(2026, 11, 23, 12);
    // Server timestamps carry microseconds.
    const saved = parseServerTime('2026-12-23T10:14:24.860000+00:00');
    assert.equal(saved.toISOString(), '2026-12-23T10:14:24.860Z');
    assert.equal(parseServerTime('nonsense'), null);
    const local = new Date('2026-12-23T10:14:24.860Z');
    const ru = { 'notes.conflictCopyTitle': 'Версия с другого устройства, {{date}}' };
    const translate = (key, fallback, { date }) => (ru[key] ?? fallback).replace('{{date}}', date);
    assert.equal(
        conflictCopyTitle({ title: '', localTitle: '', savedAt: '2026-12-23T10:14:24.860000+00:00', language: 'ru', translate, now }),
        `↔ Версия с другого устройства, ${formatAppDateTime(local, 'ru', now)}`,
    );
    // i18n not ready yet: English, still readable.
    const en = conflictCopyTitle({ savedAt: '2026-12-23T10:14:24.860000+00:00', language: 'en', translate: () => undefined, now });
    assert.equal(en, `↔ Version from another device, ${formatAppDateTime(local, 'en', now)}`);
    assert.doesNotMatch(en, /T10:14|860000|\+00:00/);
    // A titled note keeps its title; the server title comes first.
    assert.equal(conflictCopyTitle({ title: 'Plan', localTitle: 'Old', savedAt: null, translate }), '↔ Plan');
    assert.equal(conflictCopyTitle({ title: '  ', localTitle: 'Old', translate }), '↔ Old');
    // No usable time: the moment the copy is made.
    assert.match(conflictCopyTitle({ savedAt: 'garbage', language: 'en', now }), /^↔ Version from another device, December 23, /);
});

// --- unlock result ---------------------------------------------------------------------------

test('an unlock counts readable notes and the ones still sealed', () => {
    const notes = [
        { title: 'Shopping', content: 'milk' },
        { title: '[Encrypted]', content: '[Encrypted]' },
        { title: '', content: 'Call Anna' },
        { title: 'Gone', content: 'x', deleted: true },
        { title: '', content: '', locked: true },
    ];
    assert.deepEqual(summarizeUnlock(notes), { readable: 2, unreadable: 2 });
    assert.equal(isUnreadableNote({ title: '[Encrypted]', content: '[Encrypted]' }), true);
    assert.equal(isUnreadableNote({ title: 'Encrypted notes', content: 'about [Encrypted] text' }), false);
});

const fakeSync = (syncing) => {
    const listeners = [];
    return {
        isSyncing: () => syncing,
        onSyncEnd: (listener) => { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); },
        end() { syncing = false; [...listeners].forEach((l) => l()); },
        listeners,
    };
};

test('the unlock count waits for the pull still saving notes', async () => {
    const sync = fakeSync(true);
    let settled = null;
    const waiting = waitForSyncSettled(sync.isSyncing, sync.onSyncEnd, 5000).then((value) => { settled = value; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, null, 'counting now would show only the notes saved so far');
    sync.end();
    await waiting;
    assert.equal(settled, true);
    assert.equal(sync.listeners.length, 0, 'no listener left behind');
});

test('an idle sync counts at once; a pass running past the limit gives no count', async () => {
    const idle = fakeSync(false);
    assert.equal(await waitForSyncSettled(idle.isSyncing, idle.onSyncEnd, 5000), true);
    const stuck = fakeSync(true);
    assert.equal(await waitForSyncSettled(stuck.isSyncing, stuck.onSyncEnd, 20), false);
    assert.equal(stuck.listeners.length, 0);
});

test('time left comes from how fast the bar really moved', () => {
    assert.equal(estimateSecondsLeft({ at: 0, progress: 8 }, { at: 1000, progress: 9 }), null, 'too early');
    // 10 points in 30 s, 80 points to go: about 4 minutes.
    assert.equal(estimateSecondsLeft({ at: 0, progress: 10 }, { at: 30000, progress: 20 }), 240);
    assert.deepEqual(roundTimeLeft(240), { unit: 'minutes', value: 4 });
    assert.deepEqual(roundTimeLeft(42), { unit: 'seconds', value: 50 });
    assert.deepEqual(roundTimeLeft(3), { unit: 'almost' });
});

// --- a network failure is known by what it is, not by its words ---------------------

const { isTransportFailure, isTranscriptionTransportFailure } = require(`${build}/transportFailure.js`);

test('axios transport failures are recognised by code, whatever the message says', () => {
    assert.equal(isTransportFailure({ code: 'ECONNABORTED', message: 'Zeitüberschreitung', request: {} }), true);
    assert.equal(isTransportFailure({ code: 'ERR_NETWORK', message: 'something odd' }), true);
    assert.equal(isTransportFailure({ code: 'ETIMEDOUT', message: '' }), true);
    assert.equal(isTransportFailure({ request: {}, code: 'ERR_BAD_OPTION_VALUE_X' }), true, 'sent, and nothing came back');
    assert.equal(isTransportFailure(Object.assign(new Error('Aborted'), { name: 'AbortError' })), true);
    assert.equal(isTransportFailure(new TypeError('Network request failed')), true);
    assert.equal(isTransportFailure('Transcription request timed out. Please try again.'), true);
    assert.equal(isTransportFailure('timeout of 6000ms exceeded'), true);
});

test('an answer from the server, a cancel or a plain bug is not a network failure', () => {
    assert.equal(isTransportFailure({ code: 'ECONNABORTED', response: { status: 504 } }), false);
    assert.equal(isTransportFailure({ request: {}, response: { status: 500 }, message: 'Network Error' }), false);
    assert.equal(isTransportFailure({ request: {}, code: 'ERR_CANCELED', message: 'canceled' }), false);
    assert.equal(isTransportFailure(new Error('Cannot read properties of undefined')), false);
    assert.equal(isTransportFailure('Transcription request failed (422)'), false);
    assert.equal(isTransportFailure(undefined), false);
});

test('"Could not verify the cloud AI provider" offline follows errorKind into the retry path', () => {
    // Wi-Fi without internet: /ai/provider cannot be asked. The text matches no
    // network pattern (and is translated), the kind says what happened.
    const providerUnavailable = { success: false, text: '', error: 'Could not verify the cloud AI provider. Try again later.', errorKind: 'network' };
    assert.equal(isTranscriptionTransportFailure(providerUnavailable), true);
    assert.equal(isTranscriptionTransportFailure({ success: false, text: '', error: 'Не удалось проверить облачный ИИ.', errorKind: 'network' }), true);
    assert.equal(isTranscriptionTransportFailure({ success: false, text: '', error: 'Network request failed' }), true);
    assert.equal(isTranscriptionTransportFailure({ success: false, text: '', error: 'Cloud AI permission required.', errorKind: 'cloudOff' }), false);
    assert.equal(isTranscriptionTransportFailure({ success: false, text: '', error: 'Transcription disabled' }), false);
    assert.equal(isTranscriptionTransportFailure({ success: false, text: '', error: 'insufficient_quota' }), false);
});

// --- a gateway restarting gets one quick second try (2026-12-24) -------------------

const { cloudRetryPause, retryAfterMs, CLOUD_RETRY_MAX_BYTES } = require(`${build}/transportFailure.js`);

test('a gateway unavailable for a moment is tried once more after a short pause', () => {
    const small = { transient: true, sizeBytes: 2e6, elapsedMs: 40000 };
    assert.equal(cloudRetryPause(small), 2500);
    // Retry-After is respected, never past 5 s; a date works too.
    assert.equal(cloudRetryPause({ ...small, retryAfter: '1' }), 1000);
    assert.equal(cloudRetryPause({ ...small, retryAfter: '0' }), 0);
    assert.equal(cloudRetryPause({ ...small, retryAfter: '120' }), 5000);
    const now = Date.parse('2026-12-24T10:00:00Z');
    assert.equal(cloudRetryPause({ ...small, retryAfter: 'Thu, 24 Dec 2026 10:00:03 GMT', now }), 3000);
    assert.equal(retryAfterMs('soon'), undefined);
    assert.equal(cloudRetryPause({ ...small, retryAfter: 'soon' }), 2500);
    // A huge upload that failed slowly is not repeated on a guess; one that failed fast is.
    const huge = CLOUD_RETRY_MAX_BYTES + 1;
    assert.equal(cloudRetryPause({ transient: true, sizeBytes: huge, elapsedMs: 30000 }), null);
    assert.equal(cloudRetryPause({ transient: true, sizeBytes: huge, elapsedMs: 800 }), 2500);
    // A 500, refused audio, a limit, a 413, a timeout: not transient, no second try.
    assert.equal(cloudRetryPause({ transient: false, sizeBytes: 100, elapsedMs: 10 }), null);
});

// --- "longer than the minutes left" is not "minutes used up" (2026-12-19) ---------

const { limitDetailOfBody, recordingOverBalance } = require(`${build}/transcriptionLimit.js`);

test('a recording longer than the balance is told apart from a used-up balance', () => {
    // The gateway's body for 2 of 3 free minutes left and a 4-minute recording.
    const longer = limitDetailOfBody({
        detail: 'Not enough transcription minutes left. Remaining: 120 seconds.',
        code: 'transcription_exhausted',
        meta: { reason: 'transcription_exhausted', remaining_seconds: 120, requested_seconds: 230, plan: 'free' },
    });
    assert.deepEqual(longer, { reason: 'transcription_exhausted', remainingSeconds: 120, requestedSeconds: 230 });
    assert.deepEqual(recordingOverBalance(longer), { left: '2', length: 4 });

    // Nothing left: the old "used up" copy stays.
    const usedUp = limitDetailOfBody({ code: 'transcription_exhausted', meta: { reason: 'transcription_exhausted', remaining_seconds: 0, plan: 'free' } });
    assert.equal(recordingOverBalance(usedUp), null);
    // Under a minute left is not "0 min".
    assert.deepEqual(recordingOverBalance({ reason: 'transcription_exhausted', remainingSeconds: 40, requestedSeconds: 95 }), { left: '<1', length: 2 });
    // The shown length is never at or under what is left.
    assert.deepEqual(recordingOverBalance({ reason: 'transcription_exhausted', remainingSeconds: 179, requestedSeconds: 181 }), { left: '2', length: 4 });
});

test('without figures in the refusal, the known balance decides and the length is left out', () => {
    const bare = limitDetailOfBody({ detail: 'Not enough transcription minutes left.', code: 'transcription_exhausted' });
    assert.deepEqual(recordingOverBalance(bare, 150), { left: '2', length: null });
    assert.equal(recordingOverBalance(bare, 0), null);
    assert.equal(recordingOverBalance(bare, undefined), null);
    // Other refusals are not about the recording's length.
    assert.equal(recordingOverBalance({ reason: 'guest_budget_exhausted', remainingSeconds: 120 }), null);
    assert.equal(recordingOverBalance({ reason: 'llm_tokens_exhausted', remainingSeconds: 120 }), null);
    // Not longer after all (another device spent in between): no figures to show.
    assert.equal(recordingOverBalance({ reason: 'transcription_exhausted', remainingSeconds: 120, requestedSeconds: 100 }), null);
    assert.deepEqual(limitDetailOfBody(null), { reason: undefined, remainingSeconds: undefined, requestedSeconds: undefined });
});

// --- a usage limit vs. any other 403 ------------------------------------------------

test('only the gateway\'s limit refusals count as a usage limit, not every "403"', () => {
    // Answered by the limit sheet: no error dialog of the screen's own.
    assert.equal(isUsageLimitError(new limit.UsageLimitError('llm_tokens_exhausted')), true);
    assert.equal(isUsageLimitError(new limit.UsageLimitError()), true, 'an old server sends no reason');
    assert.equal(isUsageLimitError('Usage limit reached'), true, 'TranscriptionService on a 403');
    for (const reason of ['transcription_exhausted', 'llm_tokens_exhausted', 'guest_budget_exhausted', 'guest_unverified']) {
        assert.equal(isUsageLimitError({ message: 'refused', reason }), true, reason);
        assert.equal(isUsageLimitError(`Transcription request failed (403): ${reason}`), true, `${reason} in the text`);
    }
    assert.equal(isUsageLimitError('Not enough transcription minutes left. Remaining: 12 seconds.'), true);
    assert.equal(isUsageLimitError('You have reached the trial prompt usage limit.'), true);
    assert.equal(isUsageLimitError('Free transcription without an account is paused for today. Sign in to keep transcribing.'), true);

    // Ordinary errors with their own words.
    assert.equal(isUsageLimitError('API Error: 403 - {"error":{"message":"Invalid API key"}}'), false, 'a custom AI key');
    assert.equal(isUsageLimitError(new Error('LLM API error: 403')), false);
    assert.equal(isUsageLimitError({ message: 'refused', reason: 'account_required' }), false);
    assert.equal(isUsageLimitError('Cloud AI permission required.'), false, 'consent');
    assert.equal(isUsageLimitError('Request failed with status code 403'), false);
    assert.equal(isUsageLimitError('insufficient_quota'), false);
    assert.equal(isUsageLimitError(undefined), false);
    assert.equal(isUsageLimitError(''), false);
});

test('a 403 that is not a limit reads as plain words, not "Something went wrong"', () => {
    assert.match(getErrorMessage(new Error('LLM API error: 403')), /available for your account/);
    assert.match(describeServerStatus(403), /signed in/);
});

test('an audio file too large to keep, or a Java OutOfMemoryError, is said in words in every language', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, '../src/i18n/locales');
    const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8'));
    // The dialog of the report: the raw native rejection, never shown as it is.
    const report = "Call to function 'ExponentFileSystem.writeAsStringAsync' has been rejected.\n→ Caused by: java.lang.OutOfMemoryError: Failed to allocate a 153600376 byte allocation with 25165824 free bytes";
    assert.equal(getErrorMessage(new Error(report)), en.errors.outOfMemory);
    assert.equal(getErrorMessage({ code: 'audio_too_large', message: 'audio_too_large' }), en.errors.audioTooLarge);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const locale = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        for (const copy of [locale.errors?.audioTooLarge, locale.errors?.outOfMemory, locale.shareIntake?.tooLarge]) {
            assert.ok(typeof copy === 'string' && copy.trim().length > 0, `${file} lacks the copy`);
            assert.doesNotMatch(copy, /OutOfMemory|audio_too_large/);
            if (file === 'ar.json') assert.match(copy, /^[\u0600-\u06FF]/);
        }
        assert.match(locale.shareIntake.tooLarge, /\{\{size\}\}[\s\S]*\{\{limit\}\}/, `${file} shareIntake.tooLarge keeps the sizes`);
        if (file !== 'en.json') assert.notEqual(locale.errors.audioTooLarge, en.errors.audioTooLarge, `${file} is not translated`);
    }
});

test('a note the phone could not store is said in words in every language, a full disk by name', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, '../src/i18n/locales');
    const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8'));
    const { LocalSaveError, isLocalSaveError } = require('../.test-build/errorPaths/localSaveError.js');
    // As expo-sqlite words it.
    const full = new LocalSaveError(new Error("Call to function 'NativeStatement.runAsync' has been rejected.\n→ Caused by: Error code 13: database or disk is full"));
    assert.equal(getErrorMessage(full), en.errors.storageFull);
    assert.equal(getErrorMessage(new LocalSaveError(new Error('database is locked'))), en.errors.localSaveFailed);
    assert.equal(getErrorMessage(new LocalSaveError(null)), en.errors.localSaveFailed);
    assert.ok(isLocalSaveError(full) && !isLocalSaveError(new Error('Note not found')) && !isLocalSaveError(null));
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const locale = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        for (const [copy, english] of [
            [locale.errors.storageFull, en.errors.storageFull],
            [locale.errors.localSaveFailed, en.errors.localSaveFailed],
            [locale.edit.saveFailed.kept, en.edit.saveFailed.kept],
        ]) {
            assert.ok(typeof copy === 'string' && copy.trim().length > 0, `${file} lacks the copy`);
            if (file !== 'en.json') assert.notEqual(copy, english, `${file} is not translated`);
        }
    }
});
