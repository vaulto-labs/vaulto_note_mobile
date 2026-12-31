import { useCallback, useEffect, useRef, useState } from 'react';
import { NativeModules } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { AudioRecording, AudioService, MAX_MEETING_DURATION_MS, MEETING_SEGMENT_MS } from '../services/AudioService';
import { Sound } from '../services/audioPlayback';
import { openRecording } from '../services/openRecording';
import { voiceCapture } from '../services/temporaryVoiceRecording';

// Recording while drawing, and playing it back, for the drawing editor.
// A drawing session can be a whole lecture, so it records like a meeting:
// one continuous mono stream on current Android, split only after Stop.

export type InkRecorderState = 'idle' | 'starting' | 'recording' | 'stopping';

/**
 * Parts can be joined into one file only where the native joiner exists (not
 * in an old build). Elsewhere a drawing records one long file: a later part
 * could not be played from the drawing.
 */
const CAN_JOIN_PARTS = typeof (NativeModules.AudioConcat as { concatM4a?: unknown } | undefined)?.concatM4a === 'function';

const waitWhile = async (busy: () => boolean, limitMs = 5000) => {
    const started = Date.now();
    while (busy() && Date.now() - started < limitMs) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

/**
 * `onStoppedByItself`: the recording ended without the user (the length limit,
 * the microphone lost, the editor going away); it gets what was recorded, so
 * nothing is thrown away.
 */
export const useInkRecorder = ({ onStoppedByItself }: { onStoppedByItself?: (recording: AudioRecording | null) => void } = {}) => {
    const [state, setState] = useState<InkRecorderState>('idle');
    const [elapsedMs, setElapsedMs] = useState(0);
    const stateRef = useRef<InkRecorderState>('idle');
    const starting = useRef<Promise<boolean> | null>(null);
    const stopping = useRef<Promise<AudioRecording | null> | null>(null);
    const cancelling = useRef<Promise<void> | null>(null);
    const microphoneOwner = useRef({});
    const segments = useRef<string[]>([]);
    const segmentStart = useRef(0);
    const rolling = useRef(false);
    const checking = useRef(false);
    const session = useRef(0);
    /** The last position read while the recorder answered, and when (see positionMs). */
    const lastPosition = useRef({ ms: 0, at: 0 });
    const onStoppedRef = useRef(onStoppedByItself);
    onStoppedRef.current = onStoppedByItself;
    const set = (next: InkRecorderState) => {
        stateRef.current = next;
        setState(next);
    };

    /**
     * Where the recording is now (ms, pauses excluded), or null when not
     * recording. While a new part starts the recorder reads 0 (or only the new
     * part), so the position then runs on from the last good reading.
     */
    const positionMs = useCallback((): number | null => {
        if (stateRef.current !== 'recording') return null;
        const now = Date.now();
        if (!rolling.current) {
            const ms = AudioService.getRecordedMs();
            if (ms >= lastPosition.current.ms) {
                lastPosition.current = { ms, at: now };
                return ms;
            }
        }
        return lastPosition.current.ms + (now - lastPosition.current.at);
    }, []);

    const start = useCallback((): Promise<boolean> => {
        if (stateRef.current !== 'idle') return Promise.resolve(false);
        set('starting');
        const pending = (async (): Promise<boolean> => {
            try {
                if (!(await AudioService.requestPermissions())) {
                    set('idle');
                    return false;
                }
                segments.current = [];
                session.current++;
                segmentStart.current = 0;
                lastPosition.current = { ms: 0, at: Date.now() };
                await voiceCapture.acquire(microphoneOwner.current, () =>
                    AudioService.startRecording(undefined, 'meeting', { permissionGranted: true, ink: true }));
                setElapsedMs(0);
                set('recording');
                return true;
            } catch (error) {
                console.warn('[InkRecorder] Could not start recording', error);
                set('idle');
                return false;
            }
        })();
        starting.current = pending;
        void pending.then(() => {
            if (starting.current === pending) starting.current = null;
        });
        return pending;
    }, []);

    /** Stops and hands back the whole recording (parts joined), or null if nothing was recorded. */
    const stop = useCallback((): Promise<AudioRecording | null> => {
        if (stopping.current) return stopping.current;
        if (stateRef.current !== 'recording') return Promise.resolve(null);
        set('stopping');
        const pending = (async (): Promise<AudioRecording | null> => {
            try {
                // A part being closed and the next one started must finish first,
                // or the new recorder would be left running with nobody to stop it.
                const stopped = await voiceCapture.release(microphoneOwner.current, async () => {
                    await waitWhile(() => rolling.current);
                    const shownMs = AudioService.getRecordedMs();
                    const last = await AudioService.stopRecording().catch((error) => {
                        if (!segments.current.length) throw error;
                        console.warn('[InkRecorder] Last part unavailable', error);
                        return null;
                    });
                    return { shownMs, last };
                });
                if (!stopped) return null;
                const { shownMs, last } = stopped;
                if (last && !segments.current.length) return { ...last, meeting: true };
                const parts = [...segments.current, ...(last?.segments ?? (last?.uri ? [last.uri] : []))];
                segments.current = [];
                if (!parts.length) return null;
                // Never acknowledge a partial file as a whole lecture. On failure
                // the originals stay in the journal for the recovery screen.
                const uri = parts.length > 1 ? await AudioService.concatSegments(parts) : parts[0];
                const duration = last?.duration || Math.round(shownMs / 100) / 10;
                return { uri, duration, mimeType: 'audio/m4a', meeting: true, ...(parts.length > 1 ? { segments: parts } : {}) };
            } catch (error) {
                console.warn('[InkRecorder] Could not stop recording', error);
                return null;
            } finally {
                set('idle');
            }
        })();
        stopping.current = pending;
        void pending.then(() => {
            if (stopping.current === pending) stopping.current = null;
        });
        return pending;
    }, []);
    const stopRef = useRef(stop);
    stopRef.current = stop;

    /** Drops the recording in progress and its finished parts. */
    const cancel = useCallback((): Promise<void> => {
        if (cancelling.current) return cancelling.current;
        const pending = (async () => {
            // Permission prompts and native preparation may still be in progress.
            if (starting.current) await starting.current;
            if (stopping.current) {
                // A close during an automatic stop discards its completed file.
                const recording = await stopping.current;
                if (recording) {
                    const files = new Set([recording.uri, ...(recording.segments ?? [])]);
                    for (const uri of files) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
                }
                return;
            }
            if (stateRef.current === 'idle') return;
            set('stopping');
            let parts: string[] = [];
            await voiceCapture.release(microphoneOwner.current, async () => {
                await waitWhile(() => rolling.current);
                parts = segments.current;
                segments.current = [];
                await AudioService.cancelRecording();
            }).catch(() => undefined);
            for (const uri of parts) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
            set('idle');
        })();
        cancelling.current = pending;
        const clear = () => { if (cancelling.current === pending) cancelling.current = null; };
        void pending.then(clear, clear);
        return pending;
    }, []);

    const stopByItself = useCallback(() => {
        void stopRef.current().then((recording) => onStoppedRef.current?.(recording));
    }, []);

    // The clock, a new part every few minutes (where parts can be joined), and the hard limit.
    useEffect(() => {
        if (state !== 'recording') return;
        let failures = 0;
        const generation = session.current;
        const timer = setInterval(() => {
            if (stateRef.current !== 'recording') return;
            const ms = AudioService.getRecordedMs();
            setElapsedMs(ms);
            if (ms >= MAX_MEETING_DURATION_MS) {
                stopByItself();
                return;
            }
            if (rolling.current) return;
            if (AudioService.capturesContinuousInk || !CAN_JOIN_PARTS || ms - segmentStart.current < MEETING_SEGMENT_MS) {
                if (!checking.current && ms > 1200 && AudioService.getRecordingStatus) {
                    checking.current = true;
                    void AudioService.getRecordingStatus().then((status) => {
                        if (stateRef.current !== 'recording' || session.current !== generation || rolling.current) return;
                        // iOS: a call has the microphone; the recording goes on after it.
                        failures = status?.isRecording || status?.interrupted ? 0 : failures + 1;
                        if (failures >= 2) stopByItself();
                    }).catch(() => undefined).finally(() => { checking.current = false; });
                }
                return;
            }
            rolling.current = true;
            AudioService.rollSegment().then(({ uri, restarted, earlier }) => {
                if (uri) segments.current.push(...(earlier ?? []), uri);
                segmentStart.current = ms;
                rolling.current = false;
                if (!restarted) stopByItself();
            }).catch((error) => {
                rolling.current = false;
                console.warn('[InkRecorder] Could not start the next part', error);
            });
        }, 500);
        return () => clearInterval(timer);
    }, [state, stopByItself]);

    // The editor going away (e.g. remounted for a theme switch) keeps what was recorded.
    useEffect(() => () => {
        if (stateRef.current === 'recording') stopByItself();
        else if (stateRef.current === 'starting') void cancel();
    }, [stopByItself, cancel]);

    return { state, elapsedMs, positionMs, start, stop, cancel };
};

export type InkPlayback = { rec: number; positionMs: number; durationMs: number; playing: boolean; loading: boolean };

/** Plays the drawing's recordings (encrypted files, decrypted to a temp copy while open). */
export const useInkPlayer = () => {
    const [playback, setPlayback] = useState<InkPlayback | null>(null);
    const current = useRef<{ rec: number; path: string; sound: Sound | null; temp: string | null } | null>(null);
    const token = useRef(0);
    const seek = useRef(0);

    const release = useCallback(async () => {
        token.current += 1;
        const was = current.current;
        current.current = null;
        if (was?.sound) await was.sound.unloadAsync().catch(() => undefined);
        if (was?.temp) await FileSystem.deleteAsync(was.temp, { idempotent: true }).catch(() => undefined);
    }, []);

    /**
     * Plays recording `rec` (file `path`) from `fromMs`, loading it first if
     * needed. False when it cannot be played (e.g. the file is on another device).
     */
    const playAt = useCallback(async (rec: number, path: string, fromMs: number): Promise<boolean> => {
        const tap = ++seek.current;
        const loaded = current.current;
        if (loaded && loaded.rec === rec && loaded.path === path && loaded.sound) {
            try {
                await loaded.sound.setPositionAsync(fromMs);
                if (tap === seek.current && current.current === loaded) await loaded.sound.playAsync();
                return true;
            } catch {
                if (tap !== seek.current || current.current !== loaded) return true;
                setPlayback(null);
                await release();
                return false;
            }
        }
        // Reserve the token before awaiting native cleanup. A later close or
        // tap must win even if unloading the old sound takes several frames.
        const unloading = release();
        const mine = token.current;
        await unloading;
        if (mine !== token.current) return true;
        current.current = { rec, path, sound: null, temp: null };
        setPlayback({ rec, positionMs: fromMs, durationMs: 0, playing: false, loading: true });
        try {
            const uri = await openRecording(path, 'inkplay');
            if (mine !== token.current) {
                if (uri !== path) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
                return true;
            }
            current.current = { rec, path, sound: null, temp: uri !== path ? uri : null };
            const { sound, status } = await Sound.createAsync({ uri }, { progressUpdateIntervalMillis: 200 }, (s) => {
                if (mine !== token.current || !s.isLoaded) return;
                setPlayback((prev) => prev && ({
                    ...prev,
                    positionMs: s.didJustFinish ? s.durationMillis ?? s.positionMillis : s.positionMillis,
                    durationMs: s.durationMillis ?? prev.durationMs,
                    playing: s.isPlaying && !s.didJustFinish,
                }));
            });
            if (mine !== token.current) {
                await sound.unloadAsync().catch(() => undefined);
                return true;
            }
            current.current = { rec, path, sound, temp: uri !== path ? uri : null };
            setPlayback({ rec, positionMs: fromMs, durationMs: status.durationMillis ?? 0, playing: true, loading: false });
            await sound.setPositionAsync(fromMs);
            if (mine !== token.current || tap !== seek.current) return true;
            await sound.playAsync();
            return true;
        } catch (error) {
            if (mine !== token.current || tap !== seek.current) return true;
            console.warn('[InkPlayer] Could not play the recording', error);
            setPlayback(null);
            await release();
            return false;
        }
    }, [release]);

    const toggle = useCallback(async () => {
        const sound = current.current?.sound;
        if (!sound) return;
        const status = await sound.getStatusAsync();
        if (status.isPlaying) await sound.pauseAsync();
        else {
            if (status.durationMillis && status.positionMillis >= status.durationMillis - 50) await sound.setPositionAsync(0);
            await sound.playAsync();
        }
    }, []);

    const close = useCallback(async () => {
        setPlayback(null);
        await release();
    }, [release]);

    useEffect(() => () => {
        void release();
    }, [release]);

    return { playback, playAt, toggle, close };
};
