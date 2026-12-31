/**
 * Long text through a small model. The model on the phone (and the one on Vaulto's
 * own server) sees about 4000 tokens, instruction, text and answer together; what
 * does not fit is dropped from the beginning, the instruction first. So a long note
 * goes in parts, cut between paragraphs, and the answers are put back together in
 * order. Pure (no React Native), so tests can load it.
 */

/** The model's window (LocalLLMService n_ctx). */
export const SMALL_MODEL_CONTEXT = 4096;
/** System prompt, chat template and a margin for a wrong estimate. */
const RESERVED_TOKENS = 260;
/** Text to rewrite per part: the answer is about as long and needs the same room. */
const REWRITE_PART_TOKENS = 1200;
/** Text to sum up per part: the answer is short. */
const CONDENSE_PART_TOKENS = 2200;
const CONDENSE_OUTPUT_TOKENS = 1100;
/** A part this small is not halved any more. */
const SMALLEST_PART_TOKENS = 150;

/**
 * Small models translate and embellish unless told not to, so the rules that larger
 * models follow by themselves are spelled out.
 */
export const SMALL_MODEL_RULES = [
    'You are a careful writing assistant working on the user\'s private notes.',
    'Follow the instruction exactly and return only the requested output, without commentary.',
    'Write in the same language as the note; keep words in other languages as they are. Never translate unless asked.',
    'Never add facts, names, numbers, events or details that are not in the note.',
].join(' ');

/**
 * Tokens per character, on the safe side. Characters per token measured with Qwen3.5
 * on the app's own texts (Dec 2026): English 4.6, Russian 3.8 (2.5 in short list
 * items), Arabic 3.2, Hindi 2.4, Japanese and Chinese 2.1, digits 1, emoji 0.6.
 */
const charTokens = (code: number): number => {
    if (code === 32) return 0.12;
    if (code >= 48 && code <= 57) return 1;
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 0xc0 && code < 0x250)) return 0.28;
    if (code < 0x250) return 0.6;
    if (code < 0x600) return 0.36;
    if (code < 0x900) return 0.42;
    if (code < 0xe00) return 0.52;
    if (code >= 0xd800 && code <= 0xdfff) return 1.2;
    return 0.65;
};

export const estimateTokens = (text: string): number => {
    let tokens = 0;
    for (let index = 0; index < text.length; index += 1) tokens += charTokens(text.charCodeAt(index));
    return Math.ceil(tokens);
};

/** Pictures, drawings and recordings: megabytes of data the model has no use for. */
const EMBED = /!\[[^\]\n]*\]\([^)\n]*\)|<img\b[^>]*>|<div\b[^>]*data-audio-player[^>]*>(?:<\/div>)?|<audio\b[^>]*>(?:<\/audio>)?/gi;

export const withoutEmbeds = (text: string): string =>
    text.replace(EMBED, '').replace(/\n{3,}/g, '\n\n').trim();

export type TextPart = {
    text: string;
    /** The line breaks and spaces after it: every text + after, joined, is the original. */
    after: string;
    /** An embedded picture, drawing or recording: kept as it is, the model never sees it. */
    embed?: boolean;
};

const SENTENCE_END = /[.!?…]["'»”)\]]*\s+|[。！？؟।]["'»”)\]]*\s*/g;

/** A line too long for one part: cut at a sentence end, else at a space, else anywhere. */
const cutLongLine = (line: string, budget: number): string[] => {
    const pieces: string[] = [];
    let rest = line;
    while (rest) {
        let fits = 0;
        for (let used = 0; fits < rest.length; fits += 1) {
            used += charTokens(rest.charCodeAt(fits));
            if (used > budget) break;
        }
        if (fits >= rest.length) {
            pieces.push(rest);
            break;
        }
        const head = rest.slice(0, Math.max(2, fits));
        let at = 0;
        for (const end of head.matchAll(SENTENCE_END)) at = (end.index ?? 0) + end[0].length;
        if (at < head.length / 3) at = head.lastIndexOf(' ') + 1;
        if (at < head.length / 3) at = head.length;
        // Never between the halves of an emoji.
        const last = rest.charCodeAt(at - 1);
        if (last >= 0xd800 && last <= 0xdbff) at -= 1;
        pieces.push(rest.slice(0, at));
        rest = rest.slice(at);
    }
    return pieces;
};

const splitProse = (text: string, budget: number): string[] => {
    // Every line with its own line break, so nothing is lost when they are joined.
    const lines = (text.match(/[^\n]*\n|[^\n]+$/g) ?? [])
        .flatMap((line) => (estimateTokens(line) > budget ? cutLongLine(line, budget) : [line]));
    const chunks: string[] = [];
    let from = 0;
    let used = 0;
    for (let index = 0; index < lines.length; index += 1) {
        const size = estimateTokens(lines[index]);
        if (index > from && used + size > budget) {
            // The best place to cut in the second half: before a heading, else after
            // an empty line, else between two lines.
            let cut = index;
            let best = 0;
            let tail = 0;
            for (let at = index; at > from && tail <= budget / 2; at -= 1) {
                const rank = /^\s*#{1,6}\s/.test(lines[at]) ? 3 : !lines[at - 1].trim() ? 2 : /^\s{2,}\S/.test(lines[at]) ? 0 : 1;
                if (rank > best) {
                    best = rank;
                    cut = at;
                }
                tail += estimateTokens(lines[at - 1]);
            }
            chunks.push(lines.slice(from, cut).join(''));
            from = cut;
            used = lines.slice(from, index).reduce((sum, line) => sum + estimateTokens(line), 0);
        }
        used += size;
    }
    if (from < lines.length) chunks.push(lines.slice(from).join(''));
    return chunks;
};

/** The text in parts of at most `budget` tokens, in order; embeds are parts of their own. */
export const splitForSmallModel = (text: string, budget: number): TextPart[] => {
    const parts: TextPart[] = [];
    const add = (chunk: string, embed = false) => {
        const body = chunk.trim();
        const start = body ? chunk.indexOf(body) : chunk.length;
        // The space before a part belongs to the one before it: an answer comes trimmed.
        if (start > 0) {
            if (parts.length > 0) parts[parts.length - 1].after += chunk.slice(0, start);
            else parts.push({ text: '', after: chunk.slice(0, start) });
        }
        if (body) parts.push({ text: body, after: chunk.slice(start + body.length), ...(embed ? { embed } : {}) });
    };
    let from = 0;
    for (const match of text.matchAll(EMBED)) {
        splitProse(text.slice(from, match.index), budget).forEach((chunk) => add(chunk));
        add(match[0], true);
        from = (match.index ?? 0) + match[0].length;
    }
    splitProse(text.slice(from), budget).forEach((chunk) => add(chunk));
    return parts;
};

/** Thrown when an answer ended because there was no more room for it, not because it was finished. */
export class SmallModelCut extends Error {
    constructor(readonly partial: string) {
        super('The answer was cut');
        this.name = 'SmallModelCut';
    }
}

/** One answer of the model; throws SmallModelCut when it did not fit. */
export type SmallModelRun = (prompt: string, options: { maxTokens: number }) => Promise<string>;

export type PartsJob = {
    /** The whole prompt for one part. */
    promptFor: (part: string) => string;
    run: SmallModelRun;
    /**
     * 'rewrite': every part is answered and the answers are joined.
     * 'condense': the parts are summed up, then the summaries together with `mergePromptFor`.
     * Without one they are joined as they are (asked to sum up its own summaries, the model
     * keeps the last one) and only summed up again while they are longer than one part.
     * 'auto': a person's own instruction. Joined like a rewrite; when the answers are
     * much shorter than the text it was a summary of some kind, so it is asked once more
     * over them ("three sentences" is not three sentences per part).
     */
    mode: 'rewrite' | 'condense' | 'auto';
    mergePromptFor?: (summaries: string) => string;
    /** A rewritten part that lost its text is not taken (checked against the original). */
    accept?: (part: string, answer: string) => boolean;
    /** Which part is being worked on; only told when there is more than one. */
    onProgress?: (part: number, parts: number) => void;
    signal?: AbortSignal;
};

/** The text of a cut answer up to its last whole line. */
const wholeLines = (text: string): string => (text.includes('\n') ? text.slice(0, text.lastIndexOf('\n')) : text).trim();

const unfenced = (text: string): string => {
    const fenced = text.trim().match(/^```\w*\n([\s\S]*?)\n?```$/);
    return (fenced ? fenced[1] : text).trim();
};

const stopIfAborted = (signal?: AbortSignal): void => {
    if (!signal?.aborted) return;
    const error = new Error('Stopped');
    error.name = 'AbortError';
    throw error;
};

/** The room left for an answer, never past the model's window. */
const outputRoom = (prompt: string, wanted: number): number =>
    Math.max(200, Math.min(wanted, SMALL_MODEL_CONTEXT - RESERVED_TOKENS - estimateTokens(prompt)));

/** One part. An answer that did not fit is asked for again in halves; nothing is lost silently. */
const answerPart = async (text: string, job: PartsJob, condense: boolean, only: boolean): Promise<string> => {
    stopIfAborted(job.signal);
    const prompt = job.promptFor(text);
    const size = estimateTokens(text);
    let cut: SmallModelCut;
    try {
        const answer = unfenced(await job.run(prompt, {
            maxTokens: outputRoom(prompt, condense ? (only ? 2 : 1) * CONDENSE_OUTPUT_TOKENS : Math.max(384, Math.ceil(size * 1.5) + 192)),
        }));
        return !job.accept || job.accept(text, answer) ? answer : text;
    } catch (error) {
        if (!(error instanceof SmallModelCut)) throw error;
        cut = error;
    }
    const halves = (condense && only) || size < 2 * SMALLEST_PART_TOKENS ? [] : splitForSmallModel(text, Math.ceil(size / 2));
    if (halves.length > 1) return joinAnswers(halves, job, undefined, condense);
    // A person's own instruction on a short text ("write a long letter"): what there is.
    if (condense || (only && job.mode === 'auto')) return wholeLines(cut.partial);
    return text;
};

const joinAnswers = async (parts: TextPart[], job: PartsJob, onPart?: (part: number, parts: number) => void, condense = false): Promise<string> => {
    const asked = parts.filter((part) => part.text && !part.embed).length;
    let done = 0;
    let joined = '';
    for (const part of parts) {
        stopIfAborted(job.signal);
        if (!part.text || part.embed) {
            joined += part.text + part.after;
            continue;
        }
        done += 1;
        if (asked > 1) onPart?.(done, asked);
        joined += await answerPart(part.text, job, condense, parts.length === 1) + part.after;
    }
    return joined.trim();
};

/** Runs one instruction over a text of any length. */
export const runOverParts = async (text: string, job: PartsJob): Promise<string> => {
    const overhead = estimateTokens(job.promptFor(''));
    const room = SMALL_MODEL_CONTEXT - RESERVED_TOKENS - overhead;
    if (job.mode === 'condense') {
        const budget = Math.max(SMALLEST_PART_TOKENS, Math.min(CONDENSE_PART_TOKENS, room - CONDENSE_OUTPUT_TOKENS));
        let current = withoutEmbeds(text);
        let merge = job.promptFor;
        // Each pass at least halves the text; the limit is for a model that does not.
        for (let pass = 0; pass < 4; pass += 1) {
            const parts = splitForSmallModel(current, budget).filter((part) => part.text);
            const step = { ...job, promptFor: merge };
            if (parts.length <= 1) return answerPart(current, step, true, true);
            // The summaries of a middle pass are written like those of the first one.
            const summaries: string[] = [];
            const steps = parts.length + (job.mergePromptFor ? 1 : 0);
            for (const part of parts) {
                job.onProgress?.(summaries.length + 1, steps);
                summaries.push(await answerPart(part.text, step, true, false));
            }
            const next = summaries.join('\n\n');
            const size = estimateTokens(next);
            if (size >= estimateTokens(current) || (!job.mergePromptFor && size <= budget)) return next;
            job.onProgress?.(steps, steps);
            current = next;
            merge = job.mergePromptFor ?? job.promptFor;
        }
        return current;
    }
    const budget = Math.max(SMALLEST_PART_TOKENS, Math.min(REWRITE_PART_TOKENS, Math.floor(room / 2.4)));
    const parts = splitForSmallModel(text, budget);
    const joined = await joinAnswers(parts, job, job.onProgress);
    const asked = parts.filter((part) => part.text && !part.embed).length;
    if (job.mode === 'auto' && asked > 1) {
        const size = estimateTokens(joined);
        if (size <= budget && size < 0.4 * estimateTokens(withoutEmbeds(text))) {
            stopIfAborted(job.signal);
            return answerPart(joined, job, false, true);
        }
    }
    return joined;
};

/**
 * The tasks of a long note, asked part by part: one JSON answer with all of them.
 * A cut answer gives the tasks that were written whole.
 */
export const collectJsonItems = async (
    text: string,
    job: { promptFor: (part: string) => string; run: SmallModelRun; key: string; maxTokens: number; signal?: AbortSignal },
): Promise<string> => {
    const room = SMALL_MODEL_CONTEXT - RESERVED_TOKENS - estimateTokens(job.promptFor('')) - job.maxTokens;
    const items: unknown[] = [];
    const ask = async (part: string): Promise<void> => {
        stopIfAborted(job.signal);
        const prompt = job.promptFor(part);
        let raw: string;
        try {
            raw = await job.run(prompt, { maxTokens: outputRoom(prompt, job.maxTokens) });
        } catch (error) {
            if (!(error instanceof SmallModelCut)) throw error;
            const size = estimateTokens(part);
            const halves = size < 2 * SMALLEST_PART_TOKENS ? [] : splitForSmallModel(part, Math.ceil(size / 2));
            if (halves.length > 1) {
                for (const half of halves) if (half.text) await ask(half.text);
                return;
            }
            raw = error.partial;
        }
        items.push(...jsonItems(raw, job.key));
    };
    for (const part of splitForSmallModel(withoutEmbeds(text), Math.max(SMALLEST_PART_TOKENS, room))) {
        if (part.text) await ask(part.text);
    }
    return JSON.stringify({ [job.key]: items });
};

const jsonItems = (raw: string, key: string): unknown[] => {
    const body = unfenced(raw);
    for (const candidate of [body, body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)]) {
        try {
            const parsed = JSON.parse(candidate);
            const list = Array.isArray(parsed) ? parsed : parsed?.[key];
            if (Array.isArray(list)) return list;
        } catch {
            // Cut in the middle: the whole objects below.
        }
    }
    return (body.match(/\{[^{}]*\}/g) ?? []).flatMap((object) => {
        try {
            return [JSON.parse(object)];
        } catch {
            return [];
        }
    });
};
