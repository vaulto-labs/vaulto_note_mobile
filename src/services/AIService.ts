import AsyncStorage from '@react-native-async-storage/async-storage';
import { buildInstructionBody, WIDGET_CLOUD_MODEL } from './aiRequestBody';
import { buildTaskExtractionPrompt, parseExtractedTasks, type ExtractedTask } from '../utils/taskExtraction';
import { buildFirstAiCardPrompt, parseFirstAiGist } from '../utils/firstAiCard';
import { API_URL } from '../utils/env';
import { getOpenAIApiKey, getOpenAIBaseUrl, getOpenAIModel } from '../utils/storage';
import { buildOpenAICompatibleUrl, DEFAULT_OPENAI_BASE_URL, modelSupportsTemperature } from '../utils/openaiCompat';
import { generateUUID } from '../utils/uuid';
import { cleanChecklistMarkdown } from '../utils/checklistCleanup';
import {
    clearAiLimit,
    isAiLimitKnown,
    isLlmLimitReason,
    LLM_LIMIT_REASON,
    markAiLimitReached,
    UsageLimitError,
} from '../utils/aiLimitState';
import { fetchWithSession } from '../api/sessionFetch';
import { generateWithLocalLLM } from './LocalLLMService';
import {
    AskLanguage,
    buildLocalAskPromptFor,
    buildLocalAskSystemPrompt,
    LOCAL_ASK_MAX_TOKENS,
    questionLanguage,
} from '../utils/localAsk';
import { getEffectiveAIProvider } from './effectiveProvider';
import { authorizeVaultoAIRequest, forgetCloudAIProvider, requireCloudAI } from './cloudAIConsent';

const BACKEND_IMPROVE_URL = `${API_URL}/ai/improve`;
const AI_PROMPTS_STORAGE_KEY = 'vaulto_ai_prompts_v1';
const FALLBACK_SAMPLE_TEXT = 'your text';
const PLACEHOLDER = '{text}';
export const ensureTemplateHasPlaceholder = (template: string) => {
    if (!template.trim()) return template;
    if (!template.includes(PLACEHOLDER)) {
        return `${template.trim()} ${PLACEHOLDER}`.trim();
    }
    return template;
};

export interface AIImprovementOption {
    id: string;
    label: string;
    icon: string; // Material icon name
    prompt: string;
    isCustom?: boolean;
    /** Options whose answer is parsed as JSON must put the provider into strict JSON mode. */
    responseFormat?: 'json';
}

/**
 * Meeting minutes from a transcript. Headings are written in the transcript's
 * language; action items become a checklist the app can turn into reminders.
 */
export const MEETING_NOTES_PROMPT = [
    'Turn the following meeting transcript into concise meeting notes in Markdown.',
    'Write everything, including the headings, in the language of the transcript.',
    'Sections, in this order: a short summary (2-4 sentences); key points as a bullet list; decisions as a bullet list; action items as a checklist "- [ ] task — owner, due date" (when neither owner nor date is said, write just "- [ ] task" without the dash); open questions as a bullet list.',
    'Leave out a section entirely (with its heading) when it would be empty - never write that there were no decisions or no questions. Do not invent names, dates, numbers or decisions that are not in the transcript.',
    'Transcript: {text}',
].join(' ');

export const DEFAULT_IMPROVEMENT_OPTIONS: AIImprovementOption[] = [
    {
        id: 'grammar',
        label: 'Fix Grammar',
        icon: 'spellcheck',
        responseFormat: 'json',
        prompt: 'Check the following text for grammatical and spelling errors. You MUST return a specific JSON object. Response format: JSON object with keys "is_correct" (boolean) and "fixed_text" (string). You MUST ignore all stylistic choices, including dashes, quotes, and spacing. Only correct actual grammar or spelling mistakes. If the only differences are stylistic or punctuation preferences, or if the text is already correct, set "is_correct": true and "fixed_text": "". If there are errors, set "is_correct": false and "fixed_text": "YOUR_CORRECTED_TEXT_HERE". Do not include markdown formatting or code blocks. Return ONLY the JSON string. Text to check: {text}'
    },
    {
        id: 'professional',
        label: 'Make Professional',
        icon: 'business-center',
        prompt: 'Rewrite the following text in a more professional and business style: {text}'
    },
    {
        id: 'simplify',
        label: 'Simplify Text',
        icon: 'child-care',
        prompt: 'Simplify the following text so it is understandable to a child, use simple words: {text}'
    },
    {
        id: 'summarize',
        label: 'Summarize',
        icon: 'short-text',
        prompt: 'Make a brief summary of the following text. Preserve names, amounts, dates, conditions and who is responsible for each action exactly. Keep unrelated actions in separate bullets; never attach an amount, owner or deadline to another task. Do not infer missing connections or add facts. Text: {text}'
    },
    {
        id: 'structure',
        label: 'Structure',
        icon: 'format-list-bulleted',
        prompt: 'Organize the following text, adding headings and bullet lists where appropriate, for better readability: {text}'
    },
    {
        // "Checklist" is also the step name of the agent's checklists, so the
        // synced label is one the server already knows (improvement_labels.py).
        id: 'checklist',
        label: 'Checklist',
        icon: 'checklist',
        prompt: [
            'Turn the following note into a task checklist in Markdown: one "- [ ] " line per task, short and actionable, in the language of the note.',
            'Keep every task, name, amount, place and date from the note exactly; do not invent tasks or details. Tasks the note already marks as done become "- [x] ".',
            'Each item appears only once, even when the note repeats it. Use only what is in the note: do not add categories, generic items or related things it does not mention (for "buy milk" write just "- [ ] Buy milk").',
            'Use a short heading above a group only when the note has clearly separate topics. Return only the checklist.',
            'Text: {text}',
        ].join(' '),
    },
    {
        id: 'meeting',
        label: 'Meeting Notes',
        icon: 'groups',
        prompt: MEETING_NOTES_PROMPT,
    }
];

// Backward compatibility export
export const IMPROVEMENT_OPTIONS = DEFAULT_IMPROVEMENT_OPTIONS;

const DEFAULT_OPTION_IDS = new Set(DEFAULT_IMPROVEMENT_OPTIONS.map((option) => option.id));

interface StoredPrompts {
    options: AIImprovementOption[];
    /** Built-in options the user deliberately deleted; they must not come back. */
    removedDefaultIds: string[];
}

const readStoredPrompts = (raw: string): StoredPrompts => {
    const parsed = JSON.parse(raw);
    // Legacy shape: a bare array of options.
    if (Array.isArray(parsed)) {
        return { options: parsed, removedDefaultIds: [] };
    }
    return {
        options: Array.isArray(parsed?.options) ? parsed.options : [],
        removedDefaultIds: Array.isArray(parsed?.removedDefaultIds) ? parsed.removedDefaultIds : [],
    };
};

/**
 * Returns a cleaned copy. Never mutates the inputs — callers may pass the shared
 * DEFAULT_IMPROVEMENT_OPTIONS objects, and mutating those corrupts the module constant.
 */
const sanitizeOptions = (
    options: AIImprovementOption[],
    removedDefaultIds: string[] = []
): AIImprovementOption[] => {
    const seenIds = new Set<string>();
    const cleaned: AIImprovementOption[] = [];

    options.forEach((item) => {
        if (!item?.id || !item.label || !item.prompt) return;
        if (seenIds.has(item.id)) return;
        seenIds.add(item.id);
        cleaned.push({
            ...item,
            icon: item.icon || 'bolt',
            prompt: ensureTemplateHasPlaceholder(item.prompt),
        });
    });

    // Restore built-ins the user never removed, so a corrupt entry cannot lose them.
    const removed = new Set(removedDefaultIds);
    DEFAULT_IMPROVEMENT_OPTIONS.forEach((defaultItem) => {
        if (!seenIds.has(defaultItem.id) && !removed.has(defaultItem.id)) {
            cleaned.push({ ...defaultItem });
            seenIds.add(defaultItem.id);
        }
    });

    return cleaned;
};

export const loadImprovementOptions = async (): Promise<AIImprovementOption[]> => {
    try {
        const stored = await AsyncStorage.getItem(AI_PROMPTS_STORAGE_KEY);
        if (!stored) return DEFAULT_IMPROVEMENT_OPTIONS.map((option) => ({ ...option }));

        const { options, removedDefaultIds } = readStoredPrompts(stored);
        return sanitizeOptions(options, removedDefaultIds);
    } catch (e) {
        console.error('Failed to load AI prompts from storage', e);
        return DEFAULT_IMPROVEMENT_OPTIONS.map((option) => ({ ...option }));
    }
};

export const saveImprovementOptions = async (options: AIImprovementOption[]): Promise<void> => {
    try {
        // A built-in missing from the incoming list was deleted on purpose.
        const presentIds = new Set(options.map((option) => option?.id).filter(Boolean));
        const removedDefaultIds = [...DEFAULT_OPTION_IDS].filter((id) => !presentIds.has(id));
        const payload: StoredPrompts = {
            options: sanitizeOptions(options, removedDefaultIds),
            removedDefaultIds,
        };
        await AsyncStorage.setItem(AI_PROMPTS_STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {
        console.error('Failed to save AI prompts to storage', e);
    }
};

export const buildPromptPreview = (template: string, sampleText: string = FALLBACK_SAMPLE_TEXT): string => {
    if (!template.trim()) return '';

    if (template.includes('{text}')) {
        return template.replace(/{text}/gi, `«${sampleText}»`);
    }

    return `${template}\n\n«${sampleText}»`;
};

const buildPromptForRequest = (template: string, text: string): string => {
    const withPlaceholder = ensureTemplateHasPlaceholder(template);
    // Delimited block instead of bare quotes: note text routinely contains quote
    // characters, which used to break the boundary between instruction and content.
    return withPlaceholder.replace(/{text}/gi, `\n<<<TEXT\n${text}\nTEXT>>>\n`);
};

/**
 * Whether this option's answer must be parsed as JSON. Built-ins declare it;
 * legacy stored copies of the grammar option are recognised by id.
 */
export const optionExpectsJson = (option: AIImprovementOption): boolean =>
    option.responseFormat === 'json' || option.id === 'grammar';

/** On-device grammar check: plain corrected text, compared with the input afterwards. */
const LOCAL_GRAMMAR_INSTRUCTION = [
    'Correct the spelling and grammar mistakes in the text below, including words misheard by speech recognition (for example merged words or wrong endings).',
    'Keep the language, the meaning, the wording and the line breaks; change only what is wrong.',
    'Reply with the corrected text only, without quotes or comments.',
].join(' ');

/**
 * Output budget for the on-device model: enough to rewrite the whole note (about
 * three characters per token), within the 4096-token context shared with the input.
 */
const localOutputTokens = (input: string): number =>
    Math.max(384, Math.min(1792, Math.ceil(input.length / 3) + 192));

/**
 * Built-in Checklist answers are made from the note, so repeats and items the
 * note never mentions are removed (checklistCleanup), whichever model answered.
 */
export async function improveText(text: string, option: AIImprovementOption): Promise<string> {
    const answer = await requestImprovement(text, option);
    if (option?.id === 'checklist' && !option.isCustom) {
        return cleanChecklistMarkdown(answer, { mode: 'fromText', source: text });
    }
    return answer;
}

async function requestImprovement(text: string, option: AIImprovementOption): Promise<string> {
    if (!option) throw new Error('Invalid option');

    const provider = await getEffectiveAIProvider();
    if (provider === 'vaulto_ai') {
        return improveViaBackend(text, option);
    }
    
    if (provider === 'local_llm' || provider === 'local') {
        const promptForModel = buildPromptForRequest(option.prompt, text);
        if (optionExpectsJson(option)) {
            // The hosted grammar prompt asks for {"is_correct", "fixed_text"} with an
            // empty text when "correct"; a small model takes that exit and copies
            // the note. Ask it for the corrected text only and judge the change
            // here; the caller still receives the usual JSON shape.
            const raw = await generateWithLocalLLM(`${LOCAL_GRAMMAR_INSTRUCTION}\n\n${text}`, {
                maxTokens: localOutputTokens(text),
            });
            const fixed = raw.replace(/^```\w*\n?|```$/g, '').trim();
            const squash = (value: string) => value.replace(/\s+/g, ' ').trim();
            const unchanged = !fixed || squash(fixed) === squash(text);
            return JSON.stringify({ is_correct: unchanged, fixed_text: unchanged ? text : fixed });
        }
        return generateWithLocalLLM(promptForModel, {
            maxTokens: localOutputTokens(text),
        });
    }

    const apiKey = await getOpenAIApiKey();
    if (!apiKey) throw new Error('API key not found');

    try {
        const promptForModel = buildPromptForRequest(option.prompt, text);
        const baseUrl = await getOpenAIBaseUrl();
        const chatUrl = buildOpenAICompatibleUrl(baseUrl || DEFAULT_OPENAI_BASE_URL, '/chat/completions');

        const wantsJson = optionExpectsJson(option);
        const model = await getOpenAIModel();
        const requestBody: any = {
            model,
            messages: [
                {
                    role: 'system',
                    content: wantsJson
                        ? 'You are a precise writing assistant. Follow the output contract in the user message exactly and return ONLY valid JSON.'
                        : 'You are a helpful writing assistant. Return ONLY the improved text, without any conversational filler or explanations.'
                },
                {
                    role: 'user',
                    content: promptForModel
                }
            ],
        };

        if (modelSupportsTemperature(model)) {
            requestBody.temperature = wantsJson ? 0.2 : 0.7;
        }

        if (wantsJson) {
            requestBody.response_format = { type: 'json_object' };
        }

        const assertCloud = await requireCloudAI(baseUrl || DEFAULT_OPENAI_BASE_URL);
        assertCloud();
        const response = await fetch(chatUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`API Error: ${response.status} - ${errorText}`);
        }

        const data = await response.json();
        return data.choices[0].message.content.trim();
    } catch (error) {
        console.error('AI Improvement failed:', error);
        throw error;
    }
}

/**
 * A 403 from the AI endpoint: remembers a used-up AI allowance for the session
 * (see aiLimitState) and, unless the caller explains it itself, opens the limit sheet.
 */
async function refuseForLimit(response: Response, announce: boolean): Promise<UsageLimitError> {
    const { onLimitReached, limitReasonOf } = await import('../utils/limitEvents');
    const reason = await limitReasonOf(response);
    if (isLlmLimitReason(reason, true)) markAiLimitReached();
    if (announce) onLimitReached.emit(reason);
    return new UsageLimitError(reason);
}

/**
 * The allowance is already known to be used up (a refusal earlier this session,
 * or the usage figures of the profile): the limit sheet opens at once instead of
 * after a request that can only be refused.
 */
async function refuseKnownLimit(announce: boolean): Promise<void> {
    if (!isAiLimitKnown()) return;
    if (announce) {
        const { onLimitReached } = await import('../utils/limitEvents');
        onLimitReached.emit(LLM_LIMIT_REASON);
    }
    throw new UsageLimitError(LLM_LIMIT_REASON);
}

/** A non-OK answer of the AI endpoint, without the server's own words. */
/** `status` lets callers tell "sign in first" (401, e.g. a guest without an account) from other failures. */
const aiRequestFailed = (status: number): Error => Object.assign(new Error(`LLM API error: ${status}`), { status });

async function improveViaBackend(text: string, option: AIImprovementOption): Promise<string> {
    const baseUrl = BACKEND_IMPROVE_URL;
    const idempotencyKey = await generateUUID();
    await refuseKnownLimit(true);

    // JSON options carry their own output contract. Prefixing the plain-text
    // instruction here made the two contradict each other and broke the parse.
    const wantsJson = optionExpectsJson(option);
    const instruction = option.prompt.replace(/{text}/gi, '').trim();
    const promptToSend = wantsJson
        ? `You are a precise writing assistant. Return ONLY valid JSON, no prose, no code fences. ${instruction}`.trim()
        : `You are a helpful writing assistant. Return ONLY the improved output, without any conversational filler, explanations, or echoing the original text. ${instruction}`.trim();

    const body = {
        text,
        prompt: promptToSend,
        json_mode: wantsJson,
    };

    // An access token that expired since the last request is renewed and the
    // request sent again; the same idempotency key keeps that from billing twice.
    const providerHeaders = await authorizeVaultoAIRequest();
    const response = await fetchWithSession(baseUrl, (token) => {
        return {
            method: 'POST',
            headers: {
                ...providerHeaders(),
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(body),
        };
    });
    // The server switched AI providers since we asked: ask again next time.
    if (response.status === 412) forgetCloudAIProvider();

    if (response.status === 403) {
        throw await refuseForLimit(response, true);
    }

    if (!response.ok) {
        console.warn('[AI] improve failed', response.status, await response.text().catch(() => ''));
        throw aiRequestFailed(response.status);
    }

    const data = await response.json();
    if (!data.text) {
        throw new Error('LLM returned empty response');
    }

    clearAiLimit();
    return data.text as string;
}

const ASK_NOTES_INSTRUCTION = [
    "You answer questions using ONLY the user's own notes given as numbered excerpts.",
    'Cite the excerpts you rely on inline as [1], [2] (use the numbers given).',
    'Reasonable inferences from the notes are fine (a grocery list answers "what should I buy?"; unchecked checklist items are open tasks).',
    'Lead with the answer itself. Only if nothing in the notes is relevant, say so in one short sentence instead of guessing.',
    'Write the whole answer in the language of the Question line, even when the notes are in another language (translate what you take from them). Be concise; use short Markdown lists for several items.',
    'Never invent facts, dates or names that are not in the notes.',
].join(' ');

/**
 * One instruction over one text, routed to the configured provider. Used by the
 * note-level helpers below (Ask your notes, Find tasks).
 */
async function runInstruction(
    instruction: string,
    text: string,
    { json = false, jsonSchema, maxTokens, onDeviceOnly = false, announceLimit = true, model: cloudModel, localSystemPrompt }: {
        json?: boolean;
        jsonSchema?: object;
        maxTokens?: number;
        onDeviceOnly?: boolean;
        /**
         * Vaulto AI only: a model the gateway allows (it ignores names it does not know and
         * picks by length). Ignored for the person's own key and on the device.
         */
        model?: string;
        /** On the device: the instruction as the system prompt instead of the writing-assistant one. */
        localSystemPrompt?: boolean;
        /** False when the caller shows the limit itself (Ask your notes answers inline). */
        announceLimit?: boolean;
    } = {},
): Promise<string> {
    // onDeviceOnly: the caller already decided this text may not leave the phone.
    const provider = onDeviceOnly ? 'local' : await getEffectiveAIProvider();

    if (provider === 'local_llm' || provider === 'local') {
        // Small models are kept to the shape by constrained sampling, not by asking.
        return (await generateWithLocalLLM(localSystemPrompt ? text : `${instruction}\n\n${text}`, {
            ...(localSystemPrompt ? { systemPrompt: instruction } : {}),
            jsonSchema: json ? jsonSchema : undefined,
            maxTokens: maxTokens ?? 512,
        })).trim();
    }

    if (provider === 'vaulto_ai') {
        await refuseKnownLimit(announceLimit);
        const idempotencyKey = await generateUUID();
        const providerHeaders = await authorizeVaultoAIRequest();
        const response = await fetchWithSession(BACKEND_IMPROVE_URL, (token) => {
            return {
                method: 'POST',
                headers: {
                    ...providerHeaders(),
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                    'Idempotency-Key': idempotencyKey,
                },
                body: buildInstructionBody(text, instruction, json, cloudModel),
            };
        });
        if (response.status === 412) forgetCloudAIProvider();
        if (response.status === 403) {
            throw await refuseForLimit(response, announceLimit);
        }
        if (!response.ok) {
            console.warn('[AI] request failed', response.status, await response.text().catch(() => ''));
            throw aiRequestFailed(response.status);
        }
        const data = await response.json();
        if (!data.text) throw new Error('LLM returned empty response');
        clearAiLimit();
        return (data.text as string).trim();
    }

    const apiKey = await getOpenAIApiKey();
    if (!apiKey) throw new Error('API key not found');
    const baseUrl = await getOpenAIBaseUrl();
    const model = await getOpenAIModel();
    const body: any = {
        model,
        messages: [
            { role: 'system', content: instruction },
            { role: 'user', content: text },
        ],
    };
    if (modelSupportsTemperature(model)) body.temperature = 0.2;
    const assertCloud = await requireCloudAI(baseUrl || DEFAULT_OPENAI_BASE_URL);
    assertCloud();
    const response = await fetch(buildOpenAICompatibleUrl(baseUrl || DEFAULT_OPENAI_BASE_URL, '/chat/completions'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify(body),
    });
    if (!response.ok) {
        throw new Error(`API Error: ${response.status} - ${await response.text()}`);
    }
    const data = await response.json();
    return (data.choices?.[0]?.message?.content || '').trim();
}

/**
 * Answers a question from note excerpts retrieved on the device. Only the given
 * excerpts leave the device; routing follows the configured AI provider.
 */
export async function answerFromNotes(
    question: string,
    sourcesText: string,
    options: { onDeviceOnly?: boolean } = {},
): Promise<string> {
    // The screen answers a refusal in the chat itself, without the limit sheet on top.
    return runInstruction(`${ASK_NOTES_INSTRUCTION}\n\nQuestion: ${question.trim()}`, `Notes:\n${sourcesText}`, {
        onDeviceOnly: options.onDeviceOnly,
        announceLimit: false,
    });
}

/**
 * Ask your notes on the on-device model: its own prompt (answer in the question's
 * language, NOT_FOUND when the excerpts do not say), a short answer, the text
 * streamed as it is written, and a stop. Returns the raw reply; see parseLocalAskAnswer.
 */
export async function answerFromNotesOnDevice(
    question: string,
    sourcesText: string,
    options: { language?: AskLanguage; onPartial?: (text: string) => void; signal?: AbortSignal } = {},
): Promise<string> {
    // The reply language is spelled out: told only "the language of the question",
    // a 2B model answered Russian questions about Russian notes in English.
    const language = options.language ?? questionLanguage(question);
    return (await generateWithLocalLLM(buildLocalAskPromptFor(question, sourcesText, language), {
        systemPrompt: buildLocalAskSystemPrompt(language),
        maxTokens: LOCAL_ASK_MAX_TOKENS,
        onPartial: options.onPartial,
        signal: options.signal,
    })).trim();
}

const TASKS_RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
        tasks: {
            type: 'array',
            maxItems: 15,
            items: {
                type: 'object',
                properties: {
                    title: { type: 'string' },
                    date: { type: ['string', 'null'] },
                    time: { type: ['string', 'null'] },
                    quote: { type: ['string', 'null'] },
                },
                required: ['title', 'date', 'time', 'quote'],
            },
        },
    },
    required: ['tasks'],
};

/**
 * A home-screen widget from the person's description (src/widgets): the raw
 * JSON reply, validated by the caller. Only the description is sent, never notes.
 */
export async function generateWidgetJson(
    instruction: string,
    request: string,
    options: { jsonSchema: object; onDeviceOnly?: boolean },
): Promise<string> {
    return runInstruction(instruction, request, {
        json: true,
        jsonSchema: options.jsonSchema,
        maxTokens: 1500,
        onDeviceOnly: options.onDeviceOnly,
        model: WIDGET_CLOUD_MODEL,
        localSystemPrompt: true,
    });
}

/** Whether AI runs on this phone (nothing is sent anywhere). */
export async function isOnDeviceAI(): Promise<boolean> {
    const provider = await getEffectiveAIProvider();
    return provider === 'local_llm' || provider === 'local';
}

/** Action items of one note, with dates resolved against the device's today. */
export async function extractTasks(noteMarkdown: string, now: Date = new Date()): Promise<ExtractedTask[]> {
    const raw = await runInstruction(buildTaskExtractionPrompt(now), noteMarkdown, {
        json: true,
        jsonSchema: TASKS_RESPONSE_SCHEMA,
        // Each task also quotes its source words.
        maxTokens: 1200,
    });
    return parseExtractedTasks(raw, noteMarkdown, now);
}

const FIRST_AI_CARD_SCHEMA = {
    type: 'object',
    properties: {
        gist: { type: 'string' },
        tasks: TASKS_RESPONSE_SCHEMA.properties.tasks,
    },
    required: ['gist', 'tasks'],
};

/**
 * "Vaulto noticed" (utils/firstAiCard.ts): the "Find tasks" request with a
 * one-sentence gist in the same answer, through the same /ai/improve. It runs
 * on its own, so a refused limit is not announced: the usual chips stay.
 */
export async function extractGistAndTasks(
    noteMarkdown: string,
    now: Date = new Date(),
): Promise<{ gist: string | null; tasks: ExtractedTask[] }> {
    const raw = await runInstruction(buildFirstAiCardPrompt(buildTaskExtractionPrompt(now)), noteMarkdown, {
        json: true,
        jsonSchema: FIRST_AI_CARD_SCHEMA,
        maxTokens: 1200,
        announceLimit: false,
    });
    return { gist: parseFirstAiGist(raw), tasks: parseExtractedTasks(raw, noteMarkdown, now) };
}

const BACKEND_INK_URL = `${API_URL}/ai/ink`;

/** What the drawing assistant is told about the page (see drawing/inkAssist.ts). */
export type InkAssistRequest = {
    request: string;
    width: number;
    height: number;
    scope: 'selection' | 'view';
    /** data:image/jpeg;base64,… of the area, sent only to Vaulto AI. */
    image?: string;
    strokes: unknown[];
    words: unknown[];
    noteText?: string;
    history: { role: 'user' | 'assistant'; content: string }[];
    /** The protected note or "only on this phone": the request may not leave the device. */
    onDeviceOnly?: boolean;
};

export type InkAssistAnswer = {
    reply: string;
    actions: unknown[];
    /** Answered by the model on the phone: it reads the text only and cannot draw. */
    onDevice: boolean;
};

const INK_DEVICE_INSTRUCTION = [
    'You help with a handwritten page. You get the words read from the handwriting, the note text and a request.',
    'Answer the request briefly in the language of the request.',
    'If the request asks for notes, a summary, tasks or a transcription, write them as Markdown.',
    'Return JSON: {"reply": "short answer", "note": "Markdown for the note, or empty"}.',
].join(' ');

/**
 * Sends a request about a drawing to the assistant. Vaulto AI sees the picture
 * and can change the page; the phone's own model only reads the handwriting
 * and answers or writes into the note.
 */
export async function askInkAssistant(input: InkAssistRequest): Promise<InkAssistAnswer> {
    const provider = input.onDeviceOnly ? 'local' : await getEffectiveAIProvider();
    if (provider === 'vaulto_ai') {
        await refuseKnownLimit(true);
        // Cloud AI off: refused before anything is sent. Names the provider, as every AI request does.
        const providerHeaders = await authorizeVaultoAIRequest();
        const idempotencyKey = await generateUUID();
        const body = {
            request: input.request,
            width: input.width,
            height: input.height,
            scope: input.scope,
            image: input.image,
            strokes: input.strokes,
            words: input.words,
            note_text: input.noteText,
            history: input.history.slice(-8),
        };
        const response = await fetchWithSession(BACKEND_INK_URL, (token) => ({
            method: 'POST',
            headers: {
                ...providerHeaders(),
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(body),
        }));
        if (response.status === 403) {
            throw await refuseForLimit(response, true);
        }
        if (!response.ok) {
            if (response.status === 412) forgetCloudAIProvider();
            console.warn('[AI] ink failed', response.status, await response.text().catch(() => ''));
            throw aiRequestFailed(response.status);
        }
        const data = await response.json();
        clearAiLimit();
        return {
            reply: typeof data.reply === 'string' ? data.reply : '',
            actions: Array.isArray(data.actions) ? data.actions : [],
            onDevice: false,
        };
    }

    // On the phone (or a custom provider): text in, text out, nothing drawn.
    const words = (input.words as { text?: unknown }[])
        .map((word) => (typeof word?.text === 'string' ? word.text : ''))
        .filter(Boolean)
        .join('\n');
    const history = input.history.slice(-4).map((m) => `${m.role}: ${m.content}`).join('\n');
    const text = [
        `Handwriting:\n${words || '(nothing could be read)'}`,
        input.noteText ? `Note:\n${input.noteText.slice(0, 3000)}` : '',
        history ? `Conversation:\n${history}` : '',
        `Request: ${input.request}`,
    ].filter(Boolean).join('\n\n');
    const raw = await runInstruction(INK_DEVICE_INSTRUCTION, text, {
        json: true,
        jsonSchema: {
            type: 'object',
            properties: { reply: { type: 'string' }, note: { type: 'string' } },
            required: ['reply', 'note'],
        },
        maxTokens: 900,
        onDeviceOnly: provider === 'local' || provider === 'local_llm',
    });
    let reply = raw;
    let note = '';
    try {
        const parsed = JSON.parse(raw.replace(/^```[a-z]*\s*|\s*```$/g, ''));
        reply = typeof parsed.reply === 'string' ? parsed.reply : '';
        note = typeof parsed.note === 'string' ? parsed.note : '';
    } catch {
        // A plain-text answer is still an answer.
    }
    return {
        reply,
        actions: note.trim() ? [{ type: 'write_note', markdown: note, mode: 'append' }] : [],
        onDevice: true,
    };
}
