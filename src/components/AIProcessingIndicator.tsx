import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, TouchableOpacity, ActivityIndicator, View } from 'react-native';
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { MaterialIcons } from '@expo/vector-icons';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { announceNotice } from '../utils/screenReader';
import {
    STATUS_LOADER_ENTERING,
    STATUS_PILL_EXITING,
    statusPillStyle,
    statusPillText,
    useSettledVisibility,
} from './statusPill';

export interface AIActiveTask {
    id: string;
    text: string;
    isTranscribing?: boolean;
    /** Manual Improve actions have a preset name; agent tasks have the spoken request. */
    kind?: 'improvement' | 'agent';
}

interface AIProcessingIndicatorProps {
    visible: boolean;
    tasks: AIActiveTask[];
    onCancelTask?: (taskId: string) => void;
    transcribing?: boolean;
    /** A notice holds the slot for now: hidden, but its clock keeps running. */
    suppressed?: boolean;
    /**
     * The transcription ended because its text is in the note: with nothing
     * else at work the pill goes in the same frame as the text, not after the
     * settle delay (a timer, which a busy phone ran ten seconds and more late).
     */
    endedWithText?: boolean;
}

const formatElapsed = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * A floating card above the microphone while something is being done: a
 * breathing waveform for "Transcribing…", a spinner with the spoken request
 * for a voice command. It never takes layout space, so the note stays put.
 */
export const AIProcessingIndicator: React.FC<AIProcessingIndicatorProps> = ({
    visible,
    tasks = [],
    onCancelTask,
    transcribing = false,
    suppressed = false,
    endedWithText = false,
}) => {
    const { t } = useTranslation();
    const [elapsed, setElapsed] = useState(0);
    const workTasks = tasks.filter((task) => !task.isTranscribing);
    const transcriptionActive = transcribing || tasks.some((task) => task.isTranscribing);
    const active = visible && (workTasks.length > 0 || transcriptionActive);
    const shown = useSettledVisibility(active);

    useEffect(() => {
        setElapsed(0);
        if (!transcriptionActive) return;
        const started = Date.now();
        const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
        return () => clearInterval(timer);
    }, [transcriptionActive]);

    // Title, and for a voice command the request itself, quoted underneath.
    let title: string;
    let detail = '';
    if (workTasks.length > 1) {
        title = t('aux.aiWorkingCount', 'Working · {{count}}', { count: workTasks.length });
    } else if (workTasks.length === 1 && workTasks[0].kind === 'improvement' && workTasks[0].text) {
        title = `${workTasks[0].text}…`;
    } else if (workTasks.length === 1) {
        title = t('aux.aiWorking', 'Working on your text…');
        if (workTasks[0].text) detail = t('edit.tasks.quoted', '“{{quote}}”', { quote: workTasks[0].text });
    } else {
        title = t('voice.transcribing', 'Transcribing…');
    }
    // Long recordings: a quiet clock says it is still going (its own slot, so the pill does not jump).
    const clock = workTasks.length === 0 && elapsed >= 10 ? formatElapsed(elapsed) : '';

    // While fading out after the work ended, keep saying the last thing.
    const lastRef = useRef({ title, detail, clock, taskIds: [] as string[], spinner: false });
    if (active) {
        lastRef.current = {
            title,
            detail,
            clock,
            taskIds: onCancelTask ? workTasks.map((task) => task.id) : [],
            spinner: workTasks.length > 0,
        };
    }
    const content = lastRef.current;

    // Said once when it appears, not on every tick of the clock.
    const announcedRef = useRef(false);
    useEffect(() => {
        if (shown && !announcedRef.current) {
            announcedRef.current = true;
            announceNotice(lastRef.current.title);
        }
        if (!shown) announcedRef.current = false;
    }, [shown]);

    if (!shown || suppressed || (!active && endedWithText)) return null;

    return (
        <Animated.View entering={STATUS_LOADER_ENTERING} exiting={STATUS_PILL_EXITING} style={styles.card}>
            <View style={styles.icon}>
                {content.spinner ? (
                    <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                    <PulsingWave />
                )}
            </View>
            <View style={styles.textColumn}>
                <View style={styles.titleRow}>
                    <Text style={styles.title} numberOfLines={1}>{content.title}</Text>
                    {!!content.clock && <Text style={styles.clock}>{content.clock}</Text>}
                </View>
                {!!content.detail && (
                    <Text style={styles.detail} numberOfLines={1}>{content.detail}</Text>
                )}
            </View>
            {content.taskIds.length > 0 && (
                <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={t('a11y.cancelTask', 'Cancel task')}
                    // The ids it showed, also while it fades out after the work ended.
                    onPress={() => content.taskIds.forEach((id) => onCancelTask?.(id))}
                    hitSlop={8}
                    activeOpacity={0.7}
                    style={styles.cancel}
                >
                    <MaterialIcons name="close" size={18} color={colors.textSecondary} />
                </TouchableOpacity>
            )}
        </Animated.View>
    );
};

/** The waveform breathes while speech is being turned into text. */
const PulsingWave = () => {
    const scale = useSharedValue(1);
    useEffect(() => {
        scale.value = withRepeat(withTiming(1.2, { duration: 800, easing: Easing.inOut(Easing.ease) }), -1, true);
        return () => cancelAnimation(scale);
    }, [scale]);
    const style = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
    return (
        <Animated.View style={style}>
            <MaterialIcons name="graphic-eq" size={22} color={colors.primary} />
        </Animated.View>
    );
};

const styles = createStyles(() => ({
    card: {
        ...statusPillStyle(),
        minHeight: 56,
        minWidth: 220,
        borderRadius: 28,
        paddingStart: spacing.m,
        paddingEnd: spacing.s,
        paddingVertical: spacing.s,
        gap: spacing.m,
    },
    icon: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    textColumn: {
        flexShrink: 1,
        flexGrow: 1,
        justifyContent: 'center',
        // Room on the end when there is no cancel button.
        paddingEnd: spacing.s,
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    title: {
        ...statusPillText(),
        fontWeight: '600',
    },
    clock: {
        color: colors.textSecondary,
        fontSize: 13,
        lineHeight: 18,
        fontVariant: ['tabular-nums'],
        includeFontPadding: false,
    },
    detail: {
        color: colors.textSecondary,
        fontSize: 13,
        lineHeight: 18,
        marginTop: 2,
        includeFontPadding: false,
    },
    cancel: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: colors.backgroundSecondary,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
