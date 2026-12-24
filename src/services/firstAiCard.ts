import AsyncStorage from '@react-native-async-storage/async-storage';
import { transcriptionSuccesses } from './returnPrompts';
import { FIRST_AI_CARD } from '../utils/featureFlags';
import {
    firstAiCardDecision,
    initialFirstAiCardState,
    parseFirstAiCardState,
    type FirstAiCardInput,
    type FirstAiCardState,
} from '../utils/firstAiCard';

/**
 * The count of first notes for "Vaulto noticed" (utils/firstAiCard.ts). It
 * stays on the phone. Read and written only with FIRST_AI_CARD on.
 */
const STORAGE_KEY = 'vaulto_first_ai_card_v1';

let queue: Promise<unknown> = Promise.resolve();

/**
 * Whether the pass runs for this transcription; the note is counted (and
 * marked as done) in the same step, so two transcriptions finishing together
 * cannot both run for one note. Never throws: false on any failure.
 */
export function claimFirstAiCard(input: Omit<FirstAiCardInput, 'enabled'>): Promise<boolean> {
    // Off: storage is not even read, whoever calls.
    if (!FIRST_AI_CARD) return Promise.resolve(false);
    const next = queue.then(async () => {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        const stored = parseFirstAiCardState(raw);
        // Counted before this note: the transcription that brought it is already in.
        const state: FirstAiCardState = initialFirstAiCardState(stored, stored ? 0 : Math.max(0, (await transcriptionSuccesses()) - 1));
        const decision = firstAiCardDecision(state, { ...input, enabled: FIRST_AI_CARD });
        if (decision.next !== state || !stored) await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(decision.next));
        return decision.run;
    });
    queue = next.catch(() => undefined);
    return next.catch(() => false);
}
