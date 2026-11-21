import { createContext, Fragment, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { en, type Messages } from './en';
import { de } from './de';
import type { Locale } from '../api/types';

// Dependency-free i18n. English is the source of truth (`Messages`); every other locale is typed
// against it, so a missing key fails `tsc`. Parameterised strings are functions: `t.keys.uses(3)`.

export type { Locale, Messages };

export const LOCALES: { value: Locale; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'de', label: 'Deutsch' },
];

const MESSAGES: Record<Locale, Messages> = { en, de };
const INTL_TAGS: Record<Locale, string> = { en: 'en-US', de: 'de-DE' };
const STORAGE_KEY = 'warrener.locale';

function isLocale(v: unknown): v is Locale {
  return v === 'en' || v === 'de';
}

function browserLocale(): Locale {
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const l of langs) {
    const base = l?.toLowerCase().split('-')[0];
    if (isLocale(base)) return base;
  }
  return 'en';
}

function storedLocale(): Locale | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return isLocale(v) ? v : null;
  } catch {
    return null;
  }
}

function remember(locale: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* storage unavailable */
  }
}

let current: Locale = storedLocale() ?? browserLocale();

/** Messages of the active locale for non-React helpers (format.ts). */
export function messages(): Messages {
  return MESSAGES[current];
}
export function intlLocale(): string {
  return INTL_TAGS[current];
}
export function getLocale(): Locale {
  return current;
}

interface I18nValue {
  locale: Locale;
  t: Messages;
  /** Changes the UI locale immediately; persisting it for the user is the caller's job. */
  setLocale: (l: Locale) => void;
}

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({ userLocale, children }: { userLocale?: Locale | null; children: ReactNode }) {
  const [chosen, setChosen] = useState<Locale | null>(null);
  const locale: Locale = chosen ?? userLocale ?? storedLocale() ?? browserLocale();

  if (current !== locale) current = locale;
  if (typeof document !== 'undefined' && document.documentElement.lang !== locale) document.documentElement.lang = locale;

  const setLocale = useCallback((l: Locale) => {
    remember(l);
    setChosen(l);
  }, []);

  const value = useMemo(() => ({ locale, t: MESSAGES[locale], setLocale }), [locale, setLocale]);
  return (
    <I18nContext.Provider value={value}>
      <Fragment key={locale}>{children}</Fragment>
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n outside I18nProvider');
  return ctx;
}

export function useT(): Messages {
  return useI18n().t;
}
