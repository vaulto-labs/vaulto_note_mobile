/**
 * Screen-reader seeking for the audio player (VoiceOver/TalkBack swipe up/down
 * on an "adjustable" control). Pure, so it is unit-tested in tests/audioSeek.test.cjs.
 */

/** 10 s on longer recordings, 5 % (at least 1 s) on short ones. */
export const accessibleSeekStepSeconds = (durationSeconds: number): number => {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
    return Math.min(10, Math.max(1, durationSeconds * 0.05));
};

/** Where an increment (+1) or decrement (-1) lands, kept inside the recording. */
export const accessibleSeekTarget = (
    positionSeconds: number,
    durationSeconds: number,
    direction: 1 | -1,
): number => {
    const step = accessibleSeekStepSeconds(durationSeconds);
    if (step === 0) return 0;
    const from = Number.isFinite(positionSeconds) ? positionSeconds : 0;
    return Math.max(0, Math.min(durationSeconds, from + direction * step));
};

/** m:ss, the same clock the player shows. */
export const formatClock = (seconds: number): string => {
    const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
};

/** Speeds offered by the players, in the order a tap steps through them. */
export const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;

/** A stored or unknown speed becomes one the players offer (normal otherwise). */
export const normalizePlaybackRate = (value: unknown): number => {
    const rate = typeof value === 'string' ? Number(value) : value;
    return typeof rate === 'number' && (PLAYBACK_RATES as readonly number[]).includes(rate) ? rate : 1;
};

/** The speed after a tap on the speed button: the next one, then back to 1×. */
export const nextPlaybackRate = (rate: number): number => {
    const index = (PLAYBACK_RATES as readonly number[]).indexOf(normalizePlaybackRate(rate));
    return PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length];
};

/** "1×", "1.25×", "1.5×", "2×" (the label of the speed button). */
export const formatPlaybackRate = (rate: number): string => `${normalizePlaybackRate(rate)}×`;

/** How far the back/forward buttons jump, in seconds. */
export const SKIP_SECONDS = 10;

/**
 * Where a back (-) or forward (+) jump lands, kept inside the recording. A jump
 * forward past the end stops at the end; with no known length only the start
 * bounds it.
 */
export const skipTarget = (positionSeconds: number, durationSeconds: number, deltaSeconds: number): number => {
    const from = Number.isFinite(positionSeconds) && positionSeconds > 0 ? positionSeconds : 0;
    const target = Math.max(0, from + (Number.isFinite(deltaSeconds) ? deltaSeconds : 0));
    return Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.min(durationSeconds, target) : target;
};
