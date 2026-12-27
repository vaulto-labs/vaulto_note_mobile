/**
 * What must run before anything else at launch, in this order: the launch clock,
 * the native gesture/animation setup, and the device reads the first screen waits
 * for (texts, theme, home-screen settings), started before the app is loaded.
 *
 * Bare imports only, and App.tsx imports this file bare, on its own. With inline
 * requires (metro.config.js) a module loads at its first use. A bare import stays
 * eager, but only if the same file has no named import of that module: Metro folds
 * the two into one, and that one is inlined. App.tsx had both, so the clock, i18n,
 * the theme and the settings were loaded by the first effects of the mounted app.
 */
import './utils/startupTrace';
import 'react-native-gesture-handler';
import 'react-native-reanimated';
import './i18n';
import './theme/ThemeContext';
import './utils/launchPrefs';
import './utils/screenReader';
