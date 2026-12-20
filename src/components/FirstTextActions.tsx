import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Keyboard, Platform, Text, TouchableOpacity, View } from 'react-native';
import Animated from 'react-native-reanimated';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { STATUS_PILL_ENTERING, STATUS_PILL_EXITING } from './statusPill';
import { transcriptionSuccesses } from '../services/returnPrompts';
import {
    finishFirstTextActions,
    firstTextActionsDecision,
    hasReadyText,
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
const useKeyboardUp = (): boolean => {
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

const saveState = (state: FirstTextActionsState) => {
    cached = state;
    void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch(() => undefined);
};

interface FirstTextActionsProps {
    noteId: string | null | undefined;
    /** The note's plain text, as shown. */
    plainText: string;
    /** Transcribing, typing, AI at work, a protected note…: stay out of the way. */
    busy: boolean;
    /** Room kept free at the end of the row for the floating mic. */
    reserveEnd: number;
    onFindTasks: () => void;
    onImprove: () => void;
}

export const FirstTextActions = memo(({ noteId, plainText, busy, reserveEnd, onFindTasks, onImprove }: FirstTextActionsProps) => {
    const { t } = useTranslation();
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

    const decision = state ? firstTextActionsDecision(state, { noteId, ready, busy: busy || keyboardUp }) : null;
    const next = decision?.next;
    useEffect(() => {
        if (!next || next === state) return;
        saveState(next);
        setState(next);
    }, [next, state]);

    const finish = useCallback(() => {
        const base = cached ?? state;
        if (!base) return;
        const done = finishFirstTextActions(base);
        saveState(done);
        setState(done);
    }, [state]);

    const findTasks = useCallback(() => { finish(); onFindTasks(); }, [finish, onFindTasks]);
    const improve = useCallback(() => { finish(); onImprove(); }, [finish, onImprove]);

    if (!decision?.show) return null;
    return (
        <Animated.View
            entering={STATUS_PILL_ENTERING}
            exiting={STATUS_PILL_EXITING}
            style={[styles.strip, { paddingBottom: insets.bottom + spacing.s, paddingEnd: reserveEnd }]}
        >
            <View style={styles.row}>
                <TouchableOpacity onPress={findTasks} style={styles.chip} accessibilityRole="button">
                    <MaterialIcons name="auto-awesome" size={16} color={colors.primary} />
                    <Text style={styles.chipText} numberOfLines={2}>{t('edit.firstActions.findTasks', 'Find tasks')}</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={improve} style={styles.chip} accessibilityRole="button">
                    <MaterialIcons name="auto-awesome" size={16} color={colors.primary} />
                    <Text style={styles.chipText} numberOfLines={2}>{t('edit.firstActions.improve', 'Improve text')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                    onPress={finish}
                    hitSlop={8}
                    style={styles.close}
                    accessibilityRole="button"
                    accessibilityLabel={t('edit.firstActions.hide', 'Hide these suggestions')}
                >
                    <MaterialIcons name="close" size={20} color={colors.textSecondary} />
                </TouchableOpacity>
            </View>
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
    // (de, fr, ru) breaks inside its chip; × keeps its size.
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    chip: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 40,
        paddingHorizontal: spacing.s + 2,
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
        width: 40,
        height: 40,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
