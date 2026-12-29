import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, Text, TouchableOpacity, TouchableWithoutFeedback, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { formatModelSize } from './OnDeviceModelSection';
import { getModelChoices, ModelChoice, ModelTier, OfflinePlan, planModelSwitch } from '../services/offlineMode';
import type { LocalWhisperModelKey } from '../services/LocalWhisperService';
import type { LocalLLMModelKey } from '../services/LocalLLMService';
import { modelUnderstandsRequests } from '../services/voiceAgent';

interface ModelPickerSheetProps {
    visible: boolean;
    /** "Only on this phone" is on: the cloud is offered when a model is heavy. */
    privateMode: boolean;
    /** Speech is local, but no text AI model has been downloaded. */
    privateVoiceOnly?: boolean;
    onClose: () => void;
    onApply: (plan: OfflinePlan) => void;
    /** Left out where there is no cloud AI (iOS). */
    onUseCloud?: () => void;
    /** Bytes that can be freed: set only while local models are switched off. */
    removableBytes?: number;
    onRemove?: () => void;
    /** Opened to set up on-device AI: preselect an AI model instead of "Speech only". */
    preferAI?: boolean;
}

/**
 * Any model may be picked. The one that suits the phone is marked; a heavier one
 * gets a calm note in place (no alert), and with "Only on this phone" on, the
 * cloud is offered as the faster option.
 */
export const ModelPickerSheet = ({ visible, privateMode, onClose, onApply, onUseCloud, removableBytes = 0, onRemove, preferAI = false }: ModelPickerSheetProps) => {
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    const [choices, setChoices] = useState<{ speech: ModelChoice[]; ai: ModelChoice[] } | null>(null);
    const [speechKey, setSpeechKey] = useState<string | null>(null);
    const [aiKey, setAiKey] = useState<string | null>(null);
    const [plan, setPlan] = useState<OfflinePlan | null | undefined>(undefined);
    const [loadFailed, setLoadFailed] = useState(false);
    const [reload, setReload] = useState(0);
    // Every model by quality and size: only for someone who asks for it.
    const [showAll, setShowAll] = useState(false);

    useEffect(() => {
        if (!visible) return;
        let active = true;
        setChoices(null);
        setSpeechKey(null);
        setAiKey(null);
        setPlan(undefined);
        setLoadFailed(false);
        setShowAll(false);
        void getModelChoices().then((result) => {
            if (!active) return;
            setChoices(result);
            setSpeechKey((result.speech.find((c) => c.current) ?? result.speech.find((c) => c.recommended && c.supported))?.key ?? null);
            // Asked for AI: the recommended model, else the lightest one that loads here
            // (the list is lightest first; a heavy pick shows its note below).
            const suggestedAI = result.ai.find((c) => c.recommended && c.supported)
                ?? (preferAI ? result.ai.find((c) => c.supported) : undefined);
            setAiKey((result.ai.find((c) => c.current) ?? suggestedAI)?.key ?? null);
        }).catch(() => { if (active) setLoadFailed(true); });
        return () => { active = false; };
    }, [visible, reload, preferAI]);

    useEffect(() => {
        if (!speechKey) return;
        let active = true;
        setPlan(undefined);
        void planModelSwitch(speechKey as LocalWhisperModelKey, (aiKey as LocalLLMModelKey) ?? null)
            .then((next) => { if (active) setPlan(next); })
            .catch(() => { if (active) setPlan(null); });
        return () => { active = false; };
    }, [speechKey, aiKey]);

    const selected = useMemo(() => ({
        speech: choices?.speech.find((c) => c.key === speechKey),
        ai: choices?.ai.find((c) => c.key === aiKey),
    }), [choices, speechKey, aiKey]);
    const heavy = !!selected.speech?.heavy || !!selected.ai?.heavy;
    const unchanged = !!selected.speech?.current && (aiKey === null
        ? !choices?.ai.some((choice) => choice.current)
        : !!selected.ai?.current);

    // The short choice: the pair in use, else the one that suits this device.
    const simple = useMemo(() => {
        if (!choices) return null;
        const speech = choices.speech.find((c) => c.current) ?? choices.speech.find((c) => c.recommended && c.supported);
        if (!speech) return null;
        const ai = choices.ai.find((c) => c.current)
            ?? choices.ai.find((c) => c.recommended && c.supported)
            ?? (preferAI ? choices.ai.find((c) => c.supported) : undefined);
        return { speech, ai, aiInUse: !!ai?.current };
    }, [choices, preferAI]);

    const renderSimpleRow = (withAI: boolean) => {
        if (!simple) return null;
        const isSelected = withAI ? aiKey !== null : aiKey === null;
        const bytes = simple.speech.sizeBytes + (withAI ? simple.ai?.sizeBytes ?? 0 : 0);
        const title = withAI ? t('settings.models.both', 'Speech and AI') : t('settings.models.onlySpeech', 'Speech only');
        const inUse = simple.speech.current && (withAI ? simple.aiInUse : !choices?.ai.some((c) => c.current));
        const meta = `${formatModelSize(bytes, t)}${inUse ? ` · ${t('settings.models.inUse', 'in use')}` : ''}`;
        return (
            <TouchableOpacity
                style={[styles.row, isSelected && styles.rowSelected]}
                onPress={() => setAiKey(withAI ? simple.ai?.key ?? null : null)}
                accessibilityRole="radio"
                accessibilityState={{ selected: isSelected, checked: isSelected }}
                accessibilityLabel={`${title}, ${meta}`}
            >
                <MaterialIcons
                    name={isSelected ? 'radio-button-checked' : 'radio-button-unchecked'}
                    size={22}
                    color={isSelected ? colors.primary : colors.textTertiary}
                />
                <View style={styles.rowText}>
                    <Text style={styles.rowTitle}>{title}</Text>
                    <Text style={styles.rowMeta}>{meta}</Text>
                </View>
            </TouchableOpacity>
        );
    };

    const tierLabel = (kind: 'speech' | 'ai', tier: ModelTier) => {
        if (tier === 'fast') return t('settings.models.fast', 'Fast');
        if (tier === 'balanced') return t('settings.models.balanced', 'Balanced');
        return kind === 'speech'
            ? t('settings.models.accurate', 'Most accurate')
            : t('settings.models.smartest', 'Smartest');
    };

    // Options this phone cannot run are hidden rather than shown greyed out.
    const renderRow = (kind: 'speech' | 'ai', choice: ModelChoice) => {
        const isSelected = (kind === 'speech' ? speechKey : aiKey) === choice.key;
        const select = () => (kind === 'speech' ? setSpeechKey(choice.key) : setAiKey(choice.key));
        return (
            <TouchableOpacity
                key={choice.key}
                style={[styles.row, isSelected && styles.rowSelected]}
                onPress={select}
                accessibilityRole="radio"
                accessibilityState={{ selected: isSelected, checked: isSelected }}
                // Everything the row shows, so a screen reader hears "in use" and the hints too.
                accessibilityLabel={[
                    tierLabel(kind, choice.tier),
                    choice.recommended && choice.supported ? t('settings.models.recommended', 'Recommended') : '',
                    formatModelSize(choice.sizeBytes, t),
                    choice.current ? t('settings.models.inUse', 'in use') : '',
                    kind === 'speech' && choice.tier === 'fast' ? t('settings.models.compactSpeechHint', 'may mishear names and numbers') : '',
                    kind === 'ai' && !modelUnderstandsRequests(choice.key) ? t('settings.models.fastNoRequests', 'no voice commands offline') : '',
                ].filter(Boolean).join(', ')}
            >
                <MaterialIcons
                    name={isSelected ? 'radio-button-checked' : 'radio-button-unchecked'}
                    size={22}
                    color={isSelected ? colors.primary : colors.textTertiary}
                />
                <View style={styles.rowText}>
                    <View style={styles.rowTop}>
                        <Text style={styles.rowTitle}>{tierLabel(kind, choice.tier)}</Text>
                        {choice.recommended && choice.supported ? (
                            <View style={styles.badge}>
                                <Text style={styles.badgeText}>{t('settings.models.recommended', 'Recommended')}</Text>
                            </View>
                        ) : null}
                    </View>
                    <Text style={styles.rowMeta}>
                        {`${formatModelSize(choice.sizeBytes, t)}${choice.current ? ` · ${t('settings.models.inUse', 'in use')}` : ''}`}
                        {kind === 'speech' && choice.tier === 'fast' ? ` · ${t('settings.models.compactSpeechHint', 'may mishear names and numbers')}` : ''}
                        {kind === 'ai' && !modelUnderstandsRequests(choice.key) ? ` · ${t('settings.models.fastNoRequests', 'no voice commands offline')}` : ''}
                    </Text>
                </View>
            </TouchableOpacity>
        );
    };

    const applyLabel = plan === undefined
        ? '…'
        : plan === null
            ? t('settings.voice.offlineNoSpace', 'Not enough free space on this device')
            : plan.downloadBytes > 0
                ? t('settings.models.download', 'Download · {{size}}', { size: formatModelSize(plan.downloadBytes, t) })
                : t('settings.models.switch', 'Switch');

    return (
        <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
            <TouchableWithoutFeedback onPress={onClose}>
                <View style={styles.overlay}>
                    <TouchableWithoutFeedback>
                        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.m) }]}>
                            <View style={styles.header}>
                                <Text style={styles.title}>{t('settings.models.title', 'Models on this device')}</Text>
                                <TouchableOpacity onPress={onClose} style={styles.closeButton} accessibilityRole="button" accessibilityLabel={t('a11y.close', 'Close')}>
                                    <MaterialIcons name="close" size={22} color={colors.textSecondary} />
                                </TouchableOpacity>
                            </View>
                            <ScrollView style={styles.list} contentContainerStyle={{ paddingBottom: spacing.s }}>
                                {/* In private mode the switch in Settings already said where things run. */}
                                {!privateMode && (
                                    <Text style={styles.subtitle}>
                                        {t('settings.models.subtitle', 'Work without internet')}
                                    </Text>
                                )}

                                {!choices ? (
                                    loadFailed ? (
                                        <View style={styles.loadError}>
                                            <Text style={styles.hint}>{t('settings.models.loadFailed', 'Could not check the models. Please try again.')}</Text>
                                            <TouchableOpacity onPress={() => setReload((value) => value + 1)} accessibilityRole="button" style={styles.retryButton}>
                                                <Text style={styles.noteAction}>{t('voice.retry', 'Retry')}</Text>
                                            </TouchableOpacity>
                                        </View>
                                    ) : <ActivityIndicator style={{ marginVertical: spacing.xl }} color={colors.primary} />
                                ) : (
                                    <>
                                        {simple && !showAll ? (
                                            <>
                                                {!!simple.ai && renderSimpleRow(true)}
                                                {!simple.aiInUse && renderSimpleRow(false)}
                                                <TouchableOpacity onPress={() => setShowAll(true)} accessibilityRole="button" style={styles.retryButton}>
                                                    <Text style={styles.noteAction}>{t('settings.models.other', 'Other models')}</Text>
                                                </TouchableOpacity>
                                            </>
                                        ) : (<>
                                        <Text style={styles.section}>{t('settings.models.speech', 'Speech to text')}</Text>
                                        {choices.speech.filter((c) => c.supported || c.current).map((c) => renderRow('speech', c))}
                                        {choices.ai.some((c) => c.supported || c.current) && (
                                            <>
                                                <Text style={styles.section}>{t('settings.models.ai', 'AI assistant')}</Text>
                                                {!choices.ai.some((choice) => choice.current) && (
                                                    <TouchableOpacity
                                                        style={[styles.row, aiKey === null && styles.rowSelected]}
                                                        onPress={() => setAiKey(null)}
                                                        accessibilityRole="radio"
                                                        accessibilityState={{ selected: aiKey === null, checked: aiKey === null }}
                                                        accessibilityLabel={t('settings.models.speechOnly', 'Don\'t download AI')}
                                                    >
                                                        <MaterialIcons name={aiKey === null ? 'radio-button-checked' : 'radio-button-unchecked'} size={22} color={aiKey === null ? colors.primary : colors.textTertiary} />
                                                        <View style={styles.rowText}>
                                                            <Text style={styles.rowTitle}>{t('settings.models.speechOnly', 'Don\'t download AI')}</Text>
                                                            <Text style={styles.rowMeta}>{t('settings.models.speechOnlyHint', 'Saves space')}</Text>
                                                        </View>
                                                    </TouchableOpacity>
                                                )}
                                                {choices.ai.filter((c) => c.supported || c.current).map((c) => renderRow('ai', c))}
                                            </>
                                        )}
                                        </>)}

                                        {heavy && (
                                            <View style={styles.note}>
                                                <MaterialIcons name="speed" size={20} color={colors.warning} />
                                                <View style={{ flex: 1 }}>
                                                    <Text style={styles.noteTitle}>{t('settings.models.heavyTitle', 'May be slow on this device')}</Text>
                                                    <Text style={styles.noteText}>
                                                        {privateMode && onUseCloud
                                                            ? t('settings.models.heavyPrivate', 'The cloud is faster, but data leaves the device')
                                                            : t('settings.models.heavy', 'Uses more battery')}
                                                    </Text>
                                                    {privateMode && onUseCloud && (
                                                        <TouchableOpacity onPress={() => { onClose(); onUseCloud(); }} accessibilityRole="button" hitSlop={8}>
                                                            <Text style={styles.noteAction}>{t('settings.models.useCloud', 'Use Vaulto cloud')}</Text>
                                                        </TouchableOpacity>
                                                    )}
                                                </View>
                                            </View>
                                        )}
                                    </>
                                )}
                            </ScrollView>

                            <TouchableOpacity
                                style={[styles.applyButton, (!plan || unchanged) && styles.applyButtonQuiet]}
                                disabled={!loadFailed && !unchanged && !plan}
                                onPress={() => {
                                    if (unchanged || !plan) { onClose(); return; }
                                    onClose();
                                    onApply(plan);
                                }}
                                accessibilityRole="button"
                            >
                                <Text style={[styles.applyText, (!plan || unchanged) && styles.applyTextQuiet]}>
                                    {loadFailed ? t('a11y.close', 'Close') : unchanged ? t('common.done', 'Done') : applyLabel}
                                </Text>
                            </TouchableOpacity>
                            {removableBytes > 0 && !!onRemove && (
                                <TouchableOpacity
                                    style={styles.removeButton}
                                    onPress={() => { onClose(); onRemove(); }}
                                    accessibilityRole="button"
                                >
                                    <Text style={styles.removeText}>
                                        {t('settings.models.remove', 'Remove from this device · {{size}}', { size: formatModelSize(removableBytes, t) })}
                                    </Text>
                                </TouchableOpacity>
                            )}
                        </View>
                    </TouchableWithoutFeedback>
                </View>
            </TouchableWithoutFeedback>
        </Modal>
    );
};

const styles = createStyles(() => ({
    overlay: {
        flex: 1,
        backgroundColor: colors.overlay,
        justifyContent: 'flex-end',
    },
    sheet: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 20,
        borderTopRightRadius: 20,
        width: '100%',
        maxWidth: 640,
        alignSelf: 'center',
        paddingTop: spacing.m,
        maxHeight: '88%',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: spacing.m,
        gap: spacing.s,
    },
    title: {
        flex: 1,
        flexShrink: 1,
        fontSize: 18,
        fontWeight: '700',
        color: colors.text,
    },
    closeButton: {
        padding: spacing.xs,
        minWidth: 48,
        minHeight: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    subtitle: {
        fontSize: 14,
        lineHeight: 20,
        color: colors.textSecondary,
        paddingHorizontal: spacing.s,
        marginTop: spacing.xs,
        marginBottom: spacing.s,
    },
    list: {
        paddingHorizontal: spacing.s,
        flexShrink: 1,
    },
    section: {
        fontSize: 13,
        fontWeight: '500',
        color: colors.textSecondary,
        paddingHorizontal: spacing.s,
        marginTop: spacing.m,
        marginBottom: spacing.xs,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        borderRadius: 12,
        paddingVertical: spacing.s,
        paddingHorizontal: spacing.s - 2,
        // Same selection mark as the paywall plans: a 2px outline, reserved at
        // rest so choosing a row does not shift it.
        borderWidth: 2,
        borderColor: 'transparent',
    },
    rowSelected: {
        borderColor: colors.primary,
    },
    rowDisabled: {
        opacity: 0.45,
    },
    rowText: {
        flex: 1,
        minWidth: 0,
    },
    rowTop: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: spacing.xs,
    },
    rowTitle: {
        flexShrink: 1,
        fontSize: 16,
        fontWeight: '600',
        color: colors.text,
    },
    rowMeta: {
        fontSize: 13,
        color: colors.textSecondary,
        marginTop: 2,
    },
    badge: {
        maxWidth: '100%',
        backgroundColor: colors.success + '22',
        borderRadius: 8,
        paddingHorizontal: 6,
        paddingVertical: 2,
    },
    badgeText: {
        fontSize: 11,
        fontWeight: '600',
        color: colors.success,
    },
    hint: {
        fontSize: 13,
        lineHeight: 19,
        color: colors.textSecondary,
        paddingHorizontal: spacing.s,
        marginTop: spacing.xs,
    },
    note: {
        flexDirection: 'row',
        gap: spacing.s,
        backgroundColor: colors.warning + '14',
        borderRadius: 12,
        padding: spacing.m,
        marginTop: spacing.m,
        marginHorizontal: spacing.xs,
    },
    noteTitle: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.text,
    },
    noteText: {
        fontSize: 13,
        lineHeight: 19,
        color: colors.textSecondary,
        marginTop: 2,
    },
    noteAction: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.primary,
        marginTop: spacing.s,
    },
    applyButton: {
        marginHorizontal: spacing.m,
        marginTop: spacing.s,
        backgroundColor: colors.primary,
        borderRadius: 14,
        paddingVertical: 14,
        paddingHorizontal: spacing.m,
        alignItems: 'center',
    },
    applyButtonQuiet: {
        backgroundColor: colors.background,
    },
    applyText: {
        fontSize: 16,
        fontWeight: '600',
        color: colors.onPrimary,
        textAlign: 'center',
    },
    applyTextQuiet: {
        color: colors.text,
    },
    removeButton: {
        minHeight: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    removeText: {
        fontSize: 14,
        color: colors.textSecondary,
    },
    loadError: {
        paddingVertical: spacing.l,
    },
    retryButton: {
        minHeight: 48,
        paddingHorizontal: spacing.s,
        justifyContent: 'center',
    },
}));
