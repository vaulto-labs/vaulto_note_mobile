import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Text, TouchableOpacity, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { SearchableLanguageSelector } from '../components/SearchableLanguageSelector';
import { colors } from '../theme/colors';
import { createStyles } from '../theme/createStyles';
import { HANDWRITING_LANGUAGES, SAME_AS_APP, handwritingLanguageName } from './handwritingLanguages';
import { getHandwritingLanguage, handwritingTag, languagesAreDownloaded, readableLanguages, subscribeHandwritingLanguage } from './recognizer';

type Props = {
    /** Starts the switch; its progress and outcome show in this row. */
    onPick: (choice: string) => void;
};

/** The language handwriting is read in: a row of the drawing's page settings. */
export const HandwritingLanguageRow: React.FC<Props> = ({ onPick }) => {
    const { t } = useTranslation();
    const { choice, pending, failed } = useSyncExternalStore(subscribeHandwritingLanguage, getHandwritingLanguage);
    const sameAsApp = t('drawing.handwriting.sameAsApp', 'Same as the app');
    const [languages, setLanguages] = useState(HANDWRITING_LANGUAGES);
    useEffect(() => {
        let active = true;
        void readableLanguages().then((list) => { if (active) setLanguages(list); }).catch(() => undefined);
        return () => { active = false; };
    }, []);
    const options = useMemo(
        () => [{ key: SAME_AS_APP, label: sameAsApp }, ...languages],
        [sameAsApp, languages]
    );
    const nameOf = (value: string) => handwritingLanguageName(handwritingTag(value));
    const title = t('drawing.handwriting.language', 'Handwriting language');
    const value = choice === SAME_AS_APP ? `${sameAsApp} (${nameOf(choice)})` : nameOf(choice);

    return (
        <View style={styles.root}>
            <Text style={styles.heading}>{title}</Text>
            <SearchableLanguageSelector
                value={choice}
                options={options}
                title={title}
                onChange={onPick}
                renderTrigger={(open) => (
                    <TouchableOpacity
                        onPress={open}
                        style={styles.row}
                        accessibilityRole="button"
                        accessibilityLabel={`${title}: ${value}`}
                        accessibilityState={{ busy: pending !== null }}
                    >
                        <Text style={styles.value} numberOfLines={2}>{value}</Text>
                        <MaterialIcons name="arrow-drop-down" size={22} color={colors.textSecondary} />
                    </TouchableOpacity>
                )}
            />
            {pending !== null && languagesAreDownloaded && (
                <View style={styles.status} accessibilityLiveRegion="polite">
                    <ActivityIndicator size="small" color={colors.primary} />
                    <Text style={styles.statusText}>
                        {t('drawing.handwriting.downloading', 'Downloading {{language}} (about 20 MB)…', { language: nameOf(pending) })}
                    </Text>
                </View>
            )}
            {failed && (
                <Text style={[styles.statusText, { color: colors.error }]} accessibilityLiveRegion="polite">
                    {failed.reason === 'offline'
                        ? t('drawing.handwriting.offline', 'No internet: {{language}} could not be downloaded. The previous language is still in use.', { language: nameOf(failed.choice) })
                        : t('drawing.handwriting.failed', 'Could not download {{language}}. Try again later. The previous language is still in use.', { language: nameOf(failed.choice) })}
                </Text>
            )}
        </View>
    );
};

const styles = createStyles(() => ({
    root: { gap: 10 },
    heading: { fontSize: 13, fontWeight: '600', color: colors.textSecondary },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 48,
        paddingHorizontal: 12,
        gap: 8,
        borderRadius: 12,
        borderWidth: 2,
        borderColor: colors.border,
    },
    value: { flex: 1, fontSize: 14, fontWeight: '600', color: colors.text },
    status: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    statusText: { flexShrink: 1, fontSize: 13, lineHeight: 18, color: colors.textSecondary },
}));
