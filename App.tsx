import 'react-native-gesture-handler';
import 'react-native-reanimated';
import './src/i18n';
import React, { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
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

/** Longest the splash waits for the first screen to lay out once the app is ready. */
const SPLASH_LAYOUT_WAIT_MS = 3000;

const AppBootstrap = ({ children }: { children: React.ReactNode }) => {
    const { isLoading, userId } = useAuth();
    const { status } = useEncryption();
    const { notes, lockedCount, isHydrated, isInitialSyncComplete } = useNotesContext();
    const [splashHidden, setSplashHidden] = useState(false);
    const [bootTimedOut, setBootTimedOut] = useState(false);
    const [bootHardTimedOut, setBootHardTimedOut] = useState(false);
    // The theme provider draws nothing until the stored theme is known: keep the
    // splash up until then (it is read at start, see themePreferenceLoaded), so
    // the splash never gives way to an empty background.
    const [themeReady, setThemeReady] = useState(false);
    useEffect(() => {
        let active = true;
        void themePreferenceLoaded.finally(() => { if (active) setThemeReady(true); });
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
        encryptionLoading: status === 'loading',
        isHydrated,
        isInitialSyncComplete,
        hasLocalNotes,
        listAwaitsKey,
        hasUserId: !!userId,
        bootTimedOut,
        bootHardTimedOut,
    });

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

    // The app is drawn behind the splash and the splash goes once the first
    // screen has laid out. Drawn only after the splash had gone, the notes
    // took seconds to mount on a slow device (8-15 s on the test board) and an
    // empty background showed in between (APK check 2026-12-20).
    const [contentLaidOut, setContentLaidOut] = useState(false);
    const hideRequestedRef = useRef(false);
    useEffect(() => {
        if (!appReady || splashHidden || hideRequestedRef.current) return;
        // The first layout normally ends the wait; never keep the splash for
        // good if it does not come.
        if (!contentLaidOut && !bootHardTimedOut) {
            const fallback = setTimeout(() => setContentLaidOut(true), SPLASH_LAYOUT_WAIT_MS);
            return () => clearTimeout(fallback);
        }
        hideRequestedRef.current = true;
        void (async () => {
            try {
                await SplashScreen.hideAsync();
            } catch (error) {
                console.warn('[App] Failed to hide splash screen', error);
            } finally {
                setSplashHidden(true);
            }
        })();
        return undefined;
    }, [appReady, splashHidden, contentLaidOut, bootHardTimedOut]);

    if (!appReady && !splashHidden) {
        return null;
    }

    return (
        <View style={{ flex: 1 }} onLayout={() => setContentLaidOut(true)}>
            {children}
        </View>
    );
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
