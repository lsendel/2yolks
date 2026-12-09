import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGS, LANG_LABELS, isSupportedLang, normalizeLang } from './languages';
import { TRANSLATION_LANGS } from './translation';
import { ACCOUNT_LANGS } from './accountStrings';

describe('language registry', () => {
  it('serves exactly en, es, fr today (behavior-neutral refactor)', () => {
    expect([...SUPPORTED_LANGS]).toEqual(['en', 'es', 'fr']);
  });
  it('shares one list with translation and account languages', () => {
    expect([...TRANSLATION_LANGS]).toEqual([...SUPPORTED_LANGS]);
    expect([...ACCOUNT_LANGS]).toEqual([...SUPPORTED_LANGS]);
  });
  it('falls back to English for anything else, like the old inline checks', () => {
    for (const v of ['en', 'es', 'fr']) expect(normalizeLang(v)).toBe(v);
    for (const v of ['it', 'pt', 'EN', '', undefined, null, 5, 'es-US']) expect(normalizeLang(v)).toBe('en');
    expect(isSupportedLang('fr')).toBe(true);
    expect(isSupportedLang('de')).toBe(false);
  });
  it('has a display label for every supported language', () => {
    for (const l of SUPPORTED_LANGS) expect(LANG_LABELS[l]).toBeTruthy();
    expect(LANG_LABELS).toEqual({ en: 'English', es: 'Español', fr: 'Français' });
  });
});
