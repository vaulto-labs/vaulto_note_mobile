import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, NativeModules, Platform } from 'react-native';
import { DefaultTheme, DarkTheme, NavigationContainer, NavigationContainerRef, NavigationState } from '@react-navigation/native';
import { AppNavigator } from './AppNavigator';
import { colors } from '../theme/colors';
import { useTheme } from '../theme/ThemeContext';
import { flushPendingDeepLink, handleDeepLink, navigationRef } from './deepLinks';
import { useShareIntake } from '../services/shareIntake';
import { useTranscriptionResume } from '../services/transcriptionResume';
import { useRecordingRecovery } from '../services/recordingRecovery';
import { useNotesContext } from '../contexts/NotesContext';
import { useEncryption } from '../context/EncryptionContext';
import { useNoteShortcutLabels } from '../services/noteShortcuts';
import { useHomeWidgets } from '../widgets/useHomeWidgets';
import { useAuth } from '../hooks/useAuth';
import { useNotificationRouting } from '../services/notifications';
import { useDailyNudgeUpkeep } from '../services/dailyNudges';
import { requestPendingTranscriptionRetry, usePendingTranscriptionRetry } from '../services/pendingTranscriptionRetry';
import { useRecordingIntakeRecovery } from '../services/recordingIntake';
// Recording takes the CPU from transcriptions nobody is waiting for.
import '../services/recordingPriority';
// Bare imports stay eager under inline requires (metro.config.js): these
// modules set things up when loaded (the notification handler, note-written
// and app-state listeners), which must not wait for their first named use.
import '../services/notifications';
import '../services/returnPrompts';
import '../services/dailyNudges';
import '../services/pendingTranscriptionRetry';
import '../services/transcriptionForeground';
import { afterFirstScreen, isFirstScreenReady } from '../utils/firstScreen';

// Upkeep that reads every note (widget snapshots, shortcut labels, interrupted
// transcriptions and recordings) waits this long after the list is on screen.
const UPKEEP_AFTER_SCREEN_MS = 400;

// Should the tree be mounted again (it was, on every change of theme), the last
// navigation state is kept here so the user stays on the screen they were on.
let lastNavigationState: NavigationState | undefined;
// The launch link is handled once, not again when this is mounted anew.
let initialUrlHandled = false;
// Android: the link that created the current activity, handed out once per activity.
// A launcher shortcut recreates the activity in the running process (CLEAR_TASK), and
// getInitialURL above would not be read again for it.
const takeLaunchUrl = Platform.OS === 'android'
    ? (NativeModules.VaultoShareIntent as { takeLaunchUrl?: () => Promise<string | null> } | undefined)?.takeLaunchUrl
    : undefined;

export const RootNavigator = () => {
    const { scheme } = useTheme();
    const { createNote, getAllNotes, isHydrated: notesHydrated, updateNoteWith, updateImprovement } = useNotesContext();
    // Not during the frame that replaces the splash: it runs once the list is up.
    const [upkeepReady, setUpkeepReady] = useState(isFirstScreenReady);
    useEffect(() => {
        if (upkeepReady) return undefined;
        return afterFirstScreen(() => setUpkeepReady(true), UPKEEP_AFTER_SCREEN_MS);
    }, [upkeepReady]);
    const isHydrated = notesHydrated && upkeepReady;
    useNoteShortcutLabels(getAllNotes(), isHydrated);
    const { userId, isGuest, isAuthenticated } = useAuth();
    // Widgets built in the app: their words follow the language, note blocks get fresh snapshots.
    const { status: encryptionStatus } = useEncryption();
    useHomeWidgets(getAllNotes(), isHydrated, userId, { updateNoteWith, updateImprovement }, encryptionStatus);
    const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
    const theme = {
        ...base,
        colors: {
            ...base.colors,
            primary: colors.primary,
            background: colors.background,
            card: colors.surface,
            text: colors.text,
            border: colors.border,
        },
    };

    // When Android recreates the activity in the running process (a launcher shortcut
    // clears the task), the new root mounts before the old one unmounts. A plain
    // `ref={setNavigation}` would then be reset to null by the old container, and links,
    // shares and notification taps would wait forever for a navigator. Only the
    // container that set the shared ref may clear it.
    const ownNavigation = useRef<NavigationContainerRef<any> | null>(null);
    const setNavigation = useCallback((value: NavigationContainerRef<any> | null) => {
        if (value) {
            ownNavigation.current = value;
            (navigationRef as { current: unknown }).current = value;
        } else {
            if (navigationRef.current === ownNavigation.current) {
                (navigationRef as { current: unknown }).current = null;
            }
            ownNavigation.current = null;
        }
    }, []);

    // Widget, Quick Settings tile and notification taps arrive as deep links.
    useEffect(() => {
        if (takeLaunchUrl) {
            void takeLaunchUrl().then(handleDeepLink).catch(() => undefined);
        } else if (!initialUrlHandled) {
            initialUrlHandled = true;
            void Linking.getInitialURL().then(handleDeepLink).catch(() => undefined);
        }
        const subscription = Linking.addEventListener('url', ({ url }) => handleDeepLink(url));
        return () => subscription.remove();
    }, []);

    useShareIntake(createNote);
    // A transcription Android may have killed (its service start was refused)
    // goes back to the background retry, without opening the note.
    useTranscriptionResume(getAllNotes, isHydrated, (noteId) => {
        void requestPendingTranscriptionRetry('resume', noteId);
    });
    // A recording cut off by the app being killed is offered back, not swept away unseen.
    // Waits for the keys: an unfinished drawing is put back into its note first.
    useRecordingRecovery(isHydrated && encryptionStatus !== 'loading', { userId, createNote, updateNoteWith, updateImprovement });
    useNotificationRouting();
    // The daily reminder: set again on each visit, paused after three ignored.
    // The summary of the day follows the sign-in: a guest without AI on the phone gets none.
    // A sign-out changes the key at once (the account's token is gone), even when
    // the notes stay under the same id and the new guest session is slow or offline.
    useDailyNudgeUpkeep(userId ? `${userId}:${isAuthenticated ? 'account' : isGuest ? 'guest' : 'none'}` : null);
    // Recordings still without text are transcribed without opening their note.
    usePendingTranscriptionRetry();
    // Shared files and recordings a killed app left half-saved are finished (and queued).
    useRecordingIntakeRecovery();

    return (
        <NavigationContainer
            ref={setNavigation}
            theme={theme}
            initialState={lastNavigationState}
            onReady={flushPendingDeepLink}
            onStateChange={(state) => { lastNavigationState = state; }}
        >
            <AppNavigator initialRouteName="NotesList" />
        </NavigationContainer>
    );
};
