import React, { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import { Text } from './AppText';
import { TITLE_MAX_SCALE } from '../utils/textScale';
import { MaterialIcons } from '@expo/vector-icons';
import { Note } from '../api/notes';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { deriveAutoTitleFromPlainText, hasMeaningfulRichContent, richContentToPlainText, richContentToPreviewText } from '../utils/richContent';
import { stripStoredTitleMarkdown } from '../utils/markdownUtils';
import { useEncryption } from '../context/EncryptionContext';
import { isMasterCiphertext } from '../crypto/encryption';
import { plainVariantTitle, userVariantName } from '../i18n/variantLabels';
import { createStyles } from '../theme/createStyles';
import { textAlignFor } from '../i18n/direction';
import { splitTags } from '../utils/tags';
import { contentDateOf } from '../utils/contentDate';
import { getAudioEmbedAttributesFromHtml } from '../utils/audioEmbeds';
import { DRAWING_MARKER, firstDrawingSvg } from '../drawing/drawingFormat';
import { DrawingThumbnail } from '../drawing/DrawingThumbnail';
import { CHECKED_LINE, layoutCardPreview, uncheckedFirst } from '../utils/cardPreview';
import { searchSnippet, splitSearchHighlights } from '../utils/noteSearch';
import { isUnreadableNote } from '../utils/unreadableNote';
import { appAlert } from './AppAlert';
import { useIsRecordingSilent } from '../services/silentRecordings';
import { formatVoiceDuration, pickVoiceDuration } from '../utils/voiceDuration';
import type { RecordingStatus } from '../utils/recordingStatus';

const VOICE_WAVE = [6, 12, 8, 16, 10, 14, 6, 18, 9, 13, 7, 15, 8, 11, 5, 12, 9, 6];

/** The first recording can follow a drawing or photo in the same note. */
const firstEmbeddedAudio = (content: string) => {
    for (const [tag] of content.matchAll(/<(?:img|div)\b[^>]*>/gi)) {
        const audio = getAudioEmbedAttributesFromHtml(tag);
        if (audio) return audio;
    }
    return null;
};

const RECORDING_STATUS_ICON: Record<RecordingStatus, keyof typeof MaterialIcons.glyphMap> = {
    transcribing: 'graphic-eq',
    waitingNetwork: 'cloud-off',
    failed: 'error-outline',
    needsModel: 'smartphone',
    awaitingNote: 'notes',
    audioOnly: 'mic-none',
    queued: 'schedule',
};

/**
 * What a card shows of a text, worked out once per text: the list draws its
 * cards again and again (every read, every status change), and a long note's
 * rich text was turned into plain text and previews each time. Kept by the
 * text itself (strings are compared by value); the oldest go first.
 */
type TextFacts = {
    embeddedAudio: ReturnType<typeof firstEmbeddedAudio>;
    audioMarkdown: boolean;
    plainContent: string;
    fullPreview: string;
    hasDrawing: boolean;
    drawingSvg: string | null;
    meaningful: boolean;
};
const TEXT_FACTS_MAX = 600;
const textFactsCache = new Map<string, TextFacts>();
const textFactsOf = (content: string): TextFacts => {
    const known = textFactsCache.get(content);
    if (known) return known;
    const basePreview = richContentToPreviewText(content);
    const hasDrawing = content.includes(DRAWING_MARKER);
    const facts: TextFacts = {
        embeddedAudio: firstEmbeddedAudio(content),
        audioMarkdown: /!\[audio\]\(.*?\)/.test(content),
        plainContent: richContentToPlainText(content),
        // A checklist with ticked items is read further, so moving those items
        // to the end does not hide unticked ones that come after them.
        fullPreview: basePreview.includes('☑')
            ? uncheckedFirst(richContentToPreviewText(content, 40, 1200))
            : basePreview,
        hasDrawing,
        drawingSvg: hasDrawing ? firstDrawingSvg(content) : null,
        meaningful: hasMeaningfulRichContent(content),
    };
    if (textFactsCache.size >= TEXT_FACTS_MAX) {
        const oldest = textFactsCache.keys().next().value;
        if (oldest !== undefined) textFactsCache.delete(oldest);
    }
    textFactsCache.set(content, facts);
    return facts;
};

/**
 * Date formats by language and kind. toLocale*String built a new formatter
 * for every call (each card, each draw); the result is the same.
 */
type DateKind = 'time' | 'dayMonth' | 'dayMonthYear';
const DATE_OPTIONS: Record<DateKind, Intl.DateTimeFormatOptions> = {
    time: { hour: '2-digit', minute: '2-digit', hour12: false },
    dayMonth: { day: 'numeric', month: 'short' },
    dayMonthYear: { day: 'numeric', month: 'short', year: 'numeric' },
};
const dateFormatters = new Map<string, Intl.DateTimeFormat | null>();
const formatCardDate = (date: Date, locale: string | undefined, kind: DateKind): string => {
    const cacheKey = `${locale ?? ''}|${kind}`;
    let formatter = dateFormatters.get(cacheKey);
    if (formatter === undefined) {
        try {
            formatter = new Intl.DateTimeFormat(locale, DATE_OPTIONS[kind]);
        } catch {
            formatter = null;
        }
        dateFormatters.set(cacheKey, formatter);
    }
    if (formatter) {
        try {
            return formatter.format(date);
        } catch {
            // Fall through to the one-off format below.
        }
    }
    return kind === 'time'
        ? date.toLocaleTimeString(locale, DATE_OPTIONS[kind])
        : date.toLocaleDateString(locale, DATE_OPTIONS[kind]);
};

interface NoteCardProps {
    note: Note;
    /** Called with the card's note, so the list can pass one function to every card (memo). */
    onPress: (note: Note) => void;
    onLongPress?: (note: Note) => void;
    isSelectionMode?: boolean;
    isSelected?: boolean;
    /** Search words to mark in the title and preview. */
    highlightTerms?: string[];
    /** A recording in this note still has no text: where it is (utils/recordingStatus). */
    recordingStatus?: RecordingStatus | null;
}

// Memoised: the list passes stable props, so a card draws again only when its
// own note, selection, search or recording status changes.
export const NoteCard = React.memo(({ note, onPress, onLongPress, isSelectionMode = false, isSelected = false, highlightTerms, recordingStatus }: NoteCardProps) => {
    const { t, i18n } = useTranslation();
    // Dates follow the app language, not the device's.
    const dateLocale = i18n.language || undefined;
    const { mode } = useEncryption();
    const activeChild = note.improvements?.find(imp => imp.is_active);
    // AI-written titles can still carry markdown; a card renders plain text.
    // A name the user gave a version labels that version, not the note.
    const activeChildTitle = userVariantName(activeChild?.title)
        ? ''
        : stripStoredTitleMarkdown(plainVariantTitle(activeChild?.title));
    let content = note.content || '';
    const storageScope = note.storage_scope ?? 'sync';
    
    // With end-to-end encryption on, every synced note is encrypted: a lock on
    // each card says nothing new. Settings shows that state once. The lock
    // stays for content still sealed with a master key (it cannot be read yet).
    const isEncrypted = mode !== 'e2ee' && (
        (typeof content === 'string' && isMasterCiphertext(content)) ||
        (typeof note.title === 'string' && isMasterCiphertext(note.title)));

    // Check if there is an active improvement (active child note)
    if (note.improvements && note.improvements.length > 0) {
        if (activeChild && activeChild.content) {
            content = activeChild.content;
        }
    }

    // Determine if audio is present (flag or check content)
    const facts = textFactsOf(content);
    const embeddedAudio = facts.embeddedAudio;
    const hasAudio = note.has_audio || !!embeddedAudio || facts.audioMarkdown;

    const plainContent = facts.plainContent;

    const buildTitle = () => {
        // The note keeps one title across its versions; a version's own title
        // is only used when the note has none.
        if (note.title && note.title.trim().length > 0) return stripStoredTitleMarkdown(note.title);
        if (activeChildTitle) return activeChildTitle;

        return deriveAutoTitleFromPlainText(plainContent);
    };

    // Extract title
    const title = buildTitle();

    // None of this phone's keys opens it: a lock and plain words, never "[Encrypted]".
    const unreadable = isUnreadableNote(note);
    const explainUnreadable = () => {
        appAlert(
            t('notes.lockedNote', 'Locked note'),
            t('notes.lockedNoteText', 'This note was locked with a key that is no longer on this phone, so it can’t be opened here. If it was synced, you can still open it on your other devices.'),
        );
    };

    // Line breaks and checklist state survive, so a list reads as a list
    // (ticked items of a checklist go last: see textFactsOf).
    const fullPreview = facts.fullPreview;
    // An untitled note's title is its first line; don't print that line twice.
    const hasStoredTitle = !!activeChildTitle || !!note.title?.trim();
    // Every card reads the same way: a bold first line, then grey text. An
    // untitled note's first line takes the title's place; an untitled
    // checklist shows only its items.
    const { mode: previewMode, leadLine, previewString } = layoutCardPreview(fullPreview, title, hasStoredTitle);
    const titleIsCutFirstLine = previewMode === 'lead';
    const isChecklistOnly = previewMode === 'list';

    // Format date nicely
    const formatDate = (dateString: string) => {
        const date = new Date(dateString);
        const now = new Date();

        const isToday = date.getDate() === now.getDate() &&
            date.getMonth() === now.getMonth() &&
            date.getFullYear() === now.getFullYear();

        const isThisYear = date.getFullYear() === now.getFullYear();

        if (isToday) {
            return formatCardDate(date, dateLocale, 'time');
        } else if (isThisYear) {
            return formatCardDate(date, dateLocale, 'dayMonth');
        } else {
            return formatCardDate(date, dateLocale, 'dayMonthYear');
        }
    };

    // Ticked items past the card's lines fold into "+N checked", like Keep.
    const previewLineBudget = titleIsCutFirstLine || isChecklistOnly ? 5 : 4;
    const previewLines = previewString ? previewString.split('\n') : [];
    const hiddenLines = previewLines.slice(previewLineBudget - 1);
    const foldedChecked = previewLines.length > previewLineBudget
        && hiddenLines.every(line => CHECKED_LINE.test(line))
        ? hiddenLines.length
        : 0;
    const shownPreviewLines = foldedChecked ? previewLines.slice(0, previewLineBudget - 1) : previewLines;
    // Found further down than the card shows: the matching line is added, so a
    // result says why it was found (as in Notes and Bear).
    const matchSnippet = useMemo(() => {
        if (!highlightTerms || highlightTerms.length === 0) return null;
        // Roughly what fits on a card: the bold line and the first ~120 characters after it.
        const visible = [titleIsCutFirstLine ? leadLine : title, shownPreviewLines.join('\n').slice(0, 120)].join('\n');
        return searchSnippet(plainContent, highlightTerms, visible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [highlightTerms, plainContent, title, leadLine, titleIsCutFirstLine, previewString]);

    /** A preview line with its #tags coloured; a ticked item is struck through and muted. */
    // What the search found is marked, as in Notes and Bear (P3-13).
    const highlighted = (text: string, key: string | number) => {
        if (!highlightTerms || highlightTerms.length === 0) return text;
        const pieces = splitSearchHighlights(text, highlightTerms);
        if (pieces.length === 1 && !pieces[0].match) return text;
        return (
            <React.Fragment key={key}>
                {pieces.map((piece, index) => (
                    piece.match
                        ? <Text key={index} style={styles.searchMatch}>{piece.text}</Text>
                        : piece.text
                ))}
            </React.Fragment>
        );
    };
    const renderLine = (line: string, key: string | number) => {
        const checked = line.match(CHECKED_LINE);
        const body = checked ? checked[3] : line;
        const parts = splitTags(body).map((part, index) => (
            part.tag
                ? <Text key={index} style={styles.tagText}>{highlighted(part.text, index)}</Text>
                : highlighted(part.text, index)
        ));
        if (!checked) return <React.Fragment key={key}>{parts}</React.Fragment>;
        return (
            <Text key={key} style={styles.checkedItem}>
                {checked[1]}{checked[2]}<Text style={styles.checkedItemText}>{parts}</Text>
            </Text>
        );
    };

    const isEmpty = !title && !facts.meaningful;
    const isVoiceOnly = !title && !!hasAudio;
    // A recording kept although only silence was heard: a flat line, not a made-up waveform.
    const isSilentRecording = useIsRecordingSilent(isVoiceOnly ? (note.audio_file_path || embeddedAudio?.path) : null);
    // A handwritten note has no text to show: say what it is instead of an empty card.
    const hasDrawing = facts.hasDrawing;
    const isDrawingOnly = !isVoiceOnly && hasDrawing && !title && !fullPreview.trim();
    // A thumbnail shows what is drawn; the stored preview picture is reused.
    const drawingSvg = facts.drawingSvg;
    // From stored metadata only; the recording rows fill in for notes synced without audio_duration.
    const voiceDuration = hasAudio ? formatVoiceDuration(pickVoiceDuration({
        noteDuration: note.audio_duration,
        embeddedDuration: embeddedAudio?.duration,
        audioPath: note.audio_file_path || embeddedAudio?.path,
        recordings: note.voice_files,
    })) : '';

    // When the text last changed, not when it was last pinned or switched.
    const dateLabel = formatDate(contentDateOf(note));
    // Says plainly that the audio is kept, so a card without text never looks lost or stuck.
    const recordingStatusLabel = !unreadable && recordingStatus ? {
        transcribing: t('recordingStatus.card.transcribing', 'Transcribing…'),
        waitingNetwork: t('recordingStatus.card.waitingNetwork', 'Waiting for network · audio saved'),
        failed: t('recordingStatus.card.failed', 'Couldn’t transcribe · audio saved'),
        needsModel: t('recordingStatus.card.needsModel', 'Audio saved · speech model needed'),
        awaitingNote: t('recordingStatus.card.awaitingNote', 'Text ready · open the note to add it'),
        audioOnly: t('recordingStatus.card.audioOnly', 'Audio saved · no text yet'),
        queued: t('recordingStatus.card.queued', 'Audio saved · open for text'),
    }[recordingStatus] : '';
    // Transcribed, but nothing came back (silence, or speech nobody could make out):
    // said on the card, so the recording does not look forgotten.
    const noSpeechLabel = !unreadable && !recordingStatus && isSilentRecording
        ? t('recordingStatus.card.noSpeech', 'No speech recognized · audio saved')
        : '';
    const voiceLabel = [
        t('notes.voiceRecording'),
        voiceDuration,
        noSpeechLabel || (isSilentRecording ? t('voice.noSpeechInRecording', 'No speech in this recording') : ''),
        recordingStatusLabel,
    ].filter(Boolean).join(', ');
    // Read aloud without the box glyphs; a ticked item says so.
    const spokenLine = (line: string) => {
        const text = line.replace(/^\s*[☐☑]\s*/, '').trim();
        return CHECKED_LINE.test(line) ? `${text}, ${t('a11y.checked', 'checked')}` : text;
    };
    // One spoken summary for the whole card: what it is first ("Voice
    // recording, 0:18", "Drawing" or its text), then its date and badges.
    const cardLabel = [
        unreadable ? t('notes.lockedNote', 'Locked note') : isVoiceOnly ? voiceLabel : isDrawingOnly ? t('notes.drawing', 'Drawing') : isChecklistOnly ? '' : spokenLine(titleIsCutFirstLine ? leadLine : title),
        !unreadable && !isEmpty && previewString && (titleIsCutFirstLine || isChecklistOnly || previewString !== title)
            ? shownPreviewLines.map(spokenLine).filter(Boolean).join(', ').slice(0, 200)
            : '',
        foldedChecked ? t('notes.checkedMore', '+{{count}} checked', { count: foldedChecked }) : '',
        hasAudio && !isVoiceOnly ? voiceLabel : '',
        hasDrawing && !isDrawingOnly ? t('notes.drawing', 'Drawing') : '',
        dateLabel,
        note.is_protected ? t('a11y.protected', 'Protected note') : isEncrypted ? t('a11y.encrypted', 'End-to-end encrypted') : '',
        storageScope === 'local_only' ? t('a11y.onThisPhoneOnly', 'Only on this device') : '',
        note.is_pinned ? t('a11y.pinned', 'Pinned') : '',
    ].map(part => part.trim()).filter(Boolean).join(', ');

    // The card sinks slightly under the finger, like Keep and Apple Notes.
    const pressScale = useRef(new Animated.Value(1)).current;
    const animatePress = (toValue: number) => {
        Animated.spring(pressScale, { toValue, useNativeDriver: true, speed: 40, bounciness: 4 }).start();
    };

    return (
        <Pressable
            onPress={unreadable && !isSelectionMode ? explainUnreadable : () => onPress(note)}
            onLongPress={onLongPress ? () => onLongPress(note) : undefined}
            delayLongPress={350}
            onPressIn={() => animatePress(0.98)}
            onPressOut={() => animatePress(1)}
            accessibilityRole="button"
            accessibilityLabel={cardLabel}
            accessibilityState={isSelectionMode ? { selected: isSelected } : undefined}
        >
        <Animated.View style={[styles.card, { transform: [{ scale: pressScale }] }]}>
            {isSelectionMode && (
                <View style={styles.selectionIndicator}>
                    <View style={[styles.checkbox, isSelected && styles.checkboxSelected]}>
                        {isSelected && (
                            <MaterialIcons name="check" size={16} color={colors.onPrimary} />
                        )}
                    </View>
                </View>
            )}
            <View style={styles.content}>
                {unreadable ? (
                    <View style={[styles.voiceRow, isSelectionMode && { paddingEnd: 28 }]}>
                        <View style={styles.lockedIcon}>
                            <MaterialIcons name="lock-outline" size={18} color={colors.textSecondary} />
                        </View>
                        <Text style={[styles.drawingLabel, styles.lockedLabel]} numberOfLines={3}>{t('notes.lockedNote', 'Locked note')}</Text>
                    </View>
                ) : isVoiceOnly ? (
                    // A recording without text yet: show it as audio (icon, wave,
                    // length) instead of a placeholder title in any language.
                    <View
                        style={[styles.voiceRow, isSelectionMode && { paddingEnd: 28 }]}
                        accessible
                        accessibilityLabel={voiceLabel}
                    >
                        <View style={styles.voiceIcon}>
                            <MaterialIcons name="mic" size={18} color={colors.primary} />
                        </View>
                        <View style={styles.voiceWave}>
                            {isSilentRecording
                                ? <View style={styles.voiceFlatLine} />
                                : VOICE_WAVE.map((height, index) => (
                                    <View key={index} style={[styles.voiceBar, { height }]} />
                                ))}
                        </View>
                        {voiceDuration ? <Text style={styles.voiceDuration} maxFontSizeMultiplier={TITLE_MAX_SCALE}>{voiceDuration}</Text> : null}
                    </View>
                ) : isDrawingOnly && drawingSvg ? (
                    // Full width in selection mode too: the checkbox sits over its corner
                    // instead of narrowing (and re-cropping) the picture.
                    <View accessible accessibilityLabel={t('notes.drawing', 'Drawing')}>
                        <DrawingThumbnail svg={drawingSvg} />
                    </View>
                ) : isDrawingOnly ? (
                    <View style={[styles.voiceRow, isSelectionMode && { paddingEnd: 28 }]}>
                        <View style={styles.voiceIcon}>
                            <MaterialIcons name="gesture" size={18} color={colors.primary} />
                        </View>
                        <Text style={styles.drawingLabel}>{t('notes.drawing', 'Drawing')}</Text>
                    </View>
                ) : titleIsCutFirstLine ? (
                    <Text style={[styles.title, textAlignFor(leadLine), isSelectionMode && { paddingEnd: 28 }]} numberOfLines={3}>
                        {renderLine(leadLine, 'lead')}
                    </Text>
                ) : isChecklistOnly ? null : (
                    <Text style={[styles.title, textAlignFor(title), isSelectionMode && { paddingEnd: 28 }]} numberOfLines={2}>
                        {title ? highlighted(title, 'title') : ' '}
                    </Text>
                )}
                {(!unreadable && !isEmpty && previewString && (titleIsCutFirstLine || isChecklistOnly || previewString !== title)) && (
                    <>
                        <Text
                            style={[styles.preview, isChecklistOnly && styles.checklistPreview, textAlignFor(previewString), isChecklistOnly && isSelectionMode && { paddingEnd: 28 }]}
                            numberOfLines={foldedChecked ? previewLineBudget - 1 : previewLineBudget}
                        >
                            {shownPreviewLines.map((line, index) => (
                                <React.Fragment key={index}>
                                    {index > 0 ? '\n' : null}
                                    {renderLine(line, index)}
                                </React.Fragment>
                            ))}
                        </Text>
                        {foldedChecked > 0 && (
                            <Text style={[styles.preview, styles.checkedMore, textAlignFor(previewString)]} numberOfLines={1}>
                                {t('notes.checkedMore', '+{{count}} checked', { count: foldedChecked })}
                            </Text>
                        )}
                    </>
                )}
                {!unreadable && matchSnippet ? (
                    <Text style={[styles.preview, styles.matchSnippet, textAlignFor(matchSnippet)]} numberOfLines={2}>
                        {highlighted(matchSnippet, 'match')}
                    </Text>
                ) : null}
                {drawingSvg && !isDrawingOnly && <DrawingThumbnail svg={drawingSvg} />}
                {noSpeechLabel ? (
                    <View style={styles.recordingStatus} importantForAccessibility="no-hide-descendants">
                        <MaterialIcons name="voice-over-off" size={14} color={colors.textSecondary} />
                        <Text style={styles.recordingStatusText} numberOfLines={2}>{noSpeechLabel}</Text>
                    </View>
                ) : null}
                {recordingStatus && recordingStatusLabel ? (
                    <View style={styles.recordingStatus} importantForAccessibility="no-hide-descendants">
                        <MaterialIcons
                            name={RECORDING_STATUS_ICON[recordingStatus]}
                            size={14}
                            color={recordingStatus === 'failed' ? colors.error : colors.textSecondary}
                        />
                        <Text style={[styles.recordingStatusText, recordingStatus === 'failed' && styles.recordingStatusFailed]} numberOfLines={2}>
                            {recordingStatusLabel}
                        </Text>
                    </View>
                ) : null}
            </View>
            <View style={styles.footer}>
                <Text style={styles.date} maxFontSizeMultiplier={TITLE_MAX_SCALE}>{dateLabel}</Text>
                <View style={styles.iconsRow}>
                    {!!hasAudio && !isVoiceOnly && (
                        // A note with text and a recording says so, with its length.
                        <View
                            style={styles.audioChip}
                            accessible
                            accessibilityLabel={voiceLabel}
                        >
                            <MaterialIcons name="mic-none" size={14} color={colors.textSecondary} />
                            {voiceDuration ? <Text style={styles.audioChipText} maxFontSizeMultiplier={TITLE_MAX_SCALE}>{voiceDuration}</Text> : null}
                        </View>
                    )}
                    {hasDrawing && !drawingSvg && !isDrawingOnly && (
                        <MaterialIcons name="gesture" size={15} color={colors.textTertiary} style={styles.footerIcon} accessibilityLabel={t('notes.drawing', 'Drawing')} />
                    )}
                    {note.is_protected ? (
                        <MaterialIcons name="shield" size={14} color={colors.textTertiary} style={styles.footerIcon} accessibilityLabel={t("a11y.protected", "Protected note")} />
                    ) : !!isEncrypted && (
                        <MaterialIcons name="lock-outline" size={14} color={colors.textTertiary} style={styles.footerIcon} accessibilityLabel={t("a11y.encrypted", "End-to-end encrypted")} />
                    )}
                    {storageScope === 'local_only' && (
                        <MaterialIcons name="smartphone" size={14} color={colors.textTertiary} style={styles.footerIcon} accessibilityLabel={t("a11y.onThisPhoneOnly", "Only on this device")} />
                    )}
                    {!!note.is_pinned && (
                        <MaterialIcons name="push-pin" size={14} color={colors.textSecondary} style={styles.footerIcon} accessibilityLabel={t('a11y.pinned', 'Pinned')} />
                    )}
                </View>
            </View>
            {/* Drawn over the card's edge, so selecting it does not shift the content. */}
            {isSelected && <View style={styles.selectedOutline} pointerEvents="none" />}
        </Animated.View>
        </Pressable>
    );
});
NoteCard.displayName = 'NoteCard';

const styles = createStyles(() => ({
    // Flat paper cards: a hairline edge in light, a lighter surface in dark.
    card: {
        backgroundColor: colors.surface,
        borderRadius: 14,
        marginBottom: spacing.s,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.surface : colors.border,
        position: 'relative',
    },
    selectedOutline: {
        position: 'absolute',
        top: -StyleSheet.hairlineWidth,
        left: -StyleSheet.hairlineWidth,
        right: -StyleSheet.hairlineWidth,
        bottom: -StyleSheet.hairlineWidth,
        borderRadius: 14,
        borderWidth: 2,
        borderColor: colors.primary,
        zIndex: 11,
    },
    selectionIndicator: {
        position: 'absolute',
        top: spacing.s,
        right: spacing.s,
        zIndex: 10,
    },
    checkbox: {
        width: 22,
        height: 22,
        borderRadius: 11,
        borderWidth: 1.5,
        borderColor: colors.borderHover,
        backgroundColor: colors.surface,
        justifyContent: 'center',
        alignItems: 'center',
    },
    checkboxSelected: {
        backgroundColor: colors.primary,
        borderColor: colors.primary,
    },
    content: {
        paddingHorizontal: 14,
        paddingTop: 14,
        paddingBottom: spacing.s,
    },
    title: {
        fontSize: 16,
        fontWeight: '600',
        marginBottom: 4,
        color: colors.text,
        lineHeight: 21,
        letterSpacing: -0.2,
    },
    preview: {
        fontSize: 14,
        lineHeight: 20,
        color: colors.textSecondary,
    },
    // Without a title the items are the note: body colour, a touch larger.
    checklistPreview: {
        fontSize: 15,
        lineHeight: 22,
        color: colors.text,
    },
    tagText: {
        color: colors.primary,
    },
    checkedItem: {
        color: colors.textTertiary,
        fontWeight: '400',
    },
    checkedItemText: {
        textDecorationLine: 'line-through',
    },
    checkedMore: {
        color: colors.textTertiary,
        marginTop: 2,
    },
    // Large text: the date and the badges wrap onto two lines instead of
    // overlapping (UX review 2026-11-20, P2-16).
    searchMatch: {
        backgroundColor: colors.primaryLight,
        color: colors.text,
    },
    footer: {
        paddingHorizontal: 14,
        paddingBottom: 12,
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
        alignItems: 'center',
        columnGap: spacing.s,
        rowGap: 4,
    },
    iconsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginStart: 'auto',
    },
    footerIcon: {
        marginStart: 4,
    },
    date: {
        flexShrink: 1,
        fontSize: 12,
        color: colors.textTertiary,
    },
    voiceRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        paddingVertical: 2,
    },
    voiceIcon: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primaryLight,
    },
    lockedIcon: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.backgroundSecondary,
    },
    lockedLabel: {
        flex: 1,
        flexShrink: 1,
        color: colors.textSecondary,
    },
    voiceWave: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 2,
        height: 22,
        overflow: 'hidden',
    },
    matchSnippet: {
        marginTop: 4,
        color: colors.textSecondary,
    },
    voiceFlatLine: {
        flex: 1,
        height: 2,
        borderRadius: 1,
        backgroundColor: colors.textTertiary,
    },
    voiceBar: {
        width: 2.5,
        borderRadius: 2,
        backgroundColor: colors.textTertiary,
    },
    recordingStatus: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        marginTop: spacing.s,
    },
    recordingStatusText: {
        flexShrink: 1,
        fontSize: 12,
        lineHeight: 16,
        color: colors.textSecondary,
    },
    recordingStatusFailed: {
        color: colors.error,
    },
    audioChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        paddingHorizontal: 7,
        minHeight: 22,
        paddingVertical: 1,
        borderRadius: 999,
        backgroundColor: colors.backgroundSecondary,
    },
    audioChipText: {
        fontSize: 12,
        fontWeight: '500',
        color: colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
    drawingLabel: {
        fontSize: 15,
        fontWeight: '500',
        color: colors.text,
    },
    voiceDuration: {
        fontSize: 14,
        fontWeight: '500',
        color: colors.text,
        fontVariant: ['tabular-nums'],
    },
}));
