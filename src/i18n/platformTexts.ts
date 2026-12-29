type Texts = Record<string, unknown>;

const isTexts = (value: unknown): value is Texts =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const merged = (base: Texts, over: Texts): Texts => {
  const result: Texts = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = result[key];
    result[key] = isTexts(value) && isTexts(current) ? merged(current, value) : value;
  }
  return result;
};

/**
 * A language's texts for this platform: on iOS the "ios" section of the locale
 * file replaces the texts of the same keys ("Cloud AI" is called "Vaulto AI"
 * there). iOS uses Vaulto's own models only, so its texts name no other company.
 */
export const platformTexts = (texts: Texts, platform: string): Texts => (
  platform === 'ios' && isTexts(texts.ios) ? merged(texts, texts.ios) : texts
);
