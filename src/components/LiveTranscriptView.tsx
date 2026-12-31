import React, { useLayoutEffect, useRef } from 'react';
import { ScrollView, Text, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { useLiveTranscript } from '../hooks/useLiveTranscript';
import { liveTranscriptTail, liveTranscriptText } from '../utils/liveTranscript';

/** Enough for the panel's few lines; an hour-long meeting is not laid out whole. */
const SHOWN_CHARS = 1200;

interface Props {
    /** Recording and not paused: the recognizer listens. */
    active: boolean;
    /** Changes for every new recording; the text starts over. */
    resetKey: number;
    /** The panel shows something else (options, a confirmation): keep listening, show nothing. */
    hidden: boolean;
    large: boolean;
    /** Whether there are words to show, so the recorder can make room for them. */
    onHasTextChange: (hasText: boolean) => void;
    /** Every word heard so far, for a recording nothing else can transcribe. */
    onTextChange?: (text: string) => void;
}

/**
 * The words being said, shown live in the recorder. Owns the recognizer, so
 * its frequent updates re-render only this view, not the whole recorder.
 */
export const LiveTranscriptView: React.FC<Props> = ({ active, resetKey, hidden, large, onHasTextChange, onTextChange }) => {
    const { t } = useTranslation();
    const { height: windowHeight } = useWindowDimensions();
    const transcript = useLiveTranscript(active, resetKey);
    const scrollRef = useRef<ScrollView>(null);
    const hasText = !!transcript.committed || !!transcript.interim;

    // Layout effect: the recorder makes room in the same frame the first words appear.
    useLayoutEffect(() => {
        onHasTextChange(hasText);
    }, [hasText, onHasTextChange]);

    useLayoutEffect(() => {
        onTextChange?.(liveTranscriptText(transcript).trim());
    }, [transcript, onTextChange]);

    if (hidden || !hasText) return null;

    const { committed, interim } = liveTranscriptTail(transcript, SHOWN_CHARS);
    return (
        <ScrollView
            ref={scrollRef}
            style={{ maxHeight: Math.max(120, windowHeight * 0.3) }}
            contentContainerStyle={styles.content}
            // Both: the content grows with every word, and the box itself
            // settles its height a frame later when it reappears.
            onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
            onLayout={() => scrollRef.current?.scrollToEnd({ animated: false })}
            accessibilityLabel={t('voice.liveTranscriptLabel', 'Live transcript')}
        >
            <Text style={[styles.text, large && styles.textLarge]}>
                {committed}
                {!!committed && !!interim ? ' ' : ''}
                {!!interim && <Text style={styles.interim}>{interim}</Text>}
            </Text>
        </ScrollView>
    );
};

const styles = createStyles(() => ({
    content: {
        paddingHorizontal: spacing.m + 4,
        paddingTop: spacing.m,
        paddingBottom: spacing.s,
    },
    text: {
        fontSize: 16,
        lineHeight: 23,
        color: colors.text,
    },
    textLarge: {
        fontSize: 18,
        lineHeight: 26,
    },
    // Words the recognizer may still change: dimmer, still readable.
    interim: {
        color: colors.textSecondary,
    },
}));
