import React, { memo, useState } from 'react';
import { ActivityIndicator, Text, TouchableOpacity, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { useTheme } from '../theme/ThemeContext';
import { STATUS_PILL_ENTERING, STATUS_PILL_EXITING } from './statusPill';
import { useKeyboardUp } from './FirstTextActions';
import type { ExtractedTask } from '../utils/taskExtraction';
import type { FirstAiCardVariant } from '../utils/firstAiCard';

/**
 * "Vaulto noticed" under the first notes' text (utils/firstAiCard.ts, behind
 * FIRST_AI_CARD): a one-sentence gist, the tasks found with a box to add each
 * to the note (the "Find tasks" checklist), "Remind …" for a task with a date
 * (the task reminder), or with no tasks "Remind me tomorrow to continue?" (the
 * daily reminder card). It never changes the note by itself.
 */
export type FirstAiCardModel = {
    noteId: string;
    /** Waiting for the answer (at most FIRST_AI_CARD_TIMEOUT_MS). */
    loading: boolean;
    variant: FirstAiCardVariant;
    gist: string | null;
    tasks: ExtractedTask[];
};

interface FirstAiCardProps {
    card: FirstAiCardModel;
    /**
     * Typing, recording…: nothing on screen, but still mounted, so the ticks and
     * reminders already set are there when it comes back.
     */
    hidden: boolean;
    /** Room kept free at the end for the floating mic. */
    reserveEnd: number;
    formatDue: (task: ExtractedTask) => string;
    /** Appends the task to the note as a checklist item. */
    onAddTask: (task: ExtractedTask) => void;
    onRemind: (task: ExtractedTask) => Promise<{ ok: boolean; message?: string }>;
    onContinueTomorrow: () => void;
    onHide: () => void;
}

export const FirstAiCard = memo(({ card, hidden, reserveEnd, formatDue, onAddTask, onRemind, onContinueTomorrow, onHide }: FirstAiCardProps) => {
    // Rendered again when the theme changes (memo).
    useTheme();
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    const keyboardUp = useKeyboardUp();
    const [added, setAdded] = useState<Set<string>>(() => new Set());
    const [reminded, setReminded] = useState<Record<string, string>>({});
    // Why a reminder was not set (the time has passed), said under its task.
    const [notSet, setNotSet] = useState<Record<string, string>>({});

    const add = (task: ExtractedTask) => {
        if (added.has(task.id)) return;
        setAdded((current) => new Set(current).add(task.id));
        onAddTask(task);
    };
    const remind = (task: ExtractedTask) => {
        if (reminded[task.id]) return;
        void onRemind(task).then((result) => {
            if (result.ok) setReminded((current) => ({ ...current, [task.id]: result.message || t('firstAiCard.reminded', 'Reminder set') }));
            const reason = result.ok ? '' : result.message ?? '';
            setNotSet((current) => ({ ...current, [task.id]: reason }));
        }).catch(() => undefined);
    };

    if (hidden || keyboardUp) return null;
    return (
        <Animated.View
            entering={STATUS_PILL_ENTERING}
            exiting={STATUS_PILL_EXITING}
            style={[styles.wrap, { paddingBottom: insets.bottom + spacing.s, paddingEnd: reserveEnd }]}
        >
            <View style={styles.card} accessibilityLiveRegion="polite">
                <View style={styles.header}>
                    <MaterialIcons name="auto-awesome" size={16} color={colors.primary} />
                    <Text style={styles.title}>{t('firstAiCard.title', 'Vaulto noticed')}</Text>
                    <TouchableOpacity
                        onPress={onHide}
                        hitSlop={8}
                        style={styles.close}
                        accessibilityRole="button"
                        accessibilityLabel={t('firstAiCard.hide', 'Hide')}
                    >
                        <MaterialIcons name="close" size={18} color={colors.textSecondary} />
                    </TouchableOpacity>
                </View>
                {card.loading ? (
                    <View style={styles.loading}>
                        <ActivityIndicator size="small" color={colors.primary} />
                        <View style={styles.skeleton} />
                    </View>
                ) : (
                    <>
                        {card.gist ? <Text style={styles.gist}>{card.gist}</Text> : null}
                        {card.variant === 'tasks' && card.tasks.map((task) => {
                            const isAdded = added.has(task.id);
                            const due = task.date ? formatDue(task) : '';
                            return (
                                <View key={task.id} style={styles.task}>
                                    <TouchableOpacity
                                        onPress={() => add(task)}
                                        style={styles.taskMain}
                                        accessibilityRole="checkbox"
                                        accessibilityState={{ checked: isAdded }}
                                        accessibilityHint={t('firstAiCard.addHint', 'Adds this task to the note')}
                                    >
                                        <MaterialIcons
                                            name={isAdded ? 'check-box' : 'check-box-outline-blank'}
                                            size={22}
                                            color={isAdded ? colors.primary : colors.textSecondary}
                                        />
                                        <Text style={styles.taskText} numberOfLines={2}>{task.title}</Text>
                                    </TouchableOpacity>
                                    {due ? (
                                        <TouchableOpacity
                                            onPress={() => remind(task)}
                                            style={styles.remind}
                                            accessibilityRole="button"
                                            disabled={!!reminded[task.id]}
                                        >
                                            <MaterialIcons name={reminded[task.id] ? 'notifications-active' : 'notifications-none'} size={16} color={colors.primary} />
                                            <Text style={styles.remindText} numberOfLines={2}>
                                                {reminded[task.id] || t('firstAiCard.remind', 'Remind me {{when}}', { when: due })}
                                            </Text>
                                        </TouchableOpacity>
                                    ) : null}
                                    {notSet[task.id] ? <Text style={styles.notSet}>{notSet[task.id]}</Text> : null}
                                </View>
                            );
                        })}
                        {card.variant === 'continue' && (
                            <TouchableOpacity onPress={onContinueTomorrow} style={styles.continue} accessibilityRole="button">
                                <MaterialIcons name="notifications-none" size={16} color={colors.primary} />
                                <Text style={styles.remindText}>{t('firstAiCard.continueTomorrow', 'Remind me tomorrow to continue?')}</Text>
                            </TouchableOpacity>
                        )}
                    </>
                )}
                <Text style={styles.footer}>
                    {t('firstAiCard.madeBy', 'Made by cloud AI from this note')}
                    {' · '}
                    <Text style={styles.footerLink} onPress={onHide} accessibilityRole="button">{t('firstAiCard.hide', 'Hide')}</Text>
                </Text>
            </View>
        </Animated.View>
    );
});

const styles = createStyles(() => ({
    wrap: {
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
        paddingTop: spacing.s,
        paddingStart: spacing.m,
        backgroundColor: colors.background,
    },
    card: {
        borderRadius: 14,
        backgroundColor: colors.primaryLight,
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.s,
        gap: spacing.xs,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.xs,
    },
    title: {
        flex: 1,
        fontSize: 14,
        fontWeight: '700',
        color: colors.primary,
    },
    close: {
        width: 32,
        height: 32,
        alignItems: 'center',
        justifyContent: 'center',
    },
    loading: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 32,
    },
    skeleton: {
        flex: 1,
        height: 12,
        borderRadius: 6,
        backgroundColor: colors.border,
    },
    gist: {
        fontSize: 15,
        color: colors.text,
    },
    task: {
        gap: 2,
    },
    taskMain: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 40,
    },
    taskText: {
        flex: 1,
        fontSize: 15,
        color: colors.text,
    },
    remind: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        gap: spacing.xs,
        marginStart: 30,
        minHeight: 32,
    },
    continue: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        gap: spacing.xs,
        minHeight: 40,
    },
    remindText: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.primary,
        flexShrink: 1,
    },
    notSet: {
        fontSize: 12,
        marginStart: 30,
        color: colors.textSecondary,
    },
    footer: {
        fontSize: 12,
        color: colors.textSecondary,
    },
    footerLink: {
        fontSize: 12,
        fontWeight: '600',
        color: colors.textSecondary,
    },
}));
