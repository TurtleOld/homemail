/**
 * Import dialog byte handling.
 *
 * An EML file is an RFC 822 byte stream, not text: decoding it as UTF-8
 * replaces 8-bit characters and breaks DKIM signatures, so the dialog has to
 * send the original bytes and ZIP entries have to keep their own bytes.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
let importBodies: Array<Record<string, unknown>> = [];

vi.mock('sonner', () => ({ toast: toastMocks }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { EmailImport } from '@/components/email-import';

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function renderImport() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <EmailImport open onClose={vi.fn()} />
    </QueryClientProvider>
  );
}

async function chooseFile(file: File) {
  const input = document.querySelector('#eml-upload') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
}

describe('EmailImport raw byte handling', () => {
  beforeEach(() => {
    importBodies = [];
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/mail/folders') {
          return jsonResponse([
            { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
          ]);
        }
        if (url === '/api/mail/messages/import') {
          importBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse({ success: true, messageId: 'imported-1' });
        }
        return jsonResponse({});
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the original EML bytes to the import API', async () => {
    const raw = Uint8Array.from([
      0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0x61, 0x40, 0x62, 0x2e, 0x74, 0x65, 0x73,
      0x74, 0x0d, 0x0a, 0x0d, 0x0a, 0xe9, 0xff, 0x00, 0x80,
    ]);
    renderImport();

    await chooseFile(new File([raw], 'message.eml', { type: 'message/rfc822' }));
    await waitFor(() => expect(screen.getByText('message.eml')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'importCount' }));

    await waitFor(() => expect(importBodies).toHaveLength(1));
    expect(importBodies[0]).toMatchObject({
      emlBase64: Buffer.from(raw).toString('base64'),
    });
    expect(importBodies[0]).not.toHaveProperty('emlContent');
  });

  it('keeps the original bytes of EML files extracted from a ZIP archive', async () => {
    const raw = Uint8Array.from([
      0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0x61, 0x40, 0x62, 0x2e, 0x74, 0x65, 0x73,
      0x74, 0x0d, 0x0a, 0x0d, 0x0a, 0xc3, 0x28, 0x00, 0xff,
    ]);
    const zip = new JSZip();
    zip.file('nested/message.eml', raw);
    const archive = await zip.generateAsync({ type: 'uint8array' });
    renderImport();

    await chooseFile(new File([archive as unknown as BlobPart], 'archive.zip', { type: 'application/zip' }));
    await waitFor(() => expect(screen.getByText('nested/message.eml')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'importCount' }));

    await waitFor(() => expect(importBodies).toHaveLength(1));
    expect(importBodies[0]).toMatchObject({
      emlBase64: Buffer.from(raw).toString('base64'),
    });
  });
});
