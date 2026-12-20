import axios, { AxiosError, type AxiosAdapter, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

/**
 * A request's `timeout` enforced in JavaScript as well.
 *
 * On Android the axios timeout becomes OkHttp's call timeout, and that clock
 * only starts once the call leaves OkHttp's queue (at most 5 calls per host run
 * at a time) and cannot interrupt a DNS lookup. On a "dead" network (Wi-Fi up,
 * packets silently dropped) calls without a timeout of their own hold those
 * slots for minutes, and a launch check with a 5 s timeout waited behind them:
 * the app stayed on the splash screen for over two minutes.
 *
 * Here the request is failed as a timeout (`ECONNABORTED`, as axios does) when
 * its time is up, wherever it is stuck, and the native call is cancelled. The
 * native timeout normally fires first (the grace below), so nothing changes on
 * a working network. Requests without a timeout (0) are left alone.
 */
export const DEADLINE_GRACE_MS = 1000;

export const withRequestDeadline = (adapter: AxiosAdapter, graceMs = DEADLINE_GRACE_MS): AxiosAdapter =>
    (config: InternalAxiosRequestConfig) => {
        const timeoutMs = typeof config.timeout === 'number' ? config.timeout : 0;
        if (!(timeoutMs > 0)) return adapter(config);

        const controller = new AbortController();
        const outer = config.signal as (AbortSignal & { addEventListener?: unknown }) | undefined;
        const forwardAbort = () => controller.abort();
        if (outer) {
            if (outer.aborted) controller.abort();
            else if (typeof outer.addEventListener === 'function') outer.addEventListener('abort', forwardAbort);
        }

        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = () => {
                settled = true;
                clearTimeout(timer);
                if (outer && typeof outer.removeEventListener === 'function') {
                    outer.removeEventListener('abort', forwardAbort);
                }
            };
            const timer = setTimeout(() => {
                if (settled) return;
                finish();
                // Cancels the native call (or takes it out of the queue).
                controller.abort();
                reject(new AxiosError(
                    `timeout of ${timeoutMs}ms exceeded`,
                    AxiosError.ECONNABORTED,
                    config,
                    {},
                ));
            }, timeoutMs + graceMs);

            let sent: Promise<unknown>;
            try {
                sent = Promise.resolve(adapter({ ...config, signal: controller.signal } as InternalAxiosRequestConfig));
            } catch (error) {
                finish();
                reject(error);
                return;
            }
            sent.then(
                (response) => {
                    if (settled) return;
                    finish();
                    resolve(response as Awaited<ReturnType<AxiosAdapter>>);
                },
                (error) => {
                    if (settled) return;
                    finish();
                    reject(error);
                },
            );
        });
    };

/** Wraps the instance's transport (XHR on React Native) with the deadline above. */
export const installRequestDeadline = (instance: AxiosInstance, graceMs = DEADLINE_GRACE_MS): AxiosInstance => {
    const base = axios.getAdapter(instance.defaults.adapter);
    instance.defaults.adapter = withRequestDeadline(base, graceMs);
    return instance;
};

/**
 * `promise`'s result if it settles within `ms`, else `late()`; the promise goes
 * on (its result is simply not waited for). Rejections are passed through.
 */
export const settleWithin = <T>(promise: Promise<T>, ms: number, late: () => T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Even with no time left, an answer that is already there wins.
    const giveUp = new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(late()), Math.max(0, ms));
    });
    return Promise.race([promise, giveUp]).finally(() => clearTimeout(timer));
};
