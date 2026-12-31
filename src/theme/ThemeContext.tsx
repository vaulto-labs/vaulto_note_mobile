import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Appearance, NativeModules, Platform, Settings, useColorScheme, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StatusBar } from 'expo-status-bar';
import { ColorScheme, colors, getColorScheme, setColorScheme } from './colors';
import { appearanceSchemeFor, isThemePreference, resolveScheme, ThemePreference } from './themePreference';

export type { ThemePreference } from './themePreference';

const THEME_PREFERENCE_KEY = 'vaulto_theme_preference';
/** Longest the theme provider draws nothing while the stored choice is read. */
const THEME_READ_FALLBACK_MS = 800;

/**
 * The stored choice, read as soon as this module loads (at app start, before
 * the launch work queues up its own storage reads). Read only when the theme
 * provider mounted, after the splash screen, it waited behind that work: on a
 * slow or dead network the app showed an empty background for 8–15 s between
 * the splash and the notes (APK check 2026-12-20).
 */
let loadedPreference: ThemePreference | null = null;
export const themePreferenceLoaded: Promise<ThemePreference> = AsyncStorage.getItem(THEME_PREFERENCE_KEY)
    .then((value): ThemePreference => (isThemePreference(value) ? value : 'system'))
    .catch((): ThemePreference => 'system')
    .then((preference) => {
        loadedPreference = preference;
        return preference;
    });

/**
 * Hands the choice to native code. The splash screen and window background
 * are drawn before any JS runs, so they can only follow the app theme on the
 * next cold start if native code can read it (Android: SharedPreferences and
 * UiModeManager, see ThemePreferenceModule; iOS: NSUserDefaults, read in
 * SceneDelegate). It also switches native UI (dialogs, pickers) right away.
 */
const syncNativeTheme = (preference: ThemePreference) => {
    try {
        if (Platform.OS === 'android') {
            NativeModules.ThemePreference?.setPreference(preference);
        } else if (Platform.OS === 'ios') {
            Settings.set({ [THEME_PREFERENCE_KEY]: preference });
            Appearance.setColorScheme(appearanceSchemeFor(preference));
        }
    } catch {
        // Only the splash colour depends on it; the app itself still themes.
    }
};

type ThemeContextValue = {
    scheme: ColorScheme;
    preference: ThemePreference;
    setPreference: (preference: ThemePreference) => void;
};

const ThemeContext = createContext<ThemeContextValue>({
    scheme: 'light',
    preference: 'system',
    setPreference: () => undefined,
});

export const useTheme = () => useContext(ThemeContext);

/**
 * Mounts its children anew when the scheme changes, so every memoized component
 * and cached style in them picks the new colors up. Not for anything being
 * worked in: the note screen follows the theme by itself, or a sunset in the
 * middle of a word closed the keyboard and lost what was typed next.
 */
export const ThemeRemount = ({ children }: { children: React.ReactNode }) => (
    <React.Fragment key={useTheme().scheme}>{children}</React.Fragment>
);

/**
 * Resolves the theme from the user's choice and the system setting and switches
 * the palette before its children render. Each screen but the note's is mounted
 * anew for the new colors (ThemeRemount, see AppNavigator).
 */
export const ThemeProvider = ({ children }: { children: React.ReactNode }) => {
    const systemScheme = useColorScheme();
    const [preference, setPreferenceState] = useState<ThemePreference | null>(loadedPreference);
    // A choice made here wins over the stored one arriving late.
    const choseRef = useRef(false);

    useEffect(() => {
        let active = true;
        void themePreferenceLoaded.then((stored) => {
            if (!active) return;
            if (choseRef.current) return;
            setPreferenceState(stored);
            // Also on every start, so a choice made before native code
            // stored it reaches the splash from the next launch on.
            syncNativeTheme(stored);
        });
        // Storage still busy after the splash: draw with the system theme
        // rather than nothing; the stored choice switches it when it comes.
        const fallback = setTimeout(() => {
            if (active) setPreferenceState((current) => current ?? 'system');
        }, THEME_READ_FALLBACK_MS);
        return () => {
            active = false;
            clearTimeout(fallback);
        };
    }, []);

    const setPreference = useCallback((next: ThemePreference) => {
        choseRef.current = true;
        setPreferenceState(next);
        AsyncStorage.setItem(THEME_PREFERENCE_KEY, next).catch(() => undefined);
        syncNativeTheme(next);
    }, []);

    const effectivePreference = preference ?? 'system';
    const scheme: ColorScheme = resolveScheme(effectivePreference, systemScheme);

    // Must happen during render, before children read `colors`.
    if (getColorScheme() !== scheme) {
        setColorScheme(scheme);
    }

    const value = useMemo(
        () => ({ scheme, preference: effectivePreference, setPreference }),
        [scheme, effectivePreference, setPreference],
    );

    // Hold rendering until the stored choice is known (the splash screen is
    // still up), so a dark-theme user never sees a light first frame.
    if (preference === null) {
        return null;
    }

    return (
        <ThemeContext.Provider value={value}>
            <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
            <View style={{ flex: 1, backgroundColor: colors.background }}>
                {children}
            </View>
        </ThemeContext.Provider>
    );
};
