import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { Platform } from 'react-native';
import * as Localization from 'expo-localization';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { applyLayoutDirection } from './direction';
import { setErrorMessageTranslator } from '../utils/errorMessage';
import { installPluralRulesIfMissing } from './pluralRules';
import { platformTexts } from './platformTexts';

// Hermes has no Intl.PluralRules: without it every plural used the `_other` form.
installPluralRulesIfMissing();

import en from './locales/en.json';

// Only English (the fallback) and the language in use are loaded at start: the
// ten translations are over a megabyte, and building all of them delayed every
// launch. Another language is loaded when it is picked (ensureLanguageLoaded).
const loaders: Record<string, () => Record<string, unknown>> = {
  en: () => en,
  ru: () => require('./locales/ru.json'),
  es: () => require('./locales/es.json'),
  fr: () => require('./locales/fr.json'),
  de: () => require('./locales/de.json'),
  zh: () => require('./locales/zh.json'),
  ja: () => require('./locales/ja.json'),
  pt: () => require('./locales/pt.json'),
  ar: () => require('./locales/ar.json'),
  hi: () => require('./locales/hi.json'),
};

export const isSupportedLanguage = (lng: string | null | undefined): lng is string =>
  !!lng && Object.prototype.hasOwnProperty.call(loaders, lng);

/** Makes a supported language's texts available; false for a language the app has no texts for. */
export const ensureLanguageLoaded = (lng: string | null | undefined): boolean => {
  if (!isSupportedLanguage(lng)) return false;
  if (!i18n.isInitialized || i18n.hasResourceBundle(lng, 'translation')) return true;
  i18n.addResourceBundle(lng, 'translation', platformTexts(loaders[lng](), Platform.OS), true, true);
  return true;
};

/** Switches the app's language, loading its texts first. */
export const changeAppLanguage = async (lng: string): Promise<void> => {
  ensureLanguageLoaded(lng);
  await i18n.changeLanguage(lng);
};

const LANGUAGE_KEY = 'user_language';

const initI18n = async () => {
  let savedLanguage = await AsyncStorage.getItem(LANGUAGE_KEY);
  
  if (!savedLanguage) {
    // Detect system language
    const locales = Localization.getLocales();
    const systemLanguage = locales[0]?.languageCode;
    
    // Check if we support this language
    if (isSupportedLanguage(systemLanguage)) {
      savedLanguage = systemLanguage;
    } else {
      savedLanguage = 'en';
    }
  }

  if (!isSupportedLanguage(savedLanguage)) savedLanguage = 'en';
  const resources: Record<string, { translation: Record<string, unknown> }> = {
    en: { translation: platformTexts(en, Platform.OS) },
    [savedLanguage]: { translation: platformTexts(loaders[savedLanguage](), Platform.OS) },
  };

  await i18n
    .use(initReactI18next)
    .init({
      resources,
      lng: savedLanguage,
      fallbackLng: 'en',
      interpolation: {
        escapeValue: false,
      },
    });
  setErrorMessageTranslator((key, fallback) => i18n.t(key, { defaultValue: fallback }));
  void applyLayoutDirection(savedLanguage);
};

/** Settles once the texts of the language in use are loaded (or failed to). */
export const i18nReady: Promise<void> = initI18n().catch((error) => {
  console.warn('[i18n] init failed', error);
});

export default i18n;
