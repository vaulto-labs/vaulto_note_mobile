/**
 * The gateway refuses cloud transcription with 403 `transcription_exhausted` in
 * two different cases (usage_service.resolve_transcription_charge_seconds and
 * reserve_quota), told apart by `meta.remaining_seconds`:
 *
 * - nothing left (`remaining_seconds: 0`): the minutes are used up;
 * - some left, but the recording is longer (`remaining_seconds > 0`,
 *   `requested_seconds` = the recording's length). A clip of up to a minute
 *   goes through on any balance, so this is a recording of more than a minute.
 *   Nothing is charged: the whole balance is still there.
 *
 * Saying "minutes used up" in the second case reads as if the minutes were
 * taken (2026-12-19). Pure, so the wording rule is tested (tests/errorPaths).
 */

export const TRANSCRIPTION_EXHAUSTED = 'transcription_exhausted';

/** What a limit refusal says, read from the 403 body. */
export interface LimitDetail {
    reason?: string;
    remainingSeconds?: number;
    requestedSeconds?: number;
}

const finiteNumber = (value: unknown): number | undefined => {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

/** `{"detail", "code"?, "meta"?}` from the gateway (older shapes nest it in `detail`). */
export const limitDetailOfBody = (body: unknown): LimitDetail => {
    const b = (body ?? {}) as Record<string, any>;
    const meta = (b.meta ?? b.detail?.meta ?? (typeof b.detail === 'object' ? b.detail : null) ?? {}) as Record<string, unknown>;
    const reason = b.code ?? meta.reason ?? b.detail?.reason;
    return {
        reason: typeof reason === 'string' ? reason : undefined,
        remainingSeconds: finiteNumber(meta.remaining_seconds),
        requestedSeconds: finiteNumber(meta.requested_seconds),
    };
};

/** The sheet's figures when a recording is longer than the minutes left. */
export interface RecordingOverBalance {
    /** Whole minutes left, rounded down; "<1" under a minute. */
    left: string;
    /** The recording in whole minutes, rounded up; null when the server did not say. */
    length: number | null;
}

/**
 * Null unless the refusal is "longer than what is left": a transcription refusal
 * with a balance above zero. The balance comes from the refusal itself, else
 * from the usage the app already has (an older server without `meta`).
 */
export const recordingOverBalance = (
    detail: LimitDetail | null | undefined,
    knownRemainingSeconds?: number | null,
): RecordingOverBalance | null => {
    if (!detail || detail.reason !== TRANSCRIPTION_EXHAUSTED) return null;
    const remaining = detail.remainingSeconds ?? finiteNumber(knownRemainingSeconds);
    if (remaining === undefined || remaining <= 0) return null;
    const requested = detail.requestedSeconds;
    // Not longer after all (a race with another device): no figures to show.
    if (requested !== undefined && requested <= remaining) return null;
    const minutesLeft = Math.floor(remaining / 60);
    return {
        left: minutesLeft < 1 ? '<1' : String(minutesLeft),
        length: requested !== undefined && requested > 0 ? Math.max(1, Math.ceil(requested / 60)) : null,
    };
};
