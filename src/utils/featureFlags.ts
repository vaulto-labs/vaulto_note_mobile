// The all-on-device provider ("Local"): Whisper for voice and an on-device LLM
// (Qwen3.5) for AI edits, the notes chat and tasks — everything works offline.
export const LOCAL_MODELS_ENABLED = true;

// On-device Whisper on its own (transcription and live dictation), usable with any
// provider, including the cloud ones.
export const LOCAL_WHISPER_ENABLED = true;

// Custom AI (own OpenAI-compatible key or server). Hidden while on-device AI covers
// the private/offline case; the code stays so it can return with one switch.
export const CUSTOM_AI_ENABLED = false;

// Handwriting/drawing canvas in notes (pens, text labels, paper).
export const DRAWING_ENABLED = true;

// "Vaulto noticed": after a cloud transcription of one of the first 3 real notes,
// one background AI pass (gist + tasks) shown as a card under the text
// (utils/firstAiCard.ts). Off until the owner approves running cloud AI without
// a tap; off, the editor behaves exactly as without it (the usual chips).
export const FIRST_AI_CARD = false;

export const isLocalAIProvider = (value: string | null | undefined): boolean => {
    return value === 'local' || value === 'local_whisper' || value === 'local_llm';
};
