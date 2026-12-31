import { getAIProvider, getOnDeviceTranscription } from '../utils/storage';
import { isDeviceOffline } from '../utils/connectivity';
import { getCloudAIEnabled } from './cloudAIConsent';
import { isLocalLLMReady } from './effectiveProvider';
import { generateWithLocalLLM, getSelectedLocalLLMModel } from './LocalLLMService';
import type { VoiceNoteResult } from './TranscriptionService';
import { DEVICE_COMMAND_MAX_WORDS } from '../utils/voiceCommand';
import { cleanChecklistMarkdown, dedupeChecklistItems } from '../utils/checklistCleanup';
import {
    changePrompt, isSpokenRequestCandidate, LONGEST_NOTE_TO_CHANGE, readRequestAnswer, requestActions, requestPrompt, requestSchema,
    tidyWritten, WRITER_SYSTEM_PROMPT, writePrompt,
} from '../utils/spokenRequest';

/**
 * The voice agent has no switch: every recording is understood as either plain
 * dictation (inserted as is) or a request ("make a checklist", "rename the note").
 *
 * - Online with an account: our server decides (fastest, most accurate).
 * - "Only on this phone", no internet, a protected note or a guest: the on-device
 *   model decides, for short phrases only. Long dictation is never a command, so it
 *   is inserted at once and the phone never spends time on it.
 * - Otherwise (no model on the phone, Custom AI): plain dictation.
 */
export type VoiceAgentRoute = 'cloud' | 'device' | null;

/** Requests are short; anything longer is dictation and skips the on-device model. */
export const DEVICE_AGENT_MAX_WORDS = DEVICE_COMMAND_MAX_WORDS;

/**
 * Qwen3.5 0.8B mistakes plain dictation for list requests (tested 2026-10-06), so
 * with it recordings stay plain text; 2B and 4B tell them apart reliably.
 */
export const modelUnderstandsRequests = (key: string): boolean => key !== 'qwen3.5-0.8b';

/** The model on the phone is there and good enough to carry requests out. */
export const isDeviceAgentReady = async (): Promise<boolean> => (await isLocalLLMReady())
    && modelUnderstandsRequests((await getSelectedLocalLLMModel().catch(() => null))?.key ?? '');

export const resolveVoiceAgentRoute = async (options: {
    signedIn: boolean;
    protectedNote?: boolean;
    /** Settings asks whether commands exist at all, not whether this moment is online. */
    assumeOnline?: boolean;
}): Promise<VoiceAgentRoute> => {
    const provider = await getAIProvider();
    const deviceReady = await isDeviceAgentReady();
    // Protected notes never leave the phone.
    if (options.protectedNote) return deviceReady ? 'device' : null;
    if (provider === 'local' || provider === 'local_llm' || await getOnDeviceTranscription()) return deviceReady ? 'device' : null;
    // Voice-only privacy (no AI model) and Custom AI have no agent.
    if (provider === 'local_whisper' || provider === 'openai') return null;
    // "Cloud AI" is off in Settings: nothing is sent, not even to be refused.
    if (!(await getCloudAIEnabled())) return deviceReady ? 'device' : null;
    if (options.signedIn && (options.assumeOnline || !(await isDeviceOffline()))) return 'cloud';
    return deviceReady ? 'device' : null;
};

/**
 * Whether the on-device model should look at this transcript at all: a short phrase
 * that plainly asks for something (utils/spokenRequest requestActions). Everything
 * else is dictation, so a small model never gets the chance to turn plain speech
 * into an edit.
 */
export const isDeviceAgentCandidate = (transcript: string, currentContent?: string): boolean =>
    isSpokenRequestCandidate(transcript, currentContent);

const dictation = (transcript: string): VoiceNoteResult => ({
    originalText: transcript,
    processedText: null,
    hasInstruction: false,
    mode: 'none',
    contentAction: 'none',
    needsConfirmation: false,
    confirmationKind: '',
    confirmationMessage: null,
    titleAction: 'none',
    titleValue: null,
    suggestedTitle: null,
    success: true,
});

/**
 * The on-device agent. Same result shape as the server's. The model reads what is asked
 * in one short answer; a text to write, or the note to rework, is a second generation.
 * Changes of a list and reminders come back as `onPhone`, for the note to make with the
 * same code as the rules (utils/instantVoice). Whatever fails is plain dictation.
 */
export const processVoiceNoteOnDevice = async (
    transcript: string,
    currentContent: string,
    options: {
        /** When it was said: a recording transcribed later still means that "tomorrow". */
        saidAt?: Date;
        /** Stops the model: the person cancelled, or it took too long. */
        signal?: AbortSignal;
    } = {},
): Promise<VoiceNoteResult> => {
    const text = transcript.trim();
    const actions = requestActions(text, currentContent);
    if (actions.length === 0) return dictation(text);
    const startedAt = Date.now();
    try {
        const raw = await generateWithLocalLLM(requestPrompt(text, currentContent, actions), {
            jsonSchema: requestSchema(actions), maxTokens: 384, signal: options.signal,
        });
        const request = readRequestAnswer(raw, text, currentContent, actions, options.saidAt ?? new Date());
        console.log(`[VoiceAgent] On-device: ${request.kind} in ${Date.now() - startedAt} ms`);
        const base = { ...dictation(text), suggestedTitle: 'title' in request && request.title ? request.title : null };

        if (request.kind === 'rename') return { ...base, titleAction: 'set', titleValue: request.name };
        if (request.kind === 'edit') return { ...base, onPhone: { phrase: request.phrase, ticked: request.ticked } };
        if (request.kind === 'remind') return { ...base, onPhone: { reminder: request.reminder } };
        if (request.kind === 'list') {
            return {
                ...base,
                hasInstruction: true,
                mode: request.todo ? 'todo' : 'list',
                contentAction: 'append',
                processedText: dedupeChecklistItems(request.items).map((item) => (request.todo ? `- [ ] ${item}` : `- ${item}`)).join('\n'),
                // Things named in the words go where the words would; the note's own text made into a list is a version.
                ...(request.fromNote ? {} : { onPhone: { insert: true as const } }),
            };
        }
        if (request.kind === 'write') {
            const written = tidyWritten(await generateWithLocalLLM(writePrompt(text, currentContent), {
                systemPrompt: WRITER_SYSTEM_PROMPT, maxTokens: 700, signal: options.signal,
            }));
            // Stopped halfway: half a letter is not an answer.
            if (!written || options.signal?.aborted) return base;
            const isList = written.split('\n').filter((line) => line.trim()).every((line) => /^\s*[-*]\s*\[[ xX]?\]\s+\S/.test(line));
            return {
                ...base,
                hasInstruction: true,
                mode: isList ? 'todo' : 'edit_content',
                contentAction: 'append',
                processedText: isList ? cleanChecklistMarkdown(written, { mode: 'plan' }) : written,
                onPhone: { insert: true },
            };
        }
        if (request.kind === 'change' && currentContent.trim().length <= LONGEST_NOTE_TO_CHANGE) {
            const changed = tidyWritten(await generateWithLocalLLM(changePrompt(text, currentContent), {
                maxTokens: 1800, signal: options.signal,
            }));
            if (!changed || options.signal?.aborted) return base;
            return { ...base, hasInstruction: true, mode: 'edit_content', contentAction: 'replace', processedText: changed };
        }
        return base;
    } catch (error) {
        console.warn('[VoiceAgent] On-device agent failed', error instanceof Error ? error.message : 'unknown');
        return dictation(text);
    }
};
