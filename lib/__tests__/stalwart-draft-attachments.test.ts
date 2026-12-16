/**
 * Draft attachment behaviour of the Stalwart JMAP provider.
 *
 * Covers saving attachments with a draft, handing the composer the references
 * of the replacement, restoring them on reopen and sending them back out with
 * the original name, MIME type and content.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DraftConflictError,
  StalwartJMAPProvider,
} from '@/providers/stalwart-jmap/stalwart-provider';
import { toOutgoingAttachments } from '@/lib/attachment-input';
import { draftAttachmentPayload, draftAttachmentsFromMessage } from '@/lib/draft-attachments';
import type { DraftAttachment } from '@/lib/types';

function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  vi.spyOn(provider, 'getAccount').mockResolvedValue({
    id: 'account-1',
    email: 'user@example.test',
    displayName: 'user',
  });
  return provider;
}

/** A draft email as the server reports it back after a save. */
function storedDraft(draftId: string, subParts: unknown[]) {
  return {
    id: draftId,
    bodyStructure: { type: 'multipart/mixed', subParts },
  };
}

function attachmentPart(blobId: string, name = 'report.pdf', size = 9) {
  return {
    blobId,
    type: 'application/pdf',
    name,
    size,
    disposition: 'attachment',
  };
}

function inlineImagePart(blobId: string, contentId = 'logo@homemail') {
  return {
    blobId,
    type: 'image/png',
    name: 'logo.png',
    size: 12,
    disposition: 'inline',
    cid: contentId,
  };
}

function draftClient(
  request: ReturnType<typeof vi.fn>,
  options: {
    storedDrafts?: Record<string, unknown>;
    draftEmail?: Record<string, unknown> | null;
  } & Record<string, unknown> = {}
) {
  const { storedDrafts = {}, draftEmail, ...extra } = options;

  return {
    getSession: vi.fn().mockResolvedValue({
      primaryAccounts: { mail: 'account-1' },
      accounts: { 'account-1': {} },
    }),
    getMailboxes: vi.fn().mockResolvedValue([
      { id: 'drafts-1', role: 'drafts' },
      { id: 'sent-1', role: 'sent' },
    ]),
    getEmails: vi.fn(async (ids: string[], args?: { properties?: string[] }) => {
      const emailId = ids[0]!;
      if (args?.properties?.includes('bodyStructure')) {
        const stored = storedDrafts[emailId];
        return stored ? [stored] : [];
      }
      return [
        draftEmail ?? { id: emailId, keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } },
      ];
    }),
    request,
    destroyEmails: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
}

/** Email/set arguments of one request, by call index. */
function setArgs(request: ReturnType<typeof vi.fn>, callIndex: number) {
  const [methodCalls] = request.mock.calls[callIndex];
  const [method, args] = methodCalls[0];
  expect(method).toBe('Email/set');
  return args as {
    destroy?: string[];
    create?: Record<string, Record<string, unknown>>;
  };
}

function createdResponse(id = 'draft-1') {
  return {
    methodResponses: [['Email/set', { created: { draft1: { id } } }, '0']],
  };
}

function attachmentPartsOf(bodyStructure: any) {
  return bodyStructure.type === 'multipart/mixed' ? bodyStructure.subParts.slice(1) : [];
}

/** Email body handed to the combined create-and-submit batch. */
function sentEmailBody(createAndSendEmail: ReturnType<typeof vi.fn>, callIndex = 0) {
  return (createAndSendEmail.mock.calls[callIndex][0] as { email: Record<string, any> }).email;
}

describe('StalwartJMAPProvider saveDraft attachments', () => {
  it('appends a newly attached file to the draft body structure', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse());
    const uploadBlob = vi.fn().mockResolvedValue('blob-report');
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        storedDrafts: { 'draft-1': storedDraft('draft-1', [attachmentPart('blob-report')]) },
      })
    );

    await provider.saveDraft('account-1', {
      to: ['recipient@example.test'],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [
        { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
      ],
    });

    expect(uploadBlob).toHaveBeenCalledWith(
      Buffer.from('pdf-bytes'),
      'account-1',
      'application/pdf'
    );
    const body = setArgs(request, 0).create!.draft1!;
    expect(body.attachments).toBeUndefined();
    expect(body.bodyStructure).toEqual({
      type: 'multipart/mixed',
      subParts: [
        { partId: 'body', type: 'text/html' },
        {
          blobId: 'blob-report',
          type: 'application/pdf',
          name: 'report.pdf',
          disposition: 'attachment',
        },
      ],
    });
  });

  it('reports the attachment references of the draft it saved', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-b'));
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob: vi.fn().mockResolvedValue('blob-b'),
        storedDrafts: { 'draft-b': storedDraft('draft-b', [attachmentPart('blob-b')]) },
      })
    );

    const saved = await provider.saveDraft('account-1', {
      to: [],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [
        { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
      ],
    });

    expect(saved).toEqual({
      id: 'draft-b',
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-b' }],
    });
  });

  it('references a stored attachment without uploading it again', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-b'));
    const uploadBlob = vi.fn();
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        storedDrafts: {
          'draft-a': storedDraft('draft-a', [attachmentPart('blob-a')]),
          'draft-b': storedDraft('draft-b', [attachmentPart('blob-a')]),
        },
      })
    );

    await provider.saveDraft('account-1', {
      id: 'draft-a',
      to: [],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-a' }],
    });

    expect(uploadBlob).not.toHaveBeenCalled();
    expect(attachmentPartsOf(setArgs(request, 0).create!.draft1!.bodyStructure)).toEqual([
      {
        blobId: 'blob-a',
        type: 'application/pdf',
        name: 'report.pdf',
        disposition: 'attachment',
      },
    ]);
    expect(setArgs(request, 0).destroy).toBeUndefined();
  });

  it('saves again with the references the previous save returned', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(createdResponse('draft-b'))
      .mockResolvedValueOnce(createdResponse('draft-c'));
    const uploadBlob = vi.fn().mockResolvedValue('blob-b');
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        storedDrafts: {
          'draft-b': storedDraft('draft-b', [attachmentPart('blob-b')]),
          'draft-c': storedDraft('draft-c', [attachmentPart('blob-c')]),
        },
      })
    );

    const first = await provider.saveDraft('account-1', {
      id: 'draft-a',
      to: [],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [
        { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
      ],
    });

    // The composer keeps only the references of the current draft, so the next
    // save addresses them instead of the replaced draft.
    const second = await provider.saveDraft('account-1', {
      id: first.id,
      to: [],
      subject: 'Report',
      html: '<p>Edited</p>',
      attachments: first.attachments.map(({ filename, mime, blobId }) => ({
        filename,
        mime,
        blobId,
      })),
    });

    expect(uploadBlob).toHaveBeenCalledOnce();
    expect(attachmentPartsOf(setArgs(request, 1).create!.draft1!.bodyStructure)).toEqual([
      {
        blobId: 'blob-b',
        type: 'application/pdf',
        name: 'report.pdf',
        disposition: 'attachment',
      },
    ]);
    expect(second.attachments).toEqual([
      { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-c' },
    ]);
  });

  it('stores an inline image as a related part with a Content-ID', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-1'));
    const uploadBlob = vi.fn().mockResolvedValue('blob-logo');
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        storedDrafts: {
          'draft-1': {
            id: 'draft-1',
            bodyStructure: {
              type: 'multipart/related',
              subParts: [
                { partId: 'body', type: 'text/html' },
                inlineImagePart('blob-logo'),
              ],
            },
          },
        },
      })
    );

    const saved = await provider.saveDraft('account-1', {
      to: [],
      subject: 'Inline',
      html: '<p><img src="cid:logo@homemail"></p>',
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          data: Buffer.from('png-bytes'),
          disposition: 'inline',
          contentId: 'logo@homemail',
        },
      ],
    });

    expect(uploadBlob).toHaveBeenCalledWith(
      Buffer.from('png-bytes'),
      'account-1',
      'image/png'
    );
    const body = setArgs(request, 0).create!.draft1!;
    expect(body.bodyStructure).toEqual({
      type: 'multipart/related; type="text/html"',
      subParts: [
        { partId: 'body', type: 'text/html' },
        {
          blobId: 'blob-logo',
          type: 'image/png',
          name: 'logo.png',
          disposition: 'inline',
          cid: 'logo@homemail',
        },
      ],
    });
    expect(saved).toEqual({
      id: 'draft-1',
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          size: 12,
          blobId: 'blob-logo',
          contentId: 'logo@homemail',
          disposition: 'inline',
        },
      ],
    });
  });

  it('keeps inline images related to the body and regular attachments separate', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-1'));
    const uploadBlob = vi
      .fn()
      .mockImplementation(async (_data: Buffer, _account: string, mime: string) =>
        mime === 'image/png' ? 'blob-logo' : 'blob-report'
      );
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        storedDrafts: {
          'draft-1': {
            id: 'draft-1',
            bodyStructure: {
              type: 'multipart/mixed',
              subParts: [
                {
                  type: 'multipart/related',
                  subParts: [{ partId: 'body', type: 'text/html' }, inlineImagePart('blob-logo')],
                },
                attachmentPart('blob-report'),
              ],
            },
          },
        },
      })
    );

    await provider.saveDraft('account-1', {
      to: [],
      subject: 'Mixed',
      html: '<p><img src="cid:logo@homemail"></p>',
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          data: Buffer.from('png-bytes'),
          disposition: 'inline',
          contentId: 'logo@homemail',
        },
        {
          filename: 'report.pdf',
          mime: 'application/pdf',
          data: Buffer.from('pdf-bytes'),
        },
      ],
    });

    const body = setArgs(request, 0).create!.draft1!;
    expect(body.bodyStructure).toEqual({
      type: 'multipart/mixed',
      subParts: [
        {
          type: 'multipart/related; type="text/html"',
          subParts: [
            { partId: 'body', type: 'text/html' },
            {
              blobId: 'blob-logo',
              type: 'image/png',
              name: 'logo.png',
              disposition: 'inline',
              cid: 'logo@homemail',
            },
          ],
        },
        {
          blobId: 'blob-report',
          type: 'application/pdf',
          name: 'report.pdf',
          disposition: 'attachment',
        },
      ],
    });
  });

  it('keeps threading headers on the saved draft', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-1'));
    const provider = providerWithClient(draftClient(request));

    await provider.saveDraft('account-1', {
      to: [] as string[],
      subject: 'Re: Subject',
      html: '<p>Reply</p>',
      inReplyTo: 'original@example.test',
      references: ['root@example.test', 'original@example.test'],
    });

    const body = setArgs(request, 0).create!.draft1!;
    expect(body.inReplyTo).toEqual(['original@example.test']);
    expect(body.references).toEqual(['root@example.test', 'original@example.test']);
  });

  it('keeps the draft body alone when nothing is attached', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse());
    const uploadBlob = vi.fn();
    const provider = providerWithClient(draftClient(request, { uploadBlob }));

    const saved = await provider.saveDraft('account-1', {
      to: [],
      subject: 'Note',
      html: '<p>Body</p>',
    });

    expect(uploadBlob).not.toHaveBeenCalled();
    const body = setArgs(request, 0).create!.draft1!;
    expect(body.bodyStructure).toEqual({ partId: 'body', type: 'text/html' });
    expect(body.attachments).toBeUndefined();
    expect(saved).toEqual({ id: 'draft-1', attachments: [] });
  });

  it('does not carry over an attachment the user removed', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-2'));
    const uploadBlob = vi.fn();
    const provider = providerWithClient(draftClient(request, { uploadBlob }));

    await provider.saveDraft('account-1', {
      id: 'draft-1',
      to: [],
      subject: 'Report',
      html: '<p>No attachment</p>',
      attachments: [],
    });

    expect(uploadBlob).not.toHaveBeenCalled();
    expect(attachmentPartsOf(setArgs(request, 0).create!.draft1!.bodyStructure)).toEqual([]);
  });

  it('removes the replaced draft only after the replacement exists', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-2'));
    const destroyEmails = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient(draftClient(request, { destroyEmails }));

    await provider.saveDraft('account-1', {
      id: 'draft-1',
      to: [],
      subject: 'Report',
      html: '<p>Body</p>',
    });

    expect(setArgs(request, 0).destroy).toBeUndefined();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-1'], 'account-1');
  });

  it('refuses to replace an email that is not a draft', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-2'));
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob: vi.fn(),
        draftEmail: { id: 'inbox-1', keywords: {}, mailboxIds: { 'inbox-1': true } },
      })
    );

    await expect(
      provider.saveDraft('account-1', {
        id: 'inbox-1',
        to: [],
        subject: 'Report',
        html: '<p>Body</p>',
      })
    ).rejects.toThrow(/non-draft email inbox-1/);

    expect(request).not.toHaveBeenCalled();
  });

  it('drops the replacement when its attachments cannot be read back', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-b'));
    const destroyEmails = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob: vi.fn().mockResolvedValue('blob-b'),
        storedDrafts: { 'draft-b': storedDraft('draft-b', []) },
        destroyEmails,
      })
    );

    await expect(
      provider.saveDraft('account-1', {
        id: 'draft-a',
        to: [],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [
          { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
        ],
      })
    ).rejects.toThrow(/could not be read back/);

    expect(destroyEmails).toHaveBeenCalledOnce();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-b'], 'account-1');
  });

  it('fails the save instead of touching the stored draft when the attachment cannot be stored', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-2'));
    const uploadBlob = vi.fn().mockRejectedValue(new Error('blob store unavailable'));
    const provider = providerWithClient(draftClient(request, { uploadBlob }));

    await expect(
      provider.saveDraft('account-1', {
        id: 'draft-1',
        to: [],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [
          { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
        ],
      })
    ).rejects.toThrow(/blob store unavailable/);

    expect(request).not.toHaveBeenCalled();
  });

  it('rolls back the replacement when the replaced draft cannot be removed', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-2'));
    const destroyEmails = vi
      .fn()
      .mockRejectedValueOnce(new Error('destroy failed'))
      .mockResolvedValueOnce(undefined);
    const provider = providerWithClient(draftClient(request, { destroyEmails }));

    await expect(
      provider.saveDraft('account-1', {
        id: 'draft-1',
        to: [],
        subject: 'Report',
        html: '<p>Body</p>',
      })
    ).rejects.toThrow(/destroy failed/);

    // Both copies would leave the replaced version, with the attachments the user
    // removed, alive; the replacement goes instead and the caller sees the error.
    expect(destroyEmails).toHaveBeenCalledTimes(2);
    expect(destroyEmails).toHaveBeenLastCalledWith(['draft-2'], 'account-1');
  });

  it('keeps the replacement when the replaced draft may already be gone', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-2'));
    // A lost response: deleteDraft fails without telling us what the server did.
    const destroyEmails = vi.fn().mockRejectedValue(new Error('socket hang up'));
    const getEmails = vi.fn(async (ids: string[], args?: { properties?: string[] }) => {
      const properties = args?.properties ?? [];
      if (properties.length === 1) return [];
      return [{ id: ids[0], keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } }];
    });
    const provider = providerWithClient(draftClient(request, { destroyEmails, getEmails }));

    await expect(
      provider.saveDraft('account-1', {
        id: 'draft-1',
        to: [],
        subject: 'Report',
        html: '<p>Body</p>',
      })
    ).resolves.toEqual({ id: 'draft-2', attachments: [] });

    expect(getEmails).toHaveBeenCalledWith(['draft-1'], {
      accountId: 'account-1',
      properties: ['id'],
    });
    // Rolling back would have removed the only remaining copy of the draft.
    expect(destroyEmails).toHaveBeenCalledOnce();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-1'], 'account-1');
  });

  it('rolls back the replacement when its attachments cannot be read', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-b'));
    const destroyEmails = vi.fn().mockResolvedValue(undefined);
    const getEmails = vi.fn(async (ids: string[], args?: { properties?: string[] }) => {
      if (args?.properties?.includes('bodyStructure')) throw new Error('read failed');
      return [{ id: ids[0], keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } }];
    });
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob: vi.fn().mockResolvedValue('blob-b'),
        destroyEmails,
        getEmails,
      })
    );

    await expect(
      provider.saveDraft('account-1', {
        id: 'draft-a',
        to: [],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [
          { filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
        ],
      })
    ).rejects.toThrow(/read failed/);

    expect(destroyEmails).toHaveBeenCalledOnce();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-b'], 'account-1');
  });

  it('reports a conflict when the same draft is saved twice at once', async () => {
    const existing = new Set(['draft-a']);
    const stored: Record<string, unknown> = {};
    const getEmails = vi.fn(async (ids: string[], args?: { properties?: string[] }) => {
      const id = ids[0]!;
      if (args?.properties?.includes('bodyStructure')) {
        return stored[id] ? [stored[id]] : [];
      }
      return existing.has(id)
        ? [{ id, keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } }]
        : [];
    });
    let created = 0;
    const request = vi.fn(async () => {
      created += 1;
      const id = `draft-new-${created}`;
      existing.add(id);
      stored[id] = storedDraft(id, []);
      return createdResponse(id);
    });
    const destroyEmails = vi.fn(async (ids: string[]) => {
      ids.forEach((id) => existing.delete(id));
    });
    const provider = providerWithClient(draftClient(request, { getEmails, destroyEmails }));

    const [first, second] = await Promise.allSettled([
      provider.saveDraft('account-1', {
        id: 'draft-a',
        to: [],
        subject: 'Report',
        html: '<p>First window</p>',
      }),
      provider.saveDraft('account-1', {
        id: 'draft-a',
        to: [],
        subject: 'Report',
        html: '<p>Second window</p>',
      }),
    ]);

    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected' });
    expect((second as PromiseRejectedResult).reason).toBeInstanceOf(DraftConflictError);
    expect(request).toHaveBeenCalledOnce();
  });

  it('restores the attachment of a saved draft when it is opened again', async () => {
    const request = vi.fn().mockResolvedValue(createdResponse('draft-1'));
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob: vi.fn().mockResolvedValue('blob-report'),
        storedDrafts: {
          'draft-1': {
            id: 'draft-1',
            to: [{ email: 'recipient@example.test' }],
            subject: 'Report',
            bodyStructure: {
              type: 'multipart/mixed',
              subParts: [
                { partId: 'body', type: 'text/html', size: 22 },
                attachmentPart('blob-report'),
              ],
            },
            htmlBody: [{ partId: 'body', type: 'text/html' }],
            bodyValues: { body: { value: '<p>See attached</p>' } },
          },
        },
      })
    );

    const message = await provider.getMessage('account-1', 'draft-1');

    expect(message?.attachments).toEqual([
      expect.objectContaining({
        id: 'blob-report',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        disposition: 'attachment',
      }),
    ]);
  });
});

describe('StalwartJMAPProvider sendMessage attachments', () => {
  it('sends a restored attachment by its blob id', async () => {
    const request = vi.fn();
    const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
    const uploadBlob = vi.fn();
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        createAndSendEmail,
      })
    );

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' }],
    });

    expect(uploadBlob).not.toHaveBeenCalled();
    const body = sentEmailBody(createAndSendEmail);
    expect(body.attachments).toBeUndefined();
    expect(attachmentPartsOf(body.bodyStructure)).toEqual([
      {
        blobId: 'blob-report',
        type: 'application/pdf',
        name: 'report.pdf',
        disposition: 'attachment',
      },
    ]);
  });
});

describe('draft attachment round trip', () => {
  /** Wire shape of composer attachments, as the draft and send APIs receive it. */
  function wireAttachments(attachments: DraftAttachment[] | undefined) {
    return attachments?.map(({ filename, mime, data, blobId }) =>
      data !== undefined ? { filename, mime, data } : { filename, mime, blobId: blobId! }
    );
  }

  it('sends the saved attachment with the name, type and content the draft holds', async () => {
    const content = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
    const request = vi.fn().mockResolvedValueOnce(createdResponse('draft-b'));
    const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
    const uploadBlob = vi.fn().mockResolvedValue('blob-b');

    // Reopening reports the body structure the save actually created, with the
    // sizes the server derives from the stored content.
    const getEmails = vi.fn(async (ids: string[], args?: { properties?: string[] }) => {
      if (!args?.properties?.includes('bodyStructure')) {
        return [{ id: ids[0], keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } }];
      }
      const created = setArgs(request, 0).create!.draft1!.bodyStructure as any;
      return [
        {
          id: ids[0],
          bodyStructure: {
            type: created.type,
            subParts: created.subParts.map((part: any) =>
              part.partId ? { ...part, size: 22 } : { ...part, size: content.length }
            ),
          },
          htmlBody: [{ partId: 'body', type: 'text/html' }],
          bodyValues: { body: { value: '<p>See attached</p>' } },
        },
      ];
    });
    const provider = providerWithClient(
      draftClient(request, {
        uploadBlob,
        createAndSendEmail,
        getEmails,
      })
    );

    const saved = await provider.saveDraft('account-1', {
      to: ['recipient@example.test'],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', data: content }],
    });
    expect(uploadBlob).toHaveBeenCalledWith(content, 'account-1', 'application/pdf');

    const reopened = await provider.getMessage('account-1', saved.id);
    expect(reopened?.attachments).toEqual([
      expect.objectContaining({
        id: 'blob-b',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 6,
      }),
    ]);

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: toOutgoingAttachments(
        wireAttachments(draftAttachmentPayload(draftAttachmentsFromMessage(reopened?.attachments)))
      ),
    });

    expect(uploadBlob).toHaveBeenCalledOnce();
    expect(attachmentPartsOf(sentEmailBody(createAndSendEmail).bodyStructure)).toEqual([
      {
        blobId: 'blob-b',
        type: 'application/pdf',
        name: 'report.pdf',
        disposition: 'attachment',
      },
    ]);
  });

  it('sends a newly picked file with its bytes, name and type', async () => {
    const content = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const request = vi.fn();
    const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
    const uploadBlob = vi.fn().mockResolvedValue('blob-sent');
    const provider = providerWithClient(
      draftClient(request, { uploadBlob, createAndSendEmail })
    );

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Report',
      html: '<p>See attached</p>',
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', data: content }],
    });

    expect(uploadBlob).toHaveBeenCalledWith(content, 'account-1', 'application/pdf');
    expect(attachmentPartsOf(sentEmailBody(createAndSendEmail).bodyStructure)).toEqual([
      {
        blobId: 'blob-sent',
        type: 'application/pdf',
        name: 'report.pdf',
        disposition: 'attachment',
      },
    ]);
  });
});
