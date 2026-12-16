import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from 'next-intl';

export function useDebounce<T>(value: T, delay: number): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedValue(value);
    }, delay);

    return () => {
      clearTimeout(handler);
    };
  }, [value, delay]);

  return debouncedValue;
}

export type LocaleSettings = {
  language?: 'ru' | 'en';
  dateFormat?: 'DD.MM.YYYY' | 'MM/DD/YYYY' | 'YYYY-MM-DD';
  timeFormat?: '24h' | '12h';
  timezone?: string;
};

export function useLocaleSettings(): LocaleSettings {
  const activeLocale = useLocale();
  const { data: settings } = useQuery<{
    locale?: LocaleSettings;
  }>({
    queryKey: ['settings'],
    queryFn: async () => {
      const res = await fetch('/api/settings');
      if (!res.ok) throw new Error('Failed to fetch settings');
      return res.json();
    },
    staleTime: 60 * 1000,
  });

  return settings?.locale || {
    language: activeLocale === 'ru' ? 'ru' as const : 'en' as const,
    dateFormat: activeLocale === 'ru' ? 'DD.MM.YYYY' as const : 'MM/DD/YYYY' as const,
    timeFormat: '24h' as const,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
