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
export const isTranscriptionTransportFailure = (result: { error?: unknown; errorKind?: string }): boolean =>
    result.errorKind === 'network' || (result.errorKind !== 'cloudOff' && isTransportFailure(result.error));
