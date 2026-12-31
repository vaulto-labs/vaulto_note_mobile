import type { AudioRecording } from './AudioService';

/** Serializes native microphone operations shared by the drawing and its AI panel. */
export class VoiceCaptureCoordinator {
    private queue: Promise<unknown> = Promise.resolve();
    private owner: object | null = null;

    private enqueue<T>(work: () => Promise<T>): Promise<T> {
        const next = this.queue.then(work);
        this.queue = next.catch(() => undefined);
        return next;
    }

    acquire(owner: object, start: () => Promise<void>): Promise<void> {
        return this.enqueue(async () => {
            if (this.owner) throw new Error('Microphone is already in use');
            this.owner = owner;
            try {
                await start();
            } catch (error) {
                this.owner = null;
                throw error;
            }
        });
    }

    release<T>(owner: object, stop: () => Promise<T>): Promise<T | null> {
        return this.enqueue(async () => {
            if (this.owner !== owner) return null;
            try {
                return await stop();
            } finally {
                this.owner = null;
            }
        });
    }
}

export const voiceCapture = new VoiceCaptureCoordinator();

/** Owns one temporary recording, including a start still awaiting native setup. */
export class TemporaryVoiceRecording {
    private starting: Promise<void> | null = null;
    private stopping: Promise<AudioRecording | null> | null = null;
    private discarding: Promise<void> | null = null;

    constructor(private readonly audio: {
        startRecording: (meter: (db: number) => void) => Promise<void>;
        stopRecording: () => Promise<AudioRecording | null>;
        discardTemporaryRecording: (recording: AudioRecording | null) => Promise<void>;
    }) {}

    get active(): boolean { return this.starting !== null || this.stopping !== null || this.discarding !== null; }

    start(meter: (db: number) => void): Promise<void> {
        if (this.active) return Promise.reject(new Error('Temporary recording is still active'));
        const pending = voiceCapture.acquire(this, () => this.audio.startRecording(meter));
        this.starting = pending;
        return pending;
    }

    finish(): Promise<AudioRecording | null> {
        if (this.stopping) return this.stopping;
        if (!this.starting) return Promise.resolve(null);
        // Queue the release now, even when native preparation is still pending.
        // A new owner can then acquire only after this stop has completed.
        const pending = voiceCapture.release(this, () => this.audio.stopRecording());
        this.stopping = pending;
        const clear = () => {
            if (this.stopping === pending) {
                this.starting = null;
                this.stopping = null;
            }
        };
        void pending.then(clear, clear);
        return pending;
    }

    discard(): Promise<void> {
        if (this.discarding) return this.discarding;
        const pending = (async () => {
            const recording = await this.finish();
            if (recording) await this.audio.discardTemporaryRecording(recording);
        })();
        this.discarding = pending;
        const clear = () => { if (this.discarding === pending) this.discarding = null; };
        void pending.then(clear, clear);
        return pending;
    }
}
