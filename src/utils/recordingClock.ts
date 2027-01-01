/**
 * Pure timing and exit rules for the voice recorder, kept free of React Native
 * so they can be unit-tested (tests/recordingClock.test.cjs).
 */

/**
 * Counts only the time the microphone is actually recording: paused spans
 * are left out, so 5 s speech + 30 s pause + 5 s speech is 10 s.
 */
export class ActiveClock {
    private accumulatedMs = 0;
    private runningSince: number | null = null;

    start(now: number): void {
        this.accumulatedMs = 0;
        this.runningSince = now;
    }

    pause(now: number): void {
        if (this.runningSince === null) return;
        this.accumulatedMs += Math.max(0, now - this.runningSince);
        this.runningSince = null;
    }

    resume(now: number): void {
        if (this.runningSince !== null) return;
        this.runningSince = now;
    }

    reset(): void {
        this.accumulatedMs = 0;
        this.runningSince = null;
    }

    elapsedMs(now: number): number {
        const running = this.runningSince === null ? 0 : Math.max(0, now - this.runningSince);
        return this.accumulatedMs + running;
    }
}

/**
 * Length of one recorded file. The recorder's own count (which already skips
 * pauses on Android and iOS) is preferred; our pause-aware clock is the fallback.
 * A native value well above our clock would mean pauses were counted after all,
 * so the clock wins then.
 */
export const resolveRecordedMs = (nativeMs: number | null | undefined, trackedMs: number): number => {
    const tracked = Number.isFinite(trackedMs) && trackedMs > 0 ? trackedMs : 0;
    if (typeof nativeMs === 'number' && Number.isFinite(nativeMs) && nativeMs > 0) {
        if (tracked > 0 && nativeMs > tracked + 2000) return tracked;
        return nativeMs;
    }
    return tracked;
};

/** Whole seconds shown on the card and stored as audio_duration. */
export const msToStoredSeconds = (ms: number): number =>
    Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0;

/**
 * Whole seconds the recorder's timer shows for `ms` of recorded time. Done
 * freezes this value and it is what the recording is stored with, so the
 * note's chip and the player never disagree with the timer by a second.
 */
export const shownRecordingSeconds = (ms: number): number =>
    Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;

/** Longer recordings ask before they are thrown away (bin tap or system Back). */
export const DISCARD_CONFIRM_AFTER_SECONDS = 5;

/** How long the second tap on the bin is waited for (shown as a draining ring). */
export const DISCARD_CONFIRM_WINDOW_MS = 6000;

export type RecorderBackAction = 'close' | 'ask' | 'ignore';

/**
 * What Android Back / the back gesture does in the recorder panel. It must not
 * silently delete anything worth keeping: a recording past the confirm
 * threshold, or a meeting with finished parts, gets a continue/save/delete choice.
 */
export const recorderBackAction = (state: {
    isRecording: boolean;
    isStopping: boolean;
    durationSeconds: number;
    meetingSegments: number;
}): RecorderBackAction => {
    if (state.isStopping) return 'ignore';
    if (state.meetingSegments > 0) return 'ask';
    if (state.isRecording && state.durationSeconds >= DISCARD_CONFIRM_AFTER_SECONDS) return 'ask';
    return 'close';
};

/**
 * A meeting is recorded in parts of 4.5 minutes and a note stops at 5, but not
 * while the screen is off: JS timers stand still on Android. A part longer than
 * this is cut for its transcript: the phone's model and the server (30 min a
 * request) take no hour in one piece. A note past the limit goes on as a meeting.
 */
export const LONG_MEETING_PART_SECONDS = 9 * 60;
export const OVERGROWN_NOTE_SECONDS = 20 * 60;

/** The recorder warns this long before its length limit stops the recording. */
export const RECORDING_LIMIT_WARNING_SECONDS = 30;

export interface RecordingLimitState {
    /** Whole seconds left before the limit (never below 0). */
    remainingSeconds: number;
    /** Close to the limit: the timer turns amber and says how much is left. */
    warning: boolean;
    /** The limit is reached: the recording is stopped and saved. */
    reached: boolean;
}

/**
 * How close a recording is to its length limit (5 min for a note, 60 for a
 * meeting). A recording used to stop at the limit with no notice at all.
 */
export const recordingLimitState = (
    elapsedSeconds: number,
    limitSeconds: number,
    warnBeforeSeconds: number = RECORDING_LIMIT_WARNING_SECONDS,
): RecordingLimitState => {
    const limit = Number.isFinite(limitSeconds) && limitSeconds > 0 ? Math.floor(limitSeconds) : 0;
    if (!limit) return { remainingSeconds: Infinity, warning: false, reached: false };
    const elapsed = Number.isFinite(elapsedSeconds) && elapsedSeconds > 0 ? Math.floor(elapsedSeconds) : 0;
    const remainingSeconds = Math.max(0, limit - elapsed);
    const reached = remainingSeconds === 0;
    const warnBefore = Number.isFinite(warnBeforeSeconds) && warnBeforeSeconds > 0 ? warnBeforeSeconds : 0;
    return { remainingSeconds, warning: !reached && remainingSeconds <= warnBefore, reached };
};
