import { useCallback, useEffect, useRef, useState } from 'react';
import { Sound, type PlaybackStatus } from '../services/audioPlayback';
import { AudioService } from '../services/AudioService';
import { openRecording } from '../services/openRecording';
import { playbackStartFor } from '../utils/phraseTiming';
import { nextPlaybackRate, normalizePlaybackRate, skipTarget } from '../utils/audioSeek';
import { getListenPlaybackRate, setListenPlaybackRate } from '../utils/storage';

/** A recording that phrases can point into. */
export interface PhraseAudio {
    id: string;
    /** Stored (usually encrypted) file; decrypted into a temporary copy to play. */
    path: string;
    duration?: number;
}

export interface PhrasePlayerState {
    recordingId: string | null;
    position: number;
    duration: number;
    isPlaying: boolean;
    /** Loading or buffering: asked to play, no sound yet. */
    isLoading: boolean;
    /** Sound has actually come out since this recording was loaded (paused keeps it). */
    hasPlayed: boolean;
    failed: boolean;
}

const IDLE: PhrasePlayerState = { recordingId: null, position: 0, duration: 0, isPlaying: false, isLoading: false, hasPlayed: false, failed: false };
/** A phrase played on its own ends a moment after its last word. */
const PHRASE_TAIL_SECONDS = 0.45;

/**
 * Plays phrases of a note's recordings: start at a phrase, keep going (the
 * transcript follows along) or stop after it. One recording is loaded at a
 * time; its decrypted copy is deleted when another loads or `active` ends.
 */
export const usePhrasePlayer = (sources: PhraseAudio[], active: boolean) => {
    const [state, setState] = useState<PhrasePlayerState>(IDLE);
    const soundRef = useRef<Sound | null>(null);
    const loadedIdRef = useRef<string | null>(null);
    const ownedUriRef = useRef<string | null>(null);
    const stopAtRef = useRef<number | null>(null);
    const tokenRef = useRef(0);
    const sourcesRef = useRef(sources);
    sourcesRef.current = sources;
    // Speed survives a new recording loading and the sheet reopening (kept on this device).
    const [rate, setRate] = useState(1);
    const rateRef = useRef(1);

    useEffect(() => {
        let cancelled = false;
        void getListenPlaybackRate().then((stored) => {
            if (cancelled) return;
            const value = normalizePlaybackRate(stored);
            rateRef.current = value;
            setRate(value);
            if (value !== 1) void soundRef.current?.setRateAsync(value, true).catch(() => undefined);
        });
        return () => { cancelled = true; };
    }, []);

    const release = useCallback(async () => {
        const sound = soundRef.current;
        const owned = ownedUriRef.current;
        soundRef.current = null;
        loadedIdRef.current = null;
        ownedUriRef.current = null;
        stopAtRef.current = null;
        await sound?.unloadAsync().catch(() => undefined);
        if (owned) await AudioService.deleteAudioFile(owned).catch(() => undefined);
    }, []);

    const stop = useCallback(async () => {
        tokenRef.current += 1;
        setState(IDLE);
        await release();
    }, [release]);

    useEffect(() => {
        if (!active) void stop();
    }, [active, stop]);
    useEffect(() => () => { tokenRef.current += 1; void release(); }, [release]);

    const onStatus = useCallback((token: number) => (status: PlaybackStatus) => {
        if (token !== tokenRef.current || !status.isLoaded) return;
        const position = status.positionMillis / 1000;
        const stopAt = stopAtRef.current;
        if (stopAt !== null && status.isPlaying && position >= stopAt) {
            stopAtRef.current = null;
            void soundRef.current?.pauseAsync();
            setState((prev) => ({ ...prev, position, isPlaying: false }));
            return;
        }
        const playing = status.isPlaying && !status.didJustFinish;
        setState((prev) => ({
            ...prev,
            position: status.didJustFinish ? (status.durationMillis ?? status.positionMillis) / 1000 : position,
            duration: status.durationMillis ? status.durationMillis / 1000 : prev.duration,
            isPlaying: playing,
            // Buffering ends when the player reports it is playing, not when it
            // was told to: until then nothing is highlighted.
            isLoading: playing || status.didJustFinish ? false : prev.isLoading,
            hasPlayed: prev.hasPlayed || playing,
        }));
    }, []);

    /**
     * Plays `recordingId` from just before `start`. With `phraseEnd` it stops
     * after that phrase (a task's source); without, it plays on.
     */
    const playFrom = useCallback(async (recordingId: string, start: number, phraseEnd?: number) => {
        const source = sourcesRef.current.find((item) => item.id === recordingId);
        if (!source) return;
        const from = playbackStartFor({ start });
        stopAtRef.current = typeof phraseEnd === 'number' ? phraseEnd + PHRASE_TAIL_SECONDS : null;
        if (loadedIdRef.current === recordingId && soundRef.current) {
            const sound = soundRef.current;
            setState((prev) => ({ ...prev, position: from, failed: false }));
            await sound.setPositionAsync(from * 1000);
            await sound.playAsync();
            return;
        }
        const token = ++tokenRef.current;
        const stopAt = stopAtRef.current;
        await release();
        stopAtRef.current = stopAt;
        setState({ ...IDLE, recordingId, position: from, duration: source.duration || 0, isLoading: true });
        try {
            const uri = await openRecording(source.path, 'phrase');
            if (token !== tokenRef.current) {
                if (uri !== source.path) await AudioService.deleteAudioFile(uri).catch(() => undefined);
                return;
            }
            if (uri !== source.path) ownedUriRef.current = uri;
            const loadRate = rateRef.current;
            const { sound, status } = await Sound.createAsync({ uri }, { progressUpdateIntervalMillis: 120, rate: loadRate }, onStatus(token));
            if (token !== tokenRef.current) {
                await sound.unloadAsync();
                return;
            }
            soundRef.current = sound;
            loadedIdRef.current = recordingId;
            // The speed was changed (or the saved one arrived) while this loaded,
            // when there was no sound to set it on.
            if (rateRef.current !== loadRate) await sound.setRateAsync(rateRef.current, true).catch(() => undefined);
            await sound.setPositionAsync(from * 1000);
            await sound.playAsync();
            // Still loading: the status listener clears it once sound comes out.
            setState((prev) => ({
                ...prev,
                duration: status.durationMillis ? status.durationMillis / 1000 : prev.duration,
            }));
        } catch (error) {
            console.warn('[usePhrasePlayer] Could not play phrase', error);
            if (token === tokenRef.current) setState({ ...IDLE, recordingId, failed: true });
            await release();
        }
    }, [onStatus, release]);

    /** Pause, or resume where it stopped (from the start after the end). */
    const toggle = useCallback(async () => {
        const sound = soundRef.current;
        if (!sound) return;
        if (state.isPlaying) {
            await sound.pauseAsync();
            setState((prev) => ({ ...prev, isPlaying: false }));
            return;
        }
        stopAtRef.current = null;
        if (state.duration > 0 && state.position >= state.duration - 0.25) await sound.setPositionAsync(0);
        await sound.playAsync();
    }, [state.duration, state.isPlaying, state.position]);

    /** Steps to the next speed (1× → 1.25× → 1.5× → 2× → 1×), playing or not. */
    const cycleRate = useCallback(async () => {
        const next = nextPlaybackRate(rateRef.current);
        rateRef.current = next;
        setRate(next);
        void setListenPlaybackRate(next);
        await soundRef.current?.setRateAsync(next, true).catch(() => undefined);
    }, []);

    /**
     * Jumps back (negative) or forward within the loaded recording; it keeps
     * playing or stays paused. A sentence played on its own plays on after it.
     */
    const skipBy = useCallback(async (seconds: number) => {
        const sound = soundRef.current;
        if (!sound) return;
        stopAtRef.current = null;
        const target = skipTarget(state.position, state.duration, seconds);
        setState((prev) => ({ ...prev, position: target }));
        await sound.setPositionAsync(target * 1000);
    }, [state.duration, state.position]);

    return { state, playFrom, toggle, stop, rate, cycleRate, skipBy };
};
