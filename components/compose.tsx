'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Bold,
  Italic,
  Underline as UnderlineIcon,
  List,
  ListOrdered,
  Quote,
  Code,
  X,
  Paperclip,
  File,
  Clock,
  ChevronDown,
  FileText,
  Mail,
  Maximize2,
  Minimize2,
  ImagePlus,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { validateEmail, parseEmailList } from '@/lib/utils';
import { toast } from 'sonner';
import type { Draft, DraftAttachment, SavedDraft } from '@/lib/types';
import type { DelayedSendCapability } from '@/providers/mail-provider';
import {
  applySavedAttachments,
  draftAttachmentPayload,
  mergeReopenedAttachments,
  pairSavedAttachments,
} from '@/lib/draft-attachments';
import { createSaveQueue } from '@/lib/draft-save-queue';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
} from '@/lib/mail-request-limits';
import {
  INLINE_IMAGE_MIME_TYPES,
  annotateInlineImageCids,
  attachInlineImagePreviews,
  createInlineContentId,
  inlineImagePreviewSrc,
  isAllowedInlineImageMime,
  isInlineImageSizeAllowed,
  normalizeInlineContentId,
  containsPastedDataImage,
  prepareOutgoingInlineImages,
  preparePastedHtmlInlineImages,
  pruneUnreferencedInlineAttachments,
  refreshInlinePreviewSources,
  stripUnsafeInlineImageTags,
} from '@/lib/inline-images';
import { ContactAutocomplete } from './contact-autocomplete';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import {
  extractTemplateVariables,
  substituteTemplateVariables,
  templateBodyToHtml,
} from '@/lib/email-templates';

const InlineImage = Node.create({
  name: 'image',
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
      cid: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-cid'),
        renderHTML: (attributes) =>
          attributes.cid ? { 'data-cid': String(attributes.cid) } : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: 'img[src]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['img', mergeAttributes(HTMLAttributes)];
  },
});

export const composeExtensions = [
  StarterKit.configure({ link: { openOnClick: false } }),
  InlineImage,
];

/**
 * Formats a date as the local calendar day accepted by a date input.
 *
 * Args:
 *   date: Date to format, defaulting to today.
 *
 * Returns:
 *   Local `YYYY-MM-DD` string.
 */
function localDateInputValue(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Stores recipients as contacts without delaying the send flow.
 *
 * Args:
 *   fields: Recipient field values, each possibly a comma-separated list.
 */
function saveContactsInBackground(fields: string[]): void {
  const entries = fields
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  void Promise.all(
    entries.map(async (emailString) => {
      try {
        const emailMatch = emailString.match(/^(.+?)\s*<([^\s@]+@[^\s@]+\.[^\s@]+)>$/);
        const emailAddress = emailMatch ? emailMatch[2]!.trim() : emailString.trim();
        const emailName = emailMatch ? emailMatch[1]!.trim() : undefined;
        if (emailAddress && validateEmail(emailAddress)) {
          await fetch('/api/contacts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: emailAddress, name: emailName }),
          });
        }
      } catch (error) {
        console.error('Failed to save contact:', error);
      }
    })
  );
}

/**
 * Collects image files from a paste event.
 *
 * Args:
 *   event: Clipboard event of the editor.
 *
 * Returns:
 *   Image files pasted into the editor, in paste order.
 */
function hasVisibleHtml(html: string): boolean {
  const text = html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim();
  if (text) return true;
  return /<(img|hr|table|ul|ol|blockquote)\b/i.test(html);
}

/**
 * Rewrites image sources in the live editor without replacing its document.
 *
 * Args:
 *   editor: TipTap editor holding the draft body.
 *   replacements: Previous source to refreshed source.
 *
 * Returns:
 *   True when at least one node was updated.
 */
function refreshEditorInlineImageSources(
  editor: Editor | null,
  replacements: Map<string, string>
): boolean {
  if (!editor || replacements.size === 0) return false;
  const state = editor.state;
  const view = editor.view;
  if (!state || !view || typeof view.dispatch !== 'function') return false;

  const byContentId = new Map<string, string>();
  for (const [contentId, source] of replacements) {
    byContentId.set(normalizeInlineContentId(contentId), source);
  }
  const changes: Array<{ pos: number; attrs: Record<string, unknown> }> = [];
  state.doc.descendants((node, pos) => {
    if (node.type?.name !== 'image') return;
    const cid = typeof node.attrs?.cid === 'string' ? node.attrs.cid : '';
    const next = cid ? byContentId.get(normalizeInlineContentId(cid)) : undefined;
    if (next && node.attrs?.src !== next) {
      changes.push({ pos, attrs: { ...node.attrs, src: next } });
    }
  });
  if (changes.length === 0) return false;

  let transaction = state.tr;
  for (const change of changes) {
    transaction = transaction.setNodeMarkup(change.pos, undefined, change.attrs);
  }
  view.dispatch(transaction);
  return true;
}

function previewSourceReplacements(
  sent: Array<DraftAttachment & { id: string }>,
  saved: DraftAttachment[]
): Map<string, string> {
  const replacements = new Map<string, string>();
  const pairs = pairSavedAttachments(sent, saved);
  for (const row of sent) {
    if (row.disposition !== 'inline' || !row.contentId) continue;
    const savedItem = pairs.get(row.id);
    if (!savedItem?.previewSrc) continue;
    replacements.set(normalizeInlineContentId(row.contentId), savedItem.previewSrc);
  }
  return replacements;
}

function clipboardImageFiles(event: ClipboardEvent): File[] {
  const files: File[] = [];
  const items = event.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length === 0) {
    for (const file of Array.from(event.clipboardData?.files ?? [])) {
      if (file.type.startsWith('image/')) files.push(file);
    }
  }
  return files;
}

function removeSignatureFromHtml(html: string, signatures: Signature[]): string {
  if (signatures.length === 0) return html;
  let result = html;
  for (const sig of signatures) {
    const signatureValue = sig.content.trim();
    if (!signatureValue) continue;
    const signatureHtml = signatureValue.replace(/\n/g, '<br>');
    const signatureDiv = `<div style="border-top: 1px solid #e0e0e0; padding-top: 10px;">${signatureHtml}</div>`;
    const escapedSignature = signatureDiv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedSignatureWithBreaks = `<br><br>${escapedSignature}`;
    result = result.replace(new RegExp(escapedSignatureWithBreaks, 'gi'), '');
    result = result.replace(new RegExp(escapedSignature, 'gi'), '');
  }
  return result;
}

export interface MinimizedDraft {
  tabId: string;
  id: string;
  to: string;
  cc: string;
  bcc: string;
  showCc: boolean;
  showBcc: boolean;
  subject: string;
  html: string;
  identityId?: string;
  attachments?: DraftAttachment[];
  inReplyTo?: string;
  references?: string[];
}

/**
 * Snapshot of a confirmed save, so a minimized tab follows the replacement: it
 * carries everything needed to restore the exact revision the server holds.
 */
export interface SavedDraftTab {
  tabId: string;
  id: string;
  to: string;
  cc: string;
  bcc: string;
  showCc: boolean;
  showBcc: boolean;
  subject: string;
  html: string;
  identityId?: string;
  attachments: DraftAttachment[];
  inReplyTo?: string;
  references?: string[];
}

let attachmentIdCounter = 0;

/**
 * Returns an id that no other attachment row of this session shares.
 *
 * A timestamp is not unique on its own: two files added within the same
 * millisecond used to get one id, and the rows keyed by it lost one file.
 *
 * Returns:
 *   The row id.
 */
function createAttachmentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  attachmentIdCounter += 1;
  return `attachment-${Date.now()}-${attachmentIdCounter}`;
}

interface AttachmentFile extends DraftAttachment {
  id: string;
}

/** Fields of the composer that a snapshot restores. */
type ComposerFields = {
  to: string;
  cc: string;
  bcc: string;
  showCc: boolean;
  showBcc: boolean;
  subject: string;
};

/**
 * Takes the confirmed value of a field, unless the user changed it since.
 *
 * Args:
 *   current: Value the composer holds now.
 *   hydrated: Value this opening started with, or undefined when unknown.
 *   confirmed: Value of the revision the save stored.
 *
 * Returns:
 *   The confirmed value when the field still holds what the opening set, so an
 *   untouched field follows the saved revision; the current value otherwise.
 */
function restoreUnchanged<T>(current: T, hydrated: T | undefined, confirmed: T): T {
  return hydrated !== undefined && current === hydrated ? confirmed : current;
}

/**
 * Takes the confirmed value and visibility of a recipient field, unless changed.
 *
 * Args:
 *   current: Value and visibility the composer holds now.
 *   hydrated: What this opening started with, or null when unknown.
 *   confirmed: Value and visibility of the revision the save stored.
 *
 * Returns:
 *   The confirmed pair when both parts still hold what the opening set, so a
 *   hidden field cannot come back with recipients the message does not carry;
 *   the current pair otherwise.
 */
function restorePair(
  current: { value: string; shown: boolean },
  hydrated: { value: string; shown: boolean } | null,
  confirmed: { value: string; shown: boolean }
): { value: string; shown: boolean } {
  if (!hydrated) return current;
  const untouched = current.value === hydrated.value && current.shown === hydrated.shown;
  return untouched ? confirmed : current;
}

/**
 * Comparable form of the composer fields.
 *
 * Used to tell a value the composer set itself from one the user typed, so
 * restoring a snapshot never counts as an edit.
 *
 * Args:
 *   fields: Current or restored values of the composer fields.
 *
 * Returns:
 *   A string that changes exactly when one of the fields changes.
 */
function fieldsSignature(fields: ComposerFields): string {
  return JSON.stringify([
    fields.to,
    fields.cc,
    fields.bcc,
    fields.showCc,
    fields.showBcc,
    fields.subject,
  ]);
}

/**
 * Outcome of one draft save, so callers can tell "nothing to save" from a
 * failure, and ignore a response that belongs to another draft.
 */
type SaveDraftResult =
  | { status: 'saved'; draft: SavedDraft }
  | { status: 'empty' }
  | { status: 'failed' }
  | { status: 'stale' };

interface Signature {
  id: string;
  name: string;
  content: string;
  isDefault?: boolean;
  context?: 'work' | 'personal' | 'autoReply' | 'general';
}

const EMPTY_SIGNATURES: Signature[] = [];

interface ComposeEmailTemplate {
  id: string;
  name: string;
  subject: string;
  body: string;
  variables?: string[];
}

/**
 * Validates the delayed-send capability payload returned by the API.
 *
 * Args:
 *   value: Unvalidated capability value.
 *
 * Returns:
 *   A capability object, or null when the value is missing or malformed.
 */
function normalizeDelayedCapability(value: unknown): DelayedSendCapability | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Partial<DelayedSendCapability>;
  return typeof candidate.supported === 'boolean'
    ? (candidate as DelayedSendCapability)
    : null;
}

/**
 * Reads a JSON object from a response without letting a truncated body escape.
 *
 * Args:
 *   response: Fetch response whose body may be truncated or not JSON.
 *
 * Returns:
 *   The parsed object, or null when the body is missing or unreadable.
 */
async function readJsonObject(response: Response): Promise<Record<string, any> | null> {
  try {
    const data = await response.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

interface ComposeProps {
  open: boolean;
  onClose: () => void;
  onMinimize?: (draft: MinimizedDraft) => void;
  onDraftSaved?: (saved: SavedDraftTab) => void;
  /** Called with the tab of a draft that was sent, so it is no longer offered. */
  onDraftSent?: (tabId: string) => void;
  /** Called with the tab of a draft that was deleted, so it is no longer offered. */
  onDraftDeleted?: (tabId: string) => void;
  initialDraft?: Draft | null;
  /** Stable identity of the minimized tab this composer works on, if any. */
  tabId?: string;
  replyTo?: {
    subject: string;
    from: { email: string; name?: string };
    body: string;
    recipients?: string[];
    inReplyTo?: string;
    references?: string[];
    attachments?: DraftAttachment[];
  };
  forwardFrom?: { subject: string; body: string; attachments?: DraftAttachment[] };
  signatures?: Signature[];
  mode?: 'floating' | 'inline';
  identities?: Array<{ id: string; email: string; name?: string }>;
  /** Undo window in seconds; zero disables it. */
  undoSendSeconds?: number;
}

export function Compose({
  open,
  onClose,
  onMinimize,
  onDraftSaved,
  onDraftSent,
  onDraftDeleted,
  initialDraft,
  tabId,
  replyTo,
  forwardFrom,
  signatures = EMPTY_SIGNATURES,
  mode = 'floating',
  identities: identitiesProp,
  undoSendSeconds = 5,
}: ComposeProps) {
  const t = useTranslations('compose');
  const tCommon = useTranslations('common');
  const queryClient = useQueryClient();
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [selectedIdentityId, setSelectedIdentityId] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [unknownOutcomeTabs, setUnknownOutcomeTabs] = useState<Set<string>>(() => new Set());
  const [activeTabKey, setActiveTabKey] = useState('');
  const [capabilityOverride, setCapabilityOverride] = useState<DelayedSendCapability | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [draftId, setDraftId] = useState<string | undefined>(initialDraft?.id);
  const [isDirty, setIsDirty] = useState(false);
  const [attachments, setAttachments] = useState<AttachmentFile[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [scheduledSend, setScheduledSend] = useState(false);
  const [scheduledDate, setScheduledDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const [requestReadReceipt, setRequestReadReceipt] = useState(false);
  const [selectedSignatureId, setSelectedSignatureId] = useState<string | null>(() => {
    const defaultSig = signatures.find((s) => s.isDefault);
    return defaultSig?.id || (signatures.length > 0 ? signatures[0]!.id : null);
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const inlineImageInsertRef = useRef<(files: File[]) => void>(() => {});
  const htmlInsertRef = useRef<(html: string) => boolean>(() => false);
  const editorRef = useRef<Editor | null>(null);
  const suppressDirtyRef = useRef(false);
  const hydratedAttachmentsRef = useRef<string | null>(null);
  const hydratedRowsRef = useRef<AttachmentFile[]>([]);
  const hydratedFieldsRef = useRef<ComposerFields | null>(null);
  const hydratedHtmlRef = useRef<string | null>(null);
  const fieldsBaselineRef = useRef<string | null>(null);
  const didInitRef = useRef(false);
  const revisionRef = useRef(0);
  const isDirtyRef = useRef(false);
  const sessionIdRef = useRef(0);
  const attachmentsRef = useRef(attachments);
  const pendingAttachmentCountRef = useRef(0);
  const pendingAttachmentBytesRef = useRef(0);
  const fileAddQueueRef = useRef<Promise<void>>(Promise.resolve());
  const sendInProgressRef = useRef(false);
  const deleteInProgressRef = useRef(false);
  const pendingClientUndoRef = useRef<{ abort: () => void } | null>(null);
  const undoActionStateRef = useRef<Map<string, 'pending' | 'done'>>(new Map());
  const saveDraftRef = useRef<() => Promise<SaveDraftResult>>(() =>
    Promise.resolve({ status: 'stale' })
  );
  const resolvedDraftFromRef = useRef<string | null>(null);
  const tabIdRef = useRef('');
  const draftStateRef = useRef({
    draftId,
    to,
    cc,
    bcc,
    showCc,
    showBcc,
    subject,
    identityId: undefined as string | undefined,
    attachments,
  });
  const onDraftSavedRef = useRef(onDraftSaved);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [templateVariableValues, setTemplateVariableValues] = useState<Record<string, string>>({});
  const [isMinimized, setIsMinimized] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [forwardQuoteExpanded, setForwardQuoteExpanded] = useState(false);
  const composerRef = useRef<HTMLDivElement>(null);

  // File additions are checked against this list, which every other change to
  // the attachments keeps up to date.
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  const getCsrfToken = useCallback(async (): Promise<string> => {
    const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
    const token = match ? decodeURIComponent(match[1]!) : '';
    if (token) return token;
    try {
      const res = await fetch('/api/auth/csrf');
      if (res.ok) {
        const data = await res.json();
        return data.csrfToken || '';
      }
    } catch {
      // ignore
    }
    return '';
  }, []);

  const getCsrfHeader = useCallback((): Record<string, string> => {
    const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
    const token = match ? decodeURIComponent(match[1]!) : '';
    return token ? { 'x-csrf-token': token } : {};
  }, []);

  useEffect(() => {
    if (!open) return;
    const hasCookie = /(?:^|;\s*)csrf_token=/.test(document.cookie);
    if (hasCookie) return;
    fetch('/api/auth/csrf').catch(() => {
      // best-effort; if it fails the subsequent POST will return 403
    });
  }, [open]);

  useEffect(
    () => () => {
      if (!pendingClientUndoRef.current) return;
      pendingClientUndoRef.current.abort();
      void saveDraftRef.current().catch(() => {});
    },
    [],
  );

  const refreshScheduledViews = useCallback(() => {
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ['folders'] }),
      queryClient.invalidateQueries({ queryKey: ['messages'] }),
      queryClient.invalidateQueries({ queryKey: ['scheduled-messages'] }),
    ]);
  }, [queryClient]);

  const { data: templates = [] } = useQuery<ComposeEmailTemplate[]>({
    queryKey: ['email-templates'],
    queryFn: async () => {
      const res = await fetch('/api/mail/templates');
      if (!res.ok) return [];
      return res.json();
    },
  });
  const selectedTemplate =
    templates.find((template) => template.id === selectedTemplateId) ?? null;
  const templateVariables = selectedTemplate ? extractTemplateVariables(selectedTemplate) : [];

  const { data: fetchedIdentities = [], isLoading: identitiesLoading } = useQuery<
    Array<{ id: string; email: string; name?: string }>
  >({
    queryKey: ['mail-identities'],
    queryFn: async () => {
      const res = await fetch('/api/mail/identities');
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    },
    enabled: open,
    staleTime: 60000,
  });

  const {
    data: scheduledCapabilityData,
    refetch: refetchCapability,
  } = useQuery<DelayedSendCapability | null>({
    queryKey: ['send-capability'],
    queryFn: async () => {
      const res = await fetch('/api/mail/scheduled', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      return normalizeDelayedCapability(data?.capability);
    },
    enabled: open,
    staleTime: 60000,
    retry: false,
  });
  const sendCapability =
    capabilityOverride ?? normalizeDelayedCapability(scheduledCapabilityData);
  const sendOutcomeUnknown =
    activeTabKey !== '' && unknownOutcomeTabs.has(activeTabKey);

  const needsSenderResolution = Boolean(initialDraft?.from?.email && !initialDraft?.identityId);
  const senderIdentities = (() => {
    if (fetchedIdentities.length === 0) {
      return needsSenderResolution ? [] : identitiesProp ?? [];
    }
    const byEmail = new Map<string, { id: string; email: string; name?: string }>();
    for (const identity of fetchedIdentities) {
      byEmail.set(identity.email.toLowerCase(), identity);
    }
    for (const identity of identitiesProp ?? []) {
      const key = identity.email.toLowerCase();
      const existing = byEmail.get(key);
      if (existing && !existing.name && identity.name) {
        byEmail.set(key, { ...existing, name: identity.name });
      }
    }
    return [...byEmail.values()];
  })();
  const effectiveIdentityId = selectedIdentityId ?? senderIdentities[0]?.id;
  const senderResolutionPending =
    needsSenderResolution && Boolean(identitiesLoading);

  useEffect(() => {
    if (signatures.length > 0) {
      const defaultSig = signatures.find((s) => s.isDefault);
      setSelectedSignatureId(defaultSig?.id || signatures[0]!.id);
    } else {
      setSelectedSignatureId(null);
    }
  }, [signatures]);

  const editor = useEditor({
    extensions: composeExtensions,
    content: '',
    immediatelyRender: false,
    editorProps: {
      attributes: {
        class: cn(
          'prose prose-sm max-w-none p-4 focus:outline-none max-md:p-3',
          mode === 'inline' ? 'min-h-[180px]' : 'min-h-[300px] max-md:min-h-[220px]'
        ),
      },
      handlePaste: (_view, event) => {
        const html = event.clipboardData?.getData?.('text/html') ?? '';
        if (html && containsPastedDataImage(html)) {
          if (!htmlInsertRef.current(html)) return false;
          event.preventDefault();
          return true;
        }
        const files = clipboardImageFiles(event);
        if (files.length > 0) {
          event.preventDefault();
          inlineImageInsertRef.current(files);
          return true;
        }
        if (!html || !htmlInsertRef.current(html)) return false;
        event.preventDefault();
        return true;
      },
      handleDrop: (_view, event) => {
        const files = Array.from(event.dataTransfer?.files ?? []).filter((file) =>
          file.type.startsWith('image/')
        );
        if (files.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          inlineImageInsertRef.current(files);
          return true;
        }
        const html = event.dataTransfer?.getData?.('text/html') ?? '';
        if (!html || !htmlInsertRef.current(html)) return false;
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
      transformPastedHTML: (html) => stripUnsafeInlineImageTags(html),
    },
  });
  editorRef.current = editor;

  useEffect(() => {
    if (!editor || !open) {
      hydratedAttachmentsRef.current = null;
      hydratedRowsRef.current = [];
      setSelectedTemplateId(null);
      setTemplateVariableValues((current) =>
        Object.keys(current).length === 0 ? current : {}
      );
      setActiveTabKey('');
      setScheduledSend(false);
      setScheduledDate('');
      setScheduledTime('');
      setRequestReadReceipt(false);
      setShowAdvanced(false);
      setIsMinimized(false);
      return;
    }

    // A parent rerender recreates `initialDraft` and a save changes its id, so
    // the key must not follow the server id: it is the tab (or the draft the
    // composer was opened with) that identifies the opening. Applying a
    // snapshot again would restore the text and the attachments the user just
    // changed.
    const hydrationKey = `${tabId ?? initialDraft?.id ?? ''}:${
      replyTo ? 'reply' : forwardFrom ? 'forward' : 'blank'
    }`;
    if (hydratedAttachmentsRef.current === hydrationKey) return;
    hydratedAttachmentsRef.current = hydrationKey;
    setSelectedTemplateId(null);
    setTemplateVariableValues({});
    setScheduledSend(false);
    setScheduledDate('');
    setScheduledTime('');
    setRequestReadReceipt(false);
    setShowAdvanced(false);
    setIsMinimized(false);
    resolvedDraftFromRef.current = null;

    const nextTabKey = tabId ?? `draft_${Date.now()}`;
    tabIdRef.current = nextTabKey;
    setActiveTabKey(nextTabKey);
    sessionIdRef.current += 1;
    pendingAttachmentCountRef.current = 0;
    pendingAttachmentBytesRef.current = 0;
    isDirtyRef.current = false;
    setSelectedIdentityId(initialDraft?.identityId);
    const sourceAttachments =
      initialDraft?.attachments ?? replyTo?.attachments ?? forwardFrom?.attachments ?? [];
    const sourceHtml = initialDraft?.html ?? replyTo?.body ?? forwardFrom?.body ?? '';
    const restoredRows = sourceAttachments.map((attachment, index) => {
      // The row identity survives a reopening of the tab, so a save can still
      // map its answer onto this row after the draft was replaced.
      const id = attachment.clientId ?? `${index}-${attachment.blobId ?? 'attachment'}`;
      return { ...attachment, id, clientId: id };
    });
    const previewRows = attachInlineImagePreviews(sourceHtml, restoredRows);

    let fields: ComposerFields = {
      to: '',
      cc: '',
      bcc: '',
      showCc: false,
      showBcc: false,
      subject: '',
    };

    suppressDirtyRef.current = true;
    if (initialDraft) {
      fields = {
        to: initialDraft.to?.join(', ') || '',
        cc: initialDraft.cc?.join(', ') || '',
        bcc: initialDraft.bcc?.join(', ') || '',
        showCc: Boolean(initialDraft.cc?.length),
        showBcc: Boolean(initialDraft.bcc?.length),
        subject: initialDraft.subject || '',
      };
      setDraftId(initialDraft.id);
      if (initialDraft.html) {
        const annotatedHtml = annotateInlineImageCids(initialDraft.html, previewRows);
        editor.commands.setContent(removeSignatureFromHtml(annotatedHtml, signatures));
      }
    } else if (replyTo) {
      fields.to = (replyTo.recipients?.length ? replyTo.recipients : [replyTo.from.email]).join(
        ', '
      );
      fields.subject = replyTo.subject.startsWith('Re:')
        ? replyTo.subject
        : `Re: ${replyTo.subject}`;
      const quoted = annotateInlineImageCids(replyTo.body, previewRows);
      editor.commands.setContent(`<blockquote>${quoted}</blockquote>`);
    } else if (forwardFrom) {
      fields.subject = forwardFrom.subject.startsWith('Fwd:')
        ? forwardFrom.subject
        : `Fwd: ${forwardFrom.subject}`;
      const quoted = annotateInlineImageCids(forwardFrom.body, previewRows);
      editor.commands.setContent(`<p></p><blockquote>${quoted}</blockquote>`);
      setForwardQuoteExpanded(false);
    } else {
      setDraftId(undefined);
      editor.commands.setContent('');
    }

    setTo(fields.to);
    setCc(fields.cc);
    setBcc(fields.bcc);
    setShowCc(fields.showCc);
    setShowBcc(fields.showBcc);
    setSubject(fields.subject);
    fieldsBaselineRef.current = fieldsSignature(fields);
    hydratedFieldsRef.current = fields;
    hydratedHtmlRef.current = editor.getHTML();
    requestAnimationFrame(() => {
      suppressDirtyRef.current = false;
    });
    setIsDirty(false);

    hydratedRowsRef.current = previewRows;
    attachmentsRef.current = previewRows;
    draftStateRef.current = { ...draftStateRef.current, attachments: previewRows };
    setAttachments(previewRows);
    didInitRef.current = true;
  }, [initialDraft, replyTo, forwardFrom, editor, open, signatures, tabId]);

  const initialFromEmail = initialDraft?.from?.email;

  useEffect(() => {
    if (
      !open ||
      !initialDraft ||
      initialDraft.identityId ||
      !initialFromEmail ||
      identitiesLoading
    ) {
      return;
    }

    const resolutionKey = `${tabId ?? initialDraft.id ?? ''}:${initialFromEmail.toLowerCase()}`;
    if (resolvedDraftFromRef.current === resolutionKey) return;
    resolvedDraftFromRef.current = resolutionKey;

    const match = fetchedIdentities.find(
      (identity) => identity.email.toLowerCase() === initialFromEmail.toLowerCase()
    );
    if (match) {
      setSelectedIdentityId(match.id);
    } else {
      setSelectedIdentityId(undefined);
      toast.error(t('senderIdentityUnavailable'));
    }
  }, [
    open,
    initialDraft,
    initialFromEmail,
    identitiesLoading,
    fetchedIdentities,
    tabId,
    t,
  ]);

  useEffect(() => {
    if (!open || mode !== 'inline') return;
    const frame = requestAnimationFrame(() => {
      composerRef.current?.scrollIntoView({ block: 'start' });
      composerRef.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [forwardFrom, mode, open, replyTo]);

  useEffect(() => {
    onDraftSavedRef.current = onDraftSaved;
  }, [onDraftSaved]);

  useEffect(() => {
    draftStateRef.current = {
      draftId,
      to,
      cc,
      bcc,
      showCc,
      showBcc,
      subject,
      identityId: effectiveIdentityId,
      attachments,
    };
  }, [draftId, to, cc, bcc, showCc, showBcc, subject, effectiveIdentityId, attachments]);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  /** Marks the composer dirty and records that a save would be out of date. */
  const markDirty = useCallback(() => {
    revisionRef.current += 1;
    isDirtyRef.current = true;
    setIsDirty(true);
  }, []);

  const applyTemplate = useCallback(
    (template: ComposeEmailTemplate, values: Record<string, string>) => {
      if (!editor) return;
      setSubject(substituteTemplateVariables(template.subject, values));
      editor.commands.setContent(
        templateBodyToHtml(substituteTemplateVariables(template.body, values))
      );
      markDirty();
    },
    [editor, markDirty]
  );

  const handleTemplateSelect = (templateId: string) => {
    if (!templateId) {
      setSelectedTemplateId(null);
      setTemplateVariableValues({});
      return;
    }
    const template = templates.find((entry) => entry.id === templateId);
    if (!template) return;
    setSelectedTemplateId(templateId);
    setTemplateVariableValues({});
  };

  const handleTemplateVariableChange = (name: string, value: string) => {
    setTemplateVariableValues((current) => ({ ...current, [name]: value }));
  };

  const handleIdentityChange = (value: string) => {
    setSelectedIdentityId(value);
    markDirty();
  };

  useEffect(() => {
    if (!editor) return;
    const handleUpdate = () => {
      if (suppressDirtyRef.current) return;
      markDirty();
    };
    editor.on('update', handleUpdate);
    return () => {
      editor.off('update', handleUpdate);
    };
  }, [editor, markDirty]);

  useEffect(() => {
    if (!didInitRef.current || !open) return;
    if (fieldsSignature({ to, cc, bcc, showCc, showBcc, subject }) === fieldsBaselineRef.current) {
      return;
    }
    markDirty();
  }, [to, cc, bcc, subject, showCc, showBcc, open, markDirty]);

  const performSave = useCallback(async (): Promise<SaveDraftResult> => {
    if (deleteInProgressRef.current || senderResolutionPending) return { status: 'stale' };
    if (!editor) return { status: 'empty' };

    const state = draftStateRef.current;
    const session = sessionIdRef.current;
    const tabId = tabIdRef.current;
    const toList = parseEmailList(state.to);
    const ccList = state.showCc ? parseEmailList(state.cc) : [];
    const bccList = state.showBcc ? parseEmailList(state.bcc) : [];

    if (toList.length === 0 && !state.subject && !editor.getHTML()) {
      return { status: 'empty' };
    }

    // The response describes this snapshot: its attachment references line up
    // with `sent`, not with whatever the user changes while the request runs.
    const snapshotHtml = removeSignatureFromHtml(editor.getHTML(), signatures);
    const prepared = prepareOutgoingInlineImages(snapshotHtml, state.attachments);
    const sent = prepared.attachments;
    const revision = revisionRef.current;
    const threading = {
      ...(initialDraft?.inReplyTo ?? replyTo?.inReplyTo
        ? { inReplyTo: initialDraft?.inReplyTo ?? replyTo?.inReplyTo }
        : {}),
      ...((initialDraft?.references ?? replyTo?.references)?.length
        ? { references: initialDraft?.references ?? replyTo?.references }
        : {}),
    };
    let reopened = false;

    setSaving(true);
    try {
      const html = snapshotHtml;
      const outgoingHtml = prepared.html;

      const res = await fetch('/api/mail/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getCsrfHeader() },
        body: JSON.stringify({
          id: state.draftId,
          to: toList,
          cc: ccList,
          bcc: bccList,
          subject: state.subject,
          html: outgoingHtml,
          identityId: state.identityId,
          attachments: draftAttachmentPayload(sent),
          ...threading,
        }),
      });

      if (!res.ok) {
        if (sessionIdRef.current !== session) return { status: 'stale' };

        const errorData = await res.json().catch(() => ({}));
        const errorMessage = errorData.message || errorData.error || t('draftSaveError');
        console.error('Failed to save draft:', errorMessage, errorData);
        toast.error(t('draftSaveError'), {
          description: errorMessage,
          duration: 5000,
        });
        return { status: 'failed' };
      }

      const data = (await res.json()) as { id: string; attachments?: DraftAttachment[] };
      const draft: SavedDraft = { id: data.id, attachments: data.attachments ?? [] };
      const previewReplacements = previewSourceReplacements(sent, draft.attachments);
      const refreshedHtml = refreshInlinePreviewSources(html, previewReplacements);
      const tabAttachments = applySavedAttachments(sent, sent, draft.attachments);
      const savedTab: SavedDraftTab = {
        tabId,
        id: draft.id,
        to: state.to,
        cc: state.showCc ? state.cc : '',
        bcc: state.showBcc ? state.bcc : '',
        showCc: state.showCc,
        showBcc: state.showBcc,
        subject: state.subject,
        html: refreshedHtml,
        identityId: state.identityId,
        attachments: tabAttachments,
        ...threading,
      };

      if (sessionIdRef.current !== session) {
        // Another draft is open, but the server already replaced this one: its
        // tab has to follow the replacement or it would keep a dead draft id.
        onDraftSavedRef.current?.(savedTab);

        if (tabIdRef.current !== tabId) return { status: 'stale' };
        reopened = true;
      }

      // The reference swap is written into the request state as well, because the
      // next save reads it before React has rendered this response.
      const live = draftStateRef.current;
      const prunedLive = pruneUnreferencedInlineAttachments(editor.getHTML(), live.attachments);
      const attachments = reopened
        ? mergeReopenedAttachments(tabAttachments, hydratedRowsRef.current, prunedLive)
        : applySavedAttachments(prunedLive, sent, draft.attachments);
      attachmentsRef.current = attachments;

      if (reopened) {
        const hydrated = hydratedFieldsRef.current;
        const cc = restorePair(
          { value: live.cc, shown: live.showCc },
          hydrated ? { value: hydrated.cc, shown: hydrated.showCc } : null,
          { value: savedTab.cc, shown: savedTab.showCc }
        );
        const bcc = restorePair(
          { value: live.bcc, shown: live.showBcc },
          hydrated ? { value: hydrated.bcc, shown: hydrated.showBcc } : null,
          { value: savedTab.bcc, shown: savedTab.showBcc }
        );
        const restored: ComposerFields = {
          to: restoreUnchanged(live.to, hydrated?.to, savedTab.to),
          cc: cc.value,
          bcc: bcc.value,
          showCc: cc.shown,
          showBcc: bcc.shown,
          subject: restoreUnchanged(live.subject, hydrated?.subject, savedTab.subject),
        };
        const bodyUntouched = hydratedHtmlRef.current === editor.getHTML();

        draftStateRef.current = { ...live, ...restored, draftId: draft.id, attachments };
        setDraftId(draft.id);
        setTo(restored.to);
        setCc(restored.cc);
        setBcc(restored.bcc);
        setShowCc(restored.showCc);
        setShowBcc(restored.showBcc);
        setSubject(restored.subject);
        fieldsBaselineRef.current = fieldsSignature(restored);

        if (bodyUntouched) {
          suppressDirtyRef.current = true;
          editor.commands.setContent(removeSignatureFromHtml(savedTab.html, signatures));
          requestAnimationFrame(() => {
            suppressDirtyRef.current = false;
          });
        }
      } else {
        draftStateRef.current = { ...live, draftId: draft.id, attachments };
        setDraftId(draft.id);
      }

      if (previewReplacements.size > 0) {
        const suppressed = suppressDirtyRef.current;
        suppressDirtyRef.current = true;
        const changed = refreshEditorInlineImageSources(editor, previewReplacements);
        if (changed && !suppressed) {
          requestAnimationFrame(() => {
            suppressDirtyRef.current = false;
          });
        } else if (!changed) {
          suppressDirtyRef.current = suppressed;
        }
      }

      setAttachments((prev) => {
        const pruned = pruneUnreferencedInlineAttachments(editor.getHTML(), prev);
        const next = reopened
          ? mergeReopenedAttachments(tabAttachments, hydratedRowsRef.current, pruned)
          : applySavedAttachments(pruned, sent, draft.attachments);
        attachmentsRef.current = next;
        draftStateRef.current = { ...draftStateRef.current, attachments: next };
        return next;
      });
      onDraftSavedRef.current?.(savedTab);
      if (!reopened && revisionRef.current === revision) {
        isDirtyRef.current = false;
        setIsDirty(false);
      }
      return { status: 'saved', draft };
    } catch (error) {
      console.error('Failed to save draft:', error);
      const errorMessage = error instanceof Error ? error.message : t('draftSaveError');
      toast.error(t('draftSaveError'), {
        description: errorMessage,
        duration: 5000,
      });
      return { status: 'failed' };
    } finally {
      setSaving(false);
    }
  }, [editor, signatures, getCsrfHeader, t, initialDraft, replyTo]);

  /**
   * Saves run one at a time; a caller arriving mid-request joins the running
   * save instead of replacing the draft that request is addressing.
   */
  const performSaveRef = useRef(performSave);
  useEffect(() => {
    performSaveRef.current = performSave;
  }, [performSave]);

  const saveQueueRef = useRef<ReturnType<typeof createSaveQueue<SaveDraftResult>> | null>(null);
  if (!saveQueueRef.current) {
    saveQueueRef.current = createSaveQueue(() => performSaveRef.current(), {
      hasPendingChanges: () => isDirtyRef.current,
      isFinal: (result) => result.status === 'failed' || result.status === 'stale',
    });
  }

  const saveDraft = useCallback((): Promise<SaveDraftResult> => {
    return saveQueueRef.current!.run();
  }, []);

  useEffect(() => {
    saveDraftRef.current = saveDraft;
  }, [saveDraft]);

  const handleDeleteDraft = async () => {
    if (sendInProgressRef.current || deleteInProgressRef.current) return;
    deleteInProgressRef.current = true;
    setDeleting(true);
    try {
      await saveQueueRef.current?.wait();
      const id = draftStateRef.current.draftId;
      if (id) {
        const csrfToken = await getCsrfToken();
        const res = await fetch(`/api/mail/drafts?id=${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: csrfToken ? { 'x-csrf-token': csrfToken } : {},
        });
        if (!res.ok) {
          toast.error(t('draftDeleteError'));
          return;
        }
      }
      isDirtyRef.current = false;
      setIsDirty(false);
      onDraftDeleted?.(tabIdRef.current);
      onClose();
    } catch (error) {
      console.error('Failed to delete draft:', error);
      toast.error(t('draftDeleteError'));
    } finally {
      deleteInProgressRef.current = false;
      setDeleting(false);
    }
  };

  useEffect(() => {
    if (!open || !editor) return;

    const interval = setInterval(() => {
      // A send owns the draft until it is done: a save replacing it would change
      // the id and the attachment references the send is addressing.
      if (
        isDirty &&
        !sendInProgressRef.current &&
        !deleteInProgressRef.current &&
        !senderResolutionPending
      ) {
        saveDraft();
      }
    }, 10000);

    return () => clearInterval(interval);
  }, [open, editor, saveDraft, isDirty, senderResolutionPending]);

  /**
   * Shows the Undo Send toast with its two actions.
   *
   * Args:
   *   seconds: Undo window shown to the user.
   *   onUndo: Cancels the pending send.
   *   onSendNow: Releases the pending send immediately.
   */
  const showUndoToast = (
    seconds: number,
    onUndo: () => void,
    onSendNow: () => void,
  ) => {
    toast.success(t('undoSendToast', { seconds }), {
      duration: seconds * 1000 + 1000,
      action: { label: t('sendNow'), onClick: onSendNow },
      cancel: { label: t('undoSend'), onClick: onUndo },
    });
  };

  /**
   * Cancels a server-held submission from the undo toast.
   *
   * Args:
   *   submissionId: Id of the held EmailSubmission.
   */
  const cancelScheduledSubmission = async (submissionId: string) => {
    if (undoActionStateRef.current.has(submissionId)) return;
    undoActionStateRef.current.set(submissionId, 'pending');
    try {
      const csrfToken = await getCsrfToken();
      const res = await fetch(
        `/api/mail/scheduled/${encodeURIComponent(submissionId)}/cancel`,
        {
          method: 'POST',
          headers: csrfToken ? { 'x-csrf-token': csrfToken } : {},
        },
      );
      if (!res.ok) throw new Error('Failed to cancel scheduled message');
      toast.success(t('undoSendCanceled'));
      refreshScheduledViews();
      undoActionStateRef.current.set(submissionId, 'done');
    } catch (error) {
      console.error('Undo send error:', error);
      toast.error(t('undoSendCancelError'));
      undoActionStateRef.current.delete(submissionId);
    }
  };

  /**
   * Releases a server-held submission immediately from the undo toast.
   *
   * Args:
   *   submissionId: Id of the held EmailSubmission.
   */
  const sendScheduledSubmissionNow = async (submissionId: string) => {
    if (undoActionStateRef.current.has(submissionId)) return;
    undoActionStateRef.current.set(submissionId, 'pending');
    try {
      const csrfToken = await getCsrfToken();
      const res = await fetch(
        `/api/mail/scheduled/${encodeURIComponent(submissionId)}/send-now`,
        {
          method: 'POST',
          headers: csrfToken ? { 'x-csrf-token': csrfToken } : {},
        },
      );
      if (!res.ok) throw new Error('Failed to send scheduled message now');
      toast.success(t('sent'));
      refreshScheduledViews();
      undoActionStateRef.current.set(submissionId, 'done');
    } catch (error) {
      console.error('Send now error:', error);
      toast.error(t('sendNowError'));
      undoActionStateRef.current.delete(submissionId);
    }
  };

  /**
   * Holds an immediate send on the client when FUTURERELEASE is unavailable.
   *
   * A beforeunload listener warns while the window is open so closing the tab
   * does not silently drop the message.
   *
   * Args:
   *   seconds: Undo window in seconds.
   *
   * Returns:
   *   `sent` when the window expires or the user sends now, `canceled` when
   *   the user cancels or the composer unmounts.
   */
  const waitForClientUndo = (seconds: number): Promise<'sent' | 'canceled'> =>
    new Promise((resolve) => {
      let settled = false;
      const beforeUnload = (event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = '';
      };
      const finish = (outcome: 'sent' | 'canceled') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('beforeunload', beforeUnload);
        pendingClientUndoRef.current = null;
        resolve(outcome);
      };
      const timer = setTimeout(() => finish('sent'), seconds * 1000);
      window.addEventListener('beforeunload', beforeUnload);
      pendingClientUndoRef.current = { abort: () => finish('canceled') };
      showUndoToast(
        seconds,
        () => {
          finish('canceled');
          toast.success(t('undoSendCanceled'));
        },
        () => finish('sent'),
      );
    });

  /**
   * Reports an unknown delivery outcome and blocks the regular resend action.
   *
   * The message may already be queued on the server, so the composer must stay
   * open with an explicit warning until the user checks Sent.
   */
  const reportSendOutcomeUnknown = (tabKey: string) => {
    setUnknownOutcomeTabs((previous) => {
      const next = new Set(previous);
      next.add(tabKey);
      return next;
    });
    const warningMessage = t('sendOutcomeUnknown');
    const warningToast = (toast as { warning?: (message: string) => void }).warning;
    if (typeof warningToast === 'function') warningToast(warningMessage);
    else toast.error(warningMessage);
  };

  const acknowledgeUnknownOutcome = () => {
    if (!activeTabKey) return;
    setUnknownOutcomeTabs((previous) => {
      if (!previous.has(activeTabKey)) return previous;
      const next = new Set(previous);
      next.delete(activeTabKey);
      return next;
    });
  };

  const handleSend = async () => {
    if (!editor || deleteInProgressRef.current || senderResolutionPending || sendOutcomeUnknown) return;

    const sendingTabKey = tabIdRef.current;
    const toList = parseEmailList(draftStateRef.current.to);
    if (toList.length === 0) {
      toast.error(t('noRecipient'));
      return;
    }

    for (const email of toList) {
      if (!validateEmail(email)) {
        toast.error(t('invalidEmail', { email }));
        return;
      }
    }

    if (!subject.trim()) {
      toast.error(t('subjectRequired'));
      return;
    }

    setSending(true);
    sendInProgressRef.current = true;
    const sendSession = sessionIdRef.current;
    let sendPostStarted = false;
    try {
      await saveQueueRef.current!.wait();
      if (sessionIdRef.current !== sendSession) return;

      const sendState = draftStateRef.current;

      let html = editor.getHTML();
      const selectedSignature = selectedSignatureId
        ? signatures.find((s) => s.id === selectedSignatureId)
        : null;
      if (selectedSignature) {
        const signatureValue = selectedSignature.content.trim();
        if (signatureValue) {
          const signatureHtml = signatureValue.replace(/\n/g, '<br>');
          const signatureDiv = `<div style="border-top: 1px solid #e0e0e0; padding-top: 10px;">${signatureHtml}</div>`;
          const trimmedHtml = html.trim();
          const hasContent =
            trimmedHtml && trimmedHtml !== '<p></p>' && !trimmedHtml.match(/^<p>\s*<\/p>$/i);
          if (!html.includes(signatureDiv)) {
            html += hasContent ? `<br><br>${signatureDiv}` : signatureDiv;
          }
        }
      }

      const inReplyTo = initialDraft?.inReplyTo ?? replyTo?.inReplyTo;
      const references = initialDraft?.references ?? replyTo?.references;
      const prepared = prepareOutgoingInlineImages(html, sendState.attachments);
      const body: any = {
        to: toList,
        cc: sendState.showCc ? parseEmailList(sendState.cc) : [],
        bcc: sendState.showBcc ? parseEmailList(sendState.bcc) : [],
        subject: sendState.subject,
        html: prepared.html,
        draftId: sendState.draftId,
        identityId: sendState.identityId,
        attachments: draftAttachmentPayload(prepared.attachments),
        requestReadReceipt,
        ...(inReplyTo ? { inReplyTo } : {}),
        ...(references?.length ? { references } : {}),
      };

      let capability = capabilityOverride ?? normalizeDelayedCapability(scheduledCapabilityData);
      let useClientUndo = false;
      if (!scheduledSend && undoSendSeconds > 0 && !capability) {
        // Never send without the undo window while the capability query is
        // still loading or after it failed; wait for the settled answer first.
        try {
          const refreshed = refetchCapability ? await refetchCapability() : null;
          capability = normalizeDelayedCapability(
            (refreshed as { data?: unknown } | null | undefined)?.data,
          );
        } catch {
          capability = null;
        }
      }

      if (scheduledSend) {
        if (!scheduledDate || !scheduledTime) {
          toast.error(t('scheduledDateTimeRequired'));
          return;
        }
        const sendAt = new Date(`${scheduledDate}T${scheduledTime}`);
        if (!(sendAt.getTime() > Date.now())) {
          toast.error(t('pasteDateError'));
          return;
        }
        if (capability && !capability.supported) {
          toast.error(t('scheduledSendUnavailableHint'));
          return;
        }
        if (
          capability?.supported &&
          capability.maxDelayedSend > 0 &&
          Math.ceil((sendAt.getTime() - Date.now()) / 1000) > capability.maxDelayedSend
        ) {
          toast.error(t('scheduledTooLate', { seconds: capability.maxDelayedSend }));
          return;
        }
        body.scheduledSend = {
          enabled: true,
          sendAt: sendAt.toISOString(),
        };
      } else if (undoSendSeconds > 0) {
        if (capability?.supported) {
          body.holdForSeconds = undoSendSeconds;
        } else {
          useClientUndo = true;
        }
      }

      if (useClientUndo) {
        const outcome = await waitForClientUndo(undoSendSeconds);
        if (outcome === 'canceled') {
          return;
        }
      }

      const postSend = async () => {
        const csrfToken = await getCsrfToken();
        return fetch('/api/mail/send', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
          },
          body: JSON.stringify(body),
        });
      };

      sendPostStarted = true;
      let res = await postSend();
      if (!res.ok) {
        const data = await readJsonObject(res);
        if (!data || data.code === 'send_outcome_unknown') {
          console.error('Send outcome unknown:', data);
          sendPostStarted = false;
          reportSendOutcomeUnknown(sendingTabKey);
          setSending(false);
          return;
        }
        const futureReleaseRejected =
          data.code === 'future_release_unsupported' ||
          data.code === 'submission_capability_missing';
        if (futureReleaseRejected) {
          setCapabilityOverride({
            supported: false,
            maxDelayedSend: 0,
            futureRelease: false,
            reason:
              data.code === 'submission_capability_missing'
                ? 'capability-missing'
                : 'future-release-unsupported',
          });
        }
        if (!scheduledSend && futureReleaseRejected && undoSendSeconds > 0) {
          if (!useClientUndo) {
            const outcome = await waitForClientUndo(undoSendSeconds);
            if (outcome === 'canceled') {
              sendPostStarted = false;
              return;
            }
          }
          delete body.holdForSeconds;
          res = await postSend();
          if (!res.ok) {
            const retryData = await readJsonObject(res);
            if (!retryData || retryData.code === 'send_outcome_unknown') {
              console.error('Send outcome unknown:', retryData);
              sendPostStarted = false;
              reportSendOutcomeUnknown(sendingTabKey);
              setSending(false);
              return;
            }
            const retryMessage = retryData.error || retryData.details || t('sendError');
            console.error('Send error:', retryMessage, retryData);
            sendPostStarted = false;
            toast.error(retryMessage);
            setSending(false);
            return;
          }
        } else {
          const errorMessage = futureReleaseRejected
            ? t('scheduledSendUnavailableHint')
            : data.code === 'delay_exceeds_maximum' && data.maxDelayedSend
              ? t('scheduledTooLate', { seconds: data.maxDelayedSend })
              : data.error || data.details || t('sendError');
          console.error('Send error:', errorMessage, data);
          sendPostStarted = false;
          toast.error(errorMessage);
          setSending(false);
          return;
        }
      }

      const responseData = await readJsonObject(res);
      sendPostStarted = false;
      if (!responseData) {
        console.error('Send outcome unknown: unreadable response');
        reportSendOutcomeUnknown(sendingTabKey);
        setSending(false);
        return;
      }
      saveContactsInBackground([
        sendState.to,
        sendState.showCc ? sendState.cc : '',
        sendState.showBcc ? sendState.bcc : '',
      ]);
      let showedUndoToast = false;
      if (responseData.scheduled) {
        toast.success(
          t('scheduledSuccess', { date: new Date(responseData.sendAt).toLocaleString() })
        );
        refreshScheduledViews();
        onDraftSent?.(sendingTabKey);
        if (sessionIdRef.current === sendSession) onClose();
        setSending(false);
        return;
      }
      if (responseData.undoHoldApplied && responseData.submissionId) {
        const submissionId = String(responseData.submissionId);
        showUndoToast(
          Number(responseData.holdForSeconds) || undoSendSeconds,
          () => void cancelScheduledSubmission(submissionId),
          () => void sendScheduledSubmissionNow(submissionId),
        );
        showedUndoToast = true;
      }

      if (responseData.sentFolderMoveFailed) {
        const warningMessage = t('sentFolderMoveFailed');
        const warningToast = (toast as { warning?: (message: string) => void }).warning;
        if (typeof warningToast === 'function') warningToast(warningMessage);
        else toast.error(warningMessage);
      }
      if (!showedUndoToast) {
        toast.success(t('sent'));
      }
      onDraftSent?.(sendingTabKey);
      if (sessionIdRef.current === sendSession) onClose();
    } catch (error) {
      if (sendPostStarted) {
        console.error('Send outcome unknown:', error);
        reportSendOutcomeUnknown(sendingTabKey);
      } else {
        console.error('Send error:', error);
        const errorMessage = error instanceof Error ? error.message : t('sendError');
        toast.error(errorMessage);
      }
    } finally {
      sendInProgressRef.current = false;
      setSending(false);
    }
  };

  const readFileAsBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.split(',')[1];
        resolve(base64);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  };

  const appendAttachmentRows = (newRows: AttachmentFile[]) => {
    if (newRows.length === 0) return;
    attachmentsRef.current = [...attachmentsRef.current, ...newRows];
    draftStateRef.current = { ...draftStateRef.current, attachments: attachmentsRef.current };
    setAttachments((prev) => [...prev, ...newRows]);
  };

  const addFiles = async (files: File[], options: { inline?: boolean } = {}) => {
    const inline = options.inline === true;
    const session = sessionIdRef.current;
    const newAttachments: AttachmentFile[] = [];
    const insertedImages: Array<{
      type: 'image';
      attrs: { src: string; alt: string; cid: string };
    }> = [];
    const activeEditor = editorRef.current;
    const currentCounted = () =>
      activeEditor
        ? pruneUnreferencedInlineAttachments(activeEditor.getHTML(), attachmentsRef.current)
        : attachmentsRef.current;
    let reservedCount = 0;
    let reservedBytes = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const mime = (file.type || '').trim().toLowerCase();

        if (inline && !isAllowedInlineImageMime(mime)) {
          toast.error(t('inlineImageUnsupported', { filename: file.name || 'image' }));
          continue;
        }

        const exceedsSize = inline
          ? !isInlineImageSizeAllowed(file.size)
          : file.size > MAX_ATTACHMENT_BYTES;
        if (exceedsSize) {
          const maxBytes = inline ? MAX_INLINE_IMAGE_BYTES : MAX_ATTACHMENT_BYTES;
          toast.error(
            t('fileTooLarge', {
              filename: file.name,
              size: (maxBytes / 1024 / 1024).toFixed(0),
            })
          );
          continue;
        }

        const counted = currentCounted();
        const effectiveCount = counted.length + pendingAttachmentCountRef.current;
        const effectiveBytes =
          counted.reduce((total, attachment) => total + (attachment.size ?? 0), 0) +
          pendingAttachmentBytesRef.current;

        if (effectiveCount >= MAX_ATTACHMENT_COUNT) {
          toast.error(t('tooManyAttachments', { count: MAX_ATTACHMENT_COUNT }));
          break;
        }

        if (effectiveBytes + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
          toast.error(
            t('attachmentsTooLarge', { size: (MAX_ATTACHMENT_TOTAL_BYTES / 1024 / 1024).toFixed(0) })
          );
          break;
        }

        pendingAttachmentCountRef.current += 1;
        pendingAttachmentBytesRef.current += file.size;
        reservedCount += 1;
        reservedBytes += file.size;

        try {
          const data = await readFileAsBase64(file);
          // Another draft may have been opened while the file was read; a file
          // picked for one draft must not land in another.
          if (sessionIdRef.current !== session) return;
          const id = createAttachmentId();
          const filename = file.name || 'image';
          if (inline) {
            const contentId = createInlineContentId();
            const previewSrc = inlineImagePreviewSrc(mime, data);
            newAttachments.push({
              id,
              clientId: id,
              filename,
              size: file.size,
              data,
              mime,
              disposition: 'inline',
              contentId,
              previewSrc,
            });
            insertedImages.push({
              type: 'image',
              attrs: { src: previewSrc, alt: filename, cid: contentId },
            });
          } else {
            newAttachments.push({
              id,
              clientId: id,
              filename,
              size: file.size,
              data,
              mime: file.type || 'application/octet-stream',
            });
          }
        } catch (error) {
          if (sessionIdRef.current === session) {
            pendingAttachmentCountRef.current = Math.max(
              0,
              pendingAttachmentCountRef.current - 1
            );
            pendingAttachmentBytesRef.current = Math.max(
              0,
              pendingAttachmentBytesRef.current - file.size
            );
          }
          reservedCount -= 1;
          reservedBytes -= file.size;
          console.error('Error reading file:', error);
          toast.error(t('fileReadError', { filename: file.name }));
        }
      }

      if (newAttachments.length > 0) {
        appendAttachmentRows(newAttachments);
        if (insertedImages.length > 0) {
          editor?.chain().focus().insertContent(insertedImages).run();
        }
        markDirty();
      }
    } finally {
      if (sessionIdRef.current === session) {
        pendingAttachmentCountRef.current = Math.max(
          0,
          pendingAttachmentCountRef.current - reservedCount
        );
        pendingAttachmentBytesRef.current = Math.max(
          0,
          pendingAttachmentBytesRef.current - reservedBytes
        );
      }
    }
  };

  const insertPastedHtml = (html: string): boolean => {
    const activeEditor = editorRef.current;
    if (!activeEditor) return false;
    const counted = pruneUnreferencedInlineAttachments(
      activeEditor.getHTML(),
      attachmentsRef.current
    );
    let totalBytes =
      counted.reduce((total, attachment) => total + (attachment.size ?? 0), 0) +
      pendingAttachmentBytesRef.current;
    let count = counted.length + pendingAttachmentCountRef.current;
    let countLimitReached = false;
    let totalLimitReached = false;
    const prepared = preparePastedHtmlInlineImages(html, {
      acceptImage: (image) => {
        if (!isAllowedInlineImageMime(image.mime)) {
          toast.error(t('inlineImageUnsupported', { filename: image.filename }));
          return false;
        }
        if (!isInlineImageSizeAllowed(image.size)) {
          toast.error(
            t('fileTooLarge', {
              filename: image.filename,
              size: (MAX_INLINE_IMAGE_BYTES / 1024 / 1024).toFixed(0),
            })
          );
          return false;
        }
        if (count >= MAX_ATTACHMENT_COUNT) {
          if (!countLimitReached) {
            toast.error(t('tooManyAttachments', { count: MAX_ATTACHMENT_COUNT }));
            countLimitReached = true;
          }
          return false;
        }
        if (totalBytes + image.size > MAX_ATTACHMENT_TOTAL_BYTES) {
          if (!totalLimitReached) {
            toast.error(
              t('attachmentsTooLarge', {
                size: (MAX_ATTACHMENT_TOTAL_BYTES / 1024 / 1024).toFixed(0),
              })
            );
            totalLimitReached = true;
          }
          return false;
        }
        totalBytes += image.size;
        count += 1;
        return true;
      },
    });
    if (!prepared.changed) return false;

    const newRows: AttachmentFile[] = prepared.images.map((image) => {
      const id = createAttachmentId();
      return {
        id,
        clientId: id,
        filename: image.filename,
        size: image.size,
        data: image.base64,
        mime: image.mime,
        disposition: 'inline',
        contentId: image.contentId,
        previewSrc: image.previewSrc,
      };
    });
    appendAttachmentRows(newRows);
    if (hasVisibleHtml(prepared.html)) {
      activeEditor.chain().focus().insertContent(prepared.html).run();
    }
    markDirty();
    return true;
  };
  htmlInsertRef.current = insertPastedHtml;

  /**
   * Adds picked files one batch at a time.
   *
   * A drop and a dialog pick can arrive together, and each would otherwise
   * count the limits against the list the other one is about to replace.
   *
   * Args:
   *   files: Files the user picked or dropped.
   */
  const handleFileSelect = (files: FileList | null): Promise<void> => {
    if (!files || files.length === 0) return Promise.resolve();

    const picked = Array.from(files);
    fileAddQueueRef.current = fileAddQueueRef.current
      .then(() => addFiles(picked))
      .catch(() => {});
    return fileAddQueueRef.current;
  };

  const handleInlineImageFiles = (files: File[]): Promise<void> => {
    if (files.length === 0) return Promise.resolve();

    fileAddQueueRef.current = fileAddQueueRef.current
      .then(() => addFiles(files, { inline: true }))
      .catch(() => {});
    return fileAddQueueRef.current;
  };
  inlineImageInsertRef.current = (files: File[]) => {
    void handleInlineImageFiles(files);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void handleFileSelect(e.target.files);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleImageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void handleInlineImageFiles(Array.from(e.target.files ?? []));
    if (imageInputRef.current) {
      imageInputRef.current.value = '';
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (e.nativeEvent.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    handleFileSelect(e.dataTransfer.files);
  };

  const removeAttachment = (id: string) => {
    attachmentsRef.current = attachmentsRef.current.filter((att) => att.id !== id);
    draftStateRef.current = { ...draftStateRef.current, attachments: attachmentsRef.current };
    setAttachments(attachmentsRef.current);
    markDirty();
  };

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };

  const visibleAttachments = attachments.filter((attachment) => attachment.disposition !== 'inline');

  const handleClose = async () => {
    if (
      sendInProgressRef.current ||
      deleteInProgressRef.current ||
      senderResolutionPending
    ) {
      return;
    }

    let result = await saveDraft();

    if (result.status === 'empty') {
      onClose();
      return;
    }

    if (result.status === 'saved' && isDirtyRef.current) {
      result = await saveDraft();
    }

    if (result.status === 'stale') return;

    // A failed save, or a revision still unsaved, keeps the editor open: the
    // text and the files exist only in the browser at this point.
    if (result.status !== 'saved' || isDirtyRef.current) return;

    const snapshot = draftStateRef.current;
    if (onMinimize && (snapshot.to || snapshot.subject || editor?.getHTML())) {
      onMinimize({
        tabId: tabIdRef.current,
        id: result.draft.id,
        to: snapshot.to,
        cc: snapshot.showCc ? snapshot.cc : '',
        bcc: snapshot.showBcc ? snapshot.bcc : '',
        showCc: snapshot.showCc,
        showBcc: snapshot.showBcc,
        subject: snapshot.subject,
        html: editor?.getHTML() || '',
        identityId: snapshot.identityId,
        attachments: snapshot.attachments,
        ...(initialDraft?.inReplyTo ?? replyTo?.inReplyTo
          ? { inReplyTo: initialDraft?.inReplyTo ?? replyTo?.inReplyTo }
          : {}),
        ...((initialDraft?.references ?? replyTo?.references)?.length
          ? { references: initialDraft?.references ?? replyTo?.references }
          : {}),
      });
    } else {
      onClose();
    }
  };

  if (!editor) return null;

  if (!open) return null;

  return (
    <div
      ref={composerRef}
      data-inline-composer={mode === 'inline' ? '' : undefined}
      className={cn(
        'flex scroll-mt-4 flex-col border-border bg-background transition-[transform,opacity] duration-200',
        mode === 'inline'
          ? 'min-h-[360px] border-t'
          : cn(
              'fixed z-50 rounded-overlay border shadow-overlay',
              isExpanded
                ? 'inset-4 max-md:inset-0 max-md:rounded-none'
                : isMinimized
                  ? 'bottom-4 right-4 h-12 w-80 overflow-hidden max-md:bottom-0 max-md:left-0 max-md:right-0 max-md:w-full max-md:rounded-none'
                  : 'bottom-4 right-4 max-h-[calc(100dvh-2rem)] w-[min(600px,calc(100vw-2rem))] max-md:inset-0 max-md:w-auto max-md:rounded-none'
            )
      )}
      role={mode === 'floating' ? 'dialog' : 'region'}
      aria-modal={mode === 'floating' ? 'true' : undefined}
      aria-label={replyTo ? t('replyTitle') : forwardFrom ? t('forwardTitle') : t('newMessage')}
    >
      {/* Floating panel header */}
      <div className={cn(
        'flex flex-shrink-0 items-center gap-2 border-b px-4 py-3',
        mode === 'inline' ? 'bg-surface-subtle' : 'rounded-t-overlay bg-surface-subtle max-md:rounded-none'
      )}>
        <span className="flex-1 text-sm font-semibold truncate">
          {replyTo ? t('replyTitle') : forwardFrom ? t('forwardTitle') : t('newMessage')}
        </span>
        {mode === 'floating' && (
          <button
            type="button"
            onClick={() => setIsMinimized(!isMinimized)}
            className="flex h-8 w-8 items-center justify-center rounded-control transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary max-md:h-10 max-md:w-10"
            aria-label={isMinimized ? t('restoreSize') : t('minimize')}
          >
            <Minimize2 className="h-3.5 w-3.5 text-muted-foreground" />
          </button>
        )}
        {mode === 'floating' && (
          <button
            type="button"
            onClick={() => setIsExpanded(!isExpanded)}
            className="flex h-8 w-8 items-center justify-center rounded-control transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary max-md:hidden"
            aria-label={isExpanded ? t('restoreSize') : t('expandFullscreen')}
          >
            <Maximize2 className="h-3.5 w-3.5 text-muted-foreground" />
          </button>
        )}
        <button
          type="button"
          onClick={handleClose}
          className="flex h-8 w-8 items-center justify-center rounded-control transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary max-md:h-10 max-md:w-10"
          aria-label={tCommon('close')}
        >
          <X className="h-3.5 w-3.5 text-muted-foreground" />
        </button>
      </div>
      <div className="flex-1 overflow-auto space-y-4 p-4 max-md:space-y-2 max-md:p-3">
        <div>
          {senderIdentities.length > 0 && (
            <div className="mb-2 flex items-center gap-2">
              <label htmlFor="compose-from" className="text-sm text-muted-foreground">
                {t('fromLabel')}
              </label>
              <select
                id="compose-from"
                aria-label={t('fromLabel')}
                value={effectiveIdentityId ?? ''}
                onChange={(event) => handleIdentityChange(event.target.value)}
                className="min-w-0 flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                {senderIdentities.map((identity) => (
                  <option key={identity.id} value={identity.id}>
                    {identity.name
                      ? `${identity.name} <${identity.email}>`
                      : identity.email}
                  </option>
                ))}
              </select>
            </div>
          )}
          <ContactAutocomplete
            value={to}
            onChange={setTo}
            placeholder={t('toPlaceholder')}
            className="mb-2"
            multiple
          />
          {showCc && (
            <ContactAutocomplete
              value={cc}
              onChange={setCc}
              placeholder={t('ccPlaceholder')}
              className="mb-2"
              multiple
            />
          )}
          {showBcc && (
            <ContactAutocomplete
              value={bcc}
              onChange={setBcc}
              placeholder={t('bccPlaceholder')}
              className="mb-2"
              multiple
            />
          )}
          <div className="flex gap-2 text-sm max-md:text-xs">
            <button
              type="button"
              onClick={() => setShowCc(!showCc)}
              className="text-primary hover:underline"
            >
              {showCc ? t('hide') : t('cc')}
            </button>
            <button
              type="button"
              onClick={() => setShowBcc(!showBcc)}
              className="text-primary hover:underline"
            >
              {showBcc ? t('hide') : t('bcc')}
            </button>
          </div>
        </div>
        <Input
          placeholder={t('subjectPlaceholder')}
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          className="max-md:text-sm"
        />
        {templates.length > 0 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="compose-template" className="text-sm text-muted-foreground max-md:text-xs">
                {t('templateLabel')}
              </label>
              <select
                id="compose-template"
                value={selectedTemplateId ?? ''}
                onChange={(e) => handleTemplateSelect(e.target.value)}
                className="rounded-md border border-input bg-background px-3 py-2 text-sm max-md:text-xs"
              >
                <option value="">{t('noTemplate')}</option>
                {templates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name}
                  </option>
                ))}
              </select>
              {selectedTemplate && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => applyTemplate(selectedTemplate, templateVariableValues)}
                  className="max-md:text-xs"
                >
                  {t('insertTemplate')}
                </Button>
              )}
            </div>
            {selectedTemplate && templateVariables.length > 0 && (
              <div className="space-y-2 rounded-control border border-border bg-surface-subtle p-2">
                <div className="text-sm font-medium max-md:text-xs">
                  {t('templateVariables')}
                </div>
                {templateVariables.map((variable) => (
                  <Input
                    key={variable}
                    aria-label={variable}
                    placeholder={t('templateVariablePlaceholder', { name: variable })}
                    value={templateVariableValues[variable] ?? ''}
                    onChange={(e) => handleTemplateVariableChange(variable, e.target.value)}
                    className="max-md:text-sm"
                  />
                ))}
              </div>
            )}
          </div>
        )}
        {signatures.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">{t('signatureLabel')}</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="max-md:text-xs">
                  {selectedSignatureId
                    ? signatures.find((s) => s.id === selectedSignatureId)?.name || t('noSignature')
                    : t('noSignature')}
                  <ChevronDown className="ml-2 h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem onClick={() => setSelectedSignatureId(null)}>
                  {t('noSignature')}
                </DropdownMenuItem>
                {signatures.map((sig) => (
                  <DropdownMenuItem
                    key={sig.id}
                    onClick={() => setSelectedSignatureId(sig.id)}
                    className={selectedSignatureId === sig.id ? 'bg-accent' : ''}
                  >
                    <div className="flex items-center gap-2">
                      <span>{sig.name}</span>
                      {sig.isDefault && (
                        <span className="text-xs text-muted-foreground">{t('defaultBadge')}</span>
                      )}
                    </div>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        {visibleAttachments.length > 0 && (
          <div className="rounded-control border border-border bg-surface-subtle p-2 max-md:p-1.5">
            <div className="text-sm font-medium mb-2 max-md:text-xs">
              {t('attachments', { count: visibleAttachments.length })}
            </div>
            <div className="space-y-1">
              {visibleAttachments.map((att) => (
                <div
                  key={att.id}
                  className="flex items-center justify-between rounded-control border border-border bg-background p-2 max-md:p-1.5"
                >
                  <div className="flex items-center gap-2 flex-1 min-w-0">
                    <File className="h-4 w-4 max-md:h-3 max-md:w-3 flex-shrink-0 text-muted-foreground" />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium max-md:text-xs truncate">
                        {att.filename}
                      </div>
                      <div className="text-xs text-muted-foreground max-md:text-[10px]">
                        {formatFileSize(att.size ?? 0)} • {att.mime}
                      </div>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => removeAttachment(att.id)}
                    className="h-7 w-7 max-md:h-6 max-md:w-6 p-0 flex-shrink-0"
                    aria-label={t('removeAttachment', { filename: att.filename })}
                  >
                    <X className="h-4 w-4 max-md:h-3 max-md:w-3" />
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div
          className={cn(
            'rounded-control border border-dashed px-3 py-2 transition-colors',
            isDragging
              ? 'border-primary bg-primary/10'
              : 'border-muted-foreground/25 hover:border-primary/50'
          )}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileInputChange}
            className="hidden"
            id="file-upload"
          />
          <input
            ref={imageInputRef}
            type="file"
            accept={INLINE_IMAGE_MIME_TYPES.join(',')}
            multiple
            onChange={handleImageInputChange}
            className="hidden"
            aria-label={t('insertImage')}
          />
          <label
            htmlFor="file-upload"
            className="flex cursor-pointer items-center gap-2"
          >
            <Paperclip className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground max-md:text-xs">
              {t('dropzone')}
            </span>
            <span className="flex-shrink-0 text-xs text-muted-foreground/70 max-md:hidden">
              {t('maxFileSize', { size: (MAX_ATTACHMENT_BYTES / 1024 / 1024).toFixed(0) })}
            </span>
          </label>
        </div>
        <div
          className={cn(
            'rounded-control border border-border',
            forwardFrom && !forwardQuoteExpanded &&
              '[&_.ProseMirror>blockquote]:max-h-20 [&_.ProseMirror>blockquote]:overflow-hidden [&_.ProseMirror>blockquote]:opacity-60'
          )}
        >
          <div className="border-b p-2 max-md:p-1 flex gap-2 max-md:gap-1 flex-wrap">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleBold().run()}
              className={cn(
                editor.isActive('bold') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <Bold className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleItalic().run()}
              className={cn(
                editor.isActive('italic') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <Italic className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleUnderline().run()}
              className={cn(
                editor.isActive('underline') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <UnderlineIcon className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleBulletList().run()}
              className={cn(
                editor.isActive('bulletList') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <List className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleOrderedList().run()}
              className={cn(
                editor.isActive('orderedList') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <ListOrdered className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleBlockquote().run()}
              className={cn(
                editor.isActive('blockquote') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <Quote className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => editor.chain().focus().toggleCodeBlock().run()}
              className={cn(
                editor.isActive('codeBlock') ? 'bg-muted' : '',
                'max-md:h-7 max-md:w-7 max-md:p-0'
              )}
            >
              <Code className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => imageInputRef.current?.click()}
              className="max-md:h-7 max-md:w-7 max-md:p-0"
              aria-label={t('insertImage')}
              title={t('insertImage')}
            >
              <ImagePlus className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
          </div>
          <EditorContent editor={editor} />
          {forwardFrom && (
            <button
              type="button"
              onClick={() => setForwardQuoteExpanded((expanded) => !expanded)}
              className="flex w-full items-center justify-center gap-1.5 border-t border-border px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
              aria-expanded={forwardQuoteExpanded}
            >
              {forwardQuoteExpanded ? t('hideForwardedMessage') : t('showForwardedMessage')}
              <ChevronDown
                className={cn('h-3.5 w-3.5 transition-transform', forwardQuoteExpanded && 'rotate-180')}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>
      <div className="border-t border-border px-4 py-3">
        <button
          type="button"
          onClick={() => setShowAdvanced((value) => !value)}
          className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-expanded={showAdvanced}
        >
          {t('advancedOptions')}
          <ChevronDown
            className={cn('h-4 w-4 transition-transform', showAdvanced && 'rotate-180')}
          />
        </button>
        {showAdvanced && (
          <div className="mt-3 space-y-3 border-t border-border pt-3">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="scheduledSend"
                checked={scheduledSend}
                onChange={(e) => setScheduledSend(e.target.checked)}
                className="h-4 w-4 rounded border-[hsl(var(--border-strong))] accent-primary"
              />
              <label
                htmlFor="scheduledSend"
                className="text-sm font-medium flex items-center gap-2"
              >
                <Clock className="h-4 w-4" />
                {t('scheduleSend')}
              </label>
            </div>
            {scheduledSend && (
              <div className="grid grid-cols-2 gap-3 pl-6">
                <div className="space-y-1">
                  <label htmlFor="scheduledDate" className="text-xs text-muted-foreground">
                    {t('dateLabel')}
                  </label>
                  <Input
                    id="scheduledDate"
                    type="date"
                    value={scheduledDate}
                    onChange={(e) => setScheduledDate(e.target.value)}
                    min={localDateInputValue()}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="scheduledTime" className="text-xs text-muted-foreground">
                    {t('timeLabel')}
                  </label>
                  <Input
                    id="scheduledTime"
                    type="time"
                    value={scheduledTime}
                    onChange={(e) => setScheduledTime(e.target.value)}
                  />
                </div>
              </div>
            )}
            {scheduledSend && sendCapability && !sendCapability.supported && (
              <p className="pl-6 text-xs text-[hsl(var(--status-warning))]" role="status">
                {t('scheduledSendUnavailableHint')}
              </p>
            )}
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="requestReadReceipt"
                checked={requestReadReceipt}
                onChange={(e) => setRequestReadReceipt(e.target.checked)}
                className="h-4 w-4 rounded border-[hsl(var(--border-strong))] accent-primary"
              />
              <label
                htmlFor="requestReadReceipt"
                className="text-sm font-medium flex items-center gap-2"
              >
                <Mail className="h-4 w-4" />
                {t('readReceipt')}
              </label>
            </div>
          </div>
        )}
      </div>
      {sendOutcomeUnknown && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 border-t border-[hsl(var(--status-warning)/0.35)] bg-[hsl(var(--status-warning)/0.1)] px-4 py-3 text-sm"
        >
          <p>{t('sendOutcomeUnknown')}</p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={acknowledgeUnknownOutcome}
          >
            {t('sendOutcomeUnknownAck')}
          </Button>
        </div>
      )}
      <div className="flex flex-shrink-0 items-center gap-2 border-t border-border px-4 py-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={handleDeleteDraft}
          disabled={sending || saving || deleting}
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          {t('deleteDraft')}
        </Button>
        <Button variant="ghost" size="sm" onClick={handleClose} className="text-muted-foreground">
          {tCommon('cancel')}
        </Button>
        <div className="flex-1" />
        <span
          className="min-w-24 text-right text-xs text-muted-foreground"
          role="status"
          aria-live="polite"
        >
          {saving ? tCommon('saving') : null}
        </span>
        <Button
          onClick={handleSend}
          disabled={sending || saving || deleting || senderResolutionPending || sendOutcomeUnknown}
          size="sm"
          className="min-w-28 px-5 font-medium"
        >
          {sending
            ? t('sending')
            : scheduledSend
              ? t('scheduledSend')
              : t('send')}
        </Button>
      </div>
    </div>
  );
}
