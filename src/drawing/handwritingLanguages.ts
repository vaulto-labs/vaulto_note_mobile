// The languages handwriting can be read in. Tags are the ones ML Kit Digital
// Ink publishes for its text recognizer; a tag that is not on that list has no model:
// https://developers.google.com/ml-kit/vision/digital-ink-recognition/base-models

export type HandwritingLanguage = {
    /** ML Kit model tag, also the picker's key. */
    key: string;
    /** English name: only for search. */
    label: string;
    /** The language's own name, as shown. */
    native: string;
};

/** The app's own languages first, then the others by their English name. */
export const HANDWRITING_LANGUAGES: HandwritingLanguage[] = [
    { key: 'en-US', label: 'English', native: 'English' },
    { key: 'ru', label: 'Russian', native: 'Русский' },
    { key: 'de-DE', label: 'German', native: 'Deutsch' },
    { key: 'es-ES', label: 'Spanish', native: 'Español' },
    { key: 'fr-FR', label: 'French', native: 'Français' },
    { key: 'pt-BR', label: 'Portuguese (Brazil)', native: 'Português (Brasil)' },
    { key: 'ja', label: 'Japanese', native: '日本語' },
    { key: 'zh-Hani-CN', label: 'Chinese (Simplified)', native: '中文（简体）' },
    { key: 'hi', label: 'Hindi', native: 'हिन्दी' },
    { key: 'ar', label: 'Arabic', native: 'العربية' },
    { key: 'af', label: 'Afrikaans', native: 'Afrikaans' },
    { key: 'sq', label: 'Albanian', native: 'Shqip' },
    { key: 'am', label: 'Amharic', native: 'አማርኛ' },
    { key: 'hy', label: 'Armenian', native: 'Հայերեն' },
    { key: 'as', label: 'Assamese', native: 'অসমীয়া' },
    { key: 'az-Latn-AZ', label: 'Azerbaijani', native: 'Azərbaycan' },
    { key: 'eu', label: 'Basque', native: 'Euskara' },
    { key: 'be', label: 'Belarusian', native: 'Беларуская' },
    { key: 'bn', label: 'Bengali', native: 'বাংলা' },
    { key: 'bs', label: 'Bosnian', native: 'Bosanski' },
    { key: 'bg', label: 'Bulgarian', native: 'Български' },
    { key: 'my', label: 'Burmese', native: 'မြန်မာ' },
    { key: 'ca', label: 'Catalan', native: 'Català' },
    { key: 'zh-Hani-HK', label: 'Chinese (Hong Kong)', native: '中文（香港）' },
    { key: 'zh-Hani-TW', label: 'Chinese (Traditional, Taiwan)', native: '中文（繁體，台灣）' },
    { key: 'hr', label: 'Croatian', native: 'Hrvatski' },
    { key: 'cs', label: 'Czech', native: 'Čeština' },
    { key: 'da', label: 'Danish', native: 'Dansk' },
    { key: 'nl-NL', label: 'Dutch', native: 'Nederlands' },
    { key: 'eo', label: 'Esperanto', native: 'Esperanto' },
    { key: 'et', label: 'Estonian', native: 'Eesti' },
    { key: 'fo-FO', label: 'Faroese', native: 'Føroyskt' },
    { key: 'fil-Latn', label: 'Filipino', native: 'Filipino' },
    { key: 'fi', label: 'Finnish', native: 'Suomi' },
    { key: 'gl', label: 'Galician', native: 'Galego' },
    { key: 'ka', label: 'Georgian', native: 'ქართული' },
    { key: 'el', label: 'Greek', native: 'Ελληνικά' },
    { key: 'gu', label: 'Gujarati', native: 'ગુજરાતી' },
    { key: 'ht', label: 'Haitian Creole', native: 'Kreyòl ayisyen' },
    { key: 'he', label: 'Hebrew', native: 'עברית' },
    { key: 'hu', label: 'Hungarian', native: 'Magyar' },
    { key: 'is', label: 'Icelandic', native: 'Íslenska' },
    { key: 'id', label: 'Indonesian', native: 'Bahasa Indonesia' },
    { key: 'ga', label: 'Irish', native: 'Gaeilge' },
    { key: 'it', label: 'Italian', native: 'Italiano' },
    { key: 'jv-Latn', label: 'Javanese', native: 'Basa Jawa' },
    { key: 'kn', label: 'Kannada', native: 'ಕನ್ನಡ' },
    { key: 'kk', label: 'Kazakh', native: 'Қазақша' },
    { key: 'km', label: 'Khmer', native: 'ខ្មែរ' },
    { key: 'ko', label: 'Korean', native: '한국어' },
    { key: 'ky-Cyrl', label: 'Kyrgyz', native: 'Кыргызча' },
    { key: 'lo', label: 'Lao', native: 'ລາວ' },
    { key: 'la', label: 'Latin', native: 'Latina' },
    { key: 'lv', label: 'Latvian', native: 'Latviešu' },
    { key: 'lt', label: 'Lithuanian', native: 'Lietuvių' },
    { key: 'lb', label: 'Luxembourgish', native: 'Lëtzebuergesch' },
    { key: 'mk', label: 'Macedonian', native: 'Македонски' },
    { key: 'ms', label: 'Malay', native: 'Bahasa Melayu' },
    { key: 'ml', label: 'Malayalam', native: 'മലയാളം' },
    { key: 'mt', label: 'Maltese', native: 'Malti' },
    { key: 'mr', label: 'Marathi', native: 'मराठी' },
    { key: 'mn-Cyrl', label: 'Mongolian', native: 'Монгол' },
    { key: 'ne', label: 'Nepali', native: 'नेपाली' },
    { key: 'no', label: 'Norwegian', native: 'Norsk' },
    { key: 'nn-NO', label: 'Norwegian Nynorsk', native: 'Norsk nynorsk' },
    { key: 'or', label: 'Odia', native: 'ଓଡ଼ିଆ' },
    { key: 'fa', label: 'Persian', native: 'فارسی' },
    { key: 'pl', label: 'Polish', native: 'Polski' },
    { key: 'pt-PT', label: 'Portuguese (Portugal)', native: 'Português (Portugal)' },
    { key: 'pa', label: 'Punjabi', native: 'ਪੰਜਾਬੀ' },
    { key: 'ro-RO', label: 'Romanian', native: 'Română' },
    { key: 'sr-Cyrl', label: 'Serbian (Cyrillic)', native: 'Српски (ћирилица)' },
    { key: 'sr-Latn-RS', label: 'Serbian (Latin)', native: 'Srpski (latinica)' },
    { key: 'si', label: 'Sinhala', native: 'සිංහල' },
    { key: 'sk', label: 'Slovak', native: 'Slovenčina' },
    { key: 'sl', label: 'Slovenian', native: 'Slovenščina' },
    { key: 'so', label: 'Somali', native: 'Soomaali' },
    { key: 'sw', label: 'Swahili', native: 'Kiswahili' },
    { key: 'sv-SE', label: 'Swedish', native: 'Svenska' },
    { key: 'tg-Cyrl', label: 'Tajik', native: 'Тоҷикӣ' },
    { key: 'ta', label: 'Tamil', native: 'தமிழ்' },
    { key: 'te', label: 'Telugu', native: 'తెలుగు' },
    { key: 'th', label: 'Thai', native: 'ไทย' },
    { key: 'bo-Tibt', label: 'Tibetan', native: 'བོད་སྐད' },
    { key: 'tr-TR', label: 'Turkish', native: 'Türkçe' },
    { key: 'tk-Latn', label: 'Turkmen', native: 'Türkmen' },
    { key: 'uk', label: 'Ukrainian', native: 'Українська' },
    { key: 'ur', label: 'Urdu', native: 'اردو' },
    { key: 'uz-Latn', label: 'Uzbek', native: 'Oʻzbek' },
    { key: 'vi', label: 'Vietnamese', native: 'Tiếng Việt' },
    { key: 'cy', label: 'Welsh', native: 'Cymraeg' },
    { key: 'zu', label: 'Zulu', native: 'isiZulu' },
];

/** Models for the app's own languages. */
const APP_LANGUAGE_TAGS: Record<string, string> = {
    en: 'en-US', ru: 'ru', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', pt: 'pt-BR',
    ja: 'ja', zh: 'zh-Hani-CN', hi: 'hi', ar: 'ar',
};

/** The picker's entry for "whatever language the app is in" (the default). */
export const SAME_AS_APP = 'app';

/** A stored or picked value, or "same as the app" when it is not a language on the list. */
export const validHandwritingChoice = (value: string | null | undefined): string =>
    (value && HANDWRITING_LANGUAGES.some((language) => language.key === value) ? value : SAME_AS_APP);

/** The model tag to read writing with. */
export const handwritingTagFor = (choice: string, appLanguage: string | undefined): string =>
    (choice === SAME_AS_APP ? APP_LANGUAGE_TAGS[(appLanguage || 'en').split('-')[0]] || 'en-US' : choice);

/** The language's own name for a model tag. */
export const handwritingLanguageName = (tag: string): string =>
    HANDWRITING_LANGUAGES.find((language) => language.key === tag)?.native ?? tag;
