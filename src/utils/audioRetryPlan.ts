/**
 * When audio sync tries again after a failure. Every text sync (up to one each
 * 30 s) starts an audio pass: without a pause a recording that cannot go
 * through was encrypted and sent again at each of them.
 *
 * - A recording that failed waits 1, 2, 4 … 30 minutes; the others go on.
 * - Two transport failures in a row are the network's, not the recordings':
 *   the pass ends and the next starts after 30 s, 1, 2, 4, 5 minutes. (Each
 *   request on a dead connection waits out its own 30 s; a pass over 138 notes
 *   then blocked a new recording for over an hour.)
 *
 * Pure; the state lives in memory, so a restart tries everything at once.
 */
const NOTE_FIRST_MS = 60_000;
const NOTE_MAX_MS = 30 * 60_000;
const PASS_FIRST_MS = 30_000;
const PASS_MAX_MS = 5 * 60_000;
export const TRANSPORT_FAILURES_TO_STOP = 2;

type Entry = { version: string; failures: number; until: number };

const doubled = (first: number, max: number, failures: number) => Math.min(max, first * 2 ** Math.min(20, failures - 1));

export class AudioRetryPlan {
    private notes = new Map<string, Entry>();
    private passFailures = 0;
    private passUntil = 0;
    private inARow = 0;

    /** The network came back, the person asked for a sync, or another account: nothing waits. */
    reset(): void {
        this.notes.clear();
        this.passFailures = 0;
        this.passUntil = 0;
        this.inARow = 0;
    }

    /** All audio waits: the last pass ended because of the network. */
    paused(now: number): boolean {
        return now < this.passUntil;
    }

    passStarted(): void {
        this.inARow = 0;
    }

    /** `version` names the recording: a new one of the same note does not wait for the old one's failures. */
    waits(id: string, version: string, now: number): boolean {
        const entry = this.notes.get(id);
        return !!entry && entry.version === version && now < entry.until;
    }

    succeeded(id: string): void {
        this.notes.delete(id);
        this.passFailures = 0;
        this.inARow = 0;
    }

    /** True: the network is down, the pass should end. */
    failed(id: string, version: string, transport: boolean, now: number): boolean {
        const before = this.notes.get(id);
        const failures = (before?.version === version ? before.failures : 0) + 1;
        this.notes.set(id, { version, failures, until: now + doubled(NOTE_FIRST_MS, NOTE_MAX_MS, failures) });
        this.inARow = transport ? this.inARow + 1 : 0;
        if (this.inARow < TRANSPORT_FAILURES_TO_STOP) return false;
        this.passFailures += 1;
        this.passUntil = now + doubled(PASS_FIRST_MS, PASS_MAX_MS, this.passFailures);
        return true;
    }

    /** When something is due again, or null when nothing waits. */
    nextAt(now: number): number | null {
        const due = [...this.notes.values()].map((entry) => entry.until).filter((at) => at > now);
        if (this.passUntil > now) return this.passUntil;
        return due.length ? Math.min(...due) : null;
    }
}
