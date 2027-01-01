import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Keyboard, Platform, Text, TouchableOpacity, View, type LayoutChangeEvent } from 'react-native';
import Animated from 'react-native-reanimated';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { useTheme } from '../theme/ThemeContext';
import { STATUS_PILL_ENTERING, STATUS_PILL_EXITING } from './statusPill';
import { appAlert } from './AppAlert';
import { getNoteReminderAt } from '../services/notifications';
import { transcriptionSuccesses } from '../services/returnPrompts';
import { hasLineReminder, noteReminderPlan, noteReminderTitle, type NoteMoment } from '../utils/noteReminder';
import { reminderDateFor } from '../utils/taskReminders';
import {
    closeFirstTextStrip,
    finishFirstTextActions,
    firstReminderDecision,
    firstTextActionsDecision,
    firstTextChipsLayout,
    longestUnbreakableWord,
    hasReadyText,
    FIRST_REMINDER_MIN_CHARS,
    hideFirstTextActions,
    initialFirstTextActionsState,
    parseFirstTextActionsState,
    type FirstTextActionsState,
} from '../utils/firstTextActions';

/**
 * "✨ Find tasks · ✨ Improve text" under the first notes with real text
 * (retention playbook 2026-12-19, item 3): the AI actions people never found
 * in the ⋮ menu. The buttons call the editor's own actions, so the Cloud AI switch,
 * sign-in and guest limits work exactly as from the menu. When to show it:
 * utils/firstTextActions.ts. The state stays on the phone.
 *
 * Above them "Remind me tomorrow": a notification about this very note, at 10:00
 * or when its text says (utils/noteReminder.ts). Nothing is set without a tap.
 */
const STORAGE_KEY = 'vaulto_first_text_actions_v1';

// Shared by every editor opened in this run, read once.
let cached: FirstTextActionsState | null = null;
let loading: Promise<FirstTextActionsState> | null = null;

const loadState = (): Promise<FirstTextActionsState> => {
    if (cached) return Promise.resolve(cached);
    if (!loading) {
        loading = (async () => {
            const stored = parseFirstTextActionsState(await AsyncStorage.getItem(STORAGE_KEY).catch(() => null));
            const state = initialFirstTextActionsState(stored, stored ? 0 : await transcriptionSuccesses());
            if (!stored) void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch(() => undefined);
            cached = state;
            return state;
        })();
    }
    return loading;
};

/**
 * The keyboard is up, from the keyboard events themselves. The screen's own
 * flag goes into `busy` too, but this keeps the strip out of the way however
 * the editor (a WebView) got focus, and from the first frame: Keyboard.isVisible()
 * covers a strip that mounts while the keyboard is already open.
 */
export const useKeyboardUp = (): boolean => {
    const [up, setUp] = useState(() => Keyboard.isVisible());
    useEffect(() => {
        const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
        const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
        const showSub = Keyboard.addListener(showEvent, () => setUp(true));
        const hideSub = Keyboard.addListener(hideEvent, () => setUp(false));
        setUp(Keyboard.isVisible());
        return () => {
            showSub.remove();
            hideSub.remove();
        };
    }, []);
    return up;
};

// A chip around its label: padding on both sides, the ✨ icon and its gap.
const CHIP_PADDING = spacing.s + 2;
const CHIP_ICON = 16;
const CHIP_CHROME = CHIP_PADDING * 2 + CHIP_ICON + spacing.xs;
const CLOSE_SIZE = 40;
const ROW_GAP = spacing.s;

const saveState = (state: FirstTextActionsState) => {
    cached = state;
    void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch(() => undefined);
};

const changeState = async (change: (state: FirstTextActionsState) => FirstTextActionsState): Promise<void> => {
    // At once when the state is known, so the render that follows already sees it.
    const state = cached ?? await loadState().catch(() => null);
    const next = state && change(state);
    if (next && next !== state) saveState(next);
};

/**
 * The offer is over from elsewhere: an AI action gave its result, or the "Vaulto
 * noticed" card (FIRST_AI_CARD) already showed what the AI does with this text.
 * A strip on screen hides at its next render.
 */
export const endFirstTextActions = (): Promise<void> => changeState(finishFirstTextActions);

/** The sign-in was put off in this note: hidden here at the next render, still offered in the next notes. */
export const hideFirstTextActionsFor = (noteId: string): Promise<void> =>
    changeState((state) => hideFirstTextActions(state, noteId));

interface FirstTextActionsProps {
    noteId: string | null | undefined;
    /** The note's plain text, as shown. */
    plainText: string;
    /** Transcribing, typing, AI at work…: stay out of the way. */
    busy: boolean;
    /** The AI actions have something to do here and can. */
    offerActions: boolean;
    /** A reminder may show this note's words. */
    offerReminder: boolean;
    /** Room kept free at the end of the row for the floating mic. */
    reserveEnd: number;
    onFindTasks: () => void;
    onImprove: () => void;
    /** When the note was made (ISO). */
    createdAt?: string | null;
    /** Sets the reminder about this note and says when it rings; null when it was not set. */
    onRemind: (noteId: string, title: string, moment: NoteMoment) => Promise<Date | null>;
    onCancelReminder: (noteId: string) => Promise<void>;
}

export const FirstTextActions = memo(({ noteId, plainText, busy, offerActions, offerReminder, reserveEnd, onFindTasks, onImprove, createdAt, onRemind, onCancelReminder }: FirstTextActionsProps) => {
    // Rendered again when the theme changes (memo).
    useTheme();
    const { t, i18n } = useTranslation();
    const insets = useSafeAreaInsets();
    const [state, setState] = useState<FirstTextActionsState | null>(cached);
    const ready = useMemo(() => hasReadyText(plainText), [plainText]);
    const keyboardUp = useKeyboardUp();

    useEffect(() => {
        if (state) return undefined;
        let active = true;
        void loadState().then((loaded) => { if (active) setState(loaded); });
        return () => { active = false; };
    }, [state]);

    // Ended or hidden elsewhere (endFirstTextActions) while this strip was mounted.
    const current = state && cached ? cached : state;
    const decision = current ? firstTextActionsDecision(current, { noteId, ready, busy: busy || keyboardUp || !offerActions }) : null;
    const remindReady = useMemo(() => hasReadyText(plainText, FIRST_REMINDER_MIN_CHARS) && !hasLineReminder(plainText), [plainText]);
    const remindDecision = decision ? firstReminderDecision(decision.next, { noteId, ready: remindReady, busy: busy || keyboardUp || !offerReminder }) : null;
    const next = remindDecision?.next;
    useEffect(() => {
        if (!next || next === state || next === current) return;
        saveState(next);
        setState(next);
    }, [current, next, state]);

    const [closedNoteId, setClosedNoteId] = useState<string | null>(null);
    const close = useCallback(() => {
        const base = cached ?? state;
        if (!base) return;
        const closed = closeFirstTextStrip(base);
        saveState(closed);
        setState(closed);
        setClosedNoteId(noteId ?? null);
    }, [noteId, state]);

    // The reminder this note already has: said with "Undo" whenever the note is
    // open, also after the offer is over, so it can always be taken back.
    const showRemind = !!remindDecision?.show;
    const idle = !!noteId && !busy && !keyboardUp;
    // One at a time: a second tap while the notification questions are up does nothing.
    const settingRef = useRef(false);
    const [reminder, setReminder] = useState<{ noteId: string; at: Date | null } | null>(null);
    const [now, setNow] = useState(() => new Date());
    useEffect(() => {
        if (!idle || !noteId) return undefined;
        let active = true;
        const read = () => {
            setNow(new Date());
            void getNoteReminderAt(noteId).catch(() => null).then((at) => {
                if (active && !settingRef.current) setReminder({ noteId, at });
            });
        };
        read();
        // Back the next day: "tomorrow" is another day, and the reminder may have rung.
        const appState = AppState.addEventListener('change', (status) => { if (status === 'active') read(); });
        return () => { active = false; appState.remove(); };
    }, [idle, noteId]);
    const reminderAt = reminder && reminder.noteId === noteId ? reminder.at : null;
    const reminderKnown = !!reminder && reminder.noteId === noteId;
    const plan = useMemo(
        () => (showRemind ? noteReminderPlan(plainText, { now, createdAt }) : null),
        [createdAt, now, plainText, showRemind],
    );

    const timeOf = (at: Date) => at.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
    const isTomorrow = (at: Date) => at.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toDateString();
    const dayAndTimeOf = (at: Date) => at.toLocaleString(i18n.language, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const momentAt = (moment: NoteMoment) => reminderDateFor(moment.date, moment.time) as Date;

    const setAt = async (moment: NoteMoment) => {
        if (!noteId || settingRef.current) return;
        settingRef.current = true;
        try {
            const at = await onRemind(noteId, noteReminderTitle(plainText), moment);
            if (at) setReminder({ noteId, at });
        } catch (error) {
            console.warn('[FirstTextActions] Reminder not set', error);
        } finally {
            settingRef.current = false;
        }
    };
    const remind = () => {
        if (!plan || settingRef.current) return;
        const current = new Date();
        const fresh = noteReminderPlan(plainText, { now: current, createdAt });
        if (JSON.stringify(fresh) !== JSON.stringify(plan)) {
            // Midnight or the time itself has passed since the button was drawn: show what it means now.
            setNow(current);
            return;
        }
        if (fresh.moments.length === 1) {
            void setAt(fresh.moments[0]);
            return;
        }
        appAlert(t('edit.firstActions.remindWhen', 'When should we remind you?'), undefined, [
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
            ...fresh.moments.map((moment) => {
                const at = momentAt(moment);
                return {
                    text: isTomorrow(at) ? t('edit.firstActions.tomorrowAt', 'Tomorrow, {{time}}', { time: timeOf(at) }) : dayAndTimeOf(at),
                    onPress: () => { void setAt(moment); },
                };
            }).reverse(),
        ], { cancelable: true });
    };
    const cancelReminder = () => {
        if (!noteId) return;
        setReminder({ noteId, at: null });
        void onCancelReminder(noteId).catch(() => undefined);
    };
    const remindLabel = () => {
        if (!plan) return '';
        if (plan.spoken && plan.moments.length === 1) {
            const at = momentAt(plan.moments[0]);
            return isTomorrow(at)
                ? t('edit.firstActions.remindTomorrowAt', 'Remind me tomorrow, {{time}}', { time: timeOf(at) })
                : t('firstAiCard.remind', 'Remind me {{when}}', { when: dayAndTimeOf(at) });
        }
        return plan.tomorrow ? t('edit.firstActions.remindTomorrow', 'Remind me tomorrow') : t('edit.tasks.remind', 'Remind me');
    };

    // A label may go to two lines, but only between words: Android cuts a word
    // that does not fit its chip ("Text verbe / ssern"). Each chip is kept at
    // least as wide as its longest word, measured in the chip's own font (and
    // the person's font size); if even that does not fit, one chip per line.
    const labels = [t('edit.firstActions.findTasks', 'Find tasks'), t('edit.firstActions.improve', 'Improve text')];
    const words = labels.map(longestUnbreakableWord);
    const [wordWidths, setWordWidths] = useState<Record<string, number>>({});
    const [rowWidth, setRowWidth] = useState<number | null>(null);
    const onRowLayout = useCallback((event: LayoutChangeEvent) => {
        const width = event.nativeEvent.layout.width;
        setRowWidth((current) => (current !== null && Math.abs(current - width) < 0.5 ? current : width));
    }, []);
    const measureWord = useCallback((word: string) => (event: LayoutChangeEvent) => {
        const width = event.nativeEvent.layout.width;
        setWordWidths((current) => (current[word] !== undefined && Math.abs(current[word] - width) < 0.5 ? current : { ...current, [word]: width }));
    }, []);
    const chipsLayout = firstTextChipsLayout({
        areaWidth: rowWidth === null ? null : rowWidth - CLOSE_SIZE - ROW_GAP,
        wordWidths: words.map((word) => (word ? wordWidths[word] : 0)),
        chrome: CHIP_CHROME,
        gap: ROW_GAP,
    });
    const stacked = !!chipsLayout?.stacked;
    const chipStyle = (index: number) => [
        styles.chip,
        chipsLayout && chipsLayout.chipMinWidths[index] > 0 ? { minWidth: chipsLayout.chipMinWidths[index] } : null,
        stacked ? styles.chipStacked : null,
    ];

    const showActions = !!decision?.show;
    const showReminder = idle && reminderKnown && (showRemind || (!!reminderAt && closedNoteId !== noteId));
    if (!showActions && !showReminder) return null;
    const closeButton = (
        <TouchableOpacity
            onPress={close}
            hitSlop={8}
            style={styles.close}
            accessibilityRole="button"
            accessibilityLabel={t('edit.firstActions.hide', 'Hide these suggestions')}
        >
            <MaterialIcons name="close" size={20} color={colors.textSecondary} />
        </TouchableOpacity>
    );
    return (
        <Animated.View
            entering={STATUS_PILL_ENTERING}
            exiting={STATUS_PILL_EXITING}
            style={[styles.strip, { paddingBottom: insets.bottom + spacing.s, paddingEnd: reserveEnd }]}
        >
            {showReminder && (
                <View style={[styles.row, showActions ? styles.reminderRow : null]}>
                    {reminderAt ? (
                        <View style={styles.reminderSet} accessibilityLiveRegion="polite">
                            <MaterialIcons name="notifications-active" size={CHIP_ICON} color={colors.primary} />
                            <Text style={styles.reminderText}>
                                {isTomorrow(reminderAt)
                                    ? t('edit.firstActions.reminderSetTomorrow', 'Reminder set for tomorrow, {{time}}', { time: timeOf(reminderAt) })
                                    : t('edit.tasks.reminderSet', 'Reminder: {{when}}', { when: dayAndTimeOf(reminderAt) })}
                            </Text>
                            <TouchableOpacity onPress={cancelReminder} hitSlop={8} style={styles.undo} accessibilityRole="button">
                                <Text style={styles.chipText}>{t('edit.versions.undo', 'Undo')}</Text>
                            </TouchableOpacity>
                        </View>
                    ) : (
                        <TouchableOpacity onPress={remind} style={styles.chip} accessibilityRole="button">
                            <MaterialIcons name="notifications-none" size={CHIP_ICON} color={colors.primary} />
                            <Text style={styles.chipText} numberOfLines={2} android_hyphenationFrequency="none">{remindLabel()}</Text>
                        </TouchableOpacity>
                    )}
                    {showActions ? null : closeButton}
                </View>
            )}
            {showActions && <View style={styles.row} onLayout={onRowLayout}>
                {/* The longest word of each label on one line, unseen: the narrowest its chip may get. */}
                {words.map((word, index) => (word ? (
                    <Text
                        key={`measure-${index}`}
                        style={[styles.chipText, styles.measure]}
                        numberOfLines={1}
                        onLayout={measureWord(word)}
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                    >
                        {word}
                    </Text>
                ) : null))}
                <View style={[styles.chips, stacked ? styles.chipsStacked : null]}>
                    <TouchableOpacity onPress={onFindTasks} style={chipStyle(0)} accessibilityRole="button">
                        <MaterialIcons name="auto-awesome" size={CHIP_ICON} color={colors.primary} />
                        <Text style={styles.chipText} numberOfLines={2} android_hyphenationFrequency="none">{labels[0]}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={onImprove} style={chipStyle(1)} accessibilityRole="button">
                        <MaterialIcons name="auto-awesome" size={CHIP_ICON} color={colors.primary} />
                        <Text style={styles.chipText} numberOfLines={2} android_hyphenationFrequency="none">{labels[1]}</Text>
                    </TouchableOpacity>
                </View>
                {closeButton}
            </View>}
        </Animated.View>
    );
});

const styles = createStyles(() => ({
    strip: {
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
        paddingTop: spacing.s,
        backgroundColor: colors.background,
    },
    // One row, never wrapped: × wrapped alone under the chips on a 411 dp
    // phone (1080 px at 2.625). The chips shrink instead, and a long label
    // (de, fr, ru) goes to two lines inside its chip, between words only
    // (see chipsLayout); × keeps its size.
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: ROW_GAP,
    },
    reminderRow: {
        marginBottom: spacing.s,
    },
    reminderSet: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 40,
        gap: spacing.xs,
        flexShrink: 1,
    },
    reminderText: {
        fontSize: 15,
        color: colors.text,
        flexShrink: 1,
    },
    undo: {
        paddingHorizontal: spacing.s,
        paddingVertical: 6,
        flexShrink: 0,
    },
    chips: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: ROW_GAP,
        flexShrink: 1,
    },
    // The longest words do not fit side by side: one chip per line, × beside them.
    chipsStacked: {
        flexDirection: 'column',
        alignItems: 'flex-start',
    },
    chipStacked: {
        maxWidth: '100%',
    },
    measure: {
        position: 'absolute',
        opacity: 0,
        start: 0,
        top: 0,
    },
    chip: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 40,
        paddingHorizontal: CHIP_PADDING,
        paddingVertical: 6,
        borderRadius: 20,
        backgroundColor: colors.primaryLight,
        gap: spacing.xs,
        flexShrink: 1,
    },
    chipText: {
        fontSize: 15,
        fontWeight: '600',
        color: colors.primary,
        flexShrink: 1,
    },
    close: {
        flexShrink: 0,
        width: CLOSE_SIZE,
        height: CLOSE_SIZE,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
