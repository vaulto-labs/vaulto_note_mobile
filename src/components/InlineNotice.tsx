import React, { useEffect } from 'react';
import { ActivityIndicator, PixelRatio, Pressable, Text, TouchableOpacity, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { announceNotice } from '../utils/screenReader';
import {
    STATUS_PILL_ENTERING,
    STATUS_PILL_EXITING,
    statusPillAction,
    statusPillStyle,
    statusPillText,
} from './statusPill';

export interface InlineNoticeAction {
    label: string;
    onPress: () => void;
}

interface InlineNoticeProps {
    message: string | null;
    actions?: InlineNoticeAction[];
    onDismiss?: () => void;
    /** A close button, for a notice that does not go away on its own. */
    dismissible?: boolean;
    /** Work in progress: a spinner, and no tap to dismiss. */
    busy?: boolean;
    /** Laid out by the parent (the editor's bottom stack) instead of floating. */
    docked?: boolean;
}

/**
 * A small pill for something the user may act on but need not, or a short
 * confirmation. It never blocks the note; a tap on a plain one closes it.
 */
export const InlineNotice = ({ message, actions = [], onDismiss, dismissible = false, busy = false, docked = false }: InlineNoticeProps) => {
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    // VoiceOver has no live regions: say it.
    useEffect(() => { announceNotice(message); }, [message]);
    if (!message) return null;
    // Two actions, or large text, go on their own line under the message.
    const actionsInline = actions.length <= 1 && PixelRatio.getFontScale() < 1.3;
    const actionButtons = actions.map((action) => (
        <TouchableOpacity
            key={action.label}
            onPress={action.onPress}
            style={styles.actionButton}
            accessibilityRole="button"
        >
            <Text style={styles.actionText}>{action.label}</Text>
        </TouchableOpacity>
    ));
    const pill = (
        <Animated.View entering={STATUS_PILL_ENTERING} exiting={STATUS_PILL_EXITING} key={message} style={styles.bounds}>
            <Pressable
                onPress={actions.length === 0 ? onDismiss : undefined}
                disabled={busy || actions.length > 0}
                // With buttons inside, the pill is only a container: VoiceOver must
                // reach "Retry", "Insert as text" and Close one by one.
                accessible={actions.length === 0}
                accessibilityRole={busy ? 'progressbar' : actions.length === 0 ? 'button' : undefined}
                accessibilityHint={actions.length === 0 && !busy ? t('a11y.tapToDismiss', 'Tap to dismiss') : undefined}
                style={[styles.pill, !actionsInline && styles.pillStacked]}
            >
                <View style={styles.row}>
                    {busy && <ActivityIndicator size="small" color={colors.primary} />}
                    <Text style={styles.message} numberOfLines={actionsInline ? 2 : 3}>{message}</Text>
                    {actionsInline && actionButtons}
                    {dismissible && (
                        <TouchableOpacity
                            onPress={onDismiss}
                            hitSlop={10}
                            style={styles.close}
                            accessibilityRole="button"
                            accessibilityLabel={t('a11y.close', 'Close')}
                        >
                            <MaterialIcons name="close" size={18} color={colors.textSecondary} />
                        </TouchableOpacity>
                    )}
                </View>
                {!actionsInline && actions.length > 0 && (
                    <View style={styles.actions}>{actionButtons}</View>
                )}
            </Pressable>
        </Animated.View>
    );
    if (docked) return pill;
    return (
        <View
            pointerEvents="box-none"
            // Same place as the undo bar: above the floating mic button.
            style={[styles.wrapper, { bottom: Math.max(insets.bottom, spacing.m) + 132 }]}
        >
            {pill}
        </View>
    );
};

const styles = createStyles(() => ({
    // Bounded by the slot (screen width minus margins), up to 560 on tablets.
    bounds: {
        maxWidth: 560,
        width: '100%',
        alignItems: 'center',
    },
    wrapper: {
        position: 'absolute',
        left: spacing.m,
        right: spacing.m,
        alignItems: 'center',
        zIndex: 1000,
        elevation: 12,
    },
    pill: {
        ...statusPillStyle(),
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: 0,
    },
    pillStacked: {
        borderRadius: 16,
        paddingVertical: spacing.s,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 32,
    },
    message: {
        ...statusPillText(),
    },
    close: {
        width: 32,
        height: 32,
        alignItems: 'center',
        justifyContent: 'center',
        marginEnd: -spacing.s,
    },
    actions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        flexWrap: 'wrap',
        gap: spacing.xs,
    },
    // 48 dp tall (Material minimum) while the pill itself stays slim.
    actionButton: {
        minHeight: 48,
        justifyContent: 'center',
        paddingHorizontal: spacing.s,
        marginVertical: -spacing.s,
    },
    actionText: {
        ...statusPillAction(),
    },
}));
