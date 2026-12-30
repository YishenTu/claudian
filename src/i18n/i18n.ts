import { DEFAULT_LOCALE, getLocaleInfo, SUPPORTED_LOCALES } from './constants';
import type * as en from './locales/en.json';
import type { Locale, TranslationKey } from './types';

type TranslationDictionary = typeof en;

/** Dictionaries decode on first use, so a complete non-English locale never decodes English. */
const translations: Partial<Record<Locale, TranslationDictionary>> = {};

function loadTranslation(locale: Locale): TranslationDictionary {
  switch (locale) {
    case 'en':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/en.json') as TranslationDictionary;
    case 'zh-CN':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/zh-CN.json') as TranslationDictionary;
    case 'zh-TW':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/zh-TW.json') as TranslationDictionary;
    case 'ja':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/ja.json') as TranslationDictionary;
    case 'ko':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/ko.json') as TranslationDictionary;
    case 'de':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/de.json') as TranslationDictionary;
    case 'fr':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/fr.json') as TranslationDictionary;
    case 'es':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/es.json') as TranslationDictionary;
    case 'ru':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/ru.json') as TranslationDictionary;
    case 'pt':
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep bundled locale initialization lazy.
      return require('./locales/pt.json') as TranslationDictionary;
  }
}

let currentLocale: Locale = DEFAULT_LOCALE;
let pluralRules: Intl.PluralRules | undefined;

/** Forms needed for positive integer counts in the supported locales. */
export function countForm(count: number): 'one' | 'few' | 'other' {
  const form = (pluralRules ??= new Intl.PluralRules(currentLocale)).select(count);
  return form === 'one' || form === 'few' ? form : 'other';
}

/**
 * Get a translation by key with optional parameters
 */
export function t(key: TranslationKey, params?: Record<string, string | number>): string {
  let value = lookupTranslation(getTranslation(currentLocale), key);
  if (value === undefined && currentLocale !== DEFAULT_LOCALE) value = lookupTranslation(getTranslation(DEFAULT_LOCALE), key);
  if (typeof value !== 'string') return key;
  if (!params) return value;
  return value.replace(/\{(\w+)\}/g, (match: string, param: string): string => {
    const replacement = params[param];
    return replacement !== undefined ? `${replacement}` : match;
  });
}

function getTranslation(locale: Locale): TranslationDictionary | undefined {
  return translations[locale] ??= loadTranslation(locale);
}

/** Undefined means a missing path; null means a present non-string entry. */
function lookupTranslation(dictionary: TranslationDictionary | undefined, key: TranslationKey): string | null | undefined {
  let value: unknown = dictionary;
  for (const segment of key.split('.')) {
    if (!value || typeof value !== 'object' || !(segment in value)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return typeof value === 'string' ? value : null;
}

let systemLocale: string | undefined;

/**
 * The locale for dates, numbers and lists next to translated text. A system that already uses the UI
 * language keeps its own regional format, such as en-GB, instead of the UI language's default region.
 */
export function getLocale(): string {
  systemLocale ??= new Intl.DateTimeFormat().resolvedOptions().locale;
  return writtenLanguage(systemLocale) === writtenLanguage(currentLocale) ? systemLocale : currentLocale;
}

/** Language and script, so Simplified and Traditional Chinese stay apart. */
function writtenLanguage(tag: string): string {
  const { language, script } = new Intl.Locale(tag).maximize();
  return `${language}-${script}`;
}

/**
 * Set the current locale
 * @returns true if locale was set successfully, false if locale is invalid
 */
export function setLocale(locale: Locale): boolean {
  if (!getLocaleInfo(locale)) {
    return false;
  }
  if (!getTranslation(locale)) {
    return false;
  }
  if (currentLocale !== locale) pluralRules = undefined;
  currentLocale = locale;
  return true;
}

/**
 * Get all available locales
 */
export function getAvailableLocales(): Locale[] {
  return SUPPORTED_LOCALES.map(locale => locale.code);
}

/**
 * Get display name for a locale
 */
export function getLocaleDisplayName(locale: Locale): string {
  return getLocaleInfo(locale)?.displayName ?? locale;
}
