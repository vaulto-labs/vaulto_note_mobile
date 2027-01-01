import { noteShortcuts, shortcutLabel } from '../services/noteShortcuts';
import { dailyNudgeAnswered, noteTranscribed, noteTranscriptionFailed, reminderAsked } from '../services/returnPrompts';
import { isDailyNudgeOn, offerDailyNudge } from '../services/dailyNudges';
import { claimFirstAiCard } from '../services/firstAiCard';
import { FirstAiCard, type FirstAiCardModel } from '../components/FirstAiCard';
import { runFirstAiCardPass } from '../utils/firstAiCard';
import { useTranslation } from 'react-i18next';
import React, { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect, memo } from 'react';
import {
    View,
    TextInput,
    TouchableOpacity,
    ActivityIndicator,
    ScrollView,
    KeyboardAvoidingView,
    Platform,
    StyleSheet,
    Modal,
    TouchableWithoutFeedback,
    Keyboard,
    Dimensions,
    Animated,
    AppState,
    Linking,
    useWindowDimensions,
} from 'react-native';
import { Text } from '../components/AppText';
import { editorTextSize, TEXT_MAX_SCALE, TITLE_MAX_SCALE } from '../utils/textScale';
import type { AlertButton } from 'react-native';
import * as Sharing from 'expo-sharing';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import { Sound } from '../services/audioPlayback';
import { shareText } from '../services/shareText';
import { captureRef } from 'react-native-view-shot';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import DraggableFlatList, { RenderItemParams, ScaleDecorator } from 'react-native-draggable-flatlist';
import { RichTextEditor, RichTextEditorHandle } from '../components/RichTextEditor';
import { AudioEmbedControlPayload } from '../components/richTextAudioBridge';
import { CommonActions, useFocusEffect, useNavigation, useRoute, RouteProp } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { RootStackParamList } from '../navigation/types';
import { useNotesContext } from '../contexts/NotesContext';
import { syncService } from '../services/SyncService';
import { audioSyncRefused } from '../services/syncSelection';
import { megabytes } from '../utils/audioSizeLimit';
import { useAuth } from '../hooks/useAuth';
import { ScreenContainer } from '../components/ScreenContainer';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { typography } from '../theme/typography';
import { VoiceRecorder } from '../components/VoiceRecorder';
import { getLocalWhisperModelStatus, LOCAL_WHISPER_YIELDED, startRealtimeDictation, subscribeLocalWhisperModelDownloaded } from '../services/LocalWhisperService';
import { finishIntake, isIntakeInFlight, recordIntake, releaseIntake } from '../services/recordingIntake';
import { requestPendingTranscriptionRetry } from '../services/pendingTranscriptionRetry';
import { LocalWhisperDownloadModal } from '../components/LocalWhisperDownloadModal';
import { AudioPlayer } from '../components/AudioPlayer';
import { DeleteConfirmationDialog } from '../components/DeleteConfirmationDialog';
import { VersionsSheet, VersionListItem } from '../components/VersionsSheet';
import { TasksSheet, TaskSheetItem } from '../components/TasksSheet';
import { endFirstTextActions, FirstTextActions, hideFirstTextActionsFor } from '../components/FirstTextActions';
import { ListenSheet } from '../components/ListenSheet';
import type { PhraseAudio } from '../hooks/usePhrasePlayer';
import {
    findQuoteLink,
    linkTextToRecordings,
    parseTimings,
    timingsFromTranscription,
    type TimingSourceRecording,
} from '../utils/phraseTiming';
import {
    checklistTitlesFromMarkdown,
    googleCalendarUrl,
    isTaskInNote,
    taskToCalendarEvent,
    tasksToChecklistMarkdown,
    type ExtractedTask,
} from '../utils/taskExtraction';
import type { NoteMoment } from '../utils/noteReminder';
import { markdownToTiptapHtml } from '../utils/tiptapMarkdownAdapter';
import { CompareVersionsModal } from '../components/CompareVersionsModal';
import {
    compareBasesFor,
    defaultImproveSource,
    parentStepsOfLabel,
    resolveVersionSource,
} from '../utils/versionLineage';
import { loadVersionSources, recordVersionSource } from '../services/versionSources';
import { IMPROVE_LABEL_MAX_FONT_SCALE, editorHeaderLayout } from '../utils/toolbarLayout';
import { UNDO_WINDOW_MS, UndoSnackbar } from '../components/UndoSnackbar';
import { announceNotice, readableTimeout } from '../utils/screenReader';
import { notesPendingDelete } from '../utils/notesPendingDelete';

import { AudioService, AudioRecording } from '../services/AudioService';
import { openRecording } from '../services/openRecording';
import { forgetSilentRecording, markRecordingSilent, silentRecordingPaths } from '../services/silentRecordings';
import { currentLocalOwner } from '../utils/localOwner';
import { isUnreadableNote } from '../utils/unreadableNote';
import { beginTranscription, enqueuePendingTranscription, getPendingTranscriptions, getRestoredTranscripts, handOffTranscript, hasHandedOffTranscript, isRecordingLocked, markNoteOpen, markPendingTranscriptionFailed, markTranscriptRestored, removePendingTranscription, subscribeHandedOffTranscripts, tryLockRecording } from '../services/pendingTranscriptions';
import { deliverTranscriptAfterLeaving, takeTranscriptForNote } from '../services/handedOffTranscripts';
import { bodyHasTranscript, isBackgroundRetryable, isLimitOrAuthFailure, mayPostponeNoteRetry, pendingEntryAction, queuePollDelay, retriedOnNoteOpen, transcriptsToRestore } from '../utils/pendingRetryPlan';
import { isAudioRejected } from '../utils/audioRejected';
import { usePendingTranscriptions } from '../hooks/useRecordingStatus';
import { usePhoneModelComing } from '../hooks/usePhoneTranscription';
import { isPhoneModelComing } from '../services/phoneTranscription';
import { exceedsCloudAudioLimit } from '../utils/cloudAudioLimit';
import { initialRecordingFailure, noteRecordingStatuses, recordingFailureFor } from '../utils/recordingStatus';
import { useSettledVisibility } from '../components/statusPill';
import { persistMeetingParts, transcribeMeetingParts, type MeetingTranscriptionResult } from '../services/meetingTranscription';
import { getMeetingPartial, removeMeetingPartial, saveMeetingPart } from '../services/meetingPartialStore';
import { applyMeetingPartial, completeMeetingPartial, type MeetingPartialNote } from '../services/meetingPartialFlow';
import { transcribeAudio, processVoiceNote, isOnDeviceTranscriptionActive, isLocalSpeechReady, isLocalSpeechModelDownloaded, isSpeechModelMissing, isCloudTranscriptionAllowed, ON_DEVICE_MODEL_REQUIRED, AUDIO_TOO_LONG_FOR_CLOUD, type TranscriptionResult } from '../services/TranscriptionService';
import { hasSharedAudioKeepAlive, holdTranscriptionKeepAlive, releaseSharedAudioKeepAlive, shouldKeepAliveForRecording } from '../services/transcriptionForeground';
import { watchTranscriptionForResume } from '../services/transcriptionResume';
import { drawingFingerprint, saveDrawingCheckpoint, type DrawingCheckpoint } from '../services/drawingCheckpointStore';
import { bindInkRecording, inkRecoveryOf } from '../services/inkRecovery';
import { forgetInkRecovery } from '../services/inkRecoveryCleanup';
import { readInkRecoveryLink } from '../services/inkRecoveryLink';
import { fileNameOf } from '../utils/recordingRecovery';
import { getCryptoMode } from '../crypto/encryption';
import { saveVoiceRecordingLocal, getVoiceRecordingsLocal, deleteVoiceRecordingLocal, queueNoteAudioDelete, isAudioFileInUse, getNoteById, getNoteAudioMark, getNoteSyncMetaByIdLocal, noteHasVoiceRecordings } from '../services/DatabaseService';
import { shareNoteAudio } from '../services/notesTransfer';
import { pickNoteAudioFiles, shareAudioProblem } from '../utils/noteTransferFormat';
import { pickPlayableRecording } from '../utils/playableRecording';
import { getLocalLLMModelStatus, isLocalLLMRuntimeAvailable } from '../services/LocalLLMService';
import { Note, NotePrivacy, StorageScope, VoiceRecording } from '../api/notes';
import * as Haptics from 'expo-haptics';

import {
    improveText,
    loadImprovementOptions,
    optionExpectsJson,
    saveImprovementOptions,
    AIImprovementOption,
    DEFAULT_IMPROVEMENT_OPTIONS,
    ensureTemplateHasPlaceholder,
    extractTasks,
    extractGistAndTasks,
} from '../services/AIService';
import { isDeviceAgentCandidate, isDeviceAgentReady, resolveVoiceAgentRoute, VoiceAgentRoute } from '../services/voiceAgent';
import {
    AIProvider,
    getTranscriptionEnabled,
    getFontSize,
    setFontSize,
    getAutoScalingEnabled,
    setAutoScalingEnabled,
    getChecklistScaleLocks,
    peekTextAppearance,
    setChecklistScaleLock,
    getTranscriptionLanguage,
    getOnDeviceOfferShown,
    setOnDeviceOfferShown,
    incrementRecordingsCount,
    setOnDeviceTranscription,
    getOnDeviceTranscription,
    setAIProvider,
    setLocalModelsEnabled,
} from '../utils/storage';
import { MarkdownToolbar, MarkdownFormatType } from '../components/MarkdownToolbar';
import { TextAppearanceModal } from '../components/TextAppearanceModal';
import { AIProcessingIndicator, AIActiveTask } from '../components/AIProcessingIndicator';
import { LimitModal } from '../components/LimitModal';
import { InlineNotice, InlineNoticeAction } from '../components/InlineNotice';
import { editorTransientResultSurface } from '../utils/editorNotifications';
import { isAiLimitKnown, LLM_LIMIT_REASON, noteAccountPlan, takeAiLimitNotice } from '../utils/aiLimitState';
import { isLimitSheetOpen, onLimitReached } from '../utils/limitEvents';
import { clearAuthReturn, rememberAuthReturn } from '../utils/authReturn';
import { looksLikeVoiceCommand, mayBeRequest, shouldHintAiForRequest } from '../utils/voiceCommand';
import { ErrorModal } from '../components/ErrorModal';
import { SignInRequiredModal } from '../components/SignInRequiredModal';
import { getErrorMessage } from '../utils/errorMessage';
import { isGuestSessionUnavailable } from '../utils/guestSession';
import { DRAWING_ENABLED, FIRST_AI_CARD, LOCAL_MODELS_ENABLED, LOCAL_WHISPER_ENABLED } from '../utils/featureFlags';
import { DrawingEditor } from '../drawing/DrawingEditor';
import { DRAWING_MARKER, DrawingDocument, buildDrawingSrc } from '../drawing/drawingEmbeds';
import { drawingHasContent, drawingHtmlAnchor, DrawingHtmlAnchor, drawingIdOf, drawingSrcsIn, parseDrawingSrc, upsertDrawingInHtml } from '../drawing/drawingFormat';
import { generateUUID } from '../utils/uuid';
import {
    deriveTitleFromTranscript,
    titleBesideText,
    extractEmbeddedAudioPaths,
    hasMeaningfulRichContent,
    isEditorEchoOf,
    isUneditedRenderingOf,
    isEditorRenderingOf,
    isRichHtmlContent,
    removeAudioFromRichContent,
    normalizeModelMarkdownForEditor,
    stripTrailingLineSpaces,
    richContentToAgentMarkdown,
    richContentToMarkdown,
    richContentToPlainText,
    richContentToTaskAwarePlainText,
    richContentToReadableText,
    stripAudioEmbedsFromRichContent,
    titleMatchesContextScript,
} from '../utils/richContent';
import { countTags, extractTags, withTagLine } from '../utils/tags';
import { appendSnippetToContent } from '../utils/dictationInsert';
import { createVariantWriteQueue } from '../utils/variantWriteQueue';
import {
    splitTitleHandoffText,
    TITLE_HANDOFF_DUPLICATE_SUBMIT_MS,
    titleHandoffEndsAt,
} from '../utils/titleHandoff';
import {
    isHistoryEchoExpected,
    pushHistoryStep,
    recordHistoryChange,
    resumeHistoryOnSwitch,
    retitleHistory,
    type VariantHistory,
} from '../utils/editHistory';
import { getLocalizedPresetDescription, getLocalizedPresetLabel } from '../i18n/presetLabels';
import { deleteSharedFileLater } from '../services/temporaryFiles';
import { getMicHintSeen, getVersionSwipeHintSeen, setListenTipSeen, setMicHintSeen, setVersionSwipeHintSeen } from '../utils/storage';
import {
    agentOptionIdForMode,
    buildLineageLabel,
    buildVariantDisplayLabels,
    chipTextForLabel,
    customInstructionVersionName,
    englishStepName,
    markUserVariantName,
    variantTitleAfterAction,
    voiceEditVersionName,
    plainVariantTitle,
    userVariantName,
    PREVIOUS_ORIGINAL_OPTION_ID,
    storedStepLabelOf,
    variantIconFor,
} from '../i18n/variantLabels';
import {
    countChecklistItems,
    resolveChecklistScaleForContent,
} from '../utils/checklistScale';
import { buildAudioEmbedHtml } from '../utils/audioEmbeds';
import { applyAgentTicksInPlace, normalizeChecklistCommandText, resolveDirectChecklistCheckFallback, transcriptMentionsChecklistItem } from '../utils/checklistVoiceCommand';
import { applyInstantChange, instantNoteChange, instantVoicePass } from '../utils/instantVoice';
import { useOfLiveWords } from '../utils/liveWords';
import { spokenReminderLine, type SpokenReminder } from '../utils/spokenReminder';
import { capitalizeItem, cleanDictation, type DictatedList } from '../utils/dictationCleanup';
import { shouldAutoCleanEmptyNote } from '../utils/emptyNote';
import { saveThenProceed } from '../utils/saveThenProceed';
import { createAutosaveRetry } from '../utils/autosaveRetry';
import { isLocalSaveError } from '../utils/localSaveError';
import { createUnsavedWrites } from '../utils/unsavedWrites';
import { isOpenText, isSameText, isSameTitle, mergeNoteText, openTextOf, type OpenText } from '../utils/openNoteText';
import { createThenCatchUp, waitWhile } from '../utils/createThenCatchUp';
import { editorFlushTimeoutMs } from '../utils/keyboardPrimer';
import { sanitizeDisplayLabel, stripStoredTitleMarkdown } from '../utils/markdownUtils';
import { MarkdownPreview } from '../components/MarkdownPreview';
import { createStyles } from '../theme/createStyles';
import { useTheme } from '../theme/ThemeContext';
import { haptics } from '../utils/haptics';
import { rtlFlip } from '../i18n/direction';
import { getEffectiveAIProvider } from '../services/effectiveProvider';
import { canUseDeviceModel, cloudOrDevice, isCloudFailure, isStopped, stoppedError } from '../services/aiFallback';
import { findPlainTasks } from '../utils/plainTasks';
import { getAIProvider, getDictationCleanupEnabledCached, getVoiceCommandsEnabledCached, storage } from '../utils/storage';
import { getOfflineStatus } from '../services/offlineMode';
import { cloudOffBeforeTranscribing, cloudWaitRetryRoute, isCloudOff } from '../utils/cloudRefusal';
import { isOnDeviceAIOnly, useOnDeviceAIOnly } from '../utils/onDeviceOnly';
import { getCloudAIEnabled, isCloudAIAllowed, setCloudAIEnabled, subscribeCloudAIEnabled } from '../services/cloudAIConsent';
import { isDeviceOffline } from '../utils/connectivity';
import { decideUploadBeforeEncrypt, showsTextAtAnswer, startUploadThenSave, whenAnswered } from '../utils/uploadBeforeEncrypt';
import { isTranscriptionTransportFailure } from '../utils/transportFailure';
import { contentDateOf } from '../utils/contentDate';
import { takeSlowTranscriptionHint } from '../services/localSpeechSpeed';
import NetInfo, { useNetInfo } from '@react-native-community/netinfo';
import { cancelTaskReminder, getNoteReminderTitles, notificationsBlocked, scheduleSpokenReminder, scheduleTaskReminder } from '../services/notifications';
import { appAlert } from '../components/AppAlert';
import { formatModelSize } from '../components/OnDeviceModelSection';
import { showMicPermissionDenied } from '../utils/micPermission';
import { isAccountRequiredError, isSessionExpiredError } from '../utils/sessionErrors';
import { needsSignInForAI, type SignInPromptSource } from '../utils/aiSignInPrompt';
import { recordSignInPrompt } from '../services/aiSignInPromptCounts';
import { guestAiCallsLeft, guestAiOffered, guestAiStatus } from '../services/guestAiTrial';
import { guestAiRefusedReason, isGuestAiFeature, type GuestAiFeature, type GuestAiRefusal } from '../utils/guestAiTrial';
import { isUsageLimitError } from '../utils/usageLimitError';
import { linkRecordingAsNoteAudio, noteAudioAfterRecordingDeleted } from '../utils/noteAudioLink';

// Chips stay 40dp tall to keep the row compact; the slop makes the target 48dp.

type NoteEditScreenRouteProp = RouteProp<RootStackParamList, 'NoteEdit'>;
type NoteEditScreenNavigationProp = NativeStackNavigationProp<RootStackParamList, 'NoteEdit'>;
const CUSTOM_AI_UNIVERSAL_ERROR = 'Unable to connect to your Custom AI provider. Check provider API key and provider settings.';
const NEW_NOTE_AUTO_SCALE_DRAFT_ID = '__new_note_auto_scale_draft__';
// Leaving a note whose creation is still running waits for it this long at most.
const LEAVE_CREATE_WAIT_MS = 2500;
/** Meeting parts uploaded at once: an hour (14 parts) in ~5 rounds instead of 14. */
const MEETING_CLOUD_CONCURRENCY = 3;
const FLOATING_MIC_BASE_BOTTOM_OFFSET = spacing.xxl + 20;
const FLOATING_MIC_KEYBOARD_GAP = 28;
const FLOATING_MIC_TOOLBAR_HEIGHT = 44;
const FLOATING_MIC_BUTTON_SIZE = 56;
// Breathing room below the last editor line so it clears the docked toolbar
// (keyboard open) and the Android navigation bar (keyboard closed).
const EDITOR_CONTENT_BOTTOM_GAP = 24;
/** The "sign in and the AI will act on requests" hint shows once per app session. */
// "Sign in to use voice commands" is said once, ever: not on every launch.
let guestRequestHintShown = false;
/** Not sent at all for lack of internet: the queue sends it when the network is back. */
const LATER_WHEN_ONLINE = 'offline';
void getMicHintSeen('guestRequestHint').then((seen) => { if (seen) guestRequestHintShown = true; });

const normalizeTextForComparison = (value: string): string =>
    value.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();

const areTextsEquivalent = (a: string, b: string): boolean =>
    normalizeTextForComparison(a) === normalizeTextForComparison(b);

const insertBlockAtSelection = (
    base: string,
    block: string,
    selection?: { start: number; end: number } | null
): string => {
    const source = base || '';
    const nextBlock = block.trim();
    if (!nextBlock) {
        return source;
    }

    const rawStart = selection?.start ?? source.length;
    const rawEnd = selection?.end ?? rawStart;
    const start = Math.max(0, Math.min(rawStart, source.length));
    const end = Math.max(start, Math.min(rawEnd, source.length));
    const before = source.slice(0, start);
    const after = source.slice(end);
    const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
    const suffix = after.length > 0 && !after.startsWith('\n') ? '\n' : '';

    return `${before}${prefix}${nextBlock}${suffix}${after}`;
};

const normalizeAttachedAudioPath = (value?: string | null): string | null => {
    if (!value) return null;
    let normalized = value.trim();
    // Strip file:// prefix for matching only
    normalized = normalized.replace(/^file:\/\/\/?/, '');
    // Normalize slashes
    normalized = normalized.replace(/\/+/g, '/');
    // Ensure leading slash for absolute paths
    if (!normalized.startsWith('/')) {
        normalized = '/' + normalized;
    }
    return normalized;
};

type MicInputMode = 'agent' | 'force_text';
/** A saved recording transcribed again (Retry, "Transcribe on this phone", the note's own queue). */
type RetryTranscriptionOptions = { silent?: boolean; variantId?: string; micMode?: MicInputMode; segments?: string[]; segmentsEncrypted?: boolean; onDevice?: boolean };
/** Waits before trying a transcription again that broke on the way while online. */
const NETWORK_RETRY_DELAYS_MS = [3000, 8000];

const TODO_LIST_LINE_REGEX = /^\s*[-*]\s*\[(?:[ xX])?\]\s+/m;
const CHECKLIST_ITEM_LINE_REGEX = /^\s*[-*]\s*\[(?:[ xX])?\]\s*(.*)$/;
const STRUCTURED_LIST_LINE_REGEX = /^\s*(?:[-*]\s*\[(?:[ xX])?\]\s+|[-*]\s+|\d+[\.\)]\s+)/;

const stripListMarker = (value: string): string =>
    value
        .replace(/^\s*[-*]\s+/, '')
        .replace(/^\s*\d+[\.\)]\s+/, '')
        .trim();

const normalizeStructuredListLine = (value: string): string =>
    value
        .replace(/^\s*[-*]\s*\[(?:[ xX])?\]\s+/, '')
        .replace(/^\s*[-*]\s+/, '')
        .replace(/^\s*\d+[\.\)]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim()
        // "Call mom tonight." and "call mom tonight" are the same item: a model
        // that adds a full stop must not make the list go in a second time.
        .replace(/[.,;:!?…]+$/u, '')
        .toLocaleLowerCase();

const extractStructuredListLines = (value: string): string[] =>
    (value || '')
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => STRUCTURED_LIST_LINE_REGEX.test(line))
        .map(normalizeStructuredListLine)
        .filter(Boolean);

const hasContiguousLineBlock = (haystack: string[], needle: string[]): boolean => {
    if (needle.length === 0 || haystack.length < needle.length) return false;

    for (let start = 0; start <= haystack.length - needle.length; start += 1) {
        let matched = true;
        for (let offset = 0; offset < needle.length; offset += 1) {
            if (haystack[start + offset] !== needle[offset]) {
                matched = false;
                break;
            }
        }
        if (matched) return true;
    }

    return false;
};

const contentAlreadyContainsStructuredListBlock = (base: string, block: string): boolean => {
    const blockLines = extractStructuredListLines(block);
    if (blockLines.length < 2) return false;

    const comparableBase = isRichHtmlContent(base) ? richContentToPlainText(base) : base;
    const baseLines = (comparableBase || '')
        .split(/\r?\n/)
        .map((line) => normalizeStructuredListLine(line.trimEnd()));

    return hasContiguousLineBlock(baseLines, blockLines);
};

const extractChecklistItemTexts = (content: string): string[] => {
    const comparableContent = isRichHtmlContent(content)
        ? richContentToAgentMarkdown(content)
        : content;

    return (comparableContent || '')
        .split(/\r?\n/)
        .map((line) => {
            const match = line.match(CHECKLIST_ITEM_LINE_REGEX);
            return match ? normalizeChecklistCommandText(match[1] || '') : '';
        })
        .filter(Boolean);
};

/** Checklist items present before a change and gone after it, as written, for the confirmation. */
const removedChecklistItems = (before: string, after: string): string[] => {
    const remaining = new Set(extractChecklistItemTexts(after));
    const comparable = isRichHtmlContent(before) ? richContentToAgentMarkdown(before) : before;
    return (comparable || '')
        .split(/\r?\n/)
        .map((line) => (line.match(CHECKLIST_ITEM_LINE_REGEX)?.[1] || '').trim())
        .filter((text) => text && !remaining.has(normalizeChecklistCommandText(text)));
};

/** The words as they go into the note: cleaned when "Clean up dictation" is on. */
const cleanDictationIfOn = (text: string): string =>
    getDictationCleanupEnabledCached() ? cleanDictation(text) : text;

// By word forms: "купил помидоры" mentions "Купить помидоры".
const transcriptDirectlyMentionsChecklistItem = (content: string, transcript: string): boolean =>
    transcriptMentionsChecklistItem(content, transcript);

const extractListLikeItems = (text: string): string[] => {
    const trimmed = (text || '').trim();
    if (!trimmed) return [];

    if (trimmed.includes('\n')) {
        return trimmed
            .split('\n')
            .map(stripListMarker)
            .filter(Boolean);
    }

    if (trimmed.includes(';')) {
        return trimmed
            .split(';')
            .map(stripListMarker)
            .filter(Boolean);
    }

    if (trimmed.includes(',')) {
        const commaItems = trimmed
            .split(',')
            .map(stripListMarker)
            .filter(Boolean);

        // Commas are common in normal dictation. Treat as list only for compact multi-item phrases.
        const isCompactCommaList =
            commaItems.length >= 3 &&
            commaItems.every((item) => item.length <= 32 && !/[.!?]/.test(item));

        if (isCompactCommaList) {
            return commaItems;
        }
    }

    return [];
};

const looksLikeListDictation = (text: string): boolean => {
    const trimmed = (text || '').trim();
    if (!trimmed) return false;
    if (/^\s*[-*]\s+/.test(trimmed) || /^\s*\d+[\.\)]\s+/.test(trimmed)) return true;
    const items = extractListLikeItems(trimmed);
    return items.length >= 2;
};

const appendDictationToTodoContent = (base: string, dictatedText: string): string => {
    const normalizedBase = (base || '').trimEnd();
    const normalizedDictation = (dictatedText || '').trim();
    if (!normalizedDictation) return normalizedBase;

    // Already items (a list or a reminder heard by the rules): each stays whole, the date
    // with its commas too, and the list's name is not an item.
    const itemLines = normalizedDictation.split('\n').filter((line) => /^\s*- \[[ xX]\] /.test(line));
    if (itemLines.length > 0) return appendSnippetToContent(normalizedBase, itemLines.join('\n'));

    if (looksLikeListDictation(normalizedDictation)) {
        const items = extractListLikeItems(normalizedDictation);
        const checklist = (items.length > 0 ? items : [normalizedDictation]).map((item) => `- [ ] ${item}`);
        return appendSnippetToContent(normalizedBase, checklist.join('\n'));
    }

    return appendSnippetToContent(normalizedBase, normalizedDictation);
};

/**
 * Joins the text a note had when dictation started with the transcript Whisper
 * reports. The transcript is always the full session text, so it replaces - never
 * extends - whatever the previous update wrote.
 */
const composeDictatedContent = (baseText: string, transcript: string): string => {
    const dictated = (transcript || '').trim();
    if (!dictated) return baseText;
    if (!baseText) return dictated;
    return /\s$/.test(baseText) ? `${baseText}${dictated}` : `${baseText} ${dictated}`;
};

/** Returns an i18n key rather than English text so agent feedback follows the app language. */
const buildAgentStatusKey = (mode?: string | null, action: 'created' | 'updated' = 'updated'): string => {
    const normalizedMode = (mode || '').toLowerCase();
    if (normalizedMode === 'todo' || normalizedMode === 'list') {
        return action === 'created' ? 'edit.agent.createdChecklist' : 'edit.agent.updatedChecklist';
    }
    if (normalizedMode === 'format') {
        return action === 'created' ? 'edit.agent.createdImprovedView' : 'edit.agent.updatedFormatting';
    }
    return action === 'created' ? 'edit.agent.createdImprovedView' : 'edit.agent.updatedNote';
};

/** Maps the server's machine-readable confirmation reason to a localized question. */
const AGENT_CONFIRMATION_KEYS: Record<string, string> = {
    clear_content: 'edit.agent.confirmClear',
    replace_content: 'edit.agent.confirmReplace',
    remove_items: 'edit.agent.confirmRemoveItems',
    checklist_update: 'edit.agent.confirmChecklist',
};

const HeaderTitle = memo(({
    title,
    onChange,
    onFocus,
    onBlur,
    onSubmit,
    inputRef,
}: {
    title: string;
    onChange: (t: string) => void;
    onFocus: () => void;
    onBlur: () => void;
    /** Enter in the title: the caret moves on to the text, as in Keep. */
    onSubmit: () => void;
    inputRef?: React.RefObject<TextInput | null>;
}) => {
    // Rendered again when the theme changes (memo); so are the two below.
    useTheme();
    const { t } = useTranslation();

    // A title is one line that wraps: Enter moves on to the text instead of
    // breaking it. A pasted line break becomes a space for the same reason.
    const handleChange = useCallback((text: string) => {
        if (!/[\r\n]/.test(text)) {
            onChange(text);
            return;
        }
        // One break typed into the unchanged title is the Enter key.
        if (text.replace(/[\r\n]/g, '') === title) {
            onSubmit();
            return;
        }
        onChange(text.replace(/\s*[\r\n]+\s*/g, ' '));
    }, [onChange, onSubmit, title]);

    // A plain "Title" hint: echoing the first line here in grey read as a
    // second copy of the text right above it. Untitled and not being edited,
    // it stays a small quiet line (as in Keep); focused, it takes the title's
    // size so typing does not jump.
    const [focused, setFocused] = useState(false);
    const handleFocus = useCallback(() => {
        setFocused(true);
        onFocus();
    }, [onFocus]);
    const handleBlur = useCallback(() => {
        setFocused(false);
        onBlur();
    }, [onBlur]);
    const quiet = !title && !focused;
    return (
        <TextInput
            ref={inputRef}
            style={[styles.titleInput, quiet && styles.titleInputEmpty]}
            maxFontSizeMultiplier={TITLE_MAX_SCALE}
            accessibilityLabel={t('edit.titlePlaceholder', 'Title')}
            placeholder={t('edit.titlePlaceholder', 'Title')}
            placeholderTextColor={colors.textMuted}
            value={title}
            onChangeText={handleChange}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onSubmitEditing={onSubmit}
            submitBehavior="submit"
            returnKeyType="next"
            maxLength={100}
            multiline
        />
    );
});

const formatClock = (seconds: number) => {
    const total = Math.max(0, Math.round(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

// 32 dp chips + 8 above and below = 48 dp, the Material minimum; the side
// slop stays under half the 8 dp gap so neighbours never share a touch.
const META_CHIP_HIT_SLOP = { top: 8, bottom: 8, left: 3, right: 3 };

const HeaderMeta = memo(({ dateStr, recordingDuration, playerOpen, onPlayRecording, withText, onTasks, children }: {
    dateStr: string;
    /** The version chip, in the same row: a new version never adds a row above the text. */
    children?: React.ReactNode;
    /** Length of the note's latest recording; null when it has none. */
    recordingDuration?: number | null;
    playerOpen?: boolean;
    onPlayRecording?: () => void;
    /** The recording knows when each phrase was said: play opens it with its text. */
    withText?: boolean;
    /** "Tasks" next to the recording: what was said to do, one tap away. */
    onTasks?: () => void;
}) => {
    useTheme();
    const { t } = useTranslation();
    // Icons grow with the text beside them (large font sizes).
    const { fontScale } = useWindowDimensions();
    const iconSize = Math.round(16 * Math.min(Math.max(fontScale, 1), TITLE_MAX_SCALE));

    return (
        <View style={[styles.metaInfo, styles.metaRow]}>
            {/* No character count: it read as noise and went stale on versions
                (UX review 2026-11-20, P3-5). */}
            <Text style={styles.metaText} maxFontSizeMultiplier={TITLE_MAX_SCALE}>{dateStr}</Text>
            {recordingDuration != null && onPlayRecording && (
                // The recording a voice note was made from stays one tap away
                // once its text is in: the player shown while it was transcribed
                // gives way to the text, and the audio must not seem gone.
                // With phrase times it plays in "Text and audio", where any
                // sentence can be tapped: the lines icon says the text comes along.
                <TouchableOpacity
                    onPress={onPlayRecording}
                    style={[styles.recordingPill, playerOpen && styles.recordingPillActive]}
                    hitSlop={META_CHIP_HIT_SLOP}
                    accessibilityRole="button"
                    accessibilityLabel={withText
                        ? t('edit.listenWithText', 'Listen with the text')
                        : t('edit.playRecording', 'Play recording')}
                    accessibilityHint={withText ? t('listen.entryHint', 'Tap a sentence to hear it') : undefined}
                >
                    <MaterialIcons name={playerOpen ? 'close' : 'play-arrow'} size={iconSize} color={colors.primary} />
                    <Text style={styles.recordingPillText} maxFontSizeMultiplier={TITLE_MAX_SCALE}>{formatClock(recordingDuration)}</Text>
                    {withText && !playerOpen && (
                        <MaterialIcons name="subject" size={iconSize} color={colors.primary} style={styles.recordingPillTextIcon} />
                    )}
                </TouchableOpacity>
            )}
            {onTasks && (
                // Find tasks used to hide in the ⋮ menu (UX review 2026-11-20, P2-13).
                <TouchableOpacity
                    onPress={onTasks}
                    style={styles.recordingPill}
                    hitSlop={META_CHIP_HIT_SLOP}
                    accessibilityRole="button"
                    accessibilityLabel={t('edit.tasks.find', 'Find tasks')}
                >
                    <MaterialIcons name="task-alt" size={iconSize} color={colors.primary} />
                    <Text style={styles.recordingPillText} maxFontSizeMultiplier={TITLE_MAX_SCALE}>{t('edit.tasks.chip', 'Tasks')}</Text>
                </TouchableOpacity>
            )}
            {children}
        </View>
    );
});

/**
 * The note's versions in one row above the text (UX review 2026-11-20, P2-9):
 * "[▤ Checklist 2/3 ⌄]". The button names the version being read and
 * opens the full list as a sheet; a tapped version shows at once (optimistic),
 * while the switch saves first. The row is the same height on every version,
 * so switching never moves the text. Compare lives in the version's own
 * menu (VersionsSheet): the row stays calm, and the diff is a power action.
 */
const VersionBar = memo(({
    versionCount,
    shownIndex,
    shownLabel,
    shownIcon,
    pending,
    onOpenAllVersions,
}: {
    /** Original included. */
    versionCount: number;
    /** 0-based place of the version shown (the tapped one while it loads). */
    shownIndex: number;
    shownLabel: string;
    shownIcon: string;
    /** The tapped version is still being switched to (saving first). */
    pending: boolean;
    onOpenAllVersions: () => void;
}) => {
    useTheme();
    const { t } = useTranslation();
    const { fontScale } = useWindowDimensions();
    const iconSize = Math.round(16 * Math.min(Math.max(fontScale, 1), TITLE_MAX_SCALE));
    if (versionCount < 2) return null;
    const position = t('edit.versions.position', '{{index}} of {{count}}', { index: shownIndex + 1, count: versionCount });
    return (
        // A small chip beside the date and the recording, not a row of its own:
        // the first version a voice command makes does not push the text down.
        <TouchableOpacity
            style={[styles.recordingPill, styles.versionChip]}
            onPress={onOpenAllVersions}
            hitSlop={META_CHIP_HIT_SLOP}
            accessibilityRole="button"
            accessibilityState={{ busy: pending }}
            accessibilityLabel={t('edit.versions.barA11y', 'Version: {{name}}, {{position}}', { name: shownLabel, position })}
            accessibilityHint={t('edit.versions.barHint', 'Shows all versions')}
        >
            {pending ? (
                <ActivityIndicator size="small" color={colors.primary} style={{ width: iconSize, height: iconSize, transform: [{ scale: 0.6 }] }} />
            ) : (
                <MaterialIcons name={shownIcon as any} size={iconSize} color={colors.primary} />
            )}
            <Text style={[styles.recordingPillText, styles.versionChipText]} maxFontSizeMultiplier={TITLE_MAX_SCALE} numberOfLines={1}>{shownLabel}</Text>
            {/* No visible "2/2": it reads as tasks-done progress. The
                position stays in the accessibility label and the sheet. */}
            <MaterialIcons name="expand-more" size={iconSize} color={colors.primary} />
        </TouchableOpacity>
    );
});


const buildAgentImprovementLabel = (
    primaryTitle?: string | null,
    fallbackTitle?: string | null,
): string => {
    // Chips are plain <Text>: any markdown the model wraps a title in would be
    // rendered as literal "**" characters, so strip it at the single funnel.
    const normalizeTitleLabel = (value: string): string => sanitizeDisplayLabel(value);

    const candidates = [primaryTitle || '', fallbackTitle || ''];
    for (const candidate of candidates) {
        const normalized = normalizeTitleLabel(candidate);
        if (normalized) {
            return normalized;
        }
    }
    return '';
};

// History stack implementation - separate history for each variant (src/utils/editHistory.ts)

interface PendingVoiceInsertion {
    recordingId: string;
    variantId: string;
    baseContent: string;
    dictationContent: string;
    /** The dictated words, kept to recompose inside the variant write. */
    insertedText?: string;
}

interface AgentQueueTask {
    id: string;
    transcribedText: string;
    sessionId: number;
    noteId: string | undefined;
    targetVariantId: string;
    agentContextContent?: string;
    followLatestDerivedVariant?: boolean;
    micMode: MicInputMode;
    recordingId?: string;
    recordingIds?: string[];
    isBackground?: boolean;
    preserveOriginalOnInstruction?: boolean;
    dictationAlreadyApplied?: boolean;
    /** Where the request is understood: our server, or the model on this phone. */
    agentRoute?: VoiceAgentRoute;
    /**
     * The recording was already put in as a list on the phone (utils/instantVoice):
     * the agent only names and tags the note, it does not make another list.
     */
    localList?: boolean;
    /** When the words were said: "in an hour" counts from then. */
    saidAt?: Date;
}

interface NoteProcessingState {
    isTranscribing: boolean;
    isAIProcessing: boolean;
    queueLength: number;
    activeTasks?: AIActiveTask[];
}

const noteProcessingStateById = new Map<string, NoteProcessingState>();
const noteProcessingListeners = new Map<string, Set<(state: NoteProcessingState) => void>>();
const emptyNoteProcessingState: NoteProcessingState = {
    isTranscribing: false,
    isAIProcessing: false,
    queueLength: 0,
    activeTasks: [],
};

const getNoteProcessingState = (noteId: string): NoteProcessingState => {
    return noteProcessingStateById.get(noteId) ?? emptyNoteProcessingState;
};

const notifyNoteProcessingListeners = (noteId: string, state: NoteProcessingState) => {
    const listeners = noteProcessingListeners.get(noteId);
    if (!listeners) return;
    listeners.forEach((listener) => listener(state));
};

const setNoteProcessingState = (noteId: string, patch: Partial<NoteProcessingState>) => {
    const previous = getNoteProcessingState(noteId);
    const next: NoteProcessingState = {
        isTranscribing: patch.isTranscribing ?? previous.isTranscribing,
        isAIProcessing: patch.isAIProcessing ?? previous.isAIProcessing,
        queueLength: patch.queueLength ?? previous.queueLength,
        activeTasks: patch.activeTasks ?? previous.activeTasks,
    };
    const shouldClear = !next.isTranscribing && !next.isAIProcessing && next.queueLength <= 0;
    if (shouldClear) {
        noteProcessingStateById.delete(noteId);
    } else {
        noteProcessingStateById.set(noteId, next);
    }
    notifyNoteProcessingListeners(noteId, shouldClear ? emptyNoteProcessingState : next);
};

const subscribeNoteProcessingState = (
    noteId: string,
    listener: (state: NoteProcessingState) => void
) => {
    const listeners = noteProcessingListeners.get(noteId) ?? new Set<(state: NoteProcessingState) => void>();
    listeners.add(listener);
    noteProcessingListeners.set(noteId, listeners);
    listener(getNoteProcessingState(noteId));
    return () => {
        const current = noteProcessingListeners.get(noteId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
            noteProcessingListeners.delete(noteId);
        }
    };
};

/** The drawing session of a screen that is mounted anew (see DrawingEditor's parkedDrawing). */
let parkedDrawingSession: {
    drawingId: string; owner: string | null; token: string; noteId: string | null; noteVersions: string[]; at: number;
    /** The canvas comes back with the screen. */
    themeSwitch: boolean;
} | null = null;
/**
 * The app was swiped away over an open canvas and opened again in the same
 * process: the note the drawing went into is created only now, and the blank
 * page that came back in its place shows it.
 */
let showReturnedDraft: ((noteId: string) => void) | null = null;

export const NoteEditScreen = () => {
    useOnDeviceAIOnly(); // drawn again when the server's own models appear
    // On a phone all header buttons (with Undo/Redo shown) only fit without gaps.
    const { width: windowWidth, fontScale } = useWindowDimensions();
    const compactHeader = windowWidth < 480;
    const { t, i18n } = useTranslation();
    // Followed in place: the screen is not mounted anew when the theme changes (AppNavigator).
    const { scheme } = useTheme();
    const headerLayout = useMemo(
        () => editorHeaderLayout(windowWidth, fontScale, t('edit.improveAction', 'Improve')),
        [fontScale, t, windowWidth]
    );
    // Large text: Compare and Accept stack (Accept on top) instead of truncating.
    const previewStacked = fontScale > IMPROVE_LABEL_MAX_FONT_SCALE;
    const AGENT_HISTORY_LIMIT = 5;
    // Outer safety net only. It must stay above the inner deadlines
    // (transcription + agent), otherwise it aborts work that is still healthy.
    const AGENT_TASK_TIMEOUT_MS = 240000;
    /** How long the cloud may think when the phone's own model could answer instead. */
    const CLOUD_BEFORE_PHONE_MS = 20000;
    // A voice edit's summary keeps its Undo long enough to read the change first.
    const VOICE_EDIT_NOTICE_MS = 8000;
    const navigation = useNavigation<NoteEditScreenNavigationProp>();
    const route = useRoute<NoteEditScreenRouteProp>();
    const insets = useSafeAreaInsets();
    const {
        createNote,
        updateNote,
        updateNoteWith,
        withStoredNote,
        deleteNote,
        batchDeleteNotes,
        getAllNotes,
        notes,
        createImprovement,
        updateImprovement,
        deleteImprovement,
        setActiveVariant,
        updateNoteProtection,
    } = useNotesContext();
    const { isAuthenticated, isGuest, isLoading: authLoading, userId, refreshProfile, user } = useAuth();
    // Read from timers that outlive the render they were set in.
    const userRef = useRef(user);
    userRef.current = user;
    // A new plan (upgrade, renewal) may bring AI tokens back.
    useEffect(() => {
        noteAccountPlan(user?.plan);
    }, [user?.plan]);
    const [isRealtimeDictating, setIsRealtimeDictating] = useState(false);
    const [showLocalWhisperModal, setShowLocalWhisperModal] = useState(false);
    const realtimeDictationStopRef = useRef<(() => Promise<void>) | null>(null);
    const dictationSessionRef = useRef<{
        variantId: string;
        baseText: string;
        latestTranscript: string;
        lastPreviewWrite: Promise<boolean> | null;
    } | null>(null);
    const ICON_CHOICES = ['translate', 'spellcheck', 'bolt', 'lightbulb', 'auto-awesome', 'text-fields', 'chat', 'edit'];
    const normalizePrivacy = (value?: NotePrivacy): NotePrivacy => {
        if (value === 'hidden') return value;
        return 'normal';
    };
    const normalizeScope = (value?: StorageScope): StorageScope => {
        return value === 'local_only' ? 'local_only' : 'sync';
    };
    const routeNoteId = route.params?.noteId;
    // Versions that showed text when their undo history began: undo never
    // empties them (a blank first step there is a loading artefact).
    const loadedWithTextRef = useRef<Set<string>>(new Set());
    // "New note" from the list: open ready to type, not in reading mode.
    // A handwritten note opens on the drawing instead: no keyboard behind it.
    const opensAsBlankNoteRef = useRef(!routeNoteId && !route.params?.initialRecording && !route.params?.initialDrawing);
    const initialTagRef = useRef<string | null>(!routeNoteId ? route.params?.initialTag ?? null : null);
    /** Tags the AI suggested while the user was typing, written when the note is left. */
    const pendingAutoTagsRef = useRef<string[]>([]);

    const [localNoteId, setLocalNoteId] = useState(routeNoteId);
    const localNoteIdRef = useRef(localNoteId);
    const pendingRouteNoteSyncRef = useRef<string | null | undefined>(routeNoteId);
    const createdDraftNoteIdRef = useRef<string | null>(null);


    useEffect(() => {
        localNoteIdRef.current = localNoteId;
    }, [localNoteId]);

    const updateRouteParamsIfCurrent = useCallback((params: Partial<RootStackParamList['NoteEdit']>) => {
        if (!isMounted.current) {
            return false;
        }

        const routeStillMounted = navigation
            .getState()
            .routes
            .some((stateRoute) => stateRoute.key === route.key);

        if (!routeStillMounted) {
            return false;
        }

        navigation.dispatch({
            ...CommonActions.setParams(params),
            source: route.key,
        });

        return true;
    }, [navigation, route.key]);

    // The journalled recording (its source file) whose note is still to be
    // created: whichever save creates it (the recording's own flow, or the
    // editor's after the text shown at the server's answer) writes the note's
    // id into the journal, so a killed app finishes it into that note instead
    // of creating a second one (services/recordingIntake).
    const intakeAwaitingNoteRef = useRef<string | null>(null);
    const bindCreatedDraftToRoute = useCallback((noteId: string) => {
        createdDraftNoteIdRef.current = noteId;
        if (!updateRouteParamsIfCurrent({ noteId }) && !isMounted.current) showReturnedDraft?.(noteId);
        const intake = intakeAwaitingNoteRef.current;
        if (intake) {
            intakeAwaitingNoteRef.current = null;
            void recordIntake({ sourceUri: intake, noteId });
        }
    }, [updateRouteParamsIfCurrent]);

    // Voice Recordings
    const [voiceRecordings, setVoiceRecordings] = useState<VoiceRecording[]>([]);
    // A recording on its way into a note that has none yet (a shared file):
    // its length shows beside the date at once, before the encrypted copy and
    // its row are written (minutes on a busy phone). Null otherwise.
    const [incomingRecordingDuration, setIncomingRecordingDuration] = useState<number | null>(null);
    const voiceRecordingsRef = useRef<VoiceRecording[]>([]);

    useEffect(() => {
        voiceRecordingsRef.current = voiceRecordings;
    }, [voiceRecordings]);

    const existingNote = notes.find(n => n.id === localNoteId) ?? getAllNotes().find(n => n.id === localNoteId);
    const noteImprovements = useMemo(() => existingNote?.improvements ?? [], [existingNote?.improvements]);
    // The user's tags, most used first, sent with a cloud voice request so the
    // agent reuses them rather than inventing near-duplicates. Only from notes
    // that may reach the cloud at all: a protected, hidden or device-only note
    // says nothing, not even its tags. Read when a request is made, not on
    // every save.
    const notesRef = useRef(notes);
    notesRef.current = notes;
    const shareableUserTags = useCallback((): string[] => countTags(
        notesRef.current
            .filter((n) => !n.deleted && !n.is_protected && n.privacy !== 'hidden' && n.storage_scope !== 'local_only')
            .map((n) => [
                n.title || '',
                richContentToPlainText(n.content || ''),
                ...(n.improvements || []).map((imp) => richContentToPlainText(imp.content || '')),
            ].join('\n'))
    ).map(({ tag }) => tag), []);
    const [storageScope, setStorageScope] = useState<StorageScope>(
        route.params?.initialStorageScope ?? existingNote?.storage_scope ?? 'sync'
    );
    const [privacy, setPrivacy] = useState<NotePrivacy>(
        route.params?.initialPrivacy ?? existingNote?.privacy ?? 'normal'
    );
    // Protected: the note never leaves the device unencrypted (no cloud AI, no
    // cloud transcription, sync only end-to-end encrypted). A ref keeps async
    // save/record paths from reading a stale value.
    const [isProtected, setIsProtected] = useState<boolean>(!!existingNote?.is_protected);
    const isProtectedRef = useRef(isProtected);
    isProtectedRef.current = isProtected;

    // Refresh recordings when list modal opens


    // Determine initial active variant based on is_active flags
    const getInitialActiveVariantId = () => {
        if (!existingNote) return 'original';
        if (existingNote.is_active) return 'original';
        const activeChild = existingNote.improvements?.find(imp => imp.is_active);
        if (activeChild) return activeChild.id;
        return 'original';
    };

    const [activeVariantId, setActiveVariantId] = useState<string>(getInitialActiveVariantId());

    const [title, setTitle] = useState(() => {
        const initialVariantId = getInitialActiveVariantId();
        if (initialVariantId === 'original') {
            return existingNote?.title || (!routeNoteId ? route.params?.initialTitle : '') || '';
        }
        const improvement = existingNote?.improvements?.find(i => i.id === initialVariantId);
        return improvement?.title || improvement?.label || existingNote?.title || '';
    });
    const [showVersionsSheet, setShowVersionsSheet] = useState(false);
    /** Writes of the "opens next time" version flag, kept in tap order. */
    const activeFlagWriteRef = useRef<Promise<unknown>>(Promise.resolve());
    const [showCompareVersions, setShowCompareVersions] = useState(false);
    // "Vaulto noticed" (FIRST_AI_CARD): the card under the text of a first note.
    const [firstAiCard, setFirstAiCard] = useState<FirstAiCardModel | null>(null);
    const firstAiRequestRef = useRef(0);
    const startFirstAiCardRef = useRef<((input: { noteId: string; text: string; durationSeconds: number | null | undefined; cloudTranscription: boolean }) => void) | null>(null);
    const [tasksSheet, setTasksSheet] = useState<{ visible: boolean; loading: boolean; error: string | null; tasks: TaskSheetItem[] }>({
        visible: false, loading: false, error: null, tasks: [],
    });
    // Which text a preset runs on while a version is open; results are always saved
    // as a new version, so choosing "this version" never overwrites anything.
    /** The version Improve runs on: 'original' or a version id (the one being read by default). */
    const [improveSource, setImproveSource] = useState<string>('original');
    const [showImproveSourcePicker, setShowImproveSourcePicker] = useState(false);
    // Deleting a version hides it at once and only deletes after the undo window.
    const [hiddenVariantIds, setHiddenVariantIds] = useState<string[]>([]);
    const hiddenVariantIdsRef = useRef<string[]>([]);
    hiddenVariantIdsRef.current = hiddenVariantIds;
    const [undoMessage, setUndoMessage] = useState<string | null>(null);
    // "Slow on this phone, the cloud is faster": a passing bar, never a dialog.
    const [slowDeviceHint, setSlowDeviceHint] = useState(false);
    const slowDeviceHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => () => {
        if (slowDeviceHintTimerRef.current) clearTimeout(slowDeviceHintTimerRef.current);
    }, []);
    const [renameTarget, setRenameTarget] = useState<{ id: string; value: string } | null>(null);
    const pendingVariantDeleteRef = useRef<{ id: string; noteId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
    const visibleImprovements = useMemo(
        () => noteImprovements.filter((imp: any) => !hiddenVariantIds.includes(imp.id)),
        [hiddenVariantIds, noteImprovements]
    );
    // The note keeps one title; versions have their own only internally.
    const [noteTitle, setNoteTitle] = useState<string>(existingNote?.title || '');
    const noteTitleSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [recordingToDelete, setRecordingToDelete] = useState<{ id: string, path: string } | null>(null);
    const [content, setContent] = useState(() => {
        const initialId = getInitialActiveVariantId();
        if (initialId === 'original') return stripAudioEmbedsFromRichContent(existingNote?.content || '');
        const imp = existingNote?.improvements?.find(i => i.id === initialId);
        return stripAudioEmbedsFromRichContent(imp?.content || existingNote?.content || '');
    });
    const [showMenu, setShowMenu] = useState(false);
    /** Copy, share and export in one sheet, out of the ⋮ menu (UX review 2026-11-20, P2-13). */
    const [showShareSheet, setShowShareSheet] = useState(false);
    const [showMoreShare, setShowMoreShare] = useState(false);
    // iOS cannot put the system share sheet over a sheet still closing: it never
    // appeared. The chosen action runs once ours is gone (onDismiss, or this timer).
    const pendingShareRef = useRef<(() => unknown) | null>(null);
    const runPendingShare = useCallback(() => {
        const run = pendingShareRef.current;
        pendingShareRef.current = null;
        if (run) void run();
    }, []);
    const closeShareSheet = (run?: () => unknown) => {
        setShowShareSheet(false);
        if (!run) return;
        pendingShareRef.current = run;
        if (Platform.OS === 'ios') setTimeout(runPendingShare, 800);
        else runPendingShare();
    };
    const [, setIsSaving] = useState(false);
    const [isEditing, setIsEditing] = useState(false);
    const [editMode, setEditMode] = useState<'visual' | 'raw'>('visual');
    const [reparseTrigger, setReparseTrigger] = useState(0);

    // One transient bottom slot is shared with Undo, the slow-device hint and
    // agent notices. A newer toast replaces the older one and restarts its timer.
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    // "Send recording…" is decrypting a long recording (handleShareAudio).
    const [preparingAudioShare, setPreparingAudioShare] = useState(false);
    const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const dismissToast = useCallback(() => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
        setToastMessage(null);
    }, []);
    useEffect(() => () => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    }, []);

    const showToast = (message: string, duration = 2500, _isError = false) => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        setToastMessage(message);
        toastTimerRef.current = setTimeout(() => {
            toastTimerRef.current = null;
            setToastMessage(null);
        }, duration);
    };

    // The once-per-session note that the AI allowance is used up, and other quiet lines.
    const [agentNotice, setAgentNotice] = useState<{
        // 'aiHint': a guest dictated a request; it went in as text (once per session).
        // 'voiceEdit': what a voice request changed and where, with Undo.
        // 'offer': the speech model, offered once, in passing (never a dialog over the note).
        kind: 'limit' | 'aiHint' | 'voiceEdit' | 'offer';
        message: string;
    } | null>(null);
    const agentNoticeRef = useRef(agentNotice);
    agentNoticeRef.current = agentNotice;
    const agentNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const showAgentNotice = useCallback((notice: NonNullable<typeof agentNotice>) => {
        if (agentNoticeTimerRef.current) clearTimeout(agentNoticeTimerRef.current);
        agentNoticeTimerRef.current = null;
        // Read aloud by InlineNotice itself when it shows.
        setAgentNotice(notice);
        // It never blocks the note and goes away on its own.
        agentNoticeTimerRef.current = setTimeout(() => {
            agentNoticeTimerRef.current = null;
            setAgentNotice(null);
        }, readableTimeout(notice.kind === 'voiceEdit' ? VOICE_EDIT_NOTICE_MS : 15000));
    }, []);
    const dismissAgentNotice = useCallback(() => {
        if (agentNoticeTimerRef.current) clearTimeout(agentNoticeTimerRef.current);
        agentNoticeTimerRef.current = null;
        setAgentNotice(null);
    }, []);
    // After a voice request changed the note: one calm line saying what changed
    // and in which version, with Undo beside it.
    const voiceEditUndoRef = useRef<(() => Promise<void>) | null>(null);
    // The change itself is on screen (a ticked item, new text) and the toolbar's
    // undo arrow takes it back, so no banner over the mic: it got in the way of
    // the next recording. A screen reader still hears what changed.
    const showVoiceEditSummary = useCallback((message: string, _undo: () => Promise<void>) => {
        announceNotice(message);
    }, []);
    useEffect(() => () => {
        if (agentNoticeTimerRef.current) clearTimeout(agentNoticeTimerRef.current);
    }, []);

    const isPrivateContent = (): boolean => {
        const effectiveScope = normalizeScope(existingNote?.storage_scope ?? storageScope);
        return effectiveScope === 'local_only' || isProtectedRef.current;
    };

    const ensurePrivateShareAllowed = (): boolean => {
        if (!isPrivateContent()) {
            return true;
        }
        appAlert(
            t("edit.shareBlockedTitle", "Sharing disabled for private notes"),
            t("settings.ui.shareBlockedLocal", "To prevent leaks, share and export are blocked for local-only notes.")
        );
        return false;
    };

    // Export & Share Refs and Handlers
    const viewShotRef = useRef<View>(null);

    // Copy/share/export use the note's title, the one the header shows, not the
    // open version's internal title.
    const exportTitle = activeVariantId === 'original' ? title : (noteTitle || title);

    const pinShortcut = async () => {
        setShowMenu(false);
        if (!existingNote || !noteShortcuts) return;
        const label = shortcutLabel({ ...existingNote, is_protected: isProtected || existingNote.is_protected }, t);
        try {
            if (await noteShortcuts.requestPin(existingNote.id, label)) return;
        } catch {
            // Some launchers reject pin requests even when Android advertises support.
        }
        showToast(t('edit.shortcutUnsupported'), 3500);
    };

    const handleCopyPlainText = async () => {
        setShowMenu(false);
        await Clipboard.setStringAsync(`${exportTitle}\n\n${richContentToReadableText(content)}`.trim());
        haptics.success();
        showToast(t("edit.textCopied"));
    };

    const handleCopyMarkdown = async () => {
        setShowMenu(false);
        let markdown = editMode === 'raw' ? rawMarkdownRef.current : richContentToMarkdown(content);
        if (editMode === 'visual' && editorRef.current && isRichHtmlContent(content)) {
            try {
                markdown = await editorRef.current.getMarkdown();
            } catch (error) {
                console.warn('Failed to serialize editor document, using HTML fallback:', error);
            }
        }
        const contentWithoutAudio = markdown
            .replace(/^\s*!\[audio\]\([^)]+\)\s*$/gm, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        const fullText = `${exportTitle ? '# ' + exportTitle + '\n\n' : ''}${contentWithoutAudio}`;
        await Clipboard.setStringAsync(fullText);
        haptics.success();
        showToast(t("edit.markdownCopied"));
    };

    const handleShareText = async () => {
        setShowMenu(false);
        if (!ensurePrivateShareAllowed()) return;
        // A task reads "☐ milk" / "☑ milk": what is done stays visible to the other person.
        const contentWithoutAudio = richContentToReadableText(content);

        const fullText = `${exportTitle}\n\n${contentWithoutAudio}`;
        try {
            await shareText(fullText, exportTitle || t("notes.note", "Note"));
        } catch (error) {
            console.error('Error sharing note:', error);
        }
    };

    const handleExportMarkdownFile = async () => {
        setShowMenu(false);
        if (!ensurePrivateShareAllowed()) return;
        let sharedUri: string | null = null;
        try {
            const dateStr = existingNote?.created_at
                ? new Date(existingNote.created_at).toISOString().split('T')[0]
                : new Date().toISOString().split('T')[0];

            // Allow basic latin, numbers, and cyrillic, replace others with underscore
            const safeTitle = (exportTitle || 'note').replace(/[^a-z0-9а-яё]/gi, '_').toLowerCase();
            const filename = `${safeTitle}_${dateStr}.md`;

            if (!FileSystem.cacheDirectory) throw new Error('Export cache unavailable');
            const fileUri = `${FileSystem.cacheDirectory}${filename}`;
            const exportBody = (await currentNoteMarkdown())
                .replace(/^\s*!\[audio\]\([^)]+\)\s*$/gm, '')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            const fullText = `${exportTitle ? '# ' + exportTitle + '\n\n' : ''}${exportBody}\n`;

            sharedUri = fileUri;
            await FileSystem.writeAsStringAsync(fileUri, fullText, {
                encoding: 'utf8',
            });

            if (await Sharing.isAvailableAsync()) {
                await Sharing.shareAsync(fileUri, {
                    dialogTitle: 'Export Note as Markdown',
                    mimeType: 'text/markdown',
                    UTI: 'net.daringfireball.markdown', // Helping iOS identify it as markdown
                });
            } else {
                appAlert(t('common.errorTitle', 'Error'), t('alerts.shareUnavailable', 'Sharing is not available on this device.'));
            }
        } catch (error) {
            console.error('Error exporting markdown:', error);
            appAlert(t("common.errorTitle"), t("edit.exportMarkdownFailed", "Failed to export markdown file"));
        } finally {
            // The note's plain text never stays around.
            if (sharedUri) deleteSharedFileLater(sharedUri);
        }
    };

    // The note's own recording(s) as audio files: the user's data, not locked in.
    const noteAudioFiles = () => pickNoteAudioFiles({
        mainPath: existingNote?.audio_file_path,
        recordings: voiceRecordings,
        embeddedPaths: embeddedAudioPaths,
    });

    const handleShareAudio = async () => {
        setShowMenu(false);
        if (!ensurePrivateShareAllowed()) return;
        const title = t('edit.share.audio', 'Send recording…');
        const missing = () => t('edit.share.audioMissing', 'The recording is not on this device yet. Open it once to download it, then try again.');
        // A short recording is ready at once: no progress flashing by.
        const progressTimer = setTimeout(() => setPreparingAudioShare(true), 300);
        const endProgress = () => {
            clearTimeout(progressTimer);
            setPreparingAudioShare(false);
        };
        try {
            const result = await shareNoteAudio({
                title: exportTitle,
                createdAt: existingNote?.created_at,
                paths: noteAudioFiles(),
                onPrepared: endProgress,
            });
            if (result.status === 'missing') {
                appAlert(title, missing());
            } else if (result.status === 'busy') {
                // Started from here before the note was reopened, or from another note.
                showToast(t('edit.share.audioPreparing', 'Preparing the recording…'));
            } else if (result.skipped > 0) {
                appAlert(title, t('edit.share.audioSkippedCount', 'Recordings not sent: {{count}}. They could not be read or are too large to send from this device.', { count: result.skipped }));
            }
        } catch (error) {
            console.error('Error sharing audio:', error);
            const messages = {
                noSpace: () => t('edit.share.audioNoSpace', 'Not enough free space on this device to prepare the recording. Free up some space and try again.'),
                locked: () => t('edit.share.audioLocked', 'The key for this recording is not available right now. If encryption is locked, unlock it in Settings, then try again.'),
                missing,
                tooLarge: () => t('edit.share.audioTooLarge', 'This recording is too large to send from this device.'),
                unreadable: () => t('edit.share.audioUnreadable', 'The recording could not be read: its file is damaged or encrypted with another key.'),
                failed: () => t('edit.share.audioFailed', 'Could not prepare the recording.'),
            };
            appAlert(t('common.errorTitle', 'Error'), messages[shareAudioProblem(error)]());
        } finally {
            endProgress();
        }
    };

    /** The picture to send holds the note only: no buttons, notices or "Title" placeholder. */
    const [capturingImage, setCapturingImage] = useState(false);
    const handleExportImage = async () => {
        setShowMenu(false);
        if (!ensurePrivateShareAllowed()) return;
        try {
            if (viewShotRef.current) {
                setCapturingImage(true);
                await new Promise((resolve) => setTimeout(resolve, 250));
                const uri = await captureRef(viewShotRef, {
                    format: 'png',
                    quality: 0.9,
                    result: 'tmpfile',
                }).finally(() => setCapturingImage(false));
                deleteSharedFileLater(uri);

                if (await Sharing.isAvailableAsync()) {
                    await Sharing.shareAsync(uri, {
                        mimeType: 'image/png',
                        dialogTitle: 'Share Note as Image',
                    });
                } else {
                    appAlert(t('common.errorTitle', 'Error'), t('alerts.shareUnavailable', 'Sharing is not available on this device.'));
                }
            } else {
                appAlert(t('common.errorTitle', 'Error'), t('alerts.captureFailed', 'Could not create the image.'));
            }
        } catch (error) {
            console.error('Error exporting image:', error);
            appAlert(t("common.errorTitle"), t("edit.exportImageFailed", "Failed to export image"));
        }
    };

    // History for Undo/Redo - separate for each variant
    const variantHistories = useRef<Record<string, VariantHistory>>({});
    const historyTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    /** Records the step the timer above waits for. */
    const pendingHistoryStepRef = useRef<(() => void) | null>(null);
    // The history lives in a ref; this re-renders the Undo/Redo buttons when a
    // debounced step lands without any other state change (e.g. a ticked box).
    const [, setHistoryRevision] = useState(0);
    // When the app last loaded content into a version's editor (initial load,
    // version switch or accept, voice/AI insert). Only the first change after
    // that may be the editor's echo of it; every other change is a step.
    const historyEchoExpectedAtRef = useRef<Record<string, number>>({});
    const expectHistoryEcho = useCallback((variantId: string) => {
        historyEchoExpectedAtRef.current[variantId] = Date.now();
    }, []);

    // Initialize history for original variant
    if (!variantHistories.current['original']) {
        variantHistories.current['original'] = {
            history: [{ title: existingNote?.title || '', content: stripAudioEmbedsFromRichContent(existingNote?.content || '') }],
            index: 0
        };
        historyEchoExpectedAtRef.current['original'] = Date.now();
    }

    // Audio state
    const [showVoiceRecorder, setShowVoiceRecorder] = useState(false);
    const [topPlayer, setTopPlayer] = useState<{ uri: string; duration: number } | null>(null);
    const closeTopPlayer = useCallback(() => setTopPlayer(null), []);
    const [recordingsPreviewUri, setRecordingsPreviewUri] = useState<string | null>(null);
    const [recordingsPreviewDuration, setRecordingsPreviewDuration] = useState<number>(0);
    const [isTranscribing, setIsTranscribingState] = useState(false);
    // The last transcription of this note ended because its text is in it:
    // "Transcribing…" goes in the same frame as the text (AIProcessingIndicator).
    const [transcriptShown, setTranscriptShown] = useState(false);
    // Where it runs is not shown while it runs; only the slow-device hint uses the route.
    const [, setTranscribingOnDevice] = useState(false);
    const [, setIsRecordingFlowActive] = useState(false);

    // Worked out once: a ref's argument is evaluated on every render (every key).
    const [openedWith] = useState(() => openTextOf(existingNote));
    const lastSavedTitle = useRef(openedWith.title);
    const lastSavedContent = useRef(openedWith.text);
    // The stored text each text of the note comes from (the original, versions by
    // id): a save compares with it and keeps what the editor has not seen, and
    // takeStoredText below shows it (utils/openNoteText).
    const openTextsRef = useRef<Record<string, OpenText>>({ original: openedWith });
    /** Saves of texts under way: the open texts stay as those saves were composed. */
    const textWritesRef = useRef(0);
    const skipAutoSaveRef = useRef(false);
    const isMounted = useRef(true);
    /** The person no longer looks at this note (went back, or another screen is on top). */
    const personLeftNote = useCallback(() => {
        if (!isMounted.current) return true;
        try {
            return !navigation.isFocused();
        } catch {
            return false;
        }
    }, [navigation]);
    const inlineLoadId = useRef(0);
    const inlineEditorAudioRef = useRef<{
        ownedUri: string | null;
        path: string | null;
        sound: Sound | null;
        duration: number;
        position: number;
        isPlaying: boolean;
        playbackSpeed: number;
        isLoading: boolean;
    }>({
        ownedUri: null,
        path: null,
        sound: null,
        duration: 0,
        position: 0,
        isPlaying: false,
        playbackSpeed: 1,
        isLoading: false,
    });

    const [playingRecordingId, setPlayingRecordingId] = useState<string | null>(null);
    const [transcribingRecordingId, setTranscribingRecordingId] = useState<string | null>(null);
    // Recordings this screen is working on right now (a new one being saved and
    // sent, a Retry from the tap until its text is in): the banner under the
    // title says nothing about them meanwhile (utils/recordingStatus).
    // One entry per hold: a Retry tapped on the banner holds it, and so does the retry itself.
    const [recordingHolds, setRecordingHolds] = useState<string[]>([]);
    const heldRecordingIds = useMemo<ReadonlySet<string>>(() => new Set(recordingHolds), [recordingHolds]);
    const holdRecordingInNote = useCallback((recordingId: string) => {
        setRecordingHolds((current) => [...current, recordingId]);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            setRecordingHolds((current) => {
                const index = current.indexOf(recordingId);
                return index < 0 ? current : [...current.slice(0, index), ...current.slice(index + 1)];
            });
        };
    }, []);
    const [, setTranscriptionEnabled] = useState(true);
    const lastTranscribedExpectationRef = useRef<{
        text: string;
        expiresAt: number;
        satisfied: boolean;
    } | null>(null);

    // Ref to track the intentionally selected variant to avoid flickering during async updates
    const optimisticActiveVariant = useRef<string | null>(null);

    useEffect(() => {
        if (existingNote) {
            setStorageScope(normalizeScope(existingNote.storage_scope));
            setPrivacy(normalizePrivacy(existingNote.privacy));
            setIsProtected(!!existingNote.is_protected);
            return;
        }

        if (route.params?.initialPrivacy || route.params?.initialStorageScope) {
            const nextPrivacy = normalizePrivacy(route.params?.initialPrivacy);
            const nextScope = normalizeScope(route.params?.initialStorageScope);
            setPrivacy(nextPrivacy);
            setStorageScope(nextScope);
        }
    }, [existingNote?.id, existingNote?.privacy, existingNote?.storage_scope, existingNote?.is_protected, route.params?.initialPrivacy, route.params?.initialStorageScope]);

    // Force re-render on history update to show undo/redo arrows

    // AI State
    const [showAIModal, setShowAIModal] = useState(false);
    const [isAIProcessing, setIsAIProcessingState] = useState(false);
    const [aiOptions, setAiOptions] = useState<AIImprovementOption[]>(DEFAULT_IMPROVEMENT_OPTIONS);
    // Lets a variant chip show the icon of the action that produced it, so
    // "Fix Grammar" and "Summarize" are distinguishable at a glance.
    const improvementOptionIcons = useMemo(
        () => aiOptions.reduce<Record<string, string>>((acc, option) => {
            if (option.id && option.icon) acc[option.id] = option.icon;
            return acc;
        }, {}),
        [aiOptions]
    );
    const aiOptionsById = useMemo(
        () => aiOptions.reduce<Record<string, AIImprovementOption>>((acc, option) => {
            if (option.id) acc[option.id] = option;
            return acc;
        }, {}),
        [aiOptions]
    );
    const variantDisplayLabels = useMemo(
        () => buildVariantDisplayLabels(visibleImprovements, t, aiOptionsById, (index) => `${t("edit.improvement")} ${index + 1}`),
        [aiOptionsById, t, visibleImprovements]
    );
    // Which version each version was made from (recorded on this device).
    const [knownVersionSources, setKnownVersionSources] = useState<Record<string, string>>({});
    useEffect(() => {
        let cancelled = false;
        void loadVersionSources().then((sources) => {
            if (!cancelled) setKnownVersionSources({ ...sources });
        });
        return () => { cancelled = true; };
    }, []);
    const rememberVersionSource = useCallback((versionId: string, sourceId: string) => {
        setKnownVersionSources((prev) => ({ ...prev, [versionId]: sourceId }));
        void recordVersionSource(versionId, sourceId);
    }, []);
    const versionLabelOf = useCallback((variantId: string): string => (
        variantId === 'original'
            ? t('edit.original', 'Original')
            : (variantDisplayLabels[variantId] || t('edit.versions.thisVersion', 'This version'))
    ), [t, variantDisplayLabels]);
    /** The open version's source for the versions bar: id + name, a name only, or null. */
    const sourceOfVersion = useCallback((variantId: string): { id: string | null; label: string } | null => {
        if (variantId === 'original') return null;
        const sourceId = resolveVersionSource(variantId, visibleImprovements, {
            optionsById: aiOptionsById,
            knownSources: knownVersionSources,
        });
        if (sourceId) return { id: sourceId, label: versionLabelOf(sourceId) };
        // Deleted source still named in the chain ("Professional → Summarize").
        const parentName = parentStepsOfLabel(variantDisplayLabels[variantId] || '');
        return parentName ? { id: null, label: parentName } : null;
    }, [aiOptionsById, knownVersionSources, variantDisplayLabels, versionLabelOf, visibleImprovements]);
    const activeVersionSource = useMemo(() => sourceOfVersion(activeVariantId), [activeVariantId, sourceOfVersion]);
    const [aiOptionsLoading, setAiOptionsLoading] = useState(false);
    const [showPromptBuilder, setShowPromptBuilder] = useState(false);
    const [newPromptTitle, setNewPromptTitle] = useState('');
    const [newPromptTemplate, setNewPromptTemplate] = useState('');
    const [newPromptIcon, setNewPromptIcon] = useState<string>(ICON_CHOICES[0]);

    // Voice Recordings List State
    const [showRecordingsList, setShowRecordingsList] = useState(false);
    // "Text and audio": the note (or one recording) with tap-to-hear phrases.
    const [listenSheet, setListenSheet] = useState<{ visible: boolean; text: string; recordingId: string | null; autoPlay: boolean }>({
        visible: false, text: '', recordingId: null, autoPlay: false,
    });
    const [pendingMicInputMode, setPendingMicInputMode] = useState<MicInputMode>('agent');
    const [rawSelection, setRawSelection] = useState({ start: 0, end: 0 });
    // Raw mode edits Markdown while notes are stored as editor HTML, so the
    // text shown is kept separately; the ref holds the content it mirrors.
    const [rawMarkdown, setRawMarkdown] = useState('');
    const rawMarkdownRef = useRef('');
    const rawSourceContentRef = useRef<string | null>(null);
    const pendingMicInputModeRef = useRef<MicInputMode>('agent');
    // Held, the microphone records until the finger lets go (the button stays mounted, unseen).
    const [micHold, setMicHold] = useState<'held' | 'released' | null>(null);
    const visualSelectionRef = useRef<{ start: number; end: number } | null>(null);

    const showVoiceResultStatus = useCallback((_message: string, _recordingId?: string) => {
        // Intentionally disabled per UX request: no floating status popups.
    }, []);

    const setRecordingOutcomeStatus = useCallback((_recordingId: string | undefined, _status: string) => {
        // Intentionally disabled per UX request: no per-recording status badges.
    }, []);


    const registerTranscribedInsertion = useCallback((rawText: string) => {
        const normalized = normalizeTextForComparison(rawText);
        if (!normalized) return;
        lastTranscribedExpectationRef.current = {
            text: normalized,
            expiresAt: Date.now() + 5000,
            satisfied: false,
        };
    }, []);

    const clearTranscribedInsertionExpectation = useCallback(() => {
        lastTranscribedExpectationRef.current = null;
    }, []);

    useEffect(() => {
        pendingMicInputModeRef.current = pendingMicInputMode;
    }, [pendingMicInputMode]);

    useEffect(() => {
        const expectation = lastTranscribedExpectationRef.current;
        if (!expectation) return;
        if (Date.now() > expectation.expiresAt) {
            lastTranscribedExpectationRef.current = null;
            return;
        }
        const normalizedContent = normalizeTextForComparison(content);
        const hasText = normalizedContent.includes(expectation.text);
        if (!expectation.satisfied) {
            if (hasText) {
                expectation.satisfied = true;
            }
            return;
        }
        if (!hasText) {
            const message = 'Transcribed text vanished after insertion';
            console.error(message, {
                expectation,
                content,
            });
            lastTranscribedExpectationRef.current = null;
            if (__DEV__) {
                throw new Error(`${message}: ${expectation.text}`);
            }
        }
    }, [content]);

    // Refresh recordings when list modal opens
    useEffect(() => {
        if (showRecordingsList && localNoteId && userId) {
            getVoiceRecordingsLocal(userId, localNoteId).then((recs) => {
                setVoiceRecordings(recs);
            });
        }
    }, [showRecordingsList, localNoteId]);

    // Custom Instruction State
    const [customInstruction, setCustomInstruction] = useState('');
    const [isRecordingInstruction, setIsRecordingInstruction] = useState(false);
    const [showCustomInput, setShowCustomInput] = useState(false);

    // Error Modal State
    const [errorModalVisible, setErrorModalVisible] = useState(false);
    const [errorMessage, setErrorMessage] = useState('');
    const [errorTitle, setErrorTitle] = useState<string | undefined>(undefined);
    const [errorShowSettingsAction, setErrorShowSettingsAction] = useState(false);
    const [currentAIProvider, setCurrentAIProvider] = useState<AIProvider>('vaulto_ai');
    const [showTranscriptionAuthModal, setShowTranscriptionAuthModal] = useState(false);
    const [showAiAuthModal, setShowAiAuthModal] = useState(false);
    // What asked for the sign-in: the meeting summary says what it waits for.
    const [aiAuthSource, setAiAuthSource] = useState<SignInPromptSource>('improve');
    // ...and why: a guest's tries are used up, paused, or the note is too long for them.
    const [aiAuthReason, setAiAuthReason] = useState<{ reason: GuestAiRefusal; maxChars?: number | null }>({ reason: 'account' });
    /** AI tries left without an account; null when they do not apply (an account, AI on the device). */
    const [guestAiLeft, setGuestAiLeft] = useState<number | null>(null);
    const [activeImprovementTask, setActiveImprovementTask] = useState<AIActiveTask | null>(null);
    // Manual AI results wait here for Accept / Try again / Discard. Nothing is
    // persisted and no variant is created until the user accepts.
    const [improvementPreview, setImprovementPreview] = useState<{
        option: AIImprovementOption;
        sourceText: string;
        resultText: string;
        variantId: string;
    } | null>(null);
    const [isPreviewRegenerating, setIsPreviewRegenerating] = useState(false);
    /** Stops the improvement or meeting notes being written (× on the pill). */
    const improvementAbortRef = useRef<AbortController | null>(null);
    /** …and an improvement when the note is left: nobody sees its preview. Meeting notes are still written and saved. */
    const leaveAbortRef = useRef<AbortController | null>(null);
    useEffect(() => () => leaveAbortRef.current?.abort(), []);
    /** The AI result against the text it was made from, opened from the preview. */
    const [showPreviewCompare, setShowPreviewCompare] = useState(false);
    const showPrettyQuotaNotification = useCallback((errorValue: unknown, fallback: string): boolean => {
        // The app-wide "sign in again" / "sign in to use AI" prompt is already up (api/sessionFetch).
        if (isSessionExpiredError(errorValue) || isAccountRequiredError(errorValue)) return true;
        const originalErrorMsg = getErrorMessage(errorValue, '');
        const raw = originalErrorMsg.toLowerCase();

        // A refusal for a usage limit: the LimitModal already answers it via onLimitReached.
        // Other 403s (a custom AI key, a missing consent) are ordinary errors.
        if (isUsageLimitError(errorValue) || isUsageLimitError(originalErrorMsg)) {
            console.log('[NoteEditScreen] Skipping normal error modal because LimitModal handles the usage limit');
            return true;
        }

        if (currentAIProvider === 'openai' || raw.includes('custom ai configuration') || raw.includes('custom ai, please check your base url')) {
            setErrorTitle('Custom AI Error');
            setErrorMessage(originalErrorMsg || CUSTOM_AI_UNIVERSAL_ERROR);
            setErrorShowSettingsAction(true);
            setErrorModalVisible(true);
            return false;
        }

        setErrorTitle(undefined);
        setErrorMessage(originalErrorMsg || fallback || t("common.errorOccurred", "An error occurred"));
        setErrorShowSettingsAction(false);
        setErrorModalVisible(true);
        return false;
    }, [currentAIProvider]);

    // Offline, a cloud choice falls back to the on-device model; keep the
    // provider the editor reasons about in step with the network.
    const offlineOfferPendingRef = useRef(false);
    const offerOnDeviceTranscriptionRef = useRef<((reason: 'suggest' | 'offline') => Promise<void>) | null>(null);
    const offlineOfferTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Recordings saved without text for lack of network: transcribed as soon as it is back.
    const retryPendingTranscriptionsRef = useRef<(() => Promise<void>) | null>(null);
    const pendingRetryRunningRef = useRef(false);
    /** A transcript was handed over while a retry ran: one more run after it. */
    const pendingRetryAgainRef = useRef(false);
    /** Quick retries made for a transcription that failed while online (see the recording flow). */
    const networkRetryCountRef = useRef(0);
    const scheduleNetworkRetryRef = useRef<() => void>(() => undefined);
    /** Times in a row a quick retry waited for another step of the note (bounded: utils/pendingRetryPlan). */
    const networkRetryPostponedRef = useRef(0);
    /** After the quick retries: slower ones (30 s … 5 min) while the note stays open. */
    const scheduleSlowRetryRef = useRef<() => void>(() => undefined);
    const slowRetryStepRef = useRef(0);
    const slowRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const recordingFlowsInFlightRef = useRef(0);
    const pendingRetryScopeRef = useRef({ userId, noteId: localNoteId });
    pendingRetryScopeRef.current = { userId, noteId: localNoteId };
    const scheduleOfflineOffer = useCallback(() => {
        offlineOfferPendingRef.current = false;
        if (offlineOfferTimerRef.current) clearTimeout(offlineOfferTimerRef.current);
        let waits = 0;
        const offerIfStillWaiting = async () => {
            offlineOfferTimerRef.current = null;
            // The network is back and the queued recordings are being sent: wait
            // for that (up to ~30 s) instead of offering beside the arriving text.
            if (pendingRetryRunningRef.current && waits < 25) {
                waits += 1;
                offlineOfferTimerRef.current = setTimeout(() => { void offerIfStillWaiting(); }, 1200);
                return;
            }
            // The text came after all: the offer would be beside the point now
            // (not marked as shown, so a later offline recording still gets it).
            const { userId: scopeUser, noteId: scopeNote } = pendingRetryScopeRef.current;
            if (scopeUser && scopeNote) {
                const waiting = await getPendingTranscriptions(scopeUser, scopeNote).catch(() => null);
                if (waiting && waiting.length === 0) return;
            }
            void offerOnDeviceTranscriptionRef.current?.('offline');
        };
        offlineOfferTimerRef.current = setTimeout(() => { void offerIfStillWaiting(); }, 1200);
    }, []);
    useEffect(() => {
        const unsubscribe = NetInfo.addEventListener((state) => {
            void getEffectiveAIProvider().then(setCurrentAIProvider).catch(() => undefined);
            // A recording was saved without text offline: now that the network is
            // back (a download needs it), offer the model that works without it.
            const online = state.isConnected !== false && state.isInternetReachable !== false;
            // Right after Wi-Fi comes up reachability is still unknown; wait for a
            // verdict, and keep anything that fails for the next one. "Unreachable"
            // also retries: the retry asks our server itself (isDeviceOffline).
            if (state.isConnected === true && state.isInternetReachable !== null) {
                void retryPendingTranscriptionsRef.current?.();
            }
            if (online && offlineOfferPendingRef.current) {
                scheduleOfflineOffer();
            }
        });
        return () => {
            unsubscribe();
            if (offlineOfferTimerRef.current) clearTimeout(offlineOfferTimerRef.current);
        };
    }, [scheduleOfflineOffer]);

    /**
     * Who answers for this note. A protected note is only ever read by the model on
     * the phone, whatever the settings say: its text never reaches a server unencrypted.
     */
    const noteAIProvider = async () => (isProtectedRef.current ? 'local' as const : getEffectiveAIProvider());
    const noteAIProviderRef = useRef(noteAIProvider);
    noteAIProviderRef.current = noteAIProvider;
    /** Whether AI answers here right away: no sign-in, no download first. */
    const isAINear = async (): Promise<boolean> => {
        const provider = await noteAIProvider().catch(() => null);
        return provider === 'local' || provider === 'local_llm'
            ? isLocalLLMRuntimeAvailable() && !!(await getLocalLLMModelStatus().catch(() => null))?.isDownloaded
            : !!provider && !needsSignInForAI({ provider, isGuest, isAuthenticated, authLoading });
    };
    /** The same for "Find tasks" and "Improve", which a guest may try before the sign-in. */
    const areAIActionsNear = async (): Promise<boolean> => await isAINear()
        || (isGuest && await noteAIProvider().catch(() => null) === 'vaulto_ai' && await guestAiOffered().catch(() => false));
    const areAIActionsNearRef = useRef(areAIActionsNear);
    areAIActionsNearRef.current = areAIActionsNear;

    /**
     * Destructive agent results (clearing, whole-note rewrites, checklist removals) are
     * gated here. The backend flags them; nothing may be written until the user agrees.
     */
    const confirmAgentChange = useCallback(
        async (kind?: string, serverMessage?: string | null, removedItems: string[] = []): Promise<boolean> => {
            const localizedKey = kind ? AGENT_CONFIRMATION_KEYS[kind] : undefined;
            const baseQuestion =
                (localizedKey ? t(localizedKey) : '') ||
                (serverMessage || '').trim() ||
                t('edit.agent.confirmTitle');
            // Name what goes away, so the user can check it before applying.
            const shownItems = removedItems.slice(0, 8).map((item) => `• ${item}`);
            if (removedItems.length > shownItems.length) shownItems.push('…');
            const question = shownItems.length > 0
                ? `${baseQuestion}\n\n${shownItems.join('\n')}`
                : baseQuestion;

            return await new Promise<boolean>((resolve) => {
                appAlert(
                    t('edit.agent.confirmTitle'),
                    question,
                    [
                        { text: t('common.cancel'), style: 'cancel', onPress: () => resolve(false) },
                        {
                            text: t('edit.agent.apply'),
                            style: kind === 'clear_content' || kind === 'remove_items' ? 'destructive' : 'default',
                            onPress: () => resolve(true),
                        },
                    ],
                    { cancelable: true, onDismiss: () => resolve(false) }
                );
            });
        },
        [t]
    );

    /** After the sign-in the editor comes back and the tapped action goes on. */
    const askAiSignIn = (callback: () => void, source: SignInPromptSource, why: { reason: GuestAiRefusal; maxChars?: number | null }) => {
        pendingAiActionRef.current = callback;
        setAiAuthSource(source);
        setAiAuthReason(why);
        setShowAiAuthModal(true);
        recordSignInPrompt(source);
    };

    /**
     * The server (or the check before sending) refused a guest's try: the sign-in,
     * saying why. False for any other error.
     */
    const askAiSignInAfterRefusal = (error: unknown, source: GuestAiFeature, callback: () => void): boolean => {
        const reason = guestAiRefusedReason(error);
        if (!reason) return false;
        setGuestAiLeft(null);
        // After the sheet that asked has closed: another one opened meanwhile never shows on Android.
        setTimeout(() => askAiSignIn(callback, source, { reason, maxChars: (error as { maxChars?: number | null }).maxChars }), 350);
        return true;
    };
    const askAiSignInAfterRefusalRef = useRef(askAiSignInAfterRefusal);
    askAiSignInAfterRefusalRef.current = askAiSignInAfterRefusal;

    /** An AI action gave its result: the offer under the text is over, and a guest has one try less. */
    const noteAiResult = useCallback(async (byRules = false) => {
        void endFirstTextActions();
        if (byRules) {
            // Found by the phone's own rules: no try was spent, none to count.
            setGuestAiLeft(null);
            return;
        }
        const left = await guestAiCallsLeft().catch(() => null);
        setGuestAiLeft((shown) => (shown === null ? null : left));
    }, []);

    /** What the sign-in says about a guest's tries; null when it is not about them. */
    const guestAiReasonText = ({ reason, maxChars }: { reason: GuestAiRefusal; maxChars?: number | null }): { title: string; text: string } | null => {
        if (reason === 'exhausted') return {
            title: t('guestAi.usedUpTitle', 'Keep using AI — free account'),
            text: t('guestAi.usedUpText', 'You’ve used the free tries without an account. The notes on this phone come with you.'),
        };
        if (reason === 'paused') return {
            title: t('guestAi.pausedTitle', 'AI without an account is paused'),
            text: t('guestAi.pausedText', 'Too many requests for now. Try again tomorrow, or sign in: a free account is not affected.'),
        };
        if (reason === 'text_too_long') return {
            title: t('guestAi.tooLongTitle', 'This note is too long to try without an account'),
            text: maxChars
                ? t('guestAi.tooLongText', 'Without an account, AI takes up to {{max}} characters. With a free account it takes longer notes.', { max: maxChars.toLocaleString(i18n.language) })
                : t('alerts.aiLockedText', 'Vaulto AI works with a free account. AI on this device works without one.'),
        };
        return null;
    };
    const guestAiReasonTextRef = useRef(guestAiReasonText);
    guestAiReasonTextRef.current = guestAiReasonText;

    const handleAiAccess = async (callback: () => void, source: SignInPromptSource = 'improve') => {
        // Decided now, not from the last focus: a model downloaded or a sign-in
        // finished meanwhile changes who answers.
        const provider = await noteAIProvider().catch(() => currentAIProvider);
        if (provider !== currentAIProvider) setCurrentAIProvider(provider);
        const needsLocalLLMRuntime =
            provider === 'local_llm' ||
            provider === 'local';

        if (needsLocalLLMRuntime && !isLocalLLMRuntimeAvailable()) {
            appAlert(
                t('alerts.localLlmUnavailableTitle', 'On-device AI is unavailable'),
                t('alerts.localLlmUnavailableText', 'This version of the app cannot run AI on the device. Update the app or turn off "Only on this device" in Settings.'),
            );
            return;
        }

        if (needsLocalLLMRuntime) {
            const llmStatus = await getLocalLLMModelStatus().catch(() => null);
            if (!llmStatus?.isDownloaded) {
                appAlert(
                    t('localAI.modelMissingTitle', 'Download the AI model'),
                    source === 'tasks' ? t('edit.tasks.needsModel', 'To find tasks in this text, AI needs one download.') : isOnDeviceAIOnly() ? t('vaultoAI.modelMissing', 'Vaulto AI runs on this device. Download its text model once ({{size}}) in Settings → Voice & AI.', {
                        size: llmStatus ? formatModelSize(llmStatus.selectedModel.sizeBytes, t) : '',
                    }) : t('localAI.modelMissingDesc', 'On-device AI needs its model ({{size}}). Turn on "AI without internet" in Settings → Voice & AI; after that everything works offline.', {
                        size: llmStatus?.selectedModel.sizeLabel ?? '',
                    }),
                    [
                        { text: t('common.cancel'), style: 'cancel' },
                        {
                            text: t('localAI.openSettings', 'Open Settings'),
                            onPress: () => {
                                // Back with the model downloaded, the tapped action goes on.
                                pendingAiActionRef.current = callback;
                                navigation.navigate('Settings', { section: 'voice' });
                            },
                        },
                    ],
                );
                return;
            }
        }

        // No session at all counts too (the first seconds after install, before
        // the guest session exists): a request then fails with no way to sign in.
        // A guest has a few tries of Find tasks and Improve before that (services/guestAiTrial).
        const guestAi = isGuest && provider === 'vaulto_ai' && isGuestAiFeature(source)
            ? await guestAiStatus().catch(() => null)
            : null;
        const guestMayTry = !!guestAi && guestAi.refusal === null;
        setGuestAiLeft(guestMayTry ? guestAi.left : null);
        if (needsSignInForAI({ provider, isGuest, isAuthenticated, authLoading, guestMayTry })) {
            // A guest's downloaded model answers by itself (effectiveProvider). Only
            // when the downloaded models were switched off is one tap left: turn
            // them back on, and the tapped action goes on.
            const offline = await getOfflineStatus().catch(() => null);
            if (offline?.aiReady && isLocalLLMRuntimeAvailable()) {
                appAlert(
                    t('settings.models.aiReadyTitle', 'AI on this device is ready'),
                    t('settings.models.aiReadyGuestOff', 'Without an account, AI runs on this device. Downloaded models are switched off; turn them on to use it.'),
                    [
                        { text: t('common.notNow', 'Not now'), style: 'cancel' },
                        {
                            text: t('settings.models.turnOn', 'Turn on'),
                            onPress: () => {
                                void (async () => {
                                    await setLocalModelsEnabled(true);
                                    void handleAiAccessRef.current(callback, source);
                                })();
                            },
                        },
                    ],
                );
                return;
            }
            askAiSignIn(callback, source, { reason: guestAi?.refusal ?? 'account' });
            return;
        }
        // The allowance is known to be used up: the limit sheet (with its reset
        // date) right away, not after a request that can only be refused. With the
        // model on this phone nothing is used up: it answers instead (AIService).
        if (provider === 'vaulto_ai' && isAiLimitKnown() && !(await canUseDeviceModel())) {
            // After the menu that asked has closed: a sheet opened while another
            // one is still closing never shows on Android.
            setTimeout(() => onLimitReached.emit(LLM_LIMIT_REASON), 350);
            return;
        }
        callback();
    };

    // An AI action held back by a gate (sign in, model download). It resumes when
    // the editor is back in front and the gate is passed; otherwise it is dropped.
    const pendingAiActionRef = useRef<(() => void) | null>(null);
    const handleAiAccessRef = useRef(handleAiAccess);
    handleAiAccessRef.current = handleAiAccess;
    const aiAuthSourceRef = useRef(aiAuthSource);
    aiAuthSourceRef.current = aiAuthSource;
    useFocusEffect(
        useCallback(() => {
            const pending = pendingAiActionRef.current;
            if (!pending) return undefined;
            let active = true;
            void (async () => {
                const provider = await noteAIProviderRef.current().catch(() => null);
                const local = provider === 'local' || provider === 'local_llm';
                const ready = local
                    ? !!(await getLocalLLMModelStatus().catch(() => null))?.isDownloaded
                    : provider === 'vaulto_ai' && isAuthenticated && !isGuest;
                if (!active || pendingAiActionRef.current !== pending) return;
                pendingAiActionRef.current = null;
                if (ready) void handleAiAccessRef.current(pending, aiAuthSourceRef.current);
                else clearAuthReturn();
            })();
            return () => { active = false; };
        }, [isAuthenticated, isGuest]),
    );



    // After the protection change the local note is re-read; mirror it now so the
    // menu and the AI gates do not wait for that round trip.
    // Not stored: the menu goes back to what the note really is, and says so.
    const applyProtection = useCallback(async (next: { isProtected: boolean; sync: boolean }): Promise<boolean> => {
        const before = { isProtected: isProtectedRef.current, scope: storageScope };
        setIsProtected(next.isProtected);
        isProtectedRef.current = next.isProtected;
        setStorageScope(next.sync ? 'sync' : 'local_only');
        if (localNoteId) {
            try {
                await updateNoteProtection(localNoteId, next);
            } catch (error) {
                console.error('Failed to change the protection of a note', error);
                setIsProtected(before.isProtected);
                isProtectedRef.current = before.isProtected;
                setStorageScope(before.scope);
                appAlert(t('edit.saveFailed.title', 'Not saved'), getErrorMessage(error, ''));
                return false;
            }
        }
        return true;
    }, [localNoteId, storageScope, t, updateNoteProtection]);

    const confirm = useCallback((title: string, message: string, action: string, destructive = false) =>
        new Promise<boolean>((resolve) => {
            appAlert(title, message, [
                { text: t('common.cancel'), style: 'cancel', onPress: () => resolve(false) },
                { text: action, style: destructive ? 'destructive' : 'default', onPress: () => resolve(true) },
            ], { cancelable: true, onDismiss: () => resolve(false) });
        }), [t]);

    const accountEncrypted = isAuthenticated && !isGuest && getCryptoMode() === 'e2ee';

    const handleProtectNote = useCallback(async () => {
        const signedIn = isAuthenticated && !isGuest;
        const lines = [t('edit.protected.protectDesc', 'The text never leaves this device unencrypted: AI features and cloud voice transcription are turned off for this note. Voice is transcribed on the device.')];
        if (signedIn && !accountEncrypted && localNoteId) {
            lines.push(t('edit.protected.protectNoE2ee', 'End-to-end encryption is off, so the note is removed from the server and your other devices and stays on this device until you turn encryption on.'));
        }
        const ok = await confirm(t('edit.protected.protectTitle', 'Protect this note?'), lines.join('\n\n'), t('edit.protected.protect', 'Protect'));
        if (ok) await applyProtection({ isProtected: true, sync: true });
    }, [accountEncrypted, applyProtection, confirm, isAuthenticated, isGuest, localNoteId, t]);

    const handleUnprotectNote = useCallback(async () => {
        const ok = await confirm(
            t('edit.protected.unprotectTitle', 'Remove protection?'),
            t('edit.protected.unprotectDesc', 'The note syncs like any other note again, and AI features can send its text to the server.'),
            t('edit.protected.unprotect', 'Remove protection'),
        );
        if (ok) await applyProtection({ isProtected: false, sync: true });
    }, [applyProtection, confirm, t]);

    const handleProtectedSyncToggle = useCallback(async () => {
        const syncOn = normalizeScope(storageScope) === 'sync';
        if (syncOn) {
            const ok = await confirm(
                t('edit.protected.syncOffTitle', 'Keep only on this device?'),
                t('edit.protected.syncOffDesc', 'The note is removed from the server and your other devices. If this device is lost or the app is deleted, the note is gone for good — there is no copy anywhere.'),
                t('edit.protected.syncOff', 'Turn off sync'),
                true,
            );
            if (ok) await applyProtection({ isProtected: true, sync: false });
            return;
        }
        if (!(await applyProtection({ isProtected: true, sync: true }))) return;
        if (!accountEncrypted) {
            appAlert(
                t('edit.protected.syncWaitsTitle', 'Sync waits for encryption'),
                isAuthenticated && !isGuest
                    ? t('edit.protected.syncWaitsE2ee', 'Protected notes sync only end-to-end encrypted. Turn on encryption in Settings → Cloud Sync and the note syncs.')
                    : t('edit.protected.syncWaitsSignIn', 'Without an account notes stay on this device. Sign in and turn on end-to-end encryption to sync.'),
            );
        }
    }, [accountEncrypted, applyProtection, confirm, isAuthenticated, isGuest, storageScope, t]);

    // Why the model download was opened: live dictation (start it afterwards), a
    // protected recording, or turning on free on-device transcription.
    const [whisperModalPurpose, setWhisperModalPurpose] = useState<'dictate' | 'protected' | 'enable' | 'offline'>('dictate');
    // The download starts without its own "Download?" step (the choice that opened it named it).
    // Free on-device transcription, offered where it helps: once after a few
    // cloud recordings, and once after a recording made without internet.
    const onDeviceOfferedRef = useRef(false);
    const offerOnDeviceTranscription = useCallback(async (reason: 'suggest' | 'offline') => {
        if (!LOCAL_WHISPER_ENABLED || onDeviceOfferedRef.current) return;
        if (await isOnDeviceTranscriptionActive()) return;
        const modelReady = (await getLocalWhisperModelStatus().catch(() => null))?.isDownloaded;
        // A downloaded model already takes over offline and when cloud minutes run out.
        if (modelReady) return;
        if (await getOnDeviceOfferShown(reason)) return;
        // Never in place of something the person may act on (Undo, a failed request).
        if (agentNoticeRef.current) return;
        await setOnDeviceOfferShown(reason);
        onDeviceOfferedRef.current = true;
        // A quiet pill with one button, not a dialog over the note right as the
        // text comes in; it goes away by itself.
        showAgentNotice({
            kind: 'offer',
            message: reason === 'offline'
                ? t('edit.onDeviceOffer.offlineNotice', 'Text even without internet: get the speech model')
                : t('edit.onDeviceOffer.suggestNotice', 'Free transcription on this device'),
        });
    }, [showAgentNotice, t]);

    offerOnDeviceTranscriptionRef.current = offerOnDeviceTranscription;

    // The user chose the phone and it keeps being slow (see localSpeechSpeed):
    // suggest the cloud once in a while. Not for protected notes or without
    // internet, where the phone is the only option.
    const suggestCloudIfSlow = useCallback(async () => {
        if (isOnDeviceAIOnly() || isProtectedRef.current || !(await getOnDeviceTranscription())) return;
        if (await isDeviceOffline()) return;
        if (!(await takeSlowTranscriptionHint())) return;
        if (slowDeviceHintTimerRef.current) clearTimeout(slowDeviceHintTimerRef.current);
        setSlowDeviceHint(true);
        slowDeviceHintTimerRef.current = setTimeout(() => setSlowDeviceHint(false), 10000);
    }, []);

    const switchToCloudTranscription = useCallback(async () => {
        if (slowDeviceHintTimerRef.current) clearTimeout(slowDeviceHintTimerRef.current);
        setSlowDeviceHint(false);
        // Same as turning off "Only on this device": the models stay for offline use.
        await setOnDeviceTranscription(false);
        // Settings and the first screen switch it off with that choice; left off,
        // every recording would still go to the slow phone.
        await setCloudAIEnabled(true);
        const provider = await getAIProvider();
        if (provider === 'local' || provider === 'local_whisper' || provider === 'local_llm') {
            await setAIProvider('vaulto_ai');
        }
        void getEffectiveAIProvider().then(setCurrentAIProvider).catch(() => undefined);
        showToast(t('edit.slowDevice.switched', 'Done'));
    }, [t]);

    /** `once`: after a recording it is asked once ever; later ones say it in a line, and the note's own banner has the button. */
    const promptOnDeviceModelRequired = useCallback(async (once = false) => {
        // Already on its way ("Keep it on this phone instead"): nothing to decide.
        if (isPhoneModelComing()) {
            showToast(t('phoneSwitch.savedUntilReady', 'Saved · text once the download finishes'), 4500);
            return;
        }
        if (once) {
            if (await getMicHintSeen('speechModelPrompt').catch(() => false)) {
                showToast(t('voice.privateModelMissing', 'Saved · download the speech model for text'), 4000);
                return;
            }
            void setMicHintSeen('speechModelPrompt');
        }
        appAlert(
            t('edit.protected.modelTitle', 'Recording saved without text'),
            isProtectedRef.current
                ? t('edit.protected.modelDesc', 'Protected notes are transcribed only on the device. Download the speech model once to get text from recordings.')
                : t('voice.privateModelMissing', 'Saved · download the speech model for text'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('edit.protected.modelDownload', 'Download model'),
                    onPress: () => {
                        setWhisperModalPurpose('protected');
                        setShowLocalWhisperModal(true);
                    },
                },
            ],
        );
    }, [t]);

    // A shared file over the cloud's 25 MB / 30 minutes and no speech model on
    // the phone: said why, with the model offered (it has no such limit).
    const promptTooLongForCloud = useCallback(() => {
        appAlert(
            t('voice.tooLongForCloudTitle', 'Too long for cloud transcription'),
            t('voice.tooLongForCloudDesc', 'The recording is saved. Cloud transcription takes up to 30 minutes or 25 MB at once. Download the speech model to transcribe this recording on your phone.'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('edit.protected.modelDownload', 'Download model'),
                    onPress: () => {
                        // After the download the saved recordings are transcribed.
                        setWhisperModalPurpose('protected');
                        setShowLocalWhisperModal(true);
                    },
                },
            ],
        );
    }, [t]);

    // Text Appearance State
    // Known since an earlier read: the note's editor starts with the screen, not
    // after a spinner (loadSettings below still reads them again).
    const [knownAppearance] = useState(() => (routeNoteId === undefined ? null : peekTextAppearance() ?? null));
    const [fontSize, setFontSizeState] = useState(knownAppearance?.fontSize ?? 16);
    const [autoScalingEnabled, setAutoScalingEnabledState] = useState(knownAppearance?.autoScaling ?? false);
    const [appearanceReady, setAppearanceReady] = useState(knownAppearance !== null);
    const [noteViewReady, setNoteViewReady] = useState(true);
    const [checklistScaleLocks, setChecklistScaleLocksState] = useState<Record<string, number>>(knownAppearance?.checklistScaleLocks ?? {});
    const [draftOriginalChecklistScaleFactor, setDraftOriginalChecklistScaleFactor] = useState<number | null>(null);
    const [pendingCreationAutoScaleNoteId, setPendingCreationAutoScaleNoteId] = useState<string | null>(
        routeNoteId ? null : NEW_NOTE_AUTO_SCALE_DRAFT_ID
    );
    const [showAppearanceModal, setShowAppearanceModal] = useState(false);

    // AI Request History (Session based)
    const [requestHistory, setRequestHistory] = useState<string[]>([]);
    const requestHistoryRef = useRef<string[]>([]);

    const [activeFormats, setActiveFormats] = useState<MarkdownFormatType[]>([]);
    const [keyboardVisibleState, setKeyboardVisibleState] = useState(false);
    const [keyboardHeight, setKeyboardHeight] = useState(0);
    const [isColorPickerVisible, setIsColorPickerVisible] = useState(false);
    // Measured, since the toolbar grows while its Aa panel is open.
    const [toolbarHeight, setToolbarHeight] = useState(FLOATING_MIC_TOOLBAR_HEIGHT);
    const [titleFocused, setTitleFocused] = useState(false);
    const editorRef = useRef<RichTextEditorHandle>(null);
    const titleInputRef = useRef<TextInput>(null);
    const rawEditorRef = useRef<TextInput>(null);
    const handleContentChangeRef = useRef<(text: string) => void>(() => undefined);
    const keyboardVisibleRef = useRef(false);
    const visualEditorFocusedRef = useRef(false);
    /** Words were typed since the keyboard opened: the text is not replaced under them. */
    const typedSinceFocusRef = useRef(false);
    const visualKeyboardHideTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [visualPlainText, setVisualPlainText] = useState(() => richContentToPlainText(content));
    const embeddedAudioPaths = useMemo(() => extractEmbeddedAudioPaths(content), [content]);
    // Recordings kept although nothing was heard (services/silentRecordings).
    const [silentMarks, setSilentMarks] = useState(0);
    const [silentAudioPaths, setSilentAudioPaths] = useState<string[]>([]);
    useEffect(() => {
        let active = true;
        void silentRecordingPaths(embeddedAudioPaths).then((found) => {
            if (!active) return;
            const next = embeddedAudioPaths.filter((path) => found.has(path));
            setSilentAudioPaths((prev) => (prev.join('\n') === next.join('\n') ? prev : next));
        });
        return () => { active = false; };
    }, [embeddedAudioPaths, silentMarks]);

    // Markdown round-trips drop an audio card's length, so a card could read
    // 0:00 until played. Fill it from the recordings stored for this note.
    useEffect(() => {
        if (!appearanceReady || !noteViewReady || embeddedAudioPaths.length === 0) return;
        const durations = new Map<string, number>();
        voiceRecordings.forEach((rec) => {
            const path = normalizeAttachedAudioPath(rec.file_path);
            if (path && rec.duration > 0) durations.set(path, rec.duration);
        });
        const mainPath = normalizeAttachedAudioPath(existingNote?.audio_file_path);
        if (mainPath && existingNote?.audio_duration && !durations.has(mainPath)) {
            durations.set(mainPath, existingNote.audio_duration);
        }
        const silent = new Set(silentAudioPaths);
        const push = () => embeddedAudioPaths.forEach((path) => {
            const duration = durations.get(normalizeAttachedAudioPath(path) || '');
            // Silence is drawn as a flat line instead of a made-up waveform.
            if (duration || silent.has(path)) {
                editorRef.current?.setAudioEmbedState({ path, ...(duration ? { duration } : {}), ...(silent.has(path) ? { silent: true } : {}) });
            }
        });
        push();
        // The page may still be loading on open; repeat once it has settled
        // (a slow phone can take a few seconds to lay out the note).
        const timers = [1200, 3500].map((delay) => setTimeout(push, delay));
        return () => timers.forEach(clearTimeout);
    }, [appearanceReady, noteViewReady, embeddedAudioPaths, silentAudioPaths, voiceRecordings, existingNote?.audio_file_path, existingNote?.audio_duration]);

    const improvementDraftsRef = useRef<Record<string, string>>({});
    const improvementSavedRef = useRef<Record<string, string>>({});
    const improvementTitleDraftsRef = useRef<Record<string, string>>({});
    const improvementTitleSavedRef = useRef<Record<string, string>>({});
    const checklistScaleLocksRef = useRef<Record<string, number>>(knownAppearance?.checklistScaleLocks ?? {});

    const resolveImprovementVariantTitle = useCallback((variantId: string): string => {
        const draftTitle = improvementTitleDraftsRef.current[variantId];
        if (typeof draftTitle === 'string') {
            // What the user is typing right now stays untouched.
            return draftTitle;
        }
        // Stored titles predate the markdown stripping done at creation time, so
        // heal them on read - the title field is a plain TextInput and would
        // otherwise show "**Итоги**" verbatim.
        const improvement = noteImprovements.find((imp) => imp.id === variantId);
        const improvementTitle = stripStoredTitleMarkdown(improvement?.title || '');
        if (improvementTitle) {
            return improvementTitle;
        }
        // Never the label: it names the step ("AI Agent", "Summarize"), and a
        // version saved with it as its title showed that on the notes list.
        return existingNote?.title || '';
    }, [existingNote?.title, noteImprovements]);

    // Queue for transcribed text tasks to ensure strict sequential agent processing
    const agentQueue = useRef<AgentQueueTask[]>([]);
    const activeAgentTasksRef = useRef<AgentQueueTask[]>([]);
    const pendingVoiceInsertionsRef = useRef<Map<string, PendingVoiceInsertion>>(new Map());
    const derivedVariantBySourceRef = useRef<Record<string, string>>({});
    const [queueLength, setQueueLengthState] = useState(0);
    const [activeAITasks, setActiveAITasks] = useState<AIActiveTask[]>([]);
    const isProcessingQueue = useRef(false);
    const agentSessionIdRef = useRef(0);
    const isTranscribingRef = useRef(isTranscribing);
    const isAIProcessingRef = useRef(isAIProcessing);
    const queueLengthRef = useRef(queueLength);

    // Ref to hold the absolute latest content to ensure queue picks up changes from previous steps
    const currentContentRef = useRef(content);
    const reservedDrawingNoteId = useRef<string | null>(null);
    const reservingDrawingNoteId = useRef<Promise<string> | null>(null);
    const drawingOwnerRef = useRef(userId);
    const drawingSessionOwner = useRef(userId);
    const drawingSessionToken = useRef('');
    drawingOwnerRef.current = userId;
    const drawingPatchVersion = useRef(0);
    const drawingSessionId = useRef<string | null>(null);
    const drawingSessionEpoch = useRef(0);
    const drawingPatches = useRef(new Map<string, {
        src: string | null; anchor: DrawingHtmlAnchor | null; version: number; variant: string; epoch: number;
    }>());
    // A page answer can predate a canvas save even when it arrives afterwards.
    const withDrawingPatches = (html: string, since: number, variant: string): string => {
        drawingPatches.current.forEach((patch, id) => {
            if (patch.variant === variant && (patch.version > since
                || drawingSessionId.current === id && patch.epoch === drawingSessionEpoch.current)) {
                html = upsertDrawingInHtml(html, id, patch.src, patch.anchor);
            }
        });
        return html;
    };
    // What each variant's text was last committed as by a queued write. A read
    // that happens while another variant is on screen resolves this instead of
    // the note's load-time snapshot, which goes stale the moment a background
    // write to the original lands.
    const lastWrittenContentRef = useRef<Record<string, string>>({});
    // One write at a time per variant: a read-modify-write that starts while
    // another is in flight must not persist over its result.
    const [variantWriteQueue] = useState(createVariantWriteQueue);
    // Ref to track active variant for queue processing
    const activeVariantIdRef = useRef(activeVariantId);

    // Refs for safe note creation (prevent duplicates)
    const isCreatingNote = useRef(false);
    const pendingSaveAfterCreate = useRef(false);
    const currentTitleRef = useRef(title);
    const titleLockRef = useRef<boolean>(!!(existingNote?.title || (!routeNoteId ? route.params?.initialTitle : '') || '').trim());

    const persistChecklistScaleLock = useCallback(async (variantId: string, scaleFactor: number) => {
        if (!variantId || !Number.isFinite(scaleFactor) || scaleFactor <= 0) {
            return;
        }

        const nextLocks = {
            ...checklistScaleLocksRef.current,
            [variantId]: scaleFactor,
        };

        checklistScaleLocksRef.current = nextLocks;
        setChecklistScaleLocksState(nextLocks);
        await setChecklistScaleLock(variantId, scaleFactor);
    }, []);

    const stageOriginalCreationAutoScale = useCallback((variantId: string, nextContent: string) => {
        if (
            !autoScalingEnabled ||
            variantId !== 'original' ||
            !pendingCreationAutoScaleNoteId
        ) {
            return;
        }

        const nextScale = resolveChecklistScaleForContent(nextContent, true);
        // The first scale a new checklist gets sticks: re-deriving it from the
        // item count made the font jump while typing (1.25x up to 8 items, then 1.15x).
        setDraftOriginalChecklistScaleFactor((current) => current ?? nextScale);

        const currentNoteId = localNoteIdRef.current;
        if (
            currentNoteId &&
            pendingCreationAutoScaleNoteId === currentNoteId &&
            nextScale !== null &&
            typeof checklistScaleLocksRef.current[currentNoteId] !== 'number'
        ) {
            void (async () => {
                await persistChecklistScaleLock(currentNoteId, draftOriginalChecklistScaleFactor ?? nextScale);
                setPendingCreationAutoScaleNoteId(null);
            })();
        }
    }, [autoScalingEnabled, draftOriginalChecklistScaleFactor, pendingCreationAutoScaleNoteId, persistChecklistScaleLock]);

    const handleCreatedNoteAutoScale = useCallback(async (newNoteId: string, contentForLock?: string) => {
        if (!newNoteId || pendingCreationAutoScaleNoteId !== NEW_NOTE_AUTO_SCALE_DRAFT_ID) {
            return;
        }

        if (!autoScalingEnabled) {
            setPendingCreationAutoScaleNoteId(null);
            setDraftOriginalChecklistScaleFactor(null);
            return;
        }

        const resolvedScale = draftOriginalChecklistScaleFactor ?? resolveChecklistScaleForContent(
            contentForLock ?? currentContentRef.current,
            true
        );

        if (resolvedScale !== null) {
            await persistChecklistScaleLock(newNoteId, resolvedScale);
            setPendingCreationAutoScaleNoteId(null);
            setDraftOriginalChecklistScaleFactor(resolvedScale);
            return;
        }

        setPendingCreationAutoScaleNoteId(newNoteId);
    }, [autoScalingEnabled, draftOriginalChecklistScaleFactor, pendingCreationAutoScaleNoteId, persistChecklistScaleLock]);

    /** `adopt`: the text came to the note from elsewhere, added to `base`; keys typed before the page shows it stay. */
    const syncVisibleContent = useCallback((nextContent: string, options?: { syncEditor?: boolean; adopt?: { base: string }; step?: boolean }) => {
        stageOriginalCreationAutoScale(activeVariantIdRef.current, nextContent);
        setContent(nextContent);
        currentContentRef.current = nextContent;
        // In the same render as the text: the character count briefly showed the
        // previous version's until the editor reported back.
        setVisualPlainText(richContentToPlainText(nextContent));
        if (options?.syncEditor === false) {
            editorRef.current?.loadNextContent();
        } else if (editMode === 'visual') {
            if (options?.adopt) editorRef.current?.adoptContent(nextContent, activeVariantIdRef.current, options.adopt.base);
            else if (options?.step) editorRef.current?.stepContent(nextContent, activeVariantIdRef.current);
            else editorRef.current?.setContent(nextContent, activeVariantIdRef.current);
        }
    }, [editMode, stageOriginalCreationAutoScale]);

    /** What this text of the note was last in step with the database at. */
    const openTextFor = useCallback((variantId: string): OpenText => (
        openTextsRef.current[variantId] ??= { text: improvementSavedRef.current[variantId] ?? '' }
    ), []);
    /** Another note is on screen, or the same one read anew. */
    const startOpenTexts = useCallback((note?: Note | null) => {
        const original = openTextOf(note);
        openTextsRef.current = { original };
        lastSavedTitle.current = original.title;
        lastSavedContent.current = original.text;
    }, []);
    const countTextWrite = useCallback(async <T,>(write: Promise<T>): Promise<T> => {
        textWritesRef.current += 1;
        try {
            return await write;
        } finally {
            textWritesRef.current -= 1;
        }
    }, []);
    /** An empty note is only deleted when its stored original is the one this screen knows. */
    const holdsOnlyWhatIsOpen = useCallback((stored: Note): boolean => {
        const open = openTextFor('original');
        // A stored text this phone has no key for reads as empty.
        return !stored.locked && isSameText(open.text, stripAudioEmbedsFromRichContent(stored.content || ''))
            && isSameTitle(open.title || '', stored.title || '');
    }, [openTextFor]);

    const syncVisibleTitle = useCallback((nextTitle: string) => {
        // Only programmatic loads go through here; user typing uses
        // handleTitleChange, so cleaning stored markdown is safe.
        const visibleTitle = stripStoredTitleMarkdown(nextTitle);
        setTitle(visibleTitle);
        currentTitleRef.current = visibleTitle;
    }, []);

    /** What the editor holds is of the version on screen: a new version's text gets there a render later. */
    const editorHoldsShown = () => !editorRef.current || editorRef.current.textKey() === activeVariantIdRef.current;
    /** The text the editor last had from its page, of the version on screen. */
    const reportedContent = (): string | undefined => (
        editorHoldsShown() ? editorRef.current?.latestReportedContent?.() : undefined
    );

    /** A finished drawing on its way into the note. */
    const drawingPlacementRef = useRef<Promise<unknown> | null>(null);
    const flushVisualEditorContent = useCallback(async (): Promise<string> => {
        await drawingPlacementRef.current?.catch(() => undefined);
        if (editMode !== 'visual') {
            return currentContentRef.current;
        }

        const patchVersion = drawingPatchVersion.current;
        const variant = activeVariantIdRef.current;
        let latestContent: string | undefined;
        // Out of the foreground Android pauses the page and React Native's
        // timers alike: neither the answer nor the timeout below came before
        // the app was opened again (then "did not answer in time", once per
        // open note). The text the page last pushed is the latest there.
        const inBackground = AppState.currentState !== 'active';

        if (!inBackground) try {
            // A new note's primer text first settles (no WebView involved):
            // the wait allows for that (keyboardPrimer.ts editorFlushTimeoutMs).
            const timeoutMs = editorFlushTimeoutMs(!!editorRef.current?.holdsPrimerText?.());
            latestContent = await Promise.race([
                Promise.resolve(editorRef.current?.flushPendingChanges?.()),
                new Promise<string | undefined>((resolve) => {
                    setTimeout(() => resolve(undefined), timeoutMs);
                }),
            ]);
        } catch (error) {
            console.error('Failed to flush visual editor content:', error);
            return currentContentRef.current;
        }

        if (!editorHoldsShown()) {
            return currentContentRef.current;
        }
        if (typeof latestContent === 'string') {
            latestContent = withDrawingPatches(latestContent, patchVersion, variant);
        }
        if (typeof latestContent !== 'string') {
            // The page did not answer in time (a busy phone): the text it last
            // pushed (after every change) is newer than what the screen last
            // got from the debounced report, which could still be the text
            // from before the last words (redroid check of 6a974b4).
            latestContent = reportedContent();
            if (typeof latestContent !== 'string') {
                return currentContentRef.current;
            }
            latestContent = withDrawingPatches(latestContent, patchVersion, variant);
            if (isUneditedRenderingOf(currentContentRef.current, latestContent)) {
                // Only the editor's form of the text the screen holds: nothing
                // was typed, and the note must not be saved (its date moved on
                // every open and Back on a busy phone).
                return currentContentRef.current;
            }
            if (!inBackground) console.warn('[NoteEditScreen] The editor did not answer in time; saving the text it last reported');
        } else if (isUneditedRenderingOf(currentContentRef.current, latestContent)) {
            // Edits reach the screen (onChange) before the flush answers: an
            // answer that is only the editor's rendering of the stored text
            // (Markdown turned into HTML) is not an edit to save.
            return currentContentRef.current;
        }

        const sanitizedLatestContent = stripAudioEmbedsFromRichContent(latestContent);
        currentContentRef.current = sanitizedLatestContent;
        if (activeVariantIdRef.current === 'original') {
            setContent(sanitizedLatestContent);
        } else {
            improvementDraftsRef.current[activeVariantIdRef.current] = sanitizedLatestContent;
            if (activeVariantIdRef.current === activeVariantId) {
                setContent(sanitizedLatestContent);
            }
        }

        return sanitizedLatestContent;
    }, [activeVariantId, editMode]);

    const showRawMarkdown = useCallback((markdown: string, sourceContent: string) => {
        rawSourceContentRef.current = sourceContent;
        rawMarkdownRef.current = markdown;
        setRawMarkdown(markdown);
    }, []);

    const enterRawMode = useCallback(async () => {
        setShowMenu(false);
        setIsEditing(false);
        if (editMode === 'raw') {
            return;
        }

        const latestContent = await flushVisualEditorContent();
        // Markdown has no form for a drawing: editing the text there would save
        // the note without it.
        if (latestContent.includes(DRAWING_MARKER)) {
            showToast(t('drawing.noMarkdown', 'Notes with drawings can\'t be edited as Markdown yet.'), 3500);
            return;
        }
        let markdown = richContentToMarkdown(latestContent);
        if (isRichHtmlContent(latestContent) && editorRef.current) {
            try {
                markdown = await editorRef.current.getMarkdown();
            } catch (error) {
                console.warn('Failed to serialize editor document, using HTML fallback:', error);
            }
        }

        showRawMarkdown(markdown, latestContent);
        setEditMode('raw');
    }, [editMode, flushVisualEditorContent, showRawMarkdown, t]);

    const handleRawTextChange = useCallback((text: string) => {
        rawSourceContentRef.current = stripAudioEmbedsFromRichContent(text);
        rawMarkdownRef.current = text;
        setRawMarkdown(text);
        handleContentChangeRef.current(text);
    }, []);

    const prepareEditorSnapshotForExit = useCallback(async () => {
        titleInputRef.current?.blur();
        rawEditorRef.current?.blur();
        editorRef.current?.blur();
        visualEditorFocusedRef.current = false;
        Keyboard.dismiss();
        await new Promise<void>((resolve) => {
            setTimeout(() => resolve(), 32);
        });
        await flushVisualEditorContent();
    }, [flushVisualEditorContent]);

    const resolveNoteViewState = useCallback((note?: Note | null) => {
        if (!note) {
            return {
                variantId: 'original',
                title: '',
                content: '',
            };
        }

        const nextVariantId = note.is_active
            ? 'original'
            : note.improvements?.find((imp) => imp.is_active)?.id || 'original';
        const nextImprovement = nextVariantId === 'original'
            ? null
            : note.improvements?.find((imp) => imp.id === nextVariantId) || null;

        return {
            variantId: nextVariantId,
            title: nextVariantId === 'original'
                ? note.title || ''
                : nextImprovement?.title || nextImprovement?.label || note.title || '',
            content: stripAudioEmbedsFromRichContent(nextVariantId === 'original'
                ? note.content || ''
                : nextImprovement?.content || note.content || ''),
        };
    }, []);

    useLayoutEffect(() => {
        if (
            !routeNoteId &&
            createdDraftNoteIdRef.current &&
            localNoteIdRef.current === createdDraftNoteIdRef.current
        ) {
            return;
        }

        if (routeNoteId === localNoteIdRef.current) {
            return;
        }

        reservedDrawingNoteId.current = null;
        reservingDrawingNoteId.current = null;
        setNoteViewReady(false);
        // Any queued write belongs to the note that was on screen; drop the
        // tails and the committed-text memory together with the note itself.
        variantWriteQueue.reset();
        lastWrittenContentRef.current = {};
        const targetNote = routeNoteId
            ? notes.find((note) => note.id === routeNoteId) || null
            : null;
        optimisticActiveVariant.current = null;
        setLocalNoteId(routeNoteId);
        localNoteIdRef.current = routeNoteId;
        setVoiceRecordings([]);
        setRecordingsPreviewUri(null);
        setRecordingsPreviewDuration(0);
        setPlayingRecordingId(null);
        // A retry still running for the previous note keeps its own state; this
        // note's banner and buttons must not wait on it.
        setTranscribingRecordingId(null);

        startOpenTexts(targetNote);
        if (!routeNoteId) {
            setActiveVariantId('original');
            activeVariantIdRef.current = 'original';
            syncVisibleTitle('');
            syncVisibleContent('', { syncEditor: false });
            pendingRouteNoteSyncRef.current = undefined;
            setPendingCreationAutoScaleNoteId(NEW_NOTE_AUTO_SCALE_DRAFT_ID);
            setDraftOriginalChecklistScaleFactor(null);
            setNoteViewReady(true);
            setReparseTrigger((prev) => prev + 1);
            return;
        }

        if (targetNote) {
            const nextState = resolveNoteViewState(targetNote);
            setActiveVariantId(nextState.variantId);
            activeVariantIdRef.current = nextState.variantId;
            syncVisibleTitle(nextState.title);
            syncVisibleContent(nextState.content, { syncEditor: false });
            pendingRouteNoteSyncRef.current = undefined;
            setPendingCreationAutoScaleNoteId(null);
            setDraftOriginalChecklistScaleFactor(null);
            setNoteViewReady(true);
            setReparseTrigger((prev) => prev + 1);
            return;
        }

        pendingRouteNoteSyncRef.current = routeNoteId;
    }, [notes, resolveNoteViewState, routeNoteId, startOpenTexts, syncVisibleContent, syncVisibleTitle]);

    useLayoutEffect(() => {
        const pendingRouteNoteId = pendingRouteNoteSyncRef.current;

        if (pendingRouteNoteId === undefined) {
            return;
        }

        if (pendingRouteNoteId !== (localNoteId ?? null)) {
            return;
        }

        const targetNote = pendingRouteNoteId
            ? notes.find((note) => note.id === pendingRouteNoteId) || null
            : null;

        if (pendingRouteNoteId && !targetNote) {
            return;
        }

        const nextState = resolveNoteViewState(targetNote);
        startOpenTexts(targetNote);
        setActiveVariantId(nextState.variantId);
        activeVariantIdRef.current = nextState.variantId;
        syncVisibleTitle(nextState.title);
        syncVisibleContent(nextState.content, { syncEditor: false });
        pendingRouteNoteSyncRef.current = undefined;
        setPendingCreationAutoScaleNoteId(null);
        setDraftOriginalChecklistScaleFactor(null);
        setNoteViewReady(true);
        setReparseTrigger((prev) => prev + 1);
    }, [localNoteId, notes, resolveNoteViewState, startOpenTexts, syncVisibleContent, syncVisibleTitle]);

    // Opened from a notification (or a link) after the note was deleted, or under
    // another account: say so instead of an empty editor for a note that is not there.
    const opensMissingNote = !!routeNoteId && !existingNote;
    useEffect(() => {
        if (!opensMissingNote || !routeNoteId || !userId) return undefined;
        let active = true;
        const timer = setTimeout(() => {
            // Shown before (deleted since, on another device): not this case.
            if (pendingRouteNoteSyncRef.current !== routeNoteId) return;
            void getNoteSyncMetaByIdLocal(userId, routeNoteId).then((stored) => {
                if (!active || (stored && !stored.deleted && !stored.pending_delete) || !navigation.canGoBack()) return;
                navigation.goBack();
                appAlert(t('edit.shortcutMissing'));
            });
        }, 1500);
        return () => { active = false; clearTimeout(timer); };
    }, [navigation, opensMissingNote, routeNoteId, t, userId]);

    const applyTrackedProcessingState = useCallback((patch: Partial<NoteProcessingState>, noteIdOverride?: string) => {
        const noteId = noteIdOverride ?? localNoteIdRef.current;
        if (!noteId) return;
        setNoteProcessingState(noteId, patch);
    }, []);

    const setTrackedIsTranscribing = useCallback((value: boolean, noteIdOverride?: string, options?: { textShown?: boolean }) => {
        // For another note (a retry that began there before this screen moved on):
        // only that note's state, not the pill of the note on screen.
        if (!noteIdOverride || !localNoteIdRef.current || noteIdOverride === localNoteIdRef.current) {
            setIsTranscribingState(value);
            // Only a new transcription takes it back: a later "ended" from the
            // flow's cleanup must not bring the pill back for its settle delay.
            if (value) setTranscriptShown(false);
            else if (options?.textShown) setTranscriptShown(true);
        }
        applyTrackedProcessingState({ isTranscribing: value }, noteIdOverride);
    }, [applyTrackedProcessingState]);

    const setTrackedIsAIProcessing = useCallback((value: boolean, noteIdOverride?: string) => {
        setIsAIProcessingState(value);
        applyTrackedProcessingState({ isAIProcessing: value }, noteIdOverride);
    }, [applyTrackedProcessingState]);

    const setTrackedQueueLength = useCallback((value: number, tasksMap: Map<string, AIActiveTask>, noteIdOverride?: string) => {
        const normalized = Math.max(0, value);
        setQueueLengthState(normalized);
        const activeTasks = Array.from(tasksMap.values());
        setActiveAITasks(activeTasks);
        applyTrackedProcessingState({ queueLength: normalized, activeTasks }, noteIdOverride);
    }, [applyTrackedProcessingState]);

    const getTaskRecordingIds = (task: AgentQueueTask): string[] => {
        if (task.recordingIds && task.recordingIds.length > 0) {
            return [...task.recordingIds];
        }
        if (task.recordingId) {
            return [task.recordingId];
        }
        return [];
    };

    const getPendingTaskCount = (tasks: AgentQueueTask[]): number => {
        return tasks.reduce((count, current) => {
            const recordingCount = getTaskRecordingIds(current).length;
            return count + Math.max(recordingCount, 1);
        }, 0);
    };

    const refreshTrackedQueueLength = useCallback(() => {
        const tasksMap = new Map<string, AIActiveTask>();
        if (activeAgentTasksRef.current.length > 0) {
            activeAgentTasksRef.current.forEach(t => {
                tasksMap.set(t.id, {
                    id: t.id,
                    text: t.transcribedText || '',
                });
            });
        }
        agentQueue.current.forEach(t => {
            if (!tasksMap.has(t.id)) {
                tasksMap.set(t.id, {
                    id: t.id,
                    text: t.transcribedText || '',
                });
            }
        });
        setTrackedQueueLength(getPendingTaskCount(agentQueue.current), tasksMap);
    }, [setTrackedQueueLength]);

    const getTaskKey = (task: AgentQueueTask): string => {
        return `${task.targetVariantId}|${task.micMode}|${!!task.isBackground}|${!!task.preserveOriginalOnInstruction}`;
    };

    const getRepresentativeRecordingId = (task: AgentQueueTask): string | undefined => {
        if (task.recordingIds && task.recordingIds.length > 0) {
            return task.recordingIds[task.recordingIds.length - 1];
        }
        return task.recordingId;
    };

    const resolveTaskTargetVariantId = useCallback((task: AgentQueueTask): string => {
        const baseTargetVariantId = task.targetVariantId || 'original';
        if (!task.followLatestDerivedVariant) {
            return hiddenVariantIdsRef.current.includes(baseTargetVariantId) ? 'original' : baseTargetVariantId;
        }

        const target = derivedVariantBySourceRef.current[baseTargetVariantId] || baseTargetVariantId;
        // A version waiting out its undo window (or already deleted) must not receive
        // dictation that would vanish with it; the original is the safe fallback.
        return hiddenVariantIdsRef.current.includes(target) ? 'original' : target;
    }, []);


    const syncTrackedProcessingToNote = useCallback((noteId: string) => {
        setNoteProcessingState(noteId, {
            isTranscribing: isTranscribingRef.current,
            isAIProcessing: isAIProcessingRef.current,
            queueLength: queueLengthRef.current,
        });
    }, []);

    useEffect(() => {
        if (!localNoteId) {
            setIsTranscribingState(false);
            setIsAIProcessingState(false);
            setQueueLengthState(0);
            setActiveAITasks([]);
            return;
        }
        return subscribeNoteProcessingState(localNoteId, (next) => {
            setIsTranscribingState(next.isTranscribing);
            setIsAIProcessingState(next.isAIProcessing);
            setQueueLengthState(next.queueLength);
            setActiveAITasks(next.activeTasks || []);
        });
    }, [localNoteId]);

    useEffect(() => {
        isTranscribingRef.current = isTranscribing;
    }, [isTranscribing]);

    useEffect(() => {
        isAIProcessingRef.current = isAIProcessing;
    }, [isAIProcessing]);

    useEffect(() => {
        queueLengthRef.current = queueLength;
    }, [queueLength]);

    useEffect(() => {
        if (editMode === 'visual' && visualEditorFocusedRef.current) {
            return;
        }

        setVisualPlainText(richContentToPlainText(content));
    }, [content, editMode]);

    // While typing the screen only shows whether there is any text: a pause
    // after each letter rendered all of it again with a long note's whole text.
    const visualPlainTextRef = useRef(visualPlainText);
    visualPlainTextRef.current = visualPlainText;
    const handlePlainTextChange = useCallback((text: string) => {
        const shown = visualPlainTextRef.current;
        if (keyboardVisibleRef.current && !!shown === !!text && !!shown.trim() === !!text.trim()) return;
        setVisualPlainText(text);
    }, []);
    useEffect(() => {
        if (keyboardVisibleState || editMode !== 'visual') return;
        setVisualPlainText(richContentToPlainText(currentContentRef.current));
    }, [editMode, keyboardVisibleState]);

    // On a busy phone effects run late: another version may be on screen by
    // then. The refs that say which one, and its text, are set together with
    // the state and never from an effect, which would put the older ones back.
    useEffect(() => {
        if ((existingNote?.title || '').trim()) {
            titleLockRef.current = true;
        }
    }, [existingNote?.title]);

    // Keep latest request history for queued async processing.
    useEffect(() => {
        requestHistoryRef.current = requestHistory;
    }, [requestHistory]);

    const clearAgentSessionState = useCallback(() => {
        agentSessionIdRef.current += 1;
        setRequestHistory([]);
        requestHistoryRef.current = [];
        agentQueue.current = [];
        activeAgentTasksRef.current = [];
        pendingVoiceInsertionsRef.current.clear();
        derivedVariantBySourceRef.current = {};
        refreshTrackedQueueLength();
    }, [refreshTrackedQueueLength]);

    const loadSettings = async () => {
        const [size, scaling, storedChecklistScaleLocks] = await Promise.all([
            getFontSize(),
            getAutoScalingEnabled(),
            getChecklistScaleLocks(),
        ]);
        setFontSizeState(size);
        setAutoScalingEnabledState(scaling);
        checklistScaleLocksRef.current = storedChecklistScaleLocks;
        setChecklistScaleLocksState(storedChecklistScaleLocks);
        setAppearanceReady(true);
    };

    useEffect(() => {
        if (localNoteId && userId) {
            getVoiceRecordingsLocal(userId, localNoteId).then((recs) => {
                setVoiceRecordings(recs);
            });
        }
    }, [localNoteId, userId]);

    const handleFontSizeChange = useCallback((size: number) => {
        void (async () => {
            await flushVisualEditorContent();
            setFontSizeState(size);
            setFontSize(size);
        })();
    }, [flushVisualEditorContent]);

    const handleAutoScalingChange = useCallback((enabled: boolean) => {
        void (async () => {
            await flushVisualEditorContent();
            setAutoScalingEnabledState(enabled);
            setAutoScalingEnabled(enabled);
        })();
    }, [flushVisualEditorContent]);

    useFocusEffect(
        useCallback(() => {
            loadSettings();
        }, [])
    );

    const shouldUseCreationAutoScalePreview = useMemo(() => (
        autoScalingEnabled &&
        activeVariantId === 'original' &&
        !!pendingCreationAutoScaleNoteId &&
        (
            pendingCreationAutoScaleNoteId === NEW_NOTE_AUTO_SCALE_DRAFT_ID ||
            pendingCreationAutoScaleNoteId === (localNoteId ?? null)
        )
    ), [activeVariantId, autoScalingEnabled, localNoteId, pendingCreationAutoScaleNoteId]);

    const activeVariantChecklistScaleFactor = useMemo(() => {
        // The original's scale is locked under the note's id (see
        // persistChecklistScaleLock): looked up as 'original' it was never found,
        // so the creation preview's larger checklist shrank back to 1x a moment
        // after the note was first saved, while typing its first item.
        const lockKey = activeVariantId === 'original' ? localNoteId : activeVariantId;
        const lockedScale = lockKey ? checklistScaleLocks[lockKey] : undefined;
        if (typeof lockedScale === 'number') {
            return lockedScale;
        }

        if (shouldUseCreationAutoScalePreview) {
            return draftOriginalChecklistScaleFactor;
        }

        return null;
    }, [activeVariantId, checklistScaleLocks, draftOriginalChecklistScaleFactor, localNoteId, shouldUseCreationAutoScalePreview]);

    useEffect(() => {
        // Late, for a version left since: its text would go over the one on
        // screen now, and be saved there. The next render brings this effect again.
        if (!existingNote || activeVariantIdRef.current !== activeVariantId) {
            return;
        }

        const shouldDeferExternalContentSync =
            editMode === 'visual' && visualEditorFocusedRef.current;

        // Initialize history with loaded content if it was empty (fixes Undo wiping content)
        const currentOriginalHist = variantHistories.current['original'];
        if (currentOriginalHist && currentOriginalHist.history.length === 1 && currentOriginalHist.index === 0) {
            const firstState = currentOriginalHist.history[0];
            if (!firstState.title && !firstState.content && (existingNote.title || existingNote.content)) {
                variantHistories.current['original'] = {
                    history: [{
                        title: existingNote.title || '',
                        content: stripAudioEmbedsFromRichContent(existingNote.content || '')
                    }],
                    index: 0
                };
                expectHistoryEcho('original');
            }
        }
        // An opened note's original had text from the start, whatever its history
        // recorded before the text arrived (see handleUndo).
        if (routeNoteId && hasMeaningfulRichContent(stripAudioEmbedsFromRichContent(existingNote.content || ''))) {
            loadedWithTextRef.current.add('original');
        }

        // Sync drafts for improvements
        if (noteImprovements.length > 0) {
            const drafts = { ...improvementDraftsRef.current };
            const saved = { ...improvementSavedRef.current };
            const titleDrafts = { ...improvementTitleDraftsRef.current };
            const titleSaved = { ...improvementTitleSavedRef.current };
            const noteImprovementIds = new Set(noteImprovements.map(imp => imp.id));

            Object.keys(drafts).forEach((id) => {
                if (!noteImprovementIds.has(id)) {
                    delete drafts[id];
                    delete saved[id];
                    delete titleDrafts[id];
                    delete titleSaved[id];
                }
            });

            noteImprovements.forEach(imp => {
                const contentValue = stripAudioEmbedsFromRichContent(imp.content ?? '');
                const titleValue = stripStoredTitleMarkdown(imp.title || '');

                // A text stored since then comes in through takeStoredText.
                if (saved[imp.id] === undefined) {
                    drafts[imp.id] = contentValue;
                    saved[imp.id] = contentValue;
                    openTextsRef.current[imp.id] = { text: contentValue };
                }

                if (titleSaved[imp.id] === undefined) {
                    titleDrafts[imp.id] = titleValue;
                    titleSaved[imp.id] = titleValue;
                } else if (titleSaved[imp.id] === titleDrafts[imp.id]) {
                    titleDrafts[imp.id] = titleValue;
                    titleSaved[imp.id] = titleValue;
                }

                // A version that is open when the note loads had no Undo baseline:
                // its first change (a ticked box) only became the baseline, so it
                // could not be undone. Start its history at the loaded text.
                if (!variantHistories.current[imp.id] && drafts[imp.id] !== undefined) {
                    variantHistories.current[imp.id] = {
                        history: [{ title: titleDrafts[imp.id] ?? titleValue, content: drafts[imp.id] }],
                        index: 0,
                    };
                    expectHistoryEcho(imp.id);
                    if (hasMeaningfulRichContent(drafts[imp.id])) loadedWithTextRef.current.add(imp.id);
                }

                if (!shouldDeferExternalContentSync && activeVariantId === imp.id && drafts[imp.id] !== undefined) {
                    // Not the text the editor gave: it may have gone on since.
                    if (drafts[imp.id] !== currentContentRef.current) syncVisibleContent(drafts[imp.id]);
                    syncVisibleTitle(titleDrafts[imp.id] ?? titleValue);
                }
            });
            improvementDraftsRef.current = drafts;
            improvementSavedRef.current = saved;
            improvementTitleDraftsRef.current = titleDrafts;
            improvementTitleSavedRef.current = titleSaved;
        } else {
            improvementDraftsRef.current = {};
            improvementSavedRef.current = {};
            improvementTitleDraftsRef.current = {};
            improvementTitleSavedRef.current = {};
        }

        if (!shouldDeferExternalContentSync && activeVariantId !== 'original') {
            const nextTitle = resolveImprovementVariantTitle(activeVariantId);
            if (nextTitle !== title) {
                syncVisibleTitle(nextTitle);
            }
        }

        // With the original on screen these are what its editor last loaded or
        // saved: moved to a stored text it never showed, they made the next
        // save put the editor's text over it (a transcript that arrived while
        // the note was open empty). takeStoredText shows such a text.
        if (activeVariantId !== 'original') {
            lastSavedTitle.current = stripStoredTitleMarkdown(existingNote.title || '');
            lastSavedContent.current = stripAudioEmbedsFromRichContent(existingNote.content || '');
        }
    }, [existingNote, noteImprovements, activeVariantId, title, content, editMode, resolveImprovementVariantTitle, syncVisibleContent, syncVisibleTitle]);

    // Restore active variant from is_active flags when note loads
    useEffect(() => {
        if (!existingNote || activeVariantIdRef.current !== activeVariantId) return;
        if (editMode === 'visual' && visualEditorFocusedRef.current) return;

        const correctActiveVariantId = getInitialActiveVariantId();

        // Check if we are waiting for an optimistic update to settle (prevents flickering)
        if (optimisticActiveVariant.current) {
            if (correctActiveVariantId === optimisticActiveVariant.current) {
                // Server state matches our optimistic selection, we are synced
                optimisticActiveVariant.current = null;
            } else if (activeVariantId === optimisticActiveVariant.current) {
                // We are currently showing our optimistic choice, but server disagrees (lag).
                // Ignore the server update to prevent "flickering" back to original.
                console.log('[NoteEditScreen] Ignoring variant revert due to optimistic state:', {
                    current: activeVariantId,
                    serverSays: correctActiveVariantId
                });
                return;
            }
        }

        if (correctActiveVariantId !== activeVariantId) {
            console.log('[NoteEditScreen] Restoring active variant from is_active flags:', {
                current: activeVariantId,
                correct: correctActiveVariantId,
                parentActive: existingNote.is_active,
                improvementsCount: existingNote.improvements?.length || 0
            });

            setActiveVariantId(correctActiveVariantId);
            activeVariantIdRef.current = correctActiveVariantId;

            // Update content to show the correct variant
            if (correctActiveVariantId === 'original') {
                const nextTitle = existingNote.title || '';
                // Avoid wiping a non-empty in-memory title because of transient stale refresh.
                if (nextTitle.trim().length > 0 || !currentTitleRef.current.trim()) {
                    syncVisibleTitle(nextTitle);
                }
                const originalContent = stripAudioEmbedsFromRichContent(existingNote.content || '');
                openTextFor('original').text = originalContent;
                lastSavedContent.current = originalContent;
                syncVisibleContent(originalContent);
            } else {
                const improvement = existingNote.improvements?.find(i => i.id === correctActiveVariantId);
                if (improvement) {
                    const improvementContent = stripAudioEmbedsFromRichContent(improvement.content || '');
                    const improvementTitle =
                        improvementTitleDraftsRef.current[correctActiveVariantId] ??
                        (improvement.title || existingNote.title || '');
                    syncVisibleContent(improvementContent);
                    syncVisibleTitle(improvementTitle);
                    improvementDraftsRef.current[correctActiveVariantId] = improvementContent;
                    improvementSavedRef.current[correctActiveVariantId] = improvementContent;
                    openTextFor(correctActiveVariantId).text = improvementContent;
                    improvementTitleDraftsRef.current[correctActiveVariantId] = improvementTitle;
                    improvementTitleSavedRef.current[correctActiveVariantId] = improvementTitle;
                }
            }
        }
    }, [editMode, existingNote?.id, existingNote?.is_active, JSON.stringify(existingNote?.improvements?.map(i => ({ id: i.id, is_active: i.is_active }))), syncVisibleContent, syncVisibleTitle]);

    useEffect(() => {
        const loadSettings = async () => {
            const transcription = await getTranscriptionEnabled();
            setTranscriptionEnabled(transcription);
        };
        loadSettings();
    }, [isAuthenticated, isGuest]);

    useEffect(() => {
        const fetchAiOptions = async () => {
            setAiOptionsLoading(true);
            try {
                const options = await loadImprovementOptions();
                setAiOptions(options.length > 0 ? options : DEFAULT_IMPROVEMENT_OPTIONS);
            } finally {
                setAiOptionsLoading(false);
            }
        };

        fetchAiOptions();
    }, []);

    useEffect(() => {
        isMounted.current = true;
        return () => {
            isMounted.current = false;
            if (slowRetryTimerRef.current) clearTimeout(slowRetryTimerRef.current);
            slowRetryTimerRef.current = null;
        };
    }, []);

    useEffect(() => {
        if (editMode === 'visual' && visualEditorFocusedRef.current) return;
        if (activeVariantId !== 'original' && activeVariantIdRef.current === activeVariantId) {
            const exists = noteImprovements.some(imp => imp.id === activeVariantId);
            const isPendingOptimistic = optimisticActiveVariant.current === activeVariantId;
            const hasLocalVariantState =
                improvementDraftsRef.current[activeVariantId] !== undefined ||
                improvementSavedRef.current[activeVariantId] !== undefined;

            // Newly created/switching variants may be temporarily missing in refreshed list.
            if (!exists && !isPendingOptimistic && !hasLocalVariantState) {
                setActiveVariantId('original');
                activeVariantIdRef.current = 'original';
                const originalContent = stripAudioEmbedsFromRichContent(existingNote?.content || '');
                openTextFor('original').text = originalContent;
                lastSavedContent.current = originalContent;
                syncVisibleTitle(existingNote?.title || '');
                syncVisibleContent(originalContent);
            }
        }
    }, [activeVariantId, editMode, noteImprovements, existingNote?.content, existingNote?.title, syncVisibleContent, syncVisibleTitle]);

    // Handle history updates for current variant
    const updateHistory = (newTitle: string, newContent: string, variantIdOverride?: string) => {
        // Clear existing timeout to debounce history updates
        if (historyTimeoutRef.current) {
            clearTimeout(historyTimeoutRef.current);
        }

        const targetVariantId = variantIdOverride ?? activeVariantIdRef.current;

        const record = () => {
            historyTimeoutRef.current = null;
            pendingHistoryStepRef.current = null;
            const variantId = targetVariantId;
            const currentHistory = variantHistories.current[variantId];
            const hadUndo = !!currentHistory && currentHistory.index > 0;
            const hadRedo = !!currentHistory && currentHistory.index < currentHistory.history.length - 1;

            // The editor reporting back the Markdown it was just given (a new or
            // reopened version) is the same text, not an edit. That is expected
            // once, right after the app loaded it; later changes are all steps.
            const echoExpected = isHistoryEchoExpected(historyEchoExpectedAtRef.current[variantId], Date.now());
            delete historyEchoExpectedAtRef.current[variantId];

            const result = recordHistoryChange(
                currentHistory,
                { title: newTitle, content: newContent },
                { echoExpected, isEcho: isEditorEchoOf }
            );
            if (result.kind === 'unchanged') {
                return;
            }
            variantHistories.current[variantId] = result.history;
            if (result.kind === 'step' && (!hadUndo || hadRedo)) {
                setHistoryRevision(prev => prev + 1);
            }
        };
        pendingHistoryStepRef.current = record;
        historyTimeoutRef.current = setTimeout(record, 500); // 500ms debounce
    };

    /**
     * Before Undo/Redo: the words typed in the last moments, not reported or
     * not recorded yet, are a step of their own. Undo then takes those back,
     * and Redo has them; they used to go without a trace.
     */
    const settleHistory = () => {
        const latest = editMode === 'visual' ? reportedContent() : undefined;
        if (typeof latest === 'string' && !isUneditedRenderingOf(currentContentRef.current, latest)) {
            const text = stripAudioEmbedsFromRichContent(latest);
            currentContentRef.current = text;
            updateHistory(currentTitleRef.current, text);
        }
        if (historyTimeoutRef.current) clearTimeout(historyTimeoutRef.current);
        pendingHistoryStepRef.current?.();
    };

    // Immediate history update for discrete actions (AI, Voice)
    const updateHistoryImmediate = (newTitle: string, newContent: string, variantIdOverride?: string) => {
        if (historyTimeoutRef.current) {
            clearTimeout(historyTimeoutRef.current);
            pendingHistoryStepRef.current = null;
        }

        const variantId = variantIdOverride ?? activeVariantIdRef.current;
        variantHistories.current[variantId] = pushHistoryStep(
            variantHistories.current[variantId],
            { title: newTitle, content: newContent }
        );
        // The app put this text into the editor; its rendering comes back next.
        expectHistoryEcho(variantId);
    };

    const replaceCurrentHistoryState = useCallback((
        variantId: string,
        titleValue: string,
        contentValue: string
    ) => {
        const currentHistory = variantHistories.current[variantId];
        expectHistoryEcho(variantId);
        if (!currentHistory || currentHistory.history.length === 0 || currentHistory.index < 0) {
            variantHistories.current[variantId] = {
                history: [{ title: titleValue, content: contentValue }],
                index: 0,
            };
            return;
        }

        const safeIndex = Math.max(0, Math.min(currentHistory.index, currentHistory.history.length - 1));
        const nextHistory = [...currentHistory.history];
        nextHistory[safeIndex] = { title: titleValue, content: contentValue };
        variantHistories.current[variantId] = {
            history: nextHistory,
            index: safeIndex,
        };
    }, [expectHistoryEcho]);

    const scrubAudioFromVariantHistory = useCallback((variantId: string, audioPath: string) => {
        const currentHistory = variantHistories.current[variantId];
        if (!currentHistory || currentHistory.history.length === 0) {
            return;
        }

        variantHistories.current[variantId] = {
            ...currentHistory,
            history: currentHistory.history.map((entry) => ({
                ...entry,
                content: removeAudioFromRichContent(entry.content, audioPath),
            })),
        };
    }, []);

    const resolveVariantContent = useCallback((variantId: string): string => {
        if (variantId === 'original') {
            if (activeVariantIdRef.current === 'original') {
                return stripAudioEmbedsFromRichContent(currentContentRef.current);
            }
            // A write landed on the original while a version is on screen: the
            // store snapshot below predates it, so the committed text wins.
            const lastWritten = lastWrittenContentRef.current['original'];
            if (typeof lastWritten === 'string') {
                return stripAudioEmbedsFromRichContent(lastWritten);
            }
            return stripAudioEmbedsFromRichContent(existingNote?.content || '');
        }
        const draft = improvementDraftsRef.current[variantId];
        if (typeof draft === 'string') {
            return stripAudioEmbedsFromRichContent(draft);
        }
        const improvement = noteImprovements.find((imp) => imp.id === variantId);
        return stripAudioEmbedsFromRichContent(improvement?.content || '');
    }, [existingNote?.content, noteImprovements]);

    const resolveOriginalNoteContentForPersistence = useCallback((): string => {
        if (activeVariantIdRef.current === 'original') {
            return stripAudioEmbedsFromRichContent(currentContentRef.current);
        }
        return stripAudioEmbedsFromRichContent(
            lastWrittenContentRef.current.original ?? (lastSavedContent.current || existingNote?.content || '')
        );
    }, [existingNote?.content]);

    const isTodoImprovementVariant = useCallback((variantId: string, baseContent: string): boolean => {
        if (variantId === 'original') return false;
        if (TODO_LIST_LINE_REGEX.test(baseContent || '') || /data-type=(["'])taskItem\1/i.test(baseContent || '')) return true;
        return noteImprovements.find((imp) => imp.id === variantId)?.option_id === 'agent_todo';
    }, [noteImprovements]);

    const buildInsertedTextForVariant = useCallback((variantId: string, baseContent: string, dictatedText: string): string => {
        const normalizedText = dictatedText.trim();
        if (!normalizedText) return baseContent;
        if (variantId === 'original') {
            return appendSnippetToContent(baseContent, normalizedText);
        }

        if (isTodoImprovementVariant(variantId, baseContent)) {
            return appendDictationToTodoContent(baseContent, normalizedText);
        }

        return appendSnippetToContent(baseContent, normalizedText);
    }, [isTodoImprovementVariant]);

    const setVariantContentWithOptions = useCallback(async (
        variantId: string,
        /**
         * The next text, or a builder for it: a builder runs inside the write
         * with the text the previous writes to this variant have committed. A
         * caller that read the variant earlier must not write that stale base
         * over the newer text - pass the builder instead.
         */
        newText: string | ((committedText: string) => string),
        options?: {
            persist?: boolean;
            updateHistory?: boolean;
            /**
             * Called once the new text is in the editor, before it is saved:
             * the save can wait long behind a running sync on a busy phone,
             * and what waits for "the text is in" must not wait for it.
             */
            onShown?: () => void;
            /** The text is in the stored note with this id. */
            onSaved?: (noteId: string) => void;
            /** Throw when the text did not reach the database: the caller is about to delete its other copy. */
            mustSave?: boolean;
        }
    ): Promise<boolean> => {
        const persist = options?.persist ?? true;
        const updateHistoryState = options?.updateHistory ?? true;
        // The write belongs to the note it was issued for: a route switch must
        // not let a queued write land in the next note through the mutable ref.
        const issuedForNoteId = localNoteIdRef.current;
        // One at a time per variant, in call order: this is a read-modify-
        // write, and parallel writers (an echo, a dictation preview, a tag
        // line) would otherwise resolve the same base and the slower one
        // would persist its older text over the newer result.
        return variantWriteQueue.enqueue(variantId, async () => {
            if (localNoteIdRef.current !== issuedForNoteId) {
                // The screen moved to another note; this write is not its
                // business. Nothing is persisted and no editor state is touched.
                return false;
            }
            if (variantId === activeVariantIdRef.current) {
                // A transcript added to a new note while it is being typed.
                editorRef.current?.reportPrimerText?.();
            }
            let currentVariantContent = resolveVariantContent(variantId);
            // A text added while the person types: the keys the editor has not
            // reported yet are part of what it is added to.
            const isAddition = typeof newText === 'function';
            const pushed = isAddition && editMode === 'visual' && variantId === activeVariantIdRef.current && editorHoldsShown()
                ? editorRef.current?.pushedContent?.()
                : undefined;
            if (typeof pushed === 'string' && !isUneditedRenderingOf(currentVariantContent, pushed)) {
                currentVariantContent = stripAudioEmbedsFromRichContent(pushed);
            }
            const showInEditor = (text: string) => {
                if (isAddition) editorRef.current?.adoptContent(text, variantId, currentVariantContent);
                else editorRef.current?.setContent(text, variantId);
            };
            const sanitizedText = stripAudioEmbedsFromRichContent(
                typeof newText === 'function' ? newText(currentVariantContent) : newText
            );

            if (areTextsEquivalent(sanitizedText, currentVariantContent)) {
                return false;
            }

            // Recorded in the same synchronous block as the commit: readers
            // before the store answers (the next write's dedup, a tag line's
            // base) resolve this, not the stale load-time snapshot.
            lastWrittenContentRef.current[variantId] = sanitizedText;

            if (variantId === 'original') {
                if (activeVariantIdRef.current === 'original') {
                    setContent(sanitizedText);
                    currentContentRef.current = sanitizedText;
                    // In the same render as the text: Improve, the first-text
                    // actions and the character count follow it at once, not after
                    // an effect's extra render (seconds on a busy phone).
                    setVisualPlainText(richContentToPlainText(sanitizedText));
                    if (editMode === 'visual') {
                        showInEditor(sanitizedText);
                    }
                }
                if (updateHistoryState) {
                    updateHistoryImmediate(currentTitleRef.current, sanitizedText, 'original');
                }
                options?.onShown?.();
                if (persist && localNoteIdRef.current) {
                    // Claimed before the store answers: while the write is in
                    // flight, the duplicate-save check and the external-sync
                    // effect must not act on the previous value.
                    const previousSavedContent = lastSavedContent.current;
                    lastSavedContent.current = sanitizedText;
                    const noteId = localNoteIdRef.current;
                    const unsavedKey = `${noteId}:original`;
                    const open = openTextFor('original');
                    try {
                        await countTextWrite(updateNote(noteId, { content: sanitizedText }, open));
                        unsavedWritesRef.current.delete(unsavedKey);
                        options?.onSaved?.(noteId);
                    } catch (error) {
                        // Not saved: claiming otherwise would let the
                        // duplicate-save check drop the retry.
                        lastSavedContent.current = previousSavedContent;
                        if (!isLocalSaveError(error) || options?.mustSave) throw error;
                        // The text stays in the editor, unsaved: the editor
                        // says so and saves it again (autosaveRetry).
                        if (activeVariantIdRef.current !== 'original') {
                            unsavedWritesRef.current.set(unsavedKey, () => updateNoteRef.current(noteId, { content: sanitizedText }, open));
                        }
                        autosaveRetryRef.current?.failed(error);
                    }
                }
                return true;
            }

            if (activeVariantIdRef.current === variantId) {
                setContent(sanitizedText);
                currentContentRef.current = sanitizedText;
                setVisualPlainText(richContentToPlainText(sanitizedText));
                if (editMode === 'visual') {
                    showInEditor(sanitizedText);
                }
            }
            improvementDraftsRef.current[variantId] = sanitizedText;
            if (updateHistoryState) {
                updateHistoryImmediate(resolveImprovementVariantTitle(variantId), sanitizedText, variantId);
            }
            options?.onShown?.();
            if (persist && localNoteIdRef.current) {
                const noteId = localNoteIdRef.current;
                const unsavedKey = `${noteId}:${variantId}`;
                const open = openTextFor(variantId);
                const write = async () => {
                    await countTextWrite(updateImprovement(noteId, variantId, { content: sanitizedText }, open));
                    improvementSavedRef.current[variantId] = sanitizedText;
                };
                try {
                    await write();
                    unsavedWritesRef.current.delete(unsavedKey);
                } catch (error) {
                    console.error('Failed to save variant content update:', error);
                    if (isLocalSaveError(error)) {
                        if (activeVariantIdRef.current !== variantId) unsavedWritesRef.current.set(unsavedKey, write);
                        autosaveRetryRef.current?.failed(error);
                    }
                }
            }
            return true;
        });
    }, [editMode, resolveImprovementVariantTitle, resolveVariantContent, updateHistoryImmediate, updateImprovement, updateNote, variantWriteQueue]);

    const resolvePendingInsertionContext = useCallback((
        variantId: string,
        recordingId?: string
    ) => {
        const currentVariantContent = resolveVariantContent(variantId);
        if (!recordingId) {
            return {
                pending: null as PendingVoiceInsertion | null,
                contentWithoutPending: currentVariantContent,
                dictationContent: currentVariantContent,
            };
        }

        const pending = pendingVoiceInsertionsRef.current.get(recordingId);
        if (!pending || pending.variantId !== variantId) {
            return {
                pending: null as PendingVoiceInsertion | null,
                contentWithoutPending: currentVariantContent,
                dictationContent: currentVariantContent,
            };
        }

        return {
            pending,
            contentWithoutPending: currentVariantContent,
            dictationContent: appendSnippetToContent(currentVariantContent, pending.dictationContent.startsWith(pending.baseContent) ? pending.dictationContent.slice(pending.baseContent.length) : pending.dictationContent),
        };
    }, [resolveVariantContent]);

    // Removed the stale processing marker auto-cleanup useEffect since there are no more markers

    const insertPendingTranscriptionToVariant = useCallback(async (
        variantId: string,
        recordingId: string,
        dictatedText: string
    ): Promise<boolean> => {
        const normalizedText = dictatedText.trim();
        if (!normalizedText) return false;

        const baseContent = resolveVariantContent(variantId);
        const dictationContent = buildInsertedTextForVariant(variantId, baseContent, normalizedText);
        const pending: PendingVoiceInsertion = {
            recordingId,
            variantId,
            baseContent,
            dictationContent,
            // Composed again inside the write from the committed text, so a
            // write queued ahead cannot be overwritten by this snapshot.
            insertedText: normalizedText,
        };

        // Register pending so we know where to append when finished
        pendingVoiceInsertionsRef.current.set(recordingId, pending);
        return true;
    }, [buildInsertedTextForVariant, resolveVariantContent, setVariantContentWithOptions]);

    const applyPlainTextToVariant = useCallback(async (
        variantId: string,
        dictatedText: string,
        /** The text is in the editor (the save may still be running). */
        onShown?: () => void,
        onSaved?: (noteId: string) => void,
    ): Promise<boolean> => {
        const normalizedText = dictatedText.trim();
        if (!normalizedText) return false;

        // Composed inside the write from the committed text: a caller that
        // resolved the base earlier must not write it over a newer result.
        return await setVariantContentWithOptions(
            variantId,
            (committed) => buildInsertedTextForVariant(variantId, committed, normalizedText),
            {
                persist: true,
                updateHistory: true,
                onShown,
                onSaved,
            },
        );
    }, [buildInsertedTextForVariant, setVariantContentWithOptions]);

    const finalizePendingInsertionAsDictation = useCallback(async (
        variantId: string,
        recordingId?: string,
        fallbackText?: string
    ): Promise<boolean> => {
        const { pending } = resolvePendingInsertionContext(variantId, recordingId);
        if (recordingId && pending) {
            pendingVoiceInsertionsRef.current.delete(recordingId);
            // Recomposed from the committed text inside the write; the recorded
            // snapshot (dictationContent) is only the fallback shape of it.
            return await setVariantContentWithOptions(
                variantId,
                (committed) => buildInsertedTextForVariant(
                    variantId,
                    committed,
                    pending.insertedText ?? pending.dictationContent,
                ),
                {
                    persist: true,
                    updateHistory: true,
                },
            );
        }

        const textToInsert = (fallbackText || '').trim();
        if (!textToInsert) return false;
        return await setVariantContentWithOptions(
            variantId,
            (committed) => buildInsertedTextForVariant(variantId, committed, textToInsert),
            {
                persist: true,
                updateHistory: true,
            },
        );
    }, [buildInsertedTextForVariant, resolvePendingInsertionContext, setVariantContentWithOptions]);

    const navigateBackToList = useCallback(() => {
        if (navigation.canGoBack()) {
            navigation.goBack();
        } else {
            navigation.reset({
                index: 0,
                routes: [{ name: 'NotesList' as never }],
            });
        }
    }, [navigation]);

    // Debounced save
    const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    // updateNote is not memoized in useNotes; a ref keeps the callbacks below stable
    // so their unmount-only cleanup does not fire on every provider render.
    const updateNoteRef = useRef(updateNote);
    updateNoteRef.current = updateNote;
    /** Says that a save failed and tries again (utils/autosaveRetry); set while the editor is mounted. */
    const autosaveRetryRef = useRef<ReturnType<typeof createAutosaveRetry> | null>(null);
    /** Failed writes of what is not on screen: saveNote writes only what is shown, so it runs these first. */
    const unsavedWritesRef = useRef(createUnsavedWrites());
    /**
     * A write beside the text (a recording's mark or transcript on its note)
     * that must not end the flow around it: the words just paid for still have
     * to reach the note. Not stored, it is tried again with the next saves.
     */
    const writeBesideText = async (key: string, write: () => Promise<unknown>): Promise<void> => {
        try {
            await write();
            unsavedWritesRef.current.delete(key);
        } catch (error) {
            if (!isLocalSaveError(error)) throw error;
            console.error('Failed to store a recording\'s details in its note:', error);
            unsavedWritesRef.current.set(key, write);
            autosaveRetryRef.current?.failed(error);
        }
    };
    const saveNoteRef = useRef<((options?: { skipEditorFlush?: boolean; waitForCreate?: boolean }) => Promise<void>) | null>(null);



    const handleUndo = () => {
        settleHistory();
        const variantHistory = variantHistories.current[activeVariantId];
        if (!variantHistory || variantHistory.index <= 0) return;

        const prevIndex = variantHistory.index - 1;
        const prevState = variantHistory.history[prevIndex];

        // A version that opened with text is never undone to nothing: a blank
        // first step there was recorded before its text loaded. Drop that step
        // instead of showing (and autosaving) an empty note.
        if (
            prevIndex === 0 &&
            loadedWithTextRef.current.has(activeVariantId) &&
            !hasMeaningfulRichContent(prevState.content)
        ) {
            variantHistories.current[activeVariantId] = {
                history: variantHistory.history.slice(1),
                index: variantHistory.index - 1,
            };
            setReparseTrigger(prev => prev + 1);
            return;
        }

        // The title came after the first words (the note was named by them): undoing
        // what was added since must not leave the note nameless.
        const title = prevState.title.trim() || prevState.content === currentContentRef.current
            ? prevState.title
            : currentTitleRef.current;
        syncVisibleTitle(title);
        syncVisibleContent(prevState.content, { step: true });

        if (activeVariantId !== 'original') {
            improvementDraftsRef.current[activeVariantId] = prevState.content;
            improvementTitleDraftsRef.current[activeVariantId] = title;
        }

        variantHistories.current[activeVariantId] = {
            ...variantHistory,
            index: prevIndex
        };
        setReparseTrigger(prev => prev + 1);
    };

    const handleRedo = () => {
        settleHistory();
        const variantHistory = variantHistories.current[activeVariantId];
        if (!variantHistory || variantHistory.index >= variantHistory.history.length - 1) return;

        const nextIndex = variantHistory.index + 1;
        const nextState = variantHistory.history[nextIndex];

        syncVisibleTitle(nextState.title);
        syncVisibleContent(nextState.content, { step: true });

        if (activeVariantId !== 'original') {
            improvementDraftsRef.current[activeVariantId] = nextState.content;
            improvementTitleDraftsRef.current[activeVariantId] = nextState.title;
        }

        variantHistories.current[activeVariantId] = {
            ...variantHistory,
            index: nextIndex
        };
        setReparseTrigger(prev => prev + 1);
    };

    const resolveAudioUri = useCallback(async (
        path: string,
        tempPrefix: string = 'temp'
    ): Promise<string | null> => {
        try {
            return await openRecording(path, tempPrefix);
        } catch (error: any) {
            if (error?.message?.includes('ENOENT') || error?.code === 'ENOENT' || error?.message?.includes('No such file')) {
                console.log('[Audio] File not found (deleted?):', path);
                showToast(t('edit.toast.audioMissing', 'The recording file is missing on this device'), 3000, true);
            } else {
                console.error('Failed to load audio:', error);
            }
            return null;
        }
    }, []);

    const clearRecordingsPreview = useCallback(() => {
        setRecordingsPreviewUri(null);
        setRecordingsPreviewDuration(0);
        setPlayingRecordingId(null);
    }, []);

    const renderInlineEditorAudioState = useCallback((payload: {
        path: string;
        duration?: number;
        position?: number;
        isPlaying?: boolean;
        playbackSpeed?: number;
        isLoading?: boolean;
    }) => {
        editorRef.current?.setAudioEmbedState({
            path: payload.path,
            duration: payload.duration ?? 0,
            position: payload.position ?? 0,
            isPlaying: payload.isPlaying ?? false,
            playbackSpeed: payload.playbackSpeed ?? 1,
            isLoading: payload.isLoading ?? false,
        });
    }, []);

    const pushInlineEditorAudioState = useCallback(() => {
        const controller = inlineEditorAudioRef.current;
        if (!controller.path) {
            return;
        }

        renderInlineEditorAudioState({
            path: controller.path,
            duration: controller.duration,
            position: controller.position,
            isPlaying: controller.isPlaying,
            playbackSpeed: controller.playbackSpeed,
            isLoading: controller.isLoading,
        });
    }, [renderInlineEditorAudioState]);

    const resetInlineEditorAudioState = useCallback((path: string, duration: number = 0) => {
        renderInlineEditorAudioState({
            path,
            duration,
            position: 0,
            isPlaying: false,
            playbackSpeed: 1,
            isLoading: false,
        });
    }, [renderInlineEditorAudioState]);

    const clearInlineEditorAudio = useCallback(async () => {
        const controller = inlineEditorAudioRef.current;
        const previousPath = controller.path;
        const previousDuration = controller.duration;
        const previousSound = controller.sound;
        const previousUri = controller.ownedUri;
        inlineLoadId.current++;
        controller.ownedUri = null;

        controller.path = null;
        controller.sound = null;
        controller.duration = 0;
        controller.position = 0;
        controller.isPlaying = false;
        controller.playbackSpeed = 1;
        controller.isLoading = false;

        if (previousPath) resetInlineEditorAudioState(previousPath, previousDuration);
        // A failed unload must still delete the decrypted copy.
        await previousSound?.unloadAsync().catch(() => undefined);
        if (previousUri) await AudioService.deleteAudioFile(previousUri).catch(() => undefined);
    }, [resetInlineEditorAudioState]);

    useEffect(() => () => { void clearInlineEditorAudio(); }, [clearInlineEditorAudio]);

    const settleInlineEditorAudioForExit = useCallback(async () => {
        try {
            await Promise.race([
                clearInlineEditorAudio(),
                new Promise<void>((resolve) => {
                    setTimeout(resolve, 500);
                }),
            ]);
        } catch (error) {
            console.warn('Failed to settle inline editor audio before exit:', error);
        }
    }, [clearInlineEditorAudio]);

    const closeRecordingsList = useCallback(() => {
        clearRecordingsPreview();
        setShowRecordingsList(false);
    }, [clearRecordingsPreview]);

    const handlePreviewRecording = useCallback((recording: VoiceRecording) => {
        void clearInlineEditorAudio();
        if (playingRecordingId === recording.id && recordingsPreviewUri) {
            clearRecordingsPreview();
            return;
        }
        setPlayingRecordingId(recording.id);
        setRecordingsPreviewUri(recording.file_path);
        setRecordingsPreviewDuration(recording.duration);
    }, [clearInlineEditorAudio, clearRecordingsPreview, playingRecordingId, recordingsPreviewUri]);

    const handleInlineEditorPlaybackStatus = useCallback((status: any) => {
        if (!status?.isLoaded) {
            return;
        }

        const controller = inlineEditorAudioRef.current;
        controller.position = (status.positionMillis ?? 0) / 1000;
        controller.duration = status.durationMillis
            ? status.durationMillis / 1000
            : controller.duration;
        controller.isPlaying = !!status.isPlaying;
        controller.isLoading = false;

        if (status.didJustFinish) {
            controller.isPlaying = false;
            controller.position = controller.duration;
        }

        pushInlineEditorAudioState();
    }, [pushInlineEditorAudioState]);

    const ensureInlineEditorAudioSound = useCallback(async (path: string, duration: number = 0) => {
        const normalizedPath = normalizeAttachedAudioPath(path);
        if (!normalizedPath) {
            return null;
        }

        const controller = inlineEditorAudioRef.current;
        if (controller.path === normalizedPath && controller.sound) {
            return controller.sound;
        }

        const isSamePath = controller.path === normalizedPath;
        if (controller.path && !isSamePath) {
            void clearInlineEditorAudio();
        }
        const loadId = ++inlineLoadId.current;

        controller.path = normalizedPath;
        controller.duration = duration > 0 ? duration : controller.duration;
        controller.position = 0;
        controller.isPlaying = false;
        if (!isSamePath) {
            controller.playbackSpeed = 1;
        }
        controller.isLoading = true;
        pushInlineEditorAudioState();

        const uri = await resolveAudioUri(normalizedPath, 'embed');
        const ownedUri = uri && uri !== normalizedPath ? uri : null;
        const discardCopy = () => ownedUri && AudioService.deleteAudioFile(ownedUri).catch(() => undefined);
        if (loadId !== inlineLoadId.current) {
            await discardCopy();
            return null;
        }
        if (!uri) {
            await clearInlineEditorAudio();
            return null;
        }

        try {
            const { sound, status } = await Sound.createAsync(
                { uri },
                {
                    shouldPlay: false,
                    progressUpdateIntervalMillis: 250,
                    rate: controller.playbackSpeed,
                },
                status => { if (loadId === inlineLoadId.current) handleInlineEditorPlaybackStatus(status); }
            );
            if (loadId !== inlineLoadId.current) {
                await sound.unloadAsync();
                await discardCopy();
                return null;
            }

            controller.ownedUri = ownedUri;
            controller.sound = sound;
            controller.isLoading = false;
            controller.position = status.isLoaded ? (status.positionMillis ?? 0) / 1000 : 0;
            controller.duration = status.isLoaded && status.durationMillis
                ? status.durationMillis / 1000
                : controller.duration;
            controller.isPlaying = status.isLoaded ? !!status.isPlaying : false;
            pushInlineEditorAudioState();
            return sound;
        } catch (error) {
            console.error('Failed to create inline editor audio:', error);
            await discardCopy();
            if (loadId === inlineLoadId.current) await clearInlineEditorAudio();
            return null;
        }
    }, [clearInlineEditorAudio, handleInlineEditorPlaybackStatus, pushInlineEditorAudioState, resolveAudioUri]);

    const [drawingDocument, setDrawingDocument] = useState<DrawingDocument | null>(null);
    // A canvas that outlived a theme switch (DrawingEditor's parkedDrawing) goes on
    // under its own identity: the new screen has no drawing of its own open.
    const restoredDrawingId = useRef<string | null>(null);
    drawingSessionId.current = drawingDocument?.id ?? restoredDrawingId.current;
    /** The forms of the open drawing this session wrote into the note itself. */
    const drawingNoteVersions = useRef<string[]>([]);
    useEffect(() => {
        const dark = isDarkScheme();
        const parked = parkedDrawingSession;
        parkedDrawingSession = null;
        if (parked && Date.now() - parked.at < 10_000) {
            restoredDrawingId.current = parked.drawingId;
            drawingSessionId.current = parked.drawingId;
            drawingSessionOwner.current = parked.owner;
            drawingSessionToken.current = parked.token;
            drawingNoteVersions.current = parked.noteVersions;
            if (!localNoteIdRef.current) {
                reservedDrawingNoteId.current = parked.noteId;
                if (!parked.themeSwitch) showReturnedDraft = (noteId) => {
                    if (noteId === parked.noteId && !localNoteIdRef.current) updateRouteParamsIfCurrent({ noteId });
                };
            }
        }
        return () => {
            showReturnedDraft = null;
            if (!drawingSessionId.current) return;
            parkedDrawingSession = {
                drawingId: drawingSessionId.current, owner: drawingSessionOwner.current, token: drawingSessionToken.current,
                noteId: localNoteIdRef.current ?? reservedDrawingNoteId.current, noteVersions: drawingNoteVersions.current, at: Date.now(),
                themeSwitch: isDarkScheme() !== dark,
            };
        };
    }, []);
    const openDrawing = useCallback((doc: DrawingDocument) => {
        drawingSessionEpoch.current += 1;
        drawingSessionOwner.current = drawingOwnerRef.current;
        drawingSessionToken.current = Date.now().toString(36) + ':' + Math.random().toString(36).slice(2);
        drawingSessionId.current = doc.id;
        drawingNoteVersions.current = [];
        setDrawingDocument(doc);
    }, []);
    const closeDrawing = useCallback(() => {
        restoredDrawingId.current = null;
        drawingSessionId.current = null;
        setDrawingDocument(null);
    }, []);
    /** The session's owner under the id it has now (a guest session may have arrived meanwhile); null once another account is in. */
    const drawingOwner = useCallback((): string | null => {
        const owner = drawingSessionOwner.current && currentLocalOwner(drawingSessionOwner.current);
        return owner && drawingOwnerRef.current && owner === currentLocalOwner(drawingOwnerRef.current) ? owner : null;
    }, []);
    // A new editor reserves one note id before drawing. Audio and text saves
    // use that same id if they create the note while the canvas is open.
    const ensureDrawingNoteId = useCallback(async () => {
        while (isCreatingNote.current) await new Promise(resolve => setTimeout(resolve, 50));
        if (localNoteIdRef.current) return localNoteIdRef.current;
        if (!reservedDrawingNoteId.current) {
            const pending = reservingDrawingNoteId.current ??= generateUUID();
            const id = await pending;
            if (reservingDrawingNoteId.current !== pending) return null;
            reservedDrawingNoteId.current = id;
            reservingDrawingNoteId.current = null;
        }
        return reservedDrawingNoteId.current;
    }, []);

    // Whether the new drawing goes at the caret: the editor is blurred before it opens.
    const drawingAtCaretRef = useRef(false);
    const handleNewDrawing = useCallback(async () => {
        drawingAtCaretRef.current = visualEditorFocusedRef.current || !!editorRef.current?.holdsPrimerText?.();
        const keyboardWasUp = Keyboard.isVisible();
        editorRef.current?.blur();
        titleInputRef.current?.blur();
        Keyboard.dismiss();
        await ensureDrawingNoteId();
        const id = await generateUUID();
        if (keyboardWasUp) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(done, 400);
                const subscription = Keyboard.addListener('keyboardDidHide', done);
                function done() {
                    clearTimeout(timer);
                    subscription.remove();
                    resolve();
                }
            });
        }
        if (!isMounted.current) return;
        openDrawing({ id, width: 0, strokes: [] });
    }, [openDrawing, ensureDrawingNoteId]);
    /** A pasted copy has the id of the first drawing: on its own id, an edit of one leaves the other alone. */
    const withOwnId = useCallback(async (doc: DrawingDocument): Promise<DrawingDocument> => {
        if (drawingSrcsIn(currentContentRef.current).filter((src) => drawingIdOf(src) === doc.id).length < 2) return doc;
        const own = { ...doc, id: await generateUUID() };
        editorRef.current?.replaceDrawingAt({ id: doc.id, src: buildDrawingSrc(own), pos: doc.pos });
        const html = await editorRef.current?.flushPendingChanges({ asInPage: true }).catch(() => '');
        return html && drawingSrcsIn(html).some((src) => drawingIdOf(src) === own.id) ? own : doc;
    }, []);
    const [inkSoundPreparing, setInkSoundPreparing] = useState(false);
    const handleOpenDrawing = useCallback((doc: DrawingDocument) => {
        void (async () => {
            // At start-up a drawing cut off by a kill is still being put back
            // (the sound of a long lecture takes a while).
            const recovery = inkRecoveryOf(doc.id);
            if (recovery) {
                const notice = setTimeout(() => { if (isMounted.current) setInkSoundPreparing(true); }, 400);
                await recovery;
                clearTimeout(notice);
                if (isMounted.current) setInkSoundPreparing(false);
                // From the note itself: this screen takes its new text a little later,
                // and the canvas opened on the drawing as it was before.
                const variantId = activeVariantIdRef.current;
                const noteId = localNoteIdRef.current;
                let stored = '';
                if (noteId) await withStoredNoteRef.current(noteId, (note) => {
                    stored = (variantId === 'original' ? note?.content
                        : note?.improvements?.find((item) => item.id === variantId)?.content) || '';
                }).catch((error) => console.warn('[NoteEditScreen] Could not read the recovered drawing', error));
                doc = [stored, currentContentRef.current].flatMap(drawingSrcsIn).map(parseDrawingSrc)
                    .find((item): item is DrawingDocument => item?.id === doc.id) ?? doc;
            }
            if (!isMounted.current || drawingSessionId.current) return;
            doc = await withOwnId(doc);
            if (isMounted.current && !drawingSessionId.current) openDrawing(doc);
        })();
    }, [openDrawing, withOwnId]);

    const handleDrawingCheckpoint = useCallback(async (doc: DrawingDocument, original: DrawingDocument | null) => {
        const owner = drawingOwner();
        if (!owner) throw new Error('Drawing owner changed');
        const noteId = localNoteIdRef.current ?? await ensureDrawingNoteId();
        if (!noteId) throw new Error('No drawing note identity');
        // Saved or discarded while waiting: a copy written now would outlive the session.
        if (drawingSessionId.current !== doc.id) return;
        const checkpoint: DrawingCheckpoint = {
            version: 1, owner, noteId, variantId: activeVariantIdRef.current,
            sessionId: drawingSessionToken.current, drawing: doc, original,
            ...(drawingNoteVersions.current.length ? { noteVersions: drawingNoteVersions.current } : {}),
            ...(!localNoteIdRef.current ? { newNote: {
                title: currentTitleRef.current, content: currentContentRef.current,
                storageScope, privacy, protected: isProtectedRef.current,
            } } : {}),
            updatedAt: Date.now(),
        };
        await saveDrawingCheckpoint(checkpoint);
    }, [storageScope, privacy, drawingOwner, ensureDrawingNoteId]);

    /** From its first second the recording names its place in the drawing. */
    const handleDrawingRecordingStart = useCallback(async (index: number, source: string) => {
        const drawingId = drawingSessionId.current;
        const noteId = await ensureDrawingNoteId();
        const owner = drawingOwner();
        if (!drawingId || !noteId || !owner) return;
        await bindInkRecording({
            owner, noteId, drawingId, variantId: activeVariantIdRef.current,
            sessionId: drawingSessionToken.current, index, source,
            recordingId: Date.now().toString() + Math.random().toString(36).substring(2),
        });
    }, [drawingOwner, ensureDrawingNoteId]);

    const handleDrawingDiscard = useCallback((id: string) => {
        const owner = drawingOwner();
        if (owner) {
            void forgetInkRecovery(owner, id, drawingSessionToken.current).catch(error => console.warn('[Drawing] Checkpoint cleanup failed', error));
        }
    }, [drawingOwner]);

    const applyDrawingToNote = useCallback((doc: DrawingDocument, src = drawingHasContent(doc) ? buildDrawingSrc(doc) : null) => {
        const patch = drawingPatches.current.get(doc.id);
        editorRef.current?.applyDrawing({
            id: doc.id,
            pos: doc.pos,
            atCaret: drawingAtCaretRef.current,
            anchor: patch?.epoch === drawingSessionEpoch.current ? patch.anchor : null,
            // Nothing drawn or typed left: remove the drawing from the note.
            src,
        });
    }, []);
    // Text the drawing assistant wrote for the note (notes, summaries, tasks):
    // added below once the drawing is back in the note, so the editor is never
    // rewritten while the drawing is still being placed.
    const drawingNoteWritesRef = useRef<string[]>([]);
    const handleDrawingNoteWrite = useCallback((markdown: string) => {
        drawingNoteWritesRef.current.push(markdown);
    }, []);
    const getNoteTextForDrawing = useCallback(async (): Promise<string> => {
        const content = currentContentRef.current || '';
        return isRichHtmlContent(content) ? richContentToAgentMarkdown(content) : content;
    }, []);
    const flushDrawingNoteWrites = useCallback(async (drawingId?: string) => {
        const writes = drawingNoteWritesRef.current;
        drawingNoteWritesRef.current = [];
        if (!writes.length) {
            return;
        }
        const snippet = writes.join('\n\n');
        try {
            // The editor holds the drawing where it was placed; build on its document.
            const html = await editorRef.current?.flushPendingChanges().catch(() => null);
            const fromEditor = html && (!drawingId || html.includes(drawingId)) ? html : null;
            await setVariantContentWithOptions(
                activeVariantIdRef.current,
                (committed) => appendSnippetToContent(fromEditor ?? committed, snippet),
                { persist: true, updateHistory: true },
            );
        } catch (error) {
            console.error('[NoteEditScreen] Failed to add the drawing assistant text', error);
        }
    }, [setVariantContentWithOptions]);
    const handleDrawingSave = useCallback((doc: DrawingDocument): boolean => {
        const owner = drawingOwner();
        const sessionId = drawingSessionToken.current;
        if (!owner) {
            // Another account's notes are open now: the canvas stays, nothing is thrown away.
            appAlert(t('drawing.saveFailedTitle', 'Drawing not saved'),
                t('drawing.ownerChanged', 'The account changed while this drawing was open. Sign in to the account you started it in, then tap Done again.'));
            return false;
        }
        const variant = activeVariantIdRef.current;
        const src = drawingHasContent(doc) ? buildDrawingSrc(doc) : null;
        const previous = drawingPatches.current.get(doc.id);
        const anchor = previous?.epoch === drawingSessionEpoch.current
            ? previous.anchor : drawingHtmlAnchor(currentContentRef.current, doc.id);
        drawingPatches.current.set(doc.id, {
            src, anchor, version: ++drawingPatchVersion.current, variant,
            epoch: drawingSessionEpoch.current,
        });
        currentContentRef.current = upsertDrawingInHtml(currentContentRef.current, doc.id, src, anchor);
        if (variant !== 'original') improvementDraftsRef.current[variant] = currentContentRef.current;
        closeDrawing();
        applyDrawingToNote(doc, src);
        // A page still covered by the canvas since the note opened may never have taken
        // it: the note was left empty and the drawing lost. Seen in the page's own
        // answer, else written into the note here (the page finds it by its id, so it
        // is never there twice). Back pressed meanwhile waits for it.
        const placed = src ? (async () => {
            const html = await Promise.race([
                editorRef.current?.flushPendingChanges({ asInPage: true }).catch(() => ''),
                new Promise<string>((resolve) => { setTimeout(() => resolve(''), 1200); }),
            ]);
            if (html?.includes(src)) return true;
            console.warn('[NoteEditScreen] The page did not take the drawing, writing it into the note');
            await setVariantContentWithOptions(
                variant,
                (committed) => upsertDrawingInHtml(committed, doc.id, src, anchor),
                { persist: true, updateHistory: true },
            );
            return false;
        })() : null;
        drawingPlacementRef.current = placed;
        // Keep the checkpoint until the note write has actually completed.
        void (async () => {
            try {
                const inPage = placed ? await placed.finally(() => {
                    if (drawingPlacementRef.current === placed) drawingPlacementRef.current = null;
                }) : true;
                // A new note is created now, not after the next edit.
                await saveNoteRef.current?.({ skipEditorFlush: !inPage, waitForCreate: true });
                const saved = variant === 'original' ? lastSavedContent.current : improvementSavedRef.current[variant];
                const committed = src ? !!saved?.includes(src)
                    : typeof saved === 'string' && !drawingSrcsIn(saved).some(item => parseDrawingSrc(item)?.id === doc.id);
                if (committed) await forgetInkRecovery(owner, doc.id, sessionId);
            } catch (error) {
                console.error('Failed to save the finished drawing:', error);
            }
            await flushDrawingNoteWrites(doc.id);
        })();
        return true;
    }, [applyDrawingToNote, closeDrawing, drawingOwner, flushDrawingNoteWrites, setVariantContentWithOptions, t]);
    const handleDrawingClose = useCallback(() => {
        closeDrawing();
        if ([...drawingPatches.current.values()].some((patch) => patch.epoch === drawingSessionEpoch.current)) {
            void saveNoteRef.current?.({ skipEditorFlush: true }).catch((error) => {
                console.error('Failed to save after closing the drawing:', error);
            });
        }
        void flushDrawingNoteWrites();
    }, [closeDrawing, flushDrawingNoteWrites]);

    const handleAudioActionFromEditor = useCallback(async (payload: AudioEmbedControlPayload) => {
        const targetPath = normalizeAttachedAudioPath(payload.path);
        if (!targetPath) {
            return;
        }

        const embedDuration = typeof payload.duration === 'number' && Number.isFinite(payload.duration)
            ? Math.max(0, payload.duration)
            : 0;

        Keyboard.dismiss();
        editorRef.current?.blur();
        visualEditorFocusedRef.current = false;
        closeRecordingsList();
        closeTopPlayer();

        const controller = inlineEditorAudioRef.current;

        if (payload.action === 'speed') {
            if (controller.path !== targetPath) {
                void clearInlineEditorAudio();
                controller.path = targetPath;
                controller.duration = embedDuration;
                controller.position = 0;
                controller.isPlaying = false;
                controller.isLoading = false;
                controller.playbackSpeed = 1;
            }

            const speeds = [1, 1.5, 2];
            const currentIndex = speeds.indexOf(controller.playbackSpeed);
            controller.playbackSpeed = speeds[(currentIndex + 1) % speeds.length];
            if (controller.sound) {
                await controller.sound.setRateAsync(controller.playbackSpeed, true);
            }
            pushInlineEditorAudioState();
            return;
        }

        const sound = await ensureInlineEditorAudioSound(targetPath, embedDuration);
        if (!sound || sound !== inlineEditorAudioRef.current.sound) {
            return;
        }

        if (payload.action === 'seek') {
            const seekRatio = typeof payload.seekRatio === 'number'
                ? Math.max(0, Math.min(1, payload.seekRatio))
                : 0;
            const activeDuration = inlineEditorAudioRef.current.duration || embedDuration;
            const nextPosition = activeDuration > 0 ? activeDuration * seekRatio : 0;
            inlineEditorAudioRef.current.position = nextPosition;
            inlineEditorAudioRef.current.isLoading = false;
            pushInlineEditorAudioState();
            await sound.setPositionAsync(nextPosition * 1000);
            return;
        }

        if (inlineEditorAudioRef.current.isPlaying) {
            await sound.pauseAsync();
            inlineEditorAudioRef.current.isPlaying = false;
        } else {
            const activeDuration = inlineEditorAudioRef.current.duration || embedDuration;
            if (activeDuration > 0 && inlineEditorAudioRef.current.position >= Math.max(0, activeDuration - 0.25)) {
                inlineEditorAudioRef.current.position = 0;
                await sound.setPositionAsync(0);
            }
            await sound.playAsync();
            inlineEditorAudioRef.current.isPlaying = true;
            inlineEditorAudioRef.current.isLoading = false;
        }

        pushInlineEditorAudioState();
    }, [clearInlineEditorAudio, closeRecordingsList, closeTopPlayer, ensureInlineEditorAudioSound, pushInlineEditorAudioState]);

    useEffect(() => {
        const activePath = normalizeAttachedAudioPath(inlineEditorAudioRef.current.path);
        if (!activePath) {
            return;
        }

        if (!embeddedAudioPaths.some((path) => normalizeAttachedAudioPath(path) === activePath)) {
            void clearInlineEditorAudio();
        }
    }, [clearInlineEditorAudio, embeddedAudioPaths]);


    const appendAudioEmbedToVariant = useCallback(async (
        variantId: string,
        filePath: string,
        duration: number
    ): Promise<boolean> => {
        const targetPath = normalizeAttachedAudioPath(filePath);
        if (!targetPath) {
            return false;
        }

        const currentVariantContent = resolveVariantContent(variantId);
        if (extractEmbeddedAudioPaths(currentVariantContent).includes(targetPath)) {
            return false;
        }

        const nextContent = insertBlockAtSelection(
            currentVariantContent,
            // An empty new note is not HTML yet; the markdown form would lose the
            // duration and the card would read 0:00, so use the HTML card there too.
            isRichHtmlContent(currentVariantContent) || (!currentVariantContent.trim() && editMode !== 'raw')
                ? buildAudioEmbedHtml({ path: targetPath, duration })
                : `![audio](${targetPath})`,
            {
                start: currentVariantContent.length,
                end: currentVariantContent.length,
            }
        );

        return await setVariantContentWithOptions(variantId, nextContent, {
            persist: true,
            updateHistory: true,
        });
    }, [editMode, resolveVariantContent, setVariantContentWithOptions]);

    const removeAudioEmbedsForRecording = useCallback(async (filePath: string): Promise<boolean> => {
        const targetPath = normalizeAttachedAudioPath(filePath);
        if (!targetPath) {
            return false;
        }

        let changedAny = false;

        if (normalizeAttachedAudioPath(inlineEditorAudioRef.current.path) === targetPath) {
            await clearInlineEditorAudio();
        }

        const variantIds = ['original', ...noteImprovements.map((improvement) => improvement.id)];
        for (const variantId of variantIds) {
            const currentVariantContent = resolveVariantContent(variantId);
            const nextVariantContent = removeAudioFromRichContent(currentVariantContent, targetPath);
            const changed = await setVariantContentWithOptions(variantId, nextVariantContent, {
                persist: true,
                updateHistory: false,
            });

            if (changed) {
                changedAny = true;
                scrubAudioFromVariantHistory(variantId, targetPath);
            }
        }

        if (changedAny) {
            setReparseTrigger(prev => prev + 1);
        }

        return changedAny;
    }, [
        clearInlineEditorAudio,
        noteImprovements,
        resolveVariantContent,
        scrubAudioFromVariantHistory,
        setVariantContentWithOptions,
    ]);

    /** Adds the recording's text, or with `asPlayer` its audio player, at the cursor. */
    const handleInsertRecordingIntoNote = useCallback(async (recording: VoiceRecording, asPlayer = false) => {
        const targetPath = normalizeAttachedAudioPath(recording.file_path);
        if (!targetPath) {
            return;
        }

        const transcript = recording.transcription?.trim() || '';
        if (transcript && !asPlayer) {
            const variantId = activeVariantIdRef.current;
            const currentVariantContent = resolveVariantContent(variantId);
            const nextContent = buildInsertedTextForVariant(
                variantId,
                removeAudioFromRichContent(currentVariantContent, targetPath),
                transcript
            );
            const changed = await setVariantContentWithOptions(variantId, nextContent, {
                persist: true,
                updateHistory: true,
            });

            if (changed) {
                registerTranscribedInsertion(transcript);
                scrubAudioFromVariantHistory(variantId, targetPath);
                setReparseTrigger(prev => prev + 1);
                setIsEditing(true);
                closeRecordingsList();
                // Seen in the note itself: no toast.
                return;
            }

            closeRecordingsList();
            showToast(t('edit.toast.transcriptExists', 'This text is already in the note'));
            return;
        }

        const currentVariantContent = resolveVariantContent(activeVariantIdRef.current);
        if (extractEmbeddedAudioPaths(currentVariantContent).includes(targetPath)) {
            closeRecordingsList();
            showToast(t('edit.toast.playerExists', 'The recording is already in the note'));
            return;
        }

        // A player asked for from the recordings list goes at the end of the
        // note: the cursor may sit inside a checklist item, which it would split.
        if (asPlayer) {
            const appended = await appendAudioEmbedToVariant(activeVariantIdRef.current, targetPath, recording.duration);
            if (appended) {
                setReparseTrigger(prev => prev + 1);
                closeRecordingsList();
                return;
            }
        }

        if (editMode === 'visual' && editorRef.current) {
            editorRef.current.insertAudioEmbed({
                path: targetPath,
                duration: recording.duration,
                selection: visualSelectionRef.current,
            });
            setIsEditing(true);
            closeRecordingsList();
            // Seen in the note itself: no toast.
            return;
        }

        let changed = false;

        if (editMode !== 'visual') {
            const variantId = activeVariantIdRef.current;
            // rawSelection indexes the Markdown on screen, not the stored HTML.
            const nextContent = insertBlockAtSelection(
                rawMarkdownRef.current,
                `![audio](${targetPath})`,
                rawSelection
            );

            changed = await setVariantContentWithOptions(variantId, nextContent, {
                persist: true,
                updateHistory: true,
            });
        }

        if (changed) {
            setIsEditing(true);
            closeRecordingsList();
            // Seen in the note itself: no toast.
            return;
        }

        appAlert(t('common.errorTitle', 'Error'), t('alerts.insertAudioFailed', 'Could not add the audio player to the note.'));
    }, [
        appendAudioEmbedToVariant,
        buildInsertedTextForVariant,
        closeRecordingsList,
        editMode,
        rawSelection,
        registerTranscribedInsertion,
        resolveVariantContent,
        scrubAudioFromVariantHistory,
        setVariantContentWithOptions,
        showToast,
    ]);

    const saveImprovementDraft = useCallback(async () => {
        if (activeVariantId === 'original' || !localNoteId) {
            return;
        }
        const draft = improvementDraftsRef.current[activeVariantId] ?? '';
        const saved = improvementSavedRef.current[activeVariantId] ?? '';
        const fallbackTitle = resolveImprovementVariantTitle(activeVariantId);
        const draftTitle = improvementTitleDraftsRef.current[activeVariantId] ?? currentTitleRef.current ?? fallbackTitle;
        const savedTitle = improvementTitleSavedRef.current[activeVariantId] ?? fallbackTitle;
        const hasContentChanges = draft !== saved;
        const hasTitleChanges = draftTitle !== savedTitle;
        if (!hasContentChanges && !hasTitleChanges) {
            return;
        }
        if (isMounted.current) {
            setIsSaving(true);
        }
        try {
            const updates: {
                content?: string;
                title?: string;
                label?: string;
            } = {};
            if (hasContentChanges) {
                updates.content = draft;
            }
            if (hasTitleChanges) {
                // Only the title changes: `label` names the step and syncs unencrypted.
                updates.title = draftTitle;
            }
            await countTextWrite(updateImprovement(localNoteId, activeVariantId, updates, openTextFor(activeVariantId)));
            if (hasContentChanges) {
                improvementSavedRef.current[activeVariantId] = draft;
            }
            if (hasTitleChanges) {
                improvementTitleSavedRef.current[activeVariantId] = draftTitle;
            }
        } catch (error) {
            console.error('Failed to save improvement:', error);
            // The caller decides: leaving or switching must not go on as if saved.
            throw error;
        } finally {
            if (isMounted.current) {
                setIsSaving(false);
            }
        }
    }, [activeVariantId, localNoteId, resolveImprovementVariantTitle, updateImprovement]);

    const saveNote = useCallback(async (options?: {
        /**
         * Save currentContentRef as it is, without asking the editor WebView
         * first. In the background Android pauses the WebView and the frame-based
         * timers, so that request would only finish once the app is back.
         */
        skipEditorFlush?: boolean;
        /**
         * Leaving the note: when its creation is still running, wait for it
         * (a bounded time) instead of returning at once; it writes the latest
         * text before the screen goes (createThenCatchUp.ts waitWhile).
         */
        waitForCreate?: boolean;
    }) => {
        if (!options?.skipEditorFlush) {
            await flushVisualEditorContent();
        }
        await unsavedWritesRef.current.run();

        const activeVariant = activeVariantIdRef.current;
        if (activeVariant !== 'original') {
            await saveImprovementDraft();
            return;
        }

        let currentTitle = currentTitleRef.current;
        let currentContent = stripAudioEmbedsFromRichContent(currentContentRef.current);
        currentContentRef.current = currentContent;
        if (activeVariantIdRef.current === 'original') {
            setContent(currentContent);
        } else {
            improvementDraftsRef.current[activeVariantIdRef.current] = currentContent;
        }

        // CREATION LOCK: Prevent double-creation if already in progress
        if (isCreatingNote.current) {
            console.log('[NoteEditScreen] Save skipped: Creation already in progress. Marking pending update.');
            pendingSaveAfterCreate.current = true;
            if (!options?.waitForCreate) {
                return;
            }
            // The creation writes the latest text (above) into the note.
            const done = await waitWhile(() => isCreatingNote.current, LEAVE_CREATE_WAIT_MS);
            console.log('[NoteEditScreen] Leaving: waited for the note creation', { done });
            if (!done) {
                return;
            }
            // Anything it did not write yet is saved below, into the created note.
        }
        const noteId = localNoteIdRef.current;

        // Correct source of truth for audio presence is the current list of recordings,
        // and the database while that list is still loading (a note just opened, or
        // reopened after the app was killed): a voice note without text yet must
        // never be saved as "no audio", nor deleted as an empty note.
        let hasRecordings = voiceRecordingsRef.current.length > 0;
        if (!hasRecordings && noteId && userId) hasRecordings = await noteHasVoiceRecordings(userId, noteId);
        // Audio synced from another phone has no recording row here, only the
        // stored note's own mark (set even before the audio itself arrives).
        // The save never says "no audio": has_audio=false makes the server delete
        // the audio on every device, and only deleting a recording may ask for
        // that. Without rows the mark is left out and updateNote keeps the stored one.
        const savedAudioMark = hasRecordings ? { has_audio: true } : {};
        const hasAudio = hasRecordings || (!!noteId && !!userId && (
            await getNoteAudioMark(userId, noteId) ?? !!getAllNotes().find((n) => n.id === noteId)?.has_audio
        ));
        const hasImprovements = noteImprovements.length > 0;
        if (activeVariantIdRef.current === 'original') {
            // A transcript, or a text stored elsewhere, may have come in meanwhile.
            currentTitle = currentTitleRef.current;
            currentContent = stripAudioEmbedsFromRichContent(currentContentRef.current);
        }
        const isContentEmpty = !currentTitle.trim() && !hasMeaningfulRichContent(currentContent);

        if (isContentEmpty && !hasAudio && !hasImprovements) {
            // The canvas may be temporarily empty. Keep the existing note and its
            // identity until the user finishes or discards the drawing session.
            if (drawingSessionId.current) return;
            if (noteId) {
                // Same lock as creation: an edit typed while the delete is in
                // flight must not update the note being deleted; it is saved
                // (as a new note) right after.
                isCreatingNote.current = true;
                pendingSaveAfterCreate.current = false;
                let deleted = false;
                try {
                    // Not when the stored note got a text this screen has not shown.
                    deleted = await deleteNote(noteId, holdsOnlyWhatIsOpen);
                    if (!deleted) return;
                    localNoteIdRef.current = undefined;
                    // What is written next is a new note, not the deleted one.
                    reservedDrawingNoteId.current = null;
                    reservingDrawingNoteId.current = null;
                    if (createdDraftNoteIdRef.current === noteId) {
                        createdDraftNoteIdRef.current = null;
                    }
                    if (isMounted.current) {
                        setLocalNoteId(undefined);
                        // The route still named the deleted note, and a route
                        // note that is not the shown one keeps the editor behind
                        // a spinner for good. The screen goes on as a new note.
                        updateRouteParamsIfCurrent({ noteId: undefined });
                    }
                    startOpenTexts(null);
                } catch (error) {
                    console.error('Failed to delete empty note:', error);
                } finally {
                    isCreatingNote.current = false;
                }
                const typedMeanwhile = currentTitleRef.current.trim()
                    || hasMeaningfulRichContent(stripAudioEmbedsFromRichContent(currentContentRef.current));
                if (deleted && isMounted.current && (pendingSaveAfterCreate.current || typedMeanwhile)) {
                    pendingSaveAfterCreate.current = false;
                    saveNoteRef.current?.({ skipEditorFlush: true }).catch((error) => {
                        console.error('Failed to save the note typed while the empty one was deleted:', error);
                    });
                }
            }
            return;
        }

        // The original as it is left when a version is opened next: words typed
        // after a transcript went in were missing on the way back.
        lastWrittenContentRef.current.original = currentContent;

        // Avoid duplicate save if nothing changed
        // NOTE: We check refs vs refs to avoid stale closures if this runs delayed
        if (noteId && currentTitle === lastSavedTitle.current && currentContent === lastSavedContent.current) {
            return;
        }

        if (isMounted.current) {
            setIsSaving(true);
        }
        try {
            if (noteId) {
                await countTextWrite(updateNote(noteId, {
                    title: currentTitle,
                    content: currentContent,
                    ...savedAudioMark,
                    storage_scope: storageScope,
                    is_protected: isProtectedRef.current,
                    privacy,
                }, openTextFor('original')));
            } else {
                // LOCK CREATION: saves that arrive meanwhile only mark a pending
                // update (no second note); createThenCatchUp writes the latest
                // text into the new note until nothing new arrived.
                isCreatingNote.current = true;
                pendingSaveAfterCreate.current = false;

                try {
                    const { saved } = await createThenCatchUp({
                        read: () => ({
                            title: currentTitleRef.current,
                            content: stripAudioEmbedsFromRichContent(currentContentRef.current),
                        }),
                        same: (a, b) => a.title === b.title && a.content === b.content,
                        create: async (snapshot) => {
                            const newNote = await createNote({
                                id: reservedDrawingNoteId.current ?? undefined,
                                title: snapshot.title,
                                content: snapshot.content,
                                storage_scope: storageScope,
                                is_protected: isProtectedRef.current,
                                privacy,
                                // createNote takes an audio object, not a has_audio flag;
                                // a note created with audio goes through handleRecordingFinish.
                            });
                            return newNote.id;
                        },
                        afterCreate: async (newNoteId, snapshot) => {
                            openTextsRef.current.original = openTextOf(snapshot);
                            // Update ID immediately
                            if (isMounted.current) {
                                setLocalNoteId(newNoteId);
                                localNoteIdRef.current = newNoteId; // Immediate ref update for other async flows
                                syncTrackedProcessingToNote(newNoteId);
                                bindCreatedDraftToRoute(newNoteId);
                            } else {
                                showReturnedDraft?.(newNoteId);
                            }
                            await handleCreatedNoteAutoScale(newNoteId, snapshot.content);
                        },
                        update: async (newNoteId, snapshot) => {
                            await countTextWrite(updateNote(newNoteId, {
                                title: snapshot.title,
                                content: snapshot.content,
                                ...savedAudioMark,
                                storage_scope: storageScope,
                                is_protected: isProtectedRef.current,
                                privacy,
                            }, openTextFor('original')));
                        },
                        takePending: () => {
                            const pending = pendingSaveAfterCreate.current;
                            pendingSaveAfterCreate.current = false;
                            return pending;
                        },
                        onCatchUp: ({ round, pending }) => {
                            console.log('[NoteEditScreen] Text changed while the note was being created, saving it', { round, pending });
                        },
                    });
                    lastSavedTitle.current = saved.title;
                    lastSavedContent.current = saved.content;
                    return;
                } finally {
                    isCreatingNote.current = false;
                }
            }
            lastSavedTitle.current = currentTitle;
            lastSavedContent.current = stripAudioEmbedsFromRichContent(currentContent);
        } catch (error) {
            console.error('Failed to save note:', error);
            throw error;
        } finally {
            if (isMounted.current) {
                setIsSaving(false);
            }
        }
    }, [bindCreatedDraftToRoute, createNote, deleteNote, flushVisualEditorContent, getAllNotes, handleCreatedNoteAutoScale, noteImprovements.length, privacy, saveImprovementDraft, storageScope, syncTrackedProcessingToNote, updateNote, updateRouteParamsIfCurrent, userId]);

    // App going to the background with the drawing canvas open: Android may end
    // the app, so the drawing goes into the note and is saved right away. The
    // editor gets it too (its next change must not drop it); the HTML is also
    // patched directly in case the editor WebView does not answer in time.
    const handleDrawingAutosave = useCallback((doc: DrawingDocument) => {
        if (!drawingOwner()) return;
        const src = drawingHasContent(doc) ? buildDrawingSrc(doc) : null;
        // The next checkpoints know this form of the drawing as their own.
        const stored = src ? parseDrawingSrc(src) : null;
        if (stored) {
            void drawingFingerprint(stored).then((version) => {
                if (drawingSessionId.current === doc.id) drawingNoteVersions.current = [...drawingNoteVersions.current, version];
            }).catch(() => undefined);
        }
        const existing = drawingPatches.current.get(doc.id);
        const previous = existing?.epoch === drawingSessionEpoch.current ? existing : undefined;
        const anchor = previous?.anchor ?? drawingHtmlAnchor(currentContentRef.current, doc.id);
        drawingPatches.current.set(doc.id, {
            src, anchor, version: ++drawingPatchVersion.current, variant: activeVariantIdRef.current,
            epoch: drawingSessionEpoch.current,
        });
        // An empty drawing removes only its own embed, including on Discard
        // after a previously autosaved insertion.
        applyDrawingToNote(doc, src);
        currentContentRef.current = upsertDrawingInHtml(currentContentRef.current, doc.id, src, anchor);
        if (activeVariantIdRef.current !== 'original') {
            improvementDraftsRef.current[activeVariantIdRef.current] = currentContentRef.current;
        }
        saveNote({ skipEditorFlush: true }).catch((error) => {
            console.error('Failed to save the drawing in the background:', error);
        });
    }, [saveNote]);

    useEffect(() => {
        saveNoteRef.current = saveNote;
    }, [saveNote]);

    const saveWaitsSinceRef = useRef(0);
    const debouncedSave = useCallback((_newContent: string, _newTitle: string) => {
        if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
        else saveWaitsSinceRef.current = Date.now();
        // Typing without a pause does not put the save off for more than 2 s:
        // a killed app loses what was typed since.
        const wait = Math.min(500, Math.max(0, saveWaitsSinceRef.current + 2000 - Date.now()));
        saveTimeoutRef.current = setTimeout(() => {
            saveTimeoutRef.current = null;
            saveNoteRef.current?.()
                .then(() => autosaveRetryRef.current?.saved())
                .catch(error => {
                    console.error('Failed during debounced auto-save:', error);
                    autosaveRetryRef.current?.failed(error);
                });
        }, wait);
    }, []);

    const existingNoteRef = useRef(existingNote);
    existingNoteRef.current = existingNote;
    const withStoredNoteRef = useRef(withStoredNote);
    withStoredNoteRef.current = withStoredNote;
    const storedTextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const storedTextReadRef = useRef(false);
    const storedTextWaitRef = useRef(400);
    const takeStoredTextRef = useRef<() => void>(() => undefined);
    /**
     * Shows what the note's stored texts got without this screen: the
     * transcript of a recording whose screen was left, another phone's edit, an
     * AI result, the background's words. The list says that a text changed (it
     * may lag behind this screen's own saves), the database what it is. Words
     * typed here and not saved yet stay beside it. While the person types, the
     * text waits for the keyboard to close; a save meanwhile keeps both.
     */
    takeStoredTextRef.current = () => {
        const listed = existingNoteRef.current;
        const noteId = localNoteIdRef.current;
        if (!isMounted.current || !listed || listed.id !== noteId || editMode !== 'visual') return;
        const typing = () => visualEditorFocusedRef.current && typedSinceFocusRef.current;
        // Runs after every keystroke: nothing is compared until the typing is over.
        if (typing()) return;
        const open = openTextsRef.current;
        const isNews = !isSameTitle(listed.title || '', openTextFor('original').title || '')
            || !isOpenText(openTextFor('original'), listed.content)
            || (listed.improvements ?? []).some((imp) => open[imp.id] && !isOpenText(open[imp.id], imp.content));
        if (!isNews || storedTextReadRef.current || storedTextTimerRef.current) return;

        const later = () => {
            storedTextTimerRef.current = setTimeout(() => {
                storedTextTimerRef.current = null;
                takeStoredTextRef.current();
            }, storedTextWaitRef.current);
            storedTextWaitRef.current = Math.min(storedTextWaitRef.current * 2, 5000);
        };
        /** A save under way, or words the page has not reported yet: they come first. */
        const isUnsettled = () => {
            const reported = reportedContent();
            return isCreatingNote.current || textWritesRef.current > 0 || !!editorRef.current?.holdsPrimerText?.()
                || (typeof reported === 'string' && !isUneditedRenderingOf(currentContentRef.current, reported));
        };
        if (isUnsettled()) return later();

        storedTextReadRef.current = true;
        let settled = true;
        withStoredNoteRef.current(noteId, (stored) => {
            if (!isMounted.current || localNoteIdRef.current !== noteId || typing()) return;
            if (isUnsettled()) {
                settled = false;
                return;
            }
            storedTextWaitRef.current = 400;
            if (!stored || stored.deleted || stored.locked || isUnreadableNote(stored)) return;
            takeTitle(stripStoredTitleMarkdown(stored.title || ''));
            takeText('original', stripAudioEmbedsFromRichContent(stored.content || ''));
            (stored.improvements ?? []).forEach((imp) => {
                if (openTextsRef.current[imp.id]) takeText(imp.id, stripAudioEmbedsFromRichContent(imp.content || ''));
            });
        }).catch((error) => {
            console.warn('[NoteEditScreen] Could not read the stored note', error);
        }).finally(() => {
            storedTextReadRef.current = false;
            if (!settled && isMounted.current) later();
        });
    };
    const takeTitle = (storedTitle: string) => {
        const open = openTextFor('original');
        if (isSameTitle(storedTitle, open.title || '')) return;
        if (activeVariantIdRef.current === 'original') {
            const isTyped = !isSameTitle(currentTitleRef.current, open.title || '');
            if (!isSameTitle(currentTitleRef.current, storedTitle)) {
                // Changed on both sides: the one typed here is saved.
                if (isTyped) return;
                syncVisibleTitle(storedTitle);
            }
            lastSavedTitle.current = currentTitleRef.current;
        }
        open.title = storedTitle;
    };
    const takeText = (variantId: string, storedText: string) => {
        const open = openTextFor(variantId);
        if (storedText === open.text) return;
        const isShown = variantId === activeVariantIdRef.current;
        const isOriginal = variantId === 'original';
        const hiddenText = isOriginal ? lastWrittenContentRef.current.original : improvementDraftsRef.current[variantId];
        const mine = stripAudioEmbedsFromRichContent(isShown ? currentContentRef.current : hiddenText ?? open.text);
        const isKnown = isSameText(storedText, mine);
        const next = isKnown ? mine : mergeNoteText({ base: open.text, mine, theirs: storedText });
        const isSaved = isKnown || next === storedText;
        // Not on screen and not saved: the save that is tried again keeps both.
        if (!isShown && !isSaved) return;

        openTextsRef.current[variantId] = { ...open, text: storedText };
        if (isOriginal) {
            lastWrittenContentRef.current.original = next;
            if (isShown) lastSavedContent.current = isSaved ? next : storedText;
        } else {
            improvementDraftsRef.current[variantId] = next;
            improvementSavedRef.current[variantId] = isSaved ? next : storedText;
        }
        if (!isShown || next === mine) return;
        console.log('[NoteEditScreen] The note got a text from elsewhere; showing it', { withTyped: !isSaved });
        if (hasMeaningfulRichContent(next)) loadedWithTextRef.current.add(variantId);
        if ((variantHistories.current[variantId]?.history.length ?? 0) > 1) {
            updateHistoryImmediate(currentTitleRef.current, next, variantId);
        } else {
            replaceCurrentHistoryState(variantId, currentTitleRef.current, next);
        }
        syncVisibleContent(next, { adopt: { base: mine } });
        if (!isSaved) debouncedSave(next, currentTitleRef.current);
    };
    useEffect(() => {
        takeStoredTextRef.current();
    }, [activeVariantId, content, editMode, existingNote, title]);
    useEffect(() => () => {
        if (storedTextTimerRef.current) clearTimeout(storedTextTimerRef.current);
        storedTextTimerRef.current = null;
    }, []);

    /** Why a save failed, when that is something the person can act on (no space), and that the text is still here. */
    const saveFailedText = useCallback((error: unknown): string => (isLocalSaveError(error)
        ? `${getErrorMessage(error)} ${t('edit.saveFailed.kept', 'Your text is still here.')}`
        : t('edit.saveFailed.message', 'Your latest changes could not be saved. They are still here: try again, or stay and copy the text.')
    ), [t]);

    const notifyAutosaveFailedRef = useRef<(error: unknown) => void>(() => undefined);
    notifyAutosaveFailedRef.current = (error) => {
        haptics.warning();
        showToast(saveFailedText(error), 6000);
    };
    useEffect(() => {
        const retry = createAutosaveRetry({
            notify: (error) => notifyAutosaveFailedRef.current(error),
            retry: () => {
                saveNoteRef.current?.()
                    .then(() => retry.saved())
                    .catch((error) => {
                        console.error('Failed to save again:', error);
                        retry.failed(error, true);
                    });
            },
        });
        autosaveRetryRef.current = retry;
        return () => {
            retry.stop();
            autosaveRetryRef.current = null;
        };
    }, []);

    // A save that failed when the user leaves the note or switches the version:
    // the editor stays open with the unsaved text, and the user can try again,
    // stay (and copy the text), or, when leaving, give the edits up knowingly.
    const showSaveFailedAlert = useCallback((error: unknown, retry: () => void, leave?: () => void) => {
        console.error('Save failed:', error);
        haptics.warning();
        const buttons: AlertButton[] = [
            { text: t('edit.saveFailed.retry', 'Try again'), onPress: retry },
        ];
        if (leave) {
            buttons.push({ text: t('edit.saveFailed.leave', 'Leave without saving'), style: 'destructive', onPress: leave });
        }
        buttons.push({ text: t('common.cancel', 'Cancel'), style: 'cancel' });
        appAlert(
            t('edit.saveFailed.title', 'Not saved'),
            saveFailedText(error),
            buttons,
        );
    }, [saveFailedText, t]);

    const handleTitleChange = useCallback((text: string) => {
        const variantId = activeVariantIdRef.current;

        setTitle(text);
        currentTitleRef.current = text;

        if (variantId === 'original' && text.trim().length > 0) {
            titleLockRef.current = true;
        }
        if (variantId !== 'original') {
            improvementTitleDraftsRef.current[variantId] = text;
        }

        updateHistory(text, currentContentRef.current, variantId);
        // New drafts need the same durability as edits of existing notes.
        debouncedSave(currentContentRef.current, text);
    }, [debouncedSave]);

    const noteTitleRef = useRef(noteTitle);
    noteTitleRef.current = noteTitle;
    /** Trimmed title this screen last wrote, to tell our own echo from a foreign rename. */
    const noteTitleSavedByScreenRef = useRef<string | null>(null);

    const flushNoteTitleSave = useCallback(() => {
        if (!noteTitleSaveTimerRef.current) return;
        clearTimeout(noteTitleSaveTimerRef.current);
        noteTitleSaveTimerRef.current = null;
        const noteId = localNoteIdRef.current;
        if (!noteId) return;
        const text = noteTitleRef.current;
        lastSavedTitle.current = text;
        noteTitleSavedByScreenRef.current = text.trim();
        const unsavedKey = `${noteId}:title`;
        void updateNoteRef.current(noteId, { title: text }).then(() => {
            unsavedWritesRef.current.delete(unsavedKey);
        }).catch((error: unknown) => {
            console.error('Failed to save note title', error);
            if (!isLocalSaveError(error)) return;
            unsavedWritesRef.current.set(unsavedKey, () => updateNoteRef.current(noteId, { title: text }));
            autosaveRetryRef.current?.failed(error);
        });
    }, []);

    /** Editing the header while a version is open renames the note itself. */
    const handleNoteTitleEditOnVariant = useCallback((text: string) => {
        setNoteTitle(text);
        noteTitleRef.current = text;
        if (text.trim()) titleLockRef.current = true;
        if (noteTitleSaveTimerRef.current) clearTimeout(noteTitleSaveTimerRef.current);
        noteTitleSaveTimerRef.current = setTimeout(flushNoteTitleSave, 600);
    }, [flushNoteTitleSave]);

    useEffect(() => {
        if (activeVariantId === 'original') {
            setNoteTitle(title);
        }
    }, [activeVariantId, title]);

    useEffect(() => {
        if (activeVariantId === 'original' || noteTitleSaveTimerRef.current) return;
        const stored = existingNote?.title || '';
        // Our own save comes back trimmed; adopting it would eat a trailing space
        // (and characters typed meanwhile). Only a rename from elsewhere is applied.
        if (stored.trim() === (noteTitleSavedByScreenRef.current ?? '') || stored.trim() === noteTitleRef.current.trim()) return;
        setNoteTitle(stored);
    }, [activeVariantId, existingNote?.title]);

    useEffect(() => () => flushNoteTitleSave(), [flushNoteTitleSave]);

    /** `textKey`: the version the edit was made in, as the editor says; `base`: its text before the edit. */
    const handleContentChange = useCallback((text: string, textKey = activeVariantIdRef.current, base?: string) => {
        const sanitizedText = stripAudioEmbedsFromRichContent(withDrawingPatches(text, Infinity, textKey));
        const variantId = activeVariantIdRef.current;
        if (textKey !== variantId) {
            // Keys typed before the version was left, reported after: they are saved there,
            // beside a text (a transcript, a sync) stored there meanwhile.
            void setVariantContentWithOptions(textKey, (committed) => (base === undefined ? sanitizedText : mergeNoteText({
                base: stripAudioEmbedsFromRichContent(base), mine: sanitizedText, theirs: committed,
            }))).catch((error) => {
                console.error('Failed to save the last words of a version that was left:', error);
            });
            return;
        }
        const currentTitle = currentTitleRef.current;

        stageOriginalCreationAutoScale(variantId, sanitizedText);
        setContent(sanitizedText);
        currentContentRef.current = sanitizedText;
        typedSinceFocusRef.current = true;

        if (variantId !== 'original') {
            improvementDraftsRef.current[variantId] = sanitizedText;
        }

        debouncedSave(sanitizedText, currentTitle);

        updateHistory(currentTitle, sanitizedText, variantId);
    }, [debouncedSave, setVariantContentWithOptions, stageOriginalCreationAutoScale]);
    handleContentChangeRef.current = handleContentChange;

    const currentNoteMarkdown = useCallback(async (): Promise<string> => {
        if (editMode === 'raw') return rawMarkdownRef.current;
        return richContentToMarkdown(await flushVisualEditorContent());
    }, [editMode, flushVisualEditorContent]);

    // Recordings of this note that know when each phrase was said.
    const timingSources = useMemo<TimingSourceRecording[]>(() => voiceRecordings
        .map((rec) => ({ recordingId: rec.id, timings: parseTimings(rec.timings) }))
        .filter((item): item is TimingSourceRecording => !!item.timings)
        // Oldest first: the order the note was spoken in.
        .reverse(), [voiceRecordings]);
    const phraseAudio = useMemo<PhraseAudio[]>(() => voiceRecordings
        .map((rec) => ({ id: rec.id, path: rec.file_path, duration: rec.duration })), [voiceRecordings]);

    const listenSheetSources = useMemo(() => (listenSheet.recordingId
        ? timingSources.filter((source) => source.recordingId === listenSheet.recordingId)
        : timingSources), [listenSheet.recordingId, timingSources]);

    const openListenSheet = useCallback(async (recording?: VoiceRecording, autoPlay = false) => {
        void clearInlineEditorAudio();
        closeTopPlayer();
        clearRecordingsPreview();
        setShowRecordingsList(false);
        const text = recording
            ? recording.transcription || ''
            : richContentToPlainText(await currentNoteMarkdown());
        setListenSheet({ visible: true, text, recordingId: recording?.id ?? null, autoPlay });
    }, [clearInlineEditorAudio, clearRecordingsPreview, closeTopPlayer, currentNoteMarkdown]);

    // Bumped when a search starts or the sheet closes, so a late answer cannot reopen it.
    const tasksRequestRef = useRef(0);
    const tasksAbortRef = useRef<AbortController | null>(null);
    const closeTasksSheet = useCallback(() => {
        tasksRequestRef.current += 1;
        tasksAbortRef.current?.abort();
        setTasksSheet((prev) => ({ ...prev, visible: false, loading: false }));
    }, []);

    /**
     * `plain`: only what the phone's own rules find (utils/plainTasks), when there is
     * no AI to ask. Resolves to false, with nothing shown, when they find nothing.
     */
    const runFindTasks = useCallback(async (plain = false): Promise<boolean> => {
        const request = ++tasksRequestRef.current;
        tasksAbortRef.current?.abort();
        const controller = new AbortController();
        tasksAbortRef.current = controller;
        if (!plain) setTasksSheet({ visible: true, loading: true, error: null, tasks: [] });
        const show = async (markdown: string, found: ExtractedTask[]) => {
            const existing = checklistTitlesFromMarkdown(markdown);
            const noteIdForReminders = localNoteIdRef.current;
            const remindedTitles = noteIdForReminders
                ? (await getNoteReminderTitles(noteIdForReminders).catch(() => [] as string[])).map((value) => value.trim().toLowerCase())
                : [];
            if (request !== tasksRequestRef.current) return;
            // A task can be heard where its words are still the recorded ones.
            const phrases = timingSources.length && found.some((task) => task.quote)
                ? linkTextToRecordings(richContentToPlainText(markdown), timingSources)
                : [];
            setTasksSheet({
                visible: true,
                loading: false,
                error: null,
                tasks: found.map((task) => ({
                    ...task,
                    inNote: isTaskInNote(task, existing),
                    reminded: remindedTitles.includes(task.title.trim().toLowerCase()),
                    source: findQuoteLink(task.quote, phrases)?.link ?? null,
                })),
            });
        };
        let markdown = '';
        try {
            markdown = (await currentNoteMarkdown()).replace(/^\s*!\[audio\]\([^)]+\)\s*$/gm, '').trim();
            const found = !markdown ? []
                : plain ? findPlainTasks(markdown)
                    : await extractTasks(markdown, undefined, { onDeviceOnly: isProtectedRef.current, signal: controller.signal });
            if (request !== tasksRequestRef.current) return true;
            if (plain && found.length === 0) return false;
            if (markdown) await noteAiResult(plain);
            await show(markdown, found);
        } catch (error) {
            if (request !== tasksRequestRef.current) return true;
            if (plain) return false;
            if (getErrorMessage(error, '').toLowerCase().includes('usage limit') || isSessionExpiredError(error) || isAccountRequiredError(error)) {
                // The limit sheet (or the "sign in again" prompt) takes over.
                setTasksSheet((prev) => ({ ...prev, visible: false, loading: false }));
                askAiSignInAfterRefusalRef.current(error, 'tasks', () => { void runFindTasksRef.current(); });
                return true;
            }
            // No connection and no model here: what the note says plainly is still found.
            const found = findPlainTasks(markdown);
            if (found.length > 0) {
                await show(markdown, found);
                return true;
            }
            setTasksSheet({
                visible: true,
                loading: false,
                error: t('edit.tasks.failed', 'Couldn’t find tasks · check your connection'),
                tasks: [],
            });
        }
        return true;
    }, [currentNoteMarkdown, noteAiResult, t, timingSources]);
    const runFindTasksRef = useRef(runFindTasks);
    runFindTasksRef.current = runFindTasks;

    const handleFindTasks = () => {
        setShowMenu(false);
        void (async () => {
            // A list or "call mom tomorrow at ten" needs no AI: a download or a sign-in
            // is offered only when the phone finds nothing by itself.
            const answers = await isAINear() && !(isAiLimitKnown() && !(await canUseDeviceModel()));
            if (!answers && await runFindTasks(true)) return;
            await handleAiAccess(() => { void runFindTasks(); }, 'tasks');
        })();
    };

    const formatTaskDue = useCallback((task: ExtractedTask): string => {
        if (!task.date) return '';
        const [year, month, day] = task.date.split('-').map(Number);
        let label = task.date;
        try {
            label = new Date(year, month - 1, day).toLocaleDateString(i18n.language, { weekday: 'short', month: 'short', day: 'numeric' });
        } catch {
            // Intl without this locale: keep the ISO date
        }
        return task.time ? `${label}, ${task.time}` : label;
    }, [i18n.language]);

    // A local notification that opens the note. Works offline, nothing leaves the
    // phone. Notifications off for good: says where to turn them on.
    const scheduleReminder = useCallback(async (
        noteId: string | null | undefined, reminder: { title: string; date: string; time: string | null; wholeNote?: boolean },
    ) => {
        const result = await scheduleTaskReminder({
            ...reminder,
            // A protected note's text must not appear on the lock screen.
            title: isProtectedRef.current ? t('notify.protectedReminder', 'Reminder from a protected note') : reminder.title,
            taskTitle: reminder.title,
            noteId,
            userId,
        });
        void reminderAsked();
        if ('id' in result) haptics.success();
        else if (result.error === 'permission') {
            appAlert(
                t('edit.tasks.notifyOffTitle', 'Notifications are off'),
                t('edit.tasks.notifyOffText', 'Allow notifications in Settings'),
                [
                    { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                    { text: t('edit.tasks.openSettings', 'Open settings'), onPress: () => { void Linking.openSettings(); } },
                ],
            );
        }
        return result;
    }, [t, userId]);

    // At the task's time (9:00 if it has only a date, or an hour from now if
    // that is today and 9:00 has passed).
    const handleRemindTask = useCallback(async (task: ExtractedTask): Promise<{ ok: boolean; message?: string }> => {
        if (!task.date) return { ok: false };
        const result = await scheduleReminder(localNoteIdRef.current, { title: task.title, date: task.date, time: task.time });
        if ('id' in result) {
            const when = result.at.toLocaleString(i18n.language, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
            return { ok: true, message: t('edit.tasks.reminderSet', 'Reminder: {{when}}', { when }) };
        }
        if (result.error === 'past') {
            return { ok: false, message: t('edit.tasks.reminderPast', 'This time has already passed') };
        }
        return { ok: false };
    }, [i18n.language, scheduleReminder, t]);

    // "Remind me tomorrow" under the first texts: about the note itself.
    const handleRemindNote = useCallback(async (noteId: string, title: string, moment: NoteMoment): Promise<Date | null> => {
        const result = await scheduleReminder(noteId, { title, ...moment, wholeNote: true });
        if ('id' in result) return result.at;
        if (result.error === 'past') showToast(t('edit.tasks.reminderPast', 'This time has already passed'));
        return null;
    }, [scheduleReminder, t]);
    const handleCancelNoteReminder = useCallback(async (noteId: string) => { await cancelTaskReminder(noteId, null); }, []);

    const handleCancelTaskReminder = useCallback(async (task: ExtractedTask): Promise<{ ok: boolean; message?: string }> => {
        const noteId = localNoteIdRef.current;
        if (!noteId || !(await cancelTaskReminder(noteId, task.title))) return { ok: false };
        return { ok: true, message: t('edit.tasks.reminderCancelled', 'Reminder cancelled') };
    }, [t]);

    const handleAddTasksToNote = useCallback(async (tasks: ExtractedTask[]) => {
        if (tasks.length === 0) return;
        const base = editMode === 'raw' ? currentContentRef.current : await flushVisualEditorContent();
        // The sheet may predate a change to the note, or the model may repeat
        // the checklist: a task the note already holds is never appended again.
        const existing = checklistTitlesFromMarkdown(isRichHtmlContent(base) ? richContentToMarkdown(base) : base);
        const fresh = tasks.filter((task) => !isTaskInNote(task, existing));
        closeTasksSheet();
        if (fresh.length === 0) {
            showToast(t('edit.tasks.alreadyInNote', 'These tasks are already in the note'), 3500);
            return;
        }
        haptics.success();
        const variantId = activeVariantIdRef.current;
        const checklist = tasksToChecklistMarkdown(fresh, formatTaskDue);
        // Composed inside the variant write queue from the committed text:
        // a transcription or tag write queued ahead must survive this append.
        await setVariantContentWithOptions(
            variantId,
            (committed) => (isRichHtmlContent(committed) || !committed.trim()
                ? `${committed}${markdownToTiptapHtml(checklist)}`
                : `${committed.replace(/\s+$/, '')}\n\n${checklist}`),
            { persist: true, updateHistory: true },
        );
        const written = resolveVariantContent(variantId);
        // The transient slot with Undo: this is a content change the user may
        // want to take back without hunting for the checkboxes again.
        showVoiceEditSummary(
            t('edit.tasks.added', 'Tasks added to the note: {{count}}', { count: fresh.length }),
            () => { void undoVoiceContentEditRef.current?.(variantId, written, base); return Promise.resolve(); },
        );
    }, [closeTasksSheet, editMode, flushVisualEditorContent, formatTaskDue, resolveVariantContent, setVariantContentWithOptions, showVoiceEditSummary, t]);

    // "Vaulto noticed" (utils/firstAiCard.ts): one gist + tasks pass after the
    // cloud transcription of a first note; no answer in time, the usual chips.
    startFirstAiCardRef.current = FIRST_AI_CARD ? ({ noteId, text, durationSeconds, cloudTranscription }) => {
        void (async () => {
            const provider = await getEffectiveAIProvider().catch(() => null);
            let request = 0;
            const card = await runFirstAiCardPass<ExtractedTask>({
                enabled: FIRST_AI_CARD,
                claim: async () => claimFirstAiCard({
                    noteId,
                    text,
                    durationSeconds,
                    cloudTranscription,
                    protectedNote: isProtectedRef.current,
                    onDeviceAI: provider !== 'vaulto_ai',
                    cloudAIAllowed: await isCloudAIAllowed().catch(() => false),
                    signedIn: isAuthenticated && !isGuest,
                    aiLimitKnown: isAiLimitKnown(),
                }),
                isCurrent: () => isMounted.current && localNoteIdRef.current === noteId && !isProtectedRef.current
                    && (request === 0 || request === firstAiRequestRef.current),
                onLoading: () => {
                    request = ++firstAiRequestRef.current;
                    setFirstAiCard({ noteId, loading: true, variant: 'chips', gist: null, tasks: [] });
                },
                ask: () => extractGistAndTasks(text).catch((error) => {
                    console.warn('[FirstAiCard] pass failed', getErrorMessage(error, ''));
                    throw error;
                }),
                cloudAIAllowed: () => isCloudAIAllowed(),
                canOfferReminder: async () => !(await isDailyNudgeOn()) && !(await notificationsBlocked()),
            }).catch(() => null);
            // Nothing was put up, or a later card (or "Hide") took its place.
            if (request === 0 || request !== firstAiRequestRef.current) return;
            if (!card) {
                setFirstAiCard(null);
                return;
            }
            // The AI showed what it does here: the strip has nothing more to point at.
            void endFirstTextActions();
            setFirstAiCard({ noteId, loading: false, ...card });
        })();
    } : null;

    const hideFirstAiCard = useCallback(() => {
        firstAiRequestRef.current += 1;
        setFirstAiCard(null);
    }, []);
    // Cloud AI switched off in Settings while the card was up: it goes.
    useFocusEffect(
        useCallback(() => {
            if (!FIRST_AI_CARD) return undefined;
            let active = true;
            void isCloudAIAllowed().then((allowed) => { if (active && !allowed) hideFirstAiCard(); }).catch(() => undefined);
            return () => { active = false; };
        }, [hideFirstAiCard]),
    );
    const addFirstAiTask = useCallback((task: ExtractedTask) => { void handleAddTasksToNote([task]); }, [handleAddTasksToNote]);
    const continueTomorrowFromFirstAiCard = useCallback(() => {
        hideFirstAiCard();
        offerDailyNudge(() => { void dailyNudgeAnswered(); });
    }, [hideFirstAiCard]);

    const handleAddTaskToCalendar = useCallback(async (task: ExtractedTask): Promise<boolean> => {
        const event = taskToCalendarEvent(task);
        const details = (noteTitle || title || '').trim();
        try {
            const Calendar = require('expo-calendar/legacy') as typeof import('expo-calendar/legacy');
            const result = await Calendar.createEventInCalendarAsync({
                title: event.title,
                startDate: event.startDate,
                endDate: event.endDate,
                allDay: event.allDay,
                notes: details || undefined,
            });
            return result?.action !== 'canceled';
        } catch (error) {
            // Builds without the native calendar module: the web editor still works.
            console.warn('[Tasks] Native calendar unavailable, using web fallback:', getErrorMessage(error, ''));
            try {
                await Linking.openURL(googleCalendarUrl(event, details));
                return true;
            } catch {
                showToast(t('edit.tasks.calendarFailed', 'Could not open the calendar'));
                return false;
            }
        }
    }, [noteTitle, t, title]);

    // Content replaced from elsewhere while the raw view is open (variant
    // switch, undo, inserted recording): re-derive the Markdown shown.
    useEffect(() => {
        if (editMode !== 'raw' || content === rawSourceContentRef.current) {
            return;
        }
        // A version with a drawing has no Markdown form; typing into the raw
        // view would save it without the drawing. Go back to the visual editor.
        if (content.includes(DRAWING_MARKER)) {
            setEditMode('visual');
            showToast(t('drawing.noMarkdown', 'Notes with drawings can\'t be edited as Markdown yet.'), 3500);
            return;
        }
        showRawMarkdown(richContentToMarkdown(content), content);
    }, [content, editMode, showRawMarkdown, t]);

    const handleVariantSelect = useCallback(async (variantId: string): Promise<boolean> => {
        if (variantId === activeVariantId) {
            return false;
        }
        // Letters typed while that save ran are in the page's last copy, or in
        // the editor's text: the other version's text would replace them.
        const hasNewWords = () => {
            const reported = editMode === 'visual' ? reportedContent() : undefined;
            if (typeof reported === 'string' && !isUneditedRenderingOf(currentContentRef.current, reported)) return true;
            const shownId = activeVariantIdRef.current;
            return shownId === 'original'
                ? stripAudioEmbedsFromRichContent(currentContentRef.current) !== lastSavedContent.current
                : (improvementDraftsRef.current[shownId] ?? '') !== (improvementSavedRef.current[shownId] ?? '');
        };
        // Save current content before switching; a failed save keeps the
        // version (and its unsaved text) on screen.
        const saved = await saveThenProceed(
            async () => {
                await saveNote();
                for (let round = 0; round < 3 && hasNewWords(); round += 1) await saveNote();
            },
            () => undefined,
            (error) => showSaveFailedAlert(error, () => { void handleVariantSelectRef.current(variantId); }),
        );
        if (!saved) {
            return false;
        }

        // What the version shows once selected.
        const draft = variantId === 'original' ? undefined : improvementDraftsRef.current[variantId];
        const visibleContent = variantId === 'original'
            ? stripAudioEmbedsFromRichContent(resolveVariantContent('original') || existingNote?.content || '')
            : stripAudioEmbedsFromRichContent(
                draft !== undefined ? draft : (noteImprovements.find(i => i.id === variantId)?.content || '')
            );
        const variantTitle = variantId === 'original'
            ? existingNote?.title || ''
            : resolveImprovementVariantTitle(variantId);

        // Undo keeps the version's earlier steps while the editor is open, so
        // its last edit can still be undone after reading another version. They
        // are dropped only when the shown text is not the step the history is at
        // (changed elsewhere, or recorded before the text loaded: Undo right
        // after switching used to empty the version, and that got saved).
        variantHistories.current[variantId] = resumeHistoryOnSwitch(
            variantHistories.current[variantId],
            { title: variantTitle, content: visibleContent },
            (stepContent, shownContent) => isEditorEchoOf(stepContent, shownContent)
                || isEditorEchoOf(shownContent, stepContent)
                || isEditorRenderingOf(stepContent, shownContent)
        );
        expectHistoryEcho(variantId);
        if (hasMeaningfulRichContent(visibleContent)) loadedWithTextRef.current.add(variantId);
        else loadedWithTextRef.current.delete(variantId);

        setActiveVariantId(variantId);
        activeVariantIdRef.current = variantId;
        optimisticActiveVariant.current = variantId;
        if (variantId === 'original') {
            // noteTitleRef is current even when a just-flushed rename has not
            // refreshed existingNote yet; the stale prop would undo the rename.
            flushNoteTitleSave();
            // Only reached from a version (same-id selects return early above).
            syncVisibleTitle(noteTitleRef.current);
        } else {
            syncVisibleTitle(variantTitle);
        }
        syncVisibleContent(visibleContent);
        setReparseTrigger(prev => prev + 1);
        // Which version opens next time: written after the text is on screen
        // (it used to delay every switch), in tap order.
        if (localNoteId) {
            const noteIdForFlag = localNoteId;
            activeFlagWriteRef.current = activeFlagWriteRef.current
                .then(() => setActiveVariant(noteIdForFlag, variantId === 'original' ? null : variantId))
                .catch((error) => console.error('Failed to mark the selected version active:', error));
        }
        return true;
    }, [activeVariantId, editMode, existingNote?.content, existingNote?.title, flushNoteTitleSave, noteImprovements, resolveImprovementVariantTitle, resolveVariantContent, saveNote, localNoteId, setActiveVariant, showSaveFailedAlert, syncVisibleContent, syncVisibleTitle]);
    const handleVariantSelectRef = useRef(handleVariantSelect);
    handleVariantSelectRef.current = handleVariantSelect;

    // A tapped version answers at once (UX review 2026-11-20, P2-10): the bar
    // names it and the text dims, then fades in once the switch has saved and
    // landed. A failed save (saveThenProceed) brings the old text back at full
    // strength, and its alert still offers Retry.
    const [pendingVariantId, setPendingVariantId] = useState<string | null>(null);
    const editorFade = useRef(new Animated.Value(1)).current;
    const requestVariantSwitch = useCallback(async (variantId: string): Promise<boolean> => {
        if (variantId === activeVariantIdRef.current) return false;
        setPendingVariantId(variantId);
        Animated.timing(editorFade, { toValue: 0.3, duration: 90, useNativeDriver: true }).start();
        let switched = false;
        try {
            switched = await handleVariantSelectRef.current(variantId);
        } finally {
            setPendingVariantId((current) => (current === variantId ? null : current));
            Animated.timing(editorFade, { toValue: 1, duration: switched ? 180 : 120, useNativeDriver: true }).start();
        }
        return switched;
    }, [editorFade]);

    // ---- Versions: undoable delete, promote, copy, swipe -------------------------

    const finalizePendingVariantDelete = useCallback(() => {
        const pending = pendingVariantDeleteRef.current;
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingVariantDeleteRef.current = null;
        setUndoMessage(null);
        Object.keys(derivedVariantBySourceRef.current).forEach((source) => {
            if (source === pending.id || derivedVariantBySourceRef.current[source] === pending.id) {
                delete derivedVariantBySourceRef.current[source];
            }
        });
        void deleteImprovement(pending.noteId, pending.id)
            .then(() => {
                delete improvementDraftsRef.current[pending.id];
                delete improvementSavedRef.current[pending.id];
                delete improvementTitleDraftsRef.current[pending.id];
                delete improvementTitleSavedRef.current[pending.id];
            })
            .catch((error: unknown) => {
                console.error('Failed to delete improvement', error);
                setHiddenVariantIds(prev => prev.filter(id => id !== pending.id));
            });
    }, [deleteImprovement]);

    // Leaving the note must not resurrect a version the user already removed.
    // Only on leaving: the callback's identity changes with the notes context
    // (e.g. a renewed guest session), and running this cleanup then finalized
    // the delete before its Undo window was over.
    const finalizePendingVariantDeleteRef = useRef(finalizePendingVariantDelete);
    finalizePendingVariantDeleteRef.current = finalizePendingVariantDelete;
    useEffect(() => () => finalizePendingVariantDeleteRef.current(), []);

    const requestDeleteVariant = useCallback(async (improvementId: string) => {
        const noteId = localNoteIdRef.current;
        if (!noteId) return;
        // One undo at a time: an earlier pending delete becomes final now.
        finalizePendingVariantDelete();
        if (activeVariantIdRef.current === improvementId) {
            await handleVariantSelect('original');
            // Its unsaved text could not be stored and the alert is up: still open, so not deleted.
            if (activeVariantIdRef.current === improvementId) return;
        }
        setHiddenVariantIds(prev => (prev.includes(improvementId) ? prev : [...prev, improvementId]));
        const timer = setTimeout(finalizePendingVariantDelete, readableTimeout(UNDO_WINDOW_MS));
        pendingVariantDeleteRef.current = { id: improvementId, noteId, timer };
        setUndoMessage(t('edit.versions.deleted', 'Version deleted'));
    }, [finalizePendingVariantDelete, handleVariantSelect, t]);

    // Undo after a voice edit runs later than the agent loop that offered it:
    // always the latest helpers, never the ones captured when the loop started.
    const voiceEditToolsRef = useRef({ requestDeleteVariant, setVariantContentWithOptions, resolveVariantContent, variantDisplayLabels, aiOptionsById });
    voiceEditToolsRef.current = { requestDeleteVariant, setVariantContentWithOptions, resolveVariantContent, variantDisplayLabels, aiOptionsById };

    /** Puts a version's text back as it was before a voice edit, unless it was edited since. */
    const undoVoiceContentEdit = useCallback(async (variantId: string, written: string, before: string) => {
        const tools = voiceEditToolsRef.current;
        // The check and the revert run inside the same queued write: a write
        // queued ahead commits before this one runs, and its result must be
        // seen (and kept) by the stale check.
        await tools.setVariantContentWithOptions(variantId, (committed) => {
            if (!areTextsEquivalent(committed, written)) {
                showToast(t('edit.voiceEdit.undoStale', 'Can’t undo: the note has changed'), 3500);
                return committed;
            }
            return before;
        }, { persist: true, updateHistory: true });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [t]);
    // Defined after the tasks handler: that one undoes through this ref.
    const undoVoiceContentEditRef = useRef(undoVoiceContentEdit);
    undoVoiceContentEditRef.current = undoVoiceContentEdit;

    const undoVariantDelete = useCallback(() => {
        const pending = pendingVariantDeleteRef.current;
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingVariantDeleteRef.current = null;
        setUndoMessage(null);
        setHiddenVariantIds(prev => prev.filter(id => id !== pending.id));
    }, []);

    const handleMakeVariantMain = useCallback((improvementId: string) => {
        appAlert(
            t('edit.versions.makeMainConfirmTitle', 'Use this version as the main text?'),
            t('edit.versions.makeMainConfirmBody', 'The current original is kept as a separate version, so nothing is lost.'),
            [
                { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                {
                    text: t('edit.versions.makeMain', 'Use as main text'),
                    onPress: () => {
                        void (async () => {
                            const noteId = localNoteIdRef.current;
                            if (!noteId) return;
                            try {
                                const versionContent = resolveVariantContent(improvementId);
                                // Not switched: the open version could not be saved, and its alert is up.
                                if (activeVariantIdRef.current !== 'original' && !(await handleVariantSelect('original'))) return;
                                const previousContent = resolveVariantContent('original');
                                if (areTextsEquivalent(previousContent, versionContent)) {
                                    showToast(t('edit.versions.madeMain', 'This version is now the main text'));
                                    return;
                                }
                                const previousTitle = currentTitleRef.current || existingNote?.title || '';
                                const previous = await createImprovement(noteId, {
                                    content: previousContent,
                                    title: previousTitle,
                                    label: englishStepName({ id: PREVIOUS_ORIGINAL_OPTION_ID }),
                                    optionId: PREVIOUS_ORIGINAL_OPTION_ID,
                                });
                                improvementDraftsRef.current[previous.id] = previousContent;
                                improvementSavedRef.current[previous.id] = previousContent;
                                improvementTitleDraftsRef.current[previous.id] = previousTitle;
                                improvementTitleSavedRef.current[previous.id] = previousTitle;
                                await setVariantContentWithOptions('original', versionContent, {
                                    persist: true,
                                    updateHistory: true,
                                    // The version is deleted below.
                                    mustSave: true,
                                });
                                // The promoted text now is the original; keeping it as a
                                // version too would just duplicate it. Hide it now and delete
                                // it a moment later: the sync started by switching to the
                                // original can still write the server copy back over an
                                // immediate delete.
                                finalizePendingVariantDelete();
                                setHiddenVariantIds(prev => (prev.includes(improvementId) ? prev : [...prev, improvementId]));
                                pendingVariantDeleteRef.current = {
                                    id: improvementId,
                                    noteId,
                                    timer: setTimeout(finalizePendingVariantDelete, 3000),
                                };
                                setReparseTrigger(prev => prev + 1);
                                showToast(t('edit.versions.madeMain', 'This version is now the main text'));
                            } catch (error) {
                                console.error('Failed to promote version', error);
                                appAlert(t('common.errorTitle', 'Error'), getErrorMessage(error, ''));
                            }
                        })();
                    },
                },
            ]
        );
    }, [createImprovement, existingNote?.title, finalizePendingVariantDelete, handleVariantSelect, resolveVariantContent, setVariantContentWithOptions, showToast, t]);

    const handleCopyVariantToNewNote = useCallback(async (improvementId: string) => {
        try {
            await createNote({
                title: noteTitle || existingNote?.title || '',
                content: resolveVariantContent(improvementId),
                storage_scope: storageScope,
                is_protected: isProtectedRef.current,
                privacy,
            });
            showToast(t('edit.versions.copied', 'Copied to a new note'));
        } catch (error) {
            console.error('Failed to copy version to a new note', error);
            appAlert(t('common.errorTitle', 'Error'), getErrorMessage(error, ''));
        }
    }, [createNote, existingNote?.title, noteTitle, privacy, resolveVariantContent, showToast, storageScope, t]);

    const variantOrder = useMemo(
        () => ['original', ...visibleImprovements.map((imp: any) => imp.id)],
        [visibleImprovements]
    );

    const switchVariantBySwipeRef = useRef<(direction: 1 | -1) => void>(() => undefined);

    const openRenameVersion = useCallback((improvementId: string) => {
        setRenameTarget({ id: improvementId, value: variantDisplayLabels[improvementId] || '' });
    }, [variantDisplayLabels]);

    const saveRenameVersion = useCallback(async () => {
        const target = renameTarget;
        setRenameTarget(null);
        const noteId = localNoteIdRef.current;
        if (!target || !noteId) return;
        const improvement = noteImprovements.find((imp: any) => imp.id === target.id);
        const aiTitle = plainVariantTitle(improvementTitleDraftsRef.current[target.id] ?? improvement?.title ?? '');
        // An empty name goes back to the step label; the AI title is kept either way.
        const nextTitle = target.value.trim()
            ? markUserVariantName(target.value)
            : (userVariantName(improvement?.title) ? aiTitle : (improvement?.title || ''));
        try {
            await updateImprovement(noteId, target.id, { title: nextTitle });
            improvementTitleDraftsRef.current[target.id] = nextTitle;
            improvementTitleSavedRef.current[target.id] = nextTitle;
            // Undo/Redo of the version's text must not bring the old name back.
            const renamedHistory = retitleHistory(variantHistories.current[target.id], nextTitle);
            if (renamedHistory) variantHistories.current[target.id] = renamedHistory;
        } catch (error) {
            console.error('Failed to rename version', error);
            appAlert(t('common.errorTitle', 'Error'), getErrorMessage(error, ''));
        }
    }, [noteImprovements, renameTarget, t, updateImprovement]);

    // Swiping is invisible until someone tells you: show it once, the first time a
    // note has versions.
    // Said once in passing (a toast), not as a row that pushes the text down;
    // the versions sheet repeats it for later.
    const swipeHintShownRef = useRef(false);
    useEffect(() => {
        if (visibleImprovements.length === 0 || swipeHintShownRef.current) return;
        let cancelled = false;
        void getVersionSwipeHintSeen().then((seen) => {
            if (cancelled || seen) return;
            swipeHintShownRef.current = true;
            void setVersionSwipeHintSeen();
            showToast(t("edit.versions.swipeHint", "Swipe the text to switch versions"), 4000);
        });
        return () => { cancelled = true; };
    }, [t, visibleImprovements.length]);

    const openVersionsSheet = useCallback(() => {
        Keyboard.dismiss();
        setShowVersionsSheet(true);
    }, []);

    // A second swipe can arrive before the first switch lands (it saves first), so
    // step from the version being switched to, not the one still on screen.
    const swipeTargetRef = useRef<string | null>(null);
    const switchVariantBySwipe = useCallback((direction: 1 | -1) => {
        const from = swipeTargetRef.current ?? activeVariantIdRef.current;
        const index = variantOrder.indexOf(from);
        const next = variantOrder[(index < 0 ? variantOrder.indexOf(activeVariantIdRef.current) : index) + direction];
        if (!next) return;
        swipeTargetRef.current = next;
        void Haptics.selectionAsync().catch(() => undefined);
        void requestVariantSwitch(next).finally(() => {
            if (swipeTargetRef.current === next) swipeTargetRef.current = null;
        });
    }, [requestVariantSwitch, variantOrder]);
    switchVariantBySwipeRef.current = switchVariantBySwipe;
    // Stable identity for the memoized editor; reads the latest state via the ref.
    const handleEditorHorizontalSwipe = useCallback((direction: 1 | -1) => {
        switchVariantBySwipeRef.current(direction);
    }, []);

    const versionListItems = useMemo<VersionListItem[]>(() => {
        if (!showVersionsSheet) return [];
        const snippetOf = (rich: string) => richContentToPlainText(rich).replace(/\s+/g, ' ').trim().slice(0, 160);
        const timeOf = (iso?: string) => {
            if (!iso) return undefined;
            const date = new Date(iso);
            if (Number.isNaN(date.getTime())) return undefined;
            // 24-hour, as the editor's own date line.
            return date.toLocaleString(i18n.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
        };
        return [
            {
                id: 'original',
                label: t('edit.original', 'Original'),
                icon: 'article',
                title: noteTitle || undefined,
                snippet: snippetOf(resolveVariantContent('original')),
            },
            ...visibleImprovements.map((imp: any, index: number) => ({
                id: imp.id,
                label: variantDisplayLabels[imp.id] || `${t('edit.improvement')} ${index + 1}`,
                icon: variantIconFor(imp, improvementOptionIcons),
                title: sanitizeDisplayLabel(plainVariantTitle(imp.title)) || undefined,
                snippet: snippetOf(resolveVariantContent(imp.id)),
                timeLabel: timeOf(imp.created_at),
            })),
        ];
    }, [i18n.language, improvementOptionIcons, noteTitle, resolveVariantContent, showVersionsSheet, t, variantDisplayLabels, visibleImprovements]);

    useEffect(() => {
        const unsubscribe = navigation.addListener('beforeRemove', (event) => {
            if (skipAutoSaveRef.current) {
                skipAutoSaveRef.current = false;
                return;
            }

            event.preventDefault();

            const saveAndExit = async () => {
                const finishNavigation = () => {
                    skipAutoSaveRef.current = true;

                    const isGoBack = event.data.action?.type === 'GO_BACK';
                    const canGoBack = navigation.canGoBack();
                    if (isGoBack && !canGoBack) {
                        navigation.reset({
                            index: 0,
                            routes: [{ name: 'NotesList' as never }],
                        });
                        return;
                    }

                    navigation.dispatch(event.data.action);
                };

                await settleInlineEditorAudioForExit();

                try {
                    await prepareEditorSnapshotForExit();
                } catch (error) {
                    console.error('Error during navigation snapshot:', error);
                    finishNavigation();
                    return;
                }

                const tagged = applyTagsOnLeaveRef.current();

                const latestTitle = currentTitleRef.current;
                const latestContent = currentContentRef.current;
                const variantId = activeVariantIdRef.current;
                const nothingToSave = !latestTitle.trim() && !hasMeaningfulRichContent(latestContent);
                const unchanged = latestTitle === lastSavedTitle.current && latestContent === lastSavedContent.current;
                const improvementDraft = improvementDraftsRef.current[variantId] ?? '';
                const improvementSaved = improvementSavedRef.current[variantId] ?? '';
                const improvementTitleDraft = improvementTitleDraftsRef.current[variantId] ?? latestTitle;
                const improvementTitleSaved = improvementTitleSavedRef.current[variantId] ?? resolveImprovementVariantTitle(variantId);
                const hasChanges = variantId === 'original'
                    ? !(nothingToSave || unchanged)
                    : improvementDraft !== improvementSaved || improvementTitleDraft !== improvementTitleSaved;

                if (!hasChanges && unsavedWritesRef.current.size() === 0) {
                    finishNavigation();
                    return;
                }

                await saveThenProceed(
                    () => saveNote({ skipEditorFlush: tagged, waitForCreate: true }),
                    finishNavigation,
                    (error) => showSaveFailedAlert(
                        error,
                        () => { void saveAndExit(); },
                        finishNavigation,
                    ),
                );
            };

            saveAndExit();
        });

        return unsubscribe;
    }, [clearAgentSessionState, navigation, prepareEditorSnapshotForExit, resolveImprovementVariantTitle, saveNote, settleInlineEditorAudioForExit, showSaveFailedAlert]);

    useFocusEffect(
        useCallback(() => {
            return () => {
                // We do NOT clear session state on blur/unmount here to allow background/navigation processing to continue totally uninterrupted.
                // clearAgentSessionState();
            };
        }, [clearAgentSessionState])
    );

    // Auto-save on app state changes
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (nextAppState) => {
            if (nextAppState === 'background') {
                // Do not clear agent session state on background to allow queue processing to continue
            }
            if (nextAppState === 'background' || nextAppState === 'inactive') {
                // Critical: clear temporary decrypted playback files on app backgrounding.
                void AudioService.cleanupTempFiles();
                // Clear any pending debounced save to prevent duplicate
                if (saveTimeoutRef.current) {
                    clearTimeout(saveTimeoutRef.current);
                    saveTimeoutRef.current = null;
                }
                // Save at once, with the text the editor has already reported: the
                // paused WebView and timers would hold a full flush until the app
                // came back, and a note the system closed meanwhile lost its last
                // edits.
                // The canvas writes its own snapshot on background. The WebView
                // may still hold the previous drawing until Android resumes it.
                if (editMode === 'visual' && !drawingDocument) {
                    const reported = reportedContent();
                    // Only the editor's form of the text on screen is not an
                    // edit: going Home must not save an untouched note.
                    if (typeof reported === 'string' && !isUneditedRenderingOf(currentContentRef.current, reported)) {
                        const latest = stripAudioEmbedsFromRichContent(reported);
                        currentContentRef.current = latest;
                        if (activeVariantIdRef.current !== 'original') {
                            improvementDraftsRef.current[activeVariantIdRef.current] = latest;
                        }
                    }
                }
                // The page pushes its HTML after every change (editorSnapshot.ts),
                // so the text above already has the last keystrokes. Then a normal
                // save that asks the WebView too: a still-running WebView answers
                // at once, a paused one once the app is back (unchanged text is
                // skipped by saveNote).
                saveNote({ skipEditorFlush: true })
                    .then(() => (editMode === 'visual' && !drawingDocument ? saveNote() : undefined))
                    .catch(error => {
                        console.error('Error during background auto-save:', error);
                        autosaveRetryRef.current?.failed(error);
                    });
            }
        });

        return () => {
            subscription.remove();
        };
    }, [clearAgentSessionState, drawingDocument, editMode, saveNote]);

    // Started from the list filtered by a tag, a note leaves with that tag; so
    // do tags the AI suggested while the user was typing. Added when the note
    // is left (by Back or any other way), not while typing, so the caret never jumps.
    // True when it changed the text: the save after it must not read the editor
    // again (which still shows the text without them).
    const applyTagsOnLeave = (): boolean => {
        const tagsOnLeave = [
            ...(initialTagRef.current ? [initialTagRef.current] : []),
            ...(extractTags(richContentToPlainText(currentContentRef.current)).length === 0 ? pendingAutoTagsRef.current : []),
        ];
        if (tagsOnLeave.length && activeVariantIdRef.current === 'original' && hasMeaningfulRichContent(currentContentRef.current)) {
            initialTagRef.current = null;
            pendingAutoTagsRef.current = [];
            const tagged = withTagLine(currentContentRef.current, tagsOnLeave);
            const changed = tagged !== currentContentRef.current;
            currentContentRef.current = tagged;
            return changed;
        }
        return false;
    };
    const applyTagsOnLeaveRef = useRef(applyTagsOnLeave);
    applyTagsOnLeaveRef.current = applyTagsOnLeave;

    const handleBack = async () => {
        await settleInlineEditorAudioForExit();

        try {
            await prepareEditorSnapshotForExit();
        } catch (error) {
            console.error('Error during back snapshot:', error);
        }

        // Check if note is effectively empty
        const isViewingOriginal = activeVariantIdRef.current === 'original';
        const latestTitle = currentTitleRef.current;
        const latestContent = currentContentRef.current;
        // A version with text keeps the note, as in saveNote: only a draft with
        // nothing anywhere is cleaned away.
        const latestImprovements = notesRef.current.find((n) => n.id === localNoteIdRef.current)?.improvements ?? noteImprovements;
        // Its recordings may not be loaded yet: the database decides too.
        const holdsAudio = !!existingNote?.has_audio || voiceRecordings.length > 0
            || (!!localNoteId && !!userId && await noteHasVoiceRecordings(userId, localNoteId));
        const isEmptyDraft =
            isViewingOriginal &&
            shouldAutoCleanEmptyNote({
                title: latestTitle,
                originalContent: latestContent,
                hasAudio: holdsAudio,
                variantContents: latestImprovements.map((imp) => improvementDraftsRef.current[imp.id] ?? imp.content ?? ''),
            });

        if (isEmptyDraft && localNoteId) {
            skipAutoSaveRef.current = true;
            navigateBackToList();
            // Auto-delete empty notes to keep list clean
            console.log('[AutoClean] Deleting empty note on exit');
            deleteNote(localNoteId, holdsOnlyWhatIsOpen).catch(error => {
                console.error('[AutoClean] Error deleting empty note:', error);
            });
        } else {
            const tagged = applyTagsOnLeave();
            const leave = () => {
                skipAutoSaveRef.current = true;
                navigateBackToList();
            };
            await saveThenProceed(
                () => saveNote({ skipEditorFlush: tagged, waitForCreate: true }),
                leave,
                (error) => showSaveFailedAlert(error, () => { void handleBack(); }, leave),
            );
        }
    };

    // As from the list: no question first, an Undo bar after (shown by the
    // list, which the note goes back to). The latest edits are saved first, so
    // Undo brings back the note as it was left.
    const handleDelete = async () => {
        if (!localNoteId) return;
        setShowMenu(false);
        const noteId = localNoteId;
        try {
            await prepareEditorSnapshotForExit();
            await saveNote();
        } catch (error) {
            console.error('Failed to save the note before deleting it:', error);
        }
        haptics.warning();
        skipAutoSaveRef.current = true;
        navigateBackToList();
        // An empty note is gone already (saving it deletes it): nothing to undo.
        if (localNoteIdRef.current) {
            notesPendingDelete.schedule([noteId], batchDeleteNotes);
        }
    };

    const openVoiceRecorderForMode = useCallback((mode: MicInputMode) => {
        setPendingMicInputMode(mode);
        pendingMicInputModeRef.current = mode;
        setShowVoiceRecorder(true);
    }, []);

    const handleMicPress = async () => {
        setMicHold(null);
        // The words decide what happens: a list, a reminder, a request, or plain text.
        openVoiceRecorderForMode('agent');
    };

    const handleMicLongPress = () => {
        haptics.medium();
        setMicHold('held');
        openVoiceRecorderForMode('agent');
    };
    const handleMicRelease = () => setMicHold((hold) => (hold === 'held' ? 'released' : hold));

    // Process transcribed text queue strictly sequentially
    /** The model on the phone may take this request over from the cloud. */
    const phoneCanCarryOut = async (text: string, content: string): Promise<boolean> => isDeviceAgentCandidate(text, content)
        && await canUseDeviceModel()
        && await isDeviceAgentReady().catch(() => false);

    const processAgentQueue = async () => {
        if (isProcessingQueue.current) return;
        isProcessingQueue.current = true;

        try {
            while (agentQueue.current.length > 0) {
                // Peek first item
                const firstTask = agentQueue.current[0];
                if (!firstTask) {
                    agentQueue.current.shift();
                    continue;
                }

                // Gather batch of tasks with same key
                const batch: AgentQueueTask[] = [];
                const batchKey = getTaskKey(firstTask);
                while (agentQueue.current.length > 0) {
                    const next = agentQueue.current[0];
                    if (!next || getTaskKey(next) !== batchKey) break;
                    batch.push(agentQueue.current.shift()!);
                }

                // Filter out stale tasks and empty text from batch
                const validBatch = batch.filter(task => {
                    const isStale = task.sessionId !== agentSessionIdRef.current || task.noteId !== localNoteIdRef.current;
                    const isEmpty = !task.transcribedText?.trim();
                    if (isStale || isEmpty) {
                        if (isStale) console.log(`[NoteEditScreen] Skipping stale task ${task.id} (sess: ${task.sessionId}/${agentSessionIdRef.current})`);
                        if (task.recordingId) {
                            pendingVoiceInsertionsRef.current.delete(task.recordingId);
                        }
                        setRecordingOutcomeStatus(task.recordingId, 'Saved recording');
                        return false;
                    }
                    return true;
                });

                if (validBatch.length === 0) {
                    refreshTrackedQueueLength();
                    continue;
                }

                activeAgentTasksRef.current = validBatch;
                // Treat the first task in the batch as the representative for target settings
                const task = validBatch[0];
                const taskVariantId = resolveTaskTargetVariantId(task);
                const normalizedTaskText = validBatch.map(t => t.transcribedText.trim()).filter(Boolean).join('\n\n');
                const representativeRecordingId = getRepresentativeRecordingId(task);
                if (taskVariantId !== (task.targetVariantId || 'original')) {
                    validBatch.forEach(batchTask => {
                        getTaskRecordingIds(batchTask).forEach(recordingId => {
                            const pending = pendingVoiceInsertionsRef.current.get(recordingId);
                            if (pending && pending.variantId !== taskVariantId) {
                                pendingVoiceInsertionsRef.current.delete(recordingId);
                            }
                        });
                    });
                }
                const pendingContextAtStart = resolvePendingInsertionContext(taskVariantId, representativeRecordingId);
                const shouldUseTaskProvidedContext =
                    validBatch.every(t => !!t.dictationAlreadyApplied) &&
                    !pendingContextAtStart.pending &&
                    typeof task.agentContextContent === 'string';
                const contextContent = shouldUseTaskProvidedContext
                    ? (task.agentContextContent || '')
                    : pendingContextAtStart.contentWithoutPending;
                const allRecordingIds = validBatch.flatMap(t => getTaskRecordingIds(t));
                // If every task in the batch already had dictation applied, we can skip dictation
                const shouldSkipDictationApply = validBatch.every(t => !!t.dictationAlreadyApplied) && !pendingContextAtStart.pending;
                let dictationFinalized = false;
                let shouldFallbackToDictationOnError = true;
                // The transcription text this flow appended to the original, if
                // it did: the tag write below must not sit on a base without it.
                let originalDictatedText: string | null = null;

                console.log(`[NoteEditScreen] Processing agent batch of ${validBatch.length} tasks (queue=${getPendingTaskCount(agentQueue.current)})`);

                const finalizeAsDictation = async (fallbackText?: string, options?: { silent?: boolean }) => {
                    if (dictationFinalized) return false;
                    if (shouldSkipDictationApply) {
                        dictationFinalized = true;
                        return true;
                    }
                    const allRecordingIds = validBatch.flatMap(t => getTaskRecordingIds(t));
                    let appliedOnce = false;
                    if (allRecordingIds.length > 0) {
                        for (const recId of allRecordingIds) {
                            const applied = await finalizePendingInsertionAsDictation(
                                taskVariantId,
                                recId,
                                fallbackText || normalizedTaskText
                            );
                            appliedOnce = appliedOnce || applied;
                        }
                    } else {
                        appliedOnce = await finalizePendingInsertionAsDictation(
                            taskVariantId,
                            task.recordingId,
                            fallbackText || normalizedTaskText
                        );
                    }
                    if (!appliedOnce) return false;
                    if (taskVariantId === 'original') {
                        originalDictatedText = (fallbackText || normalizedTaskText).trim();
                    }
                    dictationFinalized = true;
                    if (!options?.silent) {
                        const status = taskVariantId === 'original'
                            ? t('edit.agent.addedToOriginal')
                            : t('edit.agent.addedToImproved');
                        allRecordingIds.forEach(id => {
                            setRecordingOutcomeStatus(id, status);
                            showVoiceResultStatus(status, id);
                        });
                    }
                    return true;
                };

                // A request nobody could carry out: its words stay in the note, and one
                // quiet line says so.
                const keepWordsOfRequest = async (hitLimit: boolean): Promise<boolean> => {
                    if (!looksLikeVoiceCommand(normalizedTaskText) && !isDeviceAgentCandidate(normalizedTaskText, contextContent)) return false;
                    if (!dictationFinalized) await finalizeAsDictation(normalizedTaskText);
                    showToast(hitLimit
                        ? t('edit.agent.limitNotice', 'AI limit reached · added as text')
                        : t('voice.notDone', 'Didn’t catch what to do · kept your words as text'), 4000);
                    return true;
                };

                const runAgent = async (onDevice: boolean, timeoutMs: number): Promise<Awaited<ReturnType<typeof processVoiceNote>>> => {
                    const stop = new AbortController();
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    try {
                        return await Promise.race([
                            processVoiceNote('', undefined, contextContent, normalizedTaskText, requestHistoryRef.current, {
                                onDevice,
                                existingTags: onDevice ? [] : shareableUserTags(),
                                saidAt: task.saidAt,
                                signal: stop.signal,
                                quietLimit: !onDevice && phoneCanTakeOver,
                            }),
                            new Promise<never>((_, reject) => {
                                timer = setTimeout(() => {
                                    stop.abort();
                                    reject(Object.assign(new Error('Agent task timeout'), { name: 'TimeoutError' }));
                                }, timeoutMs);
                            }),
                        ]);
                    } finally {
                        if (timer) clearTimeout(timer);
                    }
                };
                // A request the phone's own model can also carry out: it takes over when the
                // cloud cannot (no answer in time, the allowance used up), without a word.
                const phoneCanTakeOver = task.agentRoute !== 'device' && !validBatch.some(item => !!item.localList)
                    && await phoneCanCarryOut(normalizedTaskText, contextContent);

                try {
                    setTrackedIsAIProcessing(true);

                    // Process the note
                    let agentResult: Awaited<ReturnType<typeof processVoiceNote>>;
                    if (phoneCanTakeOver) {
                        // The same choice as for text AI (services/aiFallback). Only the answer
                        // returned here is ever applied: a late one from the cloud is dropped.
                        let byCloud: Awaited<ReturnType<typeof processVoiceNote>> | null = null;
                        agentResult = await cloudOrDevice(async () => {
                            byCloud = await runAgent(false, CLOUD_BEFORE_PHONE_MS);
                            if (!byCloud.success && isCloudFailure(byCloud.failure)) throw byCloud.failure;
                            return byCloud;
                        }, async () => {
                            if (task.sessionId !== agentSessionIdRef.current || task.noteId !== localNoteIdRef.current) throw stoppedError();
                            const byPhone = await runAgent(true, AGENT_TASK_TIMEOUT_MS);
                            if (!byPhone.hasInstruction && !byPhone.onPhone && byPhone.titleAction !== 'set') throw new Error('Not understood on the device');
                            return byPhone;
                        }, { announceLimit: false }).catch((error) => byCloud ?? {
                            originalText: normalizedTaskText, hasInstruction: false, success: false, error: getErrorMessage(error, 'Agent processing failed'),
                        });
                    } else {
                        agentResult = await runAgent(task.agentRoute === 'device', AGENT_TASK_TIMEOUT_MS);
                    }

                    // Check session again after async op
                    if (task.sessionId !== agentSessionIdRef.current || task.noteId !== localNoteIdRef.current) {
                        console.log(`[NoteEditScreen] Task finished but session stale, discarding result for batch`);
                        // Resolved before the loop: the callback parameter shadows `t`.
                        const savedRecordingStatus = t('edit.agent.savedRecording');
                        validBatch.forEach(t => {
                            if (t.recordingId) {
                                pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                setRecordingOutcomeStatus(t.recordingId, savedRecordingStatus);
                            }
                        });
                        // We still shift below
                    } else if (agentResult.success) {
                        // Refresh profile to update balance in UI after deduction
                        refreshProfile?.().catch(() => {});

                        // SUCCESS HANDLER
                        if (normalizedTaskText) {
                            setRequestHistory(prev => {
                                const newHistory = [...prev, normalizedTaskText];
                                return newHistory.slice(-AGENT_HISTORY_LIMIT);
                            });
                        }

                        const originalText = (agentResult.originalText || normalizedTaskText || '').trim();
                        // Model-authored titles land in a plain TextInput and a chip.
                        const explicitTitle = sanitizeDisplayLabel(agentResult.titleValue || '');
                        const pendingContext = resolvePendingInsertionContext(taskVariantId, representativeRecordingId);
                        const commandBaseContent = pendingContext.contentWithoutPending;
                        const hasPendingDraft = validBatch.some(t => t.recordingId && pendingContext.pending);
                        const shouldPreserveDictationInOriginal =
                            taskVariantId === 'original' &&
                            hasPendingDraft &&
                            !hasMeaningfulRichContent(commandBaseContent);
                        const originalContentAfterCommand = shouldPreserveDictationInOriginal
                            ? pendingContext.dictationContent
                            : commandBaseContent;
                        const processedText = typeof agentResult.processedText === 'string'
                            ? stripTrailingLineSpaces(agentResult.processedText).trim()
                            : '';
                        // The original note is never written by the agent: instructions
                        // targeting it produce a separate improvement variant instead.
                        // See the hasApplicableInstruction branch below.
                        const hasProcessedPayload =
                            typeof agentResult.processedText === 'string' &&
                            (agentResult.mode === 'edit_content' || processedText.length > 0);
                        // A list made on the phone is already in the note: the agent's own
                        // list of the same words would only repeat it.
                        const batchHasLocalList = validBatch.some(item => !!item.localList);
                        const hasApplicableInstruction =
                            !batchHasLocalList &&
                            agentResult.hasInstruction &&
                            hasProcessedPayload &&
                            !areTextsEquivalent(processedText, originalText);
                        const checklistMentionFallback = !batchHasLocalList && transcriptDirectlyMentionsChecklistItem(
                            commandBaseContent,
                            originalText || normalizedTaskText
                        );


                        if (agentResult.titleAction === 'set' && explicitTitle && localNoteIdRef.current) {
                            clearTranscribedInsertionExpectation();
                            if (hasPendingDraft) {
                                validBatch.forEach(t => {
                                    if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                });
                                replaceCurrentHistoryState(
                                    taskVariantId,
                                    resolveImprovementVariantTitle(taskVariantId),
                                    commandBaseContent
                                );
                            }
                            await setVariantContentWithOptions(taskVariantId, commandBaseContent, {
                                persist: true,
                                updateHistory: false,
                            });
                            const titleBeforeVoiceEdit = noteTitleRef.current;
                            let voiceRenameApplied = false;
                            try {
                                // The note keeps one title across its versions, so "rename the
                                // note" renames the note whichever version the command came from.
                                // A version's own title is never shown and is left alone.
                                if (noteTitleSaveTimerRef.current) {
                                    clearTimeout(noteTitleSaveTimerRef.current);
                                    noteTitleSaveTimerRef.current = null;
                                }
                                noteTitleSavedByScreenRef.current = explicitTitle.trim();
                                await updateNote(localNoteIdRef.current, { title: explicitTitle });
                                setNoteTitle(explicitTitle);
                                noteTitleRef.current = explicitTitle;
                                lastSavedTitle.current = explicitTitle;
                                titleLockRef.current = true;
                                if (taskVariantId === 'original' || activeVariantIdRef.current === 'original') {
                                    setTitle(explicitTitle);
                                    currentTitleRef.current = explicitTitle;
                                }
                                if (taskVariantId === 'original') {
                                    updateHistoryImmediate(explicitTitle, commandBaseContent, taskVariantId);
                                }
                                voiceRenameApplied = true;
                            } catch (titleError) {
                                console.error('[NoteEditScreen] Failed to apply explicit agent title', titleError);
                            }
                            const titleStatus = t('edit.agent.updatedTitle');
                            allRecordingIds.forEach(id => {
                                setRecordingOutcomeStatus(id, titleStatus);
                                showVoiceResultStatus(titleStatus, id);
                            });
                            if (voiceRenameApplied && titleBeforeVoiceEdit !== explicitTitle) {
                                const renamedNoteId = localNoteIdRef.current;
                                showVoiceEditSummary(
                                    t('edit.voiceEdit.renamed', 'Note renamed to “{{title}}”', { title: explicitTitle }),
                                    async () => {
                                        // Renamed again since (by hand or by voice): leave it.
                                        if (!renamedNoteId || localNoteIdRef.current !== renamedNoteId || noteTitleRef.current !== explicitTitle) return;
                                        noteTitleSavedByScreenRef.current = titleBeforeVoiceEdit.trim();
                                        await updateNote(renamedNoteId, { title: titleBeforeVoiceEdit });
                                        setNoteTitle(titleBeforeVoiceEdit);
                                        noteTitleRef.current = titleBeforeVoiceEdit;
                                        lastSavedTitle.current = titleBeforeVoiceEdit;
                                        if (activeVariantIdRef.current === 'original') {
                                            setTitle(titleBeforeVoiceEdit);
                                            currentTitleRef.current = titleBeforeVoiceEdit;
                                        }
                                    },
                                );
                            }
                            // Explicit title command should not mutate note content.
                            continue;
                        }

                        const agentTitle = sanitizeDisplayLabel(agentResult.suggestedTitle || '');
                        // Without a model title an account's note stays untitled and the list
                        // shows its text: the first words cut mid-sentence made odd titles.
                        const modelTitle = titleMatchesContextScript(
                            agentTitle,
                            `${contextContent || ''}\n${normalizedTaskText || ''}`
                        ) ? agentTitle : '';
                        // The phone's model may answer without a title: the dictated
                        // words name the note instead (no cloud LLM).
                        const suggestedTitle = titleBesideText(modelTitle || (
                            task.agentRoute === 'device' && !looksLikeVoiceCommand(originalText) && !isDeviceAgentCandidate(originalText)
                                ? sanitizeDisplayLabel(deriveTitleFromTranscript(originalText))
                                : ''
                        ), originalText);
                        const hasStableTitle =
                            !!currentTitleRef.current.trim() ||
                            !!lastSavedTitle.current.trim() ||
                            !!(existingNote?.title || '').trim();

                        // An untitled note also gets the title when the agent only reshapes the
                        // same words (format, list): otherwise the list card shows the version's
                        // title while the note header stays a placeholder.
                        const keepsNoteMeaning =
                            agentResult.mode === 'format' || agentResult.mode === 'todo' || agentResult.mode === 'list';
                        if (
                            taskVariantId === 'original' &&
                            (!hasApplicableInstruction || keepsNoteMeaning || !!agentResult.onPhone) &&
                            !titleLockRef.current &&
                            !hasStableTitle &&
                            suggestedTitle &&
                            localNoteIdRef.current
                        ) {
                            try {
                                await updateNote(localNoteIdRef.current, { title: suggestedTitle });
                                setTitle(suggestedTitle);
                                currentTitleRef.current = suggestedTitle;
                                lastSavedTitle.current = suggestedTitle;
                                titleLockRef.current = true;
                            } catch (titleError) {
                                console.error('[NoteEditScreen] Failed to auto-apply agent title', titleError);
                            }
                        }

                        // Understood on the phone: done in place with the code the rules use, the
                        // toolbar's undo takes it back. False when it no longer applies.
                        const carryOutOnPhone = async (): Promise<boolean> => {
                            const asked = agentResult.onPhone;
                            if (!asked || batchHasLocalList) return false;
                            const lines = 'reminder' in asked ? `- [ ] ${reminderLine(asked.reminder)}` : processedText;
                            let before = '';
                            let after = '';
                            await setVariantContentWithOptions(taskVariantId, (committed) => {
                                before = committed;
                                if ('phrase' in asked) {
                                    after = applyInstantChange(committed, asked.phrase) ?? committed;
                                } else {
                                    // A note started by voice already holds the request's words: the
                                    // result stands in their place.
                                    const onlyTheWords = shouldSkipDictationApply
                                        && areTextsEquivalent(richContentToPlainText(committed), originalText || normalizedTaskText);
                                    after = lines ? buildInsertedTextForVariant(taskVariantId, onlyTheWords ? '' : committed, lines) : committed;
                                }
                                return after;
                            }, { persist: true, updateHistory: true });
                            if (after === before) return false;
                            clearTranscribedInsertionExpectation();
                            allRecordingIds.forEach(id => pendingVoiceInsertionsRef.current.delete(id));
                            if (task.recordingId) pendingVoiceInsertionsRef.current.delete(task.recordingId);
                            dictationFinalized = true;
                            shouldFallbackToDictationOnError = false;
                            const status = 'phrase' in asked
                                ? t('edit.agent.updatedChecklist')
                                : 'reminder' in asked || agentResult.mode === 'todo' || agentResult.mode === 'list'
                                    ? t('edit.voiceEdit.listMade', 'List made')
                                    : t('edit.agent.updatedNote');
                            allRecordingIds.forEach(id => {
                                setRecordingOutcomeStatus(id, status);
                                showVoiceResultStatus(status, id);
                            });
                            showVoiceEditSummary(status, () => undoVoiceContentEdit(taskVariantId, after, before));
                            if ('reminder' in asked && asked.reminder.date && localNoteIdRef.current) {
                                spokenReminderRef.current?.(asked.reminder, localNoteIdRef.current);
                            }
                            return true;
                        };
                        if (await carryOutOnPhone()) {
                            // Done.
                        } else if (hasApplicableInstruction) {
                            // The server decides append-vs-replace; guessing it from content
                            // length used to silently wipe short notes when a list was dictated.
                            const contentAction = agentResult.contentAction
                                ?? (agentResult.mode === 'edit_content' ? 'replace' : 'append');

                            let newText: string | null = null;
                            if (contentAction === 'replace') {
                                newText = processedText;
                            } else if (contentAction === 'none') {
                                newText = commandBaseContent;
                            } else {
                                const isListResult = agentResult.mode === 'todo' || agentResult.mode === 'list';
                                const duplicatesExistingStructuredBlock =
                                    isListResult &&
                                    contentAlreadyContainsStructuredListBlock(commandBaseContent, processedText);
                                // A note created by voice already holds the raw dictation. When
                                // that dictation is the whole note and the agent turns it into a
                                // list or formats it, the result replaces it instead of repeating
                                // it underneath.
                                const noteIsOnlyThisDictation =
                                    (isListResult || agentResult.mode === 'format') &&
                                    !!originalText &&
                                    areTextsEquivalent(richContentToPlainText(commandBaseContent), originalText);
                                newText = duplicatesExistingStructuredBlock
                                    ? commandBaseContent
                                    : noteIsOnlyThisDictation
                                        ? processedText
                                        : appendSnippetToContent(commandBaseContent, processedText);
                            }

                            if (newText !== null && !areTextsEquivalent(newText, commandBaseContent)) {
                                // Destructive results must be confirmed before anything is written.
                                // On the original nothing is destroyed: the result becomes a
                                // separate version (below), so there is nothing to confirm.
                                if (agentResult.needsConfirmation && taskVariantId !== 'original') {
                                    const approved = await confirmAgentChange(
                                        agentResult.confirmationKind,
                                        agentResult.confirmationMessage,
                                        removedChecklistItems(commandBaseContent, newText),
                                    );
                                    if (!approved) {
                                        clearTranscribedInsertionExpectation();
                                        if (hasPendingDraft) {
                                            validBatch.forEach(t => {
                                                if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                            });
                                        }
                                        await setVariantContentWithOptions(taskVariantId, commandBaseContent, {
                                            persist: true,
                                            updateHistory: false,
                                        });
                                        dictationFinalized = true;
                                        shouldFallbackToDictationOnError = false;
                                        const cancelledStatus = t('edit.agent.cancelled');
                                        allRecordingIds.forEach(id => {
                                            setRecordingOutcomeStatus(id, cancelledStatus);
                                            showVoiceResultStatus(cancelledStatus, id);
                                        });
                                        continue;
                                    }
                                }

                                clearTranscribedInsertionExpectation();
                                // Ticking items is not a rewrite: "купил молоко, и хлеб тоже"
                                // ticks them where they are, the Original included.
                                const tickedInPlace = taskVariantId === 'original'
                                    ? applyAgentTicksInPlace(commandBaseContent, newText)
                                    : null;
                                if (tickedInPlace) {
                                    if (hasPendingDraft) {
                                        validBatch.forEach(t => {
                                            if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                        });
                                        replaceCurrentHistoryState(
                                            taskVariantId,
                                            resolveImprovementVariantTitle(taskVariantId),
                                            commandBaseContent
                                        );
                                    }
                                    await setVariantContentWithOptions(taskVariantId, tickedInPlace, {
                                        persist: true,
                                        updateHistory: true,
                                    });
                                    dictationFinalized = true;
                                    shouldFallbackToDictationOnError = false;
                                    const tickStatus = t('edit.agent.updatedChecklist');
                                    allRecordingIds.forEach(id => {
                                        setRecordingOutcomeStatus(id, tickStatus);
                                        showVoiceResultStatus(tickStatus, id);
                                    });
                                    const contentBeforeTick = commandBaseContent;
                                    showVoiceEditSummary(
                                        t('edit.voiceEdit.checkedIn', 'Checked off · “{{version}}”', { version: t('edit.original', 'Original') }),
                                        () => undoVoiceContentEdit('original', tickedInPlace, contentBeforeTick),
                                    );
                                // Original note must never be overwritten by agent instructions:
                                // a destructive result becomes a separate improvement instead.
                                } else if (taskVariantId === 'original') {
                                    if (hasPendingDraft) {
                                        validBatch.forEach(t => {
                                            if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                        });
                                        replaceCurrentHistoryState(
                                            taskVariantId,
                                            resolveImprovementVariantTitle(taskVariantId),
                                            originalContentAfterCommand
                                        );
                                    }

                                    // Command phrase should not stay in original content.
                                    await setVariantContentWithOptions(taskVariantId, originalContentAfterCommand, {
                                        persist: true,
                                        updateHistory: false,
                                    });
                                    dictationFinalized = true;
                                    shouldFallbackToDictationOnError = false;

                                    const targetNoteId = localNoteIdRef.current;
                                    if (!targetNoteId) {
                                        throw new Error('Failed to resolve note ID for agent improvement');
                                    }

                                    const generatedLabel = buildAgentImprovementLabel(
                                        suggestedTitle,
                                        currentTitleRef.current || title || (existingNote?.title || ''),
                                    );
                                    const agentOptionId = agentOptionIdForMode(agentResult.mode);
                                    // A checklist, list or formatting has its step name; any other
                                    // edit is named after what was asked ("Remove the eggs"), not
                                    // "AI agent 2". Kept like a name the user gave it.
                                    const spokenName = agentOptionId === 'agent'
                                        ? voiceEditVersionName(originalText || normalizedTaskText)
                                        : '';
                                    const improvementTitle = spokenName
                                        ? markUserVariantName(spokenName)
                                        : generatedLabel || (existingNote?.title || '');
                                    const improvement = await createImprovement(targetNoteId, {
                                        content: newText,
                                        title: improvementTitle,
                                        label: englishStepName({ id: agentOptionId }),
                                        optionId: agentOptionId,
                                    });
                                    derivedVariantBySourceRef.current[task.targetVariantId || 'original'] = improvement.id;
                                    rememberVersionSource(improvement.id, task.targetVariantId || 'original');

                                    improvementDraftsRef.current[improvement.id] = newText;
                                    improvementSavedRef.current[improvement.id] = newText;
                                    improvementTitleDraftsRef.current[improvement.id] = improvementTitle;
                                    improvementTitleSavedRef.current[improvement.id] = improvementTitle;
                                    variantHistories.current[improvement.id] = {
                                        history: [{ title: improvementTitle, content: newText }],
                                        index: 0,
                                    };
                                    expectHistoryEcho(improvement.id);
                                    loadedWithTextRef.current.add(improvement.id);

                                    // Optionally keep user on Original even when instruction produced an improvement.
                                    const shouldStayOnOriginal = !!task.preserveOriginalOnInstruction;
                                    if (activeVariantIdRef.current === 'original' && !shouldStayOnOriginal) {
                                        setActiveVariantId(improvement.id);
                                        activeVariantIdRef.current = improvement.id;
                                        optimisticActiveVariant.current = improvement.id;
                                        setTitle(improvementTitle);
                                        currentTitleRef.current = improvementTitle;
                                        setContent(newText);
                                        currentContentRef.current = newText;
                                        await setActiveVariant(targetNoteId, improvement.id);
                                    }

                                    const status = t(buildAgentStatusKey(agentResult.mode, 'created'));
                                    allRecordingIds.forEach(id => {
                                        setRecordingOutcomeStatus(id, status);
                                        showVoiceResultStatus(status, id);
                                    });
                                    const createdVersionId = improvement.id;
                                    const madeList = agentResult.mode === 'todo' || agentResult.mode === 'list';
                                    // Named as its chip will be, so the summary points at what is on screen.
                                    const createdVersionName = buildVariantDisplayLabels(
                                        [improvement], t, voiceEditToolsRef.current.aiOptionsById,
                                        () => t('edit.improvement', 'Improvement'),
                                    )[createdVersionId] || t('edit.improvement', 'Improvement');
                                    showVoiceEditSummary(
                                        madeList
                                            ? t('edit.voiceEdit.listInNewVersion', 'Checklist ready · “{{version}}”', { version: createdVersionName })
                                            : t('edit.voiceEdit.changedInNewVersion', 'Done · “{{version}}”', { version: createdVersionName }),
                                        // Removing the new version is itself undoable for a few seconds.
                                        async () => { await voiceEditToolsRef.current.requestDeleteVariant(createdVersionId); },
                                    );
                                } else {
                                    if (hasPendingDraft) {
                                        validBatch.forEach(t => {
                                            if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                        });
                                        replaceCurrentHistoryState(
                                            taskVariantId,
                                            resolveImprovementVariantTitle(taskVariantId),
                                            commandBaseContent
                                        );
                                    }
                                    // A name the user gave the version is kept; the model's
                                    // suggestion only replaces a title it made itself.
                                    const storedVariantTitle = improvementTitleDraftsRef.current[taskVariantId]
                                        ?? notesRef.current.find((n) => n.id === localNoteIdRef.current)?.improvements?.find((imp) => imp.id === taskVariantId)?.title
                                        ?? '';
                                    const currentVariantTitle = userVariantName(storedVariantTitle)
                                        ? storedVariantTitle
                                        : resolveImprovementVariantTitle(taskVariantId);
                                    const nextVariantTitle = variantTitleAfterAction(currentVariantTitle, suggestedTitle);
                                    if (localNoteIdRef.current && nextVariantTitle && nextVariantTitle !== currentVariantTitle) {
                                        try {
                                            await updateImprovement(localNoteIdRef.current, taskVariantId, {
                                                title: nextVariantTitle,
                                            });
                                            improvementTitleDraftsRef.current[taskVariantId] = nextVariantTitle;
                                            improvementTitleSavedRef.current[taskVariantId] = nextVariantTitle;
                                            if (activeVariantIdRef.current === taskVariantId) {
                                                setTitle(nextVariantTitle);
                                                currentTitleRef.current = nextVariantTitle;
                                            }
                                        } catch (titleError) {
                                            // The old name stays; the AI's text below still goes in.
                                            console.error('[NoteEditScreen] Failed to rename the edited version', titleError);
                                        }
                                    }
                                    await setVariantContentWithOptions(taskVariantId, newText, {
                                        persist: true,
                                        updateHistory: true,
                                    });
                                    const status = t(buildAgentStatusKey(agentResult.mode, 'updated'));
                                    allRecordingIds.forEach(id => {
                                        setRecordingOutcomeStatus(id, status);
                                        showVoiceResultStatus(status, id);
                                    });
                                    const editedVersionName = voiceEditToolsRef.current.variantDisplayLabels[taskVariantId]
                                        || t('edit.improvement', 'Improvement');
                                    const contentBeforeVoiceEdit = commandBaseContent;
                                    const contentWrittenByVoice = newText;
                                    const editedVariantId = taskVariantId;
                                    showVoiceEditSummary(
                                        agentResult.mode === 'todo' || agentResult.mode === 'list'
                                            ? t('edit.voiceEdit.listUpdatedIn', 'List updated · “{{version}}”', { version: editedVersionName })
                                            : t('edit.voiceEdit.changedIn', 'Changed · “{{version}}”', { version: editedVersionName }),
                                        () => undoVoiceContentEdit(editedVariantId, contentWrittenByVoice, contentBeforeVoiceEdit),
                                    );
                                }
                            } else {
                                // Command was recognized but resulted in no effective content diff.
                                // Keep command out of the note and only clear pending marker.
                                clearTranscribedInsertionExpectation();
                                const contentAfterCommand = originalContentAfterCommand;
                                if (hasPendingDraft) {
                                    validBatch.forEach(t => {
                                        if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                    });
                                    replaceCurrentHistoryState(
                                        taskVariantId,
                                        resolveImprovementVariantTitle(taskVariantId),
                                        contentAfterCommand
                                    );
                                }
                                await setVariantContentWithOptions(taskVariantId, contentAfterCommand, {
                                    persist: true,
                                    updateHistory: false,
                                });
                                dictationFinalized = true;
                                const noChangeStatus = t('edit.agent.updatedNote');
                                allRecordingIds.forEach(id => {
                                    setRecordingOutcomeStatus(id, noChangeStatus);
                                    showVoiceResultStatus(noChangeStatus, id);
                                });
                            }
                        } else {
                            const localChecklistFallbackText = checklistMentionFallback
                                ? resolveDirectChecklistCheckFallback(
                                    commandBaseContent,
                                    originalText || normalizedTaskText
                                )
                                : null;
                            if (localChecklistFallbackText && !areTextsEquivalent(localChecklistFallbackText, commandBaseContent)) {
                                clearTranscribedInsertionExpectation();
                                if (hasPendingDraft) {
                                    validBatch.forEach(t => {
                                        if (t.recordingId) pendingVoiceInsertionsRef.current.delete(t.recordingId);
                                    });
                                    replaceCurrentHistoryState(
                                        taskVariantId,
                                        resolveImprovementVariantTitle(taskVariantId),
                                        commandBaseContent
                                    );
                                }
                                await setVariantContentWithOptions(taskVariantId, localChecklistFallbackText, {
                                    persist: true,
                                    updateHistory: true,
                                });
                                dictationFinalized = true;
                                shouldFallbackToDictationOnError = false;
                                const checklistStatus = t('edit.agent.updatedChecklist');
                                allRecordingIds.forEach(id => {
                                    setRecordingOutcomeStatus(id, checklistStatus);
                                    showVoiceResultStatus(checklistStatus, id);
                                });
                                {
                                    const checkedVariantId = taskVariantId;
                                    const checkedVersionName = checkedVariantId === 'original'
                                        ? t('edit.original', 'Original')
                                        : voiceEditToolsRef.current.variantDisplayLabels[checkedVariantId] || t('edit.improvement', 'Improvement');
                                    const contentBeforeCheck = commandBaseContent;
                                    const contentAfterCheck = localChecklistFallbackText;
                                    showVoiceEditSummary(
                                        t('edit.voiceEdit.checkedIn', 'Checked off · “{{version}}”', { version: checkedVersionName }),
                                        () => undoVoiceContentEdit(checkedVariantId, contentAfterCheck, contentBeforeCheck),
                                    );
                                }
                            } else {
                                // The cloud's finer clean-up of plain dictation (server-checked to
                                // keep the speaker's words). One recording at a time, so it
                                // stands for exactly the text it replaces.
                                const cloudCleanText = !batchHasLocalList && validBatch.length === 1 && getDictationCleanupEnabledCached()
                                    ? (agentResult.cleanText || '').trim()
                                    : '';
                                if (cloudCleanText && !areTextsEquivalent(cloudCleanText, normalizedTaskText)) {
                                    if (shouldSkipDictationApply) {
                                        // Already in the note (a note started by voice): swapped
                                        // only while the note is still just these words.
                                        await setVariantContentWithOptions(taskVariantId, (committed) => (
                                            areTextsEquivalent(richContentToPlainText(committed), normalizedTaskText)
                                                ? buildInsertedTextForVariant(taskVariantId, '', cloudCleanText)
                                                : committed
                                        ), { persist: true, updateHistory: true });
                                        dictationFinalized = true;
                                    } else {
                                        allRecordingIds.forEach(id => pendingVoiceInsertionsRef.current.delete(id));
                                        if (task.recordingId) pendingVoiceInsertionsRef.current.delete(task.recordingId);
                                        await finalizeAsDictation(cloudCleanText);
                                    }
                                } else {
                                    await finalizeAsDictation(originalText || normalizedTaskText);
                                }
                            }
                        }

                        // Topic tags from the same agent call, written once: a note that
                        // has no tags yet gets a line of them at the end of its text,
                        // where the user can delete any. A note with tags is the user's to tag.
                        const suggestedTags = agentResult.tags || [];
                        if (
                            suggestedTags.length > 0 &&
                            !agentResult.needsConfirmation &&
                            !existingNote?.is_protected &&
                            localNoteIdRef.current &&
                            task.sessionId === agentSessionIdRef.current &&
                            task.noteId === localNoteIdRef.current
                        ) {
                            const typing = activeVariantIdRef.current === 'original' && visualEditorFocusedRef.current;
                            if (!typing && activeVariantIdRef.current === 'original') {
                                // The editor's latest text first: the write below must not
                                // replace keystrokes it has not reported yet.
                                await flushVisualEditorContent();
                            }
                            const originalContent = resolveVariantContent('original');
                            const latestImprovements = notesRef.current.find((n) => n.id === localNoteIdRef.current)?.improvements ?? noteImprovements;
                            const noteText = [
                                currentTitleRef.current,
                                richContentToPlainText(originalContent),
                                ...latestImprovements.map((imp) => richContentToPlainText(improvementDraftsRef.current[imp.id] ?? imp.content ?? '')),
                            ].join('\n');
                            if (extractTags(noteText).length === 0) {
                                if (typing) {
                                    // Written when the note is left, not under the caret.
                                    pendingAutoTagsRef.current = suggestedTags;
                                } else if (
                                    originalDictatedText &&
                                    !richContentToPlainText(originalContent).includes(originalDictatedText)
                                ) {
                                    // The base is not the text the transcription just
                                    // committed: a tag line written over it would drop
                                    // the fresh transcript. Left to the note-leave
                                    // writer, like tags dictated over.
                                    pendingAutoTagsRef.current = suggestedTags;
                                } else {
                                    try {
                                        // Composed inside the write from the committed
                                        // text: the base above was read before the
                                        // writes still ahead in the queue ran.
                                        await setVariantContentWithOptions(
                                            'original',
                                            (committedText) => withTagLine(committedText, suggestedTags),
                                            {
                                                persist: true,
                                                updateHistory: true,
                                            },
                                        );
                                    } catch (tagError) {
                                        console.warn('[NoteEditScreen] Could not add suggested tags', tagError);
                                    }
                                }
                            }
                        }
                    } else {
                        // LOGIC FAIL (e.g. backend error). A used-up allowance is expected:
                        // the limit sheet explains it, so it is not logged as an error.
                        const hitLimit = !!agentResult.limitReason
                            || (agentResult.error || '').toLowerCase().includes('usage limit');
                        if (hitLimit) {
                            console.log('[NoteEditScreen] Agent skipped: usage limit');
                        } else {
                            console.warn('[NoteEditScreen] Agent processing returned fail:', agentResult.error);
                        }
                        if (!(await keepWordsOfRequest(hitLimit))) {
                            await finalizeAsDictation(normalizedTaskText);
                            showPrettyQuotaNotification(
                                agentResult.error,
                                getErrorMessage(agentResult.error, 'Agent processing failed')
                            );
                        }
                    }
                } catch (error) {
                    console.warn('[NoteEditScreen] Agent flow exception:', getErrorMessage(error, 'unknown'));
                    const hitLimit = getErrorMessage(error, '').toLowerCase().includes('usage limit');
                    if (!(shouldFallbackToDictationOnError && await keepWordsOfRequest(hitLimit))) {
                        if (shouldFallbackToDictationOnError) {
                            await finalizeAsDictation(normalizedTaskText);
                        }
                        showPrettyQuotaNotification(
                            error,
                            getErrorMessage(error, 'An error occurred during agent processing')
                        );
                    }
                } finally {
                    activeAgentTasksRef.current = [];
                    // ALWAYS move to next task - handled by batch shift earlier
                    refreshTrackedQueueLength();
                }
            }
        } catch (outerError) {
            console.error('[NoteEditScreen] Critical queue process error:', outerError);
        } finally {
            activeAgentTasksRef.current = [];
            isProcessingQueue.current = false;
            setTrackedIsAIProcessing(false);
            refreshTrackedQueueLength();
        }
    };

    const cancelAgentTask = useCallback(async (taskId: string) => {
        const isActiveTask = activeAgentTasksRef.current.some(t => t.id === taskId);
        const queuedIndex = agentQueue.current.findIndex(t => t.id === taskId);

        if (!isActiveTask && queuedIndex === -1) {
            return; // Task not found
        }

        let taskToCancel: AgentQueueTask;

        if (isActiveTask) {
            taskToCancel = activeAgentTasksRef.current.find(t => t.id === taskId)!;

            // Remove the cancelled task from the batch
            const remainingActiveTasks = activeAgentTasksRef.current.filter(t => t.id !== taskId);

            // Re-queue the remaining items to let them process after we interrupt the active session
            const remainingQueueTasks = [...agentQueue.current];

            // Invalidate current in-flight session and clear queue immediately.
            agentSessionIdRef.current += 1;
            setRequestHistory([]);
            requestHistoryRef.current = [];
            agentQueue.current = [];
            activeAgentTasksRef.current = [];
            refreshTrackedQueueLength();
            setTrackedIsAIProcessing(false);

            // Push the remaining tasks back into the queue so they aren't lost
            if (remainingActiveTasks.length > 0 || remainingQueueTasks.length > 0) {
                // Wait a tiny bit for React state to settle before restarting the queue
                setTimeout(() => {
                    agentQueue.current = [...remainingActiveTasks, ...remainingQueueTasks];
                    refreshTrackedQueueLength();
                    processAgentQueue();
                }, 100);
            }
        } else {
            // Task is just sitting in the queue, hasn't started yet. 
            // Just splice it out.
            const removed = agentQueue.current.splice(queuedIndex, 1);
            taskToCancel = removed[0];
            refreshTrackedQueueLength();
        }

        // Apply dictation for the cancelled task
        const normalizedTaskText = taskToCancel.transcribedText?.trim() || '';
        if (normalizedTaskText && (!taskToCancel.noteId || taskToCancel.noteId === localNoteIdRef.current)) {
            const taskVariantId = resolveTaskTargetVariantId(taskToCancel);
            const pendingContext = resolvePendingInsertionContext(taskVariantId, taskToCancel.recordingId);
            const shouldSkipDictationApply = !!taskToCancel.dictationAlreadyApplied && !pendingContext.pending;

            if (!shouldSkipDictationApply) {
                try {
                    const inserted = await finalizePendingInsertionAsDictation(
                        taskVariantId,
                        taskToCancel.recordingId,
                        normalizedTaskText
                    );
                    if (inserted) {
                        const status = taskVariantId === 'original' ? 'Added to Original' : 'Added to Improved';
                        setRecordingOutcomeStatus(taskToCancel.recordingId, status);
                        showVoiceResultStatus(status, taskToCancel.recordingId);
                    }
                } catch (error) {
                    console.error('[NoteEditScreen] Failed to finalize dictation after individual task cancel', error);
                }
            }
        }
    }, [
        finalizePendingInsertionAsDictation,
        processAgentQueue,
        refreshTrackedQueueLength,
        resolveTaskTargetVariantId,
        resolvePendingInsertionContext,
        setRecordingOutcomeStatus,
        setTrackedIsAIProcessing,
        showVoiceResultStatus,
    ]);

    // No agent switch: our server for accounts online, otherwise the model on the
    // phone when it is there; without either, recordings are plain dictation.
    const resolveAgentRoute = useCallback(
        (): Promise<VoiceAgentRoute> => resolveVoiceAgentRoute({
            signedIn: isAuthenticated && !isGuest,
            protectedNote: isProtectedRef.current,
        }),
        [isAuthenticated, isGuest],
    );

    useFocusEffect(
        useCallback(() => {
            let active = true;
            void (async () => {
                const provider = await getEffectiveAIProvider();
                if (active) setCurrentAIProvider(provider);
            })();
            return () => {
                active = false;
            };
        }, []),
    );

    const executeAgentFlow = async (
        transcribedText: string,
        options?: {
            isBackground?: boolean;
            targetVariantId?: string;
            recordingId?: string;
            micMode?: MicInputMode;
            agentContextContent?: string;
            preserveOriginalOnInstruction?: boolean;
            dictationAlreadyApplied?: boolean;
            agentRoute?: VoiceAgentRoute;
            localList?: boolean;
            saidAt?: Date;
        }
    ) => {
        let agentRoute = options?.agentRoute !== undefined ? options.agentRoute : await resolveAgentRoute();
        // The phone model only looks at short phrases: long dictation is never a request.
        let shouldUseAgentMode = agentRoute === 'cloud'
            || (agentRoute === 'device' && isDeviceAgentCandidate(transcribedText));
        const targetVariantId = options?.targetVariantId ?? activeVariantIdRef.current;
        const normalizedText = transcribedText.trim();

        if (!normalizedText) {
            return;
        }

        // The AI allowance is known to be used up this session: asking again would
        // only fail and pop the limit sheet after every recording. The phone's model
        // carries a request out when it is there; otherwise the words go in as text
        // (one quiet notice per session, always for a request).
        if (agentRoute === 'cloud' && isAiLimitKnown()) {
            if (!options?.localList
                && await phoneCanCarryOut(normalizedText, options?.agentContextContent ?? resolveVariantContent(targetVariantId))) {
                agentRoute = 'device';
            } else {
                if (options?.dictationAlreadyApplied) return;
                shouldUseAgentMode = false;
                if (looksLikeVoiceCommand(normalizedText) || takeAiLimitNotice()) {
                    showAgentNotice({
                        kind: 'limit',
                        message: t('edit.agent.limitNotice', 'AI limit reached · added as text'),
                    });
                }
            }
        }

        if (!shouldUseAgentMode) {
            const inserted = await finalizePendingInsertionAsDictation(
                targetVariantId,
                options?.recordingId,
                normalizedText
            );
            if (inserted) {
                const status = targetVariantId === 'original' ? 'Added to Original' : 'Added to Improved';
                setRecordingOutcomeStatus(options?.recordingId, status);
                showVoiceResultStatus(status, options?.recordingId);
            }
            return;
        }

        const hasPendingAgentWork =
            isProcessingQueue.current ||
            activeAgentTasksRef.current.length > 0 ||
            agentQueue.current.length > 0;
        if (!hasPendingAgentWork) {
            derivedVariantBySourceRef.current = {};
        }

        const taskId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const newTask: AgentQueueTask = {
            id: taskId,
            transcribedText: normalizedText,
            sessionId: agentSessionIdRef.current,
            noteId: localNoteIdRef.current,
            targetVariantId,
            agentContextContent: options?.agentContextContent,
            followLatestDerivedVariant: hasPendingAgentWork,
            micMode: options?.micMode ?? 'agent',
            recordingId: options?.recordingId,
            recordingIds: options?.recordingId ? [options?.recordingId] : undefined,
            isBackground: options?.isBackground ?? false,
            preserveOriginalOnInstruction: options?.preserveOriginalOnInstruction ?? false,
            dictationAlreadyApplied: options?.dictationAlreadyApplied ?? false,
            agentRoute,
            localList: options?.localList ?? false,
            saidAt: options?.saidAt,
        };
        agentQueue.current.push(newTask);
        console.log(`[NoteEditScreen] Enqueued agent task ${taskId} (queue=${getPendingTaskCount(agentQueue.current)})`);

        refreshTrackedQueueLength();
        void processAgentQueue();
    };


    /** Meeting: each segment is transcribed on its own, then the texts are joined. */
    const transcribeMeetingSegments = async (
        segments: string[], onDeviceOnly: boolean, recordingId: string, encrypted: boolean = false,
    ): Promise<MeetingTranscriptionResult> => {
        try {
            // Cloud parts go up three at a time; the phone's single speech model takes them in turn.
            const onDevice = onDeviceOnly || await getOnDeviceTranscription() || await isOnDeviceTranscriptionActive();
            // Parts an earlier attempt transcribed are not sent (or billed) again.
            const known = (await getMeetingPartial(recordingId).catch(() => null))?.parts;
            return await transcribeMeetingParts(segments, recordingId, encrypted, {
                concurrency: onDevice ? 1 : MEETING_CLOUD_CONCURRENCY,
                known,
                onPartDone: (index, part) => saveMeetingPart(recordingId, segments.length, index, part),
                exists: async (uri) => (await FileSystem.getInfoAsync(uri)).exists,
                decrypt: (uri, prefix) => AudioService.readAudioFile(uri, prefix),
                remove: (uri) => FileSystem.deleteAsync(uri, { idempotent: true }),
                transcribe: (uri, key) => transcribeAudio(uri, undefined, { onDeviceOnly, idempotencyKey: key, onMode: (mode) => setTranscribingOnDevice(mode === 'device') }),
                onPart: (part, total) => setActiveImprovementTask({
                    id: 'meeting-transcribe',
                    text: t('meeting.transcribing', 'Transcribing the meeting: part {{part}} of {{total}}', { part, total }),
                    isTranscribing: true,
                }),
            });
        } finally {
            setActiveImprovementTask(null);
        }
    };

    // Kept in a ref so the recording flow, started from an older render, uses
    // the current note state when it writes the summary version.
    // Written only from the complete meeting: notes from a text with holes would
    // be wrong, and a second set once the rest came would be a duplicate version.
    const runMeetingSummaryRef = useRef<(transcript: string, allowPrompt?: boolean) => Promise<void>>(async () => undefined);
    runMeetingSummaryRef.current = async (transcript: string, allowPrompt = true) => {
        const option = aiOptions.find((item) => item.id === 'meeting')
            || DEFAULT_IMPROVEMENT_OPTIONS.find((item) => item.id === 'meeting');
        if (!option || !transcript.trim()) return;
        // A guest without AI on this device: the server can only refuse, so no
        // request. The transcript is already in the note; the sign-in prompt says
        // the notes come with a free account, and after the sign-in they are
        // written (handleAiAccess resumes the action when the editor is back).
        // A protected meeting without the model on this phone waits for its download the same way.
        const provider = await noteAIProvider().catch(() => currentAIProvider);
        if (isProtectedRef.current
            ? !(await isAINear())
            : provider === 'vaulto_ai' && needsSignInForAI({ provider, isGuest, isAuthenticated, authLoading })) {
            if (!allowPrompt) return;
            await handleAiAccess(() => { void runMeetingSummaryRef.current(transcript, true); }, 'meeting');
            return;
        }
        setTrackedIsAIProcessing(true);
        setActiveImprovementTask({
            id: 'meeting-summary',
            text: getLocalizedPresetLabel(option, t) || t('edit.improvePreview.working'),
            isTranscribing: false,
            kind: 'improvement',
        });
        try {
            const summary = await generateImprovement(option, transcript);
            if (summary) {
                if (await commitImprovement(option, summary, 'original')) haptics.success();
            }
        } catch (error: any) {
            if (isStopped(error)) return;
            // A quiet retry (the rest of a meeting came later) does not pop errors.
            if (!allowPrompt) { console.warn('[Meeting] Notes not written', error); return; }
            showPrettyQuotaNotification(error, getErrorMessage(error, t('meeting.summaryFailed', 'Could not write the meeting notes. You can run "Meeting notes" from the AI menu later.')));
        } finally {
            setTrackedIsAIProcessing(false);
            setActiveImprovementTask(null);
        }
    };

    /** Words and writes for a meeting whose parts came back only in part (services/meetingPartialFlow). */
    const meetingPartialNote = (): MeetingPartialNote => ({
        marker: (label, reason) => t(label.several ? 'meeting.partsMissing' : 'meeting.partMissing',
            label.several ? '[Parts {{parts}} ({{start}}–{{end}}) not transcribed — {{reason}}]' : '[Part {{parts}} ({{start}}–{{end}}) not transcribed — {{reason}}]',
            { parts: label.parts, start: label.start, end: label.end, reason: t(`meeting.missingReason.${reason}`) }),
        heading: (label) => t(label.several ? 'meeting.partsHeading' : 'meeting.partHeading',
            label.several ? 'Parts {{parts}} ({{start}}–{{end}})' : 'Part {{parts}} ({{start}}–{{end}})',
            { parts: label.parts, start: label.start, end: label.end }),
        resolveVariant: (variantId) => (variantId === 'original' || visibleImprovements.some((item) => item.id === variantId) ? variantId : 'original'),
        append: (variantId, text) => applyPlainTextToVariant(variantId, text),
        rewrite: (variantId, build) => setVariantContentWithOptions(variantId, build, { persist: true, updateHistory: true }),
        toHtml: markdownToTiptapHtml,
        modelRequiredError: ON_DEVICE_MODEL_REQUIRED,
    });

    /**
     * The "transcribe free on your device" suggestion matters only once cloud
     * minutes run low, and never on top of other work: it waits until the agent,
     * transcription and any sheet or dialog are done.
     */
    const onDeviceSuggestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const errorModalVisibleRef = useRef(errorModalVisible);
    errorModalVisibleRef.current = errorModalVisible;
    useEffect(() => () => {
        if (onDeviceSuggestTimerRef.current) clearTimeout(onDeviceSuggestTimerRef.current);
    }, []);
    const scheduleOnDeviceSuggestion = (attempt: number = 0) => {
        if (onDeviceSuggestTimerRef.current) clearTimeout(onDeviceSuggestTimerRef.current);
        onDeviceSuggestTimerRef.current = setTimeout(() => {
            onDeviceSuggestTimerRef.current = null;
            const busy = recordingFlowsInFlightRef.current > 0
                || isTranscribingRef.current
                || isProcessingQueue.current
                || activeAgentTasksRef.current.length > 0
                || agentQueue.current.length > 0
                || isLimitSheetOpen()
                || errorModalVisibleRef.current
                || !!agentNoticeRef.current;
            if (busy) {
                // About a minute of waiting at most; otherwise it is for another day.
                if (attempt < 40) scheduleOnDeviceSuggestion(attempt + 1);
                return;
            }
            const profile = userRef.current as { transcription_remaining_seconds?: number; transcription_total_seconds?: number } | null | undefined;
            const remaining = profile?.transcription_remaining_seconds;
            if (typeof remaining !== 'number') return;
            const total = profile?.transcription_total_seconds || 0;
            // Low: ten minutes or a fifth of the allowance, whichever is more.
            if (remaining > Math.max(10 * 60, total * 0.2)) return;
            void offerOnDeviceTranscription('suggest');
        }, 1500);
    };

    /**
     * No AI title without the cloud (a guest, AI on this phone, no internet): an
     * untitled note takes one from the first sentence of what was dictated.
     */
    const applyLocalTitleIfUntitled = async (text: string, contentBefore: string) => {
        const noteId = localNoteIdRef.current;
        if (
            !noteId ||
            // Only the note's first words may name it, not something added later.
            richContentToPlainText(contentBefore).trim() ||
            titleLockRef.current ||
            currentTitleRef.current.trim() ||
            lastSavedTitle.current.trim() ||
            (existingNote?.title || '').trim()
        ) {
            return;
        }
        const localTitle = titleBesideText(sanitizeDisplayLabel(deriveTitleFromTranscript(text)), text);
        if (!localTitle) return;
        try {
            await updateNote(noteId, { title: localTitle });
            setTitle(localTitle);
            currentTitleRef.current = localTitle;
            lastSavedTitle.current = localTitle;
            titleLockRef.current = true;
        } catch (titleError) {
            console.error('[NoteEditScreen] Failed to apply local title', titleError);
        }
    };

    const spokenReminderRef = useRef<((reminder: SpokenReminder, noteId: string) => void) | null>(null);
    const renameNoteByVoiceRef = useRef<((noteId: string, name: string) => Promise<void>) | null>(null);
    const reminderLine = (reminder: SpokenReminder): string => spokenReminderLine(reminder, i18n.language);

    /** "Напомни завтра в девять…": a notification at that time; one line says when it rings. */
    const setSpokenReminder = async (reminder: SpokenReminder, noteId: string, protectedNote: boolean): Promise<void> => {
        const result = await scheduleSpokenReminder(reminder, {
            noteId,
            userId: userId ? currentLocalOwner(userId) : userId,
            protectedNote,
        });
        if ('id' in result) {
            haptics.success();
            const when = result.at.toLocaleString(i18n.language, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
            showToast(t('edit.tasks.reminderSet', 'Reminder: {{when}}', { when }), 4000);
        } else if (result.error === 'past') {
            showToast(t('edit.tasks.reminderPast', 'This time has already passed'), 4000);
        } else if (result.error !== 'invalid') {
            // Never leave the person sure of a reminder that will not ring.
            showToast(t('edit.tasks.notifyOffTitle', 'Notifications are off'), 4000);
        }
    };

    /** "Перенеси на десять", "отмени напоминание": the line already says it; one line confirms it. */
    const reminderChanged = (change: { edit: string; reminder?: SpokenReminder }, noteId: string, protectedNote: boolean): void => {
        if (change.reminder) void setSpokenReminder(change.reminder, noteId, protectedNote);
        else if (change.edit === 'cancel') showToast(t('edit.tasks.reminderCancelled', 'Reminder cancelled'), 4000);
    };

    spokenReminderRef.current = (reminder, noteId) => {
        void setSpokenReminder(reminder, noteId, isProtectedRef.current || privacy === 'hidden');
    };

    /** The note keeps one title across its versions (as the agent's own rename does). */
    const renameNoteByVoice = async (noteId: string, name: string): Promise<void> => {
        if (noteTitleSaveTimerRef.current) {
            clearTimeout(noteTitleSaveTimerRef.current);
            noteTitleSaveTimerRef.current = null;
        }
        noteTitleSavedByScreenRef.current = name.trim();
        await updateNote(noteId, { title: name });
        if (localNoteIdRef.current !== noteId) return;
        setNoteTitle(name);
        noteTitleRef.current = name;
        lastSavedTitle.current = name;
        titleLockRef.current = true;
        if (activeVariantIdRef.current === 'original') {
            setTitle(name);
            currentTitleRef.current = name;
            updateHistoryImmediate(name, resolveVariantContent('original'), 'original');
        }
    };

    renameNoteByVoiceRef.current = renameNoteByVoice;

    const handleRecordingFinish = async (
        recording: AudioRecording,
        transcribe: boolean = true,
        micMode: MicInputMode = 'agent',
        /** `onSaved`: the recording is stored and its card is in the note (before transcription). */
        options: { onSaved?: (path: string) => void; adoptSharedHold?: boolean; recordingId?: string; quietSummary?: boolean } = {},
    ) => {
        // Voice commands are off in Settings: word for word, whatever was said.
        if (!getVoiceCommandsEnabledCached()) micMode = 'force_text';
        // "Завтра" and "через час" count from when it was said, not from when the text came.
        const recordingFinishedAt = new Date();
        // Android: the foreground service is taken now, before saving, conversion
        // and model loading (a minute or more for a long file on a slow phone),
        // while the app is surely in front: once the user has left, Android 12+
        // refuses to start it and the work could be killed. A shared file comes
        // with its own hold, handed over here.
        const keepAliveHold = transcribe && (options.adoptSharedHold || shouldKeepAliveForRecording(recording.duration))
            ? holdTranscriptionKeepAlive()
            : null;
        if (options.adoptSharedHold) releaseSharedAudioKeepAlive(recording.uri);
        // Set once the recording is queued: a refused service start then marks the
        // note to be reopened (and transcribed again) should the process die.
        let stopResumeWatch: (() => void) | null = null;
        const endKeepAlive = () => {
            keepAliveHold?.release();
            stopResumeWatch?.();
        };
        setShowVoiceRecorder(false);
        recordingFlowsInFlightRef.current++;
        setIsRecordingFlowActive(true);
        // Its length beside the date now, not once its row is written (a shared
        // file opens a note that otherwise shows nothing of it for minutes).
        if (!recording.meeting && recording.duration > 0) setIncomingRecordingDuration(recording.duration);
        // "Cloud AI" is off in Settings and the phone's model cannot take it: it is
        // only saved, and the note says so now, not after "Transcribing…" for as
        // long as the encrypted copy takes (up to a minute or more for a long
        // shared file). Queued as audio only ('consent'), like an offline recording.
        const cloudOffAtStart = await cloudOffBeforeTranscribing(
            { transcribe, protectedNote: isProtectedRef.current },
            {
                onDevice: async () => await getOnDeviceTranscription() || await isOnDeviceTranscriptionActive(),
                // iOS: the consent, if still missing, is asked once the audio is saved.
                cloudAllowed: () => isCloudTranscriptionAllowed(),
                localSpeechReady: () => isLocalSpeechReady(),
            },
        );
        // The words the phone heard while recording go in below: not "audio only" then.
        if (cloudOffAtStart && !(recording.liveText ?? '').trim()) showToast(t('cloudAI.offSaved', 'Saved as audio · cloud AI is off in Settings'), 4000);
        // Saving and encrypting the audio takes a moment before the request goes
        // out; say "Transcribing" right away instead of showing nothing for ~1.5 s.
        // Cleared below if it turns out nothing is transcribed (offline).
        const showsTranscribingEarly = transcribe && !cloudOffAtStart;
        // Until the transcription step owns the indicator, any early exit clears it.
        let earlyTranscribingShown = showsTranscribingEarly;
        // The recording's id, chosen now: the intake journal and the queue know it
        // before anything is written.
        const voiceId = options.recordingId ?? Date.now().toString() + Math.random().toString(36).substring(2);
        // Held from the start to the end of this flow: the background retry
        // (services/pendingTranscriptionRetry) leaves the recording alone meanwhile,
        // also once it is queued (which happens as soon as it is saved).
        const releaseRecordingLock: (() => void) | null = tryLockRecording(voiceId);
        // Until this flow ends the note's banner leaves it alone: its text (or
        // why there is none) comes from here, not "not ready · Retry" meanwhile.
        const releaseHeldInNote = holdRecordingInNote(voiceId);
        // Cloud AI off is known already: queued as audio only from the first
        // write, so the note says "Cloud AI is off" at once (utils/recordingStatus).
        // The phone was chosen and its model is not there (yet): marked so from the
        // first write, so it is never taken for one waiting for the cloud.
        const modelMissingAtStart = await isSpeechModelMissing().catch(() => false);
        const queuedFailure = initialRecordingFailure({ cloudOff: cloudOffAtStart, modelMissing: modelMissingAtStart });
        // Meetings keep their own path (their parts are stored and queued later).
        const intakeKey = !recording.meeting && userId ? recording.uri : null;
        /** Set when the phone's model was taken back for the person (a recording started elsewhere). */
        let yieldedToUser = false;
        if (showsTranscribingEarly) {
            setTranscribingOnDevice(isProtectedRef.current || await getOnDeviceTranscription().catch(() => false));
            setTrackedIsTranscribing(true);
        }
        try {
            const targetVariantId = activeVariantIdRef.current;
            const wasNewNoteCreation = !localNoteIdRef.current;
            const targetVariantContentAtStart = resolveVariantContent(targetVariantId);
            const intakeDetails = intakeKey ? {
                owner: currentLocalOwner(userId!),
                recordingId: voiceId,
                noteId: localNoteIdRef.current || undefined,
                variantId: targetVariantId,
                micMode,
                transcribe,
                duration: recording.duration || undefined,
                storageScope: normalizeScope(storageScope),
                isProtected: isProtectedRef.current,
            } : null;
            // A shared file is in the journal since it arrived: what it goes into is
            // written down before the slow encrypted copy.
            if (intakeKey && intakeDetails && isIntakeInFlight(intakeKey)) {
                await recordIntake({ sourceUri: intakeKey, ...intakeDetails });
            }
            if (intakeKey && wasNewNoteCreation) intakeAwaitingNoteRef.current = intakeKey;
            // Wait for any pending creation to finish
            while (isCreatingNote.current) {
                await new Promise(r => setTimeout(r, 100));
            }

            let currentNoteId = localNoteIdRef.current;

            // No proper transcript (no speech model, no internet, minutes used up, cloud AI
            // off): the words the phone itself heard while recording go into the note at
            // once, so a recording always gives text (utils/liveWords). They then count as
            // its transcript: the recording leaves the queue, so nothing puts them in a
            // second time; the audio stays and can be transcribed again by hand.
            const liveWords = recording.meeting ? '' : (recording.liveText ?? '').trim();
            const fromLiveWords = (result: TranscriptionResult): TranscriptionResult => {
                const use = useOfLiveWords({
                    heard: liveWords,
                    durationSeconds: recording.duration,
                    transcribed: result.success,
                    yielded: result.error === LOCAL_WHISPER_YIELDED,
                    comesByItself: result.error === LATER_WHEN_ONLINE || isTranscriptionTransportFailure(result) || isGuestSessionUnavailable(result.error)
                        // The speech model is downloading: the whole recording is transcribed with it.
                        || (result.error === ON_DEVICE_MODEL_REQUIRED && isPhoneModelComing()),
                });
                if (use === 'no') return result;
                if (use === 'usePartial') {
                    setTimeout(() => showToast(t('voice.liveTextPartial', 'Text may be incomplete · recording saved'), 5000), 1500);
                }
                return { success: true, text: liveWords, segmentsSource: 'device' };
            };
            const transcribeRecording = async (onDeviceOnly: boolean, onSent?: () => void) => fromLiveWords(await transcribeAudio(recording.uri, undefined, {
                onDeviceOnly,
                idempotencyKey: voiceId,
                onMode: (mode) => setTranscribingOnDevice(mode === 'device'),
                // Left the note: the run on the phone gives way to whatever the
                // person starts next (a recording); the queue finishes it later.
                yieldWhen: personLeftNote,
                onSent,
                // A long shared file is not uploaded only to be refused.
                durationSeconds: recording.duration || undefined,
            }));
            // Cloud text: the plain recording is uploaded
            // first and the encrypted copy is written while it goes (encrypting in JS
            // holds everything else up). Otherwise stored first, as before.
            const uploadFirst = await decideUploadBeforeEncrypt(
                { transcribe, meeting: !!recording.meeting, protectedNote: isProtectedRef.current },
                {
                    onDevice: async () => await getOnDeviceTranscription() || await isOnDeviceTranscriptionActive(),
                    cloudAllowed: () => isCloudTranscriptionAllowed(),
                    offline: () => isDeviceOffline(),
                },
            );
            // Written down before the request goes out, with the recording's id: killed
            // after the upload but before the encrypted copy, the next start finishes it
            // from the journal under this id (the same Idempotency-Key, so the server's
            // stored answer, not a second charge) instead of offering the raw file back
            // as a new recording (services/recordingRecovery leaves journalled files alone).
            if (uploadFirst && intakeKey && intakeDetails) {
                await recordIntake({ sourceUri: intakeKey, kind: 'recording', receivedAt: Date.now(), ...intakeDetails });
            }
            const early = uploadFirst ? startUploadThenSave<TranscriptionResult, string>({
                transcribe: (onSent) => transcribeRecording(false, onSent),
                save: () => AudioService.saveAudioFile(recording.uri, false),
                onTranscriptionError: (err) => {
                    console.error('[NoteEditScreen] Transcription unexpected error:', err);
                    return { success: false, text: '', error: 'Unexpected transcription error' };
                },
            }) : null;
            // A new note's first recording: its words go into the editor the moment
            // the server answers, beside the encrypted copy, the note, the row and
            // the queue entry written below, which took minutes on a busy phone
            // (utils/uploadBeforeEncrypt: showsTextAtAnswer). A note not created yet
            // takes them from the editor when it is. The queue still hears of the
            // answer only after its entry exists (below).
            let textShownAtAnswer = false;
            // This editor put the words into the note (stored, or created with them).
            // From then on they are the person's: typed in or deleted, they are not
            // looked for in the text again, nor put in a second time.
            let wordsAreIn: string | null = null;
            const NOTE_TO_CREATE = 'new';
            const wordsSaved = (noteId: string) => { wordsAreIn = noteId; };
            const textAtAnswer = early && showsTextAtAnswer({
                uploadedFirst: true,
                newNote: wasNewNoteCreation,
                variantId: targetVariantId,
                meeting: !!recording.meeting,
            }) ? whenAnswered(early.transcription, async (answer) => {
                if (!answer.success || !answer.text.trim()) return null;
                const contentBefore = resolveVariantContent(targetVariantId);
                const instant = instantVoicePass(answer.text, contentBefore, {
                    cleanup: getDictationCleanupEnabledCached(),
                    structure: micMode !== 'force_text',
                    saidAt: recordingFinishedAt,
                    formatReminder: reminderLine,
                });
                // A tick changes what is there: left to the flow below.
                if (instant.kind !== 'text') return { instant, contentBefore, inserted: false };
                const noteText = instant.list && isTodoImprovementVariant(targetVariantId, contentBefore)
                    ? instant.list.items.join('\n')
                    : instant.noteText;
                const inserted = await applyPlainTextToVariant(targetVariantId, noteText, () => {
                    if (!localNoteIdRef.current && isMounted.current) wordsSaved(NOTE_TO_CREATE);
                }, wordsSaved);
                if (inserted) {
                    registerTranscribedInsertion(noteText);
                    textShownAtAnswer = true;
                    // "Transcribing…" ends with the text, not after the bookkeeping.
                    setTrackedIsTranscribing(false);
                }
                return { instant, contentBefore, inserted };
            }) : null;

            // Persist before network/model work. A force-stop must not lose the recording.
            const savedPath = early ? await early.saved : await AudioService.saveAudioFile(
                recording.uri,
                false
            );
            // From here a killed app finishes the note, the row and the queue entry
            // at the next start (services/recordingIntake).
            if (intakeKey && intakeDetails) {
                await recordIntake({ sourceUri: intakeKey, kind: 'recording', receivedAt: Date.now(), ...intakeDetails, savedPath });
            }
            // Stored: a kill from here on must not offer its parts back as an unfinished recording.
            // Every source file, whatever the recording turned out to be (a recovered
            // group saved as a plain note has no segments): otherwise it comes back.
            // One without an intake entry (a meeting) has no other way back until its
            // note exists: marked after that.
            const markHandled = () => AudioService.markRecordingHandled([
                recording.uri,
                ...(recording.segments ?? []),
                ...(recording.recoveredFrom ?? []),
            ]);
            if (intakeKey) await markHandled();
            // A second recording may have finished encrypting while the first
            // one was creating this draft. Re-read its id after that write.
            while (isCreatingNote.current) await new Promise(r => setTimeout(r, 100));
            currentNoteId = localNoteIdRef.current;

            // Ensure Note Exists (Create if not)
            if (!currentNoteId) {
                isCreatingNote.current = true;
                try {
                    const titleToUse = currentTitleRef.current.trim();
                    // The text shown at the server's answer may already be in it.
                    const contentForCreate = currentContentRef.current;
                    const newNote = await createNote({
                        id: reservedDrawingNoteId.current ?? undefined,
                        title: titleToUse,
                        content: contentForCreate,
                        audio: {
                            filePath: savedPath,
                            duration: recording.duration,
                        },
                        storage_scope: storageScope,
                        is_protected: isProtectedRef.current,
                        privacy,
                    });
                    setLocalNoteId(newNote.id);
                    localNoteIdRef.current = newNote.id;
                    syncTrackedProcessingToNote(newNote.id);
                    bindCreatedDraftToRoute(newNote.id);
                    currentNoteId = newNote.id;
                    if (intakeKey) await recordIntake({ sourceUri: intakeKey, noteId: newNote.id });
                    lastSavedTitle.current = currentTitleRef.current;
                    // What was written, not what the editor holds now: words that came
                    // meanwhile are saved by the note's update below.
                    lastSavedContent.current = stripAudioEmbedsFromRichContent(contentForCreate);
                    openTextsRef.current.original = openTextOf({ title: titleToUse, content: contentForCreate });
                    await handleCreatedNoteAutoScale(newNote.id, currentContentRef.current);
                } catch (e) {
                    console.error('Failed to create note for voice:', e);
                    // The intake entry names the encrypted copy: the next start makes the
                    // note from it. Without an entry it would stay an orphan; the
                    // recording itself is offered again (recordingRecovery).
                    if (!intakeKey) await AudioService.deleteAudioFile(savedPath).catch(() => undefined);
                    setErrorMessage(getErrorMessage(e, t('voice.finishError')));
                    setErrorShowSettingsAction(false);
                    setErrorModalVisible(true);
                    return;
                } finally {
                    isCreatingNote.current = false;
                }
            }

            // Kept although only silence was heard: the note says so.
            if (recording.noSpeech) {
                await markRecordingSilent(savedPath);
                setSilentMarks((count) => count + 1);
            }

            // Save Metadata to DB
            const voiceRecording: VoiceRecording = {
                id: voiceId,
                note_id: currentNoteId,
                file_path: savedPath,
                duration: recording.duration,
                created_at: new Date().toISOString(),
            }
            if (userId) {
                await saveVoiceRecordingLocal(userId, voiceRecording);
                // A meeting has no other intake journal. Until the recording row is
                // durable, its original must remain eligible for recovery.
                if (!intakeKey) await markHandled();
                // Queued at once, before anything else is awaited (the note's update,
                // the network check, the transcription): a killed app then
                // transcribes it in the background at the next start. Taken out
                // again below if it is not to be transcribed after all.
                if (transcribe && !recording.meeting) {
                    try {
                        await enqueuePendingTranscription(userId, { noteId: currentNoteId, recordingId: voiceId, variantId: targetVariantId, micMode, ...(queuedFailure ? { failure: queuedFailure } : {}) });
                    } catch (error) {
                        console.warn('[Transcription] Could not queue the recording yet', error);
                    }
                }
                if (intakeKey) await finishIntake(intakeKey);
            } else {
                console.warn('[NoteEditScreen] No user ID, strictly local recording might be lost on exit');
            }

            // Reload from DB to ensure consistency and correct order
            const updatedRecs = userId ? await getVoiceRecordingsLocal(userId, currentNoteId) : [];
            setVoiceRecordings(updatedRecs);
            setIncomingRecordingDuration(null);

            // ALWAYS update the parent note to indicate it has audio
            // This ensures the microphone icon appears in the list view.
            // A note created meanwhile by the editor (a typed title, the text shown
            // at the server's answer) has no audio of its own: this recording becomes
            // it, as createNote would have made it, so the sync uploads it
            // (utils/noteAudioLink). A note with its own audio keeps it.
            const noteContent = resolveOriginalNoteContentForPersistence();
            const openOriginal = openTextFor('original');
            const noteWithRecording = currentNoteId;
            const markWithAudio = (text: { content?: string }) => updateNoteWith(noteWithRecording, (latest) => ({
                ...text,
                has_audio: true,
                ...(linkRecordingAsNoteAudio(latest, { filePath: savedPath, duration: recording.duration }) ?? {}),
            }), openOriginal);
            let markTried = false;
            await writeBesideText(`${noteWithRecording}:audio:${voiceId}`, async () => {
                // Tried again later without the text: a newer one may be stored by then.
                if (markTried) return void await markWithAudio({});
                markTried = true;
                if (!(await countTextWrite(markWithAudio({ content: noteContent })))) {
                    await countTextWrite(updateNote(noteWithRecording, { content: noteContent, has_audio: true }, openOriginal));
                }
            });
            setPlayingRecordingId(null);

            // No player is put into the note by itself: the recording stays one tap
            // away (the ▶ chip, Voice recordings → Player), and its text comes in
            // when it is ready. A card swapped for text made the whole note jump.
            options.onSaved?.(savedPath);

            const onDeviceTranscription = await getOnDeviceTranscription() || await isOnDeviceTranscriptionActive();
            const protectedNote = isProtectedRef.current;
            setTranscribingOnDevice(onDeviceTranscription || protectedNote);
            // Server for accounts online, the phone model otherwise (protected notes
            // never leave the phone); meetings and hold-to-dictate are plain text.
            const agentRoute: VoiceAgentRoute = micMode === 'force_text' || recording.meeting
                ? null
                : await resolveAgentRoute();
            // Only the cloud names an account's notes; everywhere else the first words do.
            const cloudNamesNote = isAuthenticated && !isGuest && (agentRoute ?? await resolveAgentRoute()) === 'cloud';
            let shouldUseAgentModeForThisRecording = agentRoute !== null;
            // Guests transcribe in the cloud too, from their free trial minutes;
            // when those run out the limit sheet offers sign-in or the phone model.
            let shouldTranscribe = transcribe;
            // Offline with cloud transcription: do not make the user wait for a
            // request that can only time out (up to 90 s on a weak network) -
            // save the recording right away and say it can be transcribed later.
            let skippedOffline = false;
            // Cloud AI off and no model (checked before anything was shown): kept as audio only.
            const skippedCloudOff = shouldTranscribe && cloudOffAtStart;
            if (skippedCloudOff) shouldTranscribe = false;
            if (shouldTranscribe && !early && !onDeviceTranscription && !protectedNote) {
                if (await isDeviceOffline()) {
                    shouldTranscribe = false;
                    skippedOffline = true;
                }
            }

            let transcription: MeetingTranscriptionResult = { success: false, text: '' };
            let isTranscriptionSuccess = false;
            let transcribedText = '';
            let insertedPlainTextEarly = false;
            let insertedPendingEarly = false;

            let meetingParts = recording.segments;
            let meetingPartsEncrypted = false;
            const keptForLater = skippedOffline || skippedCloudOff;
            if ((shouldTranscribe || keptForLater) && recording.meeting && meetingParts && meetingParts.length > 1) {
                const rawParts = meetingParts;
                meetingParts = await persistMeetingParts(rawParts,
                    (uri) => AudioService.saveAudioFile(uri, false),
                    (uri) => AudioService.deleteAudioFile(uri));
                meetingPartsEncrypted = true;
                for (const path of rawParts) await FileSystem.deleteAsync(path, { idempotent: true }).catch(() => undefined);
            }
            if (userId && !shouldTranscribe && !keptForLater) {
                // Queued above, but not to be transcribed ("To text" is off).
                await removePendingTranscription(userId, currentNoteId, voiceId).catch(() => undefined);
            }
            if (userId && (shouldTranscribe || keptForLater)) {
                try {
                    await enqueuePendingTranscription(userId, {
                        noteId: currentNoteId, recordingId: voiceId, variantId: targetVariantId, micMode: recording.meeting ? 'force_text' : micMode,
                        ...(recording.meeting && meetingParts && meetingParts.length > 1 ? { segments: meetingParts, segmentsEncrypted: meetingPartsEncrypted } : {}),
                        ...(queuedFailure ? { failure: queuedFailure } : {}),
                    });
                } catch (error) {
                    console.warn('[Transcription] Audio saved, but could not queue retry', error);
                    showToast(t('voice.retryManually', 'Saved · transcribe it from Recordings'), 4500);
                }
                if (shouldTranscribe) stopResumeWatch = watchTranscriptionForResume(userId, currentNoteId);
            }

            // 1. TRY TO TRANSCRIBE (But don't fail if it doesn't work)
            earlyTranscribingShown = false;
            let endActiveTranscription: (() => void) | null = null;
            try {
                if (!shouldTranscribe) {
                    const skipReason = skippedOffline
                        ? 'offline, queued for later'
                        : skippedCloudOff ? 'cloud AI is off, kept as audio only' : 'To text toggle off';
                    console.log(`[NoteEditScreen] Transcription skipped (${skipReason})`);
                    if (showsTranscribingEarly) setTrackedIsTranscribing(false);
                    transcription = skippedCloudOff
                        ? fromLiveWords({ success: false, text: '', error: t('cloudAI.offError', 'Cloud AI is off in Settings.'), errorKind: 'cloudOff' })
                        : skippedOffline
                            ? fromLiveWords({ success: false, text: '', error: LATER_WHEN_ONLINE })
                            : { success: false, text: '', error: 'Transcription disabled' };
                } else {
                    // Its text is in since the answer: no "Transcribing…" again.
                    if (!textShownAtAnswer) {
                        setTrackedIsTranscribing(true);
                        // The notes list shows "Transcribing…" on this note meanwhile.
                        endActiveTranscription = beginTranscription(voiceId);
                    }
                    transcription = recording.meeting && meetingParts && meetingParts.length > 1
                        ? await transcribeMeetingSegments(meetingParts, protectedNote, voiceId, meetingPartsEncrypted)
                        : early ? await early.transcription : await transcribeRecording(protectedNote);
                    if (transcription.error === ON_DEVICE_MODEL_REQUIRED) {
                        // Nothing runs while the person decides: no "Transcribing" service meanwhile.
                        endKeepAlive();
                        void promptOnDeviceModelRequired(true);
                    } else if (transcription.error === AUDIO_TOO_LONG_FOR_CLOUD) {
                        endKeepAlive();
                        promptTooLongForCloud();
                    }
                    yieldedToUser = transcription.error === LOCAL_WHISPER_YIELDED;
                }
            } catch (err) {
                console.error('[NoteEditScreen] Transcription unexpected error:', err);
                transcription = { success: false, text: '', error: 'Unexpected transcription error' };
            } finally {
                setTrackedIsTranscribing(false);
                endActiveTranscription?.();
                endKeepAlive();
            }
            // Never rejects; settled by now, unless its write to the note still runs.
            const atAnswer = textAtAnswer ? await textAtAnswer : null;

            // The note may have moved from a provisional id to the guest while the
            // transcription waited for the session (first launch): finish there.
            const ownerId = userId ? currentLocalOwner(userId) : userId;
            // Sign-out with deletion must not resurrect an old account's note.
            if (ownerId && await storage.getUserId() !== ownerId) return;
            // The plain file goes once the upload and the encrypted copy are both over
            // (both are by now: the copy was awaited above).
            await early?.settled;
            await FileSystem.deleteAsync(recording.uri, { idempotent: true }).catch(() => undefined);
            if (ownerId && !(await getVoiceRecordingsLocal(ownerId, currentNoteId)).some((item) => item.id === voiceId)) return;

            isTranscriptionSuccess = transcription.success && !!transcription.text.trim();
            transcribedText = isTranscriptionSuccess ? transcription.text : '';
            // The words as heard stay with the recording. The note gets them at once
            // cleaned, as a list, or as a tick (utils/instantVoice: no model, no
            // network, the same on every route); `transcribedText` is then the
            // cleaned words, `noteText` what goes into the note.
            const rawTranscript = transcribedText;
            let noteText = transcribedText;
            let instantList: DictatedList | null = null;
            // The phrase only changes what is there: ticks, adds or removes items, or renames the note.
            let instantChange: 'tick' | 'edit' | 'rename' | null = null;
            let instantTitle = '';
            let spokenReminder: SpokenReminder | null = null;
            let reminderChange: { edit: string; reminder?: SpokenReminder } | null = null;
            if (isTranscriptionSuccess && !recording.meeting) {
                // Worked out at the answer already (against the text before it went in).
                const instant = atAnswer?.instant ?? instantVoicePass(transcribedText, resolveVariantContent(targetVariantId), {
                    cleanup: getDictationCleanupEnabledCached(),
                    structure: micMode !== 'force_text',
                    saidAt: recordingFinishedAt,
                    formatReminder: reminderLine,
                });
                if (instant.kind !== 'text') {
                    instantChange = instant.kind;
                    if (instant.kind === 'rename') instantTitle = instant.title;
                    if (instant.kind === 'edit' && (instant.edit === 'move' || instant.edit === 'cancel')) reminderChange = instant;
                } else {
                    spokenReminder = instant.reminder ?? null;
                    noteText = instant.noteText;
                    transcribedText = instant.agentText;
                    instantList = instant.list;
                    if (instantList && isTodoImprovementVariant(targetVariantId, resolveVariantContent(targetVariantId))) {
                        // A checklist version takes the items themselves.
                        noteText = instantList.items.map((item) => `- [ ] ${capitalizeItem(item)}`).join('\n');
                    }
                }
            }
            const noSpeech = transcription.success && !transcription.text.trim();
            if (noSpeech && ownerId) {
                // Silence leaves the audio available for manual transcription. A refused
                // upload stays queued as audio only: its text can still come later.
                await removePendingTranscription(ownerId, currentNoteId, voiceId);
            }
            // Nothing recognised (silence, or speech the server could not make out):
            // the card says so instead of showing a recording with no word about it.
            if (noSpeech && !meetingParts?.length) {
                await markRecordingSilent(savedPath);
                setSilentMarks((count) => count + 1);
            }
            if (transcription.success && recording.meeting) void removeMeetingPartial(voiceId).catch(() => undefined);

            // Refresh profile to update balance in UI after deduction
            if (isTranscriptionSuccess) {
                refreshProfile?.().catch(() => {});
                noteTranscribed(transcription.text);
                if (FIRST_AI_CARD && !recording.meeting) {
                    startFirstAiCardRef.current?.({
                        noteId: currentNoteId,
                        text: transcription.text,
                        durationSeconds: transcription.durationSeconds ?? recording.duration,
                        // The phone's speech model gives its own timings ('device').
                        cloudTranscription: !onDeviceTranscription && !protectedNote && transcription.segmentsSource !== 'device',
                    });
                }
                if (onDeviceTranscription) void suggestCloudIfSlow();
                if (!onDeviceTranscription && !protectedNote) {
                    void incrementRecordingsCount().then((count) => {
                        if (count >= 3) scheduleOnDeviceSuggestion();
                    });
                }
            }

            const shouldBypassAgentForThisRecording = micMode === 'force_text';
            // The phone model only looks at short phrases; long dictation goes in at once.
            if (agentRoute === 'device' && !isDeviceAgentCandidate(transcribedText, wasNewNoteCreation ? targetVariantContentAtStart : resolveVariantContent(targetVariantId))) {
                shouldUseAgentModeForThisRecording = false;
            }
            // Plain words said into a note that has text: in at once, no waiting for the
            // server to say they are plain. (A new note's first words are in already; the
            // agent only names it.)
            if (agentRoute === 'cloud' && !wasNewNoteCreation && isTranscriptionSuccess
                && hasMeaningfulRichContent(resolveVariantContent(targetVariantId))
                && !mayBeRequest(transcribedText, resolveVariantContent(targetVariantId))) {
                shouldUseAgentModeForThisRecording = false;
            }
            // A tick or a list needs no agent to decide; the cloud still names and tags
            // a note started as a list.
            if (instantChange || (instantList && agentRoute !== 'cloud')) {
                shouldUseAgentModeForThisRecording = false;
            }
            let contentBeforeInstantList: string | null = null;
            // A new note's first recording goes in as text before its AI step too
            // (that step only names and tags it, see below): put in now, as soon as
            // the text is here, not after the recording row and the note are saved
            // again (slow on a busy phone, minutes while a sync runs).
            const newNoteTextFirst = wasNewNoteCreation && targetVariantId === 'original';
            if (isTranscriptionSuccess && !instantChange) {
                if (shouldBypassAgentForThisRecording || !shouldUseAgentModeForThisRecording || instantList || newNoteTextFirst) {
                    if (atAnswer?.inserted) {
                        // In since the server answered (above).
                        if (instantList) contentBeforeInstantList = atAnswer.contentBefore;
                        insertedPlainTextEarly = true;
                    } else {
                        if (instantList) contentBeforeInstantList = resolveVariantContent(targetVariantId);
                        insertedPlainTextEarly = await applyPlainTextToVariant(targetVariantId, noteText, undefined, wordsSaved);
                        if (insertedPlainTextEarly) {
                            registerTranscribedInsertion(noteText);
                        }
                    }
                }
            }

            // Show informative message if transcription failed (but don't block saving)
            if (!isTranscriptionSuccess) {
                // Asked for text and got none (not "To text" off, not a pause for the person).
                if ((shouldTranscribe || skippedOffline || skippedCloudOff) && !yieldedToUser) noteTranscriptionFailed();
                const errorMsg = transcription.error ? getErrorMessage(transcription.error, '') : '';
                const errorMsgLower = errorMsg.toLowerCase();
                const rawErrorLower = (transcription.error || '').toLowerCase();
                // Auto-insert audio player when there is no transcription (e.g., failed, disabled, or due to limits).
                const isAuthOrQuotaError =
                    errorMsgLower.includes('sign in') ||
                    errorMsgLower.includes('trial limit') ||
                    errorMsgLower.includes('authentication') ||
                    errorMsgLower.includes('quota') ||
                    errorMsgLower.includes('credit') ||
                    errorMsgLower.includes('403') ||
                    rawErrorLower.includes('403') ||
                    rawErrorLower.includes('insufficient_quota') ||
                    rawErrorLower.includes('quota') ||
                    rawErrorLower.includes('trial') ||
                    rawErrorLower === 'transcription disabled' ||
                    errorMsgLower === 'transcription disabled' ||
                    // Protected note without the on-device model, or a file too long for
                    // the cloud: its own prompt explains.
                    transcription.error === ON_DEVICE_MODEL_REQUIRED ||
                    transcription.error === AUDIO_TOO_LONG_FOR_CLOUD;

                const cloudOff = isCloudOff(transcription);
                // By errorKind, not the message: "Could not verify the cloud AI
                // provider" on Wi-Fi without internet is a network failure too.
                const transportFailure = isTranscriptionTransportFailure(transcription);
                const deviceOffline = !cloudOff && (skippedOffline || (transportFailure && await isDeviceOffline()));
                // Kept with the queued recording, so the list and the note can say where its text is.
                // Given way to the person: not a failure, the queue takes it up after.
                if (ownerId && !yieldedToUser) {
                    void markPendingTranscriptionFailed(ownerId, currentNoteId, voiceId, recordingFailureFor({
                        cloudOff,
                        offline: deviceOffline,
                        // By errorKind too: "Could not verify the cloud AI provider" (no internet
                        // behind Wi-Fi) is a network failure, so the queue timer retries it.
                        networkError: transportFailure,
                        limitOrAuth: isAuthOrQuotaError,
                        // Too long for the cloud: waits for the model, never sent again.
                        modelRequired: transcription.error === ON_DEVICE_MODEL_REQUIRED || transcription.error === AUDIO_TOO_LONG_FOR_CLOUD,
                        // Not readable as audio (or empty, a format it does not take): only Retry sends it.
                        rejected: !transportFailure && isAudioRejected(transcription),
                    })).catch(() => undefined);
                }
                if (yieldedToUser) {
                    console.log('[Transcription] Gave the speech model to the person; the recording stays queued');
                } else if (cloudOff) {
                    // "Cloud AI" is off in Settings and the phone has no speech model:
                    // not an error, one line. The audio waits and goes once it is on.
                    // Said at the start already when that was known then.
                    if (!skippedCloudOff) showToast(t('cloudAI.offSaved', 'Saved as audio · cloud AI is off in Settings'), 4000);
                } else if (deviceOffline) {
                    // Not an error from the user's point of view: the audio is kept,
                    // and transcribed when the network is back.
                    if (LOCAL_WHISPER_ENABLED) {
                        offlineOfferPendingRef.current = true;
                    }
                    showToast(t('voice.savedOffline', 'Saved · text once online'), 4500);
                } else if (transportFailure || isGuestSessionUnavailable(transcription.error)) {
                    // Online, yet the request broke on the way (a dropped connection,
                    // a weak signal): not "no internet". The recording waits as a
                    // pending transcription and is tried again shortly, a few times.
                    // A new guest whose session is still on its way is said so at
                    // once (it used to end silently without text), then retried alike.
                    if (isGuestSessionUnavailable(transcription.error)) {
                        showToast(t('voice.savedConnecting', 'Saved · connecting to Vaulto, text will follow'), 4500);
                    }
                    networkRetryCountRef.current = 0;
                    // Retried quietly; only the final outcome is said.
                    scheduleNetworkRetryRef.current();
                } else if (isAuthOrQuotaError) {
                    // Silent failure for auth/guest errors - audio is still saved
                    console.log('[Transparency] Transcription skipped due to auth/guest status');
                } else if (errorMsg) {
                    console.warn('[Transcription] Failed but audio will be saved:', errorMsg);
                    showPrettyQuotaNotification(transcription.error, 'Transcription Failed');
                }
            }

            // The reminder is set whether or not the note is still open.
            if (spokenReminder) void setSpokenReminder(spokenReminder, currentNoteId, protectedNote || privacy === 'hidden');

            let leftBeforeInsert = false;
            if (ownerId && isTranscriptionSuccess) {
                await saveVoiceRecordingLocal(ownerId, {
                    ...voiceRecording,
                    transcription: rawTranscript,
                    timings: timingsFromTranscription(rawTranscript, transcription),
                });
                setVoiceRecordings(await getVoiceRecordingsLocal(ownerId, currentNoteId));
                const noteWithText = currentNoteId;
                await writeBesideText(`${noteWithText}:transcription`, () => (
                    updateNote(noteWithText, { encrypted_transcription: rawTranscript, has_audio: true })
                ));
                await removeAudioEmbedsForRecording(savedPath);
                // The person left the note (or the screen shows another one) while it was
                // being transcribed: the editor below is gone, and what it "inserts" never
                // reaches the stored note. The words go there directly, or stay queued
                // with the recording for the note to insert when opened; the queue entry
                // goes only once they are in the note's text.
                const hasLeft = !isMounted.current || localNoteIdRef.current !== currentNoteId;
                if (hasLeft && wordsAreIn !== currentNoteId && wordsAreIn !== NOTE_TO_CREATE) {
                    const forNoteAI = !instantChange && !instantList && !insertedPlainTextEarly
                        && shouldUseAgentModeForThisRecording && !shouldBypassAgentForThisRecording;
                    const delivered = await deliverTranscriptAfterLeaving({
                        owner: ownerId,
                        job: { noteId: currentNoteId, recordingId: voiceId, variantId: targetVariantId, micMode: recording.meeting ? 'force_text' : micMode },
                        noteText: instantChange ? cleanDictationIfOn(rawTranscript) : noteText,
                        ...(instantChange ? { change: (stored: Note) => instantNoteChange(stored, rawTranscript, instantTitle, { saidAt: recordingFinishedAt, formatReminder: reminderLine }) } : {}),
                        result: transcription,
                        forNoteAI,
                        updateNoteWith,
                    });
                    console.log(`[Transcription] The note was left before its text went in: ${delivered}`);
                    leftBeforeInsert = true;
                } else {
                    await removePendingTranscription(ownerId, currentNoteId, voiceId);
                    leftBeforeInsert = hasLeft;
                }
            }
            // Keep meeting parts for a restart until every attempted segment returned.
            if (meetingParts && (isTranscriptionSuccess || noSpeech || (!shouldTranscribe && !skippedOffline))) {
                for (const segment of meetingParts) void AudioService.deleteAudioFile(segment).catch(() => undefined);
            }
            if (leftBeforeInsert) return;

            // Some parts of a meeting failed: the rest go in now, with a marker in
            // place of the missing ones; those stay queued and fill it in later.
            if (!isTranscriptionSuccess && recording.meeting && transcription.partial
                && await applyMeetingPartial(voiceId, targetVariantId, transcription, recording.duration, meetingPartialNote()).catch((error) => {
                    console.warn('[Meeting] Partial text not added', error);
                    return false;
                })) {
                const status = targetVariantId === 'original' ? 'Added to Original' : 'Added to Improved';
                setRecordingOutcomeStatus(voiceId, status);
                showVoiceResultStatus(status, voiceId);
                return;
            }

            // 4. STOP IF NO TEXT
            if (!isTranscriptionSuccess) {
                const status = noSpeech
                    ? t('voice.noSpeechDetected', 'No speech · recording saved')
                    : 'Saved recording (no text)';
                setRecordingOutcomeStatus(voiceId, status);
                showVoiceResultStatus(status, voiceId);
                return;
            }

            // "Переименуй заметку в Дача".
            if (instantChange === 'rename') {
                const titleBefore = currentTitleRef.current;
                await renameNoteByVoice(currentNoteId, instantTitle);
                const titleStatus = t('edit.agent.updatedTitle');
                setRecordingOutcomeStatus(voiceId, titleStatus);
                showVoiceResultStatus(titleStatus, voiceId);
                showVoiceEditSummary(
                    t('edit.voiceEdit.renamed', 'Note renamed to “{{title}}”', { title: instantTitle }),
                    () => renameNoteByVoice(currentNoteId, titleBefore),
                );
                return;
            }

            // "Я купил помидоры", "Добавь сыр", "Убери хлеб": the list changes where it is.
            if (instantChange) {
                let contentBeforeTick = '';
                let contentAfterTick = '';
                await setVariantContentWithOptions(targetVariantId, (committed) => {
                    contentBeforeTick = committed;
                    contentAfterTick = applyInstantChange(committed, rawTranscript, { saidAt: recordingFinishedAt, formatReminder: reminderLine }) ?? committed;
                    return contentAfterTick;
                }, { persist: true, updateHistory: true });
                if (contentAfterTick && contentAfterTick !== contentBeforeTick) {
                    const tickStatus = t('edit.agent.updatedChecklist');
                    setRecordingOutcomeStatus(voiceId, tickStatus);
                    showVoiceResultStatus(tickStatus, voiceId);
                    const tickedVersionName = targetVariantId === 'original'
                        ? t('edit.original', 'Original')
                        : voiceEditToolsRef.current.variantDisplayLabels[targetVariantId] || t('edit.improvement', 'Improvement');
                    if (reminderChange) reminderChanged(reminderChange, currentNoteId, protectedNote || privacy === 'hidden');
                    else showVoiceEditSummary(
                        instantChange === 'tick'
                            ? t('edit.voiceEdit.checkedIn', 'Checked off · “{{version}}”', { version: tickedVersionName })
                            : t('edit.voiceEdit.listUpdatedIn', 'List updated · “{{version}}”', { version: tickedVersionName }),
                        () => undoVoiceContentEdit(targetVariantId, contentAfterTick, contentBeforeTick),
                    );
                } else {
                    // The note changed meanwhile and no longer has the item: the words go in.
                    const inserted = await applyPlainTextToVariant(targetVariantId, cleanDictationIfOn(rawTranscript));
                    const status = inserted ? (targetVariantId === 'original' ? 'Added to Original' : 'Added to Improved') : 'Saved recording';
                    setRecordingOutcomeStatus(voiceId, status);
                    showVoiceResultStatus(status, voiceId);
                }
                return;
            }

            // "Список покупок: молоко, хлеб" went in as a checklist above; Undo keeps
            // the words as text instead.
            if (instantList) {
                if (insertedPlainTextEarly && contentBeforeInstantList !== null) {
                    const listedContent = resolveVariantContent(targetVariantId);
                    const asText = buildInsertedTextForVariant(targetVariantId, contentBeforeInstantList, transcribedText);
                    const listStatus = t('edit.voiceEdit.listMade', 'List made');
                    setRecordingOutcomeStatus(voiceId, listStatus);
                    showVoiceResultStatus(listStatus, voiceId);
                    showVoiceEditSummary(listStatus, () => undoVoiceContentEdit(targetVariantId, listedContent, asText));
                } else {
                    setRecordingOutcomeStatus(voiceId, 'Saved recording');
                    showVoiceResultStatus('Saved recording', voiceId);
                }
                if (targetVariantId === 'original' && !cloudNamesNote) {
                    // "Сделай чек-лист: …" is a request, not a name for the note.
                    await applyLocalTitleIfUntitled(instantList.heading || spokenReminder?.task
                        || (looksLikeVoiceCommand(transcribedText) ? instantList.items.join(', ') : transcribedText),
                    contentBeforeInstantList ?? targetVariantContentAtStart);
                }
                if (insertedPlainTextEarly && shouldUseAgentModeForThisRecording) {
                    await executeAgentFlow(transcribedText, {
                        isBackground: true,
                        targetVariantId,
                        recordingId: voiceId,
                        micMode,
                        agentContextContent: contentBeforeInstantList ?? targetVariantContentAtStart,
                        dictationAlreadyApplied: true,
                        agentRoute,
                        localList: true,
                        saidAt: recordingFinishedAt,
                    });
                }
                return;
            }

            if (wasNewNoteCreation && targetVariantId === 'original' && !shouldBypassAgentForThisRecording && shouldUseAgentModeForThisRecording) {
                const inserted = insertedPlainTextEarly
                    ? true
                    : await applyPlainTextToVariant('original', noteText);

                const status = inserted ? 'Added to Original' : 'Saved recording';
                setRecordingOutcomeStatus(voiceId, status);
                showVoiceResultStatus(status, voiceId);
                setRecordingOutcomeStatus(voiceId, 'Processing...');
                await executeAgentFlow(transcribedText, {
                    isBackground: true,
                    targetVariantId: 'original',
                    recordingId: voiceId,
                    micMode,
                    agentContextContent: targetVariantContentAtStart,
                    dictationAlreadyApplied: inserted,
                    agentRoute,
                    saidAt: recordingFinishedAt,
                });
                return;
            }

            if (shouldBypassAgentForThisRecording || !shouldUseAgentModeForThisRecording) {
                const inserted = insertedPlainTextEarly
                    ? true
                    : await applyPlainTextToVariant(targetVariantId, noteText);
                if (inserted) {
                    if (!insertedPlainTextEarly) {
                        registerTranscribedInsertion(noteText);
                    }
                    // Transcribed: the note shows only the text. The audio stays
                    // in the note's recordings (toolbar) to replay or re-transcribe.
                    // A request ("rename it…") left as text would make an odd title.
                    if (targetVariantId === 'original' && !cloudNamesNote && !looksLikeVoiceCommand(transcribedText)) {
                        await applyLocalTitleIfUntitled(transcribedText, targetVariantContentAtStart);
                    }
                    if (recording.meeting) {
                        // Recorded while drawing: notes are written if AI is there, never a sign-in instead.
                        void runMeetingSummaryRef.current(transcribedText, !options.quietSummary);
                    }
                    // Without any voice AI a request ("make a checklist: …") stays
                    // text; say once that signing in (or the phone model) would act on it.
                    if (
                        !recording.meeting
                        // Signing in changes nothing where AI runs only on the phone.
                        && !isOnDeviceAIOnly()
                        && !shouldBypassAgentForThisRecording
                        && shouldHintAiForRequest({
                            transcript: transcribedText,
                            signedIn: isAuthenticated && !isGuest,
                            agentAvailable: agentRoute !== null,
                            alreadyHinted: guestRequestHintShown,
                        })
                    ) {
                        guestRequestHintShown = true;
                        void setMicHintSeen('guestRequestHint');
                        // Lists, renaming and reminders already worked without an account.
                        showAgentNotice({
                            kind: 'aiHint',
                            message: t('edit.agent.guestRequestHintEdit', 'Sign in to rewrite notes by voice'),
                        });
                    } else if (!recording.meeting && !shouldBypassAgentForThisRecording && looksLikeVoiceCommand(transcribedText)
                        && countChecklistItems(targetVariantContentAtStart) > 0) {
                        // Said to a list and not understood: never leave them sure it was done.
                        showToast(t('voice.notDone', 'Didn’t catch what to do · kept your words as text'), 4000);
                    }
                    const status = targetVariantId === 'original' ? 'Added to Original' : 'Added to Improved';
                    setRecordingOutcomeStatus(voiceId, status);
                    showVoiceResultStatus(status, voiceId);
                } else {
                    const status = 'Saved recording';
                    setRecordingOutcomeStatus(voiceId, status);
                    showVoiceResultStatus(status, voiceId);
                }
                return;
            }

            if (!insertedPendingEarly && !insertedPlainTextEarly) {
                insertedPendingEarly = await insertPendingTranscriptionToVariant(targetVariantId, voiceId, noteText);
            }

            setRecordingOutcomeStatus(voiceId, 'Processing...');
            await executeAgentFlow(transcribedText, {
                isBackground: true,
                targetVariantId,
                recordingId: voiceId,
                micMode,
                dictationAlreadyApplied: false,
                agentRoute,
                saidAt: recordingFinishedAt,
            });
        } catch (error) {
            console.error('[NoteEditScreen] Recording flow failed:', error);
            setErrorMessage(getErrorMessage(error, t('voice.finishError')));
            setErrorShowSettingsAction(false);
            setErrorModalVisible(true);
        } finally {
            if (earlyTranscribingShown) setTrackedIsTranscribing(false);
            setIncomingRecordingDuration(null);
            if (intakeAwaitingNoteRef.current === intakeKey) intakeAwaitingNoteRef.current = null;
            // Not finished here (an error midway): the next start finishes it from the journal.
            if (intakeKey) releaseIntake(intakeKey);
            releaseRecordingLock?.();
            releaseHeldInNote();
            endKeepAlive();
            recordingFlowsInFlightRef.current--;
            setIsRecordingFlowActive(recordingFlowsInFlightRef.current > 0);
            // Once unlocked: the background retry takes it up when the person's recording is done.
            if (yieldedToUser) void requestPendingTranscriptionRetry('resume');
        }
    };

    const handleInstructionRecordingFinish = async (recording: AudioRecording) => {
        setShowVoiceRecorder(false);
        // Don't close AI modal, just fill the input

        // Show local loading state if needed, or re-use isTranscribing but that shows a global spinner
        // Let's use isAIProcessing to block interaction while transcribing instruction
        const provider = await getEffectiveAIProvider();
        if ((!isAuthenticated || isGuest) && provider === 'vaulto_ai' && !isProtectedRef.current) {
            setShowTranscriptionAuthModal(true);
            await AudioService.deleteAudioFile(recording.uri).catch(() => undefined);
            setIsRecordingInstruction(false);
            return;
        }
        setTrackedIsAIProcessing(true);

        try {
            const transcription = await transcribeAudio(recording.uri, undefined, { onDeviceOnly: isProtectedRef.current });
            await AudioService.deleteAudioFile(recording.uri);

            if (transcription.success && transcription.text) {
                setCustomInstruction(transcription.text);
            } else if (isCloudOff(transcription)) {
                // Cloud AI is off in Settings: one line, the field stays to type in.
                showToast(t('cloudAI.offError', 'Cloud AI is off in Settings.'), 3500);
            } else {
                showPrettyQuotaNotification(
                    transcription.error,
                    getErrorMessage(transcription.error, 'Could not recognize speech')
                );
            }
        } catch (error) {
            console.error('Instruction transcription failed:', error);
            showPrettyQuotaNotification(error, 'Failed to transcribe instruction');
        } finally {
            setTrackedIsAIProcessing(false);
            setIsRecordingInstruction(false);
        }
    };

    const handleApplyCustomInstruction = () => {
        if (!customInstruction.trim()) return;

        const customOption: AIImprovementOption = {
            id: 'custom_instruction',
            label: 'Custom Instruction',
            icon: 'edit',
            prompt: ensureTemplateHasPlaceholder(customInstruction),
            isCustom: true
        };

        handleAIImprovement(customOption);
    };

    const handleVoiceInstructionStart = async () => {
        const provider = await getEffectiveAIProvider();
        if ((!isAuthenticated || isGuest) && provider === 'vaulto_ai' && !isProtectedRef.current) {
            setShowTranscriptionAuthModal(true);
            return;
        }
        setIsRecordingInstruction(true);
        setShowCustomInput(true);
        setShowVoiceRecorder(true);
    };

    /** The recording whose words are open in the list. */
    const [openRecordingId, setOpenRecordingId] = useState<string | null>(null);
    const openRecordingTextView = (recording: VoiceRecording) => {
        if (timingSources.some((source) => source.recordingId === recording.id)) {
            void openListenSheet(recording);
            return;
        }
        // In the list itself: a second sheet over this one never showed on iOS and
        // left the note deaf to touches.
        setOpenRecordingId((open) => (open === recording.id ? null : recording.id));
    };

    /**
     * Ends the current dictation session. Whisper re-emits the whole transcript on
     * every update, so only the final one is written to the note.
     */
    const stopRealtimeDictation = useCallback(async (persist: boolean) => {
        const stop = realtimeDictationStopRef.current;
        const session = dictationSessionRef.current;
        if (!stop && !session) {
            return;
        }

        realtimeDictationStopRef.current = null;
        dictationSessionRef.current = null;
        setIsRealtimeDictating(false);

        if (stop) {
            await stop().catch(() => undefined);
        }

        if (persist && session?.latestTranscript) {
            // The last preview write is ahead in the same per-variant queue;
            // its result is what this final write is deduped and saved against.
            await session.lastPreviewWrite;
            // The same as a recording: a said list becomes one, "add cheese" adds it.
            const instant = instantVoicePass(session.latestTranscript, session.baseText, {
                cleanup: getDictationCleanupEnabledCached(),
                structure: getVoiceCommandsEnabledCached(),
                formatReminder: (reminder) => spokenReminderLine(reminder, i18n.language),
            });
            const structured = instant.kind === 'tick' || instant.kind === 'edit'
                ? instant.content
                // "Переименуй заметку в Дача": the words were only shown while they were said.
                : instant.kind === 'rename' && localNoteIdRef.current
                    ? session.baseText
                : instant.kind === 'text' && instant.list
                    ? buildInsertedTextForVariant(session.variantId, session.baseText, instant.noteText)
                    : composeDictatedContent(session.baseText, session.latestTranscript);
            await setVariantContentWithOptions(session.variantId, structured, { persist: true });
            const noteId = localNoteIdRef.current;
            if (instant.kind === 'rename' && noteId) await renameNoteByVoiceRef.current?.(noteId, instant.title);
            if ((instant.kind === 'text' || instant.kind === 'edit') && instant.reminder && noteId) spokenReminderRef.current?.(instant.reminder, noteId);
        }
    }, [buildInsertedTextForVariant, setVariantContentWithOptions]);

    const startRealtimeDictationSession = useCallback(async () => {
        const hasPermission = await AudioService.requestPermissions();
        if (!hasPermission) {
            showMicPermissionDenied();
            return;
        }

        const variantId = activeVariantIdRef.current;
        const session = {
            variantId,
            baseText: resolveVariantContent(variantId) || '',
            latestTranscript: '',
            lastPreviewWrite: null as Promise<boolean> | null,
        };
        dictationSessionRef.current = session;
        // Record the text as it was before dictating, so Undo can take the
        // dictated words back out (dictation writes once, when it stops).
        const history = variantHistories.current[variantId];
        if (!history || history.history[history.index]?.content !== session.baseText) {
            updateHistoryImmediate(currentTitleRef.current, session.baseText, variantId);
        }
        setIsRealtimeDictating(true);

        try {
            const storedLanguage = await getTranscriptionLanguage();
            const job = await startRealtimeDictation({
                language: storedLanguage,
                onTranscript: (text) => {
                    const current = dictationSessionRef.current;
                    if (current !== session) return;
                    session.latestTranscript = text;
                    // Live preview only: the note is written once, when dictation
                    // stops. Not discarded either: the write joins the variant's
                    // queue and is tracked here, so stopping follows it and a
                    // failure is logged, not unhandled.
                    session.lastPreviewWrite = setVariantContentWithOptions(
                        session.variantId,
                        composeDictatedContent(session.baseText, text),
                        { persist: false, updateHistory: false },
                    ).catch((error) => {
                        console.warn('[NoteEditScreen] Dictation preview write failed:', error);
                        return false;
                    });
                },
                onEnd: (error) => {
                    void stopRealtimeDictation(true);
                    if (error) {
                        appAlert(
                            t('edit.dictation.errorTitle', 'Dictation Error'),
                            error,
                        );
                    }
                },
            });
            if (dictationSessionRef.current !== session) {
                // Stopped while the engine was still starting up - do not leave the mic on.
                void job.stop();
                return;
            }
            realtimeDictationStopRef.current = job.stop;
        } catch (e: any) {
            dictationSessionRef.current = null;
            setIsRealtimeDictating(false);
            const msg = e?.message || '';
            if (msg.includes('is not downloaded') || msg.includes('download')) {
                setShowLocalWhisperModal(true);
            } else {
                appAlert(
                    t('edit.dictation.errorTitle', 'Dictation Error'),
                    msg || t('edit.dictation.startFailed', 'Failed to start dictation'),
                );
            }
        }
    }, [resolveVariantContent, setVariantContentWithOptions, stopRealtimeDictation, t]);

    // The rich editor is memoised, so these have to keep a stable identity;
    // inline arrows here would re-render the WebView host on every screen render.
    const handleVisualSelectionChange = useCallback((selection: { start: number; end: number }) => {
        visualSelectionRef.current = selection;
    }, []);

    // Tiptap refocuses the editor while applying a checkbox toggle, and that
    // focus report can arrive after the idle-toggle signal below.
    const ignoreEditorFocusUntilRef = useRef(0);
    const handleVisualEditorFocus = useCallback(() => {
        if (Date.now() < ignoreEditorFocusUntilRef.current) {
            editorRef.current?.blur();
            return;
        }
        if (!visualEditorFocusedRef.current) typedSinceFocusRef.current = false;
        visualEditorFocusedRef.current = true;
        setIsEditing(true);
    }, []);

    const handleVisualEditorBlur = useCallback(() => {
        visualEditorFocusedRef.current = false;
        takeStoredTextRef.current();
    }, []);

    // Ticking a checkbox while reading is not a request to start editing.
    const handleChecklistToggledWhileIdle = useCallback(() => {
        ignoreEditorFocusUntilRef.current = Date.now() + 600;
        visualEditorFocusedRef.current = false;
        Keyboard.dismiss();
        setIsEditing(false);
    }, []);

    const handleFormat = useCallback(async (type: MarkdownFormatType) => {
        if (type === 'draw') {
            await handleNewDrawing();
            return;
        }
        if (type === 'dictate') {
            if (isRealtimeDictating) {
                await stopRealtimeDictation(true);
                return;
            }
            // Live dictation runs on the device's speech model. Without it the mic
            // records and the words go into the note as they are, transcribed the
            // usual way: asking for a 148 MB download first left the button useless.
            const modelReady = LOCAL_WHISPER_ENABLED
                && !!(await getLocalWhisperModelStatus().catch(() => null))?.isDownloaded;
            if (!modelReady) {
                openVoiceRecorderForMode('agent');
                return;
            }
            await startRealtimeDictationSession();
            return;
        }
        editorRef.current?.handleFormat(type);
    }, [handleNewDrawing, isRealtimeDictating, openVoiceRecorderForMode, startRealtimeDictationSession, stopRealtimeDictation]);

    // Leaving the screen must not leave the microphone and the Whisper job running.
    useEffect(() => {
        return () => {
            void realtimeDictationStopRef.current?.();
            realtimeDictationStopRef.current = null;
            dictationSessionRef.current = null;
        };
    }, []);

    const handleCheckPress = useCallback(() => {
        setIsColorPickerVisible(false);
        setIsEditing(false);

        const save = () => {
            void saveThenProceed(
                () => prepareEditorSnapshotForExit().then(() => saveNote()),
                () => undefined,
                (error) => showSaveFailedAlert(error, save),
            );
        };
        save();
    }, [prepareEditorSnapshotForExit, saveNote, showSaveFailedAlert]);

    /**
     * Runs one improvement request and returns the text to apply, or null when the
     * model reports nothing worth changing. Does not touch the note.
     */
    const generateImprovement = useCallback(async (
        option: AIImprovementOption,
        sourceText: string,
        guestFeature?: GuestAiFeature,
    ): Promise<string | null> => {
        const controller = new AbortController();
        improvementAbortRef.current = controller;
        if (option.id !== 'meeting') leaveAbortRef.current = controller;
        const improvedText = await improveText(sourceText, option, {
            onDeviceOnly: isProtectedRef.current,
            signal: controller.signal,
            guestFeature,
            // A long note on a small model goes in parts: the pill counts them.
            onProgress: (part, parts) => setActiveImprovementTask((task) => (task && !controller.signal.aborted
                ? { ...task, text: `${task.text.replace(/ \d+\/\d+$/, '')} ${part}/${parts}` }
                : task)),
        }).catch((error) => { throw controller.signal.aborted ? stoppedError() : error; });
        // Stopped with the answer already on its way.
        if (controller.signal.aborted) throw stoppedError();
        if (guestFeature) await noteAiResult();

        if (optionExpectsJson(option)) {
            try {
                let jsonString = improvedText;
                const jsonStart = improvedText.indexOf('{');
                const jsonEnd = improvedText.lastIndexOf('}');
                if (jsonStart !== -1 && jsonEnd !== -1) {
                    jsonString = improvedText.substring(jsonStart, jsonEnd + 1);
                }
                const jsonRes = JSON.parse(jsonString);

                if (jsonRes.is_correct) {
                    return null;
                }
                // `corrected_text` covers models that hallucinate the older key name.
                const fixed = jsonRes.fixed_text || jsonRes.corrected_text;
                if (typeof fixed === 'string' && fixed.trim()) {
                    return areTextsEquivalent(sourceText, fixed) ? null : fixed;
                }
                return null;
            } catch (e) {
                // Not JSON after all. Only reuse the raw answer when it actually
                // differs from the source, so chatty replies cannot corrupt the note.
                console.warn('Failed to parse grammar correction JSON', e);
                return areTextsEquivalent(sourceText, improvedText) ? null : improvedText;
            }
        }

        return areTextsEquivalent(sourceText, improvedText) ? null : improvedText;
    }, [noteAiResult]);

    const handleAIImprovement = async (option: AIImprovementOption) => {
        setShowAIModal(false);
        setTrackedIsAIProcessing(true);
        setActiveImprovementTask({
            id: 'improvement-' + Date.now(),
            text: getLocalizedPresetLabel(option, t) || t('edit.improvePreview.working'),
            isTranscribing: false,
            kind: 'improvement',
        });
        // The version the preset runs on: the one shown as "Based on" (by default
        // the one being read). A version deleted meanwhile falls back to the original.
        const variantAtRequestStart = defaultImproveSource(
            improveSource,
            visibleImprovements.map((imp: any) => imp.id),
        );
        try {
            const sourceRichText = variantAtRequestStart === activeVariantIdRef.current
                ? content
                : resolveVariantContent(variantAtRequestStart);
            // Checklist state stays visible to the model ("keep only what is not done").
            const sourceText = richContentToTaskAwarePlainText(sourceRichText).trim();
            if (!sourceText) {
                appAlert(t('edit.improvePreview.title'), t('edit.improvePreview.emptyText'));
                return;
            }

            const finalText = await generateImprovement(option, sourceText, 'improve');
            if (finalText === null) {
                showToast(
                    optionExpectsJson(option)
                        ? `✨ ${t('edit.improvePreview.grammarPerfect')}`
                        : t('edit.improvePreview.noChanges'),
                    3000
                );
                return;
            }

            // Nothing is written yet: the user reviews the result and decides.
            setImprovementPreview({
                option,
                sourceText,
                resultText: finalText,
                variantId: variantAtRequestStart,
            });
        } catch (error: any) {
            if (isStopped(error)) return;
            if (askAiSignInAfterRefusal(error, 'improve', () => openImproveRef.current())) return;
            const prettyMessage = getErrorMessage(error, 'Failed to improve text. Check AI settings.');
            showPrettyQuotaNotification(error, prettyMessage);
        } finally {
            setTrackedIsAIProcessing(false);
            setActiveImprovementTask(null);
        }
    };

    /** Persists an improvement the user accepted in the preview. */
    const commitImprovement = async (
        option: AIImprovementOption,
        finalText: string,
        variantAtRequestStart: string,
    ): Promise<boolean> => {
        finalText = normalizeModelMarkdownForEditor(finalText);
        // Switching to the new version replaces the visible text on purpose;
        // the dictation guard must not read that as lost text.
        clearTranscribedInsertionExpectation();
        setTrackedIsAIProcessing(true);
        try {
            // Wait for any pending creation to finish
            while (isCreatingNote.current) {
                await new Promise(r => setTimeout(r, 100));
            }

            // The ref: a meeting summary runs right after the note was created.
            let targetNoteId = localNoteIdRef.current || localNoteId;
            if (!targetNoteId) {
                const newNote = await createNote({
                    title,
                    content: content,
                    storage_scope: storageScope,
                    is_protected: isProtectedRef.current,
                    privacy,
                });
                targetNoteId = newNote.id;
                setLocalNoteId(newNote.id);
                localNoteIdRef.current = newNote.id;
                syncTrackedProcessingToNote(newNote.id);
                bindCreatedDraftToRoute(newNote.id);
                lastSavedTitle.current = title;
                lastSavedContent.current = stripAudioEmbedsFromRichContent(content);
                openTextsRef.current.original = openTextOf({ title, content });
                await handleCreatedNoteAutoScale(newNote.id, content);
            } else if (activeVariantIdRef.current === 'original') {
                await saveNote();
            } else {
                await saveImprovementDraft();
            }

            if (!targetNoteId) {
                throw new Error('Failed to resolve note ID for improvement');
            }

            // Check if we're on the original note or a child variant
            console.log('[NoteEditScreen] Applying improvement');

            // Every accepted result becomes a new version; the source is never overwritten.
            // Meeting notes start with a "Summary" heading; name them by the
            // note's own title, or "Meeting · <date>".
            const meetingTitle = option.id === 'meeting'
                ? ((title || existingNote?.title || '').trim() || t('meeting.title', 'Meeting · {{date}}', {
                    date: new Date().toLocaleString(i18n.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }),
                }))
                : '';
            // A custom instruction names its version after itself ("Translate to
            // Spanish"): the title is encrypted like the content, the label stays
            // the step name. Other versions carry the note's title (the editor
            // shows the note's anyway).
            const customName = option.id === 'custom_instruction'
                ? customInstructionVersionName(option.prompt)
                : '';
            const improvementTitle = customName
                ? markUserVariantName(customName)
                : (meetingTitle || title || existingNote?.title || '').trim();
            const sourceStepLabel = variantAtRequestStart === 'original'
                ? ''
                : storedStepLabelOf(noteImprovements.find((imp) => imp.id === variantAtRequestStart), aiOptionsById);
            const improvementLabel = buildLineageLabel(sourceStepLabel, englishStepName(option));
            const improvement = await createImprovement(targetNoteId, {
                content: finalText,
                title: improvementTitle,
                label: improvementLabel || undefined,
                optionId: option.id,
            });
            rememberVersionSource(improvement.id, variantAtRequestStart);
            improvementDraftsRef.current[improvement.id] = finalText;
            improvementSavedRef.current[improvement.id] = finalText;
            improvementTitleDraftsRef.current[improvement.id] = improvementTitle;
            improvementTitleSavedRef.current[improvement.id] = improvementTitle;
            // A new version starts with a clean history (Undo off), as one that is
            // switched to does; the editor's echo of this text is not a step.
            variantHistories.current[improvement.id] = {
                history: [{ title: improvementTitle, content: finalText }],
                index: 0
            };
            expectHistoryEcho(improvement.id);
            loadedWithTextRef.current.add(improvement.id);

            setActiveVariantId(improvement.id);
            activeVariantIdRef.current = improvement.id;
            optimisticActiveVariant.current = improvement.id;
            setTitle(improvementTitle);
            currentTitleRef.current = improvementTitle;
            setContent(finalText);
            currentContentRef.current = finalText;
            setReparseTrigger(prev => prev + 1);
            // Persist active variant asynchronously after optimistic switch to avoid UI fallback flicker.
            await setActiveVariant(targetNoteId, improvement.id);

            // Refresh profile to update balance in UI after deduction
            refreshProfile?.().catch(() => {});
            return true;
        } catch (error: any) {
            if (isLocalSaveError(error)) {
                // The result exists nowhere else: kept here while the person frees
                // space, not asked of the AI again.
                haptics.warning();
                appAlert(t('edit.saveFailed.title', 'Not saved'), getErrorMessage(error), [
                    { text: t('edit.saveFailed.retry', 'Try again'), onPress: () => { void commitImprovement(option, finalText, variantAtRequestStart); } },
                    { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                ]);
                return false;
            }
            const prettyMessage = getErrorMessage(error, 'Failed to improve text. Check AI settings.');
            showPrettyQuotaNotification(error, prettyMessage);
            return false;
        } finally {
            setTrackedIsAIProcessing(false);
            setActiveImprovementTask(null);
        }
    };

    // Deliberately not memoized: commitImprovement closes over note state that can
    // change while the preview is open, and a stale closure would write the wrong note.
    const handlePreviewAccept = async () => {
        const preview = improvementPreview;
        if (!preview) return;
        setShowPreviewCompare(false);
        setImprovementPreview(null);
        await commitImprovement(preview.option, preview.resultText, preview.variantId);
    };

    const handlePreviewDiscard = useCallback(() => {
        setShowPreviewCompare(false);
        setImprovementPreview(null);
    }, []);

    const handlePreviewRetry = useCallback(async () => {
        const preview = improvementPreview;
        if (!preview) return;

        setIsPreviewRegenerating(true);
        try {
            const nextText = await generateImprovement(preview.option, preview.sourceText, 'improve');
            if (nextText === null) {
                setImprovementPreview(null);
                showToast(t('edit.improvePreview.noChanges'), 3000);
                return;
            }
            setImprovementPreview({ ...preview, resultText: nextText });
            refreshProfile?.().catch(() => {});
        } catch (error: any) {
            if (isStopped(error)) return;
            const refused = guestAiRefusedReason(error);
            if (refused) {
                // Said over the preview, which stays: its text is not saved anywhere yet.
                setGuestAiLeft((shown) => (refused === 'paused' ? shown : 0));
                const why = guestAiReasonTextRef.current({ reason: refused });
                appAlert(why?.title ?? t('alerts.aiLockedTitle', 'Sign in to use AI — it’s free'), why?.text ?? t('alerts.aiLockedText', 'Vaulto AI works with a free account. AI on this device works without one.'));
                return;
            }
            showPrettyQuotaNotification(
                error,
                getErrorMessage(error, 'Failed to improve text. Check AI settings.')
            );
        } finally {
            setIsPreviewRegenerating(false);
        }
    }, [improvementPreview, generateImprovement, refreshProfile, t]);

    const handleReorderEnd = async (data: AIImprovementOption[]) => {
        setAiOptions(data);
        await saveImprovementOptions(data);
    };

    const handleDeletePrompt = (id: string) => {
        appAlert(
            t('alerts.deletePromptTitle', 'Delete this prompt?'),
            t('alerts.deletePromptText', 'It will be removed from your list.'),
            [
                { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                {
                    text: t('common.delete', 'Delete'),
                    style: 'destructive',
                    onPress: async () => {
                        const updated = aiOptions.filter(opt => opt.id !== id);
                        setAiOptions(updated);
                        await saveImprovementOptions(updated);
                    }
                }
            ]
        );
    };

    const handleCreatePrompt = async () => {
        if (!newPromptTitle.trim() || !newPromptTemplate.trim()) {
            return;
        }

        const preparedTemplate = ensureTemplateHasPlaceholder(newPromptTemplate.trim());

        const newOption: AIImprovementOption = {
            id: `custom-${Date.now()}`,
            label: newPromptTitle.trim(),
            prompt: preparedTemplate,
            icon: newPromptIcon,
            isCustom: true,
        };

        const updated = [...aiOptions, newOption];
        setAiOptions(updated);
        await saveImprovementOptions(updated);
        closePromptBuilder();
    };

    const templateWithPlaceholder = useMemo(
        () => ensureTemplateHasPlaceholder(newPromptTemplate),
        [newPromptTemplate]
    );

    const renderTemplateWithPlaceholder = (template: string) => {
        if (!template.trim()) {
            return <Text style={styles.promptPreviewPlaceholder}>{t('edit.promptTextPlaceholder', 'Prompt text')}</Text>;
        }

        const normalized = ensureTemplateHasPlaceholder(template);
        if (normalized.includes('{text}')) {
            const segments = normalized.split(/{text}/gi);
            return (
                <Text style={styles.promptPreviewText}>
                    {segments.map((segment, index) => (
                        <React.Fragment key={`${segment} - ${index} `}>
                            {segment.length > 0 && <Text style={styles.promptPreviewText}>{segment}</Text>}
                            {index < segments.length - 1 && (
                                <Text style={styles.promptPlaceholderToken}>{'{text}'}</Text>
                            )}
                        </React.Fragment>
                    ))}
                </Text>
            );
        }

        return <Text style={styles.promptPreviewText}>{normalized}</Text>;
    };

    const renderPromptPreview = () => renderTemplateWithPlaceholder(templateWithPlaceholder);
    const renderOptionPrompt = (prompt: string) => {
        const normalized = ensureTemplateHasPlaceholder(prompt);
        const segments = normalized.split(/{text}/gi);
        return (
            <Text style={styles.aiOptionPrompt} numberOfLines={1}>
                {segments.map((segment, index) => (
                    <React.Fragment key={`${segment} - ${index} `}>
                        {segment.length > 0 && <Text style={styles.aiOptionPrompt}>{segment}</Text>}
                        {index < segments.length - 1 && <Text style={styles.promptPlaceholderToken}>{'{text}'}</Text>}
                    </React.Fragment>
                ))}
            </Text>
        );
    };

    const closePromptBuilder = () => {
        setShowPromptBuilder(false);
        setNewPromptTemplate('');
        setNewPromptTitle('');
        setNewPromptIcon(ICON_CHOICES[0]);
    };

    // Format date for display
    const contentDate = existingNote ? contentDateOf(existingNote) : '';
    const dateStr = contentDate
        ? new Date(contentDate).toLocaleString(i18n.language, {
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        })
        : new Date().toLocaleString(i18n.language, {
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });

    const plainContent = editMode === 'visual' ? visualPlainText : richContentToPlainText(content);
    const canUseAI = plainContent.length > 0;
    const guestAiLine = guestAiLeft === null ? null : t('guestAi.left', 'Free AI without an account: {{left}} left', { left: guestAiLeft });
    const aiAuthReasonText = guestAiReasonText(aiAuthReason);
    const effectiveStorageScope: StorageScope = normalizeScope(storageScope);
    const canShareOrExport = effectiveStorageScope !== 'local_only' && !isProtected;
    const agentNoticeActions: InlineNoticeAction[] = [];
    if (agentNotice?.kind === 'offer') {
        agentNoticeActions.push({
            label: t('edit.onDeviceOffer.download', 'Download'),
            onPress: () => {
                dismissAgentNotice();
                setWhisperModalPurpose('offline');
                setShowLocalWhisperModal(true);
            },
        });
    } else if (agentNotice?.kind === 'voiceEdit') {
        agentNoticeActions.push({
            label: t('edit.versions.undo', 'Undo'),
            onPress: () => {
                const undo = voiceEditUndoRef.current;
                voiceEditUndoRef.current = null;
                dismissAgentNotice();
                haptics.selection();
                void undo?.().catch((error) => console.warn('[NoteEditScreen] Voice edit undo failed', error));
            },
        });
    } else if (agentNotice?.kind === 'aiHint') {
        agentNoticeActions.push({
            label: t('auth.signIn', 'Sign in'),
            onPress: () => {
                dismissAgentNotice();
                navigation.navigate('SignIn');
            },
        });
    } else if (agentNotice?.kind === 'limit' && isAuthenticated && !isGuest && !user?.is_pro && (user?.plan || '').toLowerCase() !== 'pro') {
        agentNoticeActions.push({
            label: t('aux.upgrade', 'Upgrade'),
            onPress: () => {
                dismissAgentNotice();
                (navigation as any).navigate('Paywall');
            },
        });
    }
    const floatingMicBottomOffset = editMode === 'visual' && (keyboardVisibleState || isColorPickerVisible)
        ? (keyboardVisibleState ? keyboardHeight : insets.bottom) + toolbarHeight + FLOATING_MIC_KEYBOARD_GAP
        : FLOATING_MIC_BASE_BOTTOM_OFFSET;
    // Reserve scroll room below the content so the last line can always be
    // scrolled into view. The editor WebView/TextInput stays full-height while the
    // keyboard overlays it (edge-to-edge + adjustResize is a no-op on Android 15),
    // so when the keyboard is open we must add its height plus the docked toolbar
    // height; when it's closed we only need to clear the Android nav bar.
    // Visual mode owns the WebView padding on both platforms (the CSS wins over
    // Tentap's inline keyboard padding), so iOS visual also needs the keyboard
    // height. iOS raw mode is lifted by KeyboardAvoidingView, so only the
    // toolbar clearance is reserved there.
    const editorKeyboardInset = Platform.OS === 'android' || editMode === 'visual'
        ? keyboardHeight
        : 0;
    const editorContentBottomPadding = Math.round(
        keyboardVisibleState
            ? editorKeyboardInset
                + toolbarHeight
                + EDITOR_CONTENT_BOTTOM_GAP
            : insets.bottom
                + (isColorPickerVisible ? FLOATING_MIC_TOOLBAR_HEIGHT : 0)
                + EDITOR_CONTENT_BOTTOM_GAP
    );
    const aiIndicatorVisible = isAIProcessing || queueLength > 0 || activeAITasks.length > 0
        || isTranscribing || !!activeImprovementTask;
    // Native alerts cannot be observed here; every editor-owned blocking sheet
    // can. Keep transient state intact, but do not stack it over those sheets.
    const blockingModalVisible = Boolean(
        improvementPreview
        || showPreviewCompare
        || showAIModal
        || showPromptBuilder
        || showMenu
        || showShareSheet
        || tasksSheet.visible
        || listenSheet.visible
        || showVersionsSheet
        || renameTarget
        || showCompareVersions
        || drawingDocument
        || recordingToDelete
        || errorModalVisible
        || showTranscriptionAuthModal
        || showAiAuthModal
        || showVoiceRecorder
        || showLocalWhisperModal
        || showRecordingsList
        || showAppearanceModal
        || isLimitSheetOpen()
    );
    const transientResultSurface = editorTransientResultSurface({
        undoMessage,
        slowDeviceHint,
        toastMessage,
        inlineNoticeMessage: agentNotice?.message ?? null,
        blockingModalVisible,
    });
    const audioShareNoticeVisible = preparingAudioShare && !blockingModalVisible && transientResultSurface === null;

    // Handle initial recording passed from navigation
    useEffect(() => {
        if (route.params?.initialRecording) {
            // Shared audio is always plain text.
            const micMode: MicInputMode = route.params.initialDictateOnly ? 'force_text' : 'agent';
            // Shared audio: the service held since the share is handed over.
            handleRecordingFinish(route.params.initialRecording, route.params.initialTranscribe ?? true, micMode, {
                adoptSharedHold: hasSharedAudioKeepAlive(route.params.initialRecording.uri),
            });
            // Clear the params to prevent double execution (e.g. from StrictMode or navigation updates)
            updateRouteParamsIfCurrent({ initialRecording: undefined, initialTranscribe: undefined, initialDictateOnly: undefined });
        }
    }, [handleRecordingFinish, route.params?.initialRecording, route.params?.initialTranscribe, route.params?.initialDictateOnly, updateRouteParamsIfCurrent]);

    // "Handwritten note" (list, launcher shortcut): the blank drawing opens at once.
    useEffect(() => {
        if (!route.params?.initialDrawing || !DRAWING_ENABLED || editMode !== 'visual') return;
        updateRouteParamsIfCurrent({ initialDrawing: undefined });
        void handleNewDrawing();
    }, [editMode, handleNewDrawing, route.params?.initialDrawing, updateRouteParamsIfCurrent]);

    useEffect(() => {
        const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
        const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

        let keyboardShownAt = 0;
        const showSub = Keyboard.addListener(showEvent, (event) => {
            keyboardShownAt += 1;
            if (visualKeyboardHideTimeoutRef.current) {
                clearTimeout(visualKeyboardHideTimeoutRef.current);
                visualKeyboardHideTimeoutRef.current = null;
            }

            const keyboardFrame = event.endCoordinates;
            let measuredKeyboardHeight = keyboardFrame?.height || 0;
            if (typeof keyboardFrame?.screenY === 'number') {
                measuredKeyboardHeight = Platform.OS === 'android'
                    ? Math.max(0, Dimensions.get('screen').height - keyboardFrame.screenY)
                    // iOS reports the frame in window coordinates, so only the part
                    // that overlaps the window counts: an iPad Stage Manager window
                    // need not reach the bottom of the screen, and with a hardware
                    // keyboard the frame is mostly off-screen (only the shortcut bar
                    // shows). Measured here, not in render: re-rendering this screen
                    // on window-size changes drops editor focus during rotation.
                    : Math.min(measuredKeyboardHeight, Math.max(0, Dimensions.get('window').height - keyboardFrame.screenY));
            }

            keyboardVisibleRef.current = true;
            setKeyboardVisibleState(true);
            setKeyboardHeight(measuredKeyboardHeight);
            setIsEditing(true);
        });
        // iOS: re-measure once the keyboard has settled. If a rotation's window-size
        // update reached JS after keyboardWillShow, the first measure used the old
        // window; an unchanged value does not re-render.
        const didShowSub = Platform.OS === 'ios'
            ? Keyboard.addListener('keyboardDidShow', (event) => {
                const keyboardFrame = event.endCoordinates;
                if (!keyboardVisibleRef.current || typeof keyboardFrame?.screenY !== 'number') return;
                setKeyboardHeight(Math.min(keyboardFrame.height || 0, Math.max(0, Dimensions.get('window').height - keyboardFrame.screenY)));
            })
            : null;
        let passingTimer: ReturnType<typeof setTimeout> | null = null;
        const onHide = () => {
            if (passingTimer) clearTimeout(passingTimer);
            passingTimer = null;
            // It comes back at once: the toolbar stays where it is.
            if (Platform.OS === 'ios' && editorRef.current?.isKeyboardPassingOver?.()) {
                const shown = keyboardShownAt;
                passingTimer = setTimeout(() => { if (keyboardShownAt === shown) onHide(); }, 500);
                return;
            }
            keyboardVisibleRef.current = false;
            // Android's Back closes the keyboard and leaves the page focused.
            typedSinceFocusRef.current = false;
            takeStoredTextRef.current();
            setKeyboardVisibleState(false);
            setKeyboardHeight(0);

            if (visualKeyboardHideTimeoutRef.current) {
                clearTimeout(visualKeyboardHideTimeoutRef.current);
            }

            if (editMode === 'visual') {
                visualKeyboardHideTimeoutRef.current = setTimeout(() => {
                    visualKeyboardHideTimeoutRef.current = null;
                    if (!keyboardVisibleRef.current && !isColorPickerVisible && !visualEditorFocusedRef.current) {
                        setIsEditing(false);
                    }
                }, 120);
                return;
            }

            if (!isColorPickerVisible) {
                setIsEditing(false);
            }
        };
        const hideSub = Keyboard.addListener(hideEvent, onHide);

        return () => {
            if (passingTimer) clearTimeout(passingTimer);
            if (visualKeyboardHideTimeoutRef.current) {
                clearTimeout(visualKeyboardHideTimeoutRef.current);
                visualKeyboardHideTimeoutRef.current = null;
            }
            showSub.remove();
            didShowSub?.remove();
            hideSub.remove();
        };
    }, [editMode, isColorPickerVisible]);

    // Returns whether recognition finished (including a successful empty answer). `silent` (the automatic retry
    // once the network is back) shows no error: the recording simply stays queued.
    const handleRetryTranscription = async (recording?: VoiceRecording, options: RetryTranscriptionOptions = {}): Promise<boolean> => {
        // From the tap on: the banner stops offering Retry for this recording
        // while the checks before "Transcribing…" run, and until its text is in.
        const releaseHeldInNote = recording ? holdRecordingInNote(recording.id) : null;
        try {
            return await retryTranscriptionNow(recording, getVoiceCommandsEnabledCached() ? options : { ...options, micMode: 'force_text' });
        } finally {
            releaseHeldInNote?.();
        }
    };
    const retryTranscriptionNow = async (recording?: VoiceRecording, options: RetryTranscriptionOptions = {}): Promise<boolean> => {
        const targetRecording = recording
            || voiceRecordings.find((rec) => rec.id === playingRecordingId)
            || voiceRecordings[0];
        if (!targetRecording) return false;
        // Already being transcribed (its own recording flow, the background retry):
        // that attempt's result comes here by itself.
        if (isRecordingLocked(targetRecording.id)) {
            if (!options.silent) showToast(t('recordingStatus.card.transcribing', 'Transcribing…'));
            return false;
        }
        // Transcribed by the background retry and left for this note (kept
        // encrypted with its queue entry, also across restarts): no new upload.
        const handedOff = options.segments?.length || options.onDevice
            ? null
            : await takeTranscriptForNote(userId ? currentLocalOwner(userId) : null, targetRecording.id);
        // `onDevice`: "Transcribe on this phone" for this one recording.
        const onDeviceOnly = !!options.onDevice || isProtectedRef.current || await getOnDeviceTranscription();
        // Cloud AI off and no model on the phone: said at once, not after
        // "Transcribing…" while the audio is decrypted for nothing.
        if (!handedOff && !onDeviceOnly && await cloudOffBeforeTranscribing(
            { transcribe: true, protectedNote: false },
            {
                onDevice: () => isOnDeviceTranscriptionActive(),
                cloudAllowed: () => isCloudTranscriptionAllowed(),
                localSpeechReady: () => isLocalSpeechReady(),
            },
        )) {
            if (userId) {
                await markPendingTranscriptionFailed(currentLocalOwner(userId), targetRecording.note_id, targetRecording.id, recordingFailureFor({
                    cloudOff: true, offline: false, networkError: false, limitOrAuth: false, modelRequired: false,
                })).catch(() => undefined);
            }
            if (!options.silent) showToast(t('cloudAI.offSaved', 'Saved as audio · cloud AI is off in Settings'), 3500);
            return false;
        }
        setTranscribingOnDevice(onDeviceOnly || await isOnDeviceTranscriptionActive());
        const retryAgentRoute = await resolveAgentRoute();
        const releaseRecordingLock = tryLockRecording(targetRecording.id);
        if (!releaseRecordingLock) {
            if (handedOff) handOffTranscript(targetRecording.id, { noteId: targetRecording.note_id, result: handedOff });
            return false;
        }

        // As for a new recording: a long one keeps the foreground service from the
        // decryption on, and a refused start marks the note for another try.
        // A transcript handed over by the background retry needs no new work.
        const keepAliveHold = !handedOff && (shouldKeepAliveForRecording(targetRecording.duration) || options.segments?.length)
            ? holdTranscriptionKeepAlive()
            : null;
        const stopResumeWatch = userId ? watchTranscriptionForResume(userId, targetRecording.note_id) : null;
        // Bound to the recording's own note: "Transcribing…" is never shown in
        // (or left stuck on) another note the screen moves to meanwhile.
        const transcribingNoteId = targetRecording.note_id || localNoteIdRef.current;
        setTrackedIsTranscribing(true, transcribingNoteId);
        setTranscribingRecordingId(targetRecording.id);
        setRecordingOutcomeStatus(targetRecording.id, 'Transcribing...');
        const endActiveTranscription = beginTranscription(targetRecording.id);
        const failureOwner = userId ? currentLocalOwner(userId) : null;
        const rememberFailure = async (error?: string, httpStatus?: number, cloudOff = false, errorKind?: string, rejected = false) => {
            if (!failureOwner) return;
            const networkError = isTranscriptionTransportFailure({ error, errorKind, httpStatus });
            await markPendingTranscriptionFailed(failureOwner, targetRecording.note_id, targetRecording.id, recordingFailureFor({
                cloudOff,
                offline: networkError && await isDeviceOffline(),
                networkError,
                limitOrAuth: isLimitOrAuthFailure({ error, httpStatus }),
                modelRequired: error === ON_DEVICE_MODEL_REQUIRED || error === AUDIO_TOO_LONG_FOR_CLOUD,
                // The server refused the audio itself: opening the note does not send it again.
                rejected: rejected && !networkError,
            })).catch(() => undefined);
        };
        let sourceUri: string | undefined;
        let yieldedToUser = false;
        let textLanded = false;
        // The text is in the note: "Transcribing…" ends and Improve is free
        // again now, not after the note, the recording row and the queue are
        // saved (each can wait long behind a running sync on a busy phone; the
        // pill then looked like it was about another recording of the batch).
        const endTranscribingHere = () => {
            if (textLanded) return;
            textLanded = true;
            setTrackedIsTranscribing(false, transcribingNoteId, { textShown: true });
            setTranscribingRecordingId((current) => (current === targetRecording.id ? null : current));
            // The list's card too: its "Transcribing…" is about the same recording.
            endActiveTranscription();
        };
        try {
            sourceUri = options.segments?.length || handedOff ? undefined : await AudioService.readAudioFile(targetRecording.file_path, `transcription_${targetRecording.id}`);
            const transcription: MeetingTranscriptionResult | TranscriptionResult = handedOff ?? (options.segments?.length
                ? await transcribeMeetingSegments(options.segments, onDeviceOnly, targetRecording.id, options.segmentsEncrypted)
                : await transcribeAudio(sourceUri!, undefined, { onDeviceOnly, idempotencyKey: targetRecording.id, onMode: (mode) => setTranscribingOnDevice(mode === 'device'), yieldWhen: personLeftNote, durationSeconds: targetRecording.duration || undefined }));

            if (!transcription.success) {
                setRecordingOutcomeStatus(targetRecording.id, 'Saved recording');
                // Left the note and the person started a recording: it stays queued, not failed.
                if (transcription.error === LOCAL_WHISPER_YIELDED) {
                    yieldedToUser = true;
                    return false;
                }
                if (!options.silent) noteTranscriptionFailed();
                const meetingResult = transcription as MeetingTranscriptionResult;
                if (options.segments?.length && meetingResult.partial) {
                    // The parts that came back this time go where their markers are.
                    await applyMeetingPartial(targetRecording.id, options.variantId ?? activeVariantIdRef.current, meetingResult, targetRecording.duration, meetingPartialNote())
                        .catch((error) => console.warn('[Meeting] Partial text not added', error));
                }
                const cloudOff = isCloudOff(transcription);
                // A meeting's parts fail one by one (one refused part is no reason to stop
                // retrying the rest): only a single recording is marked as refused.
                await rememberFailure(transcription.error, transcription.httpStatus, cloudOff, transcription.errorKind, !options.segments?.length && isAudioRejected(transcription));
                if (cloudOff) {
                    // Cloud AI is off in Settings: kept as audio only, the note says
                    // what can still be done. Never "Error".
                    if (!options.silent) showToast(t('cloudAI.offSaved', 'Saved as audio · cloud AI is off in Settings'), 3500);
                } else if (!options.silent) {
                    if (transcription.error === ON_DEVICE_MODEL_REQUIRED) {
                        // Nothing runs while the person decides: no "Transcribing" service meanwhile.
                        keepAliveHold?.release();
                        void promptOnDeviceModelRequired();
                    } else if (transcription.error === AUDIO_TOO_LONG_FOR_CLOUD) {
                        keepAliveHold?.release();
                        promptTooLongForCloud();
                    } else {
                        showPrettyQuotaNotification(
                            transcription.error,
                            getErrorMessage(transcription.error, 'Check internet connection')
                        );
                    }
                }
                return false;
            }

            // Still this account's, and the recording still there: checked beside
            // the text going in, not before it. Each read waits behind the sync's
            // and the other recordings' database work on a busy phone (the text
            // came 10-15 s after the server's answer). The note on screen that
            // still lists the recording takes the words at once; everything
            // stored after waits for the checks.
            const stillOurs = (async () => {
                if (!userId) return true;
                if (await storage.getUserId() !== userId) return false;
                return (await getVoiceRecordingsLocal(userId, targetRecording.note_id)).some((item) => item.id === targetRecording.id);
            })().catch(() => false);
            const onScreenNow = isMounted.current && localNoteIdRef.current === targetRecording.note_id
                && voiceRecordingsRef.current.some((item) => item.id === targetRecording.id);
            if (!onScreenNow && !(await stillOurs)) return false;
            const text = transcription.text.trim();
            if (!text) {
                if (!(await stillOurs)) return false;
                if (userId) await removePendingTranscription(userId, targetRecording.note_id, targetRecording.id);
                if (options.segments?.length) await removeMeetingPartial(targetRecording.id).catch(() => undefined);
                for (const segment of options.segments ?? []) await AudioService.deleteAudioFile(segment).catch(() => undefined);
                // Said on the card too (services/silentRecordings), not only for a moment here.
                if (!options.segments?.length) {
                    await markRecordingSilent(targetRecording.file_path);
                    setSilentMarks((count) => count + 1);
                }
                const message = t('voice.noSpeechDetected', 'No speech · recording saved');
                setRecordingOutcomeStatus(targetRecording.id, message);
                if (!options.silent) {
                    showToast(message);
                }
                return true;
            }

            noteTranscriptionFailed(false);
            // The note gets the words cleaned (not a meeting); the recording keeps them as heard.
            // Read as a new recording is: a list, a tick, a reminder come out the same
            // when the text arrives late (offline, no speech model yet).
            const instant = options.segments?.length ? null : instantVoicePass(
                text,
                resolveVariantContent(options.variantId ?? activeVariantIdRef.current),
                {
                    cleanup: getDictationCleanupEnabledCached(),
                    structure: options.micMode !== 'force_text',
                    saidAt: new Date(targetRecording.created_at),
                    formatReminder: reminderLine,
                },
            );
            const instantChanges = !!instant && instant.kind !== 'text';
            const instantList = instant?.kind === 'text' ? instant.list : null;
            const instantTitle = instant?.kind === 'rename' ? instant.title : '';
            const noteText = options.segments?.length ? text
                : instant?.kind === 'text' ? instant.noteText : cleanDictationIfOn(text);
            const requestedVariant = options.variantId ?? activeVariantIdRef.current;
            const targetVariantId = requestedVariant === 'original' || visibleImprovements.some((item) => item.id === requestedVariant)
                ? requestedVariant : 'original';
            // Part of the meeting is already in the note: the rest goes where its markers are.
            const meetingFilled = !!options.segments?.length && await completeMeetingPartial(
                targetRecording.id, transcription as MeetingTranscriptionResult, targetRecording.duration, meetingPartialNote(),
            ).catch((error) => {
                console.warn('[Meeting] Could not fill the missing parts in place', error);
                return false;
            });
            // A kept transcript may already be in the note (inserted, then the app died
            // before its queue entry went): never a second time.
            // Read from the stored note as it is now, not the copy the list loaded: an
            // older copy with the words in it (since overwritten) must not stop Retry
            // from putting them back into an empty body.
            const storedNow = !meetingFilled && handedOff && targetVariantId === 'original' && userId
                ? await getNoteById(currentLocalOwner(userId), targetRecording.note_id).catch(() => null)
                : null;
            const alreadyInNote = !meetingFilled && !!handedOff && (
                bodyHasTranscript(richContentToPlainText(resolveVariantContent(targetVariantId)), noteText)
                || (targetVariantId === 'original' && bodyHasTranscript(richContentToPlainText(storedNow?.content || ''), noteText))
            );
            /** Adds, removes, ticks or renames; false when the note no longer has the item. */
            const changeInstantly = async (): Promise<boolean> => {
                // Retried on its own, nobody is looking at what it changes: the words go in too.
                const withWords = !!options.silent || !!handedOff;
                if (instantTitle) {
                    await renameNoteByVoice(targetRecording.note_id, instantTitle);
                    if (withWords) return applyPlainTextToVariant(targetVariantId, noteText, endTranscribingHere);
                    endTranscribingHere();
                    return true;
                }
                let done = false;
                await setVariantContentWithOptions(targetVariantId, (committed) => {
                    const next = applyInstantChange(committed, text, { saidAt: new Date(targetRecording.created_at), formatReminder: reminderLine });
                    done = next !== null;
                    if (next === null) return committed;
                    return withWords ? buildInsertedTextForVariant(targetVariantId, next, noteText) : next;
                }, { persist: true, updateHistory: true, onShown: endTranscribingHere });
                if (done && instant?.kind === 'edit') reminderChanged(instant, targetRecording.note_id, isProtectedRef.current || privacy === 'hidden');
                return done;
            };
            const shouldUseAgentModeForRetry = !alreadyInNote && !meetingFilled && !instantChanges && !instantList && options.micMode !== 'force_text' && (retryAgentRoute === 'cloud'
                || (retryAgentRoute === 'device' && isDeviceAgentCandidate(text, resolveVariantContent(targetVariantId))));
            // "Убери хлеб" with the note left meanwhile is carried out on the stored note
            // below, never put in as words here.
            let changed = false;
            const putIn = async (): Promise<boolean> => {
                if (instantChanges) {
                    if (!isMounted.current || localNoteIdRef.current !== targetRecording.note_id) return false;
                    changed = await changeInstantly();
                    if (changed) return true;
                }
                return applyPlainTextToVariant(targetVariantId, noteText, endTranscribingHere);
            };
            const insertedEarly = meetingFilled || alreadyInNote || (!shouldUseAgentModeForRetry
                ? await putIn()
                : await insertPendingTranscriptionToVariant(targetVariantId, targetRecording.id, noteText));
            if (insertedEarly && !alreadyInNote && !meetingFilled && !shouldUseAgentModeForRetry) {
                registerTranscribedInsertion(noteText);
            }
            if (insertedEarly) endTranscribingHere();
            if (!(await stillOurs)) return false;
            if (instant?.kind === 'text' && instant.reminder && !alreadyInNote) {
                void setSpokenReminder(instant.reminder, targetRecording.note_id, isProtectedRef.current || privacy === 'hidden');
            }

            if (userId) {
                await saveVoiceRecordingLocal(userId, {
                    ...targetRecording,
                    transcription: text,
                    timings: timingsFromTranscription(text, transcription),
                });
                if (localNoteId) {
                    const refreshed = await getVoiceRecordingsLocal(userId, localNoteId);
                    setVoiceRecordings(refreshed);
                }
            }

            if (localNoteId) {
                await writeBesideText(`${localNoteId}:transcription`, () => (
                    updateNote(localNoteId, { encrypted_transcription: text })
                ));
            }

            await removeAudioEmbedsForRecording(targetRecording.file_path);
            if (options.segments?.length) await removeMeetingPartial(targetRecording.id).catch(() => undefined);
            for (const segment of options.segments ?? []) await FileSystem.deleteAsync(segment, { idempotent: true }).catch(() => undefined);
            // Left the note while it was being transcribed: the editor is gone, the
            // words go into the stored note or stay queued for it (as for a new recording).
            if (userId && (!isMounted.current || localNoteIdRef.current !== targetRecording.note_id)) {
                if (changed) {
                    // Carried out before the note was left: a second time it would find nothing to do.
                    await removePendingTranscription(userId, targetRecording.note_id, targetRecording.id);
                    return true;
                }
                const delivered = await deliverTranscriptAfterLeaving({
                    owner: currentLocalOwner(userId),
                    job: { noteId: targetRecording.note_id, recordingId: targetRecording.id, variantId: targetVariantId, ...(options.micMode ? { micMode: options.micMode } : {}) },
                    noteText,
                    ...(instantChanges ? { change: (stored: Note) => instantNoteChange(stored, text, instantTitle, { saidAt: new Date(targetRecording.created_at), formatReminder: reminderLine }) } : {}),
                    result: { ...transcription, text },
                    forNoteAI: shouldUseAgentModeForRetry,
                    updateNoteWith,
                });
                console.log(`[Transcription] The note was left before its text went in: ${delivered}`);
                // Kept for the note: the caller must not take the recording out of the queue.
                return delivered !== 'keptForNote';
            }
            if (userId && localNoteId) await removePendingTranscription(userId, localNoteId, targetRecording.id);

            if (!shouldUseAgentModeForRetry) {
                const inserted = insertedEarly
                    ? true
                    : await putIn();
                const status = inserted
                    ? (targetVariantId === 'original' ? 'Added to Original' : 'Added to Improved')
                    : 'Saved recording';
                setRecordingOutcomeStatus(targetRecording.id, status);
                showVoiceResultStatus(status, targetRecording.id);
                if (inserted && !insertedEarly) {
                    registerTranscribedInsertion(noteText);
                }
                // The whole meeting is there now: its notes are written from all of it.
                if (inserted && options.segments?.length) void runMeetingSummaryRef.current(text, !options.silent);
                return true;
            }

            if (!insertedEarly) {
                await insertPendingTranscriptionToVariant(targetVariantId, targetRecording.id, noteText);
            }

            setRecordingOutcomeStatus(targetRecording.id, 'Processing...');
            await executeAgentFlow(noteText, {
                isBackground: false,
                targetVariantId,
                micMode: 'agent',
                recordingId: targetRecording.id,
                agentRoute: retryAgentRoute,
                saidAt: new Date(targetRecording.created_at),
            });
            return true;
        } catch (error: any) {
            setRecordingOutcomeStatus(targetRecording.id, 'Saved recording');
            await rememberFailure(String(error?.message ?? error ?? ''));
            if (!options.silent) {
                showPrettyQuotaNotification(error, 'Failed to retry transcription');
            }
            return false;
        } finally {
            endActiveTranscription();
            releaseRecordingLock();
            keepAliveHold?.release();
            stopResumeWatch?.();
            if (sourceUri) await FileSystem.deleteAsync(sourceUri, { idempotent: true }).catch(() => undefined);
            // Already ended when the text went in: another transcription may own it now.
            if (!textLanded) setTrackedIsTranscribing(false, transcribingNoteId);
            setTranscribingRecordingId((current) => (current === targetRecording.id ? null : current));
            // Unlocked now: the background retry finishes it once the person's recording is done.
            if (yieldedToUser) void requestPendingTranscriptionRetry('resume');
        }
    };




    /**
     * Notes an earlier version left with the words only in the recording (the
     * person left before they went in, and the queue entry was dropped): an
     * empty note puts them in once when opened (utils/pendingRetryPlan
     * transcriptsToRestore). Read from the stored note, not the editor, so a
     * note still loading never looks empty.
     */
    const restoreLostTranscripts = async () => {
        if (!userId || !localNoteId) return;
        // Something on screen already: nothing to restore (and no database read).
        if (hasMeaningfulRichContent(stripAudioEmbedsFromRichContent(currentContentRef.current || ''))) return;
        const owner = currentLocalOwner(userId);
        const noteId = localNoteId;
        const stored = await getNoteById(owner, noteId).catch(() => null);
        if (!stored || stored.locked || stored.deleted || isUnreadableNote(stored)) return;
        const noteEmpty = !hasMeaningfulRichContent(stored.content || '')
            && !hasMeaningfulRichContent(stripAudioEmbedsFromRichContent(currentContentRef.current || ''));
        if (!noteEmpty) return;
        const recordings = await getVoiceRecordingsLocal(owner, noteId);
        if (!recordings.some((recording) => recording.transcription?.trim())) return;
        const restore = transcriptsToRestore({
            recordings,
            noteEmpty,
            hasVersions: (stored.improvements || []).some((imp) => !imp.deleted) || noteImprovements.length > 0,
            queuedRecordingIds: new Set((await getPendingTranscriptions(owner, noteId)).map((job) => job.recordingId)),
            restoredRecordingIds: await getRestoredTranscripts(owner),
            isRequest: looksLikeVoiceCommand,
        });
        for (const recording of restore) {
            if (!isMounted.current || localNoteIdRef.current !== noteId || activeVariantIdRef.current !== 'original') return;
            if (isRecordingLocked(recording.id)) continue;
            const words = cleanDictationIfOn(recording.transcription || '');
            if (await applyPlainTextToVariant('original', words)) {
                registerTranscribedInsertion(words);
                await markTranscriptRestored(owner, recording.id);
                console.log('[Transcription] Put a recording\'s text back into its empty note');
            }
        }
    };

    retryPendingTranscriptionsRef.current = async () => {
        if (!userId || !localNoteId || pendingRetryRunningRef.current || recordingFlowsInFlightRef.current > 0 || isTranscribingRef.current || isAIProcessing) return;
        pendingRetryRunningRef.current = true;
        try {
            await restoreLostTranscripts();
            // Offline only a transcript the background retry already got can go in.
            const offlineNow = (await isDeviceOffline()) && !(await isOnDeviceTranscriptionActive());
            const jobs = (await getPendingTranscriptions(userId, localNoteId))
                .filter((job) => !offlineNow || !!job.transcript || hasHandedOffTranscript(job.recordingId));
            if (!jobs.length) return;
            const recordings = await getVoiceRecordingsLocal(userId, localNoteId);
            for (const job of jobs) {
                if (!isMounted.current || pendingRetryScopeRef.current.userId !== userId || pendingRetryScopeRef.current.noteId !== localNoteId) break;
                const recording = recordings.find((item) => item.id === job.recordingId);
                if (!recording || isRecordingLocked(job.recordingId)) continue;
                // Waits for cloud AI ('consent', or 'declined' from the old question): the
                // cloud when it is on, else the phone with its model; else nothing, not even a request.
                const cloudRoute = (job.failure === 'consent' || job.failure === 'declined') && !recording.transcription?.trim()
                    ? cloudWaitRetryRoute({ cloudAllowed: await isCloudTranscriptionAllowed(), localSpeechReady: await isLocalSpeechReady() })
                    : undefined;
                if (cloudRoute === null) continue;
                // Waits for the speech model (a protected note, or a file too long for
                // the cloud): on the phone once its file is there, else nothing is sent.
                const modelRoute = job.failure === 'model' && !recording.transcription?.trim() && !job.transcript && !hasHandedOffTranscript(job.recordingId);
                if (modelRoute && !(await isLocalSpeechModelDownloaded())) continue;
                // The server refused its audio (the same answer every time): only Retry sends it.
                if (!retriedOnNoteOpen({
                    failure: job.failure,
                    recordingHasText: !!recording.transcription?.trim(),
                    transcriptKept: !!job.transcript || hasHandedOffTranscript(job.recordingId),
                })) continue;
                // A crash after saving the transcript must not insert or bill it twice;
                // a transcript kept for the note (it was left before the words went in)
                // still goes in, also when the recording holds the words too.
                const entryAction = pendingEntryAction({
                    recordingHasText: !!recording.transcription?.trim(),
                    transcriptKept: !!job.transcript || hasHandedOffTranscript(job.recordingId),
                });
                if (entryAction === 'drop' || await handleRetryTranscription(recording, { silent: true, variantId: job.variantId, micMode: job.micMode, segments: job.segments, segmentsEncrypted: job.segmentsEncrypted, ...(cloudRoute === 'device' || modelRoute ? { onDevice: true } : {}) })) {
                    networkRetryCountRef.current = 0;
                    await removePendingTranscription(userId, localNoteId, job.recordingId);
                    if (job.segmentsEncrypted) for (const path of job.segments ?? []) await AudioService.deleteAudioFile(path).catch(() => undefined);
                }
            }
        } catch (error) {
            console.warn('[Transcription] Pending recordings retained for a later retry', error);
        } finally {
            pendingRetryRunningRef.current = false;
            if (pendingRetryAgainRef.current) {
                pendingRetryAgainRef.current = false;
                setTimeout(() => { void retryPendingTranscriptionsRef.current?.(); }, 0);
            }
        }
    };

    // Tries the recordings still waiting for text again after a short pause, a
    // few times, while the note stays open; then says so and leaves them for later.
    scheduleNetworkRetryRef.current = () => {
        const attempt = networkRetryCountRef.current;
        if (attempt === 0) {
            // A new round of quick retries: the slow ones wait for its end.
            networkRetryPostponedRef.current = 0;
            if (slowRetryTimerRef.current) clearTimeout(slowRetryTimerRef.current);
            slowRetryTimerRef.current = null;
        }
        if (attempt >= NETWORK_RETRY_DELAYS_MS.length) {
            if (LOCAL_WHISPER_ENABLED) scheduleOfflineOffer();
            showToast(t('voice.savedUnreachable', 'Saved · text will appear later'), 4500);
            // Android may never report the network as changed (only our server
            // was unreachable): keep trying, slower and slower, while the note
            // is open. Once it closes, the background retry polls the queue.
            slowRetryStepRef.current = 0;
            scheduleSlowRetryRef.current();
            return;
        }
        networkRetryCountRef.current = attempt + 1;
        const scope = { userId, noteId: localNoteId };
        setTimeout(async () => {
            if (!isMounted.current || !scope.userId || !scope.noteId
                || pendingRetryScopeRef.current.noteId !== scope.noteId) return;
            // Another recording or AI step still runs (a retry would just return):
            // wait for it without using up an attempt.
            // At most NOTE_RETRY_MAX_POSTPONES times in a row: under load a flag can
            // stay set for long, and the retries must still end (and go on slowly).
            const busy = pendingRetryRunningRef.current || recordingFlowsInFlightRef.current > 0 || isTranscribingRef.current;
            if (busy && mayPostponeNoteRetry(networkRetryPostponedRef.current)) {
                networkRetryPostponedRef.current += 1;
                networkRetryCountRef.current = attempt;
                scheduleNetworkRetryRef.current();
                return;
            }
            networkRetryPostponedRef.current = 0;
            await retryPendingTranscriptionsRef.current?.();
            const left = await getPendingTranscriptions(scope.userId, scope.noteId).catch(() => []);
            if (left.length > 0 && isMounted.current) scheduleNetworkRetryRef.current();
        }, NETWORK_RETRY_DELAYS_MS[attempt]);
    };

    scheduleSlowRetryRef.current = () => {
        if (slowRetryTimerRef.current) clearTimeout(slowRetryTimerRef.current);
        const scope = { userId, noteId: localNoteId };
        const step = slowRetryStepRef.current;
        slowRetryStepRef.current = step + 1;
        slowRetryTimerRef.current = setTimeout(async () => {
            slowRetryTimerRef.current = null;
            if (!isMounted.current || !scope.userId || !scope.noteId
                || pendingRetryScopeRef.current.noteId !== scope.noteId) return;
            // Busy right now: this tick does nothing, the next one comes anyway.
            if (AppState.currentState === 'active') await retryPendingTranscriptionsRef.current?.();
            const left = await getPendingTranscriptions(scope.userId, scope.noteId).catch(() => []);
            // Only what waits for the network keeps it going (used-up minutes wait for the person).
            if (left.some(isBackgroundRetryable) && isMounted.current) scheduleSlowRetryRef.current();
        }, queuePollDelay(step));
    };

    useEffect(() => {
        void retryPendingTranscriptionsRef.current?.();
    }, [userId, localNoteId, voiceRecordings.length]);
    useFocusEffect(useCallback(() => { void retryPendingTranscriptionsRef.current?.(); }, [userId, localNoteId]));
    // The speech model arrived (from Settings, another note, in the background):
    // what waited for it in this open note becomes text at once.
    useEffect(() => subscribeLocalWhisperModelDownloaded(() => {
        if (pendingRetryRunningRef.current) pendingRetryAgainRef.current = true;
        else void retryPendingTranscriptionsRef.current?.();
    }), []);
    // While open, this note's recordings are retried here, not by the background
    // retry; a transcript it got meanwhile is handed over and inserted here.
    useEffect(() => {
        if (!localNoteId) return undefined;
        const close = markNoteOpen(localNoteId);
        const unsubscribe = subscribeHandedOffTranscripts((noteId) => {
            if (noteId !== localNoteId) return;
            if (pendingRetryRunningRef.current) pendingRetryAgainRef.current = true;
            else void retryPendingTranscriptionsRef.current?.();
        });
        return () => {
            unsubscribe();
            close();
        };
    }, [localNoteId]);


    const formatDuration = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60);
        return `${m}:${s < 10 ? '0' : ''}${s} `;
    };

    const handleDeleteRecording = async (id: string, path: string) => {
        setRecordingToDelete({ id, path });
    };

    const confirmDeleteRecording = async () => {
        if (!recordingToDelete) return;
        const { id, path } = recordingToDelete;
        setRecordingToDelete(null);
        await deleteRecordingNow(id, path);
    };

    const deleteRecordingNow = async (id: string, path: string) => {
        void forgetSilentRecording(path);

        // 1. Cancel any pending auto-saves to prevent race condition overwriting our changes
        if (saveTimeoutRef.current) {
            clearTimeout(saveTimeoutRef.current);
        }

        if (userId) {
            // First: the app may be closed at any step below.
            if (localNoteId) await queueNoteAudioDelete(userId, localNoteId, path);
            await deleteVoiceRecordingLocal(userId, id);
            if (localNoteId) {
                const jobs = await getPendingTranscriptions(userId, localNoteId);
                for (const job of jobs.filter((job) => job.recordingId === id && job.segmentsEncrypted)) {
                    for (const path of job.segments ?? []) await AudioService.deleteAudioFile(path).catch(() => undefined);
                }
                await removePendingTranscription(userId, localNoteId, id);
            }
        }
        void removeMeetingPartial(id).catch(() => undefined);
        // Unless another note plays it (a restore from the trash that was cut short).
        if (!userId || !await isAudioFileInUse(userId, path, localNoteId ?? '').catch(() => true)) await AudioService.deleteAudioFile(path);

        // Calculate new list state
        const remaining = voiceRecordings.filter(r => r.id !== id);
        setVoiceRecordings(remaining);

        if (remaining.length === 0) {
            clearRecordingsPreview();
        } else if (playingRecordingId === id) {
            clearRecordingsPreview();
        } else if (recordingsPreviewUri && (recordingsPreviewUri.includes(path) || path.includes(recordingsPreviewUri))) {
            clearRecordingsPreview();
        }

        if (normalizeAttachedAudioPath(inlineEditorAudioRef.current.path) === normalizeAttachedAudioPath(path)) {
            await clearInlineEditorAudio();
        }

        const variantIds = ['original', ...noteImprovements.map((improvement) => improvement.id)];
        for (const variantId of variantIds) {
            const currentVariantContent = resolveVariantContent(variantId);
            const nextVariantContent = removeAudioFromRichContent(currentVariantContent, path);
            const changed = await setVariantContentWithOptions(variantId, nextVariantContent, {
                persist: true,
                updateHistory: false,
            });

            if (changed) {
                scrubAudioFromVariantHistory(variantId, path);
            }
        }
        setReparseTrigger(prev => prev + 1);

        // 3. Update DB state if no recordings left
        if (remaining.length === 0 && localNoteId) {
            // The last row is not always the note's audio: audio synced from
            // another phone has no row, so deleting a recording made here
            // must not clear it (has_audio=false drops it on the server too).
            const note = userId ? await getNoteById(userId, localNoteId).catch(() => null) : null;
            const nextAudio = note
                ? noteAudioAfterRecordingDeleted(note, path, [])
                : { has_audio: false, audio_file_path: '', audio_duration: 0 };
            if (nextAudio) await updateNote(localNoteId, nextAudio);

            // 4. Auto-delete check (Deferred to handleBack)
            const latestContent = currentContentRef.current;
            const isContentEmpty = !title.trim() && !hasMeaningfulRichContent(latestContent);
            if (isContentEmpty) {
                console.log('[AutoClean] Note came empty after deleting last audio. Will be auto-deleted on exit if left empty.');
            }
        } else {
            if (localNoteId && userId) {
                // Only clearing the path left audio_remote set, so the sync
                // downloaded the deleted recording back (utils/noteAudioLink).
                const note = await getNoteById(userId, localNoteId).catch(() => null);
                const present: VoiceRecording[] = [];
                for (const recording of remaining) {
                    if (await AudioService.getFileSize(recording.file_path).catch(() => 0) > 0) present.push(recording);
                }
                const nextAudio = noteAudioAfterRecordingDeleted(note, path, present);
                if (nextAudio) await updateNote(localNoteId, nextAudio);
            }
            const latestContent = currentContentRef.current;
            updateHistory(title, latestContent);
            debouncedSave(latestContent, title);
        }
    };

    // Enter in the title continues in the text, at its start (Keep does the same).
    // The keyboard keeps typing into the title for a moment after the editor
    // WebView took focus: what is typed into the title meanwhile belongs to the
    // text and is moved there (it used to be lost). The title input keeps showing
    // those characters until the handoff ends: resetting it at once restarted the
    // keyboard's input mid-typing and lost the next key.
    const titleHandoffRef = useRef<{ title: string; moved: string; startedAt: number; blurredAt: number | null } | null>(null);
    const [titleHandoffShown, setTitleHandoffShown] = useState<string | null>(null);
    const titleHandoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const endTitleHandoff = useCallback(() => {
        titleHandoffRef.current = null;
        if (titleHandoffTimerRef.current) {
            clearTimeout(titleHandoffTimerRef.current);
            titleHandoffTimerRef.current = null;
        }
        setTitleHandoffShown(null);
    }, []);
    const activeTitleHandoff = () => {
        const handoff = titleHandoffRef.current;
        if (handoff && Date.now() > titleHandoffEndsAt(handoff.startedAt, handoff.blurredAt)) {
            endTitleHandoff();
            return null;
        }
        return handoff;
    };
    const scheduleTitleHandoffEnd = useCallback(() => {
        const handoff = titleHandoffRef.current;
        if (!handoff) return;
        if (titleHandoffTimerRef.current) clearTimeout(titleHandoffTimerRef.current);
        titleHandoffTimerRef.current = setTimeout(
            endTitleHandoff,
            Math.max(0, titleHandoffEndsAt(handoff.startedAt, handoff.blurredAt) - Date.now())
        );
    }, [endTitleHandoff]);
    useEffect(() => () => {
        if (titleHandoffTimerRef.current) clearTimeout(titleHandoffTimerRef.current);
    }, []);
    const focusBodyFromTitle = useCallback(() => {
        if (rawEditorRef.current) {
            rawEditorRef.current.focus();
            return;
        }
        const handoff = activeTitleHandoff();
        if (handoff) {
            // A further Enter before the editor took over: a new line in the text
            // (unless it is the same key press reported twice).
            if (Date.now() - handoff.startedAt > TITLE_HANDOFF_DUPLICATE_SUBMIT_MS) {
                editorRef.current?.insertTextAtCaret('\n');
            }
            return;
        }
        titleHandoffRef.current = {
            title: activeVariantIdRef.current === 'original' ? currentTitleRef.current : noteTitleRef.current,
            moved: '',
            startedAt: Date.now(),
            blurredAt: null,
        };
        scheduleTitleHandoffEnd();
        editorRef.current?.focusBlockAt(0, 0);
    }, [endTitleHandoff, scheduleTitleHandoffEnd]);
    const handleHeaderTitleChange = useCallback((text: string) => {
        const handoff = activeTitleHandoff();
        const split = handoff ? splitTitleHandoffText(handoff.title, handoff.moved, text) : null;
        if (handoff && split) {
            if (split.moved) {
                handoff.moved = text.slice(handoff.title.length);
                setTitleHandoffShown(text);
                editorRef.current?.insertTextAtCaret(split.moved);
            }
            return;
        }
        if (handoff) {
            endTitleHandoff();
        }
        if (activeVariantIdRef.current === 'original') {
            handleTitleChange(text);
        } else {
            handleNoteTitleEditOnVariant(text);
        }
    }, [endTitleHandoff, handleNoteTitleEditOnVariant, handleTitleChange]);
    // The title blurs as soon as the editor takes focus, while the keyboard may
    // still type into it, so only tapping the title again ends the handoff.
    const handleHeaderTitleFocus = useCallback(() => {
        setIsEditing(true);
        setTitleFocused(true);
        if (titleHandoffRef.current) endTitleHandoff();
    }, [endTitleHandoff]);
    // Formatting does not apply to the plain-text title: the toolbar greys out.
    const handleHeaderTitleBlur = useCallback(() => {
        setTitleFocused(false);
        const handoff = titleHandoffRef.current;
        if (handoff && handoff.blurredAt === null) {
            handoff.blurredAt = Date.now();
            scheduleTitleHandoffEnd();
        }
    }, [scheduleTitleHandoffEnd]);

    /** True when the note's text already holds these words (spacing and case aside). */
    const noteContainsText = useCallback((text: string): boolean => {
        const squash = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        const needle = squash(text).slice(0, 120);
        return needle.length > 0 && squash(richContentToPlainText(currentContentRef.current || content || '')).includes(needle);
    }, [content]);

    // The latest recording, played from the pill next to the date. A voice note
    // synced from another device has no local rows, only its own audio file:
    // that file plays from the same pill (it is stored like a local recording).
    const existingNoteAudioPath = existingNote?.audio_file_path;
    const existingNoteAudioDuration = existingNote?.audio_duration;
    const existingNoteCreatedAt = existingNote?.created_at;
    const latestRecording = useMemo(
        () => pickPlayableRecording(voiceRecordings, localNoteId ? {
            id: localNoteId,
            audio_file_path: existingNoteAudioPath,
            audio_duration: existingNoteAudioDuration,
            created_at: existingNoteCreatedAt,
        } : null),
        [voiceRecordings, localNoteId, existingNoteAudioPath, existingNoteAudioDuration, existingNoteCreatedAt]
    );
    // Its own player already in the text (a recording still without text): no second one.
    const latestRecordingInText = !!latestRecording && embeddedAudioPaths.some(
        (path) => normalizeAttachedAudioPath(path) === normalizeAttachedAudioPath(latestRecording.file_path)
    );
    // With versions the pill stays on every one of them (the original may hold
    // the recording's own card): the line above the text never jumps (P2-9).
    const recordingPillShown = !!latestRecording
        && (!latestRecordingInText || visibleImprovements.length > 0);
    // No "Tasks" chip beside the date: on a checklist it only repeated the note,
    // and the extra button crowded the row. Find tasks stays in the ⋮ menu.
    // The note's speech knows its times: the pill is the one place to listen,
    // with the text alongside (tap a sentence to hear it from there).
    const listenWithText = timingSources.length > 0;
    const [showListenTip, setShowListenTip] = useState(false); // stays false; see below
    const dismissListenTip = useCallback(() => {
        setShowListenTip(false);
        void setListenTipSeen();
    }, []);
    // No "tap a sentence to hear it" banner over the text: it pushed the note
    // down right after a recording. The listen sheet says it where it applies.

    const toggleTopPlayer = useCallback(() => {
        if (topPlayer) {
            setTopPlayer(null);
            return;
        }
        if (listenWithText) {
            setShowListenTip(false);
            // Opens paused: a tap must never start the audio aloud (in a meeting, on a bus).
            void openListenSheet(undefined);
            return;
        }
        if (!latestRecording) {
            // Still being saved (encrypted): it plays once stored.
            if (incomingRecordingDuration != null) showToast(t('voice.bgSaving', 'Saving recording…'), 2500);
            return;
        }
        void clearInlineEditorAudio();
        setTopPlayer({ uri: latestRecording.file_path, duration: latestRecording.duration });
    // showToast only sets state: a stale copy does the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [clearInlineEditorAudio, incomingRecordingDuration, latestRecording, listenWithText, openListenSheet, t, topPlayer]);

    // Improve starts from the version being read, never silently from the original.
    // Until AI can answer here (no account, no model yet) Improve is a plain icon and
    // nothing under the text offers it: the brightest button must not be a dead end.
    const [aiReady, setAiReady] = useState(false);
    useFocusEffect(
        useCallback(() => {
            let active = true;
            void (async () => {
                const ready = await areAIActionsNearRef.current();
                if (active) setAiReady(ready);
            })();
            return () => { active = false; };
        // areAIActionsNear reads the state of this render; guestAiLeft: a try was spent.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [authLoading, guestAiLeft, isAuthenticated, isGuest, isProtected]),
    );
    const improveLabelled = headerLayout.labelImprove && aiReady;
    const shownHistory = variantHistories.current[activeVariantId];
    const canUndo = !!shownHistory && shownHistory.index > 0;
    const canRedo = !!shownHistory && shownHistory.index < shownHistory.history.length - 1;
    const openMenu = () => {
        // From the keyboard too: it goes down first, or it stands over the menu.
        editorRef.current?.blur();
        Keyboard.dismiss();
        setShowMenu(true);
    };
    const openImprove = () => {
        void handleAiAccess(() => {
            improveSourceChosenRef.current = false;
            setImproveSource(defaultImproveSource(activeVariantIdRef.current, visibleImprovements.map((imp: any) => imp.id)));
            setShowImproveSourcePicker(false);
            setShowAIModal(true);
        });
    };
    const openImproveRef = useRef(openImprove);
    openImproveRef.current = openImprove;
    // A version switch that lands while the sheet is open (tapped just before
    // Improve) moves the default along, unless the person picked a source.
    const improveSourceChosenRef = useRef(false);
    useEffect(() => {
        if (!showAIModal || improveSourceChosenRef.current) return;
        setImproveSource(defaultImproveSource(activeVariantId, visibleImprovements.map((imp: any) => imp.id)));
    }, [activeVariantId, showAIModal, visibleImprovements]);
    const openCompareForActive = useCallback(() => {
        void flushVisualEditorContent().finally(() => setShowCompareVersions(true));
    }, [flushVisualEditorContent]);

    const shownVariantId = pendingVariantId ?? activeVariantId;
    // A recording kept although nothing was heard, in a note with no text:
    // say so plainly, with the two things worth doing next.
    const noSpeechPath = silentAudioPaths.length > 0 && !plainContent.trim() && !isTranscribing
        ? silentAudioPaths[silentAudioPaths.length - 1]
        : null;
    const noSpeechActionsRef = useRef<{ play: (path: string) => void; recordAgain: (path: string) => void }>({
        play: () => undefined,
        recordAgain: () => undefined,
    });
    noSpeechActionsRef.current = {
        play: (path) => {
            const recording = voiceRecordings.find((item) => normalizeAttachedAudioPath(item.file_path) === normalizeAttachedAudioPath(path));
            void handleAudioActionFromEditor({ path, action: 'toggle', duration: recording?.duration });
        },
        recordAgain: (path) => {
            const recording = voiceRecordings.find((item) => normalizeAttachedAudioPath(item.file_path) === normalizeAttachedAudioPath(path));
            void (async () => {
                // The silent take is replaced, not kept beside the new one.
                if (recording) await deleteRecordingNow(recording.id, recording.file_path);
                openVoiceRecorderForMode('agent');
            })();
        },
    };

    // A recording in this note still without text: say where it is and that the
    // audio is safe, with what can be done about it (utils/recordingStatus).
    const pendingForUser = usePendingTranscriptions(userId);
    const pendingHere = useMemo(() => pendingForUser.filter((job) => job.noteId === localNoteId
        && voiceRecordings.some((rec) => rec.id === job.recordingId && !rec.transcription?.trim())),
    [pendingForUser, localNoteId, voiceRecordings]);
    const editorNetInfo = useNetInfo();
    const editorOffline = editorNetInfo.isConnected === false;
    // onDeviceOnly: "Transcribe on this phone" is on, so the cloud is never asked.
    const [speechModel, setSpeechModel] = useState({ ready: false, activeNow: false, onDeviceOnly: false });
    const hasPendingHere = pendingHere.length > 0;
    const phoneModelComing = usePhoneModelComing();
    useEffect(() => {
        if (!hasPendingHere || !LOCAL_WHISPER_ENABLED) return undefined;
        let active = true;
        void Promise.all([
            getLocalWhisperModelStatus().then((status) => !!status.isDownloaded).catch(() => false),
            isOnDeviceTranscriptionActive().catch(() => false),
            getOnDeviceTranscription().catch(() => false),
        ]).then(([ready, activeNow, onDeviceOnly]) => { if (active) setSpeechModel({ ready, activeNow, onDeviceOnly }); });
        return () => { active = false; };
    }, [hasPendingHere, editorOffline, showLocalWhisperModal]);
    // "Cloud AI" in Settings, read again whenever the note is shown (it is
    // switched in Settings) and when it is turned on from here. Until read it
    // counts as on (the default): a recording kept by the old "Allow cloud AI?"
    // question must not say "Cloud AI is off" while it is on.
    const [cloudAIOn, setCloudAIOn] = useState(true);
    const waitsForCloudHere = pendingHere.some((item) => item.failure === 'consent' || item.failure === 'declined');
    useFocusEffect(
        useCallback(() => {
            if (!waitsForCloudHere) return undefined;
            let active = true;
            void getCloudAIEnabled().then((enabled) => { if (active) setCloudAIOn(enabled); }).catch(() => undefined);
            const unsubscribe = subscribeCloudAIEnabled(() => { if (active) setCloudAIOn(true); });
            return () => { active = false; unsubscribe(); };
        }, [waitsForCloudHere]),
    );
    // The recording a retry on this screen transcribes, if it is one of this
    // note's own: one that began in a note the screen has left says nothing here.
    const transcribingHereId = transcribingRecordingId && voiceRecordings.some((rec) => rec.id === transcribingRecordingId)
        ? transcribingRecordingId : null;
    const pendingStatus = localNoteId ? noteRecordingStatuses({
        pending: pendingHere,
        activeRecordingIds: transcribingHereId ? new Set([transcribingHereId]) : new Set<string>(),
        offline: editorOffline,
        canTranscribeOnDevice: speechModel.activeNow,
        // iOS: one that waited for cloud AI in an earlier version just waits for the model.
        cloudAIEnabled: isOnDeviceAIOnly() || cloudAIOn,
        heldRecordingIds,
    }).get(localNoteId) ?? null : null;
    // Opening the note retries on its own: give that a moment before showing anything.
    const pendingBannerShown = useSettledVisibility(
        !!pendingStatus && pendingStatus !== 'transcribing' && !isTranscribing && !transcribingHereId,
        3000,
        0,
    );
    const pendingBannerStatus = pendingBannerShown && pendingStatus !== 'transcribing' ? pendingStatus : null;
    const onDeviceOnlyHere = isProtectedRef.current;
    const pendingActionsRef = useRef<{ retry: (onDevice?: boolean) => void; allowCloud: () => void; downloadModel: () => void }>({
        retry: () => undefined,
        allowCloud: () => undefined,
        downloadModel: () => undefined,
    });
    // "Audio only" acts on the recording kept while cloud AI was off.
    const bannerJob = (pendingBannerStatus === 'audioOnly' ? pendingHere.find((item) => item.failure === 'declined' || item.failure === 'consent') : undefined) ?? pendingHere[0];
    const bannerRecording = bannerJob && voiceRecordings.find((rec) => rec.id === bannerJob.recordingId);
    const retryBannerRecording = (onDevice?: boolean) => (bannerJob && bannerRecording
        ? handleRetryTranscription(bannerRecording, {
            variantId: bannerJob.variantId,
            micMode: bannerJob.micMode,
            segments: bannerJob.segments,
            segmentsEncrypted: bannerJob.segmentsEncrypted,
            onDevice,
        })
        : Promise.resolve(false));
    pendingActionsRef.current = {
        retry: (onDevice) => { void retryBannerRecording(onDevice); },
        allowCloud: () => {
            // Held before the switch flips: turned on, the recording would read
            // "not ready · Retry" for the moment until its retry starts.
            const release = bannerRecording ? holdRecordingInNote(bannerRecording.id) : () => undefined;
            void setCloudAIEnabled(true)
                .then((on) => (on ? retryBannerRecording() : false))
                .catch(() => false)
                .finally(release);
        },
        downloadModel: () => {
            // After the download the saved recordings are transcribed (purpose 'protected').
            setWhisperModalPurpose('protected');
            setShowLocalWhisperModal(true);
        },
    };
    // Recorded while the phone was chosen, and then the cloud was: sent only by Retry.
    const mayGoToCloud = pendingBannerStatus === 'needsModel' && !isProtected && !speechModel.onDeviceOnly
        && !!bannerRecording?.duration && !exceedsCloudAudioLimit({ durationSeconds: bannerRecording.duration });
    const pendingBanner = pendingBannerStatus ? {
        icon: ({ waitingNetwork: 'cloud-off', failed: 'error-outline', needsModel: 'smartphone', awaitingNote: 'notes', audioOnly: 'mic-none', queued: 'schedule' } as const)[pendingBannerStatus],
        text: {
            waitingNetwork: t('recordingStatus.note.waitingNetwork', 'Waiting for network. The recording is saved on this phone; its text will appear once you’re online.'),
            failed: bannerJob?.failure === 'rejected'
                // Refused for its audio: not tried again on its own, so said why.
                ? t('recordingStatus.note.rejected', 'Couldn’t transcribe: this file can’t be read as audio. The recording is kept on this phone; it isn’t sent again unless you tap Retry.')
                : t('recordingStatus.note.failed', 'Couldn’t transcribe. The recording is saved on this phone; nothing is lost.'),
            // Protected, or "Transcribe on this phone" on without the model: the phone
            // only. Otherwise only a file too long for the cloud waits for the model.
            needsModel: phoneModelComing
                ? t('phoneSwitch.noteWaits', 'The recording is saved on this phone. Its text will appear once the speech model has downloaded.')
                : mayGoToCloud
                ? t('phoneSwitch.noteChoose', 'The recording is saved without text. Download the speech model to get it on this phone, or tap Retry to use the cloud.')
                : isProtected || speechModel.onDeviceOnly
                ? t('recordingStatus.note.needsModel', 'The recording is saved. This note is transcribed only on this phone: download the speech model to get its text.')
                : t('recordingStatus.note.tooLongForCloud', 'The recording is saved. It is too long for cloud transcription (over 30 minutes or 25 MB): download the speech model to transcribe it on this phone.'),
            queued: t('recordingStatus.note.queued', 'The recording is saved. Its text isn’t ready yet.'),
            awaitingNote: t('recordingStatus.note.awaitingNote', 'The text of the recording is ready but hasn’t been added yet. Tap Retry to add it.'),
            audioOnly: t('recordingStatus.note.cloudOff', 'Cloud AI is off in Settings. The recording is saved on this phone without text.'),
        }[pendingBannerStatus],
        retry: pendingBannerStatus === 'failed' || pendingBannerStatus === 'queued' || pendingBannerStatus === 'awaitingNote'
            || (mayGoToCloud && !phoneModelComing),
        // The cloud failed, the phone can do it: offered unless it already tried there.
        onDevice: LOCAL_WHISPER_ENABLED && speechModel.ready && !onDeviceOnlyHere && (
            (pendingBannerStatus === 'failed' && !speechModel.activeNow) || pendingBannerStatus === 'audioOnly'),
        download: LOCAL_WHISPER_ENABLED && !editorOffline && !phoneModelComing && (
            pendingBannerStatus === 'needsModel' || (pendingBannerStatus === 'audioOnly' && !speechModel.ready)),
        // Kept while cloud AI was off: turns it back on (as in Settings) and sends it.
        allowCloud: pendingBannerStatus === 'audioOnly' && !onDeviceOnlyHere,
    } : null;

    // The server would not store this recording (over its per-recording limit):
    // said once on the note, instead of a silent upload at every sync pass.
    const audioSyncLimitBytes = syncService.getAudioSyncLimitBytes();
    const audioSyncNotice = existingNote?.has_audio && existingNote.audio_file_path
        && audioSyncRefused(existingNote, audioSyncLimitBytes)
        ? t('edit.audioTooLargeToSync', 'This recording is too large to sync ({{size}} MB, limit {{limit}} MB). It stays on this phone; the note’s text still syncs.', {
            size: megabytes(existingNote.audio_too_large ?? 0),
            limit: megabytes(audioSyncLimitBytes),
        })
        : null;

    const editorHeader = useMemo(() => (
        <View>
            <HeaderTitle
                title={titleHandoffShown ?? (activeVariantId === 'original' ? title : noteTitle)}
                onChange={handleHeaderTitleChange}
                onFocus={handleHeaderTitleFocus}
                onBlur={handleHeaderTitleBlur}
                onSubmit={focusBodyFromTitle}
                inputRef={titleInputRef}
            />

            <HeaderMeta
                dateStr={dateStr}
                recordingDuration={recordingPillShown && latestRecording
                    ? latestRecording.duration
                    : (!latestRecording ? incomingRecordingDuration : null)}
                playerOpen={!!topPlayer}
                onPlayRecording={toggleTopPlayer}
                withText={listenWithText}
            >
                <VersionBar
                    versionCount={visibleImprovements.length + 1}
                    shownIndex={Math.max(0, variantOrder.indexOf(shownVariantId))}
                    shownLabel={shownVariantId === 'original'
                        ? t('edit.original', 'Original')
                        : chipTextForLabel(versionLabelOf(shownVariantId))}
                    shownIcon={shownVariantId === 'original'
                        ? 'article'
                        : variantIconFor(visibleImprovements.find((imp: any) => imp.id === shownVariantId) || { id: shownVariantId }, improvementOptionIcons)}
                    pending={!!pendingVariantId && pendingVariantId !== activeVariantId}
                    onOpenAllVersions={openVersionsSheet}
                />
            </HeaderMeta>
            {showListenTip && recordingPillShown && !topPlayer && (
                <View style={styles.listenTip}>
                    <MaterialIcons name="record-voice-over" size={16} color={colors.primary} style={styles.listenTipIcon} />
                    <Text style={styles.listenTipText}>
                        {t('edit.listenTip', 'Tap a sentence to hear it')}
                    </Text>
                    <TouchableOpacity
                        onPress={dismissListenTip}
                        style={styles.listenTipClose}
                        accessibilityRole="button"
                        accessibilityLabel={t('a11y.close', 'Close')}
                    >
                        <MaterialIcons name="close" size={20} color={colors.textSecondary} />
                    </TouchableOpacity>
                </View>
            )}
            {noSpeechPath && (
                <View style={styles.noSpeech} accessibilityLiveRegion="polite">
                    <View style={styles.noSpeechLine}>
                        <MaterialIcons name="hearing-disabled" size={18} color={colors.textSecondary} />
                        <Text style={styles.noSpeechText}>
                            {t('voice.noSpeechInRecording', 'No speech in this recording')}
                        </Text>
                    </View>
                    <View style={styles.noSpeechActions}>
                        <TouchableOpacity
                            onPress={() => noSpeechActionsRef.current.play(noSpeechPath)}
                            style={styles.noSpeechButton}
                            accessibilityRole="button"
                            accessibilityLabel={t('voice.playRecording', 'Play the recording')}
                        >
                            <MaterialIcons name="play-arrow" size={20} color={colors.primary} />
                            <Text style={styles.noSpeechButtonText}>{t('listen.play', 'Play')}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            onPress={() => noSpeechActionsRef.current.recordAgain(noSpeechPath)}
                            style={styles.noSpeechButton}
                            accessibilityRole="button"
                            accessibilityHint={t('voice.recordAgainHint', 'Delete and record again')}
                        >
                            <MaterialIcons name="mic" size={20} color={colors.primary} />
                            <Text style={styles.noSpeechButtonText}>{t('voice.recordAgain', 'Record again')}</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            )}
            {pendingBanner && (
                <View style={styles.noSpeech} accessibilityLiveRegion="polite">
                    <View style={styles.noSpeechLine}>
                        <MaterialIcons name={pendingBanner.icon} size={18} color={colors.textSecondary} />
                        <Text style={[styles.noSpeechText, styles.pendingText]}>{pendingBanner.text}</Text>
                    </View>
                    {(pendingBanner.retry || pendingBanner.onDevice || pendingBanner.download || pendingBanner.allowCloud) && (
                        <View style={styles.noSpeechActions}>
                            {pendingBanner.retry && (
                                <TouchableOpacity
                                    onPress={() => pendingActionsRef.current.retry()}
                                    style={styles.noSpeechButton}
                                    accessibilityRole="button"
                                >
                                    <MaterialIcons name="refresh" size={20} color={colors.primary} />
                                    <Text style={styles.noSpeechButtonText}>{t('recordingStatus.retry', 'Retry')}</Text>
                                </TouchableOpacity>
                            )}
                            {pendingBanner.onDevice && (
                                <TouchableOpacity
                                    onPress={() => pendingActionsRef.current.retry(true)}
                                    style={styles.noSpeechButton}
                                    accessibilityRole="button"
                                >
                                    <MaterialIcons name="smartphone" size={20} color={colors.primary} />
                                    <Text style={styles.noSpeechButtonText}>{t('recordingStatus.onDevice', 'Transcribe on this phone')}</Text>
                                </TouchableOpacity>
                            )}
                            {pendingBanner.download && (
                                <TouchableOpacity
                                    onPress={() => pendingActionsRef.current.downloadModel()}
                                    style={styles.noSpeechButton}
                                    accessibilityRole="button"
                                >
                                    <MaterialIcons name="download" size={20} color={colors.primary} />
                                    <Text style={styles.noSpeechButtonText}>{t('edit.protected.modelDownload', 'Download model')}</Text>
                                </TouchableOpacity>
                            )}
                            {pendingBanner.allowCloud && (
                                <TouchableOpacity
                                    onPress={() => pendingActionsRef.current.allowCloud()}
                                    style={styles.noSpeechButton}
                                    accessibilityRole="button"
                                >
                                    <MaterialIcons name="cloud-upload" size={20} color={colors.primary} />
                                    <Text style={styles.noSpeechButtonText}>{t('cloudAI.turnOn', 'Turn on cloud AI')}</Text>
                                </TouchableOpacity>
                            )}
                        </View>
                    )}
                </View>
            )}
            {audioSyncNotice && (
                <View style={styles.noSpeech} accessibilityLiveRegion="polite">
                    <View style={styles.noSpeechLine}>
                        <MaterialIcons name="cloud-off" size={18} color={colors.textSecondary} />
                        <Text style={[styles.noSpeechText, styles.pendingText]}>{audioSyncNotice}</Text>
                    </View>
                </View>
            )}
            {topPlayer && (
                <View style={styles.topPlayer}>
                    <AudioPlayer
                        key={topPlayer.uri}
                        audioUri={topPlayer.uri}
                        duration={topPlayer.duration}
                        // No autoPlay: playback starts only on its own Play button.
                        onClose={closeTopPlayer}
                    />
                </View>
            )}

        </View>
    ), [
        scheme,
        activeVariantId,
        pendingVariantId,
        shownVariantId,
        variantOrder,
        versionLabelOf,
        openCompareForActive,
        dateStr,
        handleHeaderTitleFocus,
        handleHeaderTitleBlur,
        handleHeaderTitleChange,
        titleHandoffShown,
        improvementOptionIcons,
        noteTitle,
        openVersionsSheet,
        focusBodyFromTitle,
        t,
        title,
        variantDisplayLabels,
        visibleImprovements,
        latestRecording,
        recordingPillShown,
        listenWithText,
        showListenTip,
        dismissListenTip,
        topPlayer,
        toggleTopPlayer,
        closeTopPlayer,
        noSpeechPath,
        pendingBannerStatus,
        audioSyncNotice,
        speechModel.ready,
        speechModel.activeNow,
        speechModel.onDeviceOnly,
        editorOffline,
    ]);

    return (
        <ScreenContainer>

            <View style={styles.header}>
                <TouchableOpacity onPress={handleBack} style={[styles.iconButton, styles.headerEdgeLeft]} accessibilityRole="button" accessibilityLabel={t("a11y.back", "Back")}>
                    <MaterialIcons name="arrow-back" size={24} color={colors.text} style={rtlFlip} />
                </TouchableOpacity>
                <View style={[styles.headerRight, compactHeader && styles.headerRightCompact]}>
                    {/* Fixed places, counted from the right edge: ⋮, Improve, Aa, Undo.
                        They stay while typing (the toolbar's keyboard button ends it):
                        a ✓ that took the place of ⋮ as the keyboard rose was pressed
                        by mistake. Redo shows only when there is something to redo;
                        its place is kept, so that Undo does not move. */}
                    {editMode === 'raw' && isEditing && (
                        // The Markdown field has no toolbar to close the keyboard with.
                        <TouchableOpacity onPress={handleCheckPress} style={styles.iconButton} accessibilityRole="button" accessibilityLabel={t("a11y.done", "Done editing")}>
                            <MaterialIcons name="check" size={24} color={colors.text} />
                        </TouchableOpacity>
                    )}
                    {(canUndo || canRedo) && (
                        <TouchableOpacity
                            onPress={handleUndo}
                            style={styles.iconButton}
                            accessibilityRole="button" accessibilityLabel={t("a11y.undo", "Undo")}
                            accessibilityState={{ disabled: !canUndo }}
                            disabled={!canUndo}
                        >
                            <MaterialIcons name="undo" size={24} color={canUndo ? colors.text : colors.textMuted} />
                        </TouchableOpacity>
                    )}
                    {canRedo ? (
                        <TouchableOpacity
                            onPress={handleRedo}
                            style={styles.iconButton}
                            accessibilityRole="button" accessibilityLabel={t("a11y.redo", "Redo")}
                        >
                            <MaterialIcons name="redo" size={24} color={colors.text} />
                        </TouchableOpacity>
                    ) : canUndo && <View style={styles.iconButton} />}

                    {/* Voice Recordings List Button - Only show if recordings exist */}
                    {/* On phones these two live in the ⋮ menu (see editorHeaderLayout). */}
                    {!headerLayout.secondaryInMenu && voiceRecordings.length > 0 && (
                        <TouchableOpacity
                            onPress={() => {
                                void clearInlineEditorAudio();
                                closeTopPlayer();
                                setShowRecordingsList(true);
                            }}
                            style={styles.iconButton}
                            onLongPress={() => showToast(t("a11y.voiceRecordings", "Voice recordings"), 3000)}
                            accessibilityRole="button" accessibilityLabel={t("a11y.voiceRecordings", "Voice recordings")}
                        >
                            <MaterialIcons name="graphic-eq" size={24} color={colors.text} />
                        </TouchableOpacity>
                    )}



                    {!headerLayout.secondaryInMenu && DRAWING_ENABLED && editMode === 'visual' && (
                        <TouchableOpacity
                            onPress={handleNewDrawing}
                            style={styles.iconButton}
                            onLongPress={() => showToast(t("a11y.draw", "Draw"), 3000)}
                            accessibilityRole="button" accessibilityLabel={t("a11y.draw", "Draw")}
                        >
                            <MaterialCommunityIcons name="draw" size={24} color={colors.text} />
                        </TouchableOpacity>
                    )}

                    {/* Text appearance: in the ⋮ menu on phones, where it looked like the toolbar's Aa. */}
                    {!headerLayout.secondaryInMenu && <TouchableOpacity
                        onPress={() => setShowAppearanceModal(true)}
                        style={styles.iconButton}
                        onLongPress={() => showToast(t("a11y.textAppearance", "Text appearance"), 3000)}
                        accessibilityRole="button" accessibilityLabel={t("a11y.textAppearance", "Text appearance")}
                    >
                        <MaterialIcons name="text-fields" size={24} color={colors.text} />
                    </TouchableOpacity>}
                    {/* Improve: a labelled pill where it fits, so the sparkle is not
                        mistaken for "ask AI". Same place in every state. */}
                    <TouchableOpacity
                        onPress={openImprove}
                        style={[
                            improveLabelled ? styles.improvePill : styles.iconButton,
                            (!canUseAI || isAIProcessing) && styles.disabledIcon,
                        ]}
                        disabled={isAIProcessing || !canUseAI}
                        onLongPress={() => showToast(t("a11y.improveWithAI", "Improve with AI"), 3000)}
                        accessibilityRole="button" accessibilityLabel={t("a11y.improveWithAI", "Improve with AI")}
                        accessibilityState={{ disabled: isAIProcessing || !canUseAI, busy: isAIProcessing }}
                    >
                        <View style={improveLabelled ? styles.improvePillInner : undefined}>
                            {isAIProcessing ? (
                                <View style={improveLabelled ? styles.improvePillIcon : undefined}>
                                    <ActivityIndicator size="small" color={colors.primary} />
                                </View>
                            ) : (
                                <MaterialIcons
                                    name="auto-awesome"
                                    size={improveLabelled ? 18 : 24}
                                    color={canUseAI ? (improveLabelled ? colors.primary : aiReady ? colors.text : colors.textSecondary) : colors.textMuted}
                                />
                            )}
                            {improveLabelled && (
                                <Text style={styles.improvePillText} numberOfLines={1} maxFontSizeMultiplier={IMPROVE_LABEL_MAX_FONT_SCALE}>
                                    {t('edit.improveAction', 'Improve')}
                                </Text>
                            )}
                        </View>
                    </TouchableOpacity>

                    <TouchableOpacity onPress={openMenu} style={styles.iconButton} accessibilityRole="button" accessibilityLabel={t("a11y.moreOptions", "More options")}>
                        <MaterialIcons name="more-vert" size={24} color={colors.text} />
                    </TouchableOpacity>
                </View>
            </View>

            {/* AI result preview: review before anything is written to the note */}
            <Modal
                visible={!!improvementPreview}
                transparent
                animationType="slide"
                onRequestClose={handlePreviewDiscard}
            >
                <TouchableWithoutFeedback accessible={false} onPress={handlePreviewDiscard}>
                    <View style={styles.modalOverlay}>
                        <TouchableWithoutFeedback accessible={false} onPress={() => { }}>
                            <View style={[styles.aiModalContent, { paddingBottom: Math.max(insets.bottom, 0) + 16 }]}>
                                <View style={styles.aiModalHeader}>
                                    <Text style={[styles.aiModalTitle, styles.aiModalTitleInline]} numberOfLines={1}>
                                        {getLocalizedPresetLabel(improvementPreview?.option, t) || t('edit.improvePreview.title')}
                                    </Text>
                                    <TouchableOpacity onPress={handlePreviewDiscard} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("a11y.close", "Close")}>
                                        <MaterialIcons name="close" size={22} color={colors.textSecondary} />
                                    </TouchableOpacity>
                                </View>

                                {/* Named only when there is a choice of source (P3-6). */}
                                {improvementPreview && visibleImprovements.length > 0 && (
                                    <View style={styles.previewSourceLine}>
                                        <MaterialIcons name="subdirectory-arrow-right" size={16} color={colors.textSecondary} style={rtlFlip} />
                                        <Text style={styles.previewSourceText} numberOfLines={2}>
                                            {t('edit.versions.basedOn', 'Based on:')}{' '}
                                            <Text style={styles.improveSourceName}>{versionLabelOf(improvementPreview.variantId)}</Text>
                                        </Text>
                                    </View>
                                )}
                                <Text style={styles.previewReviewHint}>
                                    {t('edit.improvePreview.reviewHint', 'Check names, amounts and dates. Accept creates a separate version; the original stays safe.')}
                                </Text>
                                <PreviewBody>
                                    <MarkdownPreview
                                        content={improvementPreview?.resultText || ''}
                                        fontSize={fontSize}
                                        selectable
                                    />
                                </PreviewBody>
                                {guestAiLine ? <Text style={[styles.previewReviewHint, styles.guestAiLine]}>{guestAiLine}</Text> : null}

                                {isPreviewRegenerating && (
                                    <View style={styles.previewLoadingRow}>
                                        <ActivityIndicator size="small" color={colors.primary} />
                                        <Text style={styles.previewLoadingText}>{t('edit.improvePreview.working')}</Text>
                                    </View>
                                )}

                                {/* The app's dialog pattern: the main action as a pill, the
                                    others as quiet text buttons under it. */}
                                <View style={styles.previewActions}>
                                    {/* Compare sits beside Accept: check what changed, then decide. */}
                                    <View style={[styles.previewMainRow, previewStacked && styles.previewMainRowStacked]}>
                                        <TouchableOpacity
                                            style={[styles.previewButtonOutline, previewStacked && styles.previewButtonStacked, isPreviewRegenerating && { opacity: 0.5 }]}
                                            onPress={() => setShowPreviewCompare(true)}
                                            disabled={isPreviewRegenerating}
                                            activeOpacity={0.7}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('edit.improvePreview.compareA11y', 'Compare the result with {{name}}', { name: improvementPreview ? versionLabelOf(improvementPreview.variantId) : '' })}
                                        >
                                            <MaterialIcons name="compare-arrows" size={18} color={colors.primary} />
                                            <Text style={styles.previewButtonOutlineText} numberOfLines={2}>
                                                {t('edit.versions.compareShort', 'Compare')}
                                            </Text>
                                        </TouchableOpacity>
                                        <TouchableOpacity
                                            style={[styles.previewButtonPrimary, styles.previewButtonPrimaryInRow, previewStacked && styles.previewButtonStacked, isPreviewRegenerating && { opacity: 0.5 }]}
                                            onPress={handlePreviewAccept}
                                            disabled={isPreviewRegenerating}
                                            activeOpacity={0.85}
                                            accessibilityRole="button"
                                        >
                                            <Text style={styles.previewButtonPrimaryText} numberOfLines={2}>
                                                {t('edit.improvePreview.accept')}
                                            </Text>
                                        </TouchableOpacity>
                                    </View>
                                    <View style={styles.previewSecondaryRow}>
                                        {/* Another try of a guest: not offered when none is left. */}
                                        {guestAiLeft !== 0 && (
                                            <TouchableOpacity
                                                style={styles.previewButtonSecondary}
                                                onPress={handlePreviewRetry}
                                                disabled={isPreviewRegenerating}
                                                activeOpacity={0.6}
                                                accessibilityRole="button"
                                            >
                                                <MaterialIcons name="refresh" size={18} color={colors.textSecondary} />
                                                <Text style={styles.previewButtonSecondaryText}>
                                                    {t('edit.improvePreview.retry')}
                                                </Text>
                                            </TouchableOpacity>
                                        )}
                                        <TouchableOpacity
                                            style={styles.previewButtonSecondary}
                                            onPress={handlePreviewDiscard}
                                            disabled={isPreviewRegenerating}
                                            activeOpacity={0.6}
                                            accessibilityRole="button"
                                        >
                                            <MaterialIcons name="close" size={18} color={colors.textSecondary} />
                                            <Text style={styles.previewButtonSecondaryText}>
                                                {t('edit.improvePreview.discard')}
                                            </Text>
                                        </TouchableOpacity>
                                    </View>
                                </View>
                            </View>
                        </TouchableWithoutFeedback>
                    </View>
                </TouchableWithoutFeedback>
                {/* Inside the preview's modal: iOS presents it on top of the sheet. */}
                <CompareVersionsModal
                    visible={showPreviewCompare && !!improvementPreview}
                    versionLabel={getLocalizedPresetLabel(improvementPreview?.option, t) || t('edit.improvePreview.title')}
                    bases={improvementPreview ? [{
                        id: improvementPreview.variantId,
                        label: versionLabelOf(improvementPreview.variantId),
                        text: richContentToReadableText(improvementPreview.sourceText),
                    }] : []}
                    versionText={improvementPreview ? richContentToReadableText(normalizeModelMarkdownForEditor(improvementPreview.resultText)) : ''}
                    onClose={() => setShowPreviewCompare(false)}
                />
            </Modal>

            {/* AI Options Modal */}
            <Modal
                visible={showAIModal}
                transparent
                animationType="slide"
                onRequestClose={() => setShowAIModal(false)}
            >
                <GestureHandlerRootView style={{ flex: 1 }}>
                    <TouchableWithoutFeedback accessible={false} onPress={() => setShowAIModal(false)}>
                        <View style={styles.modalOverlay}>
                            <TouchableWithoutFeedback accessible={false} onPress={() => { }}>
                                <View style={[styles.aiModalContent, { paddingBottom: Math.max(insets.bottom, 0) + 16 }]}>
                                    <View style={styles.aiModalHeader}>
                                        <Text style={[styles.aiModalTitle, styles.aiModalTitleInline]}>{t("edit.improveText", "Improve Text with AI")}</Text>
                                        <View style={styles.aiActions}>
                                            <TouchableOpacity
                                                style={styles.aiActionButton}
                                                onPress={() => setShowPromptBuilder(true)}
                                            >
                                                <MaterialIcons name="add" size={18} color={colors.primary} />
                                                <Text style={styles.aiActionText}>{t("edit.newPrompt", "New prompt")}</Text>
                                            </TouchableOpacity>
                                        </View>
                                    </View>

                                    {guestAiLine ? <Text style={styles.previewReviewHint}>{guestAiLine}</Text> : null}
                                    {visibleImprovements.length > 0 && (
                                        // What the action will work on: the version being read
                                        // by default, changeable. The result is always a new version.
                                        <View style={styles.improveSourceBox}>
                                            <TouchableOpacity
                                                style={styles.improveSourceRow}
                                                onPress={() => setShowImproveSourcePicker((open) => !open)}
                                                accessibilityRole="button"
                                                accessibilityLabel={t('edit.versions.basedOnA11y', 'Based on: {{name}}', { name: versionLabelOf(improveSource) })}
                                                accessibilityHint={t('edit.versions.basedOnChangeHint', 'Choose another version to work on')}
                                                accessibilityState={{ expanded: showImproveSourcePicker }}
                                            >
                                                <MaterialIcons
                                                    name={improveSource === 'original' ? 'article' : (variantIconFor(visibleImprovements.find((imp: any) => imp.id === improveSource) || { id: improveSource }, improvementOptionIcons) as any)}
                                                    size={18}
                                                    color={colors.textSecondary}
                                                />
                                                <Text style={styles.improveSourceText} numberOfLines={2}>
                                                    {t('edit.versions.basedOn', 'Based on:')}{' '}
                                                    <Text style={styles.improveSourceName}>{versionLabelOf(improveSource)}</Text>
                                                </Text>
                                                {/* With large text the version name needs the room; the chevron stays. */}
                                                {fontScale <= 1.3 && <Text style={styles.improveSourceChange}>{t('edit.versions.change', 'Change')}</Text>}
                                                <MaterialIcons name={showImproveSourcePicker ? 'expand-less' : 'expand-more'} size={20} color={colors.primary} />
                                            </TouchableOpacity>
                                            {showImproveSourcePicker && (
                                                <ScrollView style={styles.improveSourceList} nestedScrollEnabled>
                                                    {['original', ...visibleImprovements.map((imp: any) => imp.id)].map((id) => {
                                                        const selected = id === improveSource;
                                                        return (
                                                            <TouchableOpacity
                                                                key={id}
                                                                style={styles.improveSourceOption}
                                                                onPress={() => { improveSourceChosenRef.current = true; setImproveSource(id); setShowImproveSourcePicker(false); }}
                                                                accessibilityRole="radio"
                                                                accessibilityState={{ selected }}
                                                                accessibilityLabel={versionLabelOf(id)}
                                                            >
                                                                <Text
                                                                    style={[styles.improveSourceOptionText, selected && styles.improveSourceOptionTextActive]}
                                                                    numberOfLines={2}
                                                                >
                                                                    {versionLabelOf(id)}
                                                                </Text>
                                                                {id === activeVariantId && (
                                                                    <Text style={styles.improveSourceOptionMeta} numberOfLines={1}>
                                                                        {t('edit.versions.openNow', 'open now')}
                                                                    </Text>
                                                                )}
                                                                <MaterialIcons
                                                                    name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
                                                                    size={20}
                                                                    color={selected ? colors.primary : colors.textTertiary}
                                                                />
                                                            </TouchableOpacity>
                                                        );
                                                    })}
                                                </ScrollView>
                                            )}
                                        </View>
                                    )}

                                    {/* Custom Instruction Box */}
                                    <View style={styles.customInstructionBox}>
                                        <View style={styles.customHeaderRow}>
                                            <TouchableOpacity
                                                style={styles.customLabelContainer}
                                                onPress={() => setShowCustomInput(!showCustomInput)}
                                            >
                                                {/* Collapsed, it reads as an empty field to type into. */}
                                                <MaterialIcons
                                                    name={showCustomInput ? "expand-less" : "edit"}
                                                    size={showCustomInput ? 22 : 18}
                                                    color={colors.textSecondary}
                                                />
                                                {showCustomInput ? (
                                                    <Text style={styles.customBoxLabel}>{t("edit.customInstruction", "Custom Instruction")}</Text>
                                                ) : (
                                                    <Text style={styles.customBoxPlaceholder} numberOfLines={1}>
                                                        {t("edit.customInstructionCollapsed", "Write your own instruction…")}
                                                    </Text>
                                                )}
                                            </TouchableOpacity>

                                            <TouchableOpacity
                                                style={styles.customMicHeaderButton}
                                                onPress={handleVoiceInstructionStart}
                                                accessibilityRole="button"
                                                accessibilityLabel={t('a11y.dictateInstruction', 'Say the instruction')}
                                            >
                                                <MaterialIcons name="mic-none" size={22} color={colors.textSecondary} />
                                            </TouchableOpacity>
                                        </View>

                                        {showCustomInput && (
                                            <View style={styles.customExpandedContent}>
                                                <View style={styles.customInputRow}>
                                                    <TextInput
                                                        style={styles.customInstructionInput}
                                                        placeholder={t('edit.customInstructionPlaceholder', 'For example: make it shorter, or translate to Spanish')}
                                                        placeholderTextColor={colors.textMuted}
                                                        value={customInstruction}
                                                        onChangeText={setCustomInstruction}
                                                        multiline
                                                        maxLength={200}
                                                    />
                                                </View>
                                                <TouchableOpacity
                                                    style={[
                                                        styles.runCustomButton,
                                                        !customInstruction.trim() && styles.runCustomButtonDisabled
                                                    ]}
                                                    onPress={handleApplyCustomInstruction}
                                                    disabled={!customInstruction.trim() || isAIProcessing}
                                                >
                                                    <Text style={styles.runCustomButtonText}>{t("edit.applyInstruction", "Apply Instruction")}</Text>
                                                    <MaterialIcons name="arrow-forward" size={18} color={colors.onPrimary} style={rtlFlip} />
                                                </TouchableOpacity>
                                            </View>
                                        )}
                                    </View>

                                    <View style={styles.divider} />
                                    <View style={styles.aiScrollableArea}>
                                        {aiOptionsLoading ? (
                                            <View style={styles.aiLoader}>
                                                <ActivityIndicator color={colors.primary} />
                                            </View>
                                        ) : (
                                            <DraggableFlatList
                                                style={styles.aiList}
                                                contentContainerStyle={styles.aiListContent}
                                                data={aiOptions.length > 0 ? aiOptions : DEFAULT_IMPROVEMENT_OPTIONS}
                                                keyExtractor={(item) => item.id}
                                                onDragEnd={({ data }) => handleReorderEnd(data)}
                                                showsVerticalScrollIndicator
                                                scrollIndicatorInsets={{ right: 1 }}
                                                nestedScrollEnabled
                                                keyboardShouldPersistTaps="handled"
                                                renderItem={({ item, drag, isActive }: RenderItemParams<AIImprovementOption>) => (
                                                    <ScaleDecorator>
                                                        <TouchableOpacity
                                                            style={[
                                                                styles.aiOptionItem,
                                                                styles.aiReorderItem,
                                                                isActive && styles.aiOptionActive
                                                            ]}
                                                            onPress={() => {
                                                                if (!isActive) handleAIImprovement(item);
                                                            }}
                                                            onLongPress={() => {
                                                                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                                                drag();
                                                            }}
                                                            disabled={isActive}
                                                            activeOpacity={0.7}
                                                        >
                                                            <View style={styles.aiOptionIconContainer}>
                                                                <MaterialIcons name={item.icon as any} size={22} color={colors.textSecondary} />
                                                            </View>
                                                            <View style={styles.aiOptionTextWrapper}>
                                                                <Text style={styles.aiOptionLabel}>{getLocalizedPresetLabel(item, t)}</Text>
                                                                {(() => {
                                                                    const description = getLocalizedPresetDescription(item, t);
                                                                    return description != null
                                                                        ? <Text style={styles.aiOptionPrompt} numberOfLines={2}>{description}</Text>
                                                                        : renderOptionPrompt(item.prompt);
                                                                })()}
                                                            </View>
                                                            {item.isCustom && (
                                                                <TouchableOpacity
                                                                    onPress={() => handleDeletePrompt(item.id)}
                                                                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                                                    style={{ padding: 8, marginRight: 4 }}
                                                                >
                                                                    <MaterialIcons name="delete-outline" size={22} color={colors.textTertiary} />
                                                                </TouchableOpacity>
                                                            )}
                                                        </TouchableOpacity>
                                                    </ScaleDecorator>
                                                )}
                                            />
                                        )}
                                    </View>
                                    <TouchableOpacity
                                        style={styles.aiCloseButton}
                                        onPress={() => setShowAIModal(false)}
                                    >
                                        <Text style={styles.aiCloseButtonText}>{t('common.cancel', 'Cancel')}</Text>
                                    </TouchableOpacity>
                                </View>
                            </TouchableWithoutFeedback>
                        </View>
                    </TouchableWithoutFeedback>
                </GestureHandlerRootView>
            </Modal>

            {/* Prompt Builder Modal */}
            <Modal
                visible={showPromptBuilder}
                transparent
                animationType="fade"
                onRequestClose={closePromptBuilder}
            >
                <TouchableWithoutFeedback accessible={false} onPress={closePromptBuilder}>
                    <GestureHandlerRootView style={styles.modalOverlay}>
                        <TouchableWithoutFeedback accessible={false}>
                            <KeyboardAvoidingView
                                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                                style={styles.promptBuilderWrapper}
                            >
                                <View style={[styles.promptBuilderContent, { paddingBottom: insets.bottom + spacing.m }]}>
                                    <Text style={styles.aiModalTitle}>{t("edit.newPrompt", "New Prompt")}</Text>
                                    <View>
                                        <Text style={styles.promptHelper}>{t('alerts.promptIcon', 'Icon')}</Text>
                                        <ScrollView
                                            horizontal
                                            showsHorizontalScrollIndicator={false}
                                            contentContainerStyle={styles.iconPickerRow}
                                        >
                                            {ICON_CHOICES.map((icon) => {
                                                const selected = newPromptIcon === icon;
                                                return (
                                                    <TouchableOpacity
                                                        key={icon}
                                                        style={[
                                                            styles.iconChoice,
                                                            selected && styles.iconChoiceSelected,
                                                        ]}
                                                        onPress={() => setNewPromptIcon(icon)}
                                                    >
                                                        <MaterialIcons
                                                            name={icon as any}
                                                            size={22}
                                                            color={selected ? colors.onPrimary : colors.text}
                                                        />
                                                    </TouchableOpacity>
                                                );
                                            })}
                                        </ScrollView>
                                    </View>
                                    <TextInput
                                        style={styles.promptInput}
                                        placeholder={t('edit.promptNamePlaceholder', 'Prompt name')}
                                        placeholderTextColor={colors.textMuted}
                                        value={newPromptTitle}
                                        onChangeText={setNewPromptTitle}
                                    />
                                    <TextInput
                                        style={[styles.promptInput, styles.promptTextarea]}
                                        placeholder={t('edit.promptTextPlaceholder', 'Prompt text')}
                                        placeholderTextColor={colors.textMuted}
                                        value={newPromptTemplate}
                                        onChangeText={setNewPromptTemplate}
                                        multiline
                                        textAlignVertical="top"
                                    />
                                    <Text style={styles.promptHint}>
                                        {t('alerts.promptHelper', 'Write {text} where the note text should go.')}
                                    </Text>
                                    <View style={styles.promptPreviewBox}>
                                        <Text style={styles.promptPreviewLabel}>{t("edit.preview", "Preview")}</Text>
                                        {renderPromptPreview()}
                                    </View>

                                    <View style={styles.promptActions}>
                                        <TouchableOpacity
                                            style={styles.promptCancel}
                                            onPress={closePromptBuilder}
                                        >
                                            <Text style={styles.aiCloseButtonText}>{t('common.cancel', 'Cancel')}</Text>
                                        </TouchableOpacity>
                                        <TouchableOpacity
                                            style={[
                                                styles.savePromptButton,
                                                (!newPromptTitle.trim() || !newPromptTemplate.trim()) && styles.savePromptDisabled,
                                            ]}
                                            disabled={!newPromptTitle.trim() || !newPromptTemplate.trim()}
                                            onPress={handleCreatePrompt}
                                        >
                                            <Text style={styles.savePromptText}>{t('common.save', 'Save')}</Text>
                                        </TouchableOpacity>
                                    </View>
                                </View>
                            </KeyboardAvoidingView>
                        </TouchableWithoutFeedback>
                    </GestureHandlerRootView>
                </TouchableWithoutFeedback>
            </Modal>

            {/* Dropdown Menu */}
            <Modal
                visible={showMenu}
                transparent
                animationType="fade"
                onRequestClose={() => setShowMenu(false)}
            >
                <TouchableWithoutFeedback accessible={false} onPress={() => setShowMenu(false)}>
                    <View style={styles.menuOverlay}>
                        {/* Capped to the window and scrollable: in landscape on a tablet, or with a
                            large font, the full menu is taller than the screen. Read on open. */}
                        <View style={[styles.menuContainer, { maxHeight: Dimensions.get('window').height - 80 - Math.max(insets.bottom, spacing.m) }]}>
                        <ScrollView style={styles.menuScroll} bounces={false} showsVerticalScrollIndicator>
                            {/* Visual vs Markdown editing lives in Text appearance (the Aa button). */}
                            {existingNote && noteShortcuts && (
                                <TouchableOpacity onPress={pinShortcut} accessibilityRole="button" accessibilityLabel={t('edit.pinShortcut')} style={styles.menuItem}>
                                    <MaterialIcons name="add-to-home-screen" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                    <Text style={styles.menuItemText}>{t('edit.pinShortcut')}</Text>
                                </TouchableOpacity>
                            )}
                            <TouchableOpacity
                                onPress={() => { setShowMenu(false); setShowShareSheet(true); }}
                                style={styles.menuItem}
                                accessibilityRole="button" accessibilityLabel={t("edit.share.menu", "Share…")}
                            >
                                <MaterialIcons name="ios-share" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                <Text style={styles.menuItemText}>{t("edit.share.menu", "Share…")}</Text>
                            </TouchableOpacity>

                            <View style={styles.menuDivider} />
                            <TouchableOpacity onPress={handleFindTasks} style={styles.menuItem} accessibilityRole="button" accessibilityLabel={t("edit.tasks.find", "Find tasks")}>
                                <MaterialIcons name="task-alt" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                <Text style={styles.menuItemText}>{t("edit.tasks.find", "Find tasks")}</Text>
                            </TouchableOpacity>
                            {/* Phones: occasional header actions, so the header keeps fixed places. */}
                            {headerLayout.secondaryInMenu && (
                                <>
                                    <View style={styles.menuDivider} />
                                    {voiceRecordings.length > 0 && (
                                        <TouchableOpacity
                                            onPress={() => {
                                                setShowMenu(false);
                                                void clearInlineEditorAudio();
                                                closeTopPlayer();
                                                setShowRecordingsList(true);
                                            }}
                                            style={styles.menuItem}
                                            accessibilityRole="button" accessibilityLabel={t("a11y.voiceRecordings", "Voice recordings")}
                                        >
                                            <MaterialIcons name="graphic-eq" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                            <Text style={styles.menuItemText}>{t("a11y.voiceRecordings", "Voice recordings")}</Text>
                                        </TouchableOpacity>
                                    )}
                                    {DRAWING_ENABLED && editMode === 'visual' && (
                                        <TouchableOpacity
                                            onPress={() => {
                                                setShowMenu(false);
                                                void handleNewDrawing();
                                            }}
                                            style={styles.menuItem}
                                            accessibilityRole="button" accessibilityLabel={t("a11y.draw", "Draw")}
                                        >
                                            <MaterialCommunityIcons name="draw" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                            <Text style={styles.menuItemText}>{t("a11y.draw", "Draw")}</Text>
                                        </TouchableOpacity>
                                    )}
                                    <TouchableOpacity
                                        onPress={() => {
                                            setShowMenu(false);
                                            setShowAppearanceModal(true);
                                        }}
                                        style={styles.menuItem}
                                        accessibilityRole="button" accessibilityLabel={t("a11y.textAppearance", "Text appearance")}
                                    >
                                        <MaterialIcons name="text-fields" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                        <Text style={styles.menuItemText}>{t("a11y.textAppearance", "Text appearance")}</Text>
                                    </TouchableOpacity>
                                </>
                            )}
                            <View style={styles.menuDivider} />

                            <TouchableOpacity
                                onPress={() => {
                                    setShowMenu(false);
                                    void (isProtected ? handleUnprotectNote() : handleProtectNote());
                                }}
                                style={styles.menuItem}
                                accessibilityRole="button" accessibilityLabel={isProtected ? t('edit.protected.unprotect', 'Remove protection') : t('edit.protected.protectNote', 'Protect note')}
                            >
                                <MaterialIcons
                                    name={isProtected ? 'remove-moderator' : 'shield'}
                                    size={20}
                                    color={colors.textSecondary}
                                    style={styles.menuItemIcon}
                                />
                                <Text style={styles.menuItemText}>
                                    {isProtected ? t('edit.protected.unprotect', 'Remove protection') : t('edit.protected.protectNote', 'Protect note')}
                                </Text>
                            </TouchableOpacity>
                            {isProtected && (
                                <TouchableOpacity
                                    onPress={() => {
                                        setShowMenu(false);
                                        void handleProtectedSyncToggle();
                                    }}
                                    style={styles.menuItem}
                                    accessibilityRole="button"
                                >
                                    <MaterialIcons
                                        name={effectiveStorageScope === 'sync' ? (accountEncrypted ? 'cloud-done' : 'cloud-queue') : 'cloud-off'}
                                        size={20}
                                        color={colors.textSecondary}
                                        style={styles.menuItemIcon}
                                    />
                                    <View style={{ flex: 1 }}>
                                        <Text style={styles.menuItemText}>
                                            {effectiveStorageScope === 'sync'
                                                ? t('edit.protected.syncOn', 'Sync: on')
                                                : t('edit.protected.syncOffLabel', 'Sync: off')}
                                        </Text>
                                        <Text style={styles.menuItemHint}>
                                            {effectiveStorageScope !== 'sync'
                                                ? t('edit.protected.hintLocal', 'Only on this device')
                                                : accountEncrypted
                                                    ? t('edit.protected.hintEncrypted', 'End-to-end encrypted')
                                                    : t('edit.protected.hintWaiting', 'Waits for end-to-end encryption')}
                                        </Text>
                                    </View>
                                </TouchableOpacity>
                            )}
                            <View style={styles.menuDivider} />

                            <TouchableOpacity onPress={handleDelete} style={styles.menuItem} accessibilityRole="button" accessibilityLabel={t("edit.deleteNote", "Delete Note")}>
                                <MaterialIcons name="delete-outline" size={20} color={colors.error} style={styles.menuItemIcon} />
                                <Text style={[styles.menuItemText, { color: colors.error }]}>{t("edit.deleteNote", "Delete Note")}</Text>
                            </TouchableOpacity>
                        </ScrollView>
                        </View>
                    </View>
                </TouchableWithoutFeedback>
            </Modal>


            {/* Share: copy, send or save the version being read. */}
            <Modal
                visible={showShareSheet}
                onShow={() => setShowMoreShare(false)}
                onDismiss={runPendingShare}
                transparent
                animationType="slide"
                statusBarTranslucent
                navigationBarTranslucent
                onRequestClose={() => setShowShareSheet(false)}
            >
                <TouchableWithoutFeedback accessible={false} onPress={() => setShowShareSheet(false)}>
                    <View style={styles.shareOverlay}>
                        <TouchableWithoutFeedback accessible={false}>
                            <View style={[styles.shareSheet, { paddingBottom: Math.max(insets.bottom, spacing.m) }]}>
                                <Text style={styles.shareTitle} accessibilityRole="header">{t('edit.share.title', 'Share')}</Text>
                                <ScrollView bounces={false} style={styles.shareList}>
                                    {[
                                        { key: 'share', icon: 'share', label: t('edit.share.sendText', 'Send text…'), run: handleShareText, allowed: canShareOrExport },
                                        { key: 'copy', icon: 'content-copy', label: t('edit.share.copyText', 'Copy text'), run: handleCopyPlainText, allowed: true },
                                        { key: 'image', icon: 'image', label: t('edit.share.image', 'Send as image…'), run: handleExportImage, allowed: canShareOrExport },
                                        { key: 'audio', icon: 'audiotrack', label: preparingAudioShare ? t('edit.share.audioPreparing', 'Preparing the recording…') : t('edit.share.audio', 'Send recording…'), run: handleShareAudio, allowed: canShareOrExport && noteAudioFiles().length > 0, busy: preparingAudioShare },
                                        // For those who know what Markdown is.
                                        { key: 'md', icon: 'file-present', label: t('edit.share.markdownFile', 'Send as Markdown file…'), run: handleExportMarkdownFile, allowed: showMoreShare && canShareOrExport },
                                        { key: 'copyMd', icon: 'code', label: t('edit.share.copyMarkdown', 'Copy as Markdown'), run: handleCopyMarkdown, allowed: showMoreShare },
                                    ].filter((item) => item.allowed).map((item) => (
                                        <TouchableOpacity
                                            key={item.key}
                                            style={[styles.menuItem, item.busy && { opacity: 0.5 }]}
                                            accessibilityRole="button" accessibilityLabel={item.label}
                                            disabled={!!item.busy}
                                            accessibilityState={{ disabled: !!item.busy, busy: !!item.busy }}
                                            onPress={() => closeShareSheet(item.run)}
                                        >
                                            <MaterialIcons name={item.icon as any} size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                            <Text style={styles.menuItemText}>{item.label}</Text>
                                        </TouchableOpacity>
                                    ))}
                                    {!showMoreShare && (
                                        <TouchableOpacity style={styles.menuItem} accessibilityRole="button" accessibilityLabel={t('edit.share.more', 'More ways')} onPress={() => setShowMoreShare(true)}>
                                            <MaterialIcons name="more-horiz" size={20} color={colors.textSecondary} style={styles.menuItemIcon} />
                                            <Text style={styles.menuItemText}>{t('edit.share.more', 'More ways')}</Text>
                                        </TouchableOpacity>
                                    )}
                                    {!canShareOrExport && (
                                        <View style={styles.menuItem}>
                                            <MaterialIcons name="privacy-tip" size={20} color={colors.textTertiary} style={styles.menuItemIcon} />
                                            <Text style={[styles.menuItemText, { color: colors.textSecondary }]}>
                                                {isProtected
                                                    ? t('edit.protected.shareDisabled', 'Off for protected notes')
                                                    : t('edit.disabledPrivate', 'Disabled for private notes')}
                                            </Text>
                                        </View>
                                    )}
                                </ScrollView>
                            </View>
                        </TouchableWithoutFeedback>
                    </View>
                </TouchableWithoutFeedback>
            </Modal>

            {/* Main Content Area */}
            <KeyboardAvoidingView
                behavior={Platform.OS === 'ios' && editMode === 'raw' ? 'padding' : undefined}
                enabled={Platform.OS === 'ios' && editMode === 'raw'} // Visual mode uses Tentap's own keyboard handling
                keyboardVerticalOffset={Platform.OS === 'ios' ? 72 : 0}
                style={{ flex: 1 }}
            >
                <View
                    ref={viewShotRef}
                    collapsable={false}
                    // A readable column on tablets; phones are narrower than the cap.
                    style={{ flex: 1, width: '100%', maxWidth: 760, alignSelf: 'center', backgroundColor: colors.background }}
                >
                    {capturingImage ? (
                        <View style={styles.imageTitle}>
                            {!!title.trim() && <Text style={styles.imageTitleText}>{title}</Text>}
                        </View>
                    ) : editorHeader}

                    {!appearanceReady || !noteViewReady || (routeNoteId !== undefined && routeNoteId !== localNoteId) ? (
                        <View style={styles.editorLoading}>
                            <ActivityIndicator size="small" color={colors.primary} />
                        </View>
                    ) : editMode === 'raw' ? (
                        // Raw Markdown Editor
                        <TextInput
                            ref={rawEditorRef}
                            style={[
                                styles.rawInput,
                                {
                                    fontSize: fontSize,
                                    lineHeight: fontSize * 1.5,
                                    color: colors.text,
                                    fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
                                    paddingBottom: editorContentBottomPadding,
                                }
                            ]}
                            multiline
                            onFocus={() => setIsEditing(true)}
                            value={rawMarkdown}
                            onSelectionChange={(event) => {
                                setRawSelection(event.nativeEvent.selection);
                            }}
                            // Direct update for raw mode, bypassing auto-list logic
                            onChangeText={handleRawTextChange}
                            maxFontSizeMultiplier={TEXT_MAX_SCALE}
                            placeholder={t('edit.placeholderMarkdown', 'Start typing markdown...')}
                            placeholderTextColor={colors.textMuted}
                            textAlignVertical="top"
                            autoCapitalize="sentences"
                        />
                    ) : (
                        // Dims while another version loads, then fades in (P2-10).
                        <Animated.View style={{ flex: 1, opacity: editorFade }}>
                        <RichTextEditor
                            ref={editorRef}
                            initialContent={content}
                            textKey={activeVariantId}
                            reparseTrigger={reparseTrigger}
                            // Android scales the text of a page by itself.
                            baseFontSize={Platform.OS === 'ios' ? editorTextSize(fontSize, fontScale) : fontSize}
                            autoScalingEnabled={shouldUseCreationAutoScalePreview}
                            lockedChecklistScaleFactor={activeVariantChecklistScaleFactor}
                            showToolbar={false}
                            contentBottomPadding={editorContentBottomPadding}
                            onChange={handleContentChange}
                            onPlainTextChange={handlePlainTextChange}
                            onSelectionChange={handleVisualSelectionChange}
                            onActiveStylesChange={setActiveFormats}
                            onFocus={handleVisualEditorFocus}
                            onBlur={handleVisualEditorBlur}
                            onChecklistToggledWhileIdle={handleChecklistToggledWhileIdle}
                            onHorizontalSwipe={handleEditorHorizontalSwipe}
                            placeholder={t('edit.placeholderVisual', 'Start typing...')}
                            onAudioAction={handleAudioActionFromEditor}
                            onDrawingOpen={DRAWING_ENABLED ? handleOpenDrawing : undefined}
                            autoFocus={opensAsBlankNoteRef.current}
                        />
                        </Animated.View>
                    )}
                </View>
            </KeyboardAvoidingView>

            {/* The AI actions under the first notes with text, outside the
                exported image (viewShotRef) and gone while typing. */}
            {FIRST_AI_CARD && firstAiCard && firstAiCard.noteId === localNoteId && !isProtected && (
                <FirstAiCard
                    key={`first-ai-${firstAiCard.noteId}`}
                    card={firstAiCard}
                    hidden={keyboardVisibleState || isColorPickerVisible || showVoiceRecorder}
                    reserveEnd={FLOATING_MIC_BUTTON_SIZE + spacing.xl + spacing.s}
                    formatDue={formatTaskDue}
                    onAddTask={addFirstAiTask}
                    onRemind={handleRemindTask}
                    onContinueTomorrow={continueTomorrowFromFirstAiCard}
                    onHide={hideFirstAiCard}
                />
            )}
            <FirstTextActions
                noteId={localNoteId}
                plainText={plainContent}
                busy={isTranscribing || !!transcribingHereId || isAIProcessing
                    || (FIRST_AI_CARD && !!firstAiCard && firstAiCard.noteId === localNoteId)
                    || keyboardVisibleState || isColorPickerVisible || showVoiceRecorder
                    || !appearanceReady || !noteViewReady || (routeNoteId !== undefined && routeNoteId !== localNoteId)}
                // A list is what "Find tasks" would make.
                offerActions={aiReady && countChecklistItems(content) === 0}
                offerReminder={!isProtected && privacy !== 'hidden'}
                reserveEnd={FLOATING_MIC_BUTTON_SIZE + spacing.xl + spacing.s}
                onFindTasks={handleFindTasks}
                onImprove={openImprove}
                createdAt={existingNote?.created_at}
                onRemind={handleRemindNote}
                onCancelReminder={handleCancelNoteReminder}
            />

            {editMode === 'visual' && (keyboardVisibleState || isColorPickerVisible) && (
                <View
                    pointerEvents="box-none"
                    style={[
                        styles.toolbarKeyboardDock,
                        { bottom: keyboardVisibleState ? keyboardHeight : insets.bottom },
                    ]}
                >
                    <View pointerEvents="auto" style={styles.toolbarKeyboardInner}>
                        <MarkdownToolbar
                            onFormat={(type) => {
                                void handleFormat(type);
                                // The end of typing: saved at once.
                                if (type === 'dismiss') handleCheckPress();
                            }}
                            showDictate
                            activeFormats={isRealtimeDictating ? [...activeFormats, 'dictate'] : activeFormats}
                            onHeightChange={setToolbarHeight}
                            formattingDisabled={titleFocused}
                            keyboardHeight={keyboardVisibleState ? keyboardHeight : 0}
                        />
                    </View>
                </View>
            )}

            {/* Floating Mic Button. While typing, the toolbar's own mic dictates:
                one microphone on screen at a time. */}
            {
                (!showVoiceRecorder || micHold === 'held') && !(editMode === 'visual' && keyboardVisibleState) && (
                    <View style={[styles.micFloatingContainer, showVoiceRecorder && { opacity: 0 }, { bottom: floatingMicBottomOffset }]}>
                        <TouchableOpacity
                            style={styles.micButton}
                            onPress={handleMicPress}
                            onLongPress={handleMicLongPress}
                            onPressOut={handleMicRelease}
                            delayLongPress={300}
                            // A finger that slides while talking is still holding.
                            pressRetentionOffset={{ top: 600, bottom: 600, left: 600, right: 600 }}
                            activeOpacity={0.8}
                            accessibilityRole="button"
                            accessibilityLabel={t('a11y.dictate', 'Dictate')}
                        >
                            <MaterialIcons name="mic" size={28} color="white" />
                        </TouchableOpacity>
                    </View>
                )
            }

            <TasksSheet
                visible={tasksSheet.visible}
                loading={tasksSheet.loading}
                error={tasksSheet.error}
                tasks={tasksSheet.tasks}
                formatDue={formatTaskDue}
                onClose={closeTasksSheet}
                onRetry={() => { void runFindTasks(); }}
                onAddToNote={(tasks) => { void handleAddTasksToNote(tasks); }}
                onAddToCalendar={handleAddTaskToCalendar}
                onRemind={handleRemindTask}
                onCancelReminder={handleCancelTaskReminder}
                audio={phraseAudio}
                footnote={guestAiLine}
            />

            <ListenSheet
                visible={listenSheet.visible}
                onClose={() => setListenSheet((prev) => ({ ...prev, visible: false }))}
                text={listenSheet.text}
                sources={listenSheetSources}
                audio={phraseAudio}
                title={listenSheet.recordingId ? t('edit.recognizedText', 'Recognized text') : undefined}
                autoPlay={listenSheet.autoPlay}
                footer={listenSheet.recordingId ? (
                    <View style={styles.listenFooter}>
                        <TouchableOpacity
                            style={[styles.recordingActionButton, styles.listenFooterButton]}
                            onPress={() => {
                                setListenSheet((prev) => ({ ...prev, visible: false }));
                                const words = voiceRecordings.find((rec) => rec.id === listenSheet.recordingId)?.transcription?.trim();
                                if (words) void applyPlainTextToVariant(activeVariantIdRef.current, words).then((done) => { if (done) setReparseTrigger((prev) => prev + 1); });
                            }}
                            accessibilityRole="button"
                        >
                            <Text style={styles.recordingActionText}>{t('edit.insert', 'Insert')}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={[styles.recordingSecondaryAction, styles.listenFooterButton]}
                            onPress={() => {
                                const words = voiceRecordings.find((rec) => rec.id === listenSheet.recordingId)?.transcription?.trim();
                                if (words) void Clipboard.setStringAsync(words).then(() => showToast(t('edit.textCopied')));
                            }}
                            accessibilityRole="button"
                        >
                            <Text style={styles.recordingSecondaryText}>{t('common.copy', 'Copy')}</Text>
                        </TouchableOpacity>
                    </View>
                ) : null}
            />

            <VersionsSheet
                visible={showVersionsSheet}
                items={versionListItems}
                activeId={activeVariantId}
                onClose={() => setShowVersionsSheet(false)}
                onSelect={(id) => { void requestVariantSwitch(id); }}
                onCompare={(id) => {
                    void requestVariantSwitch(id).then((switched) => {
                        // A failed save keeps the old version on screen: the
                        // diff must compare what is actually being read.
                        if (switched || id === activeVariantIdRef.current) openCompareForActive();
                    });
                }}
                onDelete={(id) => { void requestDeleteVariant(id); }}
                onMakeMain={handleMakeVariantMain}
                onCopyToNewNote={(id) => { void handleCopyVariantToNewNote(id); }}
                onRename={openRenameVersion}
            />

            <Modal
                visible={renameTarget !== null}
                transparent
                animationType="fade"
                onRequestClose={() => setRenameTarget(null)}
            >
                <View style={styles.renameOverlay}>
                    <View style={styles.renameCard}>
                        <Text style={styles.renameTitle}>{t('edit.versions.renameTitle', 'Rename version')}</Text>
                        <TextInput
                            value={renameTarget?.value ?? ''}
                            onChangeText={(value) => setRenameTarget(prev => (prev ? { ...prev, value } : prev))}
                            placeholder={t('edit.versions.renamePlaceholder', 'Version name')}
                            placeholderTextColor={colors.textMuted}
                            style={styles.renameInput}
                            autoFocus
                            maxLength={60}
                            returnKeyType="done"
                            onSubmitEditing={() => { void saveRenameVersion(); }}
                        />
                        <View style={styles.renameActions}>
                            <TouchableOpacity onPress={() => setRenameTarget(null)} style={styles.renameButton}>
                                <Text style={styles.renameCancelText}>{t('common.cancel', 'Cancel')}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity onPress={() => { void saveRenameVersion(); }} style={styles.renameButton}>
                                <Text style={styles.renameSaveText}>{t('common.save', 'Save')}</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                </View>
            </Modal>

            <CompareVersionsModal
                visible={showCompareVersions}
                // Its own step only: the subtitle already reads "<base> → <version>".
                versionLabel={chipTextForLabel(variantDisplayLabels[activeVariantId] || '')}
                bases={showCompareVersions
                    ? compareBasesFor(activeVariantId, activeVersionSource?.id ?? null).map((id) => ({
                        id,
                        label: versionLabelOf(id),
                        text: richContentToReadableText(resolveVariantContent(id)),
                    }))
                    : []}
                versionText={showCompareVersions ? richContentToReadableText(content) : ''}
                onClose={() => setShowCompareVersions(false)}
            />

            {DRAWING_ENABLED && (
                <DrawingEditor
                    visible={!!drawingDocument}
                    document={drawingDocument}
                    onCheckpoint={handleDrawingCheckpoint}
                    onDiscard={handleDrawingDiscard}
                    onSave={handleDrawingSave}
                    onAutosave={handleDrawingAutosave}
                    onClose={handleDrawingClose}
                    noteRecordings={voiceRecordings}
                    getNoteText={getNoteTextForDrawing}
                    onWriteNote={handleDrawingNoteWrite}
                    aiOnDeviceOnly={isOnDeviceAIOnly() || isProtected || !isAuthenticated || isGuest}
                    aiNeedsAccount={!isOnDeviceAIOnly() && !isProtected && (!isAuthenticated || isGuest)}
                    onRecordingStart={handleDrawingRecordingStart}
                    onRecordingFinish={async (recording) => {
                        // Stored under the id its recovery link names: killed right after
                        // the row is written, the next start finds it instead of storing it again.
                        const link = await readInkRecoveryLink(fileNameOf(recording.uri)).catch(() => null);
                        return new Promise<string | null>((resolve) => {
                            // Written-while-recorded ink: the audio is kept like any recording
                            // (card, sync, transcript as plain text); the drawing links to it.
                            handleRecordingFinish(recording, true, 'force_text', { onSaved: resolve, recordingId: link?.recordingId, quietSummary: true })
                                .catch(() => undefined)
                                .finally(() => resolve(null));
                        });
                    }}
                />
            )}

            {/* One place above the microphone for everything said in passing:
                progress, a result with Undo, a short confirmation. They replace
                each other here and float over the note, so the text never moves. */}
            {/* The stack stays mounted (the progress clock with it); under a sheet,
                the recorder or a dialog it shows nothing. */}
            {(
                <View
                    pointerEvents="box-none"
                    style={[styles.bottomStatus, { bottom: floatingMicBottomOffset + FLOATING_MIC_BUTTON_SIZE + 12 }]}
                >
                    {transientResultSurface === 'undo' ? (
                        <UndoSnackbar docked message={undoMessage} onUndo={undoVariantDelete} />
                    ) : transientResultSurface === 'slowDeviceHint' ? (
                        <UndoSnackbar
                            docked
                            message={t('edit.slowDevice.message', 'Slow? The cloud is faster')}
                            onUndo={() => { void switchToCloudTranscription(); }}
                            actionLabel={t('edit.slowDevice.useCloud', 'Use cloud')}
                        />
                    ) : transientResultSurface === 'toast' || transientResultSurface === 'inlineNotice' ? (
                        <InlineNotice
                            docked
                            message={transientResultSurface === 'toast' ? toastMessage : agentNotice?.message ?? null}
                            actions={transientResultSurface === 'inlineNotice' ? agentNoticeActions : []}
                            // A notice with a button can also just be closed.
                            dismissible={transientResultSurface === 'inlineNotice' && agentNoticeActions.length > 0}
                            onDismiss={transientResultSurface === 'toast' ? dismissToast : dismissAgentNotice}
                        />
                    ) : audioShareNoticeVisible || inkSoundPreparing ? (
                        <InlineNotice docked busy message={t('edit.share.audioPreparing', 'Preparing the recording…')} />
                    ) : null}
                    {/* Always mounted: a toast over a long transcription hides it
                        for a moment without restarting its clock. */}
                    <AIProcessingIndicator
                        suppressed={blockingModalVisible || transientResultSurface !== null || audioShareNoticeVisible}
                        visible={aiIndicatorVisible}
                        tasks={[...(activeImprovementTask ? [activeImprovementTask] : []), ...activeAITasks]}
                        transcribing={isTranscribing}
                        endedWithText={transcriptShown}
                        onCancelTask={(taskId) => {
                            if (taskId === activeImprovementTask?.id) improvementAbortRef.current?.abort();
                            void cancelAgentTask(taskId);
                        }}
                    />
                </View>
            )}

            <DeleteConfirmationDialog
                visible={recordingToDelete !== null}
                title={t('edit.deleteRecordingTitle', 'Delete Recording?')}
                message={t('edit.deleteRecordingDesc', 'Are you sure you want to delete this recording?')}
                onCancel={() => setRecordingToDelete(null)}
                onConfirm={confirmDeleteRecording}
            />


            <ErrorModal
                visible={errorModalVisible}
                title={errorTitle}
                message={errorMessage}
                secondaryActionLabel={errorShowSettingsAction ? t('common.openSettings', 'Open Settings') : undefined}
                onSecondaryAction={() => {
                    setErrorModalVisible(false);
                    setErrorTitle(undefined);
                    setErrorShowSettingsAction(false);
                    navigation.navigate('Settings', { page: 'ai' });
                }}
                onClose={() => {
                    setErrorModalVisible(false);
                    setErrorTitle(undefined);
                    setErrorShowSettingsAction(false);
                }}
            />

            <SignInRequiredModal
                visible={showTranscriptionAuthModal}
                title={t('voice.signInRequired', 'Sign in required')}
                message={t('voice.agentAuthMessage', 'Sign in to use commands')}
                onClose={() => setShowTranscriptionAuthModal(false)}
                onSignIn={() => {
                    setShowTranscriptionAuthModal(false);
                    navigation.navigate('SignIn');
                }}
            />

            <SignInRequiredModal
                visible={showAiAuthModal}
                title={aiAuthSource === 'meeting'
                    ? t('meeting.signInTitle', 'Sign in to get the meeting notes')
                    : aiAuthReasonText?.title ?? t('alerts.aiLockedTitle', 'Sign in to use AI — it’s free')}
                message={aiAuthSource === 'meeting'
                    ? t('meeting.signInText', 'The transcript is already in the note. Meeting notes are written by Vaulto AI with a free account; sign in and they are written right away. AI on this device works without an account.')
                    : aiAuthReasonText?.text ?? t('alerts.aiLockedText', 'Vaulto AI works with a free account. AI on this device works without one.')}
                onClose={() => {
                    setShowAiAuthModal(false);
                    pendingAiActionRef.current = null;
                    if (isGuestAiFeature(aiAuthSource) && localNoteId) void hideFirstTextActionsFor(localNoteId);
                }}
                onSignIn={() => {
                    setShowAiAuthModal(false);
                    // Back to this note after the sign-in, where the action goes on.
                    rememberAuthReturn('NoteEdit');
                    navigation.navigate('SignIn');
                }}
                secondaryLabel={LOCAL_MODELS_ENABLED ? t('alerts.aiSetUpOnDevice', 'Set up AI on this device') : undefined}
                onSecondary={() => {
                    setShowAiAuthModal(false);
                    navigation.navigate('Settings', { section: 'voice' });
                }}
            />

            <LimitModal />

            <VoiceRecorder
                visible={showVoiceRecorder}
                // Tap and long-press only choose the mode (micMode); both start
                // recording at once. Passing the long-press ref here left a plain
                // tap with an idle panel whose every control was disabled.
                autoStart
                micMode={pendingMicInputMode}
                holdReleased={micHold === 'released'}
                isMainScreen={false}
                purpose={isRecordingInstruction ? 'instruction' : 'note'}
                routeContext={{ protectedNote: isProtected, signedIn: isAuthenticated && !isGuest }}
                recordedNote={{ protected: isProtected, scope: storageScope, privacy }}
                onFinish={(rec, transcribe) => {
                    if (isRecordingInstruction) {
                        handleInstructionRecordingFinish(rec);
                    } else {
                        // Hold dictates word for word; otherwise the words decide.
                        handleRecordingFinish(rec, transcribe, pendingMicInputModeRef.current === 'force_text' ? 'force_text' : 'agent');
                    }
                    setPendingMicInputMode('agent');
                    pendingMicInputModeRef.current = 'agent';
                }}
                onCancel={() => {
                    setShowVoiceRecorder(false);
                    setIsRecordingInstruction(false);
                    setPendingMicInputMode('agent');
                    pendingMicInputModeRef.current = 'agent';
                }}
            />

            <LocalWhisperDownloadModal
                visible={showLocalWhisperModal}
                // "Download model" was just tapped: not asked a second time.
                autoStart={whisperModalPurpose === 'protected'}
                onClose={() => { setShowLocalWhisperModal(false); setWhisperModalPurpose('dictate'); }}
                onDownloadComplete={() => {
                    setShowLocalWhisperModal(false);
                    if (whisperModalPurpose === 'enable') {
                        setWhisperModalPurpose('dictate');
                        void setOnDeviceTranscription(true);
                        showToast(t('edit.protected.modelReady', 'Speech model ready'));
                        return;
                    }
                    if (whisperModalPurpose === 'offline') {
                        // The cloud stays the default; the model takes over without internet.
                        setWhisperModalPurpose('dictate');
                        showToast(t('edit.protected.modelReady', 'Speech model ready'));
                        return;
                    }
                    if (whisperModalPurpose === 'protected') {
                        // Complete the saved recording that needed this model.
                        setWhisperModalPurpose('dictate');
                        showToast(t('edit.protected.modelReady', 'Speech model ready'));
                        // A retry already under way (opening the note) may have passed the
                        // declined recording over before the model was on: run again after it.
                        if (pendingRetryRunningRef.current) pendingRetryAgainRef.current = true;
                        else void retryPendingTranscriptionsRef.current?.();
                        return;
                    }
                    handleFormat('dictate'); // Auto-start after download
                }}
            />

            {/* Recordings List Modal */}
            <Modal
                visible={showRecordingsList}
                transparent
                animationType="slide"
                onRequestClose={closeRecordingsList}
            >
                <TouchableWithoutFeedback accessible={false} onPress={closeRecordingsList}>
                    <GestureHandlerRootView style={styles.modalOverlay}>
                        <TouchableWithoutFeedback accessible={false}>
                            <View style={[styles.aiModalContent, { paddingBottom: Math.max(insets.bottom, 0) + spacing.s }]}>
                                <Text style={styles.aiModalTitle}>{t("edit.voiceRecordings", "Voice Recordings")}</Text>

                                {timingSources.length > 0 && (
                                    <TouchableOpacity
                                        style={styles.listenEntry}
                                        onPress={() => { void openListenSheet(); }}
                                        accessibilityRole="button"
                                        accessibilityLabel={t('listen.title', 'Text and audio')}
                                        accessibilityHint={t('listen.entryHint', 'Tap a sentence to hear it')}
                                    >
                                        <View style={styles.listenEntryIcon}>
                                            <MaterialIcons name="record-voice-over" size={22} color={colors.primary} />
                                        </View>
                                        <View style={{ flex: 1 }}>
                                            <Text style={styles.recordingTitle}>{t('listen.title', 'Text and audio')}</Text>
                                            <Text style={styles.recordingSubtitle}>{t('listen.entryHint', 'Tap a sentence to hear it')}</Text>
                                        </View>
                                        <MaterialIcons name="chevron-right" size={22} color={colors.textTertiary} style={rtlFlip} />
                                    </TouchableOpacity>
                                )}

                                {!!recordingsPreviewUri && (
                                    <View style={{ marginBottom: spacing.m, width: '100%', alignSelf: 'stretch' }}>
                                        <AudioPlayer
                                            key={recordingsPreviewUri}
                                            audioUri={recordingsPreviewUri}
                                            duration={recordingsPreviewDuration}
                                            onClose={clearRecordingsPreview}
                                            onDelete={clearRecordingsPreview}
                                            // The tap on a recording was the play request.
                                            autoPlay
                                        />
                                    </View>
                                )}

                                <ScrollView style={{ maxHeight: 400 }} contentContainerStyle={{ paddingBottom: spacing.l }}>


                                    {voiceRecordings.length === 0 ? (
                                        <Text style={styles.recordingsEmpty}>
                                            {t('alerts.recordingsEmpty', 'No recordings yet.')}
                                        </Text>
                                    ) : (
                                        voiceRecordings.map((rec, index) => {
                                            const isPlaying = playingRecordingId === rec.id;
                                            const isAttachedToNote = embeddedAudioPaths.includes(rec.file_path);
                                            const hasRecognizedText = !!rec.transcription?.trim();
                                            const isOpen = openRecordingId === rec.id;
                                            // Its text already in the note (it usually is): adding it again only doubled it.
                                            const textInNote = hasRecognizedText && noteContainsText(rec.transcription || '');
                                            const canAddText = hasRecognizedText && !textInNote;
                                            const canAddPlayer = !isAttachedToNote;
                                            // Decoupled from transcriptionEnabled per user request
                                            const canTranscribeThisRecording = true;
                                            const isAnyTranscribing = !!transcribingHereId;
                                            const isTranscribingThisRecording = transcribingRecordingId === rec.id;

                                            return (
                                                <View
                                                    key={rec.id}
                                                    style={[styles.recordingItem, index > 0 && styles.recordingItemDivided]}
                                                >
                                                    {/* Actions wrap under the duration when they do not fit beside it. */}
                                                    <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', rowGap: spacing.s }}>
                                                        {/* Only this button plays: a tap elsewhere on the row (aiming
                                                            for "Add text") never starts the audio aloud. */}
                                                        <TouchableOpacity
                                                            onPress={() => {
                                                                void handlePreviewRecording(rec);
                                                            }}
                                                            style={[styles.recordingIconContainer, isPlaying && styles.recordingIconContainerActive]}
                                                            hitSlop={4}
                                                            accessibilityRole="button"
                                                            accessibilityState={{ selected: isPlaying }}
                                                            accessibilityLabel={t('voice.playRecording', 'Play the recording')}
                                                        >
                                                            <MaterialIcons
                                                                name={isPlaying ? "graphic-eq" : "play-arrow"}
                                                                size={22}
                                                                color={isPlaying ? colors.onPrimary : colors.text}
                                                            />
                                                        </TouchableOpacity>

                                                        {/* What was said names the recording better than its date. */}
                                                        <TouchableOpacity
                                                            style={{ flex: 1, minWidth: 110, marginRight: spacing.s }}
                                                            disabled={!hasRecognizedText}
                                                            onPress={() => openRecordingTextView(rec)}
                                                            accessibilityRole={hasRecognizedText ? 'button' : undefined}
                                                            accessibilityState={hasRecognizedText ? { expanded: isOpen } : undefined}
                                                        >
                                                            {hasRecognizedText && (
                                                                <Text style={styles.recordingWords} numberOfLines={isOpen ? undefined : 2} selectable={isOpen}>
                                                                    {rec.transcription?.trim()}
                                                                </Text>
                                                            )}
                                                            <Text style={styles.recordingSubtitle} numberOfLines={1}>
                                                                {`${formatDuration(rec.duration)} · ${new Date(rec.created_at).toLocaleString(i18n.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`}
                                                            </Text>
                                                        </TouchableOpacity>

                                                        <View style={styles.recordingCompactActions}>
                                                            {canAddText && (
                                                                <TouchableOpacity
                                                                    style={styles.recordingActionChip}
                                                                    onPress={() => {
                                                                        void handleInsertRecordingIntoNote(rec);
                                                                    }}
                                                                    accessibilityRole="button"
                                                                >
                                                                    <MaterialIcons name="notes" size={16} color={colors.primary} />
                                                                    <Text style={styles.recordingActionChipText}>
                                                                        {t('edit.recordings.addText', 'Add text')}
                                                                    </Text>
                                                                </TouchableOpacity>
                                                            )}
                                                            {/* A player inside the text: asked for rarely, so only on an opened recording. */}
                                                            {isOpen && canAddPlayer && (
                                                                <TouchableOpacity
                                                                    style={styles.recordingActionChip}
                                                                    onPress={() => {
                                                                        void handleInsertRecordingIntoNote(rec, true);
                                                                    }}
                                                                    accessibilityRole="button"
                                                                    accessibilityLabel={t('edit.recordings.addPlayerA11y', 'Add a player for this recording to the note')}
                                                                >
                                                                    <MaterialIcons name="play-circle-outline" size={16} color={colors.primary} />
                                                                    <Text style={styles.recordingActionChipText}>
                                                                        {t('edit.recordings.addPlayer', 'Player')}
                                                                    </Text>
                                                                </TouchableOpacity>
                                                            )}

                                                            {canTranscribeThisRecording && !hasRecognizedText && (
                                                                <TouchableOpacity
                                                                    style={styles.recordingActionChip}
                                                                    disabled={isAnyTranscribing}
                                                                    onPress={() => {
                                                                        // The result ("Transcribing…", the text, "cloud AI is off")
                                                                        // shows in the note: under this sheet it looked like nothing happened.
                                                                        closeRecordingsList();
                                                                        void (async () => {
                                                                            // The mode it was recorded in wins (a meeting or a held mic
                                                                            // stays plain text). Meetings
                                                                            // are longer than the 5-minute recording limit.
                                                                            const scope = pendingRetryScopeRef.current;
                                                                            const job = scope.userId && scope.noteId
                                                                                ? (await getPendingTranscriptions(scope.userId, scope.noteId).catch(() => []))
                                                                                    .find((item) => item.recordingId === rec.id)
                                                                                : undefined;
                                                                            const micMode: MicInputMode = job?.micMode
                                                                                ?? (rec.duration > 300 ? 'force_text' : 'agent');
                                                                            await handleRetryTranscription(rec, {
                                                                                micMode,
                                                                                segments: job?.segments,
                                                                                segmentsEncrypted: job?.segmentsEncrypted,
                                                                            });
                                                                        })();
                                                                    }}
                                                                >
                                                                    {isTranscribingThisRecording ? (
                                                                        <ActivityIndicator size="small" color={colors.textSecondary} />
                                                                    ) : (
                                                                        <>
                                                                            <MaterialIcons name="subject" size={16} color={colors.primary} />
                                                                            <Text style={styles.recordingActionChipText}>{t('edit.recordings.transcribe', 'Transcribe')}</Text>
                                                                        </>
                                                                    )}
                                                                </TouchableOpacity>
                                                            )}

                                                            <TouchableOpacity
                                                                style={styles.recordingDeleteIcon}
                                                                onPress={() => handleDeleteRecording(rec.id, rec.file_path)}
                                                                accessibilityRole="button"
                                                                accessibilityLabel={t('common.delete', 'Delete')}
                                                            >
                                                                <MaterialIcons name="delete-outline" size={20} color={colors.textTertiary} />
                                                            </TouchableOpacity>
                                                        </View>
                                                    </View>
                                                </View>
                                            );
                                        })
                                    )}
                                </ScrollView>

                            </View>
                        </TouchableWithoutFeedback>
                    </GestureHandlerRootView>
                </TouchableWithoutFeedback>
            </Modal>


            <TextAppearanceModal
                visible={showAppearanceModal}
                onClose={() => setShowAppearanceModal(false)}
                fontSize={fontSize}
                onFontSizeChange={handleFontSizeChange}
                autoScalingEnabled={autoScalingEnabled}
                onAutoScalingChange={handleAutoScalingChange}
                markdownMode={editMode === 'raw'}
                onMarkdownModeChange={(enabled) => {
                    setShowAppearanceModal(false);
                    if (enabled) {
                        void enterRawMode();
                    } else {
                        setEditMode('visual');
                        setIsEditing(true);
                    }
                }}
            />

        </ScreenContainer >
    );
};

// The AI result gets 45% of the window. It reads the window size itself: the
// editor screen must not re-render on rotation (that drops editor focus), but
// the preview should still fit a rotated or resized window.
const PreviewBody = ({ children }: { children: React.ReactNode }) => {
    const { height } = useWindowDimensions();
    return (
        <ScrollView style={[styles.previewBody, { maxHeight: Math.round(height * 0.45) }]} keyboardShouldPersistTaps="handled">
            {children}
        </ScrollView>
    );
};

const styles = createStyles(() => ({
    header: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingVertical: spacing.s,
        marginBottom: spacing.xs,
        marginTop: 0,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: spacing.s,
        marginBottom: spacing.xs,
        marginTop: 0,
    },
    headerRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        // Icons line up with the text edge while their 48dp boxes overhang it.
        marginRight: -12,
    },
    headerRightCompact: {
        flexShrink: 1,
        flexWrap: 'wrap',
        justifyContent: 'flex-end',
        gap: 0,
    },
    headerEdgeLeft: {
        marginLeft: -12,
    },
    // 48dp: the Android minimum touch target (Apple asks for 44pt).
    iconButton: {
        width: 48,
        height: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    disabledIcon: {
        opacity: 0.3,
    },
    // The labelled Improve action: 48dp tall like the icons, a soft tinted pill inside.
    improvePill: {
        height: 48,
        justifyContent: 'center',
        paddingHorizontal: 2,
    },
    improvePillInner: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 36,
        paddingHorizontal: 12,
        borderRadius: 18,
        backgroundColor: colors.primaryLight,
    },
    improvePillIcon: {
        width: 18,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
        transform: [{ scale: 0.8 }],
    },
    improvePillText: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.primary,
    },
    disabledText: {
        color: colors.textMuted,
    },
    menuOverlay: {
        flex: 1,
        backgroundColor: 'transparent',
    },
    menuContainer: {
        position: 'absolute',
        top: 72,
        right: spacing.m,
        backgroundColor: colors.surfaceElevated,
        borderRadius: 16,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.borderHover : colors.border,
        paddingVertical: spacing.xs,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: isDarkScheme() ? 0.4 : 0.1,
        shadowRadius: 20,
        elevation: 6,
        minWidth: 220,
    },
    menuScroll: {
        flexGrow: 0,
    },
    menuItem: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 48,
        paddingVertical: 10,
        paddingHorizontal: spacing.m,
    },
    menuItemIcon: {
        marginEnd: 14,
    },
    menuDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
        marginVertical: spacing.xs,
    },
    menuItemHint: {
        fontSize: 12,
        color: colors.textSecondary,
        marginTop: 2,
    },
    menuItemText: {
        fontSize: 16,
        color: colors.text,
    },
    content: {
        flex: 1,
    },

    titleInput: {
        fontSize: 26,
        lineHeight: 32,
        fontWeight: '700',
        letterSpacing: -0.5,
        color: colors.text,
        marginBottom: spacing.xs,
        padding: 0,
    },
    titleInputEmpty: {
        fontSize: 17,
        lineHeight: 24,
        fontWeight: '600',
        letterSpacing: 0,
        marginBottom: 2,
    },
    metaInfo: {
        marginBottom: spacing.m,
    },
    metaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: spacing.s,
        // As tall as the ▶ / version chips, so the text below does not jump
        // down when they appear once the recordings have loaded.
        minHeight: 32,
    },
    // A finger-sized chip (32 dp, 44 dp with its vertical slop) that does not
    // reach into its neighbour: the side slop is less than half the gap.
    recordingPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 12,
        minHeight: 32,
        paddingVertical: 4,
        borderRadius: 16,
        backgroundColor: colors.backgroundSecondary,
    },
    recordingPillActive: {
        backgroundColor: colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
    },
    recordingPillTextIcon: {
        marginLeft: 2,
    },
    noSpeech: {
        marginTop: -spacing.xs,
        marginBottom: spacing.s,
        paddingVertical: spacing.s,
        paddingHorizontal: spacing.m,
        borderRadius: 14,
        backgroundColor: colors.backgroundSecondary,
        gap: spacing.xs,
    },
    noSpeechLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    noSpeechText: {
        flex: 1,
        fontSize: 15,
        lineHeight: 20,
        fontWeight: '600',
        color: colors.text,
    },
    noSpeechActions: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: spacing.s,
        // Button text lines up with the sentence above (icon 18 + gap).
        marginLeft: 18,
    },
    noSpeechButton: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: spacing.s,
        gap: 4,
    },
    pendingText: {
        fontWeight: '400',
    },
    noSpeechButtonText: {
        fontSize: 15,
        fontWeight: '600',
        color: colors.primary,
    },
    listenTip: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: spacing.s,
        marginTop: -spacing.s,
        marginBottom: spacing.s,
    },
    listenTipIcon: {
        marginTop: 1,
    },
    listenTipText: {
        flex: 1,
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
    },
    listenTipClose: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: -12,
        marginBottom: -12,
        marginRight: -12,
    },
    recordingPillText: {
        fontSize: 13,
        fontWeight: '600',
        color: colors.primary,
        fontVariant: ['tabular-nums'],
    },
    topPlayer: {
        marginTop: -spacing.s,
        marginBottom: spacing.m,
    },
    metaText: {
        fontSize: 12,
        color: colors.textTertiary,
    },
    securityBadgeRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.xs,
        marginTop: spacing.s,
        flexWrap: 'wrap',
    },
    securityBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 999,
        paddingHorizontal: spacing.s,
        paddingVertical: 4,
        backgroundColor: colors.surface,
    },
    securityBadgeText: {
        ...typography.caption,
        color: colors.textSecondary,
        fontWeight: '600',
    },
    // One row before the text, the same height on every version.
    shareOverlay: {
        flex: 1,
        backgroundColor: colors.overlay,
        justifyContent: 'flex-end',
    },
    shareSheet: {
        width: '100%',
        maxWidth: 640,
        maxHeight: '80%',
        alignSelf: 'center',
        backgroundColor: colors.surface,
        borderTopLeftRadius: 24,
        borderTopRightRadius: 24,
        paddingTop: spacing.l,
        paddingHorizontal: spacing.s,
    },
    shareTitle: {
        fontSize: 20,
        lineHeight: 26,
        fontWeight: '700',
        letterSpacing: -0.3,
        color: colors.text,
        paddingHorizontal: spacing.m,
        marginBottom: spacing.s,
    },
    shareList: {
        flexGrow: 0,
    },
    versionChip: {
        maxWidth: 200,
        flexShrink: 1,
    },
    versionChipText: {
        flexShrink: 1,
        fontVariant: undefined,
    },
    variantRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    variantLinkButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        minHeight: 28,
        paddingHorizontal: spacing.xs,
        marginEnd: -spacing.xs,
    },
    variantLinkStart: {
        marginStart: -spacing.xs,
        marginEnd: 0,
    },
    variantLinkText: {
        fontSize: 13,
        fontWeight: '600',
        color: colors.primary,
    },
    // One quiet line under the chips; its height is the same for every version.
    variantSourceRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 32,
        marginTop: spacing.xs,
    },
    variantSourceMain: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 28,
    },
    variantSourceText: {
        flexShrink: 1,
        fontSize: 13,
        color: colors.textSecondary,
    },
    variantSourceName: {
        color: colors.primary,
        fontWeight: '600',
    },
    variantSourceNameStatic: {
        color: colors.text,
        fontWeight: '600',
    },
    variantChipSpinner: {
        width: 14,
        height: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    swipeHint: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        marginTop: -spacing.s,
        marginBottom: spacing.s,
    },
    swipeHintClose: {
        width: 40,
        height: 40,
        alignItems: 'center',
        justifyContent: 'center',
        marginVertical: -8,
        marginRight: -12,
    },
    swipeHintText: {
        flex: 1,
        fontSize: 13,
        color: colors.textSecondary,
    },
    renameOverlay: {
        flex: 1,
        backgroundColor: colors.overlay,
        justifyContent: 'center',
        alignItems: 'center',
        padding: spacing.l,
    },
    renameCard: {
        width: '100%',
        maxWidth: 400,
        backgroundColor: colors.surface,
        borderRadius: 16,
        padding: spacing.m,
    },
    renameTitle: {
        fontSize: 17,
        fontWeight: '700',
        color: colors.text,
        marginBottom: spacing.m,
    },
    renameInput: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        paddingHorizontal: spacing.m,
        paddingVertical: 10,
        fontSize: 16,
        color: colors.text,
    },
    renameActions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: spacing.s,
        marginTop: spacing.m,
    },
    renameButton: {
        paddingVertical: 8,
        paddingHorizontal: spacing.m,
    },
    renameCancelText: {
        fontSize: 15,
        color: colors.textSecondary,
        fontWeight: '600',
    },
    renameSaveText: {
        fontSize: 15,
        color: colors.primary,
        fontWeight: '700',
    },
    // "Based on: <version>" in the Improve sheet: one tappable row, the list opens under it.
    improveSourceBox: {
        marginBottom: spacing.m,
        borderRadius: 12,
        backgroundColor: colors.backgroundSecondary,
        overflow: 'hidden',
    },
    improveSourceRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 48,
        paddingHorizontal: spacing.m - 4,
    },
    improveSourceText: {
        flex: 1,
        fontSize: 14,
        color: colors.textSecondary,
    },
    improveSourceName: {
        color: colors.text,
        fontWeight: '600',
    },
    improveSourceChange: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.primary,
    },
    improveSourceList: {
        maxHeight: 240,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.border,
    },
    improveSourceOption: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 48,
        paddingHorizontal: spacing.m - 4,
        paddingVertical: 6,
    },
    improveSourceOptionText: {
        flex: 1,
        fontSize: 15,
        color: colors.text,
    },
    improveSourceOptionTextActive: {
        fontWeight: '600',
    },
    improveSourceOptionMeta: {
        fontSize: 12,
        color: colors.textSecondary,
    },
    variantOriginalChip: {
        marginRight: spacing.xs,
    },
    variantScroll: {
        flexGrow: 0,
        flexShrink: 1,
    },
    variantTrack: {
        // Hugs its segments; with many versions it shrinks and the chips scroll.
        flexShrink: 1,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.backgroundSecondary,
        borderRadius: 10,
        padding: 2,
    },
    variantAllButton: {
        flexDirection: 'row',
        alignItems: 'center',
        marginStart: 'auto',
        minHeight: 40,
        paddingHorizontal: spacing.s,
    },
    variantAllCount: {
        marginStart: 4,
        fontSize: 13,
        fontWeight: '600',
        color: colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
    variantScrollContent: {
        alignItems: 'center',
    },
    variantChipWrapper: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    variantChip: {
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 8,
        minHeight: 36,
        paddingHorizontal: spacing.m - 4,
    },
    variantChipActive: {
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
    variantChipText: {
        fontSize: 14,
        color: colors.textSecondary,
        fontWeight: '500',
        // A long AI title must not stretch one chip across the whole row.
        maxWidth: 150,
    },
    variantChipTextActive: {
        color: colors.text,
        fontWeight: '600',
    },
    variantChipIcon: {
        marginRight: 6,
    },
    contentInput: {
        fontSize: 16,
        lineHeight: 24,
        color: colors.text,
        minHeight: 200,
        padding: 0,
    },
    bottomStatus: {
        position: 'absolute',
        left: spacing.m,
        right: spacing.m,
        alignItems: 'center',
        zIndex: 1000,
        elevation: 12,
    },
    micFloatingContainer: {
        position: 'absolute',
        right: spacing.xl,
        bottom: spacing.xxl + 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    micButton: {
        width: FLOATING_MIC_BUTTON_SIZE,
        height: FLOATING_MIC_BUTTON_SIZE,
        borderRadius: FLOATING_MIC_BUTTON_SIZE / 2,
        backgroundColor: colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: isDarkScheme() ? 0.35 : 0.12,
        shadowRadius: 8,
        elevation: 4,
    },
    transcribingContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        padding: spacing.m,
        backgroundColor: colors.surface,
        borderRadius: 8,
        marginBottom: spacing.m,
        gap: spacing.s,
    },
    transcribingText: {
        ...typography.caption,
        color: colors.primary,
    },
    modalOverlay: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.5)',
        justifyContent: 'flex-end',
    },
    aiModalContent: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 24,
        borderTopRightRadius: 24,
        width: '100%',
        maxWidth: 640,
        alignSelf: 'center',
        paddingHorizontal: spacing.l,
        paddingTop: spacing.l,
        maxHeight: '82%',
    },
    aiModalTitle: {
        fontSize: 20,
        lineHeight: 26,
        fontWeight: '700',
        letterSpacing: -0.3,
        color: colors.text,
        textAlign: 'left',
        marginBottom: spacing.m,
    },
    aiModalTitleInline: {
        marginBottom: 0,
        flexShrink: 1,
        textAlign: 'left',
        fontSize: 20,
        lineHeight: 26,
        fontWeight: '700',
        letterSpacing: -0.3,
    },
    previewReviewHint: {
        ...typography.caption,
        color: colors.textSecondary,
        marginBottom: spacing.s,
    },
    guestAiLine: {
        marginTop: spacing.s,
        marginBottom: 0,
    },
    previewBody: {
        // The sheet itself is capped at 82%, so the result gets 45% of the window
        // (maxHeight set by PreviewBody from the live window size) instead of a
        // 280pt slot.
        backgroundColor: colors.background,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.s,
    },
    previewLoadingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        marginTop: spacing.s,
    },
    previewLoadingText: {
        ...typography.caption,
        color: colors.primary,
    },
    previewActions: {
        gap: spacing.xs,
        marginTop: spacing.l,
    },
    previewButtonPrimary: {
        minHeight: 48,
        borderRadius: 24,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primary,
    },
    previewButtonPrimaryText: {
        fontSize: 16,
        fontWeight: '600',
        color: colors.onPrimary,
        textAlign: 'center',
    },
    // Compare and Accept share a row; with large text they stack instead of squeezing.
    previewMainRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: spacing.s,
    },
    previewMainRowStacked: {
        flexDirection: 'column-reverse',
        flexWrap: 'nowrap',
    },
    previewButtonStacked: {
        flexBasis: 'auto',
        flexGrow: 0,
    },
    previewButtonPrimaryInRow: {
        flexGrow: 1,
        flexBasis: 140,
        paddingHorizontal: spacing.m,
    },
    previewButtonOutline: {
        flexGrow: 1,
        flexBasis: 140,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minHeight: 48,
        borderRadius: 24,
        borderWidth: 1,
        borderColor: colors.primary,
        paddingHorizontal: spacing.m,
    },
    previewButtonOutlineText: {
        flexShrink: 1,
        fontSize: 15,
        fontWeight: '600',
        color: colors.primary,
        textAlign: 'center',
    },
    previewSourceLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginBottom: spacing.xs,
    },
    previewSourceText: {
        flexShrink: 1,
        fontSize: 14,
        color: colors.textSecondary,
    },
    previewSecondaryRow: {
        flexDirection: 'row',
    },
    previewButtonSecondary: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.xs,
        minHeight: 44,
    },
    previewButtonSecondaryText: {
        fontSize: 15,
        fontWeight: '500',
        color: colors.textSecondary,
    },
    aiModalHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: spacing.m,
    },
    aiActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    aiActionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 36,
        paddingStart: 10,
        paddingEnd: 14,
        borderRadius: 18,
        backgroundColor: colors.backgroundSecondary,
        gap: 4,
    },
    aiActionText: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.text,
    },
    aiLoader: {
        paddingVertical: spacing.xl,
        alignItems: 'center',
        justifyContent: 'center',
    },
    aiScrollableArea: {
        // Takes whatever height the sheet has left, so presets are not cut off early.
        flexShrink: 1,
        minHeight: 120,
    },
    aiList: {
        flexGrow: 0,
    },
    aiListContent: {
        paddingTop: spacing.xxs,
        paddingBottom: spacing.s,
        paddingEnd: spacing.s,
    },
    aiOptionItem: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 56,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.border,
    },
    aiOptionIconContainer: {
        width: 24,
        alignItems: 'center',
        marginEnd: spacing.m,
    },
    aiOptionLabel: {
        flex: 1,
        fontSize: 16,
        lineHeight: 22,
        color: colors.text,
    },
    aiOptionTextWrapper: {
        flex: 1,
        gap: 2,
    },
    aiOptionPrompt: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
    },
    aiReorderItem: {
        paddingVertical: 10,
    },
    aiOptionActive: {
        backgroundColor: colors.background,
        borderRadius: 12,
    },
    aiCloseButton: {
        minHeight: 48,
        justifyContent: 'center',
        alignItems: 'center',
        marginTop: spacing.s,
    },
    aiCloseButtonText: {
        fontSize: 16,
        fontWeight: '500',
        color: colors.textSecondary,
    },
    promptBuilderWrapper: {
        flex: 1,
        justifyContent: 'flex-end',
    },
    promptBuilderContent: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 24,
        width: '100%',
        maxWidth: 640,
        alignSelf: 'center',
        borderTopRightRadius: 24,
        padding: spacing.m,
        gap: spacing.m,
    },
    promptHelper: {
        ...typography.caption,
        color: colors.textSecondary,
    },
    promptHint: {
        ...typography.caption,
        color: colors.textSecondary,
        marginTop: -spacing.xs,
        marginBottom: spacing.s,
    },
    promptInput: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.s,
        ...typography.body,
        color: colors.text,
    },
    promptTextarea: {
        minHeight: 120,
        textAlignVertical: 'top',
    },
    promptPreviewBox: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        padding: spacing.m,
        backgroundColor: colors.background,
        gap: spacing.s,
    },
    promptPreviewLabel: {
        ...typography.caption,
        color: colors.textMuted,
    },
    promptPreviewText: {
        ...typography.body,
        color: colors.text,
    },
    promptPlaceholderToken: {
        ...typography.body,
        color: colors.primary,
        fontWeight: '600',
    },
    promptPreviewPlaceholder: {
        ...typography.body,
        color: colors.textMuted,
    },
    promptActions: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: spacing.m,
    },
    promptCancel: {
        paddingVertical: spacing.s,
        paddingHorizontal: spacing.m,
    },
    savePromptButton: {
        flex: 1,
        paddingVertical: spacing.s,
        paddingHorizontal: spacing.m,
        backgroundColor: colors.primary,
        borderRadius: 12,
        alignItems: 'center',
    },
    savePromptDisabled: {
        opacity: 0.5,
    },
    savePromptText: {
        ...typography.body,
        color: colors.onPrimary,
        fontWeight: '600',
    },
    customInstructionBox: {
        marginBottom: spacing.m,
        borderRadius: 14,
        paddingVertical: spacing.xs,
        paddingHorizontal: spacing.s,
        backgroundColor: colors.backgroundSecondary,
    },
    customHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 0,
    },
    customLabelContainer: {
        flex: 1,
        minHeight: 40,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    customMicHeaderButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    customBoxLabel: {
        fontSize: 15,
        fontWeight: '500',
        color: colors.text,
    },
    customBoxPlaceholder: {
        flexShrink: 1,
        fontSize: 15,
        color: colors.textTertiary,
    },
    customExpandedContent: {
        marginTop: spacing.xs,
        paddingBottom: spacing.s,
    },
    // The field lives straight in the grey box: no second card inside it.
    customInputRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: spacing.s,
        minHeight: 48,
    },
    customInstructionInput: {
        flex: 1,
        paddingVertical: 12,
        paddingHorizontal: 8,
        ...typography.body,
        fontSize: 15,
        color: colors.text,
        maxHeight: 80,
    },

    runCustomButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primary,
        minHeight: 44,
        borderRadius: 22,
        gap: spacing.xs,
    },
    runCustomButtonDisabled: {
        opacity: 0.4,
    },
    runCustomButtonText: {
        fontSize: 15,
        fontWeight: '600',
        color: colors.onPrimary,
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
        marginHorizontal: -spacing.l,
        marginBottom: 0,
    },
    iconPickerRow: {
        gap: spacing.s,
        paddingVertical: spacing.xs,
    },
    iconChoice: {
        width: 40,
        height: 40,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: colors.border,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.surface,
    },
    iconChoiceSelected: {
        backgroundColor: colors.primary,
        borderColor: colors.primary,
    },
    rawInput: {
        flex: 1,
        padding: spacing.m,
        paddingTop: spacing.l,
        textAlignVertical: 'top',
    },
    editorLoading: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.background,
    },
    toolbarKeyboardDock: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 80,
        elevation: 80,
    },
    toolbarKeyboardInner: {
        backgroundColor: colors.surface,
    },
    retryTranscriptionButton: {
        marginTop: spacing.s,
        marginBottom: spacing.m,
        backgroundColor: colors.primary,
        paddingVertical: 14,
        paddingHorizontal: spacing.l,
        borderRadius: 24,
        alignSelf: 'stretch',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        shadowColor: colors.primary,
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.3,
        shadowRadius: 8,
        elevation: 4,
    },
    retryTranscriptionText: {
        color: colors.onPrimary,
        fontSize: 14,
        fontWeight: '600',
    },
    recordingsList: {
        marginTop: spacing.s,
        marginBottom: spacing.m,
        padding: spacing.s,
        backgroundColor: colors.surface,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
    },
    recordingsListTitle: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '500',
        color: colors.textSecondary,
        marginBottom: spacing.s,
    },
    recordingItem: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 12,
    },
    recordingItemDivided: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.border,
    },
    listenEntry: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.m,
        minHeight: 64,
        paddingVertical: spacing.s,
        paddingHorizontal: spacing.m,
        marginBottom: spacing.m,
        borderRadius: 16,
        backgroundColor: colors.primaryLight,
    },
    listenEntryIcon: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.surface,
    },
    listenFooter: {
        flexDirection: 'row',
        gap: spacing.s,
        paddingHorizontal: spacing.m,
        paddingTop: spacing.s,
    },
    listenFooterButton: {
        flex: 1,
        marginBottom: 0,
    },
    recordingsEmpty: {
        fontSize: 15,
        color: colors.textSecondary,
        paddingVertical: spacing.l,
    },
    recordingItemActive: {
        borderColor: colors.primary,
        backgroundColor: colors.primaryLight,
        borderWidth: 1.5,
        shadowColor: colors.primary,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.1,
        shadowRadius: 4,
        elevation: 2,
    },
    recordingIconContainer: {
        width: 48,
        height: 48,
        borderRadius: 24,
        backgroundColor: colors.backgroundSecondary,
        alignItems: 'center',
        justifyContent: 'center',
        marginEnd: spacing.m,
    },
    recordingIconContainerActive: {
        backgroundColor: colors.primary,
    },
    recordingInfo: {
        flex: 1,
        justifyContent: 'center',
    },
    recordingTitle: {
        fontSize: 16,
        lineHeight: 22,
        fontWeight: '600',
        color: colors.text,
        fontVariant: ['tabular-nums'],
    },
    imageTitle: {
        paddingTop: spacing.l,
        paddingHorizontal: spacing.m,
    },
    imageTitleText: {
        fontSize: 24,
        lineHeight: 30,
        fontWeight: '700',
        color: colors.text,
    },
    recordingWords: {
        ...typography.body,
        fontSize: 15,
        lineHeight: 20,
        color: colors.text,
    },
    recordingSubtitle: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
    },
    recordingCompactActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        // Kept at the row's end even when wrapped, so every bin lines up.
        marginStart: 'auto',
    },
    // Actions read as links; a state ("In the note") as plain text.
    recordingActionChip: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: spacing.s,
        gap: 4,
    },
    recordingActionChipText: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.primary,
    },
    recordingStatus: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: spacing.s,
        gap: 4,
    },
    recordingStatusText: {
        fontSize: 14,
        color: colors.textSecondary,
    },
    recordingDeleteIcon: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    recordingDeleteButton: {
        padding: spacing.s,
        marginLeft: spacing.s,
    },
    recordingActionBar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: spacing.xs,
        paddingTop: spacing.s,
        borderTopWidth: 1,
        borderTopColor: colors.border + '40',
    },
    recordingActionLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    recordingActionBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.backgroundSecondary,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 12,
        gap: 6,
    },
    recordingActionBtnText: {
        ...typography.captionBold,
        color: colors.primary,
        fontSize: 12,
    },
    recordingActionDelete: {
        padding: 8,
        borderRadius: 10,
        backgroundColor: colors.error + '10',
    },
    recordingBadge: {
        backgroundColor: colors.backgroundSecondary,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 8,
    },
    recordingBadgeText: {
        fontSize: 12,
        fontWeight: '500',
        color: colors.textSecondary,
    },
    recordingActionsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    recordingActionSmall: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.background,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: colors.border,
        gap: 4,
    },
    recordingActionSmallText: {
        ...typography.captionBold,
        color: colors.primary,
        fontSize: 11,
    },
    recordingViewButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: spacing.s,
        paddingVertical: 6,
        borderRadius: 999,
        backgroundColor: colors.background,
        borderWidth: 1,
        borderColor: colors.border,
    },
    recordingViewButtonText: {
        ...typography.caption,
        color: colors.primary,
        fontWeight: '600',
    },
    recordingTextModalContent: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 24,
        width: '100%',
        maxWidth: 640,
        alignSelf: 'center',
        borderTopRightRadius: 24,
        padding: spacing.l,
        maxHeight: '80%',
    },
    recordingTextBody: {
        maxHeight: 280,
        marginBottom: spacing.m,
        borderRadius: 14,
        padding: spacing.m,
        backgroundColor: colors.backgroundSecondary,
    },
    recordingTextValue: {
        fontSize: 16,
        lineHeight: 24,
        color: colors.text,
    },
    recordingActionButton: {
        backgroundColor: colors.primary,
        borderRadius: 25,
        minHeight: 50,
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: spacing.s,
    },
    recordingActionText: {
        fontSize: 16,
        fontWeight: '600',
        color: colors.onPrimary,
    },
    recordingSecondaryAction: {
        borderRadius: 25,
        minHeight: 50,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.backgroundSecondary,
    },
    recordingSecondaryText: {
        fontSize: 16,
        fontWeight: '600',
        color: colors.text,
    },
    recordingCloseAction: {
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: 48,
        marginTop: spacing.xs,
    },
    recordingCloseText: {
        fontSize: 15,
        fontWeight: '500',
        color: colors.textSecondary,
    },
    recordingActionDisabled: {
        opacity: 0.45,
    },
}));
