import React from 'react';
import { Platform, Switch, Text, TouchableOpacity, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { typography } from '../theme/typography';
import { createStyles } from '../theme/createStyles';
import { haptics } from '../utils/haptics';
import type { MicRoute } from '../services/micRouteState';
import type { TranscriptionRoute, VoiceAgentRouteValue, VoiceInputMode } from '../utils/micRoute';

type IconName = React.ComponentProps<typeof MaterialIcons>['name'];

/** Where the recording goes, in one short line, with a matching icon. */
export const routeLabel = (
    t: TFunction,
    route: TranscriptionRoute,
    cloudFallback: boolean,
): { icon: IconName; text: string; tone: 'default' | 'warning' } => {
    switch (route) {
        case 'audio_only':
            return { icon: 'graphic-eq', text: t('voice.route.audioOnly', 'Audio only'), tone: 'default' };
        case 'device_private':
            return { icon: 'lock-outline', text: t('voice.route.devicePrivate', 'Only on this device'), tone: 'default' };
        case 'device_model_missing':
            return { icon: 'lock-outline', text: t('voice.route.deviceModelMissing', 'Device · no speech model'), tone: 'warning' };
        case 'device_offline':
            return { icon: 'smartphone', text: t('voice.route.deviceOffline', 'Offline · on this device'), tone: 'default' };
        case 'device':
            return { icon: 'smartphone', text: t('voice.route.device', 'On this device'), tone: 'default' };
        case 'later':
            return { icon: 'cloud-off', text: t('voice.route.later', 'Offline · text later'), tone: 'warning' };
        case 'custom':
            return { icon: 'dns', text: t('voice.route.custom', 'Your AI service · needs internet'), tone: 'default' };
        case 'cloud':
        default:
            return {
                icon: 'cloud-queue',
                text: cloudFallback
                    ? t('voice.route.cloudFallback', 'Vaulto cloud · on device when offline')
                    : t('voice.route.cloud', 'Vaulto cloud · needs internet'),
                tone: 'default',
            };
    }
};

/**
 * Whether the route is worth a word while recording. The usual ways (Vaulto
 * cloud, this device, the person's own service) go unsaid; only a route that
 * changes what comes out is named: no text yet, no model, private, audio only.
 */
export const routeIsNotable = (route: TranscriptionRoute | null | undefined): boolean =>
    route === 'later' || route === 'device_model_missing' || route === 'device_private' || route === 'audio_only';

/** The route in two or three words, for the line under the recorder's timer. */
export const routeShortLabel = (t: TFunction, route: TranscriptionRoute): string => {
    switch (route) {
        case 'audio_only': return t('voice.routeShort.audioOnly', 'Audio only');
        case 'device_private': return t('voice.routeShort.devicePrivate', 'Only on this device');
        case 'device_model_missing': return t('voice.routeShort.deviceModelMissing', 'No speech model');
        case 'device_offline': return t('voice.routeShort.deviceOffline', 'Offline · on this device');
        case 'device': return t('voice.routeShort.device', 'On this device');
        case 'later': return t('voice.routeShort.later', 'Text when online');
        case 'custom': return t('voice.routeShort.custom', 'Your AI service');
        case 'cloud':
        default: return t('voice.routeShort.cloud', 'Vaulto cloud');
    }
};

/**
 * The line under the recorder's timer. Android says where every recording goes,
 * the usual ways too: the first screen offers the choice between them. On iOS
 * only a route worth a word is named (routeIsNotable).
 */
export const routeCaption = (
    t: TFunction,
    route: TranscriptionRoute,
    /** The speech model this recording waits for is downloading. */
    modelComing = false,
): string | null => {
    if (Platform.OS === 'android') {
        if (route === 'cloud') return t('voice.routeShort.cloudVaultoAI', 'Cloud · Vaulto AI');
        if (route === 'device' || route === 'device_private') return t('voice.routeShort.onPhone', 'On this phone');
        if (route === 'device_model_missing' && modelComing) {
            return t('voice.routeShort.onPhoneLater', 'On this phone · text after the download');
        }
        return routeShortLabel(t, route);
    }
    return routeIsNotable(route) ? routeShortLabel(t, route) : null;
};

/**
 * Which explanation the recorder would show: one per kind of recording, so
 * each is shown on its own once. Warnings (no text yet) are not one-time.
 */
export const micHintKind = ({ route, mode, meeting, transcribe }: {
    route: MicRoute | null;
    mode: VoiceInputMode | null;
    meeting: boolean;
    transcribe: boolean;
}): string | null => {
    if (!route) return null;
    if (route.transcription === 'later' || route.transcription === 'device_model_missing') return null;
    if (!transcribe || route.transcription === 'audio_only') return 'audioOnly';
    if (meeting) return 'meeting';
    if (mode === 'edit') return 'automatic';
    // Plain dictation to text is what everyone expects: no first-use note for it.
    return null;
};

/** What Done will do with the words, for the chosen mode and route. */
export const outcomeText = (
    t: TFunction,
    route: MicRoute,
    mode: VoiceInputMode | null,
): string => {
    if (route.transcription === 'audio_only') {
        return t('voice.outcome.audioOnly', 'Audio only');
    }
    if (route.transcription === 'later') {
        return t('voice.outcome.later', 'Will save · text once online');
    }
    if (route.transcription === 'device_model_missing') {
        return t('voice.outcome.modelMissing', 'Will save · download the speech model for text');
    }
    if (mode === 'dictate') {
        return t('voice.outcome.dictate', 'Word for word');
    }
    if (mode === 'edit') {
        return t('voice.outcome.editCloud', 'Just say: “shopping list: milk, bread” or “remind me tomorrow at nine to call mom”');
    }
    return t('voice.toTextHint', 'When you finish, the recording becomes text');
};

/** Route and outcome under the recorder's choices: where it goes, then what Done does. */
export const MicRouteNote = ({
    route,
    mode,
    showRoute = true,
    outcome,
    alert,
}: {
    route: MicRoute | null;
    mode: VoiceInputMode | null;
    showRoute?: boolean;
    /** Replaces the outcome line (meeting, spoken instruction). */
    outcome?: string | null;
    /** Replaces both lines, in the error colour (e.g. "tap the bin again"). */
    alert?: string | null;
}) => {
    const { t } = useTranslation();
    const label = route ? routeLabel(t, route.transcription, route.cloudFallback) : null;
    const outcomeLine = outcome
        || (route ? outcomeText(t, route, mode) : t('voice.toTextHint', 'When you finish, the recording becomes text'));
    return (
        <View style={styles.note} accessibilityLiveRegion="polite" accessible>
            {alert ? (
                <Text style={[styles.noteOutcome, styles.noteWarning]}>
                    {alert}
                </Text>
            ) : (
                <>
                    {showRoute && routeIsNotable(route?.transcription) && (
                        // Kept in place while the route is read, so nothing jumps.
                        <View style={[styles.routeLine, !label && styles.hidden]}>
                            <MaterialIcons
                                name={label?.icon ?? 'cloud-queue'}
                                size={15}
                                color={label?.tone === 'warning' ? colors.warning : colors.primary}
                            />
                            <Text style={styles.routeText}>
                                {label?.text ?? ' '}
                            </Text>
                        </View>
                    )}
                    <Text style={styles.noteOutcome}>
                        {outcomeLine}
                    </Text>
                </>
            )}
        </View>
    );
};

/** One choice in the recorder's options: a label, what it does, and a switch. */
export const OptionSwitchRow = ({
    icon,
    label,
    description,
    value,
    onChange,
    disabled = false,
}: {
    icon: IconName;
    label: string;
    description?: string | null;
    value: boolean;
    onChange: (next: boolean) => void;
    disabled?: boolean;
}) => (
    <TouchableOpacity
        style={[styles.switchRow, disabled && styles.switchRowDisabled]}
        onPress={() => {
            if (disabled) return;
            haptics.selection();
            onChange(!value);
        }}
        disabled={disabled}
        activeOpacity={0.7}
        accessibilityRole="switch"
        accessibilityLabel={label}
        accessibilityHint={description || undefined}
        accessibilityState={{ checked: value, disabled }}
    >
        <MaterialIcons name={icon} size={20} color={colors.textSecondary} style={styles.switchIcon} />
        <View style={styles.switchTexts}>
            <Text style={styles.switchLabel}>{label}</Text>
            {!!description && <Text style={styles.switchDescription}>{description}</Text>}
        </View>
        <Switch
            value={value}
            onValueChange={(next) => {
                haptics.selection();
                onChange(next);
            }}
            disabled={disabled}
            trackColor={{ false: colors.border, true: colors.primary }}
            // A light thumb that shows on light and dark cards alike.
            thumbColor={value || !isDarkScheme() ? '#FFFFFF' : '#BDC1C6'}
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
        />
    </TouchableOpacity>
);

export type { VoiceAgentRouteValue };

const styles = createStyles(() => ({
    note: {
        // Inline copy in the recorder's own surface, never a second card.
        alignSelf: 'stretch',
        maxWidth: '100%',
        gap: 2,
    },
    hidden: {
        opacity: 0,
    },
    routeLine: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        justifyContent: 'flex-start',
        gap: 6,
    },
    routeText: {
        ...typography.captionBold,
        fontSize: 13,
        lineHeight: 18,
        color: colors.text,
        flexShrink: 1,
        textAlign: 'left',
    },
    noteOutcome: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
        textAlign: 'left',
    },
    noteWarning: {
        color: colors.error,
    },
    switchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 52,
        paddingVertical: spacing.xs,
        gap: spacing.s,
    },
    switchRowDisabled: {
        opacity: 0.5,
    },
    switchIcon: {
        width: 22,
    },
    switchTexts: {
        flex: 1,
        gap: 1,
    },
    switchLabel: {
        ...typography.body,
        fontSize: 15,
        lineHeight: 20,
        color: colors.text,
    },
    switchDescription: {
        fontSize: 12,
        lineHeight: 16,
        color: colors.textSecondary,
    },
}));
