/**
 * When to offer the daily reminder, the one-tap record button (home-screen widget,
 * Quick Settings tile) and when to ask for a store rating (Google Play, App Store). Pure, so the timing is tested without a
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
    /** "Want a nudge tomorrow?" was last shown. */
    dailyNudgeOfferedAt: number | null;
    /** How many times it was shown. Closed without an answer (back, a tap outside) it comes back, up to DAILY_NUDGE_MAX_SHOWS. */
    dailyNudgeShows: number;
    /** It was answered: "No, thanks" or a time. Never shown again. */
    dailyNudgeAnsweredAt: number | null;
    /** A reminder was last set by the person (or notifications refused for it): no other question right after. */
    reminderAskedAt: number | null;
    /** The latest transcription gave no text: not the moment to ask for a rating. */
    lastTranscriptionFailed: boolean;
};

export type ReturnPrompt = 'dailyNudge' | 'quickAccess' | 'review';

export const EMPTY_RETURN_PROMPT_STATE: ReturnPromptState = {
    successes: 0,
    days: [],
    quickAccessOfferedAt: null,
    reviewAskedAt: null,
    dailyNudgeOfferedAt: null,
    dailyNudgeShows: 0,
    dailyNudgeAnsweredAt: null,
    reminderAskedAt: null,
    lastTranscriptionFailed: false,
};

/** Shorter text is a microphone check ("one two three"), not a note. */
export const MEANINGFUL_TEXT_CHARS = 20;
/**
 * A rating is asked for after this many real notes, however few days they took.
 * Nothing is asked before the store's card ("Do you like it?" is against Google
 * Play's rules).
 */
export const REVIEW_MIN_SUCCESSES = 3;
/** The store decides whether its card appears; we do not ask more often than this. */
export const REVIEW_REPEAT_MS = 120 * 24 * 60 * 60 * 1000;
/** Two prompts are never shown this close together: the second waits for a later visit to the list. */
export const PROMPT_GAP_MS = 30 * 60 * 1000;
const MAX_DAYS = 8;
/**
 * The reminder card closed without an answer (system back, a tap outside, the
 * app left) is put off, not refused: it comes back after a later note on
 * another day, at most this many times in all.
 */
export const DAILY_NUDGE_MAX_SHOWS = 3;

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
        const dailyNudgeOfferedAt = timestamp(value.dailyNudgeOfferedAt);
        const shows = Number.isInteger(value.dailyNudgeShows) && value.dailyNudgeShows > 0 ? value.dailyNudgeShows : 0;
        return {
            successes,
            days,
            quickAccessOfferedAt: timestamp(value.quickAccessOfferedAt),
            reviewAskedAt: timestamp(value.reviewAskedAt),
            dailyNudgeOfferedAt,
            // Earlier versions stored only that the card was shown: once.
            dailyNudgeShows: dailyNudgeOfferedAt !== null ? Math.max(shows, 1) : shows,
            dailyNudgeAnsweredAt: timestamp(value.dailyNudgeAnsweredAt),
            reminderAskedAt: timestamp(value.reminderAskedAt),
            lastTranscriptionFailed: value.lastTranscriptionFailed === true,
        };
    } catch {
        return EMPTY_RETURN_PROMPT_STATE;
    }
};

/** How the latest transcription ended, apart from counting it (a retry counts no new note). */
export const recordTranscriptionFailed = (state: ReturnPromptState, failed: boolean): ReturnPromptState =>
    state.lastTranscriptionFailed === failed ? state : { ...state, lastTranscriptionFailed: failed };

export const recordTranscription = (previous: ReturnPromptState, text: string, now: Date): ReturnPromptState => {
    const state = recordTranscriptionFailed(previous, false);
    if (text.trim().length < MEANINGFUL_TEXT_CHARS) return state;
    const day = localDay(now);
    const days = state.days.includes(day) ? state.days : [...state.days, day].slice(-MAX_DAYS);
    return { ...state, successes: state.successes + 1, days };
};

/** The reminder card may still be shown some day: not answered and not shown too often. */
export const dailyNudgeStillOpen = (state: ReturnPromptState): boolean =>
    state.dailyNudgeAnsweredAt === null && state.dailyNudgeShows < DAILY_NUDGE_MAX_SHOWS;

export const markDailyNudgeAnswered = (state: ReturnPromptState, now: number): ReturnPromptState =>
    state.dailyNudgeAnsweredAt !== null ? state : { ...state, dailyNudgeAnsweredAt: now };

export type QuickAccessSupport = {
    /** The launcher accepts a request to pin our widget (Android 8+). */
    canPinWidget: boolean;
    /** The system can offer to add our Quick Settings tile (Android 13+). */
    canAddTile: boolean;
};

/**
 * At most one prompt at a time, and none on the first day: the first notes are
 * for looking at. After REVIEW_MIN_SUCCESSES transcriptions a rating is asked for,
 * before the other two, never on the day of another prompt nor after a
 * transcription that failed. After a note on a later day, back on the list: "Want a
 * nudge tomorrow?"; closed without an answer, again after a note on a later day,
 * DAILY_NUDGE_MAX_SHOWS in all. The record button follows after the first
 * transcription, once, on a later visit to the list than any other prompt.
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
    const sameDay = (at: number | null) => at !== null && localDay(new Date(at)) === localDay(new Date(now));
    // The first day is for the app itself: no card asks for anything until the person is back.
    if (!state.days.some((day) => day !== localDay(new Date(now)))) return null;
    // Asked for already, also by an earlier version: not again within the repeat window.
    if (support.canReview && state.successes >= REVIEW_MIN_SUCCESSES && !state.lastTranscriptionFailed
        && (state.reviewAskedAt === null || now - state.reviewAskedAt >= REVIEW_REPEAT_MS)
        && !sameDay(state.quickAccessOfferedAt) && !sameDay(state.dailyNudgeOfferedAt) && !recent(state.reminderAskedAt)) {
        return 'review';
    }
    if (support.canNudge && dailyNudgeStillOpen(state) && !sameDay(state.dailyNudgeOfferedAt)
        // A reminder about a note already brings the person back.
        && !sameDay(state.reminderAskedAt)
        && !recent(state.quickAccessOfferedAt) && !recent(state.reviewAskedAt)) {
        return 'dailyNudge';
    }
    if (state.successes < 1) return null;
    if (state.quickAccessOfferedAt !== null || !(support.canPinWidget || support.canAddTile)) return null;
    return [state.dailyNudgeOfferedAt, state.reviewAskedAt, state.reminderAskedAt].some((at) => recent(at)) ? null : 'quickAccess';
};

/** The person tapped "Remind me": set, or notifications refused. Either way enough questions for now. */
export const markReminderAsked = (state: ReturnPromptState, now: number): ReturnPromptState =>
    ({ ...state, reminderAskedAt: now });

export const markReturnPromptShown = (state: ReturnPromptState, prompt: ReturnPrompt, now: number): ReturnPromptState =>
    prompt === 'quickAccess' ? { ...state, quickAccessOfferedAt: now }
        : prompt === 'dailyNudge' ? { ...state, dailyNudgeOfferedAt: now, dailyNudgeShows: state.dailyNudgeShows + 1 }
            : { ...state, reviewAskedAt: now };

/**
 * "Rate Vaulto" in Settings: the store page itself, tried in this order. Not the
 * rating card: the store may silently not show it, and a tap must do something.
 */
export const storeReviewUrls = (platform: string): string[] =>
    platform === 'ios'
        ? ['https://apps.apple.com/app/id6824942467?action=write-review']
        : [
            'market://details?id=com.vaultonotemobile',
            'https://play.google.com/store/apps/details?id=com.vaultonotemobile',
        ];

/**
 * After "Share -> Vaulto" the app opens on the list for a moment and then on the
 * shared note. A prompt due on that list would pop up over the new note, so none is
 * shown while a share is being imported or for this long after it arrived.
 */
export const SHARE_QUIET_MS = 15 * 1000;

export const quietForShare = (shareBusy: boolean, lastShareAt: number | null, now: number): boolean =>
    shareBusy || (lastShareAt !== null && now - lastShareAt >= 0 && now - lastShareAt < SHARE_QUIET_MS);
