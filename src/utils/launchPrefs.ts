import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Small settings the home screen draws with (which button is the big one, a pen
 * seen), read in one storage call as the app starts, so the first frame after the
 * splash already has them. Read on mount instead, they arrived a moment after the screen and the
 * dock changed under the user's eyes.
 */
// 'false': the person made the pencil the big button ('true': put the microphone back).
export const DOCK_PREF_KEY = 'vaulto_dock_preference';
// Same key as drawing/drawingPrefs (a pen has touched a drawing here).
export const STYLUS_SEEN_KEY = 'vaulto_drawing_stylus_seen_v1';

const KEYS = [DOCK_PREF_KEY, STYLUS_SEEN_KEY];

const values = new Map<string, string | null>();

export const launchPrefsLoaded: Promise<void> = AsyncStorage.multiGet(KEYS)
    .then((pairs) => {
        pairs.forEach(([key, value]) => {
            // A write made meanwhile is newer than what was read.
            if (!values.has(key)) values.set(key, value);
        });
    })
    .catch(() => undefined);

/** The value read at start (null: not set), or undefined if not read yet. */
export const peekLaunchPref = (key: string): string | null | undefined => values.get(key);

/** Keeps the start-up copy in step with a write made by the app. */
export const rememberLaunchPref = (key: string, value: string | null): void => {
    values.set(key, value);
};
