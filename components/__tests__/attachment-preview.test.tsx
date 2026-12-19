import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AttachmentPreview } from '../attachment-preview';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

describe('AttachmentPreview', () => {
  const createObjectURL = vi.fn(() => 'blob:preview');
  const revokeObjectURL = vi.fn();

  beforeEach(() => {
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        blob: async () => new Blob(['image']),
        text: async () => 'image',
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('encodes the message and attachment ids in the preview request', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    render(
      <AttachmentPreview
        attachmentId="attachment/one"
        messageId="message?one"
        filename="photo.png"
        mime="image/png"
        open
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/mail/attachments/attachment%2Fone/download?messageId=message%3Fone'
      );
    });
  });

  it('does not download an unsupported attachment before reporting it', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    render(
      <AttachmentPreview
        attachmentId="attachment-1"
        messageId="message-1"
        filename="archive.zip"
        mime="application/zip"
        open
        onClose={() => {}}
      />
    );

    expect(await screen.findByText('unsupported')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('revokes the object URL when the preview closes', async () => {
    const { unmount } = render(
      <AttachmentPreview
        attachmentId="attachment-1"
        messageId="message-1"
        filename="photo.png"
        mime="image/png"
        open
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByAltText('photo.png')).toHaveAttribute('src', 'blob:preview');
    });
    expect(createObjectURL).toHaveBeenCalledOnce();

    unmount();

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });

  it('revokes the object URL when the attachment changes while open', async () => {
    createObjectURL.mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');

    const { rerender } = render(
      <AttachmentPreview
        attachmentId="attachment-1"
        messageId="message-1"
        filename="first.png"
        mime="image/png"
        open
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByAltText('first.png')).toHaveAttribute('src', 'blob:first');
    });

    rerender(
      <AttachmentPreview
        attachmentId="attachment-2"
        messageId="message-1"
        filename="second.png"
        mime="image/png"
        open
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByAltText('second.png')).toHaveAttribute('src', 'blob:second');
    });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:first');
  });
});
