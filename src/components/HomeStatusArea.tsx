import React, { useEffect, useRef, useState } from 'react';
import {
    Modal,
    ScrollView,
    StyleSheet,
    Text,
    TouchableOpacity,
    TouchableWithoutFeedback,
    useWindowDimensions,
    View,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import type {
    HomeStatus,
    HomeStatusAction,
    HomeStatusPresentation,
    HomeStatusPrimaryAction,
} from '../utils/homeStatus';

interface HomeStatusAreaProps {
    presentation: HomeStatusPresentation;
    contentWidth: number;
    usesRecoveryKey: boolean;
    onAction: (action: HomeStatusAction) => void;
}

interface StatusContent {
    icon: string;
    title: string;
    compactTitle?: string;
    description?: string;
}

/** One current condition inline; the sheet is a live detail view, not a history. */
export const HomeStatusArea = ({ presentation, contentWidth, usesRecoveryKey, onAction }: HomeStatusAreaProps) => {
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    const { fontScale } = useWindowDimensions();
    const [detailsVisible, setDetailsVisible] = useState(false);
    const actionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const { primary, statuses, additionalCount } = presentation;

    useEffect(() => {
        if (statuses.length === 0) setDetailsVisible(false);
    }, [statuses.length]);
    useEffect(() => () => {
        if (actionTimerRef.current) clearTimeout(actionTimerRef.current);
    }, []);

    if (!primary) return null;

    const contentFor = (status: HomeStatus): StatusContent => {
        switch (status.id) {
            case 'reset-recovery':
                return {
                    icon: 'restore',
                    title: t('notes.resetRecoveryTitle', 'Encrypted vault was reset'),
                    description: t(
                        'notes.resetRecoveryDescription',
                        'Your retained notes are local-only and sync is paused. Choose how to recover them in Settings.',
                    ),
                };
            case 'sync-locked': {
                const unlockInstructions = usesRecoveryKey
                    ? t('notes.unlockWithKey', 'Enter your recovery key to show them on this device.')
                    : t('notes.unlockToRestore', 'Enter your passphrase to show them on this device.');
                return {
                    icon: 'lock-outline',
                    title: t('notes.syncLocked', 'Encrypted notes on server'),
                    compactTitle: t('notes.lockedSyncNotice', 'Not synced: unlock encryption to back up new notes.'),
                    description: `${unlockInstructions} ${t('notes.lockedNotBackedUp', 'Until then, new notes are not backed up.')}`,
                };
            }
            case 'signed-out-locked':
                return {
                    icon: 'lock-outline',
                    title: t('notes.keptLockedTitle', 'Account notes kept on this device: {{count}}', { count: status.lockedCount ?? 0 }),
                    description: t('notes.keptLockedText', 'They are encrypted. Sign in to your account to open them.'),
                };
            case 'offline':
                return {
                    icon: 'cloud-off',
                    title: status.signedIn
                        ? t('notes.offlineSync', 'Offline. Changes are saved and will sync later.')
                        : t('notes.offline', 'Offline. Notes and on-device features still work.'),
                };
        }
    };

    const actionLabel = (action: HomeStatusPrimaryAction): string => {
        switch (action) {
            case 'unlock': return t('settings.ui.unlock', 'Unlock');
            case 'sign-in': return t('auth.signIn', 'Sign In');
            case 'review-recovery': return t('notes.reviewRecovery', 'Review options');
        }
    };

    const runDetailsAction = (action: HomeStatusAction) => {
        setDetailsVisible(false);
        if (actionTimerRef.current) clearTimeout(actionTimerRef.current);
        // Let this sheet leave before opening another modal (notably on iOS).
        actionTimerRef.current = setTimeout(() => {
            actionTimerRef.current = null;
            onAction(action);
        }, 300);
    };

    const primaryContent = contentFor(primary);
    const stackAction = fontScale >= 1.3;
    // At 200% the short title and action stay readable; the sheet retains the
    // full sync/privacy explanation instead of recreating the old tall banner.
    const primaryTitle = stackAction
        ? primaryContent.title
        : primaryContent.compactTitle ?? primaryContent.title;
    const moreLabel = additionalCount > 0
        ? t('notes.moreStatuses', '+{{statusCount}} more', { statusCount: additionalCount })
        : null;

    return (
        <>
            <View
                style={[styles.statusArea, { width: contentWidth }]}
                accessibilityLiveRegion="polite"
            >
                <View style={[styles.compactRow, stackAction && styles.compactRowStacked]}>
                    <TouchableOpacity
                        style={[styles.summaryButton, stackAction && styles.summaryButtonStacked]}
                        onPress={() => setDetailsVisible(true)}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: detailsVisible }}
                        accessibilityLabel={[primaryTitle, moreLabel].filter(Boolean).join(', ')}
                        accessibilityHint={t('notes.statusDetailsHint', 'View current status details')}
                    >
                        <MaterialIcons name={primaryContent.icon as any} size={18} color={colors.textSecondary} />
                        <Text style={styles.summaryText} numberOfLines={2}>
                            {primaryTitle}
                            {moreLabel ? <Text style={styles.moreText}>{`  ${moreLabel}`}</Text> : null}
                        </Text>
                        <MaterialIcons name="expand-more" size={20} color={colors.textSecondary} />
                    </TouchableOpacity>
                    {primary.action ? (
                        <TouchableOpacity
                            style={[styles.compactAction, stackAction && styles.compactActionStacked]}
                            onPress={() => onAction(primary.action as HomeStatusPrimaryAction)}
                            accessibilityRole="button"
                        >
                            <Text style={styles.compactActionText} numberOfLines={2}>
                                {actionLabel(primary.action)}
                            </Text>
                        </TouchableOpacity>
                    ) : null}
                </View>
            </View>

            <Modal
                visible={detailsVisible}
                transparent
                animationType="slide"
                onRequestClose={() => setDetailsVisible(false)}
                statusBarTranslucent
                navigationBarTranslucent
            >
                <TouchableWithoutFeedback accessible={false} onPress={() => setDetailsVisible(false)}>
                    <View style={styles.overlay}>
                        <TouchableWithoutFeedback accessible={false}>
                            <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.m) }]}>
                                <View style={styles.header}>
                                    <Text style={styles.sheetTitle}>
                                        {t('notes.statusDetailsTitle', 'Current status')}
                                    </Text>
                                    <TouchableOpacity
                                        onPress={() => setDetailsVisible(false)}
                                        style={styles.closeButton}
                                        accessibilityRole="button"
                                        accessibilityLabel={t('a11y.close', 'Close')}
                                    >
                                        <MaterialIcons name="close" size={22} color={colors.textSecondary} />
                                    </TouchableOpacity>
                                </View>
                                <ScrollView
                                    style={styles.list}
                                    contentContainerStyle={styles.listContent}
                                    showsVerticalScrollIndicator={false}
                                >
                                    {statuses.map((status) => {
                                        const content = contentFor(status);
                                        return (
                                            <View key={status.id} style={styles.statusItem}>
                                                <View style={styles.statusItemHeader}>
                                                    <MaterialIcons name={content.icon as any} size={20} color={colors.textSecondary} />
                                                    <Text style={styles.statusItemTitle}>{content.title}</Text>
                                                </View>
                                                {content.description ? (
                                                    <Text style={styles.statusDescription}>{content.description}</Text>
                                                ) : null}
                                                {status.action ? (
                                                    <TouchableOpacity
                                                        style={styles.detailsAction}
                                                        onPress={() => runDetailsAction(status.action as HomeStatusPrimaryAction)}
                                                        accessibilityRole="button"
                                                    >
                                                        <Text style={styles.detailsActionText}>{actionLabel(status.action)}</Text>
                                                        <MaterialIcons name="arrow-forward" size={18} color={colors.primary} />
                                                    </TouchableOpacity>
                                                ) : null}
                                            </View>
                                        );
                                    })}
                                </ScrollView>
                                {statuses.some((status) => status.allowsResetAccess) ? (
                                    <TouchableOpacity
                                        style={styles.resetAction}
                                        onPress={() => runDetailsAction('reset-access')}
                                        accessibilityRole="button"
                                    >
                                        <Text style={styles.resetActionText}>{t('settings.ui.resetAccess', 'Reset access')}</Text>
                                    </TouchableOpacity>
                                ) : null}
                            </View>
                        </TouchableWithoutFeedback>
                    </View>
                </TouchableWithoutFeedback>
            </Modal>
        </>
    );
};

const styles = createStyles(() => ({
    statusArea: {
        alignSelf: 'center',
        marginBottom: spacing.s,
    },
    compactRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.borderHover : colors.border,
        backgroundColor: isDarkScheme() ? colors.surfaceElevated : colors.surface,
        overflow: 'hidden',
    },
    compactRowStacked: {
        flexDirection: 'column',
        alignItems: 'stretch',
    },
    summaryButton: {
        flex: 1,
        minWidth: 0,
        minHeight: 44,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        paddingVertical: spacing.xs,
        paddingHorizontal: 12,
    },
    summaryButtonStacked: {
        flex: 0,
        width: '100%',
    },
    summaryText: {
        flex: 1,
        minWidth: 0,
        fontSize: 14,
        lineHeight: 20,
        color: colors.text,
    },
    moreText: {
        color: colors.primary,
        fontWeight: '600',
    },
    compactAction: {
        alignSelf: 'stretch',
        justifyContent: 'center',
        alignItems: 'center',
        minWidth: 44,
        minHeight: 44,
        maxWidth: '42%',
        paddingHorizontal: 12,
        paddingVertical: spacing.xs,
        borderStartWidth: StyleSheet.hairlineWidth,
        borderStartColor: colors.border,
    },
    compactActionStacked: {
        maxWidth: '100%',
        borderStartWidth: 0,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.border,
    },
    compactActionText: {
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '600',
        color: colors.primary,
        textAlign: 'center',
    },
    overlay: {
        flex: 1,
        backgroundColor: colors.overlay,
        justifyContent: 'flex-end',
    },
    sheet: {
        width: '100%',
        maxWidth: 640,
        maxHeight: '85%',
        alignSelf: 'center',
        paddingTop: spacing.m,
        borderTopLeftRadius: 20,
        borderTopRightRadius: 20,
        backgroundColor: colors.surface,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        paddingLeft: spacing.m,
        paddingRight: spacing.xs,
        marginBottom: spacing.s,
    },
    sheetTitle: {
        flex: 1,
        fontSize: 18,
        lineHeight: 24,
        fontWeight: '700',
        color: colors.text,
    },
    closeButton: {
        width: 48,
        height: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    list: {
        flexShrink: 1,
        paddingHorizontal: spacing.m,
    },
    listContent: {
        gap: spacing.s,
        paddingBottom: spacing.s,
    },
    statusItem: {
        padding: spacing.m,
        borderRadius: 14,
        backgroundColor: colors.backgroundSecondary,
    },
    statusItemHeader: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: spacing.s,
    },
    statusItemTitle: {
        flex: 1,
        fontSize: 15,
        lineHeight: 21,
        fontWeight: '600',
        color: colors.text,
    },
    statusDescription: {
        marginTop: spacing.xs,
        marginLeft: 20 + spacing.s,
        fontSize: 14,
        lineHeight: 20,
        color: colors.textFinePrint,
    },
    detailsAction: {
        minHeight: 44,
        marginTop: spacing.xs,
        marginLeft: 20 + spacing.s,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: spacing.s,
    },
    detailsActionText: {
        flex: 1,
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '600',
        color: colors.primary,
    },
    resetAction: {
        minHeight: 48,
        marginHorizontal: spacing.m,
        paddingHorizontal: spacing.m,
        alignItems: 'center',
        justifyContent: 'center',
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.border,
    },
    resetActionText: {
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '500',
        color: colors.error,
        textAlign: 'center',
    },
}));
