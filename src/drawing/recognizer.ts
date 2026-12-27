import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from 'i18next';
import { inkRecognizer } from '../../modules/ink-input';
import { isDeviceOffline } from '../utils/connectivity';
import { InkStroke } from './ink';
import { InkLine, groupIntoLines, inkSignature, isCurrentReading, joinRecognized, toRecognizerLine, RecognizedInk } from './handwriting';
import { SAME_AS_APP, handwritingTagFor, validHandwritingChoice } from './handwritingLanguages';

// Glue between the drawing editor and the on-device recognizer: keeps the
// language writing is read in, fetches its model once, reads lines of writing.
// Everything that reads writing (search text, lasso to text, the assistant)
// goes through the one language kept here.

const LANGUAGE_KEY = 'vaulto_handwriting_language_v1';
/** A model is about 20 MB; a download that takes longer than this has failed. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** How often a running download checks that there still is a connection. */
const CONNECTION_CHECK_MS = 5000;

export const recognitionAvailable = (): boolean => inkRecognizer !== null;

export type HandwritingLanguageState = {
    /** The chosen language's tag, or SAME_AS_APP. */
    choice: string;
    /** The language being downloaded; `choice` stays in use until it is ready. */
    pending: string | null;
    /** The last pick that could not be downloaded, and why. */
    failed: { choice: string; reason: 'offline' | 'failed' } | null;
};

let state: HandwritingLanguageState = { choice: SAME_AS_APP, pending: null, failed: null };
const listeners = new Set<() => void>();
const update = (next: Partial<HandwritingLanguageState>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
};

export const getHandwritingLanguage = (): HandwritingLanguageState => state;
export const subscribeHandwritingLanguage = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

/** The stored choice, read once; nothing is recognized before it is known. */
const choiceLoaded: Promise<void> = inkRecognizer
    ? AsyncStorage.getItem(LANGUAGE_KEY)
        .then((value) => update({ choice: validHandwritingChoice(value) }))
        .catch(() => undefined)
    : Promise.resolve();

/** Model tag for a choice (the current one by default). */
export const handwritingTag = (choice = state.choice): string => handwritingTagFor(choice, i18n.language);

const downloads = new Map<string, Promise<boolean>>();

/** Starts fetching a model, or joins the download already running for it. */
const download = (tag: string): Promise<boolean> => {
    const running = downloads.get(tag);
    if (running) return running;
    const started = inkRecognizer!.downloadInkModel(tag).catch(() => false).finally(() => {
        if (downloads.get(tag) === started) downloads.delete(tag);
    });
    downloads.set(tag, started);
    return started;
};

type ModelResult = 'ready' | 'offline' | 'failed';

/**
 * Waits for a download, but not for a network that is gone: Android then keeps
 * the download waiting instead of failing it (it may still finish later).
 */
const waitForDownload = (tag: string): Promise<ModelResult> => new Promise((resolve) => {
    let done = false;
    const finish = (result: ModelResult) => {
        if (done) return;
        done = true;
        clearInterval(check);
        clearTimeout(limit);
        resolve(result);
    };
    const check = setInterval(() => {
        void isDeviceOffline().then((offline) => { if (offline) finish('offline'); });
    }, CONNECTION_CHECK_MS);
    const limit = setTimeout(() => {
        // The next attempt asks the system again instead of joining this one.
        downloads.delete(tag);
        finish('failed');
    }, DOWNLOAD_TIMEOUT_MS);
    void download(tag).then((ok) => finish(ok ? 'ready' : 'failed'));
});

/** Makes sure a model is on the device, downloading it if needed. */
const fetchModel = async (tag: string): Promise<ModelResult> => {
    if (!inkRecognizer) return 'failed';
    try {
        const status = await inkRecognizer.inkModelStatus(tag);
        if (status === 'ready') return 'ready';
        if (status === 'unsupported') return 'failed';
        if (await isDeviceOffline()) return 'offline';
        return await waitForDownload(tag);
    } catch {
        return 'failed';
    }
};

let lastPick = 0;

/**
 * Switches the language writing is read in, once its model is on the device:
 * until then, and if the download fails, the previous language stays in use.
 * True when the switch happened (a newer pick makes an older one void).
 */
export const chooseHandwritingLanguage = async (picked: string): Promise<boolean> => {
    const pick = ++lastPick;
    const choice = validHandwritingChoice(picked);
    update({ pending: choice, failed: null });
    await choiceLoaded;
    const result = await fetchModel(handwritingTag(choice));
    if (pick !== lastPick) return false;
    if (result !== 'ready') {
        update({ pending: null, failed: { choice, reason: result } });
        return false;
    }
    update({ choice, pending: null });
    AsyncStorage.setItem(LANGUAGE_KEY, choice).catch(() => undefined);
    return true;
};

/**
 * True when the model for the handwriting language is on the device. Otherwise
 * starts fetching it (once, in the background) and returns false, or waits for
 * it when `wait` is set (the user asked to convert writing to text).
 */
export const ensureModel = async (wait = false): Promise<boolean> => {
    if (!inkRecognizer) return false;
    await choiceLoaded;
    const tag = handwritingTag();
    if (wait) return (await fetchModel(tag)) === 'ready';
    try {
        const status = await inkRecognizer.inkModelStatus(tag);
        if (status === 'missing') void download(tag);
        return status === 'ready';
    } catch {
        return false;
    }
};

/** Text of the given lines of writing, one recognized line per line. */
export const recognizeLines = async (strokes: InkStroke[], lines: InkLine[]): Promise<string> => {
    if (!inkRecognizer || !lines.length) return '';
    const read = await inkRecognizer.recognizeInk(handwritingTag(), lines.map((line) => toRecognizerLine(strokes, line)));
    return joinRecognized(read);
};

/**
 * What the whole drawing says, reusing `previous` when the writing is the
 * same. A text read in another language is reused too (opening a drawing must
 * not change it) unless `reread` is set: the user has just picked a language.
 * Null when nothing can be read now (no model yet, no recognizer).
 */
export const recognizeDrawing = async (
    strokes: InkStroke[],
    previous?: RecognizedInk,
    reread = false,
): Promise<RecognizedInk | null> => {
    const sig = inkSignature(strokes);
    await choiceLoaded;
    const lang = handwritingTag();
    if (previous && isCurrentReading(previous, sig, reread ? lang : undefined)) return previous;
    const lines = groupIntoLines(strokes);
    if (!lines.length) return { sig, text: '', lang };
    if (!(await ensureModel())) return null;
    // Switched while the model was checked: the caller reads again for the new language.
    if (handwritingTag() !== lang) return null;
    try {
        return { sig, text: await recognizeLines(strokes, lines), lang };
    } catch {
        return null;
    }
};

/** What each line says (one entry per line, '' where nothing was read); [] without a recognizer. */
export const recognizeEachLine = async (strokes: InkStroke[], lines: InkLine[]): Promise<string[]> => {
    if (!inkRecognizer || !lines.length) return [];
    if (!(await ensureModel())) return [];
    try {
        const read = await inkRecognizer.recognizeInk(handwritingTag(), lines.map((line) => toRecognizerLine(strokes, line)));
        return lines.map((_line, index) => (typeof read[index] === 'string' ? read[index] : ''));
    } catch {
        return [];
    }
};
