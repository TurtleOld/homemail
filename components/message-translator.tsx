'use client';

import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { Languages, Loader2 } from 'lucide-react';
import { htmlToPlainText, splitTextForTranslation } from '@/lib/translation';

/** Escape plain text for safe HTML rendering (newlines → <br>). */
function escapePlainText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\n/g, '<br>');
}

const LANGUAGES = [
  { code: 'ru', name: 'Русский' },
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'it', name: 'Italiano' },
  { code: 'pt', name: 'Português' },
  { code: 'ja', name: '日本語' },
  { code: 'ko', name: '한국어' },
  { code: 'zh', name: '中文' },
  { code: 'ar', name: 'العربية' },
];

async function translateText(text: string, targetLang: string, sourceLang?: string): Promise<string> {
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
      throw new Error(data.error || 'Failed to translate');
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
  const [targetLang, setTargetLang] = useState('ru');
  const [translatedText, setTranslatedText] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);

  const sourceText = useMemo(() => {
    if (originalText?.trim()) return originalText;
    return originalHtml ? htmlToPlainText(originalHtml) : '';
  }, [originalText, originalHtml]);

  const translateMutation = useMutation({
    mutationFn: () => translateText(sourceText, targetLang),
    onSuccess: (translated) => {
      setTranslatedText(translated);
      setShowOriginal(false);
      onTranslated?.(translated, escapePlainText(translated));
      toast.success('Письмо переведено');
    },
    onError: (error: Error) => {
      toast.error(error.message || 'Ошибка перевода');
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
        <span className="text-sm font-medium">Перевод письма</span>
      </div>

      <div className="flex items-center gap-2">
        <select
          value={targetLang}
          onChange={(e) => setTargetLang(e.target.value)}
          className="rounded-md border border-input bg-background px-3 py-2 text-sm"
        >
          {LANGUAGES.map((lang) => (
            <option key={lang.code} value={lang.code}>
              {lang.name}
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
              Перевод...
            </>
          ) : (
            <>
              <Languages className="h-4 w-4 mr-2" />
              Перевести
            </>
          )}
        </Button>
        {translatedText !== null && (
          <Button
            variant="outline"
            onClick={() => setShowOriginal(!showOriginal)}
            size="sm"
          >
            {showOriginal ? 'Показать перевод' : 'Показать оригинал'}
          </Button>
        )}
      </div>

      {translatedText !== null && (
        <div className="rounded-lg border bg-card p-4">
          <div className="text-sm font-medium mb-2">
            {showOriginal ? 'Оригинал' : 'Перевод'}
          </div>
          <div className="prose prose-sm max-w-none whitespace-pre-wrap break-words">
            {displayedText}
          </div>
        </div>
      )}
    </div>
  );
}
