/**
 * i18n Constants and Utilities
 *
 * Centralized constants for language management and UI display
 */

import type { Locale } from './types';

/**
 * Supported locales with metadata
 */
export interface LocaleInfo {
  code: Locale;
  englishName: string;    // English name
}

/**
 * All supported locales with display information
 */
export const SUPPORTED_LOCALES: LocaleInfo[] = [
  { code: 'en', englishName: 'English' },
  { code: 'zh-CN', englishName: 'Simplified Chinese' },
  { code: 'zh-TW', englishName: 'Traditional Chinese' },
  { code: 'ja', englishName: 'Japanese' },
  { code: 'ko', englishName: 'Korean' },
  { code: 'de', englishName: 'German' },
  { code: 'fr', englishName: 'French' },
  { code: 'es', englishName: 'Spanish' },
  { code: 'ru', englishName: 'Russian' },
  { code: 'pt', englishName: 'Portuguese' },
];

/**
 * Default locale
 */
export const DEFAULT_LOCALE: Locale = 'en';

/**
 * Get locale info by code
 */
export function getLocaleInfo(code: string): LocaleInfo | undefined {
  return SUPPORTED_LOCALES.find(locale => locale.code === code);
}
