import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useNetInfo } from '@react-native-community/netinfo';
import { useFocusEffect } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { haptics } from '../utils/haptics';
import { usePhoneSwitch } from '../hooks/usePhoneTranscription';
import { cancelOfflineDownload, OfflinePlan, planOfflineModels } from '../services/offlineMode';
import { confirmModelDownload, isOnMobileData, showModelDownloadError, showNoSpaceForModels } from '../services/offlineDownloadPrompts';
import {
    backToCloudTranscription,
    dismissPhoneReady,
    planPhoneTranscription,
    readPhoneOffer,
    refreshPhoneSwitch,
    startPhoneAI,
    startPhoneTranscription,
} from '../services/phoneTranscription';
import { formatModelSize } from './OnDeviceModelSection';

type Action = { label: string; onPress: () => void };

const warn = (error: unknown) => console.warn('[PhoneTranscription]', error instanceof Error ? error.message : 'unknown');

/**
 * Where a recording becomes text, said on the empty first screen with the other
 * way one tap away (a line, not a question: the cloud stays the default). Once
 * tapped, the download, what stopped it and the result are shown here, also
 * above the notes when there are some by then. Nothing on iOS.
 */
export const PhoneTranscriptionNotice = ({ offer: offered }: {
    /** The first screen: with nothing under way, say where recordings go. */
    offer: boolean;
}) => {
    const { t } = useTranslation();
    const phone = usePhoneSwitch();
    const offline = useNetInfo().isConnected === false;
    const [offer, setOffer] = useState<{ plan: OfflinePlan | null } | null>(null);
    // The confirmation offers AI only when a model fits; undefined: not known yet.
    const [aiPlan, setAiPlan] = useState<OfflinePlan | null | undefined>(undefined);
    const startingRef = useRef(false);

    // Settings may have changed the choice, or freed or filled the phone's space.
    useFocusEffect(useCallback(() => {
        let active = true;
        void refreshPhoneSwitch().catch(warn);
        void (async () => {
            if (phone.kind === 'ready') {
                const plan = await planOfflineModels().catch(() => null);
                if (active) setAiPlan(plan);
                return;
            }
            const next = offered && phone.kind === 'idle' ? await readPhoneOffer() : null;
            if (active) setOffer(next);
        })().catch(warn);
        return () => { active = false; };
    }, [offered, phone.kind]));

    useEffect(() => { if (phone.kind === 'ready') haptics.success(); }, [phone.kind]);

    const askOnMobileData = async (plan: OfflinePlan): Promise<boolean> =>
        plan.downloadBytes === 0 || !(await isOnMobileData()) || !!(await confirmModelDownload(t, plan));

    const once = (task: () => Promise<void>) => {
        if (startingRef.current) return;
        startingRef.current = true;
        haptics.selection();
        void task().catch(warn).finally(() => { startingRef.current = false; });
    };

    const keepOnPhone = () => once(async () => {
        const plan = await planPhoneTranscription();
        if (!plan) return showNoSpaceForModels(t);
        if (await askOnMobileData(plan)) void startPhoneTranscription(plan).catch(warn);
    });

    const downloadAI = (plan: OfflinePlan) => once(async () => {
        if (await askOnMobileData(plan)) void startPhoneAI(plan).catch((error) => showModelDownloadError(t, error));
    });

    const returnToCloud = () => once(backToCloudTranscription);

    const renderActions = (actions: Action[]) => (
        <View style={styles.actions}>
            {actions.map((action) => (
                <TouchableOpacity key={action.label} onPress={action.onPress} style={styles.action} accessibilityRole="button">
                    <Text style={styles.actionText}>{action.label}</Text>
                </TouchableOpacity>
            ))}
        </View>
    );

    if (phone.kind === 'downloading') {
        const percent = phone.total > 0 ? Math.round((phone.loaded / phone.total) * 100) : 0;
        const title = phone.ai
            ? `${t('settings.models.ai', 'AI assistant')} · ${t('settings.voice.downloading', 'Downloading · {{percent}}%', { percent })}`
            : t('phoneSwitch.downloading', 'Downloading speech to text for this phone · {{percent}}%', { percent });
        return (
            <View style={styles.block}>
                <Text style={styles.title}>{title}</Text>
                <View
                    style={styles.track}
                    accessible
                    accessibilityRole="progressbar"
                    accessibilityLabel={title}
                    accessibilityValue={{ min: 0, max: 100, now: percent }}
                >
                    <View style={[styles.fill, { width: `${percent}%` }]} />
                </View>
                <Text style={styles.text}>
                    {offline
                        ? t('phoneSwitch.waitingNetwork', 'No internet. The download will go on by itself.')
                        : phone.ai
                            ? `${formatModelSize(phone.loaded, t)} / ${formatModelSize(phone.total, t)}`
                            : t('phoneSwitch.meanwhile', 'You can record now: the text will appear when the download finishes.')}
                </Text>
                {renderActions([{
                    label: t('common.cancel', 'Cancel'),
                    onPress: phone.ai ? () => { void cancelOfflineDownload(); } : returnToCloud,
                }])}
            </View>
        );
    }

    if (phone.kind === 'stopped') {
        return (
            <View style={styles.block} accessibilityLiveRegion="polite">
                <Text style={styles.text}>
                    {phone.noSpace
                        ? t('phoneSwitch.stoppedNoSpace', 'Not enough free space for the download. Recordings stay on this phone and wait for their text.')
                        : t('phoneSwitch.stopped', 'The download stopped. Recordings stay on this phone and wait for their text.')}
                </Text>
                {renderActions([
                    { label: t('recordingStatus.retry', 'Retry'), onPress: keepOnPhone },
                    { label: t('phoneSwitch.useCloud', 'Use the cloud (OpenAI)'), onPress: returnToCloud },
                ])}
            </View>
        );
    }

    if (phone.kind === 'ready') {
        if (aiPlan === undefined) return null;
        const dismiss = () => { void dismissPhoneReady(); };
        const aiMissing = !!aiPlan?.llmKey && aiPlan.downloadBytes > 0;
        return (
            <View style={styles.block} accessibilityLiveRegion="polite">
                <Text style={styles.text}>
                    {aiMissing
                        ? t('phoneSwitch.ready', 'Done. Your voice is now transcribed on this phone, even without internet. AI needs its own download.')
                        : aiPlan?.llmKey
                            ? t('settings.voice.offlineReadyAll', 'Transcription and AI ready')
                            : t('phoneSwitch.readyNoAI', 'Done. Your voice is now transcribed on this phone, even without internet. AI is off in this mode; to use it, turn on Cloud AI in Settings.')}
                </Text>
                {renderActions(aiMissing && aiPlan
                    ? [
                        { label: t('phoneSwitch.downloadAI', 'Download AI ({{size}})', { size: formatModelSize(aiPlan.downloadBytes, t) }), onPress: () => downloadAI(aiPlan) },
                        { label: t('common.notNow', 'Not now'), onPress: dismiss },
                    ]
                    : [{ label: t('common.ok', 'OK'), onPress: dismiss }])}
            </View>
        );
    }

    if (!offered || !offer) return null;
    const bytes = offer.plan?.downloadBytes ?? 0;
    return (
        <View style={styles.block}>
            <Text style={styles.text}>
                {t('phoneSwitch.cloudLine', 'Your recording is turned into text in the cloud, by OpenAI.')}
            </Text>
            {renderActions([{
                label: bytes > 0
                    ? t('phoneSwitch.keep', 'Keep it on this phone instead ({{size}})', { size: formatModelSize(bytes, t) })
                    : t('phoneSwitch.keepNoSize', 'Keep it on this phone instead'),
                onPress: keepOnPhone,
            }])}
        </View>
    );
};

const styles = createStyles(() => ({
    block: {
        alignSelf: 'center',
        width: '100%',
        maxWidth: 400,
        paddingHorizontal: spacing.l,
        paddingTop: spacing.l,
        paddingBottom: spacing.s,
    },
    title: {
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '600',
        color: colors.text,
    },
    text: {
        fontSize: 14,
        lineHeight: 20,
        color: colors.textSecondary,
    },
    track: {
        height: 4,
        borderRadius: 2,
        marginVertical: spacing.s,
        backgroundColor: colors.border,
        overflow: 'hidden',
    },
    fill: {
        height: 4,
        borderRadius: 2,
        backgroundColor: colors.primary,
    },
    actions: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        columnGap: spacing.l,
    },
    // 48 dp to tap (Material minimum); the text lines up with the line above.
    action: {
        minHeight: 48,
        justifyContent: 'center',
    },
    actionText: {
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '600',
        color: colors.primary,
    },
}));
