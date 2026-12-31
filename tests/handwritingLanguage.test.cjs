// The language handwriting is read in is chosen apart from the app's language.
// Covers the choice itself, what counts as an up-to-date reading of a drawing,
// and downloads that fail: the previous language must stay in use.
// Run: npm run test:handwriting-language
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const compiled = new Map();
const compile = (file) => {
    if (!compiled.has(file)) {
        compiled.set(file, ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        }).outputText);
    }
    return compiled.get(file);
};
function load(file, imports = {}, globals = {}) {
    const code = compile(file);
    const exports = {};
    vm.runInNewContext(code, {
        exports,
        require: (name) => {
            if (name in imports) return imports[name];
            throw Error(`Unexpected dependency ${name}`);
        },
        console, setTimeout, clearTimeout, setInterval, clearInterval, ...globals,
    }, { filename: file });
    return exports;
}

/** Text recognizer codes from ML Kit's "Base models" page, 24 Dec 2026. */
const ML_KIT_TAGS = new Set(`
    aa-Latn abs-Latn-ID ace-Latn-ID act-Latn-NL af am an-Latn-ES anw-Latn-NG ar as awa-Deva-IN az-Latn-AZ
    bah-Latn-BS bar-Latn-AT bcq-Latn-ET be ber-Latn bew-Latn-ID bfy-Deva-IN bfz-Deva-IN bg bgc-Deva-IN bgq-Deva-IN
    bgq-Deva-PK bgx-Latn-TR bgz-Latn-ID bhb-Deva bho-Deva-IN bi-Latn-VU bik-Latn-PH bjj-Deva-IN bjn-Latn-ID bn
    bn-Latn bo-Tibt bom-Latn-NG brx-Deva brx-Latn bs bto-Latn-PH btz-Latn-ID bzc-Latn-MG ca ceb-Latn cgg-Latn-UG
    ch-GU cjk-Latn-CD co-Latn cps-Latn-PH crs-Latn-SC cs cy cyo-Latn-PH da de de-AT de-BE de-CH de-DE de-LU
    dnj-Latn-CI doi-Deva doi-Latn drs-Latn-ET drt-Latn-NL dsb-DE el en en-AU en-CA en-GB en-IN en-KE en-NG en-PH
    en-US en-ZA eo es es-AR es-ES es-MX es-US et et-EE eu eu-ES ext-Latn-ES fa fan-Latn-GQ fi fil-Latn fj-FJ fo-FO
    fr fr-002 fr-BE fr-CA fr-CH fr-FR fy ga gax-Latn-ET gay-Latn-ID gbm-Deva-IN gcr-Latn-GF gd-Latn gd-Latn-GB
    gdx-Deva-IN gju-Deva gl gl-ES gos-Latn-NL gpe-Latn-GH gsw-CH gu gu-Latn gv gyn-Latn haq-Latn-TZ haw-Latn
    hdy-Latn he hi hi-Latn hif-Deva hil-Latn-PH hmn-Latn hne-Deva-IN hni-Latn-CN ho-Latn-PG hoj-Deva-IN hr
    hrx-Latn-BR ht hu hy id igb-Latn-NG ii-Latn ilo-Latn-PH is it it-CH it-IT ium-Latn-CN ja jam-Latn-JM
    jax-Latn-ID jbo-Latn jv-Latn ka kde-Latn-TZ kfr-Deva-IN kfy-Deva-IN kge-Latn-ID kha-Latn-IN kj-Latn kk kl km
    kmb-Latn-AO kmz-Latn kn kn-Latn ko kok kok-IN kok-Latn kru-Deva-IN ks-Deva ks-Latn ksh-Latn-DE ktb-Latn
    ktu-Latn-CD ku-Latn kw-Latn-GB ky-Cyrl la lad-Latn-BA laj-Latn-UG lb led-Latn-CD lld-Latn-IT lmn-Deva lo
    lon-Latn-MW lt luy-Latn-KE lv mad-Latn-ID mag-Deva-IN mai-IN mai-Latn mas-Latn-KE max-Latn-ID mdh-Latn-PH
    mel-Latn-MY meo-Latn-MY mfb-Latn-ID mfp-Latn-ID mg mi-Latn min-Latn-ID mk ml ml-Latn mn-Cyrl mni-Latn
    mqy-Latn-ID mr mr-IN mr-Latn mrw-Latn-PH ms ms-BN ms-MY msi-Latn-MY mt mtr-Deva-IN mui-Latn-ID mup-Deva-IN
    mve-Deva-PK mwr-Deva-IN mww-Latn-CN my myx-Latn-UG nah-Latn nap-Latn-IT ndc-Latn-ZW ne ne-IN ne-Latn ne-NP
    new-Deva-NP ng-Latn-NA nga-Latn-CD niq-Latn-KE nl-BE nl-NL nn-NO no noe-Deva-IN nr-ZA nso ny nym-Latn-TZ
    nyo-Latn-UG oc-Latn-FR oj-Latn olo-Latn-RU om or or-Latn pa pa-Latn pag-Latn-PH pam-Latn-PH pap-Latn
    pcc-Latn-CN pcd-Latn-BE pcm-Latn-NG pko-Latn-KE pl pms-Latn-IT pmy-Latn-ID pov-Latn-GW prk-Latn-MM pse-Latn-ID
    pt pt-002 pt-BR pt-PT qu-PE quc-Latn rcf-Latn-RE rkt-Deva-IN rm-CH rn-BI ro-RO ru rwr-Deva-IN sa-Deva-IN
    sa-Latn sat-Deva sat-Latn sc-Latn-IT sck-Deva-IN sco-Latn-GB sd-Deva sd-Latn sdc-Latn-IT sg-CF sgc-Latn-KE
    sgj-Deva-IN sgs-Latn-LT si sk skg-Latn-MG sl sm sn-Latn so sq sr-Cyrl sr-Latn-RS ss-SZ stv-Latn su-Latn
    suk-Latn-TZ sv-FI sv-SE sw swv-Deva-IN sxu-Latn-DE syl-Latn ta ta-Latn tdx-Latn-MG te te-Latn tet-Latn-TL
    tg-Cyrl th ti tk-Latn tn-BW tpi tr-TR trf-Latn-TT trp-Latn ts tsg-Latn-PH tum-Latn-MW tuv-Latn-KE twd-Latn-NL
    uk unr-Deva-IN unr-Latn ur ur-Latn ur-PK uz-Latn vel-Latn-NL vep-Latn-RU vi vkt-Latn-ID wa-Latn-BE wbr-Deva-IN
    wry-Deva-IN xh xmm-Latn-ID xnr-Deva-IN ymm-Latn-SO za-Latn-CN zh-Hani zh-Hani-CN zh-Hani-HK zh-Hani-TW zu
    zyj-Latn-CN
`.trim().split(/\s+/));

const languages = load('src/drawing/handwritingLanguages.ts');
const handwriting = load('src/drawing/handwriting.ts');
const { SAME_AS_APP } = languages;
const KEY = 'vaulto_handwriting_language_v1';

const stroke = (x) => ({ tool: 'ballpoint', color: '#111111', size: 2, points: [x, 50, 0.5, x + 10, 20, 0.5, x + 20, 50, 0.5] });
const ink = [stroke(10), stroke(35)];
const sig = handwriting.inkSignature(ink);
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** Objects made inside the vm have another realm's prototypes. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The real recognizer.ts over a fake device: `ready` models, downloads settled by hand. */
function device({ appLanguage = 'ru', stored = null, ready = ['ru'], offline = false } = {}) {
    const d = {
        ready: new Set(ready), offline, storage: new Map(stored ? [[KEY, stored]] : []),
        i18n: { language: appLanguage }, downloads: [], reads: [], ticks: [], limits: [],
    };
    d.native = {
        inkModelStatus: async (tag) => (d.ready.has(tag) ? 'ready' : 'missing'),
        downloadInkModel: (tag) => new Promise((resolve, reject) => {
            d.downloads.push({ tag, ok: () => { d.ready.add(tag); resolve(true); }, no: () => resolve(false), crash: () => reject(Error('gone')) });
        }),
        recognizeInk: async (tag, lines) => { d.reads.push(tag); return lines.map(() => `read as ${tag}`); },
    };
    d.r = load('src/drawing/recognizer.ts', {
        '@react-native-async-storage/async-storage': { default: {
            getItem: async (key) => d.storage.get(key) ?? null,
            setItem: async (key, value) => { d.storage.set(key, value); },
        }, __esModule: true },
        i18next: { default: d.i18n, __esModule: true },
        '../../modules/ink-input': { inkRecognizer: d.native },
        '../utils/connectivity': { isDeviceOffline: async () => d.offline },
        './handwriting': handwriting,
        './handwritingLanguages': languages,
    }, {
        setInterval: (fn) => d.ticks.push(fn), clearInterval: () => {},
        setTimeout: (fn) => d.limits.push(fn), clearTimeout: () => {},
    });
    return d;
}

test('every language offered has a model ML Kit publishes, once, under its own name', () => {
    const list = languages.HANDWRITING_LANGUAGES;
    assert.equal(ML_KIT_TAGS.size, 361);
    assert.deepEqual(plain(list.filter((item) => !ML_KIT_TAGS.has(item.key))), []);
    assert.equal(new Set(list.map((item) => item.key)).size, list.length);
    assert.equal(new Set(list.map((item) => item.native)).size, list.length);
    for (const app of ['en', 'ru', 'de', 'es', 'fr', 'pt', 'ja', 'zh', 'hi', 'ar']) {
        const tag = languages.handwritingTagFor(SAME_AS_APP, app);
        assert.ok(list.some((item) => item.key === tag), `${app} → ${tag} is on the list`);
    }
});

test('by default writing is read in the app language, and follows it', async () => {
    const d = device();
    await settle();
    assert.equal(d.r.handwritingTag(), 'ru');
    d.i18n.language = 'pt-BR';
    assert.equal(d.r.handwritingTag(), 'pt-BR');
    d.i18n.language = 'xx';
    assert.equal(d.r.handwritingTag(), 'en-US');
});

test('a stored choice is used instead of the app language; an unknown one is ignored', async () => {
    const d = device({ stored: 'en-US', ready: ['en-US'] });
    // Asked before the stored choice has been read: it is waited for.
    assert.deepEqual(plain(await d.r.recognizeDrawing(ink)), { sig, text: 'read as en-US', lang: 'en-US' });
    assert.deepEqual(d.reads, ['en-US']);
    const bad = device({ stored: 'tlh' });
    await settle();
    assert.equal(bad.r.handwritingTag(), 'ru');
});

test('the language switches when its model is there, is remembered, and serves every reader', async () => {
    const d = device();
    const switched = d.r.chooseHandwritingLanguage('en-US');
    await settle();
    assert.equal(d.r.getHandwritingLanguage().pending, 'en-US');
    assert.equal(d.r.handwritingTag(), 'ru', 'the old language works during the download');
    assert.equal((await d.r.recognizeDrawing(ink)).lang, 'ru');
    assert.equal(d.storage.has(KEY), false);
    d.downloads[0].ok();
    assert.equal(await switched, true);
    assert.deepEqual(plain(d.r.getHandwritingLanguage()), { choice: 'en-US', pending: null, failed: null });
    assert.equal(d.storage.get(KEY), 'en-US');
    assert.equal(d.downloads.length, 1);

    d.reads.length = 0;
    const lines = handwriting.groupIntoLines(ink);
    await d.r.recognizeLines(ink, lines);
    await d.r.recognizeEachLine(ink, lines);
    await d.r.recognizeDrawing(ink);
    assert.deepEqual(d.reads, ['en-US', 'en-US', 'en-US']);

    // Back to "same as the app": the model is there, nothing is downloaded again.
    assert.equal(await d.r.chooseHandwritingLanguage(SAME_AS_APP), true);
    assert.equal(d.r.handwritingTag(), 'ru');
    assert.equal(d.downloads.length, 1);
});

test('without a network the pick fails at once and the previous language keeps working', async () => {
    const d = device({ offline: true });
    assert.equal(await d.r.chooseHandwritingLanguage('uk'), false);
    assert.deepEqual(plain(d.r.getHandwritingLanguage()), { choice: SAME_AS_APP, pending: null, failed: { choice: 'uk', reason: 'offline' } });
    assert.equal(d.downloads.length, 0);
    assert.equal(d.storage.has(KEY), false);
    assert.equal((await d.r.recognizeDrawing(ink)).text, 'read as ru');
    // A new attempt clears the error.
    d.offline = false;
    const again = d.r.chooseHandwritingLanguage('uk');
    assert.equal(d.r.getHandwritingLanguage().failed, null);
    await settle();
    d.downloads[0].ok();
    assert.equal(await again, true);
});

test('a download that fails, crashes, loses the network or never ends leaves the previous language', async () => {
    const endings = {
        refused: (d) => d.downloads[0].no(),
        crashed: (d) => d.downloads[0].crash(),
        'network lost': (d) => { d.offline = true; d.ticks[0](); },
        endless: (d) => d.limits[0](),
    };
    for (const [name, end] of Object.entries(endings)) {
        const d = device();
        const switched = d.r.chooseHandwritingLanguage('uk');
        await settle();
        end(d);
        assert.equal(await switched, false, name);
        const { choice, pending, failed } = d.r.getHandwritingLanguage();
        assert.equal(choice, SAME_AS_APP, name);
        assert.equal(pending, null, name);
        assert.equal(failed.reason, name === 'network lost' ? 'offline' : 'failed', name);
        assert.equal((await d.r.recognizeDrawing(ink)).lang, 'ru', name);
    }
});

test('a newer pick wins over a download still running', async () => {
    const d = device();
    const first = d.r.chooseHandwritingLanguage('uk');
    await settle();
    const second = d.r.chooseHandwritingLanguage('en-US');
    await settle();
    assert.deepEqual(d.downloads.map((item) => item.tag), ['uk', 'en-US'], 'each model has its own download');
    d.downloads[1].ok();
    assert.equal(await second, true);
    d.downloads[0].ok();
    assert.equal(await first, false);
    assert.equal(d.r.handwritingTag(), 'en-US');
});

test('a saved reading is kept when a drawing opens, and replaced only after a pick', async () => {
    const d = device({ stored: 'en-US', ready: ['en-US', 'ru'] });
    const old = { sig, text: 'old' }; // saved by an older version: language unknown
    const russian = { sig, text: 'old', lang: 'ru' };
    assert.equal(await d.r.recognizeDrawing(ink, old), old);
    assert.equal(await d.r.recognizeDrawing(ink, russian), russian);
    assert.deepEqual(d.reads, [], 'opening reads nothing again');

    const reread = await d.r.recognizeDrawing(ink, old, true);
    assert.deepEqual(plain(reread), { sig, text: 'read as en-US', lang: 'en-US' });
    assert.equal(await d.r.recognizeDrawing(ink, reread, true), reread, 'read once per language');
    assert.equal((await d.r.recognizeDrawing(ink, russian, true)).lang, 'en-US');

    const changed = await d.r.recognizeDrawing([...ink, stroke(60)], russian);
    assert.equal(changed.lang, 'en-US', 'changed writing is read in the current language');
});

test('lasso to text waits for the model and reports a missing network', async () => {
    const d = device({ ready: [] });
    const waiting = d.r.ensureModel(true);
    await settle();
    d.downloads[0].ok();
    assert.equal(await waiting, true);
    assert.equal(await device({ ready: [], offline: true }).r.ensureModel(true), false);
    // In the background it is only started, once.
    const quiet = device({ ready: [] });
    assert.equal(await quiet.r.ensureModel(), false);
    assert.equal(await quiet.r.ensureModel(), false);
    assert.equal(quiet.downloads.length, 1);
});

test('the picker is translated into every app language, with the language name in its messages', () => {
    const dir = path.join(root, 'src/i18n/locales');
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 10);
    const english = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8')).drawing.handwriting;
    for (const file of files) {
        const texts = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).drawing.handwriting;
        assert.deepEqual(Object.keys(texts), Object.keys(english), file);
        for (const key of ['downloading', 'offline', 'failed']) assert.match(texts[key], /\{\{language\}\}/, `${file} ${key}`);
        if (file !== 'en.json') assert.notEqual(texts.language, english.language, file);
    }
});

test('after one more word only its line goes to the recognizer; a reading no longer wanted stops', async () => {
    const d = device();
    await settle();
    const sent = [];
    d.native.recognizeInk = async (_tag, lines) => { sent.push(lines.length); return lines.map((line) => `line of ${line.strokes.length}`); };
    const row = (y) => ({ tool: 'ballpoint', color: '#111111', size: 2, points: [10, y, 0.5, 20, y - 30, 0.5, 30, y, 0.5] });
    const rows = Array.from({ length: 20 }, (_, i) => row(100 + i * 100));
    assert.equal((await d.r.recognizeDrawing(rows, undefined, false, () => false)), null);
    assert.deepEqual(sent, [8], 'stopped after the first lines');
    const all = await d.r.recognizeDrawing(rows);
    assert.deepEqual(sent.splice(0), [8, 9, 5], 'goes on where it stopped, the line before given as context');
    assert.equal(all.text.split('\n').length, 20);
    const word = { ...row(100 + 19 * 100), points: row(100 + 19 * 100).points.map((v, i) => (i % 3 === 0 ? v + 25 : v)) };
    const more = await d.r.recognizeDrawing([...rows, word], all);
    assert.deepEqual(sent, [2]);
    assert.ok(more.text.endsWith('line of 1\nline of 2'));
});

test('iOS: only the languages the system reads are offered, and nothing is downloaded', async () => {
    const d = device({ appLanguage: 'hi', ready: ['en-US', 'ru'] });
    assert.equal(d.r.languagesAreDownloaded, true);
    assert.equal((await d.r.readableLanguages()).length, languages.HANDWRITING_LANGUAGES.length, 'Android offers them all');
    assert.equal(await d.r.languageUnsupported(), false, 'a model that is not there yet can be downloaded');

    const vision = { ...d.native, inkLanguages: async (tags) => tags.filter((tag) => d.ready.has(tag)),
        inkModelStatus: async (tag) => (d.ready.has(tag) ? 'ready' : 'unsupported'),
        downloadInkModel: async (tag) => { d.downloads.push(tag); return d.ready.has(tag); } };
    const phone = load('src/drawing/recognizer.ts', {
        '@react-native-async-storage/async-storage': { default: { getItem: async () => null, setItem: async () => {} }, __esModule: true },
        i18next: { default: d.i18n, __esModule: true },
        '../../modules/ink-input': { inkRecognizer: vision },
        '../utils/connectivity': { isDeviceOffline: async () => true },
        './handwriting': handwriting,
        './handwritingLanguages': languages,
    });
    assert.equal(phone.languagesAreDownloaded, false);
    assert.deepEqual(plain((await phone.readableLanguages()).map((item) => item.key)).sort(), ['en-US', 'ru']);
    assert.equal(await phone.languageUnsupported(), true);
    assert.equal(await phone.ensureModel(true), false);
    assert.equal(await phone.chooseHandwritingLanguage('ru'), true, 'works without a network');
    assert.equal(await phone.languageUnsupported(), false);
    assert.equal((await phone.recognizeDrawing(ink)).text, 'read as ru');
});

test('the message about a language this device cannot read is in every app language', () => {
    const dir = path.join(root, 'src/i18n/locales');
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const { drawing } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        assert.match(drawing.recognizeUnsupported, /\{\{language\}\}/, file);
        // It names the way there by the words on the screen.
        assert.ok(drawing.recognizeUnsupported.includes(drawing.paper.title), file);
        assert.ok(drawing.recognizeUnsupported.includes(drawing.handwriting.language), file);
    }
});
