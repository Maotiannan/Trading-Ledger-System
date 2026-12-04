import { getRequestConfig } from 'next-intl/server';
import { cookies } from 'next/headers';
import { APP_TIME_ZONE } from '@/lib/app-time';
import { defaultLocale, getLocaleMessages, isSupportedLocale } from '@/lib/i18n';

export default getRequestConfig(async ({ requestLocale }) => {
  const resolvedLocale = (await requestLocale) ?? (await cookies()).get('NEXT_LOCALE')?.value;
  const locale = isSupportedLocale(resolvedLocale) ? resolvedLocale : defaultLocale;
  return {
    locale,
    messages: await getLocaleMessages(locale),
    timeZone: APP_TIME_ZONE,
  };
});
