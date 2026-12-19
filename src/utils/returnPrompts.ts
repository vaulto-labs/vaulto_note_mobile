/**
 * When to offer the daily reminder, the one-tap record button (home-screen widget,
 * Quick Settings tile) and when to ask for a Google Play rating. Pure, so the timing is tested without a
 * phone: tests/returnPrompts.test.cjs.
 *
 * Both follow a transcription that produced real text. A two-word microphone check
 * is not a reason to ask for anything.
 */

export type ReturnPromptState = {
    /** Transcriptions that produced meaningful text. */
    successes: number;
    /** Local days (YYYY-MM-DD) with such a transcription, oldest first, at most MAX_DAYS. */
    days: string[];
    quickAccessOfferedAt: number | null;
    reviewAskedAt: number | null;
    /** "Want a nudge tomorrow?" was shown (once, whatever the answer). */
    dailyNudgeOfferedAt: number | null;
};

export type ReturnPrompt = 'dailyNudge' | 'quickAccess' | 'review';

export const EMPTY_RETURN_PROMPT_STATE: ReturnPromptState = {
    successes: 0,
    days: [],
    quickAccessOfferedAt: null,
    reviewAskedAt: null,
    dailyNudgeOfferedAt: null,
};

/** Shorter text is a microphone check ("one two three"), not a note. */
export const MEANINGFUL_TEXT_CHARS = 20;
/** A rating is asked for after this many real notes… */
export const REVIEW_MIN_SUCCESSES = 4;
/** …made on at least this many different days: the person came back. */
export const REVIEW_MIN_DAYS = 2;
/** Google Play decides whether its card appears; we do not ask more often than this. */
export const REVIEW_REPEAT_MS = 120 * 24 * 60 * 60 * 1000;
/** Two prompts are never shown this close together: the second waits for a later visit to the list. */
export const PROMPT_GAP_MS = 30 * 60 * 1000;
const MAX_DAYS = 8;

export const localDay = (now: Date): string => {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

const timestamp = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

/** Stored JSON from any earlier version, or nothing: never throws. */
export const parseReturnPromptState = (raw: string | null | undefined): ReturnPromptState => {
    if (!raw) return EMPTY_RETURN_PROMPT_STATE;
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object') return EMPTY_RETURN_PROMPT_STATE;
        const successes = Number.isInteger(value.successes) && value.successes > 0 ? value.successes : 0;
        const days = Array.isArray(value.days)
            ? value.days.filter((day: unknown): day is string => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)).slice(-MAX_DAYS)
            : [];
        return {
            successes,
            days,
            quickAccessOfferedAt: timestamp(value.quickAccessOfferedAt),
            reviewAskedAt: timestamp(value.reviewAskedAt),
            dailyNudgeOfferedAt: timestamp(value.dailyNudgeOfferedAt),
        };
    } catch {
        return EMPTY_RETURN_PROMPT_STATE;
    }
};

export const recordTranscription = (state: ReturnPromptState, text: string, now: Date): ReturnPromptState => {
    if (text.trim().length < MEANINGFUL_TEXT_CHARS) return state;
    const day = localDay(now);
    const days = state.days.includes(day) ? state.days : [...state.days, day].slice(-MAX_DAYS);
    return { ...state, successes: state.successes + 1, days };
};

export type QuickAccessSupport = {
    /** The launcher accepts a request to pin our widget (Android 8+). */
    canPinWidget: boolean;
    /** The system can offer to add our Quick Settings tile (Android 13+). */
    canAddTile: boolean;
};

/**
 * At most one prompt at a time. Right after the first real note (typed or
 * transcribed) back on the list: "Want a nudge tomorrow?", once. The record
 * button follows after the first transcription, once, on a later visit to the
 * list than any other prompt. A rating is asked for later still, never on the
 * day of another prompt.
 */
export const pickReturnPrompt = (
    state: ReturnPromptState,
    support: QuickAccessSupport & {
        canReview: boolean;
        /**
         * A real note was just made away from the list (not at start-up), the
         * daily reminder is off and notifications are not blocked.
         */
        canNudge?: boolean;
    },
    now: number,
): ReturnPrompt | null => {
    const recent = (at: number | null) => at !== null && now - at >= 0 && now - at < PROMPT_GAP_MS;
    if (support.canNudge && state.dailyNudgeOfferedAt === null && !recent(state.quickAccessOfferedAt) && !recent(state.reviewAskedAt)) {
        return 'dailyNudge';
    }
    if (state.successes < 1) return null;
    if (state.quickAccessOfferedAt === null && (support.canPinWidget || support.canAddTile)) {
        return recent(state.dailyNudgeOfferedAt) ? null : 'quickAccess';
    }
    if (!support.canReview) return null;
    if (state.successes < REVIEW_MIN_SUCCESSES || state.days.length < REVIEW_MIN_DAYS) return null;
    // Not in the session that already showed another offer.
    const sameDay = (at: number | null) => at !== null && localDay(new Date(at)) === localDay(new Date(now));
    if (sameDay(state.quickAccessOfferedAt) || sameDay(state.dailyNudgeOfferedAt)) return null;
    if (state.reviewAskedAt !== null && now - state.reviewAskedAt < REVIEW_REPEAT_MS) return null;
    return 'review';
};

export const markReturnPromptShown = (state: ReturnPromptState, prompt: ReturnPrompt, now: number): ReturnPromptState =>
    prompt === 'quickAccess' ? { ...state, quickAccessOfferedAt: now }
        : prompt === 'dailyNudge' ? { ...state, dailyNudgeOfferedAt: now }
            : { ...state, reviewAskedAt: now };

/**
 * After "Share -> Vaulto" the app opens on the list for a moment and then on the
 * shared note. A prompt due on that list would pop up over the new note, so none is
 * shown while a share is being imported or for this long after it arrived.
 */
export const SHARE_QUIET_MS = 15 * 1000;

export const quietForShare = (shareBusy: boolean, lastShareAt: number | null, now: number): boolean =>
    shareBusy || (lastShareAt !== null && now - lastShareAt >= 0 && now - lastShareAt < SHARE_QUIET_MS);
