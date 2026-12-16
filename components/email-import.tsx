'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from 'sonner';
import { Upload, FileText, X } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import type { Folder } from '@/lib/types';
import { useQuery } from '@tanstack/react-query';
import { getLocalizedFolderName } from '@/lib/folder-name';

async function getFolders(): Promise<Folder[]> {
  const res = await fetch('/api/mail/folders');
  if (!res.ok) {
    throw new Error('Failed to load folders');
  }
  return res.json();
}

async function importEmail(emlBase64: string, folderId?: string): Promise<{ success: boolean; messageId: string }> {
  const res = await fetch('/api/mail/messages/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ emlBase64, folderId }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to import email');
  }
  return res.json();
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function readFileAsBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

interface EmailImportProps {
  open: boolean;
  onClose: () => void;
}

export function EmailImport({ open, onClose }: EmailImportProps) {
  const t = useTranslations('settings.importDialog');
  const tFolderRoles = useTranslations('folderRoles');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [selectedFolderId, setSelectedFolderId] = useState<string>('inbox');
  const queryClient = useQueryClient();

  const { data: folders = [] } = useQuery({
    queryKey: ['folders'],
    queryFn: getFolders,
  });

  const importMutation = useMutation({
    mutationFn: async ({ file, folderId }: { file: File; folderId?: string }) => {
      const content = await readFileAsBase64(file);
      return importEmail(content, folderId);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['messages'] });
      queryClient.invalidateQueries({ queryKey: ['folders'] });
      toast.success(t('singleSuccess'));
    },
    onError: () => {
      toast.error(t('singleError'));
    },
  });

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    
    for (const file of files) {
      if (file.name.endsWith('.eml')) {
        setSelectedFiles((prev) => [...prev, file]);
      } else if (file.name.endsWith('.zip')) {
        try {
          const { unzipSync } = await import('fflate');
          const archive = await readFileAsBytes(file);
          const entries = unzipSync(archive, {
            filter: ({ name }) => name.endsWith('.eml'),
          });
          const emlFiles = Object.keys(entries);

          for (const emlName of emlFiles) {
            const bytes = entries[emlName];
            if (bytes) {
              const blob = new Blob([bytes as unknown as BlobPart], {
                type: 'message/rfc822',
              });
              const extractedFile = new File([blob], emlName, { type: 'message/rfc822' });
              setSelectedFiles((prev) => [...prev, extractedFile]);
            }
          }

          if (emlFiles.length === 0) {
            toast.error(t('archiveEmpty', { name: file.name }));
          } else {
            toast.success(t('archiveExtracted', { count: emlFiles.length }));
          }
        } catch (error) {
          toast.error(t('archiveReadError', { name: file.name }));
        }
      } else {
        toast.error(t('unsupportedFile', { name: file.name }));
      }
    }
    
    if (e.target) {
      e.target.value = '';
    }
  };

  const handleRemoveFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleImport = async () => {
    if (selectedFiles.length === 0) {
      toast.error(t('filesRequired'));
      return;
    }

    let successCount = 0;
    let errorCount = 0;

    for (const file of selectedFiles) {
      try {
        await importMutation.mutateAsync({ file, folderId: selectedFolderId || undefined });
        successCount++;
      } catch (error) {
        errorCount++;
        console.error(`Failed to import ${file.name}:`, error);
      }
    }

    if (successCount > 0) {
      toast.success(t('batchSuccess', { success: successCount, total: selectedFiles.length }));
    }
    if (errorCount > 0) {
      toast.error(t('batchError', { count: errorCount }));
    }

    setSelectedFiles([]);
    if (successCount > 0) {
      onClose();
    }
  };

  const handleClose = () => {
    setSelectedFiles([]);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium mb-2 block">{t('folderLabel')}</label>
            <select
              value={selectedFolderId}
              onChange={(e) => setSelectedFolderId(e.target.value)}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {getLocalizedFolderName(folder, tFolderRoles)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-sm font-medium mb-2 block">{t('filesLabel')}</label>
            <div className="border-2 border-dashed rounded-md p-4">
              <input
                type="file"
                accept=".eml,.zip"
                multiple
                onChange={handleFileSelect}
                className="hidden"
                id="eml-upload"
              />
              <label
                htmlFor="eml-upload"
                className="flex flex-col items-center justify-center cursor-pointer"
              >
                <Upload className="h-8 w-8 text-muted-foreground mb-2" />
                <span className="text-sm text-muted-foreground text-center">
                  {t('dropLabel')}
                </span>
                <span className="text-xs text-muted-foreground/70 mt-1">
                  {t('supportedFiles')}
                </span>
              </label>
            </div>
            {selectedFiles.length > 0 && (
              <div className="mt-4 space-y-2">
                {selectedFiles.map((file, index) => (
                  <div
                    key={index}
                    className="flex items-center justify-between rounded-md border bg-card p-2"
                  >
                    <div className="flex items-center gap-2 flex-1 min-w-0">
                      <FileText className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <span className="text-sm truncate">{file.name}</span>
                      <span className="text-xs text-muted-foreground">
                        ({(file.size / 1024).toFixed(1)} KB)
                      </span>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => handleRemoveFile(index)}
                      className="h-7 w-7 p-0"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>
            {t('cancel')}
          </Button>
          <Button
            onClick={handleImport}
            disabled={importMutation.isPending || selectedFiles.length === 0}
          >
            {importMutation.isPending ? t('importing') : t('importCount', { count: selectedFiles.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
