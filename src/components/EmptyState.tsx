import React from 'react';
import { View, Text } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { typography } from '../theme/typography';
import { createStyles } from '../theme/createStyles';

/** Interface languages whose example phrase becomes a checklist (see dictationCleanup). */
const FIRST_NOTE_EXAMPLE_LANGUAGES = new Set(['en', 'ru']);

interface EmptyStateProps {
    message: string;
    /**
     * 'welcome' introduces the app on an empty list (first launch; the list puts
     * its "tap the mic" hint by the dock); 'search' is a plain "nothing found";
     * 'plain' just shows the message.
     */
    variant?: 'welcome' | 'search' | 'plain';
}

export const EmptyState = ({ message, variant = 'plain' }: EmptyStateProps) => {
    const { t, i18n } = useTranslation();

    if (variant === 'search') {
        return (
            <View style={styles.container}>
                <MaterialIcons name="search-off" size={40} color={colors.textTertiary} />
                <Text style={[styles.text, { marginTop: spacing.s }]}>{message}</Text>
            </View>
        );
    }

    if (variant === 'welcome') {
        // The first screen asks for one action, not for reading a feature tour.
        // Processing and privacy are explained where a recording actually starts.
        return (
            <View style={styles.welcome}>
                <Text style={styles.welcomeTitle}>{t('welcome.simpleTitle', 'Record your first thought')}</Text>
                <Text style={styles.welcomeBody}>
                    {t('welcome.simpleBody', 'Just talk. Your words become a note, a list or a reminder.')}
                </Text>
                {/* Most installs never record once, and those who do come back
                    three times as often (gateway data, 2026-12-17). Something
                    concrete to say beats a blank prompt; a shopping list shows
                    the result at once. Only where the dictated-list detector
                    understands the phrase (English, Russian). */}
                {FIRST_NOTE_EXAMPLE_LANGUAGES.has((i18n.language || '').slice(0, 2)) && (
                    <View style={styles.example} accessibilityRole="text">
                        <Text style={styles.exampleLabel}>{t('welcome.trySaying', 'Try saying')}</Text>
                        <Text style={styles.exampleQuote}>
                            {t('welcome.trySayingExample', '“Buy milk, bread and eggs”')}
                        </Text>
                        <Text style={styles.exampleResult}>
                            {t('welcome.trySayingResult', 'and get a shopping checklist')}
                        </Text>
                    </View>
                )}
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <Text style={styles.text}>{message}</Text>
        </View>
    );
};

const styles = createStyles(() => ({
    container: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: spacing.xl,
    },
    text: {
        ...typography.body,
        color: colors.textSecondary,
        textAlign: 'center',
    },
    welcome: {
        alignSelf: 'center',
        width: '100%',
        maxWidth: 400,
        paddingHorizontal: spacing.l,
        paddingTop: spacing.l,
    },
    welcomeTitle: {
        fontSize: 26,
        lineHeight: 32,
        fontWeight: '700',
        letterSpacing: -0.6,
        color: colors.text,
        marginBottom: spacing.l,
    },
    welcomeBody: {
        maxWidth: 320,
        fontSize: 16,
        lineHeight: 24,
        color: colors.textSecondary,
    },
    example: {
        marginTop: spacing.xl,
        paddingLeft: spacing.m,
        borderLeftWidth: 3,
        borderLeftColor: colors.primary,
    },
    exampleLabel: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '600',
        letterSpacing: 0.4,
        textTransform: 'uppercase',
        color: colors.textTertiary,
        marginBottom: spacing.xs,
    },
    exampleQuote: {
        fontSize: 18,
        lineHeight: 26,
        fontWeight: '600',
        color: colors.text,
    },
    exampleResult: {
        marginTop: spacing.xs,
        fontSize: 15,
        lineHeight: 22,
        color: colors.textSecondary,
    },
}));
