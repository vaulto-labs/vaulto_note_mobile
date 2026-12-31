import { canReachServer } from '../utils/connectivity';
import { LLM_LIMIT_REASON, UsageLimitError } from '../utils/aiLimitState';
import { isTransportFailure } from '../utils/transportFailure';
import { isServerUnreachableError } from '../utils/sessionErrors';
import { isLocalLLMReady } from './effectiveProvider';
import { getSelectedLocalLLMModel, isLocalLLMModelSupportedByDevice } from './LocalLLMService';

/**
 * Text AI that the cloud could not do is done by the model on the phone, silently:
 * no question, no notice. Only in this direction: nothing here ever sends a request
 * that was meant for the phone.
 */

/** The model on the phone is downloaded, switched on, and fits this phone's memory. */
export const canUseDeviceModel = async (): Promise<boolean> => {
    try {
        return (await isLocalLLMReady()) && await isLocalLLMModelSupportedByDevice((await getSelectedLocalLLMModel()).key);
    } catch {
        return false;
    }
};

const statusOf = (error: unknown): number | undefined => {
    const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown };
    if (typeof status === 'number') return status;
    // The person's own server: "API Error: 503 - …".
    const own = typeof message === 'string' ? /^API Error: (\d{3})\b/i.exec(message) : null;
    return own ? Number(own[1]) : undefined;
};

/** Too much at once, too often, or a server that asks for another model (412): the phone has none of these. */
const DEVICE_STATUSES = new Set([408, 412, 413, 429]);

/**
 * Whether the phone may answer instead: the network, the server, the AI allowance or
 * its provider failed. Not a sign-in that is needed, a refused key or a wrong request.
 */
export const isCloudFailure = (error: unknown): boolean => {
    if (error instanceof UsageLimitError || (error as { name?: string } | null)?.name === 'UsageLimitError') return true;
    const name = (error as { name?: string } | null)?.name;
    if (name === 'CloudAIProviderUnavailable' || name === 'CloudAIDisabled' || isServerUnreachableError(error)) return true;
    const status = statusOf(error);
    if (status !== undefined) return status >= 500 || DEVICE_STATUSES.has(status);
    if ((error as { message?: string } | null)?.message === 'LLM returned empty response') return true;
    return isTransportFailure(error);
};

/** An answer takes this long at most (the timeout of api/sessionFetch, which a signal of our own switches off). */
const CLOUD_TIMEOUT_MS = 120_000;
/**
 * Wi-Fi without internet drops packets silently: the request would hang for two
 * minutes. While the answer is not there our server is asked whether it is; two
 * silences in a row and the phone takes over. A slow answer is waited for.
 */
const PROBE_EVERY_MS = 8000;
/** After such a failure the server is asked first (3 s at most) for a while. */
const SUSPECT_MS = 2 * 60_000;
let networkFailedAt = 0;

/** For tests. */
export const resetCloudFallbackForTests = (): void => { networkFailedAt = 0; };

const named = (name: string, message: string): Error => {
    const error = new Error(message);
    error.name = name;
    return error;
};

/** The person stopped it: nothing failed, and nothing is said about it. */
export const stoppedError = (): Error => named('AbortError', 'Stopped');
export const isStopped = (error: unknown): boolean => (error as { name?: string } | null)?.name === 'AbortError';

const withWatch = <T>(cloud: (signal: AbortSignal) => Promise<T>, outer: AbortSignal | undefined, probe: boolean): Promise<T> => {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let silences = 0;
        let probeTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (end: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (probeTimer) clearTimeout(probeTimer);
            outer?.removeEventListener('abort', onAbort);
            end();
        };
        const giveUp = (error: Error) => finish(() => {
            controller.abort();
            reject(error);
        });
        const onAbort = () => giveUp(stoppedError());
        const timeout = setTimeout(() => giveUp(named('TimeoutError', 'The request timed out')), CLOUD_TIMEOUT_MS);
        const watch = () => {
            probeTimer = setTimeout(() => {
                void canReachServer(true).then((reachable) => {
                    if (settled) return;
                    silences = reachable ? 0 : silences + 1;
                    if (silences >= 2) giveUp(named('TimeoutError', 'The request timed out'));
                    else watch();
                });
            }, silences ? 1000 : PROBE_EVERY_MS);
        };
        if (outer?.aborted) {
            onAbort();
            return;
        }
        outer?.addEventListener('abort', onAbort);
        if (probe) watch();
        cloud(controller.signal).then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
    });
};

/**
 * The cloud's answer, or the phone's when the cloud cannot give one and the model is
 * on the phone. `cloud` gets `announceLimit: false` while the phone can still answer;
 * a used-up allowance is then announced only if the phone fails too. When `signal`
 * stopped the request nothing else is started. `device` null: the caller does
 * that part itself (Ask your notes streams the phone's answer).
 */
export async function cloudOrDevice<T>(
    cloud: (options: { signal: AbortSignal; announceLimit: boolean }) => Promise<T>,
    device: (() => Promise<T>) | null,
    { signal, announceLimit = true }: { signal?: AbortSignal; announceLimit?: boolean } = {},
): Promise<T> {
    const ready = await canUseDeviceModel();
    let failure: unknown;
    try {
        if (ready && Date.now() - networkFailedAt < SUSPECT_MS && !(await canReachServer())) {
            throw named('TimeoutError', 'The request timed out');
        }
        const answer = await withWatch((own) => cloud({ signal: own, announceLimit: announceLimit && !ready }), signal, ready);
        networkFailedAt = 0;
        return answer;
    } catch (error) {
        if (signal?.aborted) throw error;
        if (isTransportFailure(error)) networkFailedAt = Date.now();
        if (!ready || !device || !isCloudFailure(error)) throw error;
        failure = error;
    }
    console.log('[AI] The cloud could not answer, using the model on this device');
    try {
        return await device();
    } catch (error) {
        if (signal?.aborted) throw error;
        console.warn('[AI] The model on this device failed as well', error instanceof Error ? error.message : 'unknown');
        if (announceLimit && failure instanceof UsageLimitError) {
            const { onLimitReached } = await import('../utils/limitEvents');
            onLimitReached.emit(failure.reason ?? LLM_LIMIT_REASON);
        }
        throw failure;
    }
}
