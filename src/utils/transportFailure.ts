import { isNetworkError } from './errorMessage';

/**
 * Whether a request failed on the way, before any answer came back: offline,
 * Wi-Fi without internet, a timeout, a dropped connection. Decided by what the
 * error is (axios code, abort, a request with no response) and only then by its
 * text, so a message reworded or translated does not turn into "Error".
 * An answer from the server (any HTTP status) is never a transport failure.
 */
const TRANSPORT_CODES = new Set([
    'ECONNABORTED', // axios timeout
    'ETIMEDOUT',
    'ERR_NETWORK',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
]);
const TIMEOUT_TEXT = /\btime(?:d)? ?out\b|timeout of \d+ms exceeded/i;

export const isTransportFailure = (error: unknown): boolean => {
    if (!error) return false;
    const e = error as { response?: unknown; request?: unknown; code?: unknown; name?: unknown; message?: unknown };
    if (typeof error === 'object' && e.response) return false;
    if (typeof e.code === 'string' && TRANSPORT_CODES.has(e.code)) return true;
    if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
    // axios: the request went out and nothing came back.
    if (typeof error === 'object' && e.request && !e.response && typeof e.code === 'string' && e.code !== 'ERR_CANCELED') return true;
    if (isNetworkError(error)) return true;
    const text = typeof error === 'string' ? error : typeof e.message === 'string' ? e.message : '';
    return TIMEOUT_TEXT.test(text);
};

/**
 * A transcription that ended without text because the network failed, not the
 * request: the service marks it `errorKind: 'network'` (this includes "could not
 * verify the cloud AI provider" and a guest session still on its way), else the
 * error itself says so. Such a recording is kept and tried again.
 */
export const isTranscriptionTransportFailure = (result: { error?: unknown; errorKind?: string; httpStatus?: number }): boolean =>
    result.errorKind === 'network' || (result.errorKind !== 'cloudOff' && (isTransportFailure(result.error) || isServerUnavailable(result)));

/** Answers of a proxy in front of a server that is down or restarting (a deploy). */
const UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
/**
 * The proxy's own HTML page instead of the service's JSON (nginx "502 Bad
 * Gateway", "503 Service Temporarily Unavailable", "504 Gateway Time-out"),
 * or that page failing to parse as JSON.
 */
const UNAVAILABLE_TEXT = /<html|<!doctype html|\bbad gateway\b|\bservice (?:temporarily )?unavailable\b|\bgateway time-?out\b|JSON Parse error: Unexpected (?:character|token): <|Unexpected token '?<'?/i;

/**
 * The server answered, but only to say it is not there right now: 502, 503,
 * 504 (in `httpStatus` or a custom provider's "API error: 503 - …") or a
 * proxy's HTML error page. The same request is expected to work in a minute,
 * so, like a dropped connection, the recording goes again with the usual
 * pauses instead of waiting for Retry. A 500 (the service failed on this
 * request) is not here.
 */
export const isServerUnavailable = (result: { error?: unknown; errorKind?: string; httpStatus?: number }): boolean => {
    if (result.errorKind === 'cloudOff') return false;
    const text = typeof result.error === 'string' ? result.error
        : result.error && typeof (result.error as { message?: unknown }).message === 'string' ? (result.error as { message: string }).message
            : '';
    const custom = /^API error: (\d{3})\b/.exec(text);
    const status = typeof result.httpStatus === 'number' ? result.httpStatus : custom ? Number(custom[1]) : undefined;
    // Another status is the server's own answer, whatever page came with it.
    if (status !== undefined) return UNAVAILABLE_STATUSES.has(status);
    return UNAVAILABLE_TEXT.test(text);
};

/**
 * One quick second try of a Vaulto cloud transcription, before a ready model on
 * the phone takes over or the recording waits for the background queue. A
 * gateway restart answers 502/503/504 (or drops the connection) for 1–3 s; the
 * phone's tiny/base model would spend minutes and battery on a long recording
 * and write it worse.
 */
export const CLOUD_RETRY_PAUSE_MS = 2500;
/** The longest pause, whatever Retry-After asks for: the person is waiting. */
export const CLOUD_RETRY_MAX_PAUSE_MS = 5000;
/**
 * A failure that came back this fast is retried whatever the size: nothing (or
 * little) was uploaded, e.g. a refused connection or a provider check that failed.
 */
export const CLOUD_RETRY_FAST_FAILURE_MS = 5000;
/**
 * Up to this size the file goes again even after a slow failure. nginx buffers
 * the whole body before it asks the gateway, so its 502 comes after the full
 * upload and a second try costs another one. 10 MB is ~20 min at the 64 kbit/s
 * we record: on mobile data 10–60 s, still far less than the phone's model on
 * such a recording; anything larger is a meeting-sized upload that is not
 * repeated on a guess.
 */
export const CLOUD_RETRY_MAX_BYTES = 10 * 1024 * 1024;

/** Retry-After in milliseconds (delay-seconds or an HTTP date), if readable. */
export const retryAfterMs = (header: string | null | undefined, now = Date.now()): number | undefined => {
    const value = header?.trim();
    if (!value) return undefined;
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
};

/**
 * The pause before the one second try, or null for none. `transient`: the
 * gateway was unavailable for a moment (502/503/504, its proxy's error page, a
 * dropped connection, the provider check unreachable), never a timeout, a 500,
 * refused audio, a limit or a 413.
 */
export const cloudRetryPause = (attempt: {
    transient: boolean;
    sizeBytes: number;
    elapsedMs: number;
    retryAfter?: string | null;
    now?: number;
}): number | null => {
    if (!attempt.transient) return null;
    if (attempt.sizeBytes > CLOUD_RETRY_MAX_BYTES && attempt.elapsedMs >= CLOUD_RETRY_FAST_FAILURE_MS) return null;
    const asked = retryAfterMs(attempt.retryAfter, attempt.now);
    return Math.min(CLOUD_RETRY_MAX_PAUSE_MS, asked ?? CLOUD_RETRY_PAUSE_MS);
};

/** The pause itself (a seam for tests). */
export const pauseBeforeCloudRetry = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
