/**
 * "Vaulto noticed": one background AI pass (gist + tasks) right after a cloud
 * transcription of one of the person's first notes, shown as a card under the
 * text (report 2026-12-23-first-ai-moment, variant A). Behind FIRST_AI_CARD
 * (utils/featureFlags.ts), off by default. Pure, so the rules are tested
 * without a phone: tests/firstAiCard.test.cjs.
 *
 * - Only for the first FIRST_AI_CARD_NOTES notes with a real recording; a
 *   microphone check (under 20 s and under 40 words) neither runs nor counts.
 * - Once per note, only after a cloud transcription, never for a protected
 *   note, "only on this device", Cloud AI off, a guest or a known AI limit:
 *   the text then either never left the phone or cannot be answered.
 * - Someone who made more notes than that before this version never sees it.
 */

/** Notes the pass may run on, then never again. */
export const FIRST_AI_CARD_NOTES = 3;
/** A recording at least this long is a real note, whatever its word count. */
export const FIRST_AI_CARD_MIN_SECONDS = 20;
/** Or at least this many words. */
export const FIRST_AI_CARD_MIN_WORDS = 40;
/** Longer text (a shared hour-long file) is not sent on its own. */
export const FIRST_AI_CARD_MAX_WORDS = 1500;
/** No answer by then: the usual chips instead of the card. */
export const FIRST_AI_CARD_TIMEOUT_MS = 8000;
/** The gist is one sentence; a longer answer is cut at a word. */
export const FIRST_AI_CARD_GIST_MAX_CHARS = 220;
/** The card lists at most this many tasks. */
export const FIRST_AI_CARD_MAX_TASKS = 5;

export type FirstAiCardState = {
    /** Real notes counted among the first, oldest first. */
    noteIds: string[];
    /** Notes the pass already ran for: once per note. */
    ran: string[];
    /** Past its notes: never again. */
    done: boolean;
};

export const EMPTY_FIRST_AI_CARD_STATE: FirstAiCardState = { noteIds: [], ran: [], done: false };

const ids = (value: unknown): string[] => (Array.isArray(value)
    ? value.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0).slice(0, FIRST_AI_CARD_NOTES)
    : []);

/** Stored JSON from any version, or nothing: never throws. */
export const parseFirstAiCardState = (raw: string | null | undefined): FirstAiCardState | null => {
    if (!raw) return null;
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object') return null;
        return { noteIds: ids(value.noteIds), ran: ids(value.ran), done: value.done === true };
    } catch {
        return null;
    }
};

/**
 * The state to start from: the stored one, or for a first run a fresh one,
 * already over if the person had more transcribed notes than the offer covers.
 */
export const initialFirstAiCardState = (
    stored: FirstAiCardState | null,
    earlierTranscriptions: number,
): FirstAiCardState => {
    if (stored) return stored;
    return earlierTranscriptions > FIRST_AI_CARD_NOTES ? { ...EMPTY_FIRST_AI_CARD_STATE, done: true } : EMPTY_FIRST_AI_CARD_STATE;
};

// Same idea as noteSearch: letters and digits of the scripts we support.
const WORD = /[0-9A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F]+/g;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g;

/** Words in the text; scripts without spaces count about two characters a word. */
export const countWords = (text: string | null | undefined): number => {
    const value = text ?? '';
    const words = (value.match(WORD) || []).length;
    const cjk = (value.match(CJK) || []).length;
    return words + Math.ceil(cjk / 2);
};

/** Long enough to be a real note, not a microphone check. */
export const isRealNote = (durationSeconds: number | null | undefined, words: number): boolean =>
    (typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds >= FIRST_AI_CARD_MIN_SECONDS)
    || words >= FIRST_AI_CARD_MIN_WORDS;

export type FirstAiCardInput = {
    /** FIRST_AI_CARD: when false nothing is read, counted or stored. */
    enabled: boolean;
    noteId: string | null | undefined;
    /** The transcribed text. */
    text: string;
    durationSeconds: number | null | undefined;
    /** The text came from the cloud transcriber (not the phone's model). */
    cloudTranscription: boolean;
    protectedNote: boolean;
    /** AI answers on the phone ("only on this device", a downloaded model). */
    onDeviceAI: boolean;
    /** The Cloud AI switch in Settings. */
    cloudAIAllowed: boolean;
    /** Signed in with an account: the gateway refuses guests at /ai/improve. */
    signedIn: boolean;
    /** The AI allowance is known to be used up. */
    aiLimitKnown: boolean;
};

export type FirstAiCardSkip =
    | 'off' | 'noNote' | 'done' | 'micCheck' | 'tooLong' | 'pastFirstNotes' | 'alreadyRan'
    | 'device' | 'protected' | 'cloudOff' | 'guest' | 'limit';

/**
 * Whether the pass runs for this transcription, and the state to store (the
 * same object when nothing changed). A real note counts among the first even
 * when the pass cannot run (transcribed on the phone, say): the offer is for
 * a person's first notes, not their first cloud ones.
 */
export const firstAiCardDecision = (
    state: FirstAiCardState,
    input: FirstAiCardInput,
): { run: boolean; skip: FirstAiCardSkip | null; next: FirstAiCardState } => {
    const skip = (reason: FirstAiCardSkip, next: FirstAiCardState = state) => ({ run: false, skip: reason, next });
    if (!input.enabled) return skip('off');
    if (!input.noteId) return skip('noNote');
    if (state.done) return skip('done');
    const words = countWords(input.text);
    if (!isRealNote(input.durationSeconds, words)) return skip('micCheck');

    let next = state;
    if (!state.noteIds.includes(input.noteId)) {
        if (state.noteIds.length >= FIRST_AI_CARD_NOTES) return skip('pastFirstNotes', { ...state, done: true });
        next = { ...state, noteIds: [...state.noteIds, input.noteId] };
    }
    if (next.ran.includes(input.noteId)) return skip('alreadyRan', next);
    if (words > FIRST_AI_CARD_MAX_WORDS) return skip('tooLong', next);
    if (input.protectedNote) return skip('protected', next);
    if (!input.cloudTranscription || input.onDeviceAI) return skip('device', next);
    if (!input.cloudAIAllowed) return skip('cloudOff', next);
    if (!input.signedIn) return skip('guest', next);
    if (input.aiLimitKnown) return skip('limit', next);
    return { run: true, skip: null, next: { ...next, ran: [...next.ran, input.noteId] } };
};

/**
 * The instruction of the pass: the "Find tasks" one (taskExtraction.ts), and
 * a one-sentence gist beside the tasks, in the same JSON answer.
 */
export const buildFirstAiCardPrompt = (taskPrompt: string): string => [
    taskPrompt,
    'Also return "gist": one short sentence in the language of the note saying what the note is about, without introductions like "The note says" and without inventing anything.',
    'The whole answer is JSON only: {"gist":"...","tasks":[...]}.',
].join(' ');

/** The gist from the model's answer: one sentence, plain text, or null. */
export const parseFirstAiGist = (raw: string | null | undefined): string | null => {
    const text = (raw || '').replace(/```(?:json)?/gi, '').trim();
    let value: unknown = null;
    for (const candidate of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
        if (!candidate) continue;
        try {
            value = (JSON.parse(candidate) as { gist?: unknown } | null)?.gist;
            break;
        } catch {
            // the next shape
        }
    }
    if (typeof value !== 'string') return null;
    const clean = value.replace(/[*_#`>]+/g, '').replace(/\s+/g, ' ').trim().replace(/^["«“]+|["»”]+$/g, '').trim();
    if (!clean) return null;
    if (clean.length <= FIRST_AI_CARD_GIST_MAX_CHARS) return clean;
    const cut = clean.slice(0, FIRST_AI_CARD_GIST_MAX_CHARS);
    const space = cut.lastIndexOf(' ');
    return `${(space > FIRST_AI_CARD_GIST_MAX_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, '')}…`;
};

export type FirstAiCardVariant =
    /** Gist and the tasks to accept. */
    | 'tasks'
    /** No tasks: the gist and "Remind me tomorrow to continue?". */
    | 'continue'
    /** No tasks and the daily reminder is already on (or cannot be offered): the gist alone. */
    | 'gist'
    /** Nothing worth a card (no answer in time, an error, an empty answer): the usual chips. */
    | 'chips';

/** Which card the answer makes. Never "No tasks found" as a first impression. */
export const firstAiCardVariant = (
    answer: { gist: string | null; taskCount: number } | null,
    canOfferReminder: boolean,
): FirstAiCardVariant => {
    if (!answer) return 'chips';
    if (answer.taskCount > 0) return 'tasks';
    if (!answer.gist) return 'chips';
    return canOfferReminder ? 'continue' : 'gist';
};

export type FirstAiCardPass<Task> = {
    /** FIRST_AI_CARD: when false none of the steps below is called. */
    enabled: boolean;
    /** Counts the note and says whether the pass runs (services/firstAiCard.ts). */
    claim: () => Promise<boolean>;
    /** The note is still on screen and unprotected, and its card was not hidden. */
    isCurrent: () => boolean;
    onLoading: () => void;
    /** The one cloud request. */
    ask: () => Promise<{ gist: string | null; tasks: Task[] }>;
    /** The Cloud AI switch, read again once the answer is here. */
    cloudAIAllowed: () => Promise<boolean>;
    canOfferReminder: () => Promise<boolean>;
    timeoutMs?: number;
};

/**
 * One pass, from the finished transcription to the card to show, or null (the
 * usual chips). At most one request, never repeated: a failure or a late
 * answer is the end of it. Cloud AI switched off, the note left or protected,
 * or the card hidden while the answer was on its way: no card.
 */
export const runFirstAiCardPass = async <Task>(
    pass: FirstAiCardPass<Task>,
): Promise<{ variant: FirstAiCardVariant; gist: string | null; tasks: Task[] } | null> => {
    if (!pass.enabled || !(await pass.claim()) || !pass.isCurrent()) return null;
    pass.onLoading();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const answer = await Promise.race([
        pass.ask().catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), pass.timeoutMs ?? FIRST_AI_CARD_TIMEOUT_MS); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!answer || !pass.isCurrent()) return null;
    const canOfferReminder = await pass.canOfferReminder().catch(() => false);
    if (!(await pass.cloudAIAllowed().catch(() => false)) || !pass.isCurrent()) return null;
    const tasks = answer.tasks.slice(0, FIRST_AI_CARD_MAX_TASKS);
    const variant = firstAiCardVariant({ gist: answer.gist, taskCount: tasks.length }, canOfferReminder);
    return variant === 'chips' ? null : { variant, gist: answer.gist, tasks };
};
