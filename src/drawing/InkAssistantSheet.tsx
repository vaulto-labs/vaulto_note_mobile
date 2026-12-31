import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { colors } from '../theme/colors';
import { createStyles } from '../theme/createStyles';
import { AudioService } from '../services/AudioService';
import { TemporaryVoiceRecording } from '../services/temporaryVoiceRecording';
import { transcribeAudio } from '../services/TranscriptionService';
import { prepareLiveTranscription } from '../services/liveTranscription';
import { useLiveTranscript } from '../hooks/useLiveTranscript';
import { liveTranscriptTail, liveTranscriptText } from '../utils/liveTranscript';
import { getTranscriptionLanguage } from '../utils/storage';
import { getHeardLanguages, phoneLocaleTags } from '../services/heardLanguages';
import {
    OTHER_LANGUAGE,
    canTrustLiveText,
    languageCode,
    pickLiveLanguage,
    speakerLanguages,
} from '../utils/speechLanguage';
import type { InkTurn } from './useInkAssistant';

type Props = {
    /** Wide canvas only. Keep the lasso and the correction visible on the other side. */
    side?: 'left' | 'right';
    turns: InkTurn[];
    busy: boolean;
    /** The request is about the lasso selection (else about what is on screen). */
    hasSelection: boolean;
    /** The microphone is taken (a recording runs in the drawing). */
    micBusy: boolean;
    /** Room taken by the keyboard at the bottom of the canvas area. */
    keyboardInset: number;
    onAsk: (text: string) => void;
    onCancel: () => void;
    onClose: () => void;
    canTakeBack: (turnId: number) => boolean;
    onTakeBack: (turnId: number) => void;
    /** Start listening as soon as the panel opens: say it, stop talking, done. */
    autoListen?: boolean;
    /** Answered by the model on the phone: it reads the handwriting but cannot change the page. */
    onDevice?: boolean;
    unavailable?: string;
};

type MicState = 'idle' | 'recording' | 'transcribing';

/** Speech is this much louder than the room's own noise (dB)… */
const SPEECH_ABOVE_NOISE_DB = 12;
/** …and never quieter than this (dBFS), so a silent room does not count its hiss. */
const SPEECH_MIN_DB = -50;
/** The noise floor moves this share of the way to a louder reading (a fan, traffic): a steady
 *  sound stops counting as speech within ~3 s, while pauses between words pull the floor back down. */
const NOISE_FOLLOW = 0.05;
/** No real room is quieter than this (dBFS); digital silence would make any click "speech". */
const QUIETEST_ROOM_DB = -70;
/** Speech lasts: this many loud readings in a row (100 ms each); a lone click does not count. */
const LOUD_READINGS = 2;
/** After speech, this much quiet sends the request. */
const QUIET_SENDS_MS = 1500;
/** Nothing said this long after the mic opened: stop and let them type or tap. */
const NOTHING_SAID_MS = 8000;
const LONGEST_MS = 60000;
/** The listening row has two lines: the last words said are enough. */
const LIVE_SHOWN_CHARS = 90;

/** Metering in dBFS to 0…1 for the level dot. */
const levelOf = (db: number) => Math.min(1, Math.max(0, (db + 55) / 55));

/**
 * The drawing assistant: one panel at the bottom of the canvas, the page stays
 * in view above it. Say or type anything; ready-made requests for a start.
 */
export const InkAssistantSheet: React.FC<Props> = ({
    turns, busy, hasSelection, micBusy, keyboardInset, onAsk, onCancel, onClose, canTakeBack, onTakeBack, autoListen, onDevice, side, unavailable,
}) => {
    const { t } = useTranslation();
    const [text, setText] = useState('');
    const [mic, setMic] = useState<MicState>('idle');
    const [level, setLevel] = useState(0);
    const scrollRef = useRef<ScrollView>(null);
    const micRef = useRef<MicState>('idle');
    micRef.current = mic;
    const micRequest = useRef(0);
    const temporaryMic = useRef(new TemporaryVoiceRecording({
        startRecording: (meter) => AudioService.startRecording(meter),
        stopRecording: () => AudioService.stopRecording(),
        discardTemporaryRecording: (recording) => AudioService.discardTemporaryRecording(recording),
    }));
    // The phone's own recognizer shows the words while they are said (iOS 17+,
    // Android 13+, on the device only). It listens in the language the person is
    // known to speak; once that is certain, its words are the request at once.
    // Until then (a new user, someone who switches languages) Whisper's text is
    // sent, and what it heard teaches the next time (utils/speechLanguage).
    const [micOpen, setMicOpen] = useState(false);
    const [liveKey, setLiveKey] = useState(0);
    const [liveLanguage, setLiveLanguage] = useState<string | undefined>(undefined);
    const [switchLanguages, setSwitchLanguages] = useState<string[]>([]);
    const speech = useRef({ setting: 'auto', history: [] as string[], language: 'auto' });
    // What the recognizer itself heard (Android 14+ switches to it).
    const detectedRef = useRef<{ language: string; confidence: number } | null>(null);
    const live = useLiveTranscript(mic === 'recording' && micOpen, liveKey, {
        language: liveLanguage,
        switchLanguages,
        onLanguage: (language, confidence) => {
            detectedRef.current = { language, confidence };
        },
    });
    const liveText = liveTranscriptText(live).trim();
    const liveTextRef = useRef('');
    liveTextRef.current = liveText;

    // On the device nothing is drawn, so requests that only make sense as ink are left out.
    const suggestions = (hasSelection
        ? [
            t('drawing.ai.suggest.explain', 'Explain this'),
            t('drawing.ai.suggest.solve', 'Solve it'),
            t('drawing.ai.suggest.fix', 'Check for mistakes'),
            !onDevice && t('drawing.ai.suggest.neat', 'Make it neat'),
            t('drawing.ai.suggest.translate', 'Translate to English'),
        ]
        : [
            t('drawing.ai.suggest.notes', 'Take notes from this page'),
            t('drawing.ai.suggest.fix', 'Check for mistakes'),
            t('drawing.ai.suggest.tasks', 'Make a task list'),
            !onDevice && t('drawing.ai.suggest.finish', 'Finish the drawing'),
            t('drawing.ai.suggest.read', 'Type out what is written'),
        ]).filter((label): label is string => !!label);

    const send = useCallback((value: string) => {
        const request = value.trim();
        if (!request || busy) return;
        setText('');
        onAsk(request);
    }, [busy, onAsk]);

    useEffect(() => {
        const timer = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
        return () => clearTimeout(timer);
    }, [turns.length, busy]);

    const mountedRef = useRef(true);
    // A recording still running when the panel goes away is stopped and dropped.
    useEffect(() => () => {
        mountedRef.current = false;
        micRequest.current += 1;
        if (watcher.current) clearInterval(watcher.current);
        if (micRef.current === 'recording') {
            micRef.current = 'idle';
            void temporaryMic.current.discard().catch(() => undefined);
        }
    }, []);

    // When the voice started and when it was last heard: quiet after speech sends.
    const voice = useRef({ startedAt: 0, spoke: false, lastLoudAt: 0, noise: Number.NaN, loudRun: 0 });
    // Watches the voice while recording: started with the mic, not by a re-render.
    const watcher = useRef<ReturnType<typeof setInterval> | null>(null);
    const stopWatching = () => {
        if (watcher.current) clearInterval(watcher.current);
        watcher.current = null;
    };
    // The latest stop/drop, for the watcher's timer (it outlives the render that set it).
    const actions = useRef<{ stop: () => void; drop: () => void }>({ stop: () => undefined, drop: () => undefined });

    const startMic = async () => {
        if (micBusy || busy || micRef.current !== 'idle' || temporaryMic.current.active) return;
        const request = ++micRequest.current;
        Keyboard.dismiss();
        // Listening from the tap on; the steps below only get it ready.
        micRef.current = 'recording';
        setMic('recording');
        setLiveKey((key) => key + 1);
        detectedRef.current = null;
        const stillWanted = () => request === micRequest.current && micRef.current === 'recording' && mountedRef.current;

        const [setting, history] = await Promise.all([
            getTranscriptionLanguage().catch(() => 'auto'),
            getHeardLanguages(),
        ]);
        if (!stillWanted()) return;
        const phone = phoneLocaleTags();
        const language = pickLiveLanguage(setting, phone, history);
        speech.current = { setting, history, language };
        setLiveLanguage(language);
        // A chosen language needs no detection; otherwise the person's languages.
        const known = [language, ...speakerLanguages(phone), ...history]
            .map(languageCode)
            .filter((code, i, all) => code && code !== 'auto' && code !== OTHER_LANGUAGE && all.indexOf(code) === i);
        setSwitchLanguages(setting && setting !== 'auto' ? [] : known);

        // iOS asks for speech recognition in its own dialog the first time:
        // before the mic opens, so the wait for speech does not run under it.
        if (Platform.OS === 'ios') {
            await prepareLiveTranscription();
            // Closed, or switched to typing, while the dialog was up.
            if (!stillWanted()) return;
        }
        const now = Date.now();
        voice.current = { startedAt: now, spoke: false, lastLoudAt: now, noise: Number.NaN, loudRun: 0 };
        try {
            setMic('recording');
            micRef.current = 'recording';
            stopWatching();
            // Stop talking and it is sent; say nothing and the mic closes by itself.
            watcher.current = setInterval(() => {
                const { startedAt, spoke, lastLoudAt } = voice.current;
                const at = Date.now();
                if (spoke && at - lastLoudAt > QUIET_SENDS_MS) {
                    actions.current.stop();
                } else if (!spoke && at - startedAt > NOTHING_SAID_MS) {
                    actions.current.drop();
                } else if (at - startedAt > LONGEST_MS) {
                    actions.current.stop();
                }
            }, 200);
            await temporaryMic.current.start((db) => {
                if (!stillWanted()) return;
                setLevel(levelOf(db));
                // The room's noise: the quietest level heard, slowly following a louder room.
                // Speech is what stands out above it, so a noisy room still ends on a pause.
                const v = voice.current;
                const heard = Math.max(db, QUIETEST_ROOM_DB);
                v.noise = Number.isNaN(v.noise) || heard < v.noise ? heard : v.noise + (heard - v.noise) * NOISE_FOLLOW;
                v.loudRun = heard > Math.max(SPEECH_MIN_DB, v.noise + SPEECH_ABOVE_NOISE_DB) ? v.loudRun + 1 : 0;
                if (v.loudRun >= LOUD_READINGS) {
                    v.spoke = true;
                    v.lastLoudAt = Date.now();
                }
            });
            if (stillWanted()) setMicOpen(true);
        } catch (error) {
            void temporaryMic.current.finish().catch(() => undefined);
            if (!stillWanted()) return;
            console.warn('[InkAI] mic failed', error);
            stopWatching();
            micRef.current = 'idle';
            setMic('idle');
            setMicOpen(false);
        }
    };

    /** Stop listening and drop what was heard (they tapped a suggestion or chose to type). */
    const dropMic = useCallback(async () => {
        stopWatching();
        if (micRef.current !== 'recording') return;
        micRequest.current += 1;
        micRef.current = 'idle';
        setMic('idle');
        setMicOpen(false);
        setLevel(0);
        await temporaryMic.current.discard().catch(() => undefined);
    }, []);

    const stopMic = async () => {
        stopWatching();
        if (micRef.current !== 'recording') return;
        micRequest.current += 1;
        // The phone already heard the request in the right language: send it at
        // once, no upload and no wait for Whisper.
        const heardLive = liveTextRef.current;
        const detected = detectedRef.current;
        const sureDetected = detected && detected.confidence >= 0.8 ? detected.language : null;
        const heardIn = sureDetected || speech.current.language;
        const trusted = !!heardLive && canTrustLiveText({
            setting: speech.current.setting,
            liveLanguage: heardIn,
            history: speech.current.history,
            detected,
        });
        if (__DEV__) {
            console.log('[InkAI] voice', JSON.stringify({
                live: heardLive, heardIn, setting: speech.current.setting,
                history: speech.current.history, detected, send: trusted ? 'live' : 'whisper',
            }));
        }
        if (trusted) {
            micRef.current = 'idle';
            setMic('idle');
            setMicOpen(false);
            setLevel(0);
            send(heardLive);
            await temporaryMic.current.discard().catch(() => undefined);
            return;
        }
        micRef.current = 'transcribing';
        setMic('transcribing');
        setMicOpen(false);
        setLevel(0);
        let recording: Awaited<ReturnType<typeof AudioService.stopRecording>> = null;
        try {
            recording = await temporaryMic.current.finish();
            if (!recording || recording.duration < 0.4) {
                setMic('idle');
                return;
            }
            const result = await transcribeAudio(recording.uri);
            setMic('idle');
            const heard = (result.text || '').trim();
            if (__DEV__) console.log('[InkAI] whisper', JSON.stringify({ heard, language: result.language, ok: result.success }));
            if (result.success && heard) {
                // transcribeAudio has remembered the language for next time.
                send(heard);
            } else if (heardLive) {
                // No Whisper (offline without a model, a refused upload): the phone's words are better than nothing.
                send(heardLive);
            }
        } catch (error) {
            console.warn('[InkAI] transcription failed', error);
            setMic('idle');
            if (heardLive) send(heardLive);
        } finally {
            await AudioService.discardTemporaryRecording(recording).catch(() => undefined);
        }
    };

    actions.current = { stop: () => void stopMic(), drop: () => void dropMic() };

    // Open the panel and it listens: no second tap.
    useEffect(() => {
        if (autoListen && !unavailable) void startMic();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);


    const recording = mic === 'recording';
    const shownLive = liveTranscriptTail(live, LIVE_SHOWN_CHARS);
    const liveLine = liveText ? (
        <Text style={[styles.listeningText, { color: colors.text }]} numberOfLines={2}>
            {shownLive.committed}
            {!!shownLive.committed && !!shownLive.interim ? ' ' : ''}
            {!!shownLive.interim && <Text style={{ color: colors.textSecondary }}>{shownLive.interim}</Text>}
        </Text>
    ) : null;
    const scopeLabel = hasSelection
        ? t('drawing.ai.scopeSelection', 'About the selection')
        : t('drawing.ai.scopeView', 'About what is on screen');

    return (
        <View style={[
            styles.sheet,
            side === 'right' ? styles.rightPanel : side === 'left' ? styles.leftPanel : styles.fullPanel,
            { backgroundColor: colors.surface ?? colors.background, borderColor: colors.border, bottom: keyboardInset },
        ]}>
            <View style={styles.header}>
                <MaterialCommunityIcons name="creation" size={18} color={colors.primary} />
                <Text style={[styles.scope, { color: colors.textSecondary }]} numberOfLines={1}>{scopeLabel}</Text>
                <TouchableOpacity onPress={onClose} style={styles.iconButton} accessibilityRole="button" accessibilityLabel={t('a11y.close', 'Close')}>
                    <MaterialCommunityIcons name="close" size={20} color={colors.textSecondary} />
                </TouchableOpacity>
            </View>
            {onDevice && (
                <View style={styles.deviceRow}>
                    <MaterialCommunityIcons name="cellphone-lock" size={16} color={colors.textSecondary} />
                    <Text style={[styles.deviceText, { color: colors.textSecondary }]}>
                        {unavailable || t('drawing.ai.onDevice', 'On the device: I read the handwriting but cannot draw.')}
                    </Text>
                </View>
            )}

            <ScrollView ref={scrollRef} style={[styles.turns, !!unavailable && styles.hidden]} contentContainerStyle={styles.turnsContent} keyboardShouldPersistTaps="handled">
                {turns.length === 0 && !busy && (
                    <View style={styles.chips}>
                        {suggestions.map((label) => (
                            <TouchableOpacity
                                key={label}
                                onPress={() => {
                                    void dropMic();
                                    send(label);
                                }}
                                style={[styles.chip, { borderColor: colors.border }]}
                                accessibilityRole="button"
                            >
                                <Text style={[styles.chipText, { color: colors.text }]}>{label}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                )}
                {turns.map((turn) => (
                    <View
                        key={turn.id}
                        style={[
                            styles.bubble,
                            turn.role === 'user'
                                ? [styles.userBubble, { backgroundColor: colors.primary }]
                                : { backgroundColor: colors.backgroundSecondary },
                        ]}
                    >
                        <Text
                            selectable
                            style={[styles.bubbleText, { color: turn.role === 'user' ? colors.onPrimary : turn.error ? colors.error : colors.text }]}
                        >
                            {turn.text}
                        </Text>
                        {turn.noteText ? (
                            <View style={[styles.noteBox, { borderColor: colors.border }]}>
                                <Text style={[styles.noteLabel, { color: colors.textSecondary }]}>
                                    {t('drawing.ai.addedToNote', 'Added to the note')}
                                </Text>
                                <Text selectable style={[styles.noteText, { color: colors.text }]} numberOfLines={12}>{turn.noteText}</Text>
                            </View>
                        ) : null}
                        {turn.changedPage && canTakeBack(turn.id) ? (
                            <TouchableOpacity onPress={() => onTakeBack(turn.id)} style={styles.takeBack} accessibilityRole="button">
                                <MaterialCommunityIcons name="undo" size={16} color={colors.primary} />
                                <Text style={[styles.takeBackText, { color: colors.primary }]}>{t('drawing.ai.undo', 'Undo on the page')}</Text>
                            </TouchableOpacity>
                        ) : null}
                    </View>
                ))}
                {busy && (
                    <View style={[styles.bubble, styles.thinking, { backgroundColor: colors.backgroundSecondary }]}>
                        <ActivityIndicator size="small" color={colors.primary} />
                        <Text style={[styles.bubbleText, { color: colors.textSecondary }]}>{t('drawing.ai.thinking', 'Looking at the page…')}</Text>
                        <TouchableOpacity onPress={onCancel} style={styles.iconButton} accessibilityRole="button" accessibilityLabel={t('common.cancel', 'Cancel')}>
                            <MaterialCommunityIcons name="close-circle-outline" size={18} color={colors.textSecondary} />
                        </TouchableOpacity>
                    </View>
                )}
            </ScrollView>

            <View style={[styles.inputRow, { borderColor: colors.border }, !!unavailable && styles.hidden]}>
                {recording ? (
                    <TouchableOpacity
                        onPress={() => {
                            // Typing instead keeps what was already heard, to fix by hand.
                            if (liveText) setText(liveText);
                            void dropMic();
                        }}
                        style={styles.listening}
                        accessibilityRole="button"
                        accessibilityLabel={t('drawing.ai.typeInstead', 'Type instead')}
                    >
                        <View style={[styles.levelDot, { backgroundColor: colors.error, transform: [{ scale: 0.8 + level * 0.8 }] }]} />
                        {liveLine ?? (
                            <Text style={[styles.listeningText, { color: colors.text }]} numberOfLines={2}>
                                {t('drawing.ai.listeningAuto', 'Say what to do — it is sent when you stop talking')}
                            </Text>
                        )}
                        <MaterialCommunityIcons name="keyboard-outline" size={20} color={colors.textSecondary} />
                    </TouchableOpacity>
                ) : mic === 'transcribing' ? (
                    <View style={styles.listening}>
                        <ActivityIndicator size="small" color={colors.primary} />
                        {liveLine ?? (
                            <Text style={[styles.listeningText, { color: colors.textSecondary }]}>{t('drawing.ai.hearing', 'Getting your words…')}</Text>
                        )}
                    </View>
                ) : (
                    <TextInput
                        value={text}
                        onChangeText={setText}
                        placeholder={t('drawing.ai.placeholder', 'Ask anything about the page')}
                        placeholderTextColor={colors.textMuted}
                        style={[styles.input, { color: colors.text }]}
                        multiline
                        maxLength={2000}
                        returnKeyType="send"
                        blurOnSubmit
                        onSubmitEditing={() => send(text)}
                        editable={!busy}
                    />
                )}
                {text.trim() && !recording ? (
                    <TouchableOpacity
                        onPress={() => send(text)}
                        disabled={busy}
                        style={[styles.roundButton, { backgroundColor: colors.primary }, busy && styles.dim]}
                        accessibilityRole="button"
                        accessibilityLabel={t('drawing.ai.send', 'Send')}
                    >
                        <MaterialCommunityIcons name="arrow-up" size={20} color={colors.onPrimary} />
                    </TouchableOpacity>
                ) : (
                    <TouchableOpacity
                        onPress={recording ? stopMic : startMic}
                        disabled={(micBusy || busy || mic === 'transcribing') && !recording}
                        style={[
                            styles.roundButton,
                            { backgroundColor: recording ? colors.error : colors.primary },
                            (micBusy || busy || mic === 'transcribing') && !recording && styles.dim,
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel={recording ? t('drawing.ai.send', 'Send') : t('drawing.ai.speak', 'Say it')}
                    >
                        <MaterialCommunityIcons name={recording ? 'arrow-up' : 'microphone'} size={20} color={colors.onPrimary} />
                    </TouchableOpacity>
                )}
            </View>
        </View>
    );
};

const styles = createStyles(() => ({
    sheet: {
        position: 'absolute',
        maxHeight: '40%',
        borderRadius: 18,
        borderWidth: StyleSheet.hairlineWidth,
        paddingTop: 6,
        paddingBottom: 8,
        paddingHorizontal: 10,
        elevation: 8,
        shadowColor: '#000',
        shadowOpacity: 0.15,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
    },
    fullPanel: { left: 8, right: 8 },
    hidden: { display: 'none' },
    leftPanel: { left: 8, width: '44%', maxWidth: 520, maxHeight: '55%' },
    rightPanel: { right: 8, width: '44%', maxWidth: 520, maxHeight: '55%' },
    header: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 4 },
    scope: { flex: 1, fontSize: 13 },
    deviceRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingStart: 4, paddingBottom: 4 },
    deviceText: { flexShrink: 1, fontSize: 13, lineHeight: 18 },
    iconButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
    turns: { flexGrow: 0 },
    turnsContent: { paddingVertical: 4, gap: 6 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    chip: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 7 },
    chipText: { fontSize: 14 },
    bubble: { borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, maxWidth: '92%', alignSelf: 'flex-start' },
    userBubble: { alignSelf: 'flex-end' },
    bubbleText: { fontSize: 15, lineHeight: 21 },
    thinking: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    noteBox: { marginTop: 6, borderLeftWidth: 3, paddingLeft: 8 },
    noteLabel: { fontSize: 12, marginBottom: 2 },
    noteText: { fontSize: 14, lineHeight: 19 },
    takeBack: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 6 },
    takeBackText: { fontSize: 14, fontWeight: '600' },
    inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingTop: 6 },
    input: {
        flex: 1,
        fontSize: 16,
        maxHeight: 110,
        minHeight: 40,
        paddingHorizontal: 4,
        paddingVertical: Platform.OS === 'ios' ? 10 : 6,
    },
    listening: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40, paddingHorizontal: 4 },
    levelDot: { width: 10, height: 10, borderRadius: 5 },
    listeningText: { flexShrink: 1, fontSize: 15 },
    roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
    dim: { opacity: 0.4 },
}));
