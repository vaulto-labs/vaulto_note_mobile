// Regression tests for the 2026-11-19 UX audit fixes that have pure logic:
// sign-in return to "Ask", paywall fine-print contrast, recovery/export/paywall copy.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const authReturn = require('../.test-build/uxAudit/utils/authReturn.js');
const theme = require('../.test-build/uxAudit/theme/colors.js');

test('sign-in from Ask returns to Ask with the question draft', () => {
    authReturn.rememberAuthReturn('AskNotes', 'What did I plan?');
    const target = authReturn.takeAuthReturn();
    assert.deepStrictEqual(
        authReturn.planAfterSignIn(target, ['NotesList', 'AskNotes', 'SignIn']),
        { kind: 'back', screen: 'AskNotes' },
    );
    assert.strictEqual(authReturn.takeAuthReturnDraft(), 'What did I plan?');
    // Read once.
    assert.strictEqual(authReturn.takeAuthReturn(), null);
    assert.strictEqual(authReturn.takeAuthReturnDraft(), '');
});

test('stack replaced meanwhile (terms acceptance): rebuild library + Ask', () => {
    assert.deepStrictEqual(
        authReturn.planAfterSignIn('AskNotes', ['LegalAcceptance']),
        { kind: 'reset', routes: [{ name: 'NotesList' }, { name: 'AskNotes' }] },
    );
});

test('sign-in asked by an AI action in a note returns to that note, or the library', () => {
    assert.deepStrictEqual(
        authReturn.planAfterSignIn('NoteEdit', ['NotesList', 'NoteEdit', 'SignIn']),
        { kind: 'back', screen: 'NoteEdit' },
    );
    // Which note is unknown once the stack was replaced: never an empty editor.
    assert.deepStrictEqual(authReturn.planAfterSignIn('NoteEdit', ['LegalAcceptance']), { kind: 'default' });
});

test('no remembered screen, or the user backed out: usual destination', () => {
    assert.deepStrictEqual(authReturn.planAfterSignIn(null, ['NotesList', 'SignIn']), { kind: 'default' });
    authReturn.rememberAuthReturn('AskNotes', 'q');
    authReturn.clearAuthReturn();
    assert.strictEqual(authReturn.takeAuthReturn(), null);
    assert.strictEqual(authReturn.takeAuthReturnDraft(), '');
});

const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
};
// An rgba() wash over an opaque background, as drawn.
const over = (bg, rgba) => {
    const [r, g, b, a] = rgba.match(/[\d.]+/g).map(Number);
    return `#${[r, g, b].map((c, i) => Math.round(parseInt(bg.slice(1 + i * 2, 3 + i * 2), 16) * (1 - a) + c * a)
        .toString(16).padStart(2, '0')).join('')}`;
};

test('paywall fine print (terms, dates) is at least 4.5:1 in both themes', () => {
    for (const scheme of ['light', 'dark']) {
        theme.setColorScheme(scheme);
        const c = theme.colors;
        for (const bg of [c.background, c.surface, over(c.background, c.primaryLight)]) {
            const ratio = contrast(c.textFinePrint, bg);
            assert.ok(ratio >= 4.5, `${scheme}: textFinePrint on ${bg} is ${ratio.toFixed(2)}:1`);
        }
    }
    theme.setColorScheme('light');
});

test('paywall styles no longer draw terms or dates with faint tokens', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/screens/PaywallScreen.tsx'), 'utf8');
    for (const style of ['termsText', 'trialNoticeText', 'includedLabel', 'legalLink']) {
        const block = src.slice(src.indexOf(`    ${style}: {`), src.indexOf('},', src.indexOf(`    ${style}: {`)));
        assert.match(block, /colors\.textFinePrint/, style);
    }
});

const LOCALES = ['en', 'ru', 'es', 'fr', 'de', 'zh', 'ja', 'pt', 'ar', 'hi'];
const locales = Object.fromEntries(LOCALES.map((lang) => [
    lang,
    JSON.parse(fs.readFileSync(path.join(__dirname, `../src/i18n/locales/${lang}.json`), 'utf8')),
]));
const get = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

const AUDIT_KEYS = [
    'settings.recovery.requestedIcloud', 'settings.recovery.requestedGoogle', 'settings.recovery.onDeviceOnly',
    'settings.recovery.explainRequested', 'settings.recovery.backupTip',
    'settings.sync.keyRequestedIcloud', 'settings.sync.keyRequestedGoogle',
    'notes.tagNoResults', 'notes.tagEmpty', 'notes.tagSearchAll', 'notes.tagShowAll',
    'data.exportAudioAsk', 'data.exportVoiceOnlyCount', 'data.exportDesc', 'data.importDesc',
    'localAI.downloadStopped', 'dayRecap.settingNeedsDownload', 'auth.benefitMinutes', 'data.exportSkippedProtectedCount',
    'data.exportSkippedLockedCount', 'data.exportNothingReadable',
    'paywall.ctaTrialThen', 'paywall.ctaSubscribe', 'paywall.ctaSubscribeOffer',
    'paywall.planYearlyPro', 'paywall.planMonthlyPro', 'paywall.purchaseWelcomeTitle', 'paywall.purchaseDoneTitle',
    'paywall.purchaseActivated', 'paywall.purchaseSyncing', 'paywall.purchaseFailed',
    'paywall.restoredTitle', 'paywall.restoreDoneTitle', 'paywall.restoredActive', 'paywall.restoredSyncing',
    'paywall.restoreNoActive', 'paywall.restoreFailed',
    'aux.verificationSentTo', 'aux.verificationCheckFailed', 'settings.ui.saveRecoveryFirst',
    'notify.askTitle', 'notify.askReminder', 'notify.askDigest', 'notify.askContinue',
];

test('every audit-fix string exists in every locale, with the same placeholders', () => {
    for (const key of AUDIT_KEYS) {
        const placeholders = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort().join();
        const en = get(locales.en, key);
        assert.strictEqual(typeof en, 'string', `en ${key}`);
        for (const lang of LOCALES) {
            const value = get(locales[lang], key);
            assert.strictEqual(typeof value, 'string', `${lang} ${key}`);
            assert.strictEqual(placeholders(value), placeholders(en), `${lang} ${key} placeholders`);
        }
    }
});

test('recovery-key copy no longer promises that a new phone opens the notes by itself', () => {
    for (const lang of LOCALES) {
        const recovery = get(locales[lang], 'settings.recovery');
        for (const gone of ['inGoogle', 'inIcloud', 'explainBackup', 'enableBackupTip', 'bannerGoogle', 'bannerIcloud']) {
            assert.strictEqual(recovery[gone], undefined, `${lang} settings.recovery.${gone}`);
        }
        assert.strictEqual(get(locales[lang], 'settings.sync.keyInGoogle'), undefined, lang);
        assert.strictEqual(get(locales[lang], 'settings.sync.keyInIcloud'), undefined, lang);
    }
    const en = locales.en.settings;
    assert.doesNotMatch(JSON.stringify([en.recovery, en.sync]), /by themselves|automatically/i);
    // Sign-out: a device backup is a possibility, not a promise.
    assert.doesNotMatch(en.ui.saveRecoveryFirst, /the key is restored/);
});

test('the handwritten-note entry, the drawing AI hint and the on-device line exist in every locale', () => {
    const keys = ['a11y.newHandwrittenNote', 'drawing.aiHint', 'drawing.ai.onDevice'];
    for (const lang of LOCALES) {
        for (const key of keys) {
            const value = get(locales[lang], key);
            assert.strictEqual(typeof value, 'string', `${lang} ${key}`);
            assert.ok(value.trim().length > 0, `${lang} ${key}`);
        }
        // The hint names the same button the header shows.
        assert.match(get(locales[lang], 'drawing.aiHint'), /✨/, lang);
    }
    // The launcher shortcut has its labels in every Android locale too.
    const res = path.join(__dirname, '../android/app/src/main/res');
    for (const lang of LOCALES) {
        const dir = lang === 'en' ? 'values' : `values-${lang}`;
        const xml = fs.readFileSync(path.join(res, dir, 'strings.xml'), 'utf8');
        for (const name of ['shortcut_ink_short', 'shortcut_ink_long']) {
            assert.match(xml, new RegExp(`<string name="${name}">[^<]+</string>`), `${dir} ${name}`);
        }
    }
    const shortcuts = fs.readFileSync(path.join(res, 'xml/shortcuts.xml'), 'utf8');
    assert.match(shortcuts, /android:data="vaultonote:\/\/ink"/);
});

// 2026-12-17 explore run: on a 411dp phone the drawing header (✕ … AI, Done)
// overflowed: AI was cut off and Done was off screen, so a drawing could only
// be discarded. The layout is now counted from the buttons, not a width threshold.
const headerLayout = require('../.test-build/uxAudit/drawing/drawingHeaderLayout.js');
const doneLabels = ['Done', 'Готово', 'Fertig', 'تم', '完了', 'Terminé', 'Listo', 'Concluído', 'पूर्ण', '完成'];

/** Rendered width of the header the layout asks for (mirrors the styles in DrawingEditor). */
const renderedHeaderWidth = ({ fontScale, doneLabel, inlineTools, recording }, layout) => {
    const { DRAWING_HEADER_BUTTON: button, DRAWING_HEADER_GAP: gap, DRAWING_HEADER_PADDING: padding } = headerLayout;
    const fixed = inlineTools ? 4 : 5; // ✕, Undo, Redo, ⌃, AI
    const actions = layout.actionsInHeader ? 4 + (recording ? 2 : 0) : 0;
    const icons = fixed + actions;
    const done = layout.labelDone
        ? 40 + require('../.test-build/uxAudit/utils/toolbarLayout.js').estimateLabelWidth(doneLabel, 15 * Math.max(1, fontScale))
        : button;
    // Children: icons, spacer, Done.
    return 2 * padding + icons * button + done + (icons + 1) * gap;
};

test('drawing header: Close and Done always fit, 320–900dp, large text, every language', () => {
    for (let width = 320; width <= 900; width += 1) {
        for (const fontScale of [0.85, 1, 1.3, 2]) {
            for (const doneLabel of doneLabels) {
                for (const recording of [false, true]) {
                    const input = { width, fontScale, doneLabel, inlineTools: false, recording };
                    const layout = headerLayout.drawingHeaderLayout(input);
                    assert.ok(
                        renderedHeaderWidth(input, layout) <= width,
                        `overflow at ${width}dp, font ×${fontScale}, "${doneLabel}", recording ${recording}`,
                    );
                }
            }
        }
    }
    assert.ok(headerLayout.drawingHeaderMinWidth() <= 320);
});

test('drawing header: a 411dp phone moves the actions to the tool row; a tablet keeps them', () => {
    const phone = headerLayout.drawingHeaderLayout({ width: 411, fontScale: 1, doneLabel: 'Done', inlineTools: false, recording: true });
    assert.deepStrictEqual(phone, { actionsInHeader: false, labelDone: true });
    const tablet = headerLayout.drawingHeaderLayout({ width: 800, fontScale: 1, doneLabel: 'Готово', inlineTools: false, recording: true });
    assert.deepStrictEqual(tablet, { actionsInHeader: true, labelDone: true });
    // At 320dp with 200% text the word no longer fits next to the fixed buttons: ✓ instead.
    const tiny = headerLayout.drawingHeaderLayout({ width: 320, fontScale: 2, doneLabel: 'Terminé', inlineTools: false, recording: true });
    assert.deepStrictEqual(tiny, { actionsInHeader: false, labelDone: false });
    // Inline tools (≥1250dp) always keep the actions in the header.
    assert.strictEqual(headerLayout.drawingHeaderLayout({ width: 1300, fontScale: 1, doneLabel: 'Done', inlineTools: true, recording: true }).actionsInHeader, true);
});

// 2026-12-18 tablet run: at 617dp portrait the tool row scrolled with no sign of
// it and the palette was cut off at the edge. 600–850dp tablets now split it in two.
const toolRow = require('../.test-build/uxAudit/drawing/drawingToolRowLayout.js');

test('drawing tool row: every tool and colour is on screen on 600–850dp tablets', () => {
    // Mirrors the styles in DrawingEditor (toolButton, sizeButton, swatchButton, paletteDivider, toolRowContent).
    assert.strictEqual(toolRow.SINGLE_ROW_WIDTH, 16 + 9 * 40 + 11 * 36 + 3 * 13 + 22 * 2);
    for (let width = 600; width <= 1400; width += 1) {
        const { twoRows } = toolRow.drawingToolRowLayout({ width, tablet: true });
        const widest = twoRows ? Math.max(toolRow.TOOLS_ROW_WIDTH, toolRow.OPTIONS_ROW_WIDTH) : toolRow.SINGLE_ROW_WIDTH;
        assert.ok(widest <= width, `cut off at ${width}dp`);
        // Two rows only where one does not fit: wide tablets keep the single row.
        assert.strictEqual(twoRows, width < toolRow.SINGLE_ROW_WIDTH, `${width}dp`);
    }
    // 600 and 700dp portrait split; the same tablets in landscape (≥ 960dp) keep one row.
    assert.strictEqual(toolRow.drawingToolRowLayout({ width: 600, tablet: true }).twoRows, true);
    assert.strictEqual(toolRow.drawingToolRowLayout({ width: 700, tablet: true }).twoRows, true);
    assert.strictEqual(toolRow.drawingToolRowLayout({ width: 960, tablet: true }).twoRows, false);
    // Phones keep the one scrolling row, portrait and landscape.
    for (const width of [320, 360, 411, 430, 800, 900]) {
        assert.strictEqual(toolRow.drawingToolRowLayout({ width, tablet: false }).twoRows, false, `${width}dp phone`);
    }
});

test('drawing tool row: the styles the layout counts have not changed', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/drawing/DrawingEditor.tsx'), 'utf8');
    assert.match(src, /toolButton: \{ width: 40,/);
    assert.match(src, /sizeButton: \{ width: 36,/);
    assert.match(src, /swatchButton: \{ width: 36,/);
    assert.match(src, /paletteDivider: \{ width: StyleSheet\.hairlineWidth, height: 26, backgroundColor: colors\.border, marginHorizontal: 6 \}/);
    assert.match(src, /toolRowContent: \{[^}]*paddingHorizontal: 8, gap: 2 \}/);
});

test('an exactly-600dp window that arrives as 599.99997dp still counts as a tablet', () => {
    const { isTabletWindow } = require('../.test-build/uxAudit/utils/tabletWindow.js');
    assert.strictEqual(isTabletWindow(1080 / 1.8000001, 2340 / 1.8000001), true);
    assert.strictEqual(isTabletWindow(600, 960), true);
    assert.strictEqual(isTabletWindow(599, 960), false);
    assert.strictEqual(isTabletWindow(411, 891), false);
});

// 2026-12-18: a drawing opened by a link while the app was on the list sometimes took
// no strokes: the native ink layer's config was sent before its view was mounted and lost.
test('native ink layer config is retried until the view takes it', async () => {
    const { createNativeLayerSync } = require('../.test-build/uxAudit/drawing/nativeLayerSync.js');
    const timers = [];
    const logs = [];
    let calls = 0;
    let failUntil = 2;
    const sync = createNativeLayerSync(() => {
        calls += 1;
        return calls <= failUntil ? Promise.reject(new Error('Unable to find the view')) : Promise.resolve();
    }, { delays: [10, 20, 30], schedule: (run, ms) => { timers.push({ run, ms }); return timers.length; }, unschedule: () => undefined, log: (m) => logs.push(m) });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    sync.push();
    await flush();
    assert.strictEqual(timers.length, 1);
    timers.shift().run();
    await flush();
    assert.strictEqual(timers.length, 1);
    assert.strictEqual(timers[0].ms, 20);
    timers.shift().run();
    await flush();
    assert.strictEqual(calls, 3);
    assert.strictEqual(timers.length, 0);
    assert.ok(logs.some((m) => m.includes('after 2 failed')));

    // A newer push supersedes a pending retry; cancel drops it.
    calls = 0; failUntil = 99;
    sync.push();
    await flush();
    const stale = timers.shift();
    sync.push();
    await flush();
    stale.run();
    assert.strictEqual(calls, 2);
    sync.cancel();
    timers.shift().run();
    await flush();
    assert.strictEqual(calls, 2);

    // Gives up after the last delay; nothing to send means nothing to retry.
    const quiet = createNativeLayerSync(() => null, { schedule: () => assert.fail('no retry') });
    quiet.push();
    const doomed = createNativeLayerSync(() => Promise.reject(new Error('x')), { delays: [1], schedule: (run) => { timers.push({ run }); return 1; }, log: (m) => logs.push(m) });
    doomed.push();
    await flush();
    timers.shift().run();
    await flush();
    assert.strictEqual(timers.length, 0);
    assert.ok(logs.some((m) => m.includes('gave up after 2 attempts')));
});

test('language search: the first tap on a result picks it with the keyboard open', () => {
    // The modal is a child of the Settings ScrollView for the JS responder: every
    // ScrollView between the row and the root must let handled taps through.
    const settings = fs.readFileSync(path.join(__dirname, '../src/screens/SettingsScreen.tsx'), 'utf8');
    const selector = fs.readFileSync(path.join(__dirname, '../src/components/SearchableLanguageSelector.tsx'), 'utf8');
    const settingsScroll = settings.slice(settings.indexOf('<ScrollView'), settings.indexOf('contentContainerStyle={[styles.scrollContent'));
    assert.match(settingsScroll, /keyboardShouldPersistTaps="handled"/);
    assert.ok(settings.indexOf('<ScrollView') < settings.indexOf('<SearchableLanguageSelector'));
    assert.match(selector, /<FlatList[\s\S]*keyboardShouldPersistTaps="handled"/);
});

test('the paywall minutes line means speech to text in every language, not "with Vaulto AI"', () => {
    for (const lang of LOCALES) {
        const line = get(locales[lang], 'aux.minsMonthTranscription');
        assert.match(line, /\{\{minutes\}\}/, lang);
        assert.doesNotMatch(line, /Vaulto AI/, lang);
    }
});

test('Arabic paywall subtitle starts with Arabic, so it is laid out right to left', () => {
    // A paragraph takes its direction from its first strong letter: "Vaulto Pro: …"
    // put the Arabic sentence in a left-to-right line with the colon in the wrong place.
    const subtitle = get(locales.ar, 'paywall.subtitle');
    const firstStrong = subtitle.match(/[A-Za-z\u0600-\u06FF]/)[0];
    assert.match(firstStrong, /[\u0600-\u06FF]/, subtitle);
});

test('Arabic lines that mix in Latin words still start with Arabic, so they are laid out right to left', () => {
    // "Whisper · …", "Vaulto · …", "Pro مجاني …": the first strong letter set the
    // line left to right and the Arabic read scrambled around the dot. Placeholders
    // and markup do not count; all-Latin values (brand names, an email) are left alone.
    const bad = [];
    const walk = (node, key) => {
        if (typeof node === 'string') {
            const text = node.replace(/\{\{[^}]*\}\}/g, '').replace(/<[^>]*>/g, '');
            if (!/[\u0600-\u06FF]/.test(text)) return;
            const first = text.match(/[A-Za-z\u00C0-\u024F\u0600-\u06FF\u200E\u200F]/)[0];
            if (!/[\u0600-\u06FF\u200F]/.test(first)) bad.push(`${key}: ${node}`);
            return;
        }
        if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, key ? `${key}.${k}` : k);
    };
    walk(locales.ar, '');
    assert.deepEqual(bad, []);
});

test('Arabic reset-encryption warnings are translated', () => {
    for (const key of ['aux.resetEncryptionWarn1', 'aux.resetEncryptionWarn3']) {
        assert.match(get(locales.ar, key), /[\u0600-\u06FF]/, key);
        assert.doesNotMatch(get(locales.ar, key), /[A-Za-z]{3}/, key);
    }
});

test('phone drawing row: every tool and swatch fits, down to narrow phones', () => {
    for (const width of [340, 360, 393, 412, 430]) {
        const count = toolRow.phoneSwatchCount(width);
        assert.ok(count >= 2, `${width}: ${count} swatches`);
        assert.ok(toolRow.phoneRowWidth(count) <= width, `${width}: the row needs ${toolRow.phoneRowWidth(count)}dp`);
    }
});

test('the timer digits are not cut by the line under them; a new text size reaches an unedited note', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(read('src/components/VoiceRecorder.tsx'), /timerCompactLarge: \{[^}]*lineHeight: 36/);
    assert.match(read('src/components/RichTextEditor.tsx'), /pageStyleStaleRef\.current/);
});

// How it behaves: tests/onlyOnDevice.test.cjs.
test('"Only on this device" is taken back when no model is chosen; "use the cloud" turns the cloud on', () => {
    const settings = fs.readFileSync(path.join(__dirname, '../src/screens/SettingsScreen.tsx'), 'utf8');
    assert.match(settings, /if \(revertToCloudRef\.current\) void takeChoiceBack\(revertToCloudRef\.current\);/);
    assert.match(settings, /const useCloudAgain = async \(\) => \{[^}]*handleTogglePrivateMode\(false\);\s*await toggleCloudAI\(true\);/);
});
