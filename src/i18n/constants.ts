/** In picker order. Prompts use English names while settings show each language's own name. */
export const SUPPORTED_LOCALES = [
  { code: 'en', englishName: 'English', displayName: 'English' },
  { code: 'zh-CN', englishName: 'Simplified Chinese', displayName: '简体中文' },
  { code: 'zh-TW', englishName: 'Traditional Chinese', displayName: '繁體中文' },
  { code: 'ja', englishName: 'Japanese', displayName: '日本語' },
  { code: 'ko', englishName: 'Korean', displayName: '한국어' },
  { code: 'de', englishName: 'German', displayName: 'Deutsch' },
  { code: 'fr', englishName: 'French', displayName: 'Français' },
  { code: 'es', englishName: 'Spanish', displayName: 'Español' },
  { code: 'ru', englishName: 'Russian', displayName: 'Русский' },
  { code: 'pt', englishName: 'Portuguese', displayName: 'Português' },
] as const;

export type LocaleInfo = (typeof SUPPORTED_LOCALES)[number];
export type Locale = LocaleInfo['code'];

export const DEFAULT_LOCALE: Locale = 'en';

export function getLocaleInfo(code: string): LocaleInfo | undefined {
  return SUPPORTED_LOCALES.find(locale => locale.code === code);
}
