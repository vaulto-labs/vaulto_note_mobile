/** Share an in-progress operation until all of its work has settled. */
export class SingleFlight<T> {
    private pending: Promise<T> | null = null;

    get isRunning(): boolean { return this.pending !== null; }

    run(work: () => Promise<T>): Promise<T> {
        if (this.pending) return this.pending;
        const pending = (async () => work())();
        this.pending = pending;
        const clear = () => {
            if (this.pending === pending) this.pending = null;
        };
        void pending.then(clear, clear);
        return pending;
    }
}
