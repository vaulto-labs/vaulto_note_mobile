import React, { useEffect, useState, useCallback, useRef } from 'react';
import { View, ScrollView, TouchableOpacity, ActivityIndicator, Switch, Linking, Modal, Pressable, Platform, Image, StyleSheet, useWindowDimensions, KeyboardAvoidingView } from 'react-native';
import { Text } from '../components/AppText';
import { TITLE_MAX_SCALE } from '../utils/textScale';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useTranslation } from 'react-i18next';
import i18next from 'i18next';
import { openStoreReviewPage } from '../services/returnPrompts';
import appConfig from '../../app.json';
import { ScreenContainer } from '../components/ScreenContainer';
import { Button } from '../components/Button';
import { TextInput } from '../components/TextInput';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { typography } from '../theme/typography';
import { useAuth } from '../hooks/useAuth';
import { useFormKeyboard } from '../hooks/useFormKeyboard';
import { useNavigation, useFocusEffect, useRoute } from '@react-navigation/native';
import {
    AIProvider,
    TranscriptionLanguage,
    getAIProvider,
    getOpenAIApiKey,
    getOpenAIBaseUrl,
    getLegacySelfHostedApiKey,
    setAIProvider,
    setOpenAIApiKey,
    setOpenAIBaseUrl,
    getTranscriptionLanguage,
    getSpeechVocabulary,
    setSpeechVocabulary,
    setTranscriptionLanguage,
    getOnDeviceTranscription,
    setOnDeviceTranscription,
    getLocalModelsEnabled,
    setLocalModelsEnabled,
    getDictationCleanupEnabled,
    getVoiceCommandsEnabled,
    setDictationCleanupEnabled,
    setVoiceCommandsEnabled,
} from '../utils/storage';
import { formatModelSize } from '../components/OnDeviceModelSection';
import { applyPrivateMode, attachOfflineDownload, cancelOfflineDownload, downloadOfflineModels, getModelChoices, getOfflineDownloadProgress, getOfflineStatus, ModelTier, OfflinePlan, OfflineStatus, planModelSwitch, planOfflineModels, planSpeechOnly, removeOfflineModels } from '../services/offlineMode';
import { confirmModelDownload, isOnMobileData, showModelDownloadError, showNoSpaceForModels } from '../services/offlineDownloadPrompts';
import { offersSpeechOnly } from '../utils/offlineChoice';
import { checkVocabulary, formatVocabulary, normalizeVocabulary, VOCABULARY_MAX_CHARS } from '../utils/whisperText';
import { ModelPickerSheet } from '../components/ModelPickerSheet';
import { isOnDeviceAIOnly, useOnDeviceAIOnly } from '../utils/onDeviceOnly';
import { getCloudAIEnabled, setCloudAIEnabled } from '../services/cloudAIConsent';
import { getPendingTranscriptions } from '../services/pendingTranscriptions';
import { testOpenAIConnection } from '../services/TranscriptionService';
import { SignInRequiredModal } from '../components/SignInRequiredModal';
import { DeleteConfirmationDialog } from '../components/DeleteConfirmationDialog';
import { MaterialIcons } from '@expo/vector-icons';
import { UsageCard } from '../components/UsageCard';
import { SignOutChoiceDialog } from '../components/SignOutChoiceDialog';
import { DeleteAccountModal } from '../components/DeleteAccountModal';
import { SuccessModal } from '../components/SuccessModal';
import { authApi } from '../api/auth';
import Purchases from 'react-native-purchases';
import { ProtectedNotesDecisionNeededError, useEncryption } from '../context/EncryptionContext';
import { askAboutProtectedNotes } from '../components/ProtectedNotesPrompt';
import { EnableSyncModal } from '../components/EnableSyncModal';
import { UnlockSyncModal } from '../components/UnlockSyncModal';
import { UnlockingOverlay } from '../components/UnlockingOverlay';
import { DisableSyncModal } from '../components/DisableSyncModal';
import { DisableEncryptionModal } from '../components/DisableEncryptionModal';
import { syncService } from '../services/SyncService';
import { useSubscription } from '../context/SubscriptionContext';
import { CurrentPeriodUsage, subscriptionApi } from '../api/subscription';
import { DEFAULT_OPENAI_BASE_URL, normalizeOpenAIBaseUrl } from '../utils/openaiCompat';
import { ProcessingSummaryCard } from '../components/ProcessingSummaryCard';
import { SecurityInfoModal } from '../components/SecurityInfoModal';
import { CUSTOM_AI_ENABLED, LOCAL_MODELS_ENABLED, LOCAL_WHISPER_ENABLED } from '../utils/featureFlags';
import { SearchableLanguageSelector } from '../components/SearchableLanguageSelector';
import { RecoveryCodeModal } from '../components/RecoveryCodeModal';
import type { RootStackParamList } from '../navigation/types';
import { afterDeviceUnlock, recoveryKeyGate } from '../utils/recoveryKeyGate';
import { createStyles } from '../theme/createStyles';
import { useTheme } from '../theme/ThemeContext';
import { offsetToRestore, rememberScroll, restoreReached, ScrollMemory } from '../theme/remountScroll';
import { getErrorMessage } from '../utils/errorMessage';
import { applyLayoutDirection } from '../i18n/direction';
import { changeAppLanguage as switchAppLanguage } from '../i18n';
import { haptics } from '../utils/haptics';
import { rtlFlip } from '../i18n/direction';
import { useNotesContext } from '../contexts/NotesContext';
import { isWeeklyDigestEnabled, setWeeklyDigestEnabled } from '../services/notifications';
import { disableDailyNudge, enableDailyNudge, formatClockTime, getDailyNudgeSettings, pickDailyNudgeTime, setDayRecapEnabled, type DailyNudgeSettings } from '../services/dailyNudges';
import { NUDGE_EVENING, type ClockTime } from '../utils/dailyNudges';
import { exportNotesAsVault, exportNotesAsZip, pickNotesToImport, planNotesAudio, planNotesExport, type ExportResult } from '../services/notesTransfer';
import { exportChoice, formatApproxSize, formatImportProblems, formatSkippedPictures, formatSkippedRecordings, isNoSpaceError, skippedRecordingsNotice, vaultNoteCount } from '../utils/noteTransferFormat';
import { appAlert } from '../components/AppAlert';

const formatSubscriptionDate = (isoDate: string | null) => {
    if (!isoDate) return null;
    const date = new Date(isoDate);
    if (Number.isNaN(date.getTime())) return null;
    // In the app's language, not the device's.
    return date.toLocaleDateString(i18next.language || undefined, { year: 'numeric', month: 'long', day: 'numeric' });
};

const getDaysUntilDate = (isoDate: string | null) => {
    if (!isoDate) return null;
    const date = new Date(isoDate);
    if (Number.isNaN(date.getTime())) return null;
    const diffMs = date.getTime() - Date.now();
    return Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
};

// ─── Building blocks ─────────────────────────────────────────────────────────
// Settings is a list of plain grouped rows: a quiet label above each group, text
// rows inside, an optional footnote below. No icons in rows, no nested cards.

interface SectionProps {
    label?: string;
    labelAccessory?: React.ReactNode;
    footer?: React.ReactNode;
    children: React.ReactNode;
}

const SUPPORT_EMAIL = 'support@vaultonote.com';

const Section: React.FC<SectionProps> = ({ label, labelAccessory, footer, children }) => (
    <View style={styles.section}>
        {!!label && (
            <View style={styles.sectionLabelRow}>
                <Text style={styles.sectionLabel} accessibilityRole="header">{label}</Text>
                {labelAccessory}
            </View>
        )}
        <View style={styles.group}>{children}</View>
        {typeof footer === 'string' ? <Text style={styles.sectionFooter}>{footer}</Text> : footer}
    </View>
);

const Divider = () => <View style={styles.divider} />;

interface RowProps {
    title: string;
    detail?: string | null;
    /** Cuts a long detail (a user's list) to this many lines with an ellipsis. */
    detailLines?: number;
    /** A small amber dot by the title: needs attention, not an error. */
    attention?: boolean;
    value?: string | null;
    tone?: 'default' | 'accent' | 'danger';
    onPress?: () => void;
    disabled?: boolean;
    /** Replaces the chevron: a switch, a spinner. */
    accessory?: React.ReactNode;
    /** Opens something outside the app. */
    external?: boolean;
    accessibilityLabel?: string;
    /** One option of a choice: a radio mark in place of the chevron. */
    selected?: boolean;
}

const Row: React.FC<RowProps> = ({
    title, detail, detailLines, attention, value, tone = 'default', onPress, disabled, accessory, external, accessibilityLabel, selected,
}) => {
    const isOption = selected !== undefined;
    const showChevron = !!onPress && !isOption && accessory === undefined && tone !== 'danger';
    // A row with a switch is announced as one switch with its state; the inner
    // Switch is hidden from screen readers so the name is not read twice.
    const switchProps = React.isValidElement<{ value: boolean; disabled?: boolean }>(accessory) && accessory.type === Toggle
        ? accessory.props
        : null;
    // Large text: a word action ("Unlock") goes under the text instead of
    // squeezing it into a column of broken words (UX review 2026-11-20, P2-16).
    const { fontScale } = useWindowDimensions();
    const stackAction = fontScale >= 1.3 && React.isValidElement(accessory) && accessory.type === Text;
    const content = (
        <>
            <View style={[styles.rowText, stackAction && styles.rowTextFull]}>
                <View style={styles.rowTitleLine}>
                    <Text
                        style={[styles.rowTitle, tone === 'accent' && styles.rowTitleAccent, tone === 'danger' && styles.rowTitleDanger]}
                    >
                        {title}
                    </Text>
                    {attention && <View style={styles.attentionDot} />}
                </View>
                {!!detail && <Text style={styles.rowDetail} numberOfLines={detailLines}>{detail}</Text>}
            </View>
            {!!value && <Text style={styles.rowValue} numberOfLines={1}>{value}</Text>}
            {switchProps ? (
                <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
                    {accessory}
                </View>
            ) : accessory}
            {isOption && (
                <MaterialIcons
                    name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
                    size={22}
                    color={selected ? colors.primary : colors.textTertiary}
                />
            )}
            {showChevron && (
                <MaterialIcons
                    name={external ? 'north-east' : 'chevron-right'}
                    size={external ? 16 : 20}
                    color={colors.textTertiary}
                    style={external ? undefined : rtlFlip}
                />
            )}
        </>
    );
    if (!onPress) return <View style={[styles.row, stackAction && styles.rowStacked]}>{content}</View>;
    return (
        <TouchableOpacity
            style={[styles.row, stackAction && styles.rowStacked, disabled && styles.rowDisabled]}
            onPress={onPress}
            disabled={disabled || !!switchProps?.disabled}
            activeOpacity={0.6}
            accessibilityRole={switchProps ? 'switch' : isOption ? 'radio' : 'button'}
            accessibilityState={isOption ? { selected, checked: selected } : switchProps ? { checked: switchProps.value, disabled: !!(disabled || switchProps.disabled) } : undefined}
            accessibilityLabel={accessibilityLabel}
        >
            {content}
        </TouchableOpacity>
    );
};

const Toggle: React.FC<{ value: boolean; onChange: (value: boolean) => void; disabled?: boolean; label: string }> = ({
    value, onChange, disabled, label,
}) => (
    <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        trackColor={{ false: colors.borderHover, true: colors.primary }}
        thumbColor={colors.onPrimary}
        ios_backgroundColor={colors.borderHover}
        accessibilityLabel={label}
    />
);

interface SubscriptionRowsProps {
    isAuthenticated: boolean;
    isGuest: boolean;
    isPro: boolean;
    isLoading: boolean;
    onUpgrade: () => void;
    onOpenMinutesSheet: () => void;
    canManageSubscription: boolean;
    onManageSubscription: () => void;
    /** Pro comes from the no-card trial: no store subscription to manage yet. */
    onProTrial: boolean;
    /** Days of the trial the account can still start, or null if it cannot. */
    trialOfferDays: number | null;
}

const SubscriptionRows: React.FC<SubscriptionRowsProps> = ({
    isAuthenticated,
    isGuest,
    isPro,
    isLoading,
    onUpgrade,
    onOpenMinutesSheet,
    canManageSubscription,
    onManageSubscription,
    onProTrial,
    trialOfferDays,
}) => {
    const { t } = useTranslation();

    if (!isAuthenticated || isGuest) return null;

    if (isLoading) {
        // Nothing is sold on the device-only setup: no spinner for a row that will not come.
        if (isOnDeviceAIOnly()) return null;
        return (
            <>
                <Divider />
                <ActivityIndicator size="small" color={colors.textSecondary} style={{ marginVertical: spacing.m }} />
            </>
        );
    }

    if (isPro && onProTrial) {
        if (isOnDeviceAIOnly()) return null;
        return (
            <>
                <Divider />
                <Row
                    title={t('paywall.keepProRow', 'Keep Pro after the trial')}
                    detail={Platform.OS === 'ios'
                        ? t('paywall.keepProRowDetailIos', 'Choose a plan in the App Store')
                        : t('paywall.keepProRowDetail', 'Choose a plan in Google Play')}
                    tone="accent"
                    onPress={onUpgrade}
                />
            </>
        );
    }

    if (isPro) {
        return (
            <>
                <Divider />
                <Row title={t('settings.ui.subscriptionDetails', 'Subscription details')} onPress={onOpenMinutesSheet} />
                {canManageSubscription && (
                    <>
                        <Divider />
                        <Row title={Platform.OS === 'ios'
                            ? t('settings.ui.manageAppStore', 'Manage in the App Store')
                            : t('settings.ui.manageGooglePlay', 'Manage in Google Play')} onPress={onManageSubscription} external />
                    </>
                )}
            </>
        );
    }

    // Pro is server minutes and server AI: not sold on iOS while Vaulto's server has no models of its own.
    // Someone who already pays keeps the rows above to manage or cancel it.
    if (isOnDeviceAIOnly()) return null;

    return (
        <>
            <Divider />
            <Row
                title={t('settings.pro.upgrade', 'Upgrade to Pro')}
                detail={trialOfferDays
                    ? t('paywall.trialRowDetail', 'Try it free for {{duration}}, no card', { duration: t('paywall.trialDuration', { count: trialOfferDays, defaultValue: '{{count}} days' }) })
                    : t('settings.pro.subtitle', 'Extended transcription & premium features')}
                tone="accent"
                onPress={onUpgrade}
            />
        </>
    );
};


// A theme switch mounts this screen anew (see AppNavigator): without this the
// person who tapped Dark near the bottom would land at the top of Settings.
let lastSettingsScroll: ScrollMemory | null = null;

type SettingsPage = NonNullable<NonNullable<RootStackParamList['Settings']>['page']>;

export const SettingsScreen = () => {
    useOnDeviceAIOnly(); // drawn again when the server's own models appear
    // Edge-to-edge: the last rows must scroll clear of the navigation bar.
    const insets = useSafeAreaInsets();
    const navigation = useNavigation<any>();
    const route = useRoute<any>();
    // The "Words to recognize" editor is the one field in the list: the window does not
    // shrink for the keyboard (edge to edge), so make room and scroll the editor into view.
    const form = useFormKeyboard();
    const scrollRef = form.scrollRef;
    const vocabularyEditorRef = useRef<View>(null);
    // Offset to come back to after a remount; cleared once reached, when the
    // person scrolls themselves, or after a moment (so a later content change
    // never yanks the view).
    const pendingRestoreRef = useRef<number | null>(offsetToRestore(lastSettingsScroll, route.key));
    useEffect(() => {
        if (pendingRestoreRef.current === null) return;
        const timer = setTimeout(() => { pendingRestoreRef.current = null; }, 1500);
        return () => clearTimeout(timer);
    }, []);
    // Settings is a short list of links; each opens this screen again with one group
    // (`page`), so the system back gesture works. "Set up AI on this device" links
    // straight to "Where AI works" with the models sheet open and an AI model chosen.
    const page: SettingsPage = route.params?.page ?? (route.params?.section === 'voice' ? 'ai' : 'main');
    const openPage = (next: SettingsPage) => navigation.push('Settings', { page: next });
    const aiSetupRef = useRef(route.params?.section === 'voice');
    const [modelPickerForAI, setModelPickerForAI] = useState(false);
    useEffect(() => {
        if (route.params?.section !== 'voice') return;
        // Consumed: a remount (e.g. a theme switch) must not open the sheet again.
        navigation.setParams({ section: undefined, page: 'ai' });
        if (!LOCAL_WHISPER_ENABLED) return;
        setTimeout(() => {
            if (!navigation.isFocused()) return;
            setModelPickerForAI(true);
            setShowModelPicker(true);
        }, 650);
    }, [navigation, route.params?.section]);
    const { t, i18n } = useTranslation();
    const [showAppLanguageModal, setShowAppLanguageModal] = useState(false);
    const { preference: themePreference, setPreference: setThemePreference } = useTheme();
    const { getAllNotes, createNote } = useNotesContext();
    const [digestEnabled, setDigestEnabled] = useState(false);
    const [transferBusy, setTransferBusy] = useState<'export' | 'vault' | 'import' | null>(null);
    const [daily, setDaily] = useState<DailyNudgeSettings | null>(null);
    useEffect(() => {
        void isWeeklyDigestEnabled().then(setDigestEnabled).catch(() => undefined);
        void getDailyNudgeSettings().then(setDaily).catch(() => undefined);
    }, []);

    const notificationsOff = () => {
        appAlert(t('dailyNudge.settingTitle', 'Daily reminder'), t('digest.permissionDenied', 'Allow notifications in Settings'), [
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
            { text: t('edit.tasks.openSettings', 'Open settings'), onPress: () => { void Linking.openSettings(); } },
        ]);
    };
    const reloadDaily = () => getDailyNudgeSettings().then(setDaily).catch(() => undefined);
    const turnDailyNudgeOn = async (time: ClockTime) => {
        const permission = await enableDailyNudge(time).catch(() => 'declined' as const);
        if (permission === 'denied') notificationsOff();
        await reloadDaily();
    };
    // On (or resumed after a pause): the time chosen before, otherwise 20:00. A tap on the row changes the time.
    const toggleDailyNudge = async (value: boolean) => {
        if (value) await turnDailyNudgeOn(daily?.time ?? NUDGE_EVENING);
        else {
            await disableDailyNudge().catch(() => undefined);
            await reloadDaily();
        }
    };
    const toggleDayRecap = async (value: boolean): Promise<boolean> => {
        const permission = await setDayRecapEnabled(value).catch(() => 'declined' as const);
        if (permission === 'denied') notificationsOff();
        await reloadDaily();
        return permission === 'granted';
    };
    // The summary is written by AI. Until there is one here the switch stays off, and
    // turning it on leads to the one step missing; the wish is kept, so the summary
    // starts by itself once the person has signed in or downloaded the AI.
    const recapOn = !!daily?.recapEnabled && daily.recapAvailable;
    const switchDayRecap = async (value: boolean) => {
        if (!value || !daily || daily.recapAvailable) {
            await toggleDayRecap(value);
            return;
        }
        if (offlineDownloading || !(await toggleDayRecap(true))) return;
        if (recapNeedsSignIn) {
            navigation.navigate('SignIn');
            return;
        }
        if (offlineOffKept && offlineStatus?.aiReady) {
            // Downloaded before and switched off: no second download.
            await handleToggleOffline(true);
            return;
        }
        setModelPickerForAI(true);
        setShowModelPicker(true);
    };
    const dailyActive = !!daily?.nudgeEnabled && !daily.nudgePaused;

    const toggleDigest = async (value: boolean) => {
        setDigestEnabled(value);
        const ok = await setWeeklyDigestEnabled(value).catch(() => false);
        if (ok === 'declined') {
            setDigestEnabled(false);
        } else if (!ok) {
            setDigestEnabled(false);
            appAlert(t('digest.settingTitle', 'Weekly summary'), t('digest.permissionDenied', 'Allow notifications in Settings'), [
                { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                { text: t('edit.tasks.openSettings', 'Open settings'), onPress: () => { void Linking.openSettings(); } },
            ]);
        }
    };

    /**
     * After an export: what it could not include (recordings and drawings that
     * could not be read on this device), so a ZIP kept as a backup is never
     * silently short.
     */
    const reportExportResult = (title: string, result: ExportResult, nothing: boolean) => {
        const notice = skippedRecordingsNotice(result.skippedAudio);
        const pictures = skippedRecordingsNotice(result.skippedPictures);
        const lines = [
            ...(nothing ? [t('data.exportNothing', 'There are no notes to export.')] : []),
            ...(notice ? [formatSkippedRecordings(notice, (key, fallback, values) => t(key, fallback, values) as string)] : []),
            ...(pictures ? [formatSkippedPictures(pictures, (key, fallback, values) => t(key, fallback, values) as string)] : []),
        ];
        if (lines.length > 0) appAlert(title, lines.join('\n\n'));
    };

    /** A failed export in words: a full disk says so (and how to get round it), not "could not be read". */
    const exportErrorMessage = (error: unknown): string => (isNoSpaceError(error)
        ? t('data.exportNoSpace', 'Not enough free space on this phone for the export. Free up some space, or export without recordings.')
        : getErrorMessage(error, t('data.exportFailed', 'Could not export the notes.')));

    const runExport = async (includeAudio = false) => {
        setTransferBusy('export');
        try {
            const result = await exportNotesAsZip(getAllNotes(), { includeAudio, userId: userId ?? user?.id ?? null });
            reportExportResult(t('data.exportTitle', 'Export notes'), result, result.exported === 0 && !result.audioFiles && !result.drawings);
        } catch (error) {
            appAlert(t('data.exportTitle', 'Export notes'), exportErrorMessage(error));
        } finally {
            setTransferBusy(null);
        }
    };

    // Before anything is shared: what goes into the ZIP, which notes are
    // left out and why (never a bare "no notes" while notes are listed).
    const handleExport = async () => {
        const notes = getAllNotes();
        // Recordings are opt-in: they make the ZIP much larger.
        setTransferBusy('export');
        const audio = await planNotesAudio(notes, userId ?? user?.id ?? null).catch(() => ({ files: 0, bytes: 0, missing: 0, noteIds: [] as string[] }));
        setTransferBusy(null);
        const plan = planNotesExport(notes, audio.noteIds);
        const choice = exportChoice(plan, audio.files);
        const skipped = exportSkippedLines(plan);
        if (choice.nothing) {
            showNothingToExport(choice.nothing, skipped);
            return;
        }
        const audioSize = formatApproxSize(audio.bytes);
        const lines = [
            ...(choice.plain && choice.withAudio ? [t('data.exportAudioAsk', 'Add the recordings too?')] : []),
            ...(plan.voiceOnly > 0
                ? [t('data.exportVoiceOnlyCount', 'Voice notes without text: {{count}}. Only their recordings can be exported.', { count: plan.voiceOnly })]
                : []),
            ...skipped,
        ];
        // Recordings that are not on this device are named after the export.
        const missingOnly = !choice.withAudio && audio.missing > 0;
        // Nothing to choose and nothing left out: no question.
        if (lines.length === 0) {
            void runExport(!choice.plain || missingOnly);
            return;
        }
        appAlert(t('data.exportTitle', 'Export notes'), lines.join('\n\n'), [
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
            ...(choice.withAudio
                ? [{ text: t('data.exportWithAudio', 'With recordings ({{size}})', { size: audioSize }), onPress: () => { void runExport(true); } }]
                : []),
            ...(choice.plain
                ? [{
                    text: choice.withAudio ? t('data.vaultWithoutAudio', 'Without recordings') : t('data.export', 'Export'),
                    onPress: () => { void runExport(missingOnly); },
                }]
                : []),
        ]);
    };

    /** Notes the export leaves out, and why. */
    const exportSkippedLines = (plan: ReturnType<typeof planNotesExport>): string[] => {
        const skipped: string[] = [];
        if (plan.skippedProtected > 0) {
            skipped.push(t('data.exportSkippedProtectedCount', 'Protected notes skipped: {{count}}. They never leave the device unencrypted.', { count: plan.skippedProtected }));
        }
        if (plan.skippedLocked > 0) {
            skipped.push(t('data.exportSkippedLockedCount', 'Notes not unlocked on this device skipped: {{count}}.', { count: plan.skippedLocked }));
        }
        if (plan.skippedNoContent > 0) {
            skipped.push(t('data.exportSkippedNoContentCount', 'Notes with no text, drawing or recording on this device skipped: {{count}}.', { count: plan.skippedNoContent }));
        }
        return skipped;
    };

    const showNothingToExport = (nothing: 'empty' | 'unreadable' | 'noContent', skipped: string[], title = t('data.exportTitle', 'Export notes')) => {
        const header = nothing === 'unreadable'
            ? t('data.exportNothingReadable', 'Nothing can be exported: every note is protected or not unlocked on this device.')
            : t('data.exportNothingWritable', 'Nothing can be exported yet.');
        appAlert(
            title,
            nothing === 'empty'
                ? t('data.exportNothing', 'There are no notes to export.')
                : [header, ...skipped].join('\n\n'),
        );
    };

    const runVaultExport = async (includeVersions: boolean, includeAudio: boolean) => {
        const title = t('data.vaultTitle', 'Export for Obsidian');
        setTransferBusy('vault');
        try {
            const result = await exportNotesAsVault(getAllNotes(), { includeAudio, includeVersions, userId: userId ?? user?.id ?? null, t });
            reportExportResult(title, result, result.exported === 0);
        } catch (error) {
            appAlert(title, exportErrorMessage(error));
        } finally {
            setTransferBusy(null);
        }
    };

    // "Export for Obsidian": one Markdown file per note with properties, in a
    // folder the user owns (the private answer to cloud "connect your AI to
    // your notes"). Asks about versions, then recordings, only when there are any.
    const handleVaultExport = async () => {
        const title = t('data.vaultTitle', 'Export for Obsidian');
        const notes = getAllNotes();
        setTransferBusy('vault');
        const audio = await planNotesAudio(notes, userId ?? user?.id ?? null).catch(() => ({ files: 0, bytes: 0, missing: 0, noteIds: [] as string[] }));
        setTransferBusy(null);
        const plan = planNotesExport(notes, audio.noteIds, true);
        const noteCount = vaultNoteCount(plan);
        const skipped = exportSkippedLines(plan);
        if (noteCount === 0) {
            showNothingToExport(exportChoice(plan, 0).nothing ?? 'empty', skipped, title);
            return;
        }
        const audioSize = formatApproxSize(audio.bytes);
        const askAudio = (includeVersions: boolean) => {
            if (audio.files === 0) {
                // Recordings that are not on this device are named after the export.
                void runVaultExport(includeVersions, audio.missing > 0);
                return;
            }
            appAlert(
                title,
                t('data.exportAudioAsk', 'Add the recordings too?'),
                [
                    { text: t('data.vaultWithoutAudio', 'Without recordings'), onPress: () => { void runVaultExport(includeVersions, false); } },
                    { text: t('data.exportWithAudio', 'With recordings ({{size}})', { size: audioSize }), onPress: () => { void runVaultExport(includeVersions, true); } },
                ],
            );
        };
        appAlert(
            title,
            [
                t('data.vaultIntro', 'A folder with a text file for each note. Unzip it and open the folder in Obsidian.'),
                ...skipped,
            ].join('\n\n'),
            [
                { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                ...(plan.withOtherVersions > 0
                    ? [{ text: t('data.vaultWithVersions', 'With AI versions'), onPress: () => askAudio(true) }]
                    : []),
                { text: t('data.export', 'Export'), onPress: () => askAudio(false) },
            ],
        );
    };

    const handleImport = async () => {
        setTransferBusy('import');
        try {
            const picked = await pickNotesToImport();
            if (!picked) return;
            const found = picked.notes;
            const importProblems = () => formatImportProblems(picked.problems, (key, fallback, values) => t(key, fallback, values) as string);
            if (found.length === 0) {
                const problems = importProblems();
                appAlert(t('data.importTitle', 'Import notes'), [
                    ...problems,
                    ...(problems.length === 0 ? [t('data.importNothing', 'No notes found in these files. Supported: .md, .txt, .zip and Google Keep (Takeout).')] : []),
                ].join('\n\n'));
                return;
            }
            let created = 0;
            for (const note of found) {
                try {
                    await createNote({ title: note.title, content: note.content });
                    created += 1;
                } catch (error) {
                    // Empty notes are rejected by createNote: nothing is lost with them. Any other failure is told.
                    if (!(error instanceof Error && error.message === 'Cannot create empty note')) picked.problems.notImported += 1;
                }
            }
            haptics.success();
            appAlert(t('data.importTitle', 'Import notes'), [t('data.importDone', 'Imported notes: {{count}}', { count: created }), ...importProblems()].join('\n\n'));
        } catch (error) {
            appAlert(t('data.importTitle', 'Import notes'), getErrorMessage(error, t('data.importFailed', 'Could not import the notes.')));
        } finally {
            setTransferBusy(null);
        }
    };
    const appLanguages = [
        { key: 'en', label: 'English' },
        { key: 'ru', label: 'Русский' },
        { key: 'es', label: 'Español' },
        { key: 'fr', label: 'Français' },
        { key: 'de', label: 'Deutsch' },
        { key: 'zh', label: '中文' },
        { key: 'ja', label: '日本語' },
        { key: 'pt', label: 'Português' },
        { key: 'ar', label: 'العربية' },
        { key: 'hi', label: 'हिन्दी' }
    ];

    const changeAppLanguage = async (lang: string) => {
        await switchAppLanguage(lang);
        await AsyncStorage.setItem('user_language', lang);
        setShowAppLanguageModal(false);
        // Arabic flips the whole layout; that takes one quick reload.
        await applyLayoutDirection(lang);
    };
    const { signOut, isAuthenticated, isGuest, user, userId, refreshProfile } = useAuth();
    const {
        isPro,
        subscriptionStatus,
        isLoading: subscriptionLoading,
        proTrial,
    } = useSubscription();
    const {
        status: encryptionStatus,
        mode: encryptionMode,
        syncEnabled,
        syncLocked,
        resetRecoveryPending,
        hasRemoteKeyBundle,
        recoveryCode,
        setSyncEnabledPreference,
        keepResetArchiveLocal,
        resumeStandardSyncAfterReset,
        enableE2EEWithRecoveryKey,
        autoEncrypting,
        autoEncryptionWaiting,
        keyBackup,
        turningOff,
        retryTurningOff,
        protectedNotesQuestion,
        resetEncryption,
    } = useEncryption();

    // The key is the notes: show it only after the phone's own unlock (fingerprint,
    // face or PIN) when one is set; without a screen lock, after a plain warning.
    const openRecoveryKey = useCallback(async () => {
        const show = () => setShowRecoveryCodeModal(true);
        const confirmWithoutLock = () => appAlert(
            t('settings.recovery.confirmTitle', 'Show recovery key?'),
            t('settings.recovery.confirmNoLock', 'This key gives full access to your notes. This phone has no screen lock, so anyone holding it can see the key. Make sure nobody is looking.'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('settings.recovery.confirmShow', 'Show key'), onPress: show },
            ],
        );
        let level: number | null = null;
        let LocalAuthentication: typeof import('expo-local-authentication') | null = null;
        try {
            LocalAuthentication = await import('expo-local-authentication');
            level = await LocalAuthentication.getEnrolledLevelAsync();
        } catch {
            level = null;
        }
        if (!LocalAuthentication || recoveryKeyGate(level) === 'confirm') {
            confirmWithoutLock();
            return;
        }
        const result = await LocalAuthentication.authenticateAsync({
            promptMessage: t('settings.recovery.authReason', 'Show your recovery key'),
            cancelLabel: t('common.cancel'),
            disableDeviceFallback: false,
        }).catch(() => null);
        const next = afterDeviceUnlock(result);
        if (next === 'show') show();
        else if (next === 'confirm') confirmWithoutLock();
    }, [t]);
    const [overlayKind, setOverlayKind] = useState<'unlock' | 'encrypt'>('unlock');

    // End-to-end encryption with a recovery key: the key is shown app-wide once ready.
    const handleEnableEncryption = useCallback(async () => {
        setOverlayKind('encrypt');
        setUnlockProgress(0);
        setShowUnlockingOverlay(true);
        try {
            await enableE2EEWithRecoveryKey((progress) => setUnlockProgress(progress));
        } catch (error: any) {
            appAlert(t('aux.enableSyncFailed', 'Could not enable encryption'), getErrorMessage(error, t('common.errorOccurred', 'An error occurred')));
        } finally {
            setShowUnlockingOverlay(false);
            setUnlockProgress(null);
            setOverlayKind('unlock');
        }
    }, [enableE2EEWithRecoveryKey, t]);

    // Turning encryption off was cut short: the row shows it and goes on with it.
    const [continuingTurnOff, setContinuingTurnOff] = useState(false);
    const handleContinueTurnOff = useCallback(async () => {
        if (protectedNotesQuestion) {
            askAboutProtectedNotes(t, protectedNotesQuestion, resetEncryption);
            return;
        }
        setContinuingTurnOff(true);
        try {
            await retryTurningOff();
        } catch (error) {
            // ProtectedNotesPrompt puts that question.
            if (error instanceof ProtectedNotesDecisionNeededError) return;
            appAlert(t('settings.sync.e2eeTitle', 'End-to-end encryption'), getErrorMessage(error, t('common.errorOccurred', 'An error occurred')));
        } finally {
            setContinuingTurnOff(false);
        }
    }, [protectedNotesQuestion, resetEncryption, retryTurningOff, t]);

    const [apiKey, setApiKeyState] = useState('');
    const [openAIBaseUrl, setOpenAIBaseUrlState] = useState(DEFAULT_OPENAI_BASE_URL);
    const [transcriptionLanguage, setTranscriptionLanguageState] = useState<TranscriptionLanguage>('auto');
    const [testingConnection, setTestingConnection] = useState(false);
    const [aiProvider, setAiProviderState] = useState<AIProvider>('vaulto_ai');
    const [preferencesReady, setPreferencesReady] = useState(false);
    const [showSignOutDialog, setShowSignOutDialog] = useState(false);
    const [showDeleteAccountModal, setShowDeleteAccountModal] = useState(false);
    const [showAccountDeletedModal, setShowAccountDeletedModal] = useState(false);
    const [showEnableSyncModal, setShowEnableSyncModal] = useState(false);
    const [showChangeSecretModal, setShowChangeSecretModal] = useState(false);
    const [showUnlockSyncModal, setShowUnlockSyncModal] = useState(false);
    const [showUnlockingOverlay, setShowUnlockingOverlay] = useState(false);
    const [unlockProgress, setUnlockProgress] = useState<number | null>(null);
    const [showRecoveryCodeModal, setShowRecoveryCodeModal] = useState(false);
    const [unlockErrorMessage, setUnlockErrorMessage] = useState<string | null>(null);
    const [showMinutesSheet, setShowMinutesSheet] = useState(false);

    const [showOpenAIKey, setShowOpenAIKey] = useState(false);
    // "Custom AI" opened without a saved key only reveals its form; the
    // provider switches once a connection test succeeds, so peeking at the
    // tab can no longer leave the app pointed at an unconfigured endpoint.
    const [customAIPending, setCustomAIPending] = useState(false);
    const [openAITestStatus, setOpenAITestStatus] = useState<{ type: 'idle' | 'success' | 'error'; message: string }>({
        type: 'idle',
        message: '',
    });
    const [showSecurityAuthModal, setShowSecurityAuthModal] = useState(false);
    const [showDisableSyncModal, setShowDisableSyncModal] = useState(false);
    const [showDisableEncryptionModal, setShowDisableEncryptionModal] = useState(false);
    // Every model's state (on the phone? fits this phone?), not only the selected one.
    const [showSecurityInfoModal, setShowSecurityInfoModal] = useState(false);
    const [currentPeriodUsage, setCurrentPeriodUsage] = useState<CurrentPeriodUsage | null>(null);
    const [onDeviceTranscription, setOnDeviceTranscriptionState] = useState(false);
    // "Cloud AI": on unless switched off here (services/cloudAIConsent).
    const [cloudAIEnabled, setCloudAIEnabledState] = useState(true);
    const [offlineStatus, setOfflineStatus] = useState<OfflineStatus | null>(null);
    const [offlinePlan, setOfflinePlan] = useState<OfflinePlan | null>(null);
    // Until the first read, a missing plan does not mean "no free space".
    const [offlineChecked, setOfflineChecked] = useState(false);
    // Non-null while offline mode downloads: bytes across both models.
    const [offlineProgress, setOfflineProgress] = useState<{ loaded: number; total: number } | null>(null);
    /** The models whose download stopped, for "Retry". */
    const [stoppedPlan, setStoppedPlan] = useState<OfflinePlan | null>(null);
    // Off keeps the downloaded models on the phone; they are just not used.
    const [localModelsEnabled, setLocalModelsEnabledState] = useState(true);
    const [showRemoveModelsConfirm, setShowRemoveModelsConfirm] = useState(false);
    const [showModelPicker, setShowModelPicker] = useState(false);
    // The models in use, by plain name ("Speech: Balanced · AI: Fast"), under
    // the Models row; model file names meant nothing (P3-9).
    const [modelSummary, setModelSummary] = useState('');
    const [modelTiers, setModelTiers] = useState<{ speech?: ModelTier; ai?: ModelTier }>({});
    const offlineStartingRef = useRef(false);

    const usingOpenAI = aiProvider === 'openai';
    const showCustomAIConfig = usingOpenAI || customAIPending;
    const usingLocalWhisper = LOCAL_MODELS_ENABLED && ((aiProvider as string) === 'local_whisper' || (aiProvider as string) === 'local');
    const guestSecondsLeft = user?.transcription_remaining_seconds;
    // On the device only (iOS without Vaulto's server models): an account is for sync.
    const trialInfoText = isOnDeviceAIOnly()
        ? t('auth.benefitSync', 'Sync across your devices with end-to-end encryption')
        : typeof guestSecondsLeft === 'number'
        ? (guestSecondsLeft > 0
            ? t('settings.ui.guestMinutesLeft', 'Free speech-to-text left: {{minutes}} min', { minutes: Math.max(1, Math.round(guestSecondsLeft / 60)) })
            : t('settings.ui.guestMinutesUsed', 'Minutes used up · sign in or turn on “Work without internet”'))
        : t('settings.ui.trialInfoAccount', 'Sign in for free minutes and sync');
    const hasConfiguredKey = encryptionMode === 'e2ee';
    const syncToggleDisabled = !isAuthenticated || isGuest;
    const isGuestOrAnonymous = !isAuthenticated || isGuest;
    const isSubscriptionActive = !!subscriptionStatus?.isActive && !proTrial.active;

    // Past the large title, the bar shows a small one and a hairline, as iOS does.
    const [titleScrolledAway, setTitleScrolledAway] = useState(false);
    // Clean up dictation works everywhere (no AI needed), so it is always a switch.
    const [dictationCleanup, setDictationCleanup] = useState(true);
    // "Words to recognize": the saved list, and the draft while the editor is open.
    const [speechVocabulary, setSpeechVocabularyState] = useState('');
    const [vocabularyDraft, setVocabularyDraft] = useState<string | null>(null);
    useEffect(() => {
        void getDictationCleanupEnabled().then(setDictationCleanup).catch(() => undefined);
    }, []);
    const toggleDictationCleanup = (value: boolean) => {
        haptics.selection();
        setDictationCleanup(value);
        void setDictationCleanupEnabled(value);
    };
    // Off: recordings go in word for word (the rules on the phone need no AI, so it is always a switch too).
    const [voiceCommands, setVoiceCommands] = useState(true);
    useEffect(() => {
        void getVoiceCommandsEnabled().then(setVoiceCommands).catch(() => undefined);
    }, []);
    const toggleVoiceCommands = (value: boolean) => {
        haptics.selection();
        setVoiceCommands(value);
        void setVoiceCommandsEnabled(value);
    };

    // Voice & AI card: the cloud works with no setup; one "Offline mode" switch
    // downloads the best speech and AI models this phone can run; "Only on this
    // phone" then keeps voice (and AI) on the device even online.
    const offlineDownloading = offlineProgress !== null;
    const offlineOn = (localModelsEnabled && !!offlineStatus?.speechReady) || offlineDownloading;
    // Switched off with the files still on the phone: switching on needs no download.
    const offlineOffKept = !offlineOn && !!offlineStatus?.speechReady;
    const offlineAIMissing = offlineOn && !!offlineStatus?.aiSupported && !offlineStatus?.aiReady
        && !!offlinePlan?.llmKey && offlinePlan.downloadBytes > 0;
    const privateMode = usingLocalWhisper || onDeviceTranscription;
    const onlyOnDevice = privateMode || !cloudAIEnabled;
    const tierName = (kind: 'speech' | 'ai', tier: ModelTier): string => (
        tier === 'fast' ? t('settings.models.fast', 'Fast')
            : tier === 'balanced' ? t('settings.models.balanced', 'Balanced')
                : kind === 'speech' ? t('settings.models.accurate', 'Most accurate') : t('settings.models.smartest', 'Smartest')
    );
    const modelSummaryText = [
        modelTiers.speech ? t('settings.models.summarySpeech', 'Speech: {{tier}}', { tier: tierName('speech', modelTiers.speech) }) : '',
        modelTiers.ai ? t('settings.models.summaryAI', 'AI: {{tier}}', { tier: tierName('ai', modelTiers.ai) }) : '',
    ].filter(Boolean).join(' · ');
    const privateVoiceOnly = !offlineStatus?.aiReady;
    // Chosen, but there is no speech model (the download stopped, or never started).
    const speechMissing = onlyOnDevice && offlineChecked && !!offlineStatus && !offlineStatus.speechReady && !offlineDownloading;
    // With the cloud, an account is what AI needs; otherwise it is the download.
    const recapNeedsSignIn = isGuestOrAnonymous && !isOnDeviceAIOnly() && !onlyOnDevice;
    const offlineDescription = offlineDownloading
        ? [
            t('settings.voice.downloading', 'Downloading · {{percent}}%', {
                percent: offlineProgress && offlineProgress.total > 0 ? Math.round((offlineProgress.loaded / offlineProgress.total) * 100) : 0,
            }),
            offlineProgress && offlineProgress.total > 0
                ? `${formatModelSize(offlineProgress.loaded, t)} / ${formatModelSize(offlineProgress.total, t)}`
                : '',
        ].filter(Boolean).join(' · ')
        : offlineOffKept
            ? t('settings.voice.offlineOffKept', 'Models downloaded')
        : offlineStatus?.speechReady
            ? (offlineAIMissing
                ? t('settings.voice.offlineAIMissing', 'Transcription ready · tap to add AI ({{size}})', {
                    size: formatModelSize(offlinePlan?.downloadBytes ?? 0, t),
                })
                : offlineStatus.aiReady
                    ? t('settings.voice.offlineReadyAll', 'Transcription and AI ready')
                    : t('settings.voice.offlineReadySpeech', 'Transcription ready'))
            // Not read yet: "no free space" (a missing plan) only once it is known.
            : !offlineChecked
                ? t('common.loading', 'Loading...')
            : offlinePlan
                ? t(offlinePlan.llmKey ? 'settings.voice.offlineHintAll' : 'settings.voice.offlineHintSpeech', offlinePlan.llmKey ? 'Speech and AI without internet · {{size}}' : 'Speech without internet · {{size}}', {
                    size: formatModelSize(offlinePlan.downloadBytes, t),
                })
                : t('settings.voice.offlineNoSpace', 'Not enough free space on this device');

    const openManageSubscription = useCallback(async () => {
        const fallbackUrl = Platform.OS === 'ios'
            ? 'https://apps.apple.com/account/subscriptions'
            : 'https://play.google.com/store/account/subscriptions';
        const targetUrl = subscriptionStatus?.managementURL || fallbackUrl;

        try {
            const supported = await Linking.canOpenURL(targetUrl);
            if (!supported) {
                appAlert(t("common.unavailable"), t("aux.unableOpenSubscription"));
                return;
            }
            await Linking.openURL(targetUrl);
        } catch (error) {
            console.error('Failed to open subscription management URL:', error);
            appAlert(t("common.unavailable"), t("aux.unableOpenSubscription"));
        }
    }, [subscriptionStatus?.managementURL]);

    // The only way to reach us from the app: a letter with the version and
    // platform filled in, nothing else. Without a mail app, the address itself.
    const openFeedback = useCallback(async () => {
        const subject = encodeURIComponent(`Vaulto ${appConfig.expo.version} feedback`);
        const body = encodeURIComponent(`\n\n---\nVaulto ${appConfig.expo.version} · ${Platform.OS} ${Platform.Version}`);
        try {
            await Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`);
        } catch {
            appAlert(t('settings.ui.feedback', 'Feedback & support'), SUPPORT_EMAIL);
        }
    }, [t]);

    const openRate = useCallback(async () => {
        if (!(await openStoreReviewPage())) {
            appAlert(t('common.unavailable'), t('settings.ui.rateUnavailable', 'Could not open the store.'));
        }
    }, [t]);

    const handleToggleSync = useCallback(async (enabled: boolean) => {
        if (syncToggleDisabled) {
            setShowSecurityAuthModal(true);
            return;
        }

        if (enabled) {
            try {
                await setSyncEnabledPreference(true);
                if (encryptionStatus === 'locked') {
                    setShowUnlockSyncModal(true);
                    return;
                }
                setTimeout(() => {
                    void syncService.syncNow('manual');
                }, 0);
            } catch (error: any) {
                appAlert(t("common.failed"), getErrorMessage(error, t("aux.unableEnableSync")));
            }
            return;
        }

        setShowDisableSyncModal(true);
    }, [encryptionStatus, setSyncEnabledPreference, syncToggleDisabled, t]);

    const confirmKeepResetArchiveLocal = useCallback(() => {
        appAlert(
            t('settings.resetRecovery.keepTitle', 'Keep notes only on this device?'),
            t('settings.resetRecovery.keepDescription', 'The recovered notes will remain local and cloud sync will stay off.'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('settings.resetRecovery.keepLocal', 'Keep local'),
                    onPress: () => {
                        void keepResetArchiveLocal().catch((error: any) => {
                            appAlert(t('common.failed', 'Failed'), getErrorMessage(error, t('aux.somethingWentWrong', 'Something went wrong')));
                        });
                    },
                },
            ],
        );
    }, [keepResetArchiveLocal, t]);

    const confirmStandardResetRecovery = useCallback(() => {
        appAlert(
            t('settings.resetRecovery.standardTitle', 'Sync without E2EE?'),
            t('settings.resetRecovery.standardDescription', 'Your recovered notes will be uploaded using standard sync. Vaulto can technically process their contents.'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('settings.resetRecovery.standardAction', 'Use standard sync'),
                    style: 'destructive',
                    onPress: () => {
                        void resumeStandardSyncAfterReset().catch((error: any) => {
                            appAlert(t('common.failed', 'Failed'), getErrorMessage(error, t('aux.somethingWentWrong', 'Something went wrong')));
                        });
                    },
                },
            ],
        );
    }, [resumeStandardSyncAfterReset, t]);



    const refreshOffline = useCallback(async () => {
        // A download started before Settings was (re)opened: follow it.
        const inFlight = getOfflineDownloadProgress();
        if (inFlight) {
            setOfflineProgress(inFlight);
            void attachOfflineDownload((loaded, total) => setOfflineProgress({ loaded, total }))
                ?.catch(() => undefined)
                .finally(() => { void endOfflineProgress(); });
        }
        try {
            const [status, plan, choices, enabled] = await Promise.all([getOfflineStatus(), planOfflineModels(), getModelChoices(), getLocalModelsEnabled()]);
            setLocalModelsEnabledState(enabled);
            setOfflineStatus(status);
            setOfflinePlan(plan);
            setModelSummary([...choices.speech, ...choices.ai].filter((c) => c.current).map((c) => c.name).join(' · '));
            setModelTiers({
                speech: choices.speech.find((c) => c.current)?.tier,
                ai: choices.ai.find((c) => c.current)?.tier,
            });
        } catch (error) {
            console.warn('Failed to read offline mode state', error);
        } finally {
            setOfflineChecked(true);
            // The AI may have just arrived: the summary of the day can be written now.
            void getDailyNudgeSettings().then(setDaily).catch(() => undefined);
        }
    }, []);

    /** A download ended: what is on the phone is read first, so a finished one is never shown as "no model". */
    const endOfflineProgress = useCallback(async () => {
        await refreshOffline();
        setOfflineProgress(getOfflineDownloadProgress());
    }, [refreshOffline]);

    // On focus: another page of Settings may have changed them.
    useFocusEffect(
        useCallback(() => {
            void loadPreferences();
            void getOnDeviceTranscription().then(setOnDeviceTranscriptionState);
            void getCloudAIEnabled().then(setCloudAIEnabledState);
        }, [])
    );

    const toggleCloudAI = useCallback(async (enabled: boolean) => {
        setCloudAIEnabledState(enabled);
        try {
            setCloudAIEnabledState(await setCloudAIEnabled(enabled));
        } catch {
            setCloudAIEnabledState(!enabled);
        }
    }, []);

    useFocusEffect(
        useCallback(() => {
            void refreshOffline();
        }, [refreshOffline])
    );

    const refreshCurrentPeriodUsage = useCallback(async () => {
        if (!isAuthenticated || isGuest) {
            setCurrentPeriodUsage(null);
            return;
        }

        try {
            const usage = await subscriptionApi.getCurrentPeriodUsage();
            setCurrentPeriodUsage(usage);
        } catch (error: any) {
            console.warn('[SettingsScreen] Failed to load current period usage', error?.message ?? error);
        }
    }, [isAuthenticated, isGuest]);

    useFocusEffect(
        useCallback(() => {
            if (!isAuthenticated || isGuest) {
                return;
            }
            console.log('[SettingsScreen] Refreshing profile data...');
            void refreshProfile();
        }, [isAuthenticated, isGuest, refreshProfile])
    );

    useFocusEffect(
        useCallback(() => {
            void refreshCurrentPeriodUsage();
        }, [refreshCurrentPeriodUsage])
    );

    const loadPreferences = async () => {
        try {
            const [storedOpenAIKey, storedBaseUrl, provider, legacySelfHostedApiKey, savedLanguage, savedVocabulary] = await Promise.all([
                getOpenAIApiKey(),
                getOpenAIBaseUrl(),
                getAIProvider(),
                getLegacySelfHostedApiKey(),
                getTranscriptionLanguage(),
                getSpeechVocabulary(),
            ]);
            setSpeechVocabularyState(savedVocabulary);

            if (storedBaseUrl) {
                setOpenAIBaseUrlState(normalizeOpenAIBaseUrl(storedBaseUrl));
            }

            if (storedOpenAIKey) {
                setApiKeyState(storedOpenAIKey);
            } else if (legacySelfHostedApiKey) {
                // Best-effort migration from legacy self-hosted token to OpenAI-compatible token.
                setApiKeyState(legacySelfHostedApiKey);
                void setOpenAIApiKey(legacySelfHostedApiKey);
            }

            // A phone-only setup without its speech model stays as chosen: "Where AI
            // works" says the model is missing and offers both ways (speechMissing).
            setAiProviderState(provider || 'vaulto_ai');
            setTranscriptionLanguageState(savedLanguage);
        } catch (error) {
            console.error('Failed to load settings', error);
        } finally {
            setPreferencesReady(true);
        }
    };

    const updateProvider = async (provider: AIProvider) => {
        setAiProviderState(provider);
        try {
            await setAIProvider(provider);
        } catch (e) {
            console.error('Failed to persist AI provider', e);
        }
    };

    const openMinutesSheet = useCallback(() => {
        if (!isAuthenticated || isGuest || !isPro) return;
        setShowMinutesSheet(true);
    }, [isAuthenticated, isGuest, isPro]);

    const closeMinutesSheet = useCallback(() => {
        setShowMinutesSheet(false);
    }, []);

    const updateTranscriptionLanguage = useCallback(async (language: TranscriptionLanguage) => {
        setTranscriptionLanguageState(language);
        await setTranscriptionLanguage(language);
    }, []);

    /** Saves the draft as a clean list ("Vaulto, Анна Ковальчук") and closes the editor. */
    const commitVocabularyDraft = useCallback(() => {
        if (vocabularyDraft === null) return;
        const cleaned = formatVocabulary(normalizeVocabulary(vocabularyDraft));
        setVocabularyDraft(null);
        setSpeechVocabularyState(cleaned);
        void setSpeechVocabulary(cleaned);
    }, [vocabularyDraft]);

    useEffect(() => {
        if (!preferencesReady) return;
        const timeout = setTimeout(() => {
            setOpenAIApiKey(apiKey.trim());
        }, 400);

        return () => clearTimeout(timeout);
    }, [apiKey, preferencesReady]);

    useEffect(() => {
        if (!preferencesReady) return;
        const timeout = setTimeout(() => {
            setOpenAIBaseUrl(normalizeOpenAIBaseUrl(openAIBaseUrl));
        }, 400);

        return () => clearTimeout(timeout);
    }, [openAIBaseUrl, preferencesReady]);

    const handleTestConnection = async () => {
        if (!showCustomAIConfig) {
            setOpenAITestStatus({ type: 'error', message: t("aux.selectOpenAICompatible") });
            return;
        }

        if (!apiKey) {
            setOpenAITestStatus({ type: 'error', message: t("aux.enterApiKey") });
            return;
        }

        setTestingConnection(true);
        setOpenAITestStatus({ type: 'idle', message: '' });
        const normalizedBaseUrl = normalizeOpenAIBaseUrl(openAIBaseUrl);
        await Promise.all([
            setOpenAIApiKey(apiKey.trim()),
            setOpenAIBaseUrl(normalizedBaseUrl),
        ]);
        const isConnected = await testOpenAIConnection({ baseUrl: normalizedBaseUrl, apiKey: apiKey.trim() });
        setTestingConnection(false);

        if (isConnected) {
            setOpenAITestStatus({ type: 'success', message: t("aux.connectionWorking") });
            if (!usingOpenAI) {
                setCustomAIPending(false);
                await updateProvider('openai');
            }
        } else {
            setOpenAITestStatus({ type: 'error', message: t("aux.connectionFailed") });
        }
    };

    // Turns offline mode on (or completes it): the best models for this phone,
    // confirmed once with their total size, downloaded as one progress bar.
    const handleEnableOffline = useCallback(async () => {
        if (offlineStartingRef.current || offlineProgress !== null) return;
        offlineStartingRef.current = true;
        try {
            const fullPlan = await planOfflineModels();
            if (!fullPlan) {
                showNoSpaceForModels(t);
                return;
            }
            let plan: OfflinePlan | null = fullPlan;
            if (fullPlan.downloadBytes > 0) {
                // Transcription alone is a fraction of the full download: offer it too.
                const speechOnly = fullPlan.llmKey ? await planSpeechOnly(fullPlan).catch(() => null) : null;
                plan = await confirmModelDownload(t, fullPlan, offersSpeechOnly(fullPlan, speechOnly) ? speechOnly : null);
                if (!plan) return;
            }
            setOfflineProgress({ loaded: 0, total: plan.downloadBytes });
            offlineStartingRef.current = false;
            try {
                await downloadOfflineModels(plan, (loaded, total) => setOfflineProgress({ loaded, total }));
                haptics.success();
                // "Only on this phone" was on with speech only: AI joins it now.
                const after = await getOfflineStatus().catch(() => null);
                if (after?.aiReady && onDeviceTranscription && !usingLocalWhisper) {
                    await updateProvider('local');
                }
            } catch (error: any) {
                showModelDownloadError(t, error);
            } finally {
                await endOfflineProgress();
            }
        } finally {
            offlineStartingRef.current = false;
        }
    }, [offlineProgress, endOfflineProgress, onDeviceTranscription, usingLocalWhisper, t]);

    const handleToggleOffline = useCallback(async (on: boolean) => {
        if (on) {
            if (offlineStatus?.speechReady) {
                // The models are still on the phone: no download, no questions.
                setLocalModelsEnabledState(true);
                await setLocalModelsEnabled(true);
                haptics.success();
                await refreshOffline();
                return;
            }
            await handleEnableOffline();
            return;
        }
        if (offlineProgress !== null) {
            await cancelOfflineDownload();
            return;
        }
        // Off means "do not use them": everything goes back to the cloud and the
        // files stay, so there is nothing to ask about.
        setLocalModelsEnabledState(false);
        await setLocalModelsEnabled(false);
        setOnDeviceTranscriptionState(false);
        await setOnDeviceTranscription(false);
        if (usingLocalWhisper) {
            await updateProvider('vaulto_ai');
        }
        await refreshOffline();
    }, [handleEnableOffline, offlineProgress, offlineStatus?.speechReady, usingLocalWhisper, refreshOffline]);

    // Only from the Models sheet while local models are off: frees the space.
    const handleRemoveModels = useCallback(async () => {
        setShowRemoveModelsConfirm(false);
        try {
            await removeOfflineModels();
        } catch (error: any) {
            appAlert(t('alerts.deleteFailed', 'Could not delete'), getErrorMessage(error, t('alerts.whisperDeleteFailed', 'Could not remove the speech model.')));
        }
        await refreshOffline();
    }, [refreshOffline, t]);

    const handleTogglePrivateMode = useCallback(async (on: boolean) => {
        setOnDeviceTranscriptionState(on);
        setStoppedPlan(null);
        const provider = await applyPrivateMode(on);
        if (provider) setAiProviderState(provider);
    }, []);

    // "Where AI works" is one choice. "Only on this device" means it for speech and
    // text alike, so the cloud goes off too; without the models it offers them at once.
    // Closing that offer without a download takes the choice back: with the cloud off
    // and no model on the phone, recordings would stay without text. Only then, and only
    // for someone who came from the cloud and recorded nothing meanwhile: once a download
    // has started, or a recording waits for the phone, nothing but a tap brings the cloud back.
    // Held here: the recordings that waited for their text before the choice.
    const revertToCloudRef = useRef<ReadonlySet<string> | null>(null);
    const waitingRecordings = async (): Promise<ReadonlySet<string>> =>
        new Set((await getPendingTranscriptions(userId ?? '').catch(() => [])).map((item) => item.recordingId));
    const chooseWhereAIWorks = async (onDevice: boolean) => {
        // An earlier version kept only voice here: the same choice turns the cloud off too.
        if (onDevice ? !cloudAIEnabled : !onlyOnDevice) return;
        haptics.selection();
        if (!onDevice) {
            if (privateMode) await handleTogglePrivateMode(false);
            await toggleCloudAI(true);
            return;
        }
        const waitingBefore = privateMode ? null : await waitingRecordings();
        if (offlineOffKept) await handleToggleOffline(true);
        await toggleCloudAI(false);
        await handleTogglePrivateMode(true);
        const status = offlineStatus ?? await getOfflineStatus().catch(() => null);
        if (!status?.speechReady && !offlineDownloading) {
            revertToCloudRef.current = waitingBefore;
            setShowModelPicker(true);
        }
    };
    const useCloudAgain = async () => {
        revertToCloudRef.current = null;
        await handleTogglePrivateMode(false);
        await toggleCloudAI(true);
    };
    const takeChoiceBack = async (waitingBefore: ReadonlySet<string>) => {
        revertToCloudRef.current = null;
        for (const id of await waitingRecordings()) if (!waitingBefore.has(id)) return;
        await useCloudAgain();
    };

    // After "set up AI on this device": a guest has no cloud AI, so the downloaded
    // model is only used with "Only on this device" on. Offer that switch once.
    const modelApplyingRef = useRef(false);
    const offerOnDeviceAIForGuest = useCallback(async () => {
        if (!aiSetupRef.current) return;
        if (isAuthenticated && !isGuest) {
            aiSetupRef.current = false;
            return;
        }
        const status = await getOfflineStatus().catch(() => null);
        if (!status?.aiReady) return;
        aiSetupRef.current = false;
        if (await getOnDeviceTranscription()) return;
        appAlert(
            t('settings.models.aiReadyTitle', 'AI on this device is ready'),
            t('settings.models.aiReadyGuest', 'Without an account, AI runs on this device. Turn on “{{option}}” to use it: voice and AI then stay on the device.', {
                option: t('settings.voice.private', 'Only on this device'),
            }),
            [
                { text: t('common.notNow', 'Not now'), style: 'cancel' },
                {
                    text: t('settings.models.turnOn', 'Turn on'),
                    // Same as the switch, but the AI model is known to be there now
                    // (the switch's own copy of the status may predate the download).
                    onPress: () => {
                        void (async () => {
                            setOnDeviceTranscriptionState(true);
                            await setOnDeviceTranscription(true);
                            await updateProvider('local');
                        })();
                    },
                },
            ],
        );
    }, [isAuthenticated, isGuest, t]);

    // The user's own pick from the Models sheet: same download path as offline mode.
    const handleApplyModels = useCallback(async (plan: OfflinePlan) => {
        modelApplyingRef.current = false;
        // Cancelled or failed, the choice stays: the page says so and offers both ways.
        revertToCloudRef.current = null;
        if (offlineProgress !== null) return;
        setOfflineProgress({ loaded: 0, total: plan.downloadBytes });
        try {
            await downloadOfflineModels(plan, (loaded, total) => setOfflineProgress({ loaded, total }));
            haptics.success();
            setStoppedPlan(null);
            const after = await getOfflineStatus().catch(() => null);
            if (after?.aiReady && onDeviceTranscription && !usingLocalWhisper) {
                await updateProvider('local');
            }
            await offerOnDeviceAIForGuest();
        } catch (error: any) {
            setStoppedPlan(plan);
            showModelDownloadError(t, error);
        } finally {
            await endOfflineProgress();
        }
    }, [offlineProgress, onDeviceTranscription, usingLocalWhisper, endOfflineProgress, offerOnDeviceAIForGuest, t]);

    /** Under "Only on this device" without a speech model: the same models again, or the choice of them. */
    const downloadMissingSpeech = async () => {
        haptics.selection();
        const plan = stoppedPlan ? await planModelSwitch(stoppedPlan.whisperKey, stoppedPlan.llmKey).catch(() => null) : null;
        if (!plan) {
            setShowModelPicker(true);
            return;
        }
        if (await isOnMobileData() && !(await confirmModelDownload(t, plan))) return;
        await handleApplyModels(plan);
    };

    const [unsyncedCount, setUnsyncedCount] = useState(0);

    const checkSyncStatus = useCallback(async () => {
        if (!isAuthenticated || !user) return;
        if (!syncEnabled || syncLocked) {
            setUnsyncedCount(0);
            return;
        }
        try {
            const status = await import('../services/SyncService').then(m =>
                m.syncService.getSyncStatus(userId ?? user.id)
            );
            // Recordings the server refused for their size exist only here:
            // deleting this device's data on sign-out loses them too.
            setUnsyncedCount(status.unsyncedCount + (status.audioKeptLocalCount ?? 0));
        } catch (error) {
            console.error('[Settings] Failed to check sync status', error);
        }
    }, [isAuthenticated, user, userId, syncEnabled, syncLocked]);

    const SYNC_STATUS_INTERVAL_MS = 60000;
    const lastSyncCheckAt = useRef(0);
    useFocusEffect(
        useCallback(() => {
            const now = Date.now();
            if (now - lastSyncCheckAt.current < SYNC_STATUS_INTERVAL_MS) {
                return;
            }
            lastSyncCheckAt.current = now;
            checkSyncStatus();
        }, [checkSyncStatus])
    );

    const handleSignOut = async () => {
        try {
            const { getSignOutDataAtRiskCount } = await import('../services/DatabaseService');
            setUnsyncedCount(await getSignOutDataAtRiskCount(userId ?? user?.id ?? ''));
            setShowSignOutDialog(true);
        } catch (error) {
            appAlert(t('common.error', 'Error'), getErrorMessage(error));
        }
    };

    // Throws on failure so DeleteAccountModal can show the error and stay open.
    const handleDeleteAccount = async (keepLocalNotes: boolean) => {
        // Stop background sync so it cannot upload into the account being deleted.
        syncService.setSyncEnabled(false);
        try {
            await authApi.deleteAccount();
            // The account and its notes are gone: so is the key's platform backup.
            if (userId) {
                const { removeKeyBackup } = await import('../services/keyBackup');
                await removeKeyBackup(userId);
            }
        } catch (error) {
            syncService.setSyncEnabled(syncEnabled);
            console.error('[Settings] Account deletion failed', getErrorMessage(error));
            throw error;
        }
        try {
            await Purchases.logOut();
        } catch (error) {
            // Already anonymous in RevenueCat, or the SDK is not configured.
            console.warn('[Settings] RevenueCat logOut after account deletion failed', error);
        }
        setShowDeleteAccountModal(false);
        await signOut({ keepLocalNotes, wipeLocal: !keepLocalNotes });
        setShowAccountDeletedModal(true);
    };

    const subscriptionTotalSeconds = currentPeriodUsage?.limits.transcription_subscription_max_seconds
        ?? user?.transcription_subscription_max_seconds
        ?? 0;
    const subscriptionUsedSeconds = currentPeriodUsage?.limits.transcription_subscription_used_seconds
        ?? user?.transcription_subscription_used_seconds
        ?? 0;
    const subscriptionRemainingSeconds = currentPeriodUsage?.limits.transcription_subscription_remaining_seconds
        ?? user?.transcription_subscription_remaining_seconds
        ?? Math.max(0, subscriptionTotalSeconds - subscriptionUsedSeconds);
    const trialUsedSeconds = currentPeriodUsage?.limits.transcription_trial_used_seconds
        ?? user?.transcription_trial_used_seconds
        ?? 0;
    const trialRemainingSeconds = currentPeriodUsage?.limits.transcription_trial_remaining_seconds
        ?? user?.transcription_trial_remaining_seconds
        ?? Math.max(0, (user?.transcription_trial_total_seconds ?? 0) - trialUsedSeconds);
    const progress = subscriptionTotalSeconds > 0
        ? Math.min(1, subscriptionUsedSeconds / subscriptionTotalSeconds)
        : 0;
    const isExpired = subscriptionRemainingSeconds <= 0;
    const isLowBalance = subscriptionRemainingSeconds > 0 && subscriptionRemainingSeconds <= 120;
    const formatTimeMMSS = (seconds: number) => {
        const mins = Math.floor(seconds / 60);
        const secs = Math.floor(seconds % 60);
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    };
    const getProgressColor = () => {
        if (isExpired) return colors.error;
        if (isLowBalance) return colors.warning;
        return colors.primary;
    };
    const refillAtLabel = formatSubscriptionDate(
        currentPeriodUsage?.subscription_next_refill_at
        ?? user?.subscription_next_refill_at
        ?? null
    );
    const refillInDays = getDaysUntilDate(
        currentPeriodUsage?.subscription_next_refill_at
        ?? user?.subscription_next_refill_at
        ?? null
    );

    const currentAppLanguage = appLanguages.find(l => l.key === i18n.language)?.label || 'English';
    const showAccountActions = isAuthenticated && !isGuest;

    const subscriptionRows = (
        <SubscriptionRows
            isAuthenticated={isAuthenticated}
            isGuest={isGuest}
            isPro={isPro}
            isLoading={subscriptionLoading}
            onUpgrade={() => navigation.navigate('Paywall')}
            onOpenMinutesSheet={openMinutesSheet}
            canManageSubscription={isSubscriptionActive}
            onManageSubscription={openManageSubscription}
            onProTrial={proTrial.active}
            trialOfferDays={proTrial.available ? proTrial.days : null}
        />
    );
    const pageTitle: Record<SettingsPage, string> = {
        main: t('settings.ui.settingsHeader', 'Settings'),
        account: t('settings.ui.account', 'Account'),
        voice: t('settings.voice.title', 'Voice & AI'),
        ai: t('settings.pages.ai', 'Where AI works'),
        sync: t('settings.ui.cloudSync', 'Cloud Sync'),
        reminders: t('settings.pages.reminders', 'Reminders and summaries'),
        transfer: t('settings.pages.transfer', 'Import and export'),
        advanced: t('settings.pages.advanced', 'More settings'),
    };
    const vaultLocked = hasConfiguredKey && encryptionStatus === 'locked';
    // What needs the person on the sync page shows on its link too.
    const syncNeedsAttention = resetRecoveryPending || vaultLocked || turningOff
        || (hasConfiguredKey && !!recoveryCode && !keyBackup?.cloud);
    const syncSummary = resetRecoveryPending
        ? t('settings.resetRecovery.title', 'Encrypted vault was reset')
        : vaultLocked
            ? t('settings.ui.vaultLocked', 'Vault is locked')
            : !syncEnabled
                ? t('settings.sync.off', 'This device only')
                : hasConfiguredKey
                    ? t('settings.sync.onE2ee', 'End-to-end encrypted')
                    : t('settings.sync.onPlain', 'On all your devices');

    return (
        <ScreenContainer>
            <View style={[styles.topBar, titleScrolledAway && styles.topBarScrolled]}>
                <TouchableOpacity
                    style={styles.backButton}
                    onPress={() => navigation.goBack()}
                    activeOpacity={0.6}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t("a11y.back", "Back")}
                >
                    <MaterialIcons name="arrow-back" size={24} color={colors.text} style={rtlFlip} />
                </TouchableOpacity>
                {titleScrolledAway && (
                    <Text style={styles.topBarTitle} numberOfLines={1} accessible={false}>
                        {pageTitle[page]}
                    </Text>
                )}
            </View>
            <KeyboardAvoidingView behavior={form.keyboardBehavior} style={styles.keyboardArea}>
            <ScrollView
                ref={scrollRef}
                // Modals opened from these rows (language search, disable encryption)
                // are still children of this ScrollView for the touch responder: with
                // the default "never" it captured the first tap in their lists to
                // hide the keyboard, so picking a language took two taps.
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={[styles.scrollContent, { paddingBottom: spacing.xxl + insets.bottom }]}
                showsVerticalScrollIndicator={false}
                scrollEventThrottle={32}
                onContentSizeChange={() => {
                    const y = pendingRestoreRef.current;
                    if (y !== null) scrollRef.current?.scrollTo({ y, animated: false });
                }}
                onScrollBeginDrag={() => { pendingRestoreRef.current = null; }}
                onScroll={(event) => {
                    const y = event.nativeEvent.contentOffset.y;
                    const pending = pendingRestoreRef.current;
                    if (pending !== null && restoreReached(pending, y)) pendingRestoreRef.current = null;
                    // While restoring, the content may still be too short for the
                    // target: keep the remembered offset until it is reached.
                    if (pendingRestoreRef.current === null) lastSettingsScroll = rememberScroll(route.key, y);
                    const away = y > 44;
                    if (away !== titleScrolledAway) setTitleScrolledAway(away);
                }}
            >
                <Text style={styles.title} maxFontSizeMultiplier={TITLE_MAX_SCALE} accessibilityRole="header">{pageTitle[page]}</Text>

                {/* Account */}
                {page === 'main' && <Section>
                    {isAuthenticated && user ? (
                        <>
                            <TouchableOpacity
                                style={styles.accountRow}
                                onPress={() => openPage('account')}
                                disabled={!showAccountActions}
                                activeOpacity={0.6}
                                accessibilityRole={showAccountActions ? 'button' : undefined}
                            >
                                <View style={styles.userAvatar}>
                                    <Text style={styles.userAvatarText}>
                                        {(user.full_name || user.email || 'U').charAt(0).toUpperCase()}
                                    </Text>
                                </View>
                                <View style={styles.userInfoText}>
                                    <View style={styles.userNameRow}>
                                        <Text style={styles.userName} numberOfLines={1}>
                                            {user.full_name || user.email || t('settings.account.signIn', 'Signed in')}
                                        </Text>
                                        {isPro && <Text style={styles.proMark}>{t('common.pro')}</Text>}
                                    </View>
                                    {!!user.full_name && !!user.email && (
                                        <Text style={styles.userEmail} numberOfLines={1} ellipsizeMode="middle">{user.email}</Text>
                                    )}
                                </View>
                                {showAccountActions && <MaterialIcons name="chevron-right" size={20} color={colors.textTertiary} style={rtlFlip} />}
                            </TouchableOpacity>
                            {(!isPro || proTrial.active) && (
                                <UsageCard
                                    user={user}
                                    aiProvider={aiProvider}
                                    isGuest={isGuest}
                                    isPro={isPro}
                                    trialDaysLeft={proTrial.active ? proTrial.daysLeft : null}
                                    embedded
                                />
                            )}
                        </>
                    ) : (
                        <View style={styles.signInBlock}>
                            <Button
                                title={t("settings.ui.signInBtn", "Sign In / Create Account")}
                                onPress={() => navigation.navigate('SignIn')}
                                style={styles.signInButton}
                            />
                            {!!trialInfoText && <Text style={styles.trialInfoText}>{trialInfoText}</Text>}
                        </View>
                    )}

                    {/* Someone who pays manages it on the account page. */}
                    {(!isPro || proTrial.active) && subscriptionRows}
                </Section>}

                {page === 'main' && (
                    <Section>
                        {/* Guests have nothing to sync yet; the account card above offers sign-in. */}
                        {!isGuestOrAnonymous && (
                            <>
                                <Row
                                    title={pageTitle.sync}
                                    detail={syncSummary}
                                    attention={syncNeedsAttention}
                                    onPress={() => openPage('sync')}
                                />
                                <Divider />
                            </>
                        )}
                        <Row title={pageTitle.reminders} onPress={() => openPage('reminders')} />
                        <Divider />
                        <Row title={t('trash.title', 'Trash')} onPress={() => navigation.navigate('Trash')} />
                    </Section>
                )}

                {page === 'voice' && (
                <Section>
                    <Row
                        title={t('settings.voice.commands', 'Voice commands')}
                        detail={t('settings.voice.commandsDesc', 'Say “make a checklist” or “rename it…”')}
                        onPress={() => toggleVoiceCommands(!voiceCommands)}
                        accessory={(
                            <Toggle
                                value={voiceCommands}
                                onChange={toggleVoiceCommands}
                                label={t('settings.voice.commands', 'Voice commands')}
                            />
                        )}
                    />
                    <Divider />
                    <Row
                        title={t('settings.voice.cleanup', 'Clean up dictation')}
                        detail={t('settings.voice.cleanupDesc', 'Drops “um”, “like” and slips; spoken lists become checklists')}
                        onPress={() => toggleDictationCleanup(!dictationCleanup)}
                        accessory={(
                            <Toggle
                                value={dictationCleanup}
                                onChange={toggleDictationCleanup}
                                label={t('settings.voice.cleanup', 'Clean up dictation')}
                            />
                        )}
                    />
                    <Divider />
                    <SearchableLanguageSelector
                        value={transcriptionLanguage}
                        onChange={(lang) => { void updateTranscriptionLanguage(lang); }}
                        renderTrigger={(open, label) => (
                            <Row title={t('localModels.language', 'Speech language')} value={label} onPress={open} />
                        )}
                    />
                    <Divider />
                    <Row
                        title={t('settings.voice.vocabulary', 'Words to recognize')}
                        detail={speechVocabulary || t('settings.voice.vocabularyDesc', 'Names and terms to spell right')}
                        detailLines={2}
                        onPress={vocabularyDraft === null ? () => setVocabularyDraft(speechVocabulary) : commitVocabularyDraft}
                    />
                    {vocabularyDraft !== null && (() => {
                        const check = checkVocabulary(vocabularyDraft);
                        const over = check.dropped.length > 0;
                        return (
                        <View ref={vocabularyEditorRef} collapsable={false} style={styles.vocabularyEditor}>
                            <TextInput
                                value={vocabularyDraft}
                                onChangeText={setVocabularyDraft}
                                onFocus={() => form.onFieldFocus(vocabularyEditorRef)}
                                onBlur={commitVocabularyDraft}
                                placeholder={t('settings.voice.vocabularyPlaceholder', 'Vaulto, Kubernetes, Anna Kowalski')}
                                placeholderTextColor={colors.textSecondary}
                                accessibilityLabel={t('settings.voice.vocabulary', 'Words to recognize')}
                                multiline
                                autoFocus
                                autoCorrect={false}
                                maxLength={VOCABULARY_MAX_CHARS + 100}
                                style={[styles.openAIInput, styles.vocabularyInput]}
                            />
                            <View style={styles.vocabularyFooter}>
                                <Text style={styles.vocabularyHint}>
                                    {t('settings.voice.vocabularyHint', 'Separate with commas. Speech recognition will expect these spellings.')}
                                </Text>
                                <Text
                                    style={[styles.vocabularyCounter, over && styles.vocabularyOver]}
                                    numberOfLines={1}
                                    accessibilityLabel={`${check.length} / ${VOCABULARY_MAX_CHARS}`}
                                >
                                    {`${check.length}/${VOCABULARY_MAX_CHARS}`}
                                </Text>
                            </View>
                            {over && (
                                <Text style={[styles.vocabularyHint, styles.vocabularyOver]} accessibilityLiveRegion="polite">
                                    {t('settings.voice.vocabularyDropped', 'Won’t fit and won’t be saved: {{words}}', { words: check.dropped.join(', ') })}
                                </Text>
                            )}
                            <TouchableOpacity onPress={commitVocabularyDraft} hitSlop={12} accessibilityRole="button" style={styles.vocabularyDone}>
                                <Text style={styles.voiceProgressCancel}>{t('common.done', 'Done')}</Text>
                            </TouchableOpacity>
                        </View>
                        );
                    })()}
                    <Divider />
                    <Row title={pageTitle.ai} onPress={() => openPage('ai')} />
                </Section>
                )}

                {/* Where AI works: one choice, and the models on this device. */}
                {page === 'ai' && (
                <>
                {!isOnDeviceAIOnly() && LOCAL_WHISPER_ENABLED && (
                    <Section>
                        <Row
                            title={t('cloudAI.toggle', 'Cloud AI')}
                            // Your own OpenAI-compatible server: nothing goes to Vaulto for AI.
                            detail={usingOpenAI
                                ? t('cloudAI.onDescCustom', 'Recordings and note text are processed on your own server')
                                : t('cloudAI.onDesc', 'Vaulto AI processes recordings, note text and the drawings you ask about in the cloud. Details are in the Privacy Policy')}
                            selected={!onlyOnDevice}
                            onPress={() => { void chooseWhereAIWorks(false); }}
                        />
                        <Divider />
                        <Row
                            title={t('settings.voice.private', 'Only on this device')}
                            // Switched on in an earlier version without the AI model: only voice stays here.
                            detail={onDeviceTranscription && !usingLocalWhisper && privateVoiceOnly && cloudAIEnabled
                                ? t('settings.voice.privateVoiceDesc', 'Only voice stays on this device. AI sends text to the cloud. Tap to keep AI here too')
                                : t('settings.voice.privateDesc', 'Transcription and AI never use the cloud')}
                            selected={onlyOnDevice}
                            onPress={() => { void chooseWhereAIWorks(true); }}
                        />
                        {speechMissing && (
                            <View style={styles.speechMissing} accessibilityLiveRegion="polite">
                                <Text style={styles.rowDetail}>
                                    {!offlinePlan
                                        ? t('phoneSwitch.stoppedNoSpace', 'Not enough free space for the download. Recordings stay on this phone and wait for their text.')
                                        : stoppedPlan
                                            ? t('phoneSwitch.stopped', 'The download stopped. Recordings stay on this phone and wait for their text.')
                                            : t('phoneSwitch.noModel', 'There is no speech model on this phone yet. Recordings stay here and wait for their text.')}
                                </Text>
                                <View style={styles.speechMissingActions}>
                                    <TouchableOpacity onPress={() => { void downloadMissingSpeech(); }} style={styles.speechMissingAction} accessibilityRole="button">
                                        <Text style={styles.speechMissingActionText}>
                                            {stoppedPlan ? t('recordingStatus.retry', 'Retry') : t('localAI.download', 'Download')}
                                        </Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity onPress={() => { void chooseWhereAIWorks(false); }} style={styles.speechMissingAction} accessibilityRole="button">
                                        <Text style={styles.speechMissingActionText}>{t('phoneSwitch.useCloud', 'Use the cloud')}</Text>
                                    </TouchableOpacity>
                                </View>
                            </View>
                        )}
                    </Section>
                )}
                <Section>
                    {LOCAL_WHISPER_ENABLED && (
                        <>
                            {/* Otherwise "Models" is enough: what is downloaded is used without internet. */}
                            {(isOnDeviceAIOnly() || offlineDownloading || offlineOffKept) && (
                                <>
                            <Row
                                title={isOnDeviceAIOnly() ? 'Vaulto AI' : t("settings.voice.offlineMode", "Work without internet")}
                                detail={isOnDeviceAIOnly()
                                    ? `${offlineDescription}\n${t('vaultoAI.onDevice', 'Runs on this device. Nothing is sent to other AI services.')}`
                                    : offlineDescription}
                                detailLines={isOnDeviceAIOnly() ? 4 : undefined}
                                // The whole row toggles, like every other switch row; with speech
                                // ready but AI missing, a tap adds the AI model instead.
                                // While downloading, the Cancel below is the only way to stop it.
                                // On the device only it is one row: it opens the models.
                                onPress={offlineDownloading
                                    ? undefined
                                    : isOnDeviceAIOnly()
                                    ? () => setShowModelPicker(true)
                                    : offlineAIMissing
                                    ? () => { void handleEnableOffline(); }
                                    : !offlineOn && !offlineOffKept && !offlinePlan
                                        ? undefined
                                        : () => { void handleToggleOffline(!offlineOn); }}
                                accessory={isOnDeviceAIOnly() ? undefined : (
                                    <Toggle
                                        value={offlineOn}
                                        onChange={(value) => { void handleToggleOffline(value); }}
                                        disabled={!offlineOn && !offlineOffKept && !offlinePlan}
                                        label={t("settings.voice.offlineMode", "Work without internet")}
                                    />
                                )}
                            />

                            {offlineDownloading && (
                                <View style={styles.voiceProgress}>
                                    <View style={styles.voiceProgressTrack}>
                                        <View style={[styles.voiceProgressFill, {
                                            width: `${offlineProgress && offlineProgress.total > 0 ? Math.round((offlineProgress.loaded / offlineProgress.total) * 100) : 0}%`,
                                        }]} />
                                    </View>
                                    <TouchableOpacity onPress={() => { void cancelOfflineDownload(); }} hitSlop={12} accessibilityRole="button">
                                        <Text style={styles.voiceProgressCancel}>{t("common.cancel", "Cancel")}</Text>
                                    </TouchableOpacity>
                                </View>
                            )}
                                    {!offlineDownloading && !isOnDeviceAIOnly() && <Divider />}
                                </>
                            )}
                            {/* Before the first download too: picking speech only (or a smaller
                                model) must be possible before anything is downloaded. */}
                            {!offlineDownloading && !isOnDeviceAIOnly() && (
                                <>
                                    <Row
                                        title={t('settings.models.title', 'AI on this device')}
                                        detail={modelSummaryText || (offlineChecked && !offlineStatus?.speechReady
                                            ? t('settings.voice.offlineMode', 'Work without internet')
                                            : null)}
                                        onPress={() => setShowModelPicker(true)}
                                    />
                                </>
                            )}
                        </>
                    )}
                            {/* Setup for Custom AI (OpenAI & Compatible) */}
                            {CUSTOM_AI_ENABLED && showCustomAIConfig && (
                                <View style={styles.openAIConfigCard}>
                                    {/* Header */}
                                    <View style={styles.openAIConfigHeader}>
                                        <View style={[styles.iconContainer, { backgroundColor: colors.primary + '15' }]}>
                                            <MaterialIcons name="dns" size={20} color={colors.primary} />
                                        </View>
                                        <View style={{ flex: 1 }}>
                                            <Text style={styles.openAIConfigTitle}>{t("settings.ui.customAIConfig", "Custom AI Configuration")}</Text>
                                            <Text style={styles.openAIConfigSubtitle}>{t("settings.ui.customAIConfigDesc", "Compatible API (your own server)")}</Text>
                                        </View>
                                    </View>

                                    {/* Base URL */}
                                    <View style={styles.openAIInputGroup}>
                                        <Text style={styles.openAILabel}>{t("settings.ui.baseUrl", "Base URL")}</Text>
                                        <TextInput
                                            value={openAIBaseUrl}
                                            onChangeText={setOpenAIBaseUrlState}
                                            placeholder="https://api.openai.com/v1"
                                            autoCapitalize="none"
                                            style={styles.openAIInput}
                                            placeholderTextColor={colors.textSecondary}
                                        />
                                    </View>

                                    {/* API Key */}
                                    <View style={styles.openAIInputGroup}>
                                        <Text style={styles.openAILabel}>{t("settings.ui.apiKey", "API Key")}</Text>
                                        <View style={styles.openAISecretRow}>
                                            <TextInput
                                                value={apiKey}
                                                onChangeText={setApiKeyState}
                                                placeholder="sk-..."
                                                autoCapitalize="none"
                                                secureTextEntry={!showOpenAIKey}
                                                style={[styles.openAIInput, styles.openAIInputWithButton]}
                                                placeholderTextColor={colors.textSecondary}
                                            />
                                            <TouchableOpacity
                                                style={styles.openAIEyeButton}
                                                onPress={() => setShowOpenAIKey(!showOpenAIKey)}
                                                accessibilityRole="button"
                                                accessibilityLabel={showOpenAIKey
                                                    ? t("a11y.hideApiKey", "Hide API key")
                                                    : t("a11y.showApiKey", "Show API key")}
                                            >
                                                <MaterialIcons
                                                    name={showOpenAIKey ? 'visibility' : 'visibility-off'}
                                                    size={18}
                                                    color={colors.textSecondary}
                                                />
                                            </TouchableOpacity>
                                        </View>
                                    </View>

                                    {/* Status message */}
                                    {openAITestStatus.message && (
                                        <View style={styles.openAIStatusRow}>
                                            <MaterialIcons
                                                name={openAITestStatus.type === 'success' ? 'check-circle' : 'error'}
                                                size={14}
                                                color={openAITestStatus.type === 'success' ? colors.accentGreen : colors.error}
                                            />
                                            <Text style={[
                                                styles.openAIStatusText,
                                                openAITestStatus.type === 'success' ? styles.statusTextSuccess : styles.statusTextError
                                            ]}>
                                                {openAITestStatus.message}
                                            </Text>
                                        </View>
                                    )}

                                    {customAIPending && !usingOpenAI && (
                                        <Text style={styles.openAIConfigSubtitle}>
                                            {t("settings.ui.customAIPendingHint", "Vaulto AI stays active until the connection test succeeds.")}
                                        </Text>
                                    )}

                                    {/* Test button */}
                                    <TouchableOpacity
                                        style={styles.openAITestButton}
                                        onPress={handleTestConnection}
                                        disabled={testingConnection}
                                    >
                                        {testingConnection ? (
                                            <ActivityIndicator size="small" color={colors.onPrimary} />
                                        ) : (
                                            <>
                                                <MaterialIcons name="wifi-tethering" size={16} color={colors.onPrimary} />
                                                <Text style={styles.openAITestButtonText}>{t("settings.ui.testConnection", "Test Connection")}</Text>
                                            </>
                                        )}
                                    </TouchableOpacity>
                                </View>
                            )}

                </Section>
                <Section>
                    {/* "Does my recording leave the phone?" answered from the settings above. */}
                    <ProcessingSummaryCard
                        signedIn={!isGuestOrAnonymous}
                        // A locked vault does not sync, but the notes already on the
                        // server are there, encrypted: the card says both, as Sync does.
                        syncEnabled={syncEnabled && !(hasConfiguredKey && encryptionStatus === 'locked')}
                        e2ee={hasConfiguredKey}
                        vaultLocked={hasConfiguredKey && encryptionStatus === 'locked'}
                        refreshKey={[
                            aiProvider,
                            onDeviceTranscription,
                            cloudAIEnabled,
                            localModelsEnabled,
                            offlineStatus?.speechReady,
                            offlineStatus?.aiReady,
                            modelSummary,
                        ].join('|')}
                    />
                </Section>
                </>
                )}

                {/* Cloud Sync */}
                {page === 'sync' && !isGuestOrAnonymous && (
                    <Section
                        label={t('settings.sync.title', 'Sync')}
                        labelAccessory={(
                            <TouchableOpacity
                                onPress={() => setShowSecurityInfoModal(true)}
                                hitSlop={12}
                                accessibilityRole="button"
                                accessibilityLabel={t("a11y.helpSync", "About cloud sync")}
                            >
                                <MaterialIcons name="help-outline" size={16} color={colors.textTertiary} />
                            </TouchableOpacity>
                        )}
                        footer={hasConfiguredKey && encryptionStatus !== 'locked' && !isGuestOrAnonymous ? (
                            <TouchableOpacity
                                style={styles.footerLink}
                                onPress={() => setShowDisableEncryptionModal(true)}
                                accessibilityRole="button"
                            >
                                <Text style={styles.footerLinkText}>{t('settings.sync.turnOffE2ee', 'Turn off end-to-end encryption')}</Text>
                            </TouchableOpacity>
                        ) : undefined}
                    >
                        {resetRecoveryPending && (
                            <>
                                <View style={styles.noticeBlock}>
                                    <Text style={styles.noticeTitle}>
                                        {t('settings.resetRecovery.title', 'Encrypted vault was reset')}
                                    </Text>
                                    <Text style={styles.rowDetail}>
                                        {t('settings.resetRecovery.description', 'Notes retained on this device are isolated locally. Sync is paused so they cannot be uploaded without your choice.')}
                                    </Text>
                                    <View style={styles.noticeActions}>
                                        <TouchableOpacity style={styles.pillButtonPrimary} onPress={() => setShowEnableSyncModal(true)}>
                                            <Text style={styles.pillButtonPrimaryText}>
                                                {t('settings.resetRecovery.enableE2EE', 'Restore with E2EE')}
                                            </Text>
                                        </TouchableOpacity>
                                        <TouchableOpacity style={styles.pillButton} onPress={confirmKeepResetArchiveLocal}>
                                            <Text style={styles.pillButtonText}>
                                                {t('settings.resetRecovery.keepLocal', 'Keep local')}
                                            </Text>
                                        </TouchableOpacity>
                                        <TouchableOpacity style={styles.pillButton} onPress={confirmStandardResetRecovery}>
                                            <Text style={[styles.pillButtonText, { color: colors.warning }]}>
                                                {t('settings.resetRecovery.standardAction', 'Use standard sync')}
                                            </Text>
                                        </TouchableOpacity>
                                    </View>
                                </View>
                                <Divider />
                            </>
                        )}

                        {/* A guest has no vault: encryption controls left by a previous account do not apply. */}
                        {(!hasConfiguredKey || isGuestOrAnonymous) ? (
                            <>
                                <Row
                                    title={t('settings.sync.title', 'Sync')}
                                    detail={syncEnabled
                                        ? t('settings.sync.onPlain', 'On all your devices')
                                        : t('settings.sync.off', 'This device only')}
                                    onPress={() => { void handleToggleSync(!syncEnabled); }}
                                    disabled={showUnlockingOverlay || resetRecoveryPending}
                                    accessory={(
                                        <Toggle
                                            value={syncEnabled}
                                            onChange={(value) => { void handleToggleSync(value); }}
                                            disabled={showUnlockingOverlay || resetRecoveryPending}
                                            label={t('settings.sync.title', 'Sync')}
                                        />
                                    )}
                                />
                                <Divider />
                                <Row
                                    title={t('settings.sync.e2eeTitle', 'End-to-end encryption')}
                                    detail={turningOff
                                        ? protectedNotesQuestion
                                            ? t('settings.sync.e2eeTurnOffAsks', 'Turning it off waits for your answer about protected notes')
                                            : t('settings.sync.e2eeTurningOff', 'Still turning off. Keep the app open and online')
                                        : autoEncrypting
                                        ? t('settings.sync.e2eeTurningOn', 'Turning on…')
                                        : autoEncryptionWaiting
                                            ? t('settings.sync.e2eeWaiting', 'Sync waits until encryption is on. Trying again…')
                                            : t('settings.sync.e2eeOffDesc', 'No one but you can read your notes')}
                                    detailLines={turningOff ? 2 : undefined}
                                    disabled={turningOff ? continuingTurnOff : autoEncrypting}
                                    onPress={() => {
                                        if (turningOff) {
                                            void handleContinueTurnOff();
                                            return;
                                        }
                                        if (isGuestOrAnonymous) {
                                            setShowSecurityAuthModal(true);
                                            return;
                                        }
                                        void handleEnableEncryption();
                                    }}
                                    accessory={(turningOff ? continuingTurnOff : autoEncrypting)
                                        ? <ActivityIndicator size="small" color={colors.textSecondary} />
                                        : <Text style={styles.rowAction}>{turningOff
                                            ? t('settings.sync.continueTurnOff', 'Continue')
                                            : t('settings.sync.turnOn', 'Turn on')}</Text>}
                                />
                            </>
                        ) : encryptionStatus === 'locked' ? (
                            <Row
                                title={t("settings.ui.vaultLocked", "Vault is locked")}
                                detail={hasRemoteKeyBundle ? t("settings.ui.unlockToRestore", "Encrypted notes on server") : null}
                                onPress={() => {
                                    if (isGuestOrAnonymous) {
                                        setShowSecurityAuthModal(true);
                                        return;
                                    }
                                    setShowUnlockSyncModal(true);
                                }}
                                accessory={<Text style={styles.rowAction}>{t("settings.ui.unlock", "Unlock")}</Text>}
                            />
                        ) : (
                            <>
                                <Row
                                    title={t('settings.sync.title', 'Sync')}
                                    detail={encryptionStatus === 'loading'
                                        ? t('settings.ui.checking', 'Checking…')
                                        : syncEnabled
                                            ? t('settings.sync.onE2ee', 'End-to-end encrypted')
                                            : t('settings.sync.off', 'This device only')}
                                    onPress={encryptionStatus === 'loading' || syncToggleDisabled
                                        ? undefined
                                        : () => { void handleToggleSync(!syncEnabled); }}
                                    disabled={showUnlockingOverlay}
                                    accessory={encryptionStatus === 'loading'
                                        ? <ActivityIndicator size="small" color={colors.textSecondary} />
                                        : syncToggleDisabled ? null : (
                                            <Toggle
                                                value={syncEnabled}
                                                onChange={(value) => { void handleToggleSync(value); }}
                                                disabled={showUnlockingOverlay}
                                                label={t('settings.sync.title', 'Sync')}
                                            />
                                        )}
                                />
                                {!!recoveryCode && (
                                    <>
                                        <Divider />
                                        <Row
                                            title={t('settings.recovery.keyTitle', 'Recovery key')}
                                            // A requested system backup is not a confirmed one: keep asking for a copy.
                                            detail={keyBackup?.cloud
                                                ? (Platform.OS === 'ios'
                                                    ? t('settings.sync.keyRequestedIcloud', 'iCloud copy requested · keep your own too')
                                                    : t('settings.sync.keyRequestedGoogle', 'Google copy requested · keep your own too'))
                                                : t('settings.sync.keyOnlyHere', 'Save a copy so you never lose your notes')}
                                            attention={!keyBackup?.cloud}
                                            onPress={() => { void openRecoveryKey(); }}
                                        />
                                    </>
                                )}
                            </>
                        )}
                    </Section>
                )}

                {page === 'reminders' && <Section>
                    <Row
                        title={t('digest.settingTitle', 'Weekly summary')}
                        detail={t('digest.settingDesc', 'Sunday evenings')}
                        onPress={() => { void toggleDigest(!digestEnabled); }}
                        accessory={(
                            <Toggle
                                value={digestEnabled}
                                onChange={(value) => { void toggleDigest(value); }}
                                label={t('digest.settingTitle', 'Weekly summary')}
                            />
                        )}
                    />
                    <Divider />
                    <Row
                        title={t('dailyNudge.settingTitle', 'Daily reminder')}
                        detail={daily?.nudgePaused
                            ? t('dailyNudge.settingPaused', 'Paused: 3 reminders in a row went unopened')
                            : dailyActive && daily?.time
                                ? t('dailyNudge.settingDesc', 'Every day at {{time}} · tap to change', { time: formatClockTime(daily.time) })
                                : t('dailyNudge.settingOff', 'A nudge to say what’s on your mind')}
                        onPress={() => {
                            if (dailyActive) pickDailyNudgeTime((time) => { void turnDailyNudgeOn(time); });
                            else void toggleDailyNudge(true);
                        }}
                        accessory={(
                            <Toggle
                                value={dailyActive}
                                onChange={(value) => { void toggleDailyNudge(value); }}
                                label={t('dailyNudge.settingTitle', 'Daily reminder')}
                            />
                        )}
                    />
                    {/* Not on a device that can never write it. */}
                    {!(daily && !daily.recapAvailable && !recapNeedsSignIn && !offlineDownloading && offlineChecked && !offlineStatus?.aiReady
                        && (!offlineStatus?.aiSupported || (!!offlinePlan && !offlinePlan.llmKey))) && (
                        <>
                            <Divider />
                            <Row
                                title={t('dayRecap.settingTitle', 'Summary of the day')}
                                detail={!daily || daily.recapAvailable
                                    ? t('dayRecap.settingDesc', 'In the evening, only on days with notes')
                                    : recapNeedsSignIn
                                        ? t('dayRecap.settingNeedsSignIn', 'Written by AI · sign in for free')
                                        : offlineDownloading
                                            ? offlineDescription
                                            : offlinePlan?.llmKey && offlinePlan.downloadBytes
                                                ? t('dayRecap.settingNeedsDownload', 'Written by AI on this device · download {{size}}', {
                                                    size: formatModelSize(offlinePlan.downloadBytes, t),
                                                })
                                                : offlineChecked && !offlinePlan
                                                    ? t('settings.voice.offlineNoSpace', 'Not enough free space on this device')
                                                    : t('dayRecap.settingDesc', 'In the evening, only on days with notes')}
                                onPress={() => { void switchDayRecap(!recapOn); }}
                                accessory={(
                                    <Toggle
                                        value={recapOn}
                                        onChange={(value) => { void switchDayRecap(value); }}
                                        label={t('dayRecap.settingTitle', 'Summary of the day')}
                                    />
                                )}
                            />
                        </>
                    )}
                </Section>}

                {page === 'transfer' && <Section>
                    <Row
                        title={t('data.exportTitle', 'Export notes')}
                        detail={t('data.exportDesc', 'All notes in one file, to keep or to send')}
                        onPress={handleExport}
                        disabled={transferBusy !== null}
                        accessory={transferBusy === 'export' ? <ActivityIndicator size="small" color={colors.textSecondary} /> : undefined}
                    />
                    <Divider />
                    <Row
                        title={t('data.vaultTitle', 'Export for Obsidian')}
                        detail={t('data.vaultDesc', 'A folder with a text file for each note')}
                        onPress={() => { void handleVaultExport(); }}
                        disabled={transferBusy !== null}
                        accessory={transferBusy === 'vault' ? <ActivityIndicator size="small" color={colors.textSecondary} /> : undefined}
                    />
                    <Divider />
                    <Row
                        title={t('data.importTitle', 'Import notes')}
                        detail={t('data.importDesc', 'Text files (.txt, .md), .zip or Google Keep')}
                        onPress={() => { void handleImport(); }}
                        disabled={transferBusy !== null}
                        accessory={transferBusy === 'import' ? <ActivityIndicator size="small" color={colors.textSecondary} /> : undefined}
                    />
                </Section>}

                {/* Only what most people touch; everything else is one tap away. */}
                {page === 'main' && <Section>
                    <View style={styles.themeRow}>
                        <Text style={styles.rowTitle}>{t('settings.theme.title', 'Theme')}</Text>
                        <View style={styles.themeSegments} accessibilityRole="radiogroup" accessibilityLabel={t('settings.theme.title', 'Theme')}>
                            {([
                                { key: 'system', label: t('settings.theme.system', 'System') },
                                { key: 'light', label: t('settings.theme.light', 'Light') },
                                { key: 'dark', label: t('settings.theme.dark', 'Dark') },
                            ] as const).map((option) => {
                                const selected = themePreference === option.key;
                                return (
                                    <TouchableOpacity
                                        key={option.key}
                                        style={[styles.themeSegment, selected && styles.themeSegmentActive]}
                                        onPress={() => {
                                            if (!selected) {
                                                haptics.selection();
                                                setThemePreference(option.key);
                                            }
                                        }}
                                        activeOpacity={0.7}
                                        accessibilityRole="radio"
                                        accessibilityState={{ selected, checked: selected }}
                                        accessibilityLabel={option.label}
                                    >
                                        <Text
                                            style={[styles.themeSegmentText, selected && styles.themeSegmentTextActive]}
                                            numberOfLines={1}
                                            adjustsFontSizeToFit
                                            minimumFontScale={0.8}
                                        >
                                            {option.label}
                                        </Text>
                                    </TouchableOpacity>
                                );
                            })}
                        </View>
                    </View>
                    <Divider />
                    <Row
                        title={t('settings.ui.feedback', 'Feedback & support')}
                        detail={SUPPORT_EMAIL}
                        onPress={() => { void openFeedback(); }}
                        external
                    />
                    <Divider />
                    <Row title={pageTitle.advanced} onPress={() => openPage('advanced')} />
                </Section>}

                {page === 'advanced' && <Section>
                    <Row title={pageTitle.voice} onPress={() => openPage('voice')} />
                    <Divider />
                    <Row
                        title={t('settings.languageSelection', 'App Language')}
                        value={currentAppLanguage}
                        onPress={() => setShowAppLanguageModal(true)}
                    />
                    <Divider />
                    {Platform.OS === 'android' && (
                        <>
                            <Row
                                title={t('widgets.title', 'Home-screen widgets')}
                                detail={t('widgets.settingDetail', 'Describe any widget in words')}
                                onPress={() => navigation.navigate('Widgets')}
                            />
                            <Divider />
                        </>
                    )}
                    <Row title={pageTitle.transfer} onPress={() => openPage('transfer')} />
                    <Divider />
                    <Row
                        title={t('settings.ui.rate', 'Rate Vaulto')}
                        onPress={() => { void openRate(); }}
                        external
                    />
                </Section>}

                {page === 'account' && isPro && <Section><View style={styles.firstRows}>{subscriptionRows}</View></Section>}
                {page === 'account' && showAccountActions && (
                    <Section>
                        <Row title={t("settings.account.signOut", "Sign Out")} onPress={handleSignOut} accessory={null} />
                        <Divider />
                        <Row
                            title={t("settings.ui.deleteAccount", "Delete Account")}
                            tone="danger"
                            onPress={() => setShowDeleteAccountModal(true)}
                        />
                    </Section>
                )}

                {page === 'main' && <View style={styles.about}>
                    <TouchableOpacity onPress={() => Linking.openURL('https://vaultonote.com')} hitSlop={8}>
                        <Text style={styles.versionText}>
                            {t('settings.ui.vaultoVersion', 'Vaulto v{{version}}', { version: appConfig.expo.version })}
                        </Text>
                    </TouchableOpacity>
                    {/* Wraps: the two links do not fit on one line in every language. Spacing
                        instead of a "·" separator, which could be left hanging at a line end. */}
                    <View style={styles.legalLinks}>
                        <TouchableOpacity onPress={() => Linking.openURL('https://vaultonote.com/privacy')} hitSlop={8}>
                            <Text style={styles.legalLink}>{t("settings.ui.privacy", "Privacy Policy")}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity onPress={() => Linking.openURL('https://vaultonote.com/terms')} hitSlop={8}>
                            <Text style={styles.legalLink}>{t('settings.ui.termsOfService', 'Terms of Service')}</Text>
                        </TouchableOpacity>
                    </View>
                </View>}
            </ScrollView>
            </KeyboardAvoidingView>

            <Modal
                visible={showMinutesSheet}
                transparent
                animationType="slide"
                onRequestClose={closeMinutesSheet}
            >
                <Pressable style={styles.sheetBackdrop} onPress={closeMinutesSheet}>
                    <Pressable style={styles.minutesSheet} onPress={() => { }}>
                        <View style={styles.sheetHandle} />
                        <View style={styles.minutesSheetHeader}>
                            <View>
                                <Text style={styles.minutesSheetTitle}>{t('settings.ui.remainingMinutes', 'Remaining Minutes')}</Text>
                                <Text style={styles.minutesSheetSubtitle}>
                                    {refillInDays === null
                                        ? 'Monthly Pro balance'
                                        : refillInDays === 0
                                            ? 'Refreshes today'
                                            : `Refreshes in ${refillInDays} day${refillInDays === 1 ? '' : 's'}`}
                                </Text>
                            </View>
                            <TouchableOpacity onPress={closeMinutesSheet} style={styles.sheetCloseButton} activeOpacity={0.8}>
                                <MaterialIcons name="close" size={20} color={colors.textSecondary} />
                            </TouchableOpacity>
                        </View>
                        <View style={styles.minutesUsageCard}>
                            <View style={styles.minutesUsageHeaderRow}>
                                <View style={styles.minutesUsageTitleRow}>
                                    <View style={[styles.minutesUsageIconContainer, { backgroundColor: getProgressColor() + '15' }]}>
                                        <MaterialIcons
                                            name={isExpired ? "schedule" : "hourglass-bottom"}
                                            size={20}
                                            color={getProgressColor()}
                                        />
                                    </View>
                                    <View style={{ flex: 1 }}>
                                        <Text style={styles.minutesUsageTitle}>{t('settings.ui.transcriptionBalance', 'Transcription Balance')}</Text>
                                        <Text style={styles.minutesUsageSubtitle}>{t('settings.ui.monthlyProMinutes', 'Monthly Pro minutes')}</Text>
                                    </View>
                                </View>
                                <View style={styles.minutesUsageProBadge}>
                                    <Image
                                        source={require('../../assets/icon.png')}
                                        style={{
                                            width: 10,
                                            height: 10,
                                            tintColor: '#FFFFFF',
                                            opacity: 1,
                                        }}
                                        resizeMode="contain"
                                    />
                                    <Text style={styles.minutesUsageProBadgeText}>PRO</Text>
                                </View>
                            </View>

                            <View style={styles.minutesProgressTrack}>
                                <View
                                    style={[
                                        styles.minutesProgressFill,
                                        { width: `${progress * 100}%`, backgroundColor: getProgressColor() },
                                    ]}
                                />
                            </View>

                            <View style={styles.minutesUsageStatsRow}>
                                <Text style={styles.minutesUsageStatsLabel}>{t('settings.ui.used', 'Used')}</Text>
                                <Text style={styles.minutesUsageStatsValue}>
                                    {`\u2066${formatTimeMMSS(subscriptionUsedSeconds)} / ${formatTimeMMSS(subscriptionTotalSeconds)}\u2069`}
                                </Text>
                            </View>

                            <View style={styles.minutesReserveRow}>
                                <Text style={styles.minutesReserveLabel}>{t('settings.ui.trialReserve', 'Trial reserve')}</Text>
                                <Text style={styles.minutesReserveValue}>
                                    {formatTimeMMSS(trialRemainingSeconds)}
                                </Text>
                            </View>

                            {isExpired && (
                                <View style={styles.minutesWarningBox}>
                                    <MaterialIcons name="info-outline" size={18} color={colors.error} />
                                    <Text style={styles.minutesWarningText}>
                                        {t('settings.ui.minutesWarningText', 'You\'ve used all monthly minutes. Trial reserve will be used next.')}
                                    </Text>
                                </View>
                            )}

                            {isLowBalance && !isExpired && (
                                <View style={styles.minutesWarningBoxLow}>
                                    <MaterialIcons name="warning-amber" size={18} color={colors.warning} />
                                    <Text style={styles.minutesWarningTextLow}>
                                        {t('settings.ui.minutesWarningTextLow', 'Running low on monthly transcription minutes')}
                                    </Text>
                                </View>
                            )}

                            {refillAtLabel && (
                                <Text style={styles.minutesRefillText}>{t('settings.ui.nextRefill', 'Next refill:')} {refillAtLabel}</Text>
                            )}
                        </View>
                    </Pressable>
                </Pressable>
            </Modal>

            <SignInRequiredModal
                visible={showSecurityAuthModal}
                title={t('voice.signInRequired', 'Sign in required')}
                message={t('settings.ui.securityAuthMessage', 'Sync and encryption are available after you create an account.')}
                onClose={() => setShowSecurityAuthModal(false)}
                onSignIn={() => {
                    setShowSecurityAuthModal(false);
                    navigation.navigate('SignIn');
                }}
            />

            <ModelPickerSheet
                visible={showModelPicker}
                privateMode={privateMode}
                privateVoiceOnly={privateVoiceOnly}
                preferAI={modelPickerForAI}
                onClose={() => {
                    setShowModelPicker(false);
                    setModelPickerForAI(false);
                    // "Done" with the AI model already on the phone: the switch may still be off.
                    // The sheet calls onApply right after onClose when it starts a download.
                    modelApplyingRef.current = true;
                    setTimeout(() => {
                        if (modelApplyingRef.current) {
                            modelApplyingRef.current = false;
                            if (revertToCloudRef.current) void takeChoiceBack(revertToCloudRef.current);
                            else void offerOnDeviceAIForGuest();
                        }
                    }, 0);
                }}
                onApply={(plan) => { void handleApplyModels(plan); }}
                onUseCloud={isOnDeviceAIOnly() ? undefined : () => { modelApplyingRef.current = false; void useCloudAgain(); }}
                removableBytes={(isOnDeviceAIOnly() ? offlineOn : offlineOffKept) && !offlineDownloading ? offlineStatus?.bytesOnPhone ?? 0 : 0}
                onRemove={() => setShowRemoveModelsConfirm(true)}
            />
            <DeleteConfirmationDialog
                visible={showRemoveModelsConfirm}
                title={t('settings.voice.offlineModeOffTitle', 'Remove downloaded models?')}
                message={t(
                    'settings.voice.removeModelsDesc',
                    'Frees {{size}}. You can download them again later.',
                    { size: formatModelSize(offlineStatus?.bytesOnPhone ?? 0, t) }
                )}
                onConfirm={() => { void handleRemoveModels(); }}
                onCancel={() => setShowRemoveModelsConfirm(false)}
            />

            <EnableSyncModal
                visible={showEnableSyncModal}
                onClose={() => setShowEnableSyncModal(false)}
                onEnabled={() => setShowEnableSyncModal(false)}
            />
            <EnableSyncModal
                visible={showChangeSecretModal}
                flow="change"
                onClose={() => setShowChangeSecretModal(false)}
                onChanged={() => {
                    setShowChangeSecretModal(false);
                }}
            />
            <UnlockSyncModal
                visible={showUnlockSyncModal}
                errorMessage={unlockErrorMessage}
                onClose={() => {
                    setShowUnlockSyncModal(false);
                    setUnlockErrorMessage(null);
                }}
                onUnlocking={() => {
                    setUnlockProgress(8);
                    setShowUnlockingOverlay(true);
                    setUnlockErrorMessage(null);
                }}
                onProgress={setUnlockProgress}
                onError={(message) => {
                    setShowUnlockingOverlay(false);
                    setUnlockProgress(null);
                    setUnlockErrorMessage(message);
                    setShowUnlockSyncModal(true);
                }}
                onUnlocked={() => {
                    setUnlockProgress(100);
                    setShowUnlockSyncModal(false);
                    setShowUnlockingOverlay(false);
                    setUnlockProgress(null);
                    setUnlockErrorMessage(null);
                    setTimeout(() => {
                        void setSyncEnabledPreference(true);
                        void syncService.syncNow('manual');
                    }, 100);
                }}
            />
            <UnlockingOverlay
                visible={showUnlockingOverlay}
                title={overlayKind === 'encrypt'
                    ? t("settings.sync.encryptingTitle", "Encrypting your notes")
                    : t("settings.ui.unlockingNotesTitle", "Unlocking notes")}
                subtitle={overlayKind === 'encrypt'
                    ? t("settings.sync.encryptingSubtitle", "Only you will be able to read them.")
                    : t("settings.ui.unlockingNotesSubtitle", "Checking your passphrase on this device.")}
                progress={unlockProgress ?? undefined}
                progressLabel={t("common.progress", "Progress")}
            />

            <DisableSyncModal
                visible={showDisableSyncModal}
                onClose={() => setShowDisableSyncModal(false)}
                onConfirm={async () => {
                    try {
                        await setSyncEnabledPreference(false);
                    } catch (error: any) {
                        appAlert(t("settings.ui.failed", "Failed"), getErrorMessage(error, t("settings.ui.unableDisableSync", "Unable to disable sync.")));
                    }
                }}
            />

            <DisableEncryptionModal
                visible={showDisableEncryptionModal}
                onClose={() => setShowDisableEncryptionModal(false)}
                onDisable={async () => {
                    // Turn sync back on after encryption is reset
                    // so notes get re-uploaded in plain text.
                    try {
                        await setSyncEnabledPreference(true);
                    } catch (e) {
                        // ignore
                    }
                }}
            />

            <SignOutChoiceDialog
                visible={showSignOutDialog}
                unsyncedCount={unsyncedCount}
                hasE2EE={hasConfiguredKey}
                recoveryCode={recoveryCode}
                onKeep={() => {
                    setShowSignOutDialog(false);
                    void signOut({ keepLocalNotes: true, wipeLocal: false }).catch((error) => {
                        appAlert(t('common.error', 'Error'), getErrorMessage(error));
                    });
                }}
                onDelete={() => {
                    setShowSignOutDialog(false);
                    void signOut({ keepLocalNotes: false, wipeLocal: true }).then(({ keyLeftBehind }) => {
                        if (!keyLeftBehind) return;
                        appAlert(
                            t('settings.ui.signOutKeyLeftTitle', 'The encryption key is still on this phone'),
                            t('settings.ui.signOutKeyLeft', 'You are signed out and your notes are deleted from this device, but the phone’s secure storage didn’t let Vaulto delete the encryption key. Vaulto will try again the next time it opens. To remove it now, clear the app’s data in the phone’s settings.'),
                        );
                    }).catch((error) => {
                        appAlert(t('common.error', 'Error'), getErrorMessage(error));
                    });
                }}
                onCancel={() => setShowSignOutDialog(false)}
            />
            <DeleteAccountModal
                visible={showDeleteAccountModal}
                onClose={() => setShowDeleteAccountModal(false)}
                onConfirm={handleDeleteAccount}
                onManageSubscription={() => { void openManageSubscription(); }}
            />
            <SuccessModal
                visible={showAccountDeletedModal}
                title={t('settings.deleteAccountDialog.successTitle', 'Account deleted')}
                message={t('settings.deleteAccountDialog.successMessage', 'Your account and its data have been deleted from our servers.')}
                onClose={() => setShowAccountDeletedModal(false)}
            />
            <SecurityInfoModal
                visible={showSecurityInfoModal}
                onClose={() => setShowSecurityInfoModal(false)}
                e2eeEnabled={hasConfiguredKey}
                syncEnabled={syncEnabled}
            />

            <RecoveryCodeModal
                visible={showRecoveryCodeModal}
                onClose={() => setShowRecoveryCodeModal(false)}
                recoveryCode={recoveryCode}
                backup={keyBackup}
            />

            <Modal
                visible={showAppLanguageModal}
                transparent={true}
                animationType="fade"
                onRequestClose={() => setShowAppLanguageModal(false)}
            >
                <TouchableOpacity
                    style={styles.languageModalOverlay}
                    activeOpacity={1}
                    onPress={() => setShowAppLanguageModal(false)}
                >
                    <View style={styles.languageModalContent}>
                        <Text style={styles.languageModalTitle}>{t('settings.languageSelection', 'App Language')}</Text>
                        {/* As tall as the window allows; where it still scrolls, the bar stays
                            visible, so the last languages do not look missing. */}
                        <ScrollView persistentScrollbar bounces={false} style={styles.languageModalList}>
                            {appLanguages.map((lang) => (
                                <TouchableOpacity
                                    key={lang.key}
                                    style={[styles.languageModalItem, i18n.language === lang.key && styles.languageModalItemActive]}
                                    onPress={() => changeAppLanguage(lang.key)}
                                >
                                    <Text style={[styles.languageModalItemText, i18n.language === lang.key && styles.languageModalItemTextActive]}>
                                        {lang.label}
                                    </Text>
                                    {i18n.language === lang.key && (
                                        <MaterialIcons name="check" size={20} color={colors.text} />
                                    )}
                                </TouchableOpacity>
                            ))}
                        </ScrollView>
                    </View>
                </TouchableOpacity>
            </Modal>
        </ScreenContainer >
    );
};

const styles = createStyles(() => ({
    topBar: {
        width: '100%',
        maxWidth: 680,
        alignSelf: 'center',
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: spacing.xs,
        paddingTop: spacing.s,
        height: 52,
        backgroundColor: colors.background,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: 'transparent',
    },
    topBarScrolled: {
        borderBottomColor: colors.border,
    },
    topBarTitle: {
        position: 'absolute',
        left: 56,
        right: 56,
        bottom: 12,
        textAlign: 'center',
        fontSize: 17,
        fontWeight: '600',
        color: colors.text,
    },
    backButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        fontSize: 32,
        lineHeight: 38,
        fontWeight: '700',
        letterSpacing: -0.8,
        color: colors.text,
        paddingHorizontal: spacing.xs,
        marginBottom: spacing.s,
    },
    keyboardArea: {
        flex: 1,
    },
    scrollContent: {
        width: '100%',
        maxWidth: 680,
        alignSelf: 'center',
        paddingTop: spacing.xs,
        paddingBottom: spacing.xxl,
        gap: spacing.l,
    },
    section: {
        gap: spacing.s,
    },
    sectionLabelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: spacing.m,
    },
    sectionLabel: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '500',
        color: colors.textSecondary,
    },
    group: {
        backgroundColor: colors.surface,
        borderRadius: 16,
        overflow: 'hidden',
        ...(isDarkScheme() ? {} : {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.border,
        }),
    },
    sectionFooter: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
        paddingHorizontal: spacing.m,
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
        marginStart: spacing.m,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.m,
        minHeight: 52,
        paddingHorizontal: spacing.m,
        paddingVertical: 12,
    },
    rowDisabled: {
        opacity: 0.5,
    },
    rowText: {
        flex: 1,
        gap: 2,
    },
    rowStacked: {
        flexWrap: 'wrap',
        rowGap: spacing.s,
    },
    rowTextFull: {
        flexBasis: '100%',
    },
    rowTitle: {
        fontSize: 16,
        lineHeight: 22,
        color: colors.text,
        flexShrink: 1,
    },
    rowTitleAccent: {
        color: colors.primary,
        fontWeight: '500',
    },
    rowTitleDanger: {
        color: colors.error,
    },
    rowDetail: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
    },
    rowTitleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    attentionDot: {
        width: 7,
        height: 7,
        borderRadius: 3.5,
        backgroundColor: colors.warning,
    },
    rowValue: {
        fontSize: 15,
        lineHeight: 20,
        color: colors.textSecondary,
        maxWidth: '45%',
    },
    rowAction: {
        fontSize: 15,
        fontWeight: '500',
        color: colors.primary,
    },
    // These rows start with a divider: hidden under the group's top edge.
    firstRows: {
        marginTop: -1,
    },
    accountRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 14,
        paddingHorizontal: spacing.m,
        paddingVertical: 14,
    },
    userAvatar: {
        width: 44,
        height: 44,
        borderRadius: 22,
        backgroundColor: colors.backgroundSecondary,
        alignItems: 'center',
        justifyContent: 'center',
    },
    userAvatarText: {
        fontSize: 18,
        fontWeight: '600',
        color: colors.text,
    },
    userInfoText: {
        flex: 1,
        gap: 2,
    },
    userNameRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    userName: {
        fontSize: 17,
        lineHeight: 22,
        fontWeight: '600',
        color: colors.text,
        flexShrink: 1,
    },
    proMark: {
        fontSize: 11,
        fontWeight: '700',
        letterSpacing: 0.6,
        color: colors.primary,
    },
    userEmail: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
    },
    signInBlock: {
        padding: spacing.m,
        gap: 4,
    },
    signInTitle: {
        fontSize: 17,
        lineHeight: 22,
        fontWeight: '600',
        color: colors.text,
    },
    signInButton: {
        width: '100%',
    },
    trialInfoText: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
        marginTop: spacing.s,
    },
    themeRow: {
        paddingHorizontal: spacing.m,
        paddingVertical: 12,
        gap: 10,
    },
    themeSegments: {
        flexDirection: 'row',
        backgroundColor: colors.backgroundSecondary,
        borderRadius: 10,
        padding: 2,
    },
    themeSegment: {
        flex: 1,
        minHeight: 44,
        paddingVertical: 6,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: spacing.xs,
    },
    themeSegmentActive: {
        // In dark the raised segment must be clearly lighter than the track.
        backgroundColor: isDarkScheme() ? colors.borderHover : colors.surface,
        ...Platform.select({
            ios: {
                shadowColor: '#000',
                shadowOffset: { width: 0, height: 1 },
                shadowOpacity: 0.08,
                shadowRadius: 2,
            },
            android: { elevation: 1 },
        }),
    },
    themeSegmentText: {
        fontSize: 14,
        color: colors.textSecondary,
    },
    themeSegmentTextActive: {
        color: colors.text,
        fontWeight: '600',
    },
    footerLink: {
        alignSelf: 'flex-start',
        paddingHorizontal: spacing.m,
        paddingVertical: 2,
    },
    footerLinkText: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
        textDecorationLine: 'underline',
    },
    noticeBlock: {
        padding: spacing.m,
        gap: 4,
    },
    noticeTitle: {
        fontSize: 16,
        lineHeight: 22,
        fontWeight: '600',
        color: colors.warning,
    },
    noticeActions: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: spacing.s,
        marginTop: spacing.m,
    },
    pillButton: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 999,
        backgroundColor: colors.backgroundSecondary,
    },
    pillButtonText: {
        fontSize: 14,
        fontWeight: '500',
        color: colors.text,
    },
    pillButtonPrimary: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 999,
        backgroundColor: colors.primary,
    },
    pillButtonPrimaryText: {
        fontSize: 14,
        fontWeight: '500',
        color: colors.onPrimary,
    },
    voiceProgress: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.m,
        paddingHorizontal: spacing.m,
        paddingBottom: 14,
    },
    voiceProgressTrack: {
        flex: 1,
        height: 3,
        borderRadius: 1.5,
        overflow: 'hidden',
        backgroundColor: colors.backgroundSecondary,
    },
    voiceProgressFill: {
        height: '100%',
        borderRadius: 1.5,
        backgroundColor: colors.primary,
    },
    voiceProgressCancel: {
        fontSize: 13,
        fontWeight: '500',
        color: colors.primary,
    },
    speechMissing: {
        paddingHorizontal: spacing.m,
    },
    speechMissingActions: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        columnGap: spacing.l,
    },
    // 48 dp to tap (Material minimum).
    speechMissingAction: {
        minHeight: 48,
        justifyContent: 'center',
    },
    speechMissingActionText: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.primary,
    },
    vocabularyEditor: {
        paddingHorizontal: spacing.m,
        paddingBottom: 14,
        gap: spacing.xs,
    },
    vocabularyInput: {
        minHeight: 72,
        // A full list scrolls inside the field, so the hint and Done stay above the keyboard.
        maxHeight: 168,
        textAlignVertical: 'top',
    },
    vocabularyFooter: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        gap: spacing.m,
    },
    vocabularyHint: {
        ...typography.caption,
        fontSize: 12,
        color: colors.textSecondary,
        flexShrink: 1,
    },
    vocabularyCounter: {
        ...typography.caption,
        fontSize: 12,
        color: colors.textSecondary,
        flexShrink: 0,
        minWidth: 56,
        textAlign: 'right',
        fontVariant: ['tabular-nums'],
    },
    vocabularyOver: {
        color: colors.error,
    },
    vocabularyDone: {
        alignSelf: 'flex-end',
        paddingVertical: spacing.xs,
    },
    about: {
        alignItems: 'center',
        gap: 6,
        paddingTop: spacing.s,
    },
    legalLinks: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'center',
        columnGap: spacing.l,
        rowGap: spacing.xs,
        paddingHorizontal: spacing.m,
    },
    legalLink: {
        fontSize: 13,
        color: colors.textTertiary,
    },
    versionText: {
        fontSize: 13,
        color: colors.textTertiary,
    },
    languageModalOverlay: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.4)',
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: spacing.xl,
    },
    languageModalContent: {
        width: '100%',
        maxWidth: 400,
        backgroundColor: colors.surface,
        borderRadius: 20,
        paddingVertical: spacing.s,
        maxHeight: '90%',
        ...Platform.select({
            ios: {
                shadowColor: '#000',
                shadowOffset: { width: 0, height: 8 },
                shadowOpacity: 0.12,
                shadowRadius: 24,
            },
            android: {
                elevation: 8,
            },
        }),
    },
    languageModalTitle: {
        fontSize: 17,
        lineHeight: 22,
        fontWeight: '600',
        color: colors.text,
        paddingHorizontal: spacing.l,
        paddingTop: spacing.m,
        paddingBottom: spacing.s,
    },
    languageModalList: {
        flexShrink: 1,
    },
    languageModalItem: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 48,
        paddingHorizontal: spacing.l,
    },
    languageModalItemActive: {},
    languageModalItemText: {
        fontSize: 16,
        color: colors.text,
    },
    languageModalItemTextActive: {
        fontWeight: '600',
    },
    sheetBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(9, 18, 33, 0.45)',
        justifyContent: 'flex-end',
    },
    minutesSheet: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 24,
        width: '100%',
        maxWidth: 640,
        alignSelf: 'center',
        borderTopRightRadius: 24,
        paddingHorizontal: spacing.l,
        paddingTop: spacing.s,
        paddingBottom: Platform.OS === 'android' ? spacing.xxl + spacing.l : spacing.xxl,
        borderWidth: 1,
        borderColor: colors.border,
    },
    sheetHandle: {
        width: 46,
        height: 5,
        borderRadius: 99,
        backgroundColor: colors.border,
        alignSelf: 'center',
        marginBottom: spacing.m,
    },
    minutesSheetHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: spacing.m,
    },
    minutesSheetTitle: {
        ...typography.h3,
        color: colors.text,
    },
    minutesSheetSubtitle: {
        ...typography.caption,
        color: colors.textSecondary,
        marginTop: 2,
    },
    sheetCloseButton: {
        width: 34,
        height: 34,
        borderRadius: 17,
        backgroundColor: colors.backgroundSecondary,
        alignItems: 'center',
        justifyContent: 'center',
    },
    minutesUsageCard: {
        backgroundColor: colors.surface,
        borderRadius: 16,
        padding: spacing.m,
        borderWidth: 1,
        borderColor: colors.border,
        shadowColor: colors.cardShadow,
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.1,
        shadowRadius: 8,
        elevation: 2,
    },
    minutesUsageHeaderRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'flex-start',
        marginBottom: spacing.m,
    },
    minutesUsageTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        flex: 1,
    },
    minutesUsageIconContainer: {
        width: 36,
        height: 36,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    minutesUsageTitle: {
        ...typography.h3,
        fontSize: 16,
        fontWeight: '600',
        color: colors.text,
    },
    minutesUsageSubtitle: {
        ...typography.caption,
        fontSize: 12,
        color: colors.textSecondary,
        marginTop: 2,
    },
    minutesUsageProBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.primary,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 10,
        gap: 4,
        shadowColor: colors.primary,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.3,
        shadowRadius: 4,
        elevation: 2,
    },
    minutesUsageProBadgeText: {
        ...typography.caption,
        color: '#fff',
        fontWeight: '800',
        fontSize: 11,
        letterSpacing: 0.5,
    },
    minutesProgressTrack: {
        height: 8,
        borderRadius: 4,
        backgroundColor: colors.backgroundSecondary,
        overflow: 'hidden',
        marginBottom: spacing.s,
    },
    minutesProgressFill: {
        height: '100%',
        borderRadius: 4,
    },
    minutesUsageStatsRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    minutesUsageStatsLabel: {
        ...typography.caption,
        fontSize: 13,
        color: colors.textSecondary,
    },
    minutesUsageStatsValue: {
        ...typography.body,
        fontSize: 13,
        color: colors.text,
        fontWeight: '600',
    },
    minutesReserveRow: {
        marginTop: spacing.s,
        paddingTop: spacing.s,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    minutesReserveLabel: {
        ...typography.caption,
        color: colors.textSecondary,
    },
    minutesReserveValue: {
        ...typography.body,
        fontSize: 13,
        color: colors.primary,
        fontWeight: '700',
    },
    minutesWarningBox: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        backgroundColor: colors.error + '10',
        padding: spacing.s,
        borderRadius: 10,
        marginTop: spacing.s,
    },
    minutesWarningText: {
        ...typography.body,
        flex: 1,
        fontSize: 13,
        color: colors.error,
        fontWeight: '500',
    },
    minutesWarningBoxLow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        backgroundColor: colors.warning + '10',
        padding: spacing.s,
        borderRadius: 10,
        marginTop: spacing.s,
    },
    minutesWarningTextLow: {
        ...typography.body,
        flex: 1,
        fontSize: 13,
        color: colors.warning,
        fontWeight: '500',
    },
    minutesRefillText: {
        ...typography.caption,
        color: colors.textSecondary,
        marginTop: spacing.s,
    },
    statusTextSuccess: {
        color: colors.accentGreen,
    },
    statusTextError: {
        color: colors.error,
    },
    iconContainer: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    openAIConfigCard: {
        marginTop: spacing.m,
        padding: spacing.m,
        borderRadius: 14,
        backgroundColor: colors.backgroundSecondary,
        borderWidth: 1,
        borderColor: colors.border,
        gap: spacing.m,
    },
    openAIConfigHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.m,
        marginBottom: spacing.xs,
    },
    openAIConfigTitle: {
        ...typography.h3,
        fontSize: 16,
        fontWeight: '600',
        color: colors.text,
    },
    openAIConfigSubtitle: {
        ...typography.caption,
        fontSize: 12,
        color: colors.textSecondary,
        marginTop: 2,
    },
    openAIInputGroup: {
        gap: spacing.xs,
    },
    openAILabel: {
        ...typography.caption,
        fontSize: 12,
        fontWeight: '600',
        color: colors.textSecondary,
    },
    openAIInput: {
        ...typography.body,
        fontSize: 14,
        color: colors.text,
        backgroundColor: colors.surface,
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.s + 2,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        minHeight: 44,
    },
    openAIInputWithButton: {
        paddingRight: 44, // Make room for the eye button
    },
    openAISecretRow: {
        position: 'relative',
    },
    openAIEyeButton: {
        position: 'absolute',
        right: 2,
        top: 2,
        bottom: 2,
        width: 40,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 8,
    },
    openAIStatusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.xs,
        paddingVertical: spacing.xs,
    },
    openAIStatusText: {
        ...typography.caption,
        fontSize: 12,
        fontWeight: '600',
    },
    openAITestButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.xs,
        paddingVertical: spacing.m,
        paddingHorizontal: spacing.m,
        borderRadius: 10,
        backgroundColor: colors.primary,
        minHeight: 44,
        shadowColor: colors.primary,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.15,
        shadowRadius: 4,
        elevation: 2,
    },
    openAITestButtonText: {
        ...typography.button,
        fontSize: 14,
        fontWeight: '600',
        color: colors.onPrimary,
    },
}));
