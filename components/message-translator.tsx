'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { Languages, Loader2 } from 'lucide-react';
import {
  DEFAULT_TRANSLATE_LANGUAGES,
  htmlToPlainText,
  splitTextForTranslation,
  type TranslateProvider,
  type TranslateStatusResponse,
} from '@/lib/translation';

/** Escape plain text for safe HTML rendering (newlines become line breaks). */
function escapePlainText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\n/g, '<br>');
}

const LANGUAGE_LABEL_CODES = new Set<string>(DEFAULT_TRANSLATE_LANGUAGES);

/**
 * Loads the translation feature status from the server.
 *
 * Returns:
 *   Whether translation is enabled, which provider is active, whether
 *   message text is sent to an external service, and the available languages.
 */
async function fetchTranslateStatus(): Promise<TranslateStatusResponse> {
  const res = await fetch('/api/translate');
  if (!res.ok) {
    throw new Error('Failed to load translation status');
  }
  return res.json();
}

async function translateText(
  text: string,
  targetLang: string,
  failureMessage: string,
  provider: TranslateProvider,
  sourceLang?: string
): Promise<string> {
  const chunks = splitTextForTranslation(text);
  const translatedChunks: string[] = [];

  for (const chunk of chunks) {
    const res = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: chunk, targetLang, sourceLang, provider }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || failureMessage);
    }
    const data = await res.json();
    translatedChunks.push(data.translatedText);
  }

  return translatedChunks.join(' ');
}

interface MessageTranslatorProps {
  originalText?: string;
  originalHtml?: string;
  onTranslated?: (translatedText: string, translatedHtml: string) => void;
}

export function MessageTranslator({ originalText, originalHtml, onTranslated }: MessageTranslatorProps) {
  const t = useTranslations('messageTranslator');
  const [targetLang, setTargetLang] = useState('ru');
  const [translatedText, setTranslatedText] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const statusQuery = useQuery({
    queryKey: ['translate-status'],
    queryFn: fetchTranslateStatus,
    staleTime: (query) => {
      const data = query.state.data;
      return data?.enabled && data.provider === 'libretranslate' && data.languages.length === 0
        ? 0
        : 5 * 60 * 1000;
    },
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.enabled && data.provider === 'libretranslate' && data.languages.length === 0
        ? 30_000
        : false;
    },
  });
  const status = statusQuery.data;
  const isLibreTranslate = Boolean(status?.enabled && status.provider === 'libretranslate');
  const availableLanguages: readonly string[] = status?.languages?.length
    ? status.languages
    : isLibreTranslate
      ? []
      : DEFAULT_TRANSLATE_LANGUAGES;
  const languagesUnavailable = isLibreTranslate && availableLanguages.length === 0;
  const effectiveTargetLang = availableLanguages.includes(targetLang)
    ? targetLang
    : (availableLanguages[0] ?? targetLang);

  const sourceText = useMemo(() => {
    if (originalText?.trim()) return originalText;
    return originalHtml ? htmlToPlainText(originalHtml) : '';
  }, [originalText, originalHtml]);

  const translateMutation = useMutation({
    mutationFn: () => {
      if (!status?.enabled) {
        throw new Error(t('unavailable'));
      }
      return translateText(sourceText, effectiveTargetLang, t('failed'), status.provider);
    },
    onSuccess: (translated) => {
      setTranslatedText(translated);
      setShowOriginal(false);
      onTranslated?.(translated, escapePlainText(translated));
      toast.success(t('success'));
    },
    onError: (error: Error) => {
      toast.error(error.message || t('error'));
    },
  });

  const handleTranslate = () => {
    translateMutation.mutate();
  };

  const displayedText = showOriginal ? sourceText : translatedText ?? '';

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Languages className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-medium">{t('heading')}</span>
      </div>

      {statusQuery.isPending ? null : status?.enabled ? (
        <>
          {status.external && (
            <p
              role="alert"
              className="rounded-md border border-[hsl(var(--status-warning))] bg-[hsl(var(--status-warning))]/10 px-3 py-2 text-sm"
            >
              {t('externalWarning')}
            </p>
          )}
          {languagesUnavailable ? (
            <div role="status" className="flex items-center gap-2">
              <p className="text-sm text-muted-foreground">{t('temporarilyUnavailable')}</p>
              <Button variant="outline" size="sm" onClick={() => statusQuery.refetch()}>
                {t('retry')}
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <select
                value={effectiveTargetLang}
                onChange={(e) => setTargetLang(e.target.value)}
                className="rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                {availableLanguages.map((code) => (
                  <option key={code} value={code}>
                    {LANGUAGE_LABEL_CODES.has(code) ? t(`languages.${code}`) : code}
                  </option>
                ))}
              </select>
              <Button
                onClick={handleTranslate}
                disabled={translateMutation.isPending || !sourceText.trim()}
                size="sm"
              >
                {translateMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    {t('translating')}
                  </>
                ) : (
                  <>
                    <Languages className="h-4 w-4 mr-2" />
                    {t('translate')}
                  </>
                )}
              </Button>
              {translatedText !== null && (
                <Button
                  variant="outline"
                  onClick={() => setShowOriginal(!showOriginal)}
                  size="sm"
                >
                  {showOriginal ? t('showTranslation') : t('showOriginal')}
                </Button>
              )}
            </div>
          )}
        </>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {t('unavailable')}
        </p>
      )}

      {translatedText !== null && (
        <div className="rounded-lg border bg-card p-4">
          <div className="text-sm font-medium mb-2">
            {showOriginal ? t('original') : t('translation')}
          </div>
          <div className="prose prose-sm max-w-none whitespace-pre-wrap break-words">
            {displayedText}
          </div>
        </div>
      )}
    </div>
  );
}
