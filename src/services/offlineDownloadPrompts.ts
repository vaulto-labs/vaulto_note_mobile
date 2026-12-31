import NetInfo from '@react-native-community/netinfo';
import type { TFunction } from 'i18next';
import { appAlert } from '../components/AppAlert';
import { formatModelSize } from '../components/OnDeviceModelSection';
import type { OfflinePlan } from './offlineMode';

/** What is said around a model download, the same in Settings and on the first screen. */

export const isOnMobileData = async (): Promise<boolean> =>
    (await NetInfo.fetch().catch(() => null))?.type === 'cellular';

export const showNoSpaceForModels = (t: TFunction): void => appAlert(
    t('settings.voice.offlineNoSpaceTitle', 'Not enough space'),
    t('settings.voice.offlineNoSpace', 'Not enough free space on this device'),
);

/**
 * The size, a word about mobile data, and with `speechOnly` the smaller download
 * as a second choice. Resolves to the plan to download, null when declined.
 */
export const confirmModelDownload = async (
    t: TFunction,
    plan: OfflinePlan,
    speechOnly: OfflinePlan | null = null,
): Promise<OfflinePlan | null> => {
    const mobileData = await isOnMobileData();
    return new Promise((resolve) => {
        appAlert(
            t('settings.voice.offlineMode', 'Work without internet'),
            [
                t('settings.voice.offlineConfirmDesc', '{{size}} · one-time download', {
                    size: formatModelSize(plan.downloadBytes, t),
                }),
                mobileData ? t('localAI.downloadCellular', 'You are on mobile data — Wi-Fi is recommended.') : '',
            ].filter(Boolean).join('\n\n'),
            [
                { text: t('common.cancel'), style: 'cancel', onPress: () => resolve(null) },
                ...(speechOnly ? [{
                    text: t('settings.voice.offlineSpeechOnly', 'Transcription only · {{size}}', {
                        size: formatModelSize(speechOnly.downloadBytes, t),
                    }),
                    onPress: () => resolve(speechOnly),
                }] : []),
                { text: t('localAI.download', 'Download'), onPress: () => resolve(plan) },
            ],
            { cancelable: true, onDismiss: () => resolve(null) },
        );
    });
};

/** A download that ended by itself; one the person cancelled says nothing. */
export const showModelDownloadError = (t: TFunction, error: unknown): void => {
    const message = error instanceof Error ? error.message : '';
    if (message.toLowerCase().includes('cancel')) return;
    // Never the raw text: it names the model and is in English.
    console.warn('[Offline] Download stopped', message);
    appAlert(t('alerts.downloadFailed', 'Download failed'), t('localAI.downloadStopped', 'The download stopped. Check your connection and free space, then try again.'));
};
