// First: starts the launch clock (startupTrace) before the other modules load.
import { startupMark } from './src/utils/startupTrace';
import 'react-native-gesture-handler';
import 'react-native-reanimated';
import { i18nReady } from './src/i18n';
import React, { useEffect, useState } from 'react';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ThemeProvider, themePreferenceLoaded } from './src/theme/ThemeContext';
import { AuthProvider } from './src/context/AuthContext';
import { SubscriptionProvider } from './src/context/SubscriptionContext';
import { EncryptionProvider } from './src/context/EncryptionContext';
import { NotesProvider } from './src/contexts/NotesContext';
import { RecoveryKeyPrompt } from './src/components/RecoveryKeyPrompt';
import { RootNavigator } from './src/navigation/RootNavigator';
import { EncryptionGate } from './src/components/EncryptionGate';
import { AppAlertHost } from './src/components/AppAlert';
import * as SplashScreen from 'expo-splash-screen';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { launchPrefsLoaded } from './src/utils/launchPrefs';
import { markFirstScreenReady, onFirstScreenLaidOut } from './src/utils/firstScreen';
import { useAuth } from './src/hooks/useAuth';
import { useEncryption } from './src/context/EncryptionContext';
import { useNotesContext } from './src/contexts/NotesContext';
import { hasMasterKey } from './src/crypto/e2ee';
import NetInfo from '@react-native-community/netinfo';
import { setNetworkStateSource } from './src/utils/errorMessage';
import { installSessionExpiredPrompt } from './src/navigation/sessionExpiredPrompt';
import { BOOT_HARD_TIMEOUT_MS, BOOT_TIMEOUT_MS, isBootReady } from './src/utils/bootGate';

// The last network state Android reported, so an error message never says "no
// internet" while there is a network (a request can break on the way anyway).
let networkUp: boolean | null = null;
NetInfo.addEventListener((state) => {
    networkUp = state.isConnected === false ? false : state.isInternetReachable === true ? true : null;
});
setNetworkStateSource(() => networkUp);

// A session that could not be renewed asks for a sign-in in plain words.
installSessionExpiredPrompt();

// Before the first render: called later, the native splash can already be gone and
// the app shows a blank screen until it is ready.
SplashScreen.preventAutoHideAsync().catch((error) => {
    console.warn('[App] Failed to prevent auto hide of splash screen', error);
});

// Icon fonts load on first use, and an icon drawn before its font is empty: on
// the home screen the dock and card icons appeared a moment after the rest.
// Loaded as the app starts, so the splash gives way to a complete screen.
const iconFontsLoaded: Promise<void> = Promise.all([MaterialIcons.loadFont(), MaterialCommunityIcons.loadFont()])
    .then(() => undefined)
    .catch((error) => console.warn('[App] Icon fonts did not load', error));

/** How long the first screen may take to lay out under the splash before it is shown anyway. */
const FIRST_LAYOUT_WAIT_MS = 2500;

const AppBootstrap = ({ children }: { children: React.ReactNode }) => {
    const { isLoading, userId } = useAuth();
    const { status, localReady: encryptionLocalReady } = useEncryption();
    const { notes, lockedCount, isHydrated, isInitialSyncComplete } = useNotesContext();
    // The app is mounted under the splash once what the first screen needs is on
    // the device, and the splash goes when that screen has laid out (firstScreen):
    // the notes appear in one frame, not piece by piece after the splash.
    const [mounted, setMounted] = useState(false);
    const [splashHidden, setSplashHidden] = useState(false);
    const [bootTimedOut, setBootTimedOut] = useState(false);
    const [bootHardTimedOut, setBootHardTimedOut] = useState(false);
    // The theme provider draws nothing until the stored theme is known: keep the
    // splash up until then (it is read at start, see themePreferenceLoaded), so
    // the splash never gives way to an empty background.
    // The same for the icon fonts, the texts and the home screen's settings (launchPrefs).
    const [themeReady, setThemeReady] = useState(false);
    useEffect(() => {
        let active = true;
        void Promise.all([themePreferenceLoaded, iconFontsLoaded, launchPrefsLoaded, i18nReady])
            .finally(() => { if (active) setThemeReady(true); });
        return () => { active = false; };
    }, []);
    // Notes already on the device are shown at once and the first sync carries on
    // in the background; an empty device waits for it so it does not flash empty,
    // but not past the boot timeout (offline the sync only fails, slowly).
    const hasLocalNotes = notes.length > 0 || lockedCount > 0;
    // Read before the key was restored, the list is all locked; the key's arrival
    // re-reads it (useNotes), so wait for that instead of showing an empty list.
    const listAwaitsKey = notes.length === 0 && lockedCount > 0 && hasMasterKey();
    // Never held by the network for good (dead Wi-Fi): see bootGate.
    const appReady = (themeReady || bootHardTimedOut) && isBootReady({
        authLoading: isLoading,
        // The key kept on this device is enough to open the notes; the server's
        // encryption state is checked after the list is up (see localReady).
        encryptionLoading: status === 'loading' && !encryptionLocalReady,
        isHydrated,
        isInitialSyncComplete,
        hasLocalNotes,
        listAwaitsKey,
        hasUserId: !!userId,
        bootTimedOut,
        bootHardTimedOut,
    });

    useEffect(() => { if (!isLoading) startupMark('auth_loaded'); }, [isLoading]);
    useEffect(() => { startupMark(`encryption_${status}`); }, [status]);
    useEffect(() => {
        if (isHydrated) startupMark('notes_hydrated', `notes=${notes.length} locked=${lockedCount}`);
    }, [isHydrated, notes.length, lockedCount]);
    useEffect(() => { if (appReady) startupMark('boot_ready'); }, [appReady]);

    useEffect(() => {
        const soft = setTimeout(() => setBootTimedOut(true), BOOT_TIMEOUT_MS);
        const hard = setTimeout(() => setBootHardTimedOut(true), BOOT_HARD_TIMEOUT_MS);
        return () => {
            clearTimeout(soft);
            clearTimeout(hard);
        };
    }, []);

    // An offline-model download the app was closed during carries on (on Android
    // it never stopped: the system keeps it going and shows it in notifications).
    useEffect(() => {
        if (!appReady) return;
        void import('./src/services/offlineMode').then((m) => m.resumeOfflineDownload());
    }, [appReady]);

    useEffect(() => {
        if (appReady && !mounted) setMounted(true);
    }, [appReady, mounted]);

    useEffect(() => {
        if (!mounted || splashHidden) {
            return undefined;
        }
        let done = false;
        const hide = () => {
            if (done) return;
            done = true;
            void (async () => {
                try {
                    startupMark('splash_hide');
                    await SplashScreen.hideAsync();
                } catch (error) {
                    console.warn('[App] Failed to hide splash screen', error);
                } finally {
                    setSplashHidden(true);
                    // The frame with the screen goes out first; launch work waiting
                    // for it (afterFirstScreen) starts after that.
                    requestAnimationFrame(() => setTimeout(markFirstScreenReady, 0));
                }
            })();
        };
        const unsubscribe = onFirstScreenLaidOut(hide);
        // Another first screen, or one that never reports: shown anyway.
        const fallback = setTimeout(hide, FIRST_LAYOUT_WAIT_MS);
        return () => {
            unsubscribe();
            clearTimeout(fallback);
        };
    }, [mounted, splashHidden]);

    if (!mounted) {
        return null;
    }

    return <>{children}</>;
};

export default function App() {
    return (
        <GestureHandlerRootView style={{ flex: 1 }}>
            <SafeAreaProvider initialMetrics={initialWindowMetrics}>
                <AuthProvider>
                    <SubscriptionProvider>
                        <EncryptionProvider>
                            <NotesProvider>
                                <AppBootstrap>
                                    <ThemeProvider>
                                        <EncryptionGate>
                                            <RootNavigator />
                                            <RecoveryKeyPrompt />
                                        </EncryptionGate>
                                        <AppAlertHost />
                                    </ThemeProvider>
                                </AppBootstrap>
                            </NotesProvider>
                        </EncryptionProvider>
                    </SubscriptionProvider>
                </AuthProvider>
            </SafeAreaProvider>
        </GestureHandlerRootView>
    );
}
