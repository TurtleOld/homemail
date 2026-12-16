'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useMutation } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { Languages, Loader2 } from 'lucide-react';
import { htmlToPlainText, splitTextForTranslation } from '@/lib/translation';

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

const LANGUAGE_CODES = ['ru', 'en', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh', 'ar'] as const;

async function translateText(
  text: string,
  targetLang: string,
  failureMessage: string,
  sourceLang?: string
): Promise<string> {
  const chunks = splitTextForTranslation(text);
  const translatedChunks: string[] = [];

  for (const chunk of chunks) {
    const res = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: chunk, targetLang, sourceLang }),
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

  const sourceText = useMemo(() => {
    if (originalText?.trim()) return originalText;
    return originalHtml ? htmlToPlainText(originalHtml) : '';
  }, [originalText, originalHtml]);

  const translateMutation = useMutation({
    mutationFn: () => translateText(sourceText, targetLang, t('failed')),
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

      <div className="flex items-center gap-2">
        <select
          value={targetLang}
          onChange={(e) => setTargetLang(e.target.value)}
          className="rounded-md border border-input bg-background px-3 py-2 text-sm"
        >
          {LANGUAGE_CODES.map((code) => (
            <option key={code} value={code}>
              {t(`languages.${code}`)}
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
