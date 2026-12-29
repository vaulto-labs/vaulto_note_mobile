import { useTranslation } from 'react-i18next';
import React, { useEffect, useMemo, useState, useRef, useCallback, useSyncExternalStore } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, useWindowDimensions, Animated, TextInput, RefreshControl, AppState, LayoutAnimation, UIManager, Platform, StyleSheet, BackHandler, ToastAndroid } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ScreenContainer } from '../components/ScreenContainer';
import { NoteCard } from '../components/NoteCard';
import type { Note } from '../api/notes';
import { EmptyState } from '../components/EmptyState';
import { VoiceRecorder } from '../components/VoiceRecorder';
import { SelectionActionPanel } from '../components/SelectionActionPanel';
import { UNDO_WINDOW_MS, UndoSnackbar } from '../components/UndoSnackbar';
import { notesPendingDelete } from '../utils/notesPendingDelete';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { GRID_MAX_WIDTH, notesGridLayout } from '../utils/notesGridLayout';
import { typography } from '../theme/typography';
import { useNotesContext } from '../contexts/NotesContext';
import { useAuth } from '../hooks/useAuth';
import { useEncryption } from '../context/EncryptionContext';
import { useNavigation, useIsFocused, useFocusEffect, useRoute } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { listSearchTerms } from '../utils/noteSearch';
import { getEffectiveAIProvider } from '../services/effectiveProvider';
import { AudioRecording } from '../services/AudioService';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { DRAWING_ENABLED } from '../utils/featureFlags';
import { getStylusSeenEver } from '../drawing/drawingPrefs';
import { UnlockSyncModal } from '../components/UnlockSyncModal';
import { ResetEncryptionModal } from '../components/ResetEncryptionModal';
import { UnlockingOverlay } from '../components/UnlockingOverlay';
import { HomeStatusArea } from '../components/HomeStatusArea';
import { getHomeStatusPresentation, type HomeStatusAction } from '../utils/homeStatus';
import { hasMeaningfulRichContent, richContentToPlainText } from '../utils/richContent';
import { countTags, hasTag, tagFilterEmptyReason } from '../utils/tags';
import { createStyles } from '../theme/createStyles';
import { haptics } from '../utils/haptics';
import { compareByContentDateDesc } from '../utils/contentDate';
import { rtlFlip } from '../i18n/direction';
import { useNetInfo } from '@react-native-community/netinfo';
import { useActiveTranscriptions, usePendingTranscriptions } from '../hooks/useRecordingStatus';
import { isOnDeviceTranscriptionActive } from '../services/TranscriptionService';
import { noteRecordingStatuses } from '../utils/recordingStatus';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSubscription } from '../context/SubscriptionContext';
import { appAlert } from '../components/AppAlert';
import { getErrorMessage } from '../utils/errorMessage';
import { addRecordTile, askForReview, dailyNudgeAnswered, dueReturnPrompt, notesListLeft, pinRecordWidget, returnPromptShown } from '../services/returnPrompts';
import { offerDailyNudge } from '../services/dailyNudges';
import { isTabletWindow } from '../utils/tabletWindow';
import { isShareIntakeActive } from '../services/shareIntake';
import { useNotesUnlockHold } from '../hooks/useNotesUnlockHold';
import { isOnDeviceAIOnly, useOnDeviceAIOnly } from '../utils/onDeviceOnly';
import { getCloudAIEnabled, subscribeCloudAIEnabled } from '../services/cloudAIConsent';

import { startupMark, startupMarked } from '../utils/startupTrace';
import { reportFirstScreenLaidOut, isFirstScreenReady, onFirstScreenReady } from '../utils/firstScreen';
import { DOCK_PREF_KEY, STYLUS_SEEN_KEY, peekLaunchPref, rememberLaunchPref } from '../utils/launchPrefs';
import { setDrawingThumbnailWidthHint } from '../drawing/DrawingThumbnail';


const SEARCH_BAR_HEIGHT = 60;
// Rows of cards drawn in the frame that replaces the splash (the rest a moment later).
const FIRST_FRAME_ROWS = 5;
/**
 * Rows added per frame after the splash, until every card is built. Built in
 * one go, ~90 cards held the JS thread for a second or more right as the list
 * appeared (taps on it, Ask or Settings waited); a few rows per frame keep it
 * answering, and the rows below the screen are still there long before a
 * scroll reaches them.
 */
const GROW_ROWS_PER_FRAME = 6;
// Tag chips (36) and the gap under them: the row folds away with the search bar.
const TAG_ROW_HEIGHT = 44;
const DOCK_HEIGHT = 68;
// Placeholder card heights while notes unlock: uneven, like a real masonry grid.
const SKELETON_HEIGHTS = [132, 96, 164, 112];
const PROFILE_REFRESH_MS = 20000;

// Shared with the note screen: a note deleted there gets the same Undo bar here.
const listPendingDelete = notesPendingDelete;

export const NotesListScreen = () => {
    useOnDeviceAIOnly(); // drawn again when the server's own models appear
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<any>>();
    const isFocused = useIsFocused();
    const { userId, isAuthenticated, isGuest, user, refreshProfile } = useAuth();
    const { isPro } = useSubscription();
    // Account avatar in the search bar (as in Keep/Gmail): the initial of the name
    // or e-mail when signed in, a person icon for guests.
    const signedIn = isAuthenticated && !isGuest;
    // Live window size: tablets rotate (Android 16 ignores the portrait lock
    // on large screens), so nothing may be measured once at import time.
    const { width: windowWidth, height: screenHeight, fontScale } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const netInfo = useNetInfo();
    // `null` means not known yet; only a definite "no" shows the offline note.
    const isOffline = netInfo.isConnected === false;
    // Recordings saved without text yet: each card says where its text is.
    const pendingTranscriptions = usePendingTranscriptions(userId);
    const activeTranscriptions = useActiveTranscriptions();
    const [canTranscribeOnDevice, setCanTranscribeOnDevice] = useState(false);
    const hasPendingTranscriptions = pendingTranscriptions.length > 0;
    useEffect(() => {
        if (!hasPendingTranscriptions) return undefined;
        let active = true;
        void isOnDeviceTranscriptionActive()
            .then((ready) => { if (active) setCanTranscribeOnDevice(ready); })
            .catch(() => undefined);
        return () => { active = false; };
    }, [hasPendingTranscriptions, isOffline, isFocused]);
    // Old recordings left 'declined' follow the Cloud AI switch, as in the editor.
    const [cloudAIOn, setCloudAIOn] = useState(true);
    const waitsForCloud = pendingTranscriptions.some((item) => item.failure === 'consent' || item.failure === 'declined');
    useFocusEffect(
        useCallback(() => {
            if (!waitsForCloud) return undefined;
            let active = true;
            void getCloudAIEnabled().then((enabled) => { if (active) setCloudAIOn(enabled); }).catch(() => undefined);
            const unsubscribe = subscribeCloudAIEnabled(() => { if (active) setCloudAIOn(true); });
            return () => { active = false; unsubscribe(); };
        }, [waitsForCloud]),
    );
    const recordingStatuses = useMemo(() => noteRecordingStatuses({
        pending: pendingTranscriptions,
        activeRecordingIds: activeTranscriptions,
        offline: isOffline,
        canTranscribeOnDevice,
        cloudAIEnabled: isOnDeviceAIOnly() || cloudAIOn,
    }), [pendingTranscriptions, activeTranscriptions, isOffline, canTranscribeOnDevice, cloudAIOn]);
    const avatarInitial = signedIn
        ? ((user?.full_name || user?.email || '').trim().charAt(0).toUpperCase() || null)
        : null;
    const { syncLocked, resetRecoveryPending, bundle: encryptionBundle } = useEncryption();
    const {
        notes,
        loading,
        fetchNotes,
        searchNotes,
        syncNotes,
        batchPinNotes,
        batchUnpinNotes,
        batchDeleteNotes,
        lockedCount,
        isHydrated,
        getAllNotes,
    } = useNotesContext();
    // While the key is restored, the encrypted notes are still hidden: wait
    // instead of drawing the old ones and inserting the rest on top (D1).
    const hydratedAtFocusRef = useRef(isHydrated);
    hydratedAtFocusRef.current = isHydrated;
    const holdForUnlock = useNotesUnlockHold({ hasUser: !!userId, hydrated: isHydrated, lockedCount });
    const [activeTag, setActiveTag] = useState<string | null>(null);
    const [isVoiceRecorderVisible, setIsVoiceRecorderVisible] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    // Results start at the top (with the "Ask AI" row), not where the list was scrolled to.
    const listScrollRef = useRef<ScrollView>(null);
    const hasSearch = searchQuery.trim().length > 0;
    useEffect(() => {
        listScrollRef.current?.scrollTo({ y: 0, animated: false });
    }, [hasSearch]);
    const [showUnlockSyncModal, setShowUnlockSyncModal] = useState(false);
    const [showResetSyncModal, setShowResetSyncModal] = useState(false);
    const [showUnlockingOverlay, setShowUnlockingOverlay] = useState(false);
    const [unlockProgress, setUnlockProgress] = useState<number | null>(null);
    const [unlockErrorMessage, setUnlockErrorMessage] = useState<string | null>(null);
    const [dockInstanceKey, setDockInstanceKey] = useState(0);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const lastFetchAtRef = useRef(0);
    const initialFetchDoneRef = useRef(false);
    const initialOrderRef = useRef<string[] | null>(null);
    const prevListKeyRef = useRef<string | null>(null);
    const sortFreezeUntilRef = useRef<number | null>(null);

    // Selection mode state
    const [isSelectionMode, setIsSelectionMode] = useState(false);
    const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set());
    // Deleted from the list at once, committed after the Undo window closes.
    // Hidden ids include those being moved to the trash, so they do not
    // reappear for a moment once the Undo bar has gone.
    const { undoableIds: pendingDeleteIds, hiddenIds: hiddenDeleteIds } = useSyncExternalStore(
        listPendingDelete.subscribe,
        listPendingDelete.getSnapshot,
    );

    // true = Mic is Center (Primary), Note is Right (Secondary)
    // false = Note is Center (Primary), Mic is Right (Secondary)
    // Until the splash is gone only the cards that fit on screen are built
    // (see noteSections); then a few more rows a frame (GROW_ROWS_PER_FRAME).
    // Infinity: every card.
    const [firstScreenShown, setFirstScreenShown] = useState(isFirstScreenReady);
    const [rowBudget, setRowBudget] = useState(() => (isFirstScreenReady() ? Number.POSITIVE_INFINITY : FIRST_FRAME_ROWS));
    useEffect(() => {
        if (firstScreenShown) return undefined;
        return onFirstScreenReady(() => setFirstScreenShown(true));
    }, [firstScreenShown]);

    // Read as the app started (launchPrefs), so the first frame has the right dock.
    const [isMicPrimary, setIsMicPrimary] = useState(() => {
        const stored = peekLaunchPref(DOCK_PREF_KEY);
        return stored == null ? true : stored === 'true';
    });

    // Search Bar Animation
    // The search bar (with settings) is shown at the top and slides away while
    // scrolling down through the list, back on scrolling up.
    const searchBarHeight = useRef(new Animated.Value(SEARCH_BAR_HEIGHT)).current;
    const lastScrollY = useRef(0);
    const isSearchVisible = useRef(true);
    const scrollAccumulator = useRef(0);
    const lastToggleTime = useRef(0); // Cooldown to prevent rapid toggling

    useFocusEffect(
        useCallback(() => {
            if (!userId) return;
            const now = Date.now();
            const shouldFetch = !initialFetchDoneRef.current || now - lastFetchAtRef.current > 30000;
            if (!shouldFetch) return;
            const firstFocus = !initialFetchDoneRef.current;
            initialFetchDoneRef.current = true;
            lastFetchAtRef.current = now;
            // Mounted on notes just read (the launch: the splash waits for that
            // read): reading them all again here only competed with this
            // screen's first frame under the splash. The first sync follows on
            // its own (useNotes); coming back to the screen still re-reads.
            if (firstFocus && hydratedAtFocusRef.current) return;
            fetchNotes();
        }, [fetchNotes, userId])
    );

    // Keep plan and usage fresh for the recorder/editor's upfront cloud-limit
    // checks, without putting a floating balance hint over the home list.
    const lastProfileRefreshRef = useRef(0);
    useFocusEffect(
        useCallback(() => {
            if (!isPro && Date.now() - lastProfileRefreshRef.current > PROFILE_REFRESH_MS) {
                lastProfileRefreshRef.current = Date.now();
                void refreshProfile();
            }
        }, [isPro, refreshProfile])
    );

    useEffect(() => {
        initialFetchDoneRef.current = false;
        lastFetchAtRef.current = 0;
        initialOrderRef.current = null;
        sortFreezeUntilRef.current = null;
    }, [userId]);

    // Ensure modals/overlays do not block input after app background/restore
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'background' || nextState === 'inactive') {
                // The unlock sheet stays: picking the key's QR from the gallery or
                // the camera permission prompt also sends the app to the background.
                setShowUnlockingOverlay(false);
                setUnlockProgress(null);
                // Only a real trip to the background (the app may be killed
                // there) ends the Undo window early; "inactive" is also the
                // notification shade or a system prompt on iOS.
                if (nextState === 'background') listPendingDelete.flush();
                setIsSelectionMode(false);
                setSelectedNoteIds(new Set());
                return;
            }
            if (nextState === 'active') {
                // Reset dock touchables to avoid stuck pressability after resume.
                setDockInstanceKey((prev) => prev + 1);
            }
        });
        return () => {
            subscription.remove();
        };
    }, []);

    // Load dock preference when screen is focused
    useEffect(() => {
        if (isFocused) {
            loadDockPreference();
        }
    }, [isFocused]);

    const loadDockPreference = async () => {
        try {
            const pref = await AsyncStorage.getItem(DOCK_PREF_KEY);
            if (pref !== null) {
                setIsMicPrimary(pref === 'true');
            }
        } catch (e) {
            console.error('Failed to load dock preference', e);
        }
    };

    const toggleDockLayout = async () => {
        const newValue = !isMicPrimary;
        setIsMicPrimary(newValue);
        haptics.medium();
        rememberLaunchPref(DOCK_PREF_KEY, String(newValue));
        try {
            await AsyncStorage.setItem(DOCK_PREF_KEY, String(newValue));
        } catch (e) {
            console.error('Failed to save dock preference', e);
        }
    };

    const handleNotePress = (note: any) => {
        if (isSelectionMode) {
            // Toggle selection
            haptics.selection();
            const newSelected = new Set(selectedNoteIds);
            if (newSelected.has(note.id)) {
                newSelected.delete(note.id);
            } else {
                newSelected.add(note.id);
            }
            setSelectedNoteIds(newSelected);

            // Exit selection mode if no notes selected
            if (newSelected.size === 0) {
                setIsSelectionMode(false);
            }
        } else {
            // Normal behavior - navigate to note
            navigation.navigate('NoteEdit', { noteId: note.id });
        }
    };

    const handleNoteLongPress = (note: any) => {
        if (!isSelectionMode) {
            // Enter selection mode and select this note
            setIsSelectionMode(true);
            setSelectedNoteIds(new Set([note.id]));
            haptics.medium();
        }
    };
    // One function for every card, calling the latest handlers: the cards are
    // memoised (NoteCard) and new closures each render drew them all again.
    const cardHandlersRef = useRef({ press: handleNotePress, longPress: handleNoteLongPress });
    cardHandlersRef.current = { press: handleNotePress, longPress: handleNoteLongPress };
    const onCardPress = useCallback((note: Note) => cardHandlersRef.current.press(note), []);
    const onCardLongPress = useCallback((note: Note) => cardHandlersRef.current.longPress(note), []);

    const handleSettingsPress = () => {
        navigation.navigate('Settings');
    };

    // Not tied to selection mode: the header stays laid out under the
    // selection bar so the cards do not move. Every visible condition is
    // derived from current auth/network/encryption state, never queued.
    const shouldShowSyncLockedStatus = signedIn && syncLocked;
    const homeStatusPresentation = useMemo(() => getHomeStatusPresentation({
        signedIn,
        isOffline,
        syncLocked,
        resetRecoveryPending,
        lockedCount,
    }), [isOffline, lockedCount, resetRecoveryPending, signedIn, syncLocked]);
    const homeStatusKey = homeStatusPresentation.statuses.map(status => status.id).join('|');

    const handleHomeStatusAction = (action: HomeStatusAction) => {
        switch (action) {
            case 'unlock':
                setShowUnlockSyncModal(true);
                break;
            case 'sign-in':
                navigation.navigate('SignIn');
                break;
            case 'review-recovery':
                handleSettingsPress();
                break;
            case 'reset-access':
                setShowResetSyncModal(true);
                break;
        }
    };

    useEffect(() => {
        if (Platform.OS === 'android') {
            UIManager.setLayoutAnimationEnabledExperimental?.(true);
        }
    }, []);

    useEffect(() => {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }, [homeStatusKey]);

    const handleMicPress = () => {
        setIsVoiceRecorderVisible(true);
    };

    // Back on the list after the first real note: offer a daily reminder (closed
    // without an answer, it comes back on a later day, three times at most);
    // after a transcription, on a later visit, the one-tap record button once;
    // and on a later day ask the store for its rating card. Never over the recorder,
    // and never while "Share -> Vaulto" is opening a note: the alert is a global
    // window and would cover the shared note.
    useFocusEffect(
        useCallback(() => {
            if (isVoiceRecorderVisible || isShareIntakeActive()) return;
            let cancelled = false;
            const timer = setTimeout(async () => {
                if (isShareIntakeActive()) return;
                const due = await dueReturnPrompt();
                if (cancelled || !due || isShareIntakeActive() || !navigation.isFocused()) return;
                await returnPromptShown(due.prompt);
                if (due.prompt === 'review') {
                    await askForReview();
                    return;
                }
                if (due.prompt === 'dailyNudge') {
                    offerDailyNudge(() => { void dailyNudgeAnswered(); });
                    return;
                }
                appAlert(
                    t('quickAccess.title', 'Record in one tap'),
                    t('quickAccess.body', 'Add the record button, so the next thought takes one tap without opening the app.'),
                    [
                        { text: t('quickAccess.later', 'Not now'), style: 'cancel' },
                        ...(due.support.canAddTile ? [{ text: t('quickAccess.tile', 'Quick Settings'), onPress: () => { void addRecordTile(); } }] : []),
                        ...(due.support.canPinWidget ? [{ text: t('quickAccess.home', 'Home screen'), onPress: () => { void pinRecordWidget(); } }] : []),
                    ],
                    { cancelable: true },
                );
            }, 900);
            return () => {
                cancelled = true;
                clearTimeout(timer);
                notesListLeft();
            };
        }, [isVoiceRecorderVisible, navigation, t])
    );

    // Widget / Quick Settings tile: vaultonote://record lands here with a stamp.
    const route = useRoute<any>();
    const shortcutNoteId = route.params?.shortcutNoteId;
    useEffect(() => {
        if (!isFocused || !isHydrated || !shortcutNoteId) return;
        navigation.setParams({ shortcutNoteId: undefined });
        const note = getAllNotes().find(item => item.id === shortcutNoteId);
        if (note && !note.deleted && !note.pending_delete && !note.locked && !hiddenDeleteIds.includes(note.id)) {
            navigation.navigate('NoteEdit', { noteId: note.id });
        } else if (Platform.OS === 'android') {
            ToastAndroid.show(t('edit.shortcutMissing'), ToastAndroid.LONG);
        }
    }, [getAllNotes, hiddenDeleteIds, isFocused, isHydrated, navigation, shortcutNoteId, t]);

    const startRecordingAt: number | undefined = route.params?.startRecordingAt;
    // A widget's "record into #tag": the next recording's note gets that tag.
    const recordTagRef = useRef<string | null>(null);
    const recordTitleRef = useRef<string | null>(null);
    useEffect(() => {
        if (!startRecordingAt) return;
        recordTagRef.current = route.params?.recordTag ?? null;
        recordTitleRef.current = route.params?.recordTitle ?? null;
        setIsVoiceRecorderVisible(true);
        // Consumed: a remount (theme change restores navigation state) must not
        // start the microphone again.
        navigation.setParams({ startRecordingAt: undefined, recordTag: undefined, recordTitle: undefined });
    }, [navigation, startRecordingAt]);

    // A widget's "open #tag": the list filtered by it.
    const filterTagAt: number | undefined = route.params?.filterTagAt;
    useEffect(() => {
        if (!filterTagAt) return;
        const tag = route.params?.filterTag;
        if (tag) setActiveTag(tag);
        navigation.setParams({ filterTag: undefined, filterTagAt: undefined });
    }, [navigation, filterTagAt]);

    // The search box keeps Android's input focus behind the next screen: back on
    // the list with the keyboard still up (or before a slow "New note" opened),
    // typing went into the search instead of the note (smoke test of 1.0.126).
    // Leaving the list lets go of it; a search the user wants is one tap away.
    const searchInputRef = useRef<TextInput | null>(null);
    useFocusEffect(
        useCallback(() => () => {
            searchInputRef.current?.blur();
        }, [])
    );

    // A note started while the list shows one tag belongs under it.
    const handleCreateNote = () => {
        searchInputRef.current?.blur();
        navigation.navigate('NoteEdit', activeTag ? { initialTag: activeTag } : undefined);
    };

    // A handwritten note opens straight on a blank drawing. Offered in the dock
    // where a pen is likely: on a tablet, or once a pen has touched a drawing here.
    const [stylusSeenEver, setStylusSeenEver] = useState(() => peekLaunchPref(STYLUS_SEEN_KEY) === '1');
    useEffect(() => {
        if (!isFocused || stylusSeenEver) return;
        let cancelled = false;
        void getStylusSeenEver().then((seen) => {
            if (!cancelled && seen) setStylusSeenEver(true);
        });
        return () => {
            cancelled = true;
        };
    }, [isFocused, stylusSeenEver]);
    const inkShown = DRAWING_ENABLED && (isTabletWindow(windowWidth, screenHeight) || stylusSeenEver);
    const handleCreateHandwrittenNote = () => {
        searchInputRef.current?.blur();
        navigation.navigate('NoteEdit', { initialDrawing: true, ...(activeTag ? { initialTag: activeTag } : {}) });
    };

    const handleVoiceFinish = (recording: AudioRecording, transcribe: boolean) => {
        setIsVoiceRecorderVisible(false);
        const tag = recordTagRef.current ?? activeTag;
        const title = recordTitleRef.current;
        recordTagRef.current = null;
        recordTitleRef.current = null;
        navigation.navigate('NoteEdit', {
            initialRecording: recording, initialTranscribe: transcribe,
            ...(tag ? { initialTag: tag } : {}), ...(title ? { initialTitle: title } : {}),
        });
    };

    const handleSearch = (text: string) => {
        setSearchQuery(text);
        searchNotes(text);
    };

    const handleExitSelectionMode = () => {
        setIsSelectionMode(false);
        setSelectedNoteIds(new Set());
    };

    // Android Back steps out of selection, then a tag filter, then a search,
    // before it is allowed to leave the app.
    useFocusEffect(
        useCallback(() => {
            const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
                if (isSelectionMode) {
                    setIsSelectionMode(false);
                    setSelectedNoteIds(new Set());
                    return true;
                }
                if (activeTag) {
                    setActiveTag(null);
                    return true;
                }
                if (searchQuery) {
                    setSearchQuery('');
                    searchNotes('');
                    return true;
                }
                return false;
            });
            return () => subscription.remove();
        }, [activeTag, isSelectionMode, searchNotes, searchQuery])
    );

    const handleBatchPin = async () => {
        const ids = Array.from(selectedNoteIds);
        // Check if all selected notes are already pinned
        const allPinned = filteredNotes
            .filter(n => ids.includes(n.id))
            .every(n => n.is_pinned);

        try {
            if (allPinned) {
                await batchUnpinNotes(ids);
            } else {
                await batchPinNotes(ids);
            }
        } catch (error) {
            // The selection stays for another try.
            appAlert(t('edit.saveFailed.title', 'Not saved'), getErrorMessage(error, ''));
            return;
        }
        handleExitSelectionMode();
    };

    // Like Gmail and Keep: no confirmation, the notes leave the list at once
    // and an Undo bar stays for a few seconds before anything is erased.
    // A second delete inside the window joins the same batch (one Undo brings
    // all of them back); a repeated tap on Delete adds nothing.
    const handleBatchDelete = () => {
        const ids = Array.from(selectedNoteIds);
        handleExitSelectionMode();
        if (ids.length === 0) return;
        if (listPendingDelete.schedule(ids, batchDeleteNotes)) haptics.warning();
    };

    const handleUndoDelete = () => {
        if (listPendingDelete.undo()) haptics.light();
    };

    // While encryption is locked nothing uploads (SyncService skips the sync), so a
    // pull to refresh says so briefly instead of looking like a sync that worked.
    const [lockedSyncNotice, setLockedSyncNotice] = useState(false);
    const lockedSyncNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => () => {
        if (lockedSyncNoticeTimerRef.current) clearTimeout(lockedSyncNoticeTimerRef.current);
    }, []);
    useEffect(() => {
        if (!syncLocked) setLockedSyncNotice(false);
    }, [syncLocked]);

    const onRefresh = useCallback(async () => {
        if (isRefreshing) return;
        setIsRefreshing(true);
        try {
            await syncNotes();
        } finally {
            setIsRefreshing(false);
        }
        if (isAuthenticated && !isGuest && syncLocked) {
            if (lockedSyncNoticeTimerRef.current) clearTimeout(lockedSyncNoticeTimerRef.current);
            setLockedSyncNotice(true);
            lockedSyncNoticeTimerRef.current = setTimeout(() => setLockedSyncNotice(false), UNDO_WINDOW_MS);
        }
    }, [isAuthenticated, isGuest, isRefreshing, syncLocked, syncNotes]);



    // Reset search bar on mount
    useEffect(() => {
        searchBarHeight.setValue(SEARCH_BAR_HEIGHT);
        isSearchVisible.current = true;
    }, []);

    const handleScroll = (event: any) => {
        const currentScrollY = event.nativeEvent.contentOffset.y;
        const diff = currentScrollY - lastScrollY.current;
        const now = Date.now();

        // Update lastScrollY early
        lastScrollY.current = currentScrollY;

        // Don't show search bar if there are 5 or fewer notes
        const minNotesForSearch = 6;
        if (notes.length < minNotesForSearch) {
            return;
        }

        // Dead zone - ignore very small movements (micro-jitter)
        const deadZone = 1;
        if (Math.abs(diff) < deadZone) {
            return;
        }

        // Cooldown period after toggle (300ms)
        const cooldownMs = 300;
        if (now - lastToggleTime.current < cooldownMs) {
            return;
        }

        // Hysteresis threshold
        const toggleThreshold = 12;

        // If direction changes, decay the accumulator instead of flipping instantly
        const currentDirection = diff > 0 ? 1 : -1;
        const accumulatorDirection = scrollAccumulator.current > 0 ? 1 : scrollAccumulator.current < 0 ? -1 : 0;

        if (accumulatorDirection !== 0 && currentDirection !== accumulatorDirection) {
            // Direction changed - decay accumulator by half
            scrollAccumulator.current *= 0.5;
        }

        // Accumulate scroll delta
        scrollAccumulator.current += diff;

        // Clamp accumulator
        scrollAccumulator.current = Math.max(-100, Math.min(100, scrollAccumulator.current));

        // Show search bar when accumulated downward scroll (negative) exceeds threshold
        if (scrollAccumulator.current < -toggleThreshold && !isSearchVisible.current) {
            Animated.timing(searchBarHeight, {
                toValue: SEARCH_BAR_HEIGHT,
                duration: 180,
                useNativeDriver: false,
            }).start();
            isSearchVisible.current = true;
            scrollAccumulator.current = 0;
            lastToggleTime.current = now;
        }
        // Hide search bar when accumulated upward scroll (positive) exceeds threshold
        else if (scrollAccumulator.current > toggleThreshold && isSearchVisible.current && searchQuery === '') {
            Animated.timing(searchBarHeight, {
                toValue: 0,
                duration: 100,
                useNativeDriver: false,
            }).start();
            isSearchVisible.current = false;
            scrollAccumulator.current = 0;
            lastToggleTime.current = now;
        }
    };

    // Filter out empty notes (no title, content, or audio)
    const filteredNotes = notes.filter(n => {
        if (hiddenDeleteIds.includes(n.id)) return false;
        const activeChild = n.improvements?.find(imp => imp.is_active);
        const displayTitle = (activeChild?.title || activeChild?.label || n.title || '').trim();
        const displayContent = activeChild?.content || n.content || '';
        const hasTitle = displayTitle.length > 0;
        const hasContent = hasMeaningfulRichContent(displayContent);
        const hasAudio = n.has_audio;
        return hasTitle || hasContent || hasAudio;
    });

    // Tags come from #hashtags in the notes (all notes, not just the search hits).
    // The original text counts too: AI tags are written there, also when an AI version is shown.
    const notePlainText = (n: typeof notes[number]) => {
        const activeChild = n.improvements?.find(imp => imp.is_active);
        const shown = richContentToPlainText(activeChild?.content || n.content || '');
        return activeChild
            ? `${n.title || ''}\n${shown}\n${richContentToPlainText(n.content || '')}`
            : `${n.title || ''}\n${shown}`;
    };
    const allTags = useMemo(
        () => countTags(getAllNotes().filter(n => !n.deleted).map(notePlainText)),
        // Recomputed whenever the visible notes change (edits, sync, deletes).
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [notes],
    );
    useEffect(() => {
        if (activeTag && !allTags.some(item => item.tag === activeTag)) setActiveTag(null);
    }, [activeTag, allTags]);
    const tagFilteredNotes = activeTag ? filteredNotes.filter(n => hasTag(notePlainText(n), activeTag)) : filteredNotes;
    // Matches exist, just not under the selected tag: explain it instead of a blank list.
    const tagEmptyReason = !loading ? tagFilterEmptyReason(activeTag, filteredNotes.length, tagFilteredNotes.length) : null;

    const canShowEmptyState = !!userId && !loading && !holdForUnlock && filteredNotes.length === 0;
    // Asking needs something to ask about: with fewer than two notes the button
    // only led to a wall (UX review 2026-11-20, P2-17).
    const askableCount = useMemo(
        () => getAllNotes().filter(n => !n.deleted && !n.locked).length,
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [notes],
    );
    const askShown = askableCount >= 2;
    // A guest has no cloud AI: "Ask AI" in the search is offered only when a
    // model on the phone can answer (P3-14).
    const [askNeedsAccount, setAskNeedsAccount] = useState(false);
    useFocusEffect(
        useCallback(() => {
            let active = true;
            if (signedIn) {
                setAskNeedsAccount(false);
            } else {
                void getEffectiveAIProvider()
                    .then((provider) => { if (active) setAskNeedsAccount(provider === 'vaulto_ai'); })
                    .catch(() => undefined);
            }
            return () => { active = false; };
        }, [signedIn])
    );
    const searchHighlightTerms = useMemo(() => listSearchTerms(searchQuery), [searchQuery]);
    // First launch: nothing to search yet, so the bar keeps only the avatar.
    // This layout decision stays independent of transient status/Undo UI.
    const isWelcomeEmpty = canShowEmptyState && !searchQuery.trim() && lockedCount === 0 && !syncLocked;
    const shouldShowWelcomeHint = isWelcomeEmpty
        && homeStatusPresentation.statuses.length === 0
        && !pendingDeleteIds
        && !isSelectionMode
        && !isVoiceRecorderVisible;

    // Split notes into two columns for masonry layout
    // Sort pinned notes first
    const sortedNotes = [...tagFilteredNotes].sort((a, b) => {
        // Pinned notes come first
        if (a.is_pinned && !b.is_pinned) return -1;
        if (!a.is_pinned && b.is_pinned) return 1;
        // Otherwise by when the text last changed (a pin or version switch
        // does not move a note).
        return compareByContentDateDesc(a, b);
    });


    let orderedNotes = sortedNotes;
    const nowMs = Date.now();
    if (sortedNotes.length > 0 && initialOrderRef.current === null) {
        initialOrderRef.current = sortedNotes.map(note => note.id);
        sortFreezeUntilRef.current = nowMs + 2500;
    }
    if (initialOrderRef.current && sortFreezeUntilRef.current && nowMs < sortFreezeUntilRef.current) {
        const byId = new Map(sortedNotes.map(note => [note.id, note]));
        const frozen: typeof sortedNotes = [];
        initialOrderRef.current.forEach((id) => {
            const note = byId.get(id);
            if (note) frozen.push(note);
        });
        const frozenIds = new Set(frozen.map(note => note.id));
        const newcomers = sortedNotes.filter(note => !frozenIds.has(note.id));
        orderedNotes = newcomers.length > 0 ? [...newcomers, ...frozen] : frozen;
    } else if (sortedNotes.length > 0) {
        initialOrderRef.current = sortedNotes.map(note => note.id);
        sortFreezeUntilRef.current = null;
    }

    // Cards slide into place when notes are added, removed or filtered by the
    // search, instead of jumping. Configured before the commit it animates.
    const listKey = orderedNotes.map(note => note.id).join('|');
    if (prevListKeyRef.current !== null && prevListKeyRef.current !== listKey) {
        LayoutAnimation.configureNext(LayoutAnimation.create(220, 'easeInEaseOut', 'opacity'));
    }
    prevListKeyRef.current = listKey;

    // Masonry columns: two on phones, three or four on tablets. The grid width
    // is computed from the window, not left to '100%' + maxWidth + centring,
    // so the first frame already has the final, centred layout.
    const grid = notesGridLayout({
        windowWidth,
        horizontalChrome: insets.left + insets.right + spacing.m * 2,
        fontScale,
        noteCount: orderedNotes.length,
    });
    const gridWidthStyle = { width: grid.width };
    // Unlike a sparse masonry group, status copy keeps the grid's full content
    // width even when only one note column is occupied on a tablet.
    const homeStatusContentWidth = Math.max(
        0,
        Math.min(GRID_MAX_WIDTH, windowWidth - insets.left - insets.right - spacing.m * 2),
    );
    // Launch timing (startupTrace): the first grid with notes laid out, then drawn.
    const handleFirstGridLayout = useCallback(() => {
        if (startupMarked('list_layout')) return;
        startupMark('list_layout', `notes=${orderedNotes.length}`);
        requestAnimationFrame(() => startupMark('list_frame'));
    }, [orderedNotes.length]);
    // Drawings in the cards are as wide as a card's content (column margins
    // 2 x 4, card padding 2 x 14 and its hairline border): known before layout.
    setDrawingThumbnailWidthHint(
        (grid.width - grid.usedColumns * spacing.xs * 2) / grid.usedColumns - 28 - StyleSheet.hairlineWidth * 2,
    );
    // Cards in the first frame: enough rows to fill a tall screen; more follow
    // a few rows a frame once the splash is gone.
    const cardLimit = Number.isFinite(rowBudget) ? grid.columnCount * rowBudget : null;
    const allCardsBuilt = cardLimit === null || cardLimit >= orderedNotes.length;
    useEffect(() => {
        if (!firstScreenShown || !Number.isFinite(rowBudget)) return undefined;
        if (allCardsBuilt) {
            setRowBudget(Number.POSITIVE_INFINITY);
            return undefined;
        }
        const frame = requestAnimationFrame(() => setRowBudget((rows) => rows + GROW_ROWS_PER_FRAME));
        return () => cancelAnimationFrame(frame);
    }, [firstScreenShown, rowBudget, allCardsBuilt]);
    const toColumns = (list: typeof sortedNotes) => {
        const columns: (typeof sortedNotes)[] = Array.from({ length: grid.usedColumns }, () => []);
        list.forEach((note, index) => {
            columns[index % grid.usedColumns].push(note);
        });
        return columns;
    };
    // Like Keep: with anything pinned, "Pinned" and "Others" head two grids.
    // The frame that replaces the splash builds only the cards that can be on
    // screen; the rest follow right after it (cards go round the columns in
    // order, so the top of every column is the same either way).
    const firstFrameLimit = cardLimit ?? Number.POSITIVE_INFINITY;
    const allPinned = orderedNotes.filter(note => note.is_pinned);
    const pinnedNotes = allPinned.slice(0, firstFrameLimit);
    const otherNotes = (allPinned.length > 0 ? orderedNotes.filter(note => !note.is_pinned) : orderedNotes)
        .slice(0, Math.max(0, firstFrameLimit - pinnedNotes.length));
    const noteSections: { key: string; title: string | null; columns: (typeof sortedNotes)[] }[] = pinnedNotes.length > 0
        ? [
            { key: 'pinned', title: t('notes.sectionPinned', 'Pinned'), columns: toColumns(pinnedNotes) },
            ...(otherNotes.length > 0
                ? [{ key: 'others', title: t('notes.sectionOthers', 'Others'), columns: toColumns(otherNotes) }]
                : []),
        ]
        : [{ key: 'all', title: null, columns: toColumns(otherNotes) }];

    // Check if all selected notes are pinned
    const selectedNotes = sortedNotes.filter(n => selectedNoteIds.has(n.id));
    const allSelectedPinned = selectedNotes.length > 0 && selectedNotes.every(n => n.is_pinned);

    const PrimaryButton = () => {
        if (isMicPrimary) {
            return (
                <TouchableOpacity
                    style={styles.centerButton}
                    onPress={handleMicPress}
                    onLongPress={toggleDockLayout}
                    accessibilityRole="button"
                    accessibilityLabel={t("a11y.recordVoice", "Record voice note")}
                    accessibilityHint={t("common.holdToSwitch")}
                    delayLongPress={500}
                    activeOpacity={0.8}
                >
                    <View style={styles.centerButtonInner}>
                        <MaterialIcons name="mic" size={28} color={colors.onPrimary} />
                    </View>
                </TouchableOpacity>
            );
        } else {
            return (
                <TouchableOpacity
                    style={styles.centerButton}
                    onPress={handleCreateNote}
                    onLongPress={toggleDockLayout}
                    accessibilityRole="button"
                    accessibilityLabel={t("a11y.newNote", "New note")}
                    accessibilityHint={t("common.holdToSwitch")}
                    delayLongPress={500}
                    activeOpacity={0.8}
                >
                    <View style={styles.centerButtonInner}>
                        <MaterialIcons name="edit" size={26} color={colors.onPrimary} />
                    </View>
                </TouchableOpacity>
            );
        }
    };

    const SecondaryButton = () => {
        if (isMicPrimary) {
            return (
                <TouchableOpacity
                    style={styles.dockButton}
                    onPress={handleCreateNote}
                    onLongPress={toggleDockLayout}
                    accessibilityRole="button"
                    accessibilityLabel={t("a11y.newNote", "New note")}
                    accessibilityHint={t("common.holdToSwitch")}
                    delayLongPress={500}
                    activeOpacity={0.7}
                >
                    <MaterialIcons name="edit" size={24} color={colors.text} />
                </TouchableOpacity>
            );
        } else {
            return (
                <TouchableOpacity
                    style={styles.dockButton}
                    onPress={handleMicPress}
                    onLongPress={toggleDockLayout}
                    accessibilityRole="button"
                    accessibilityLabel={t("a11y.recordVoice", "Record voice note")}
                    accessibilityHint={t("common.holdToSwitch")}
                    delayLongPress={500}
                    activeOpacity={0.7}
                >
                    <MaterialIcons name="mic-none" size={24} color={colors.text} />
                </TouchableOpacity>
            );
        }
    };

    return (
        <ScreenContainer>
            {/* Selection mode lays the action bar over the header instead of
                swapping it out, so the cards stay exactly where they were. */}
            <View>
            <View
                style={isSelectionMode && styles.headerHidden}
                pointerEvents={isSelectionMode ? 'none' : 'auto'}
                accessibilityElementsHidden={isSelectionMode}
                importantForAccessibility={isSelectionMode ? 'no-hide-descendants' : 'auto'}
            >
            <View style={styles.topBar} />
            {/* Search and current status keep readable, grid-aligned widths. */}
            <View style={styles.headerColumn}>
            <Animated.View style={[styles.searchContainer, { height: searchBarHeight, opacity: searchBarHeight.interpolate({ inputRange: [0, SEARCH_BAR_HEIGHT], outputRange: [0, 1] }) }]}>
                <View style={[styles.searchBar, isWelcomeEmpty && styles.searchBarBare]}>
                    {!isWelcomeEmpty && (
                        <>
                            <MaterialIcons name="search" size={20} color={colors.textSecondary} />
                            <TextInput
                                ref={searchInputRef}
                                style={styles.searchInput}
                                placeholder={t("common.search")}
                                placeholderTextColor={colors.textTertiary}
                                value={searchQuery}
                                onChangeText={handleSearch}
                            />
                        </>
                    )}
                    {searchQuery.length > 0 && (
                        <TouchableOpacity
                            onPress={() => handleSearch('')}
                            style={styles.searchBarButton}
                            accessibilityRole="button"
                            accessibilityLabel={t("a11y.close", "Close")}
                        >
                            <MaterialIcons name="close" size={20} color={colors.textTertiary} />
                        </TouchableOpacity>
                    )}
                    <TouchableOpacity
                        onPress={handleSettingsPress}
                        style={styles.searchBarButton}
                        accessibilityRole="button"
                        accessibilityLabel={t("a11y.accountSettings", "Account and settings")}
                    >
                        <View style={[styles.avatar, !avatarInitial && styles.avatarGuest]}>
                            {avatarInitial ? (
                                <Text style={styles.avatarText}>{avatarInitial}</Text>
                            ) : (
                                <MaterialIcons name="person" size={20} color={colors.textSecondary} />
                            )}
                        </View>
                    </TouchableOpacity>
                </View>
            </Animated.View>
            <HomeStatusArea
                presentation={homeStatusPresentation}
                contentWidth={homeStatusContentWidth}
                usesRecoveryKey={encryptionBundle?.secret_mode === 'recovery_code'}
                onAction={handleHomeStatusAction}
            />
            {/* Tag filter: one tap narrows the list to a #tag, like Keep's labels. */}
            {/* Folds away together with the search bar: left alone, the chips
                floated over cards cut off under them. */}
            {allTags.length > 0 && !holdForUnlock && (
                <Animated.View
                    style={{
                        overflow: 'hidden',
                        width: '100%',
                        maxWidth: 760,
                        alignSelf: 'center',
                        height: searchBarHeight.interpolate({ inputRange: [0, SEARCH_BAR_HEIGHT], outputRange: [0, TAG_ROW_HEIGHT] }),
                        opacity: searchBarHeight.interpolate({ inputRange: [0, SEARCH_BAR_HEIGHT], outputRange: [0, 1] }),
                    }}
                >
                <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.tagRow}
                    keyboardShouldPersistTaps="handled"
                >
                    {allTags.slice(0, 30).map(({ tag, count }) => {
                        const selected = activeTag === tag;
                        return (
                            <TouchableOpacity
                                key={tag}
                                style={[styles.tagChip, selected && styles.tagChipActive]}
                                onPress={() => {
                                    haptics.selection();
                                    setActiveTag(selected ? null : tag);
                                }}
                                accessibilityRole="button"
                                accessibilityState={{ selected }}
                            >
                                <Text style={[styles.tagChipText, selected && styles.tagChipTextActive]}>
                                    #{tag}
                                </Text>
                                <Text style={[styles.tagChipCount, selected && styles.tagChipTextActive]}>{count}</Text>
                                {selected && <MaterialIcons name="close" size={14} color={colors.onPrimary} />}
                            </TouchableOpacity>
                        );
                    })}
                </ScrollView>
                </Animated.View>
            )}

            </View>
            </View>
            {isSelectionMode && (
                <View style={styles.selectionPanelOverlay}>
                    <SelectionActionPanel
                        selectedCount={selectedNoteIds.size}
                        onPin={handleBatchPin}
                        onUnpin={handleBatchPin}
                        onDelete={handleBatchDelete}
                        onClose={handleExitSelectionMode}
                        allPinned={allSelectedPinned}
                    />
                </View>
            )}
            </View>

            <ScrollView
                ref={listScrollRef}
                style={{ flex: 1 }}
                // Under the splash: its content is laid out, the splash may go (App.tsx).
                onLayout={reportFirstScreenLaidOut}
                contentContainerStyle={[
                    styles.scrollContent,
                    { flexGrow: 1, minHeight: screenHeight + 20 } // Ensure scrollable even with few notes
                ]}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                onScroll={handleScroll}
                scrollEventThrottle={4}
                refreshControl={
                    <RefreshControl refreshing={isRefreshing} onRefresh={onRefresh} tintColor={colors.primary} />
                }
            >
                {searchQuery.trim().length > 0 && !askNeedsAccount && (
                    <TouchableOpacity
                        style={styles.askRow}
                        disabled={isSelectionMode}
                        onPress={() => navigation.navigate('AskNotes', { question: searchQuery.trim() })}
                        accessibilityRole="button"
                    >
                        <MaterialIcons name="question-answer" size={18} color={colors.primary} />
                        <Text style={styles.askRowText} numberOfLines={1}>
                            {t("ask.askAbout", "Ask AI: “{{query}}”", { query: searchQuery.trim() })}
                        </Text>
                        <MaterialIcons name="chevron-right" size={20} color={colors.textTertiary} style={rtlFlip} />
                    </TouchableOpacity>
                )}
                {/* Tags are found only by those who know: said once, where people
                    look for a way to narrow the list (P3-15). */}
                {searchQuery.trim().length > 0 && allTags.length === 0 && filteredNotes.length > 0 && (
                    <Text style={styles.tagsHint}>
                        {t('notes.tagsHint', 'Tip: write #work in a note to filter notes by tag.')}
                    </Text>
                )}
                {holdForUnlock ? (
                    <View accessible accessibilityLabel={t('notes.unlockingNotes', 'Unlocking notes…')} accessibilityLiveRegion="polite">
                        <View style={styles.unlockingRow}>
                            <ActivityIndicator size="small" color={colors.textSecondary} />
                            <Text style={styles.unlockingText}>{t('notes.unlockingNotes', 'Unlocking notes…')}</Text>
                        </View>
                        <View style={[styles.masonryContainer, { width: homeStatusContentWidth }]} pointerEvents="none">
                            {Array.from({ length: grid.columnCount }, (_, columnIndex) => (
                                <View key={columnIndex} style={styles.column}>
                                    {[0, 1, 2].map((row) => (
                                        <View
                                            key={row}
                                            style={[styles.skeletonCard, { height: SKELETON_HEIGHTS[(columnIndex + row) % SKELETON_HEIGHTS.length] }]}
                                        />
                                    ))}
                                </View>
                            ))}
                        </View>
                    </View>
                ) : canShowEmptyState ? (
                    <View style={styles.emptyContainer}>
                        <EmptyState
                            // A fresh device has no local rows yet, but its server
                            // notes can still be locked. Do not imply an empty account.
                            variant={searchQuery.trim() ? 'search' : (lockedCount > 0 || syncLocked ? 'plain' : 'welcome')}
                            message={searchQuery.trim()
                                ? t("notes.noSearchResults", "No notes match your search")
                                : syncLocked
                                    // The status above already asks for the key: don't repeat it.
                                    ? shouldShowSyncLockedStatus
                                        ? t('notes.lockedListHint', 'Your notes will appear here once they are unlocked.')
                                        : encryptionBundle?.secret_mode === 'recovery_code'
                                            ? t('notes.unlockWithKey', 'Enter your recovery key to show them on this device.')
                                            : t('notes.unlockToRestore')
                                : ''}
                        />
                    </View>
                ) : tagEmptyReason === 'elsewhere' && activeTag ? (
                    <View style={[styles.emptyContainer, styles.tagEmpty]}>
                        <EmptyState
                            variant="search"
                            message={searchQuery.trim()
                                ? t('notes.tagNoResults', 'Nothing found in #{{tag}}', { tag: activeTag })
                                : t('notes.tagEmpty', 'No notes in #{{tag}}', { tag: activeTag })}
                        />
                        <TouchableOpacity
                            style={styles.tagEmptyAction}
                            onPress={() => setActiveTag(null)}
                            disabled={isSelectionMode}
                            accessibilityRole="button"
                        >
                            <Text style={styles.tagEmptyActionText}>
                                {searchQuery.trim()
                                    ? t('notes.tagSearchAll', 'Search all notes')
                                    : t('notes.tagShowAll', 'Show all notes')}
                            </Text>
                        </TouchableOpacity>
                    </View>
                ) : (
                    <>
                    {noteSections.map((section, sectionIndex) => (
                        <React.Fragment key={section.key}>
                            {section.title && (
                                <Text
                                    style={[styles.sectionTitle, gridWidthStyle, sectionIndex > 0 && styles.sectionTitleFollowing]}
                                    accessibilityRole="header"
                                    numberOfLines={1}
                                >
                                    {section.title}
                                </Text>
                            )}
                            <View
                                style={[styles.masonryContainer, gridWidthStyle]}
                                onLayout={sectionIndex === 0 ? handleFirstGridLayout : undefined}
                            >
                                {section.columns.map((columnNotes, columnIndex) => (
                                    <View key={columnIndex} style={styles.column}>
                                        {columnNotes.map(note => (
                                            <NoteCard
                                                key={note.id}
                                                note={note}
                                                onPress={onCardPress}
                                                onLongPress={onCardLongPress}
                                                isSelectionMode={isSelectionMode}
                                                isSelected={selectedNoteIds.has(note.id)}
                                                highlightTerms={searchQuery.trim() ? searchHighlightTerms : undefined}
                                                recordingStatus={recordingStatuses.get(note.id) ?? null}
                                            />
                                        ))}
                                    </View>
                                ))}
                            </View>
                        </React.Fragment>
                    ))}
                    </>
                )}
                {/* Room for the floating dock, so the last cards can scroll clear of it. */}
                <View style={{ height: DOCK_HEIGHT + Math.max(insets.bottom, spacing.m) + spacing.l }} pointerEvents="none" />
            </ScrollView>

            {/* First launch: the one thing to do, right above the button that does it. */}
            {shouldShowWelcomeHint && (
                <View
                    pointerEvents="box-none"
                    style={[styles.welcomeHintContainer, { bottom: Math.max(insets.bottom, spacing.m) + spacing.m + DOCK_HEIGHT + spacing.s }]}
                >
                    <TouchableOpacity
                        style={styles.welcomeHint}
                        onPress={isMicPrimary ? handleMicPress : handleCreateNote}
                        activeOpacity={0.6}
                        hitSlop={8}
                        accessibilityRole="button"
                    >
                        {/* The arrow is part of the text, so it stays with the last word when it wraps. */}
                        <Text style={styles.welcomeHintText}>
                            {isMicPrimary ? t("notes.tapMicToRecord") : t("notes.tapPencilToWrite")}
                            {'\u00A0'}
                            <MaterialIcons name="south" size={16} color={colors.primary} />
                        </Text>
                    </TouchableOpacity>
                </View>
            )}

            {/* Floating dock: hidden in selection mode and while the recorder takes its place. */}
            {!isSelectionMode && !isVoiceRecorderVisible && (
                <View style={[styles.dockContainer, { bottom: Math.max(insets.bottom, spacing.m) + spacing.m }]} key={dockInstanceKey} pointerEvents="box-none">
                    <View style={[styles.dock, !askShown && styles.dockCompact, inkShown && (askShown ? styles.dockWithInk : styles.dockCompactWithInk)]}>
                        <View style={styles.dockButtonRow}>
                            {/* Its own glyph: the sparkle is Improve in the editor (P2-17). */}
                            {askShown && (
                                <TouchableOpacity
                                    style={styles.dockButton}
                                    onPress={() => navigation.navigate('AskNotes')}
                                    activeOpacity={0.7}
                                    accessibilityRole="button"
                                    accessibilityLabel={t("ask.title", "Ask your notes")}
                                >
                                    <MaterialIcons name="question-answer" size={22} color={colors.text} />
                                </TouchableOpacity>
                            )}

                            {/* Center Primary Button */}
                            <PrimaryButton />

                            {/* Right Secondary Button */}
                            <SecondaryButton />

                            {inkShown && (
                                <TouchableOpacity
                                    style={styles.dockButton}
                                    onPress={handleCreateHandwrittenNote}
                                    activeOpacity={0.7}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('a11y.newHandwrittenNote', 'Handwritten note')}
                                >
                                    <MaterialCommunityIcons name="draw" size={24} color={colors.text} />
                                </TouchableOpacity>
                            )}
                        </View>
                    </View>
                </View>
            )}

            <VoiceRecorder
                visible={isVoiceRecorderVisible}
                onFinish={(rec, transcribe) => handleVoiceFinish(rec, transcribe)}
                onCancel={() => { recordTagRef.current = null; recordTitleRef.current = null; setIsVoiceRecorderVisible(false); }}
                autoStart={true}
                isMainScreen={true}
                // A new note from the list is never protected yet.
                routeContext={{ protectedNote: false, signedIn }}
            />

            <UndoSnackbar
                message={pendingDeleteIds
                    ? t('notes.deletedCount', { count: pendingDeleteIds.length, defaultValue: 'Deleted: {{count}}' })
                    : null}
                onUndo={handleUndoDelete}
            />
            {!pendingDeleteIds && (
                <UndoSnackbar
                    message={lockedSyncNotice
                        ? t('notes.lockedSyncNotice', 'Not synced: unlock encryption to back up new notes.')
                        : null}
                    onUndo={() => {
                        setLockedSyncNotice(false);
                        setShowUnlockSyncModal(true);
                    }}
                    actionLabel={t('settings.ui.unlock')}
                />
            )}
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
                        void syncNotes();
                    }, 0);
                }}
            />
            <ResetEncryptionModal
                visible={showResetSyncModal}
                onClose={() => setShowResetSyncModal(false)}
                onReset={() => {
                    setShowResetSyncModal(false);
                    void onRefresh();
                }}
            />
            <UnlockingOverlay
                visible={showUnlockingOverlay}
                title={t("settings.ui.unlockingNotesTitle")}
                subtitle={t("settings.ui.unlockingNotesSubtitle")}
                progress={unlockProgress ?? undefined}
                progressLabel={t("common.progress")}
            />
        </ScreenContainer>
    );
};

const styles = createStyles(() => ({
    avatar: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.backgroundSecondary,
    },
    avatarGuest: {
        backgroundColor: colors.backgroundSecondary,
    },
    avatarText: {
        fontSize: 14,
        fontWeight: '600',
        color: colors.text,
    },
    searchBarButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    askRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        marginHorizontal: 4,
        marginBottom: 12,
        minHeight: 48,
        paddingVertical: 12,
        paddingHorizontal: 14,
        borderRadius: 14,
        backgroundColor: colors.primaryLight,
    },
    tagsHint: {
        marginHorizontal: spacing.s,
        marginTop: -4,
        marginBottom: 12,
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
    },
    askRowText: {
        flex: 1,
        fontSize: 14,
        fontWeight: '500',
        color: colors.text,
    },
    // Kept in the layout (only invisible) while the selection bar covers it.
    headerHidden: {
        opacity: 0,
    },
    selectionPanelOverlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 30,
        elevation: 4,
    },
    topBar: {
        paddingTop: spacing.s, // Slight padding to push search bar down a bit
        paddingHorizontal: spacing.m,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    topTitle: {
        ...typography.h2,
        color: colors.text,
        fontSize: 28,
        fontWeight: '700',
    },
    topActions: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    syncButton: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.xs,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.primary,
        backgroundColor: colors.surface,
    },
    syncButtonDisabled: {
        opacity: 0.6,
    },
    syncButtonText: {
        ...typography.button,
        color: colors.primary,
        marginLeft: spacing.xs,
    },
    scrollContent: {
        paddingTop: spacing.m,
        paddingBottom: spacing.xxl,
    },
    searchContainer: {
        overflow: 'hidden',
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
        paddingHorizontal: spacing.m,
        justifyContent: 'center',
        marginTop: 0, // No margin, highest possible position
    },
    searchBar: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.surface,
        borderRadius: 24,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.surface : colors.border,
        paddingLeft: spacing.m,
        paddingRight: spacing.xxs,
        height: 48,
    },
    searchBarBare: {
        justifyContent: 'flex-end',
        backgroundColor: 'transparent',
        borderColor: 'transparent',
    },
    searchInput: {
        flex: 1,
        height: 48,
        marginLeft: spacing.s,
        color: colors.text,
        fontSize: 16,
    },
    // Keep-style group labels above the pinned notes and the rest.
    sectionTitle: {
        fontSize: 12,
        lineHeight: 16,
        fontWeight: '600',
        letterSpacing: 0.6,
        textTransform: 'uppercase',
        color: colors.textSecondary,
        // Lined up with the card edges. Padding, not margin: with width 100% a margin would push it off-centre.
        paddingHorizontal: spacing.xs,
        marginBottom: spacing.s,
        // Width comes from notesGridLayout, so it lines up with the grid.
        alignSelf: 'center',
    },
    sectionTitleFollowing: {
        marginTop: spacing.m,
    },
    masonryContainer: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        // Width comes from notesGridLayout (window-based, known on the first frame).
        alignSelf: 'center',
    },
    tagRow: {
        gap: spacing.xs,
        paddingHorizontal: spacing.m,
        paddingBottom: spacing.s,
    },
    tagChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 36,
        paddingHorizontal: 12,
        borderRadius: 18,
        backgroundColor: colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.surface : colors.border,
    },
    tagChipActive: {
        backgroundColor: colors.primary,
        borderColor: colors.primary,
    },
    tagChipText: {
        fontSize: 14,
        fontWeight: '500',
        color: colors.text,
    },
    tagChipCount: {
        fontSize: 13,
        fontWeight: '500',
        color: colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
    tagChipTextActive: {
        color: colors.onPrimary,
    },
    headerColumn: {
        width: '100%',
        maxWidth: GRID_MAX_WIDTH,
        alignSelf: 'center',
    },
    column: {
        flex: 1,
        marginHorizontal: spacing.xs,
    },
    tagEmpty: {
        alignItems: 'center',
    },
    tagEmptyAction: {
        minHeight: 44,
        justifyContent: 'center',
        paddingHorizontal: spacing.l,
        borderRadius: 22,
        backgroundColor: colors.primaryLight,
    },
    tagEmptyActionText: {
        fontSize: 15,
        fontWeight: '600',
        color: colors.primary,
    },
    unlockingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.s,
        marginTop: spacing.m,
        marginBottom: spacing.m,
    },
    unlockingText: {
        ...typography.body,
        fontSize: 14,
        color: colors.textSecondary,
    },
    skeletonCard: {
        borderRadius: 14,
        marginBottom: spacing.s,
        backgroundColor: colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.surface : colors.border,
        opacity: 0.7,
    },
    emptyContainer: {
        marginTop: spacing.xl,
        // Same readable column as the search bar on tablets.
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
    },
    welcomeHintContainer: {
        position: 'absolute',
        left: spacing.m,
        right: spacing.m,
        alignItems: 'center',
    },
    welcomeHint: {
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.s,
        borderRadius: 20,
        backgroundColor: colors.background,
    },
    welcomeHintText: {
        fontSize: 15,
        lineHeight: 21,
        fontWeight: '500',
        color: colors.primary,
        textAlign: 'center',
    },
    dockContainer: {
        position: 'absolute',
        left: 0,
        right: 0,
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 20,
        elevation: 20,
    },
    // One floating pill: Ask on the left, the main action in the middle, the
    // other way to make a note on the right. Everything sits inside the pill.
    dock: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: isDarkScheme() ? colors.surfaceElevated : colors.surface,
        borderRadius: 34,
        paddingHorizontal: spacing.s,
        width: 264,
        maxWidth: '80%',
        height: DOCK_HEIGHT,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: isDarkScheme() ? 0.4 : 0.1,
        shadowRadius: 16,
        elevation: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.borderHover : colors.border,
    },
    // Two buttons until there is something to ask about.
    dockCompact: {
        width: 152,
    },
    // One more button: the handwritten note (tablet, or after a pen was used).
    dockWithInk: {
        width: 324,
    },
    dockCompactWithInk: {
        width: 212,
    },
    dockButtonRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        width: '100%',
    },
    dockButton: {
        width: 52,
        height: 52,
        justifyContent: 'center',
        alignItems: 'center',
        borderRadius: 26,
    },
    centerButton: {
        width: 56,
        height: 56,
        justifyContent: 'center',
        alignItems: 'center',
        borderRadius: 28,
    },
    centerButtonInner: {
        width: '100%',
        height: '100%',
        borderRadius: 28,
        backgroundColor: colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
    },
}));
