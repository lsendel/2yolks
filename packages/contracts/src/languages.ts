/**
 * Single registry of the languages the site serves. Every "is this a
 * language we support, else English" check goes through here, so adding a
 * language is one change instead of a hunt through scattered literals.
 * Registering a language here does not publish any content: pages still
 * appear only for locale rows that are actually published.
 */
export const SUPPORTED_LANGS = ['en', 'es', 'fr'] as const;
export type SupportedLang = (typeof SUPPORTED_LANGS)[number];
export const DEFAULT_LANG: SupportedLang = 'en';

export function isSupportedLang(v: unknown): v is SupportedLang {
  return typeof v === 'string' && (SUPPORTED_LANGS as readonly string[]).includes(v);
}

/** The language when supported, otherwise English. */
export function normalizeLang(v: unknown): SupportedLang {
  return isSupportedLang(v) ? v : DEFAULT_LANG;
}

/** Each language's own name. Typed as a full Record so adding a language to
 * SUPPORTED_LANGS fails typecheck until its label is added here. */
export const LANG_LABELS: Record<SupportedLang, string> = { en: 'English', es: 'Español', fr: 'Français' };
