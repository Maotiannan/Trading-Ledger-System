'use client';

import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { NextIntlClientProvider, useLocale } from 'next-intl';
import { APP_TIME_ZONE } from '@/lib/app-time';
import type { SupportedLocale } from '@/lib/i18n';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

const messages = { en, zh };
const LocaleSwitchContext = createContext<(nextLocale: SupportedLocale) => void>(() => {});

export function LocaleProvider({ initialLocale, children }: { initialLocale: SupportedLocale; children: ReactNode }) {
  const [locale, setLocale] = useState(initialLocale);
  const switchLocale = useCallback((nextLocale: SupportedLocale) => {
    document.cookie = `NEXT_LOCALE=${nextLocale}; Path=/; Max-Age=31536000; SameSite=Lax`;
    document.documentElement.lang = nextLocale;
    setLocale(nextLocale);
  }, []);

  return (
    <LocaleSwitchContext.Provider value={switchLocale}>
      <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone={APP_TIME_ZONE}>
        {children}
      </NextIntlClientProvider>
    </LocaleSwitchContext.Provider>
  );
}

export function useLocaleSwitch() {
  return { locale: useLocale(), switchLocale: useContext(LocaleSwitchContext) };
}
