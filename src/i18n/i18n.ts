/**
 * i18n - Internationalization service for Claudian
 *
 * Provides translation functionality for all UI strings.
 * Supports 10 locales with English as the default fallback.
 */

import type * as en from './locales/en.json';
import type { Locale, TranslationKey } from './types';

type TranslationDictionary = typeof en;

const AVAILABLE_LOCALES: readonly Locale[] = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
  'ru',
  'pt',
];

/** Dictionaries decode on first use, so a complete non-English locale never decodes English. */
const translations: Partial<Record<Locale, TranslationDictionary>> = {};

function loadTranslation(locale: Locale): TranslationDictionary | undefined {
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
    default:
      return undefined;
  }
}

const DEFAULT_LOCALE: Locale = 'en';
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

/**
 * Set the current locale
 * @returns true if locale was set successfully, false if locale is invalid
 */
export function setLocale(locale: Locale): boolean {
  if (!AVAILABLE_LOCALES.includes(locale)) {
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
  return [...AVAILABLE_LOCALES];
}

/**
 * Get display name for a locale
 */
export function getLocaleDisplayName(locale: Locale): string {
  const names: Record<Locale, string> = {
    'en': 'English',
    'zh-CN': '简体中文',
    'zh-TW': '繁體中文',
    'ja': '日本語',
    'ko': '한국어',
    'de': 'Deutsch',
    'fr': 'Français',
    'es': 'Español',
    'ru': 'Русский',
    'pt': 'Português',
  };
  return (Object.hasOwn(names, locale) ? names[locale] : undefined) || locale;
}
