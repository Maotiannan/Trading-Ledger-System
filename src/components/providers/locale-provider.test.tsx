import { act, fireEvent, render, screen } from '@testing-library/react';
import { useTimeZone, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { APP_TIME_ZONE } from '@/lib/app-time';
import { LocaleProvider, useLocaleSwitch } from './locale-provider';

// Jest runs in CommonJS; the sidebar E2E exercises the real next-intl adapter.
jest.mock('next-intl', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  type IntlProps = { locale: string; timeZone: string; messages: Record<string, Record<string, string>> };
  const IntlContext = React.createContext({} as IntlProps);
  return {
    NextIntlClientProvider: ({ children, ...value }: IntlProps & { children: ReactNode }) => (
      <IntlContext.Provider value={value}>{children}</IntlContext.Provider>
    ),
    useLocale: () => React.useContext(IntlContext).locale,
    useTimeZone: () => React.useContext(IntlContext).timeZone,
    useTranslations: (namespace: string) => {
      const { messages } = React.useContext(IntlContext);
      return (key: string) => messages[namespace][key];
    },
  };
});

function LanguageControls() {
  const t = useTranslations('sidebar');
  const { locale, switchLocale } = useLocaleSwitch();
  return (
    <>
      <h1 lang={locale}>{t('dashboard')}</h1>
      <span>{useTimeZone()}</span>
      <button onClick={() => switchLocale('zh')}>zh</button>
      <button onClick={() => switchLocale('en')}>en</button>
    </>
  );
}

describe('LocaleProvider', () => {
  const originalLang = document.documentElement.lang;

  afterEach(() => {
    document.cookie = 'NEXT_LOCALE=; Path=/; Max-Age=0';
    document.documentElement.lang = originalLang;
  });

  it('keeps the dictionary, document, and cookie consistent during rapid switches', () => {
    render(<LocaleProvider initialLocale="zh"><LanguageControls /></LocaleProvider>);
    expect(screen.getByRole('heading', { name: '仪表盘' })).toHaveAttribute('lang', 'zh');
    expect(screen.getByText(APP_TIME_ZONE)).toBeInTheDocument();

    const en = screen.getByRole('button', { name: 'en' });
    const zh = screen.getByRole('button', { name: 'zh' });
    act(() => {
      fireEvent.click(en);
      fireEvent.click(zh);
      expect(document.documentElement.lang).toBe('zh');
      expect(document.cookie).toContain('NEXT_LOCALE=zh');
      fireEvent.click(en);
    });

    expect(screen.getByRole('heading', { name: 'Dashboard' })).toHaveAttribute('lang', 'en');
    expect(document.documentElement.lang).toBe('en');
    expect(document.cookie).toContain('NEXT_LOCALE=en');
  });
});
