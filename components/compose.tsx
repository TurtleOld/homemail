'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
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
  Lock,
  Mail,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { validateEmail, parseEmailList } from '@/lib/utils';
import { toast } from 'sonner';
import type { Draft, DraftAttachment, SavedDraft } from '@/lib/types';
import {
  applySavedAttachments,
  draftAttachmentPayload,
  mergeReopenedAttachments,
} from '@/lib/draft-attachments';
import { createSaveQueue } from '@/lib/draft-save-queue';
import { ContactAutocomplete } from './contact-autocomplete';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';

export const composeExtensions = [StarterKit.configure({ link: { openOnClick: false } })];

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
  attachments?: DraftAttachment[];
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
  attachments: DraftAttachment[];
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

interface ComposeProps {
  open: boolean;
  onClose: () => void;
  onMinimize?: (draft: MinimizedDraft) => void;
  onDraftSaved?: (saved: SavedDraftTab) => void;
  /** Called with the tab of a draft that was sent, so it is no longer offered. */
  onDraftSent?: (tabId: string) => void;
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
  };
  forwardFrom?: { subject: string; body: string };
  signatures?: Signature[];
  mode?: 'floating' | 'inline';
}

export function Compose({
  open,
  onClose,
  onMinimize,
  onDraftSaved,
  onDraftSent,
  initialDraft,
  tabId,
  replyTo,
  forwardFrom,
  signatures = [],
  mode = 'floating',
}: ComposeProps) {
  const t = useTranslations('compose');
  const tCommon = useTranslations('common');
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [draftId, setDraftId] = useState<string | undefined>(initialDraft?.id);
  const [isDirty, setIsDirty] = useState(false);
  const [attachments, setAttachments] = useState<AttachmentFile[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [scheduledSend, setScheduledSend] = useState(false);
  const [scheduledDate, setScheduledDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const [requestReadReceipt, setRequestReadReceipt] = useState(false);
  const [encryptMessage, setEncryptMessage] = useState(false);
  const [selectedSignatureId, setSelectedSignatureId] = useState<string | null>(() => {
    const defaultSig = signatures.find((s) => s.isDefault);
    return defaultSig?.id || (signatures.length > 0 ? signatures[0]!.id : null);
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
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
  const sendInProgressRef = useRef(false);
  const tabIdRef = useRef('');
  const draftStateRef = useRef({ draftId, to, cc, bcc, showCc, showBcc, subject, attachments });
  const onDraftSavedRef = useRef(onDraftSaved);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [forwardQuoteExpanded, setForwardQuoteExpanded] = useState(false);
  const composerRef = useRef<HTMLDivElement>(null);

  const MAX_FILE_SIZE = 25 * 1024 * 1024;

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

  const { data: templates = [] } = useQuery({
    queryKey: ['email-templates'],
    queryFn: async () => {
      const res = await fetch('/api/mail/templates');
      if (!res.ok) return [];
      return res.json();
    },
  });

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
    },
  });

  useEffect(() => {
    if (!editor || !open) {
      hydratedAttachmentsRef.current = null;
      hydratedRowsRef.current = [];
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

    // A new opening starts a new tab and a new session: a response of the draft
    // that was open before must not land here. Revisions keep counting across
    // openings, so a number from one session can never describe another's work.
    tabIdRef.current = tabId ?? `draft_${Date.now()}`;
    sessionIdRef.current += 1;
    isDirtyRef.current = false;

    // Fields are collected first, so the values this opening set can be recorded
    // as its baseline: restoring a snapshot is not an edit the user made.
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
        editor.commands.setContent(removeSignatureFromHtml(initialDraft.html, signatures));
      }
    } else if (replyTo) {
      fields.to = (replyTo.recipients?.length ? replyTo.recipients : [replyTo.from.email]).join(
        ', '
      );
      fields.subject = replyTo.subject.startsWith('Re:')
        ? replyTo.subject
        : `Re: ${replyTo.subject}`;
      editor.commands.setContent(`<blockquote>${replyTo.body}</blockquote>`);
    } else if (forwardFrom) {
      fields.subject = forwardFrom.subject.startsWith('Fwd:')
        ? forwardFrom.subject
        : `Fwd: ${forwardFrom.subject}`;
      editor.commands.setContent(`<p></p><blockquote>${forwardFrom.body}</blockquote>`);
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
    // What this opening set, so a later response can tell an untouched field from
    // one the user edited after coming back to the tab.
    hydratedFieldsRef.current = fields;
    hydratedHtmlRef.current = editor.getHTML();
    requestAnimationFrame(() => {
      suppressDirtyRef.current = false;
    });
    setIsDirty(false);

    const rows = (initialDraft?.attachments ?? []).map((attachment, index) => {
      // The row identity survives a reopening of the tab, so a save can still
      // map its answer onto this row after the draft was replaced.
      const id = attachment.clientId ?? `${index}-${attachment.blobId ?? 'attachment'}`;
      return { ...attachment, id, clientId: id };
    });
    hydratedRowsRef.current = rows;
    setAttachments(rows);
    didInitRef.current = true;
  }, [initialDraft, replyTo, forwardFrom, editor, open, signatures, tabId]);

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
    draftStateRef.current = { draftId, to, cc, bcc, showCc, showBcc, subject, attachments };
  }, [draftId, to, cc, bcc, showCc, showBcc, subject, attachments]);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  /** Marks the composer dirty and records that a save would be out of date. */
  const markDirty = useCallback(() => {
    revisionRef.current += 1;
    isDirtyRef.current = true;
    setIsDirty(true);
  }, []);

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
    // Values this component set itself (a restored snapshot) match the baseline.
    if (fieldsSignature({ to, cc, bcc, showCc, showBcc, subject }) === fieldsBaselineRef.current) {
      return;
    }
    markDirty();
  }, [to, cc, bcc, subject, showCc, showBcc, open, markDirty]);

  const performSave = useCallback(async (): Promise<SaveDraftResult> => {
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
    const sent = state.attachments;
    const revision = revisionRef.current;
    // Set when the answer lands on a tab that was reopened in the meantime: its
    // rows no longer line up with `sent`, so the confirmed list leads instead.
    let reopened = false;

    setSaving(true);
    try {
      const html = removeSignatureFromHtml(editor.getHTML(), signatures);

      const res = await fetch('/api/mail/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getCsrfHeader() },
        body: JSON.stringify({
          id: state.draftId,
          to: toList,
          cc: ccList,
          bcc: bccList,
          subject: state.subject,
          html,
          attachments: draftAttachmentPayload(sent),
        }),
      });

      if (!res.ok) {
        // Another draft was opened while this request ran: its error is not this
        // one's problem, and its text must not be replaced by this response.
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
      // The tab keeps the rows of the revision that was sent — with their local
      // ids — so reopening it maps later answers onto the same rows.
      const tabAttachments = applySavedAttachments(sent, sent, draft.attachments);
      const savedTab: SavedDraftTab = {
        tabId,
        id: draft.id,
        to: state.to,
        // Hidden recipients are not part of the saved message, so the tab must not
        // carry them back when it is reopened.
        cc: state.showCc ? state.cc : '',
        bcc: state.showBcc ? state.bcc : '',
        showCc: state.showCc,
        showBcc: state.showBcc,
        subject: state.subject,
        html,
        attachments: tabAttachments,
      };

      if (sessionIdRef.current !== session) {
        // Another draft is open, but the server already replaced this one: its
        // tab has to follow the replacement or it would keep a dead draft id.
        onDraftSavedRef.current?.(savedTab);

        // Returning to this very tab before the answer arrived leaves the editor
        // on the replaced draft, so it takes the new id and references instead.
        if (tabIdRef.current !== tabId) return { status: 'stale' };
        reopened = true;
      }

      // The reference swap is written into the request state as well, because the
      // next save reads it before React has rendered this response.
      const live = draftStateRef.current;
      const attachments = reopened
        ? mergeReopenedAttachments(tabAttachments, hydratedRowsRef.current, live.attachments)
        : applySavedAttachments(live.attachments, sent, draft.attachments);

      if (reopened) {
        // The session that reopened the tab started from the snapshot taken before
        // this save. Every field, body and file list it has not touched since is
        // taken from the revision the server now holds; edits it did make stay.
        const hydrated = hydratedFieldsRef.current;
        // A recipient field and its visibility travel together: restoring a hidden
        // copy of Cc must not revive recipients the saved message does not have.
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
        // The restored values are the new baseline, not an edit.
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

      setAttachments((prev) =>
        reopened
          ? mergeReopenedAttachments(tabAttachments, hydratedRowsRef.current, prev)
          : applySavedAttachments(prev, sent, draft.attachments)
      );
      // A minimized tab follows the replacement, otherwise it keeps saving into a
      // draft this save already removed.
      onDraftSavedRef.current?.(savedTab);
      // Edits made while the request was running are not covered by this save, and
      // a session that replaced this one owns its own work.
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
  }, [editor, signatures, getCsrfHeader, t]);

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
    if (!open || !editor) return;

    const interval = setInterval(() => {
      // A send owns the draft until it is done: a save replacing it would change
      // the id and the attachment references the send is addressing.
      if (isDirty && !sendInProgressRef.current) {
        saveDraft();
      }
    }, 10000);

    return () => clearInterval(interval);
  }, [open, editor, saveDraft, isDirty]);

  const handleSend = async () => {
    if (!editor) return;

    const sendTabId = tabIdRef.current;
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

    setSending(true);
    sendInProgressRef.current = true;
    const sendSession = sessionIdRef.current;
    try {
      // Let a running save finish before reading the draft: it replaces the draft
      // this message would otherwise address, blob references included.
      await saveQueueRef.current!.wait();
      if (sessionIdRef.current !== sendSession) return;

      // Everything below reads one snapshot, so a save that settled while this
      // ran cannot leave the message addressing a draft that no longer exists.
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

      if (encryptMessage) {
        try {
          const allRecipients = [
            ...toList,
            ...(showCc ? parseEmailList(cc) : []),
            ...(showBcc ? parseEmailList(bcc) : []),
          ];
          const res = await fetch('/api/pgp/encrypt', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: html.replace(/<[^>]*>/g, ''),
              recipientEmails: allRecipients,
            }),
          });
          if (res.ok) {
            const data = await res.json();
            html = data.encryptedMessage;
          } else {
            const errorData = await res.json().catch(() => ({}));
            const missingRecipients = errorData.missingRecipients || allRecipients;

            let description = '';

            if (missingRecipients.length > 0) {
              description = t('missingKeys', { recipients: missingRecipients.join(', ') });
            }

            toast.error(t('encryptFailed'), {
              description: description,
              duration: 12000,
            });
            setSending(false);
            return;
          }
        } catch (error) {
          console.error('Encryption error:', error);
          toast.error(t('encryptError'));
          setSending(false);
          return;
        }
      }

      const body: any = {
        to: toList,
        cc: sendState.showCc ? parseEmailList(sendState.cc) : [],
        bcc: sendState.showBcc ? parseEmailList(sendState.bcc) : [],
        subject: sendState.subject,
        html,
        draftId: sendState.draftId,
        attachments: draftAttachmentPayload(sendState.attachments),
        requestReadReceipt,
        ...(replyTo?.inReplyTo ? { inReplyTo: replyTo.inReplyTo } : {}),
        ...(replyTo?.references?.length ? { references: replyTo.references } : {}),
      };

      if (scheduledSend && scheduledDate && scheduledTime) {
        const sendAt = new Date(`${scheduledDate}T${scheduledTime}`);
        if (sendAt.getTime() > Date.now()) {
          body.scheduledSend = {
            enabled: true,
            sendAt: sendAt.toISOString(),
          };
        } else {
          toast.error(t('pasteDateError'));
          setSending(false);
          return;
        }
      }

      const csrfToken = await getCsrfToken();
      const res = await fetch('/api/mail/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const errorMessage = data.error || data.details || `Ошибка отправки (${res.status})`;
        console.error('Send error:', errorMessage, data);
        toast.error(errorMessage);
        setSending(false);
        return;
      }

      const responseData = await res.json();
      if (responseData.scheduled) {
        toast.success(
          t('scheduledSuccess', { date: new Date(responseData.sendAt).toLocaleString() })
        );
        // The draft is on its way whatever is open now, so its tab goes; only the
        // composer to close is the one this message came from.
        onDraftSent?.(sendTabId);
        if (sessionIdRef.current === sendSession) onClose();
        setSending(false);
        return;
      }

      const allEmails = [
        ...toList,
        ...(showCc ? parseEmailList(cc) : []),
        ...(showBcc ? parseEmailList(bcc) : []),
      ];
      const allEmailStrings = [
        ...(to
          ? to
              .split(',')
              .map((e) => e.trim())
              .filter(Boolean)
          : []),
        ...(showCc && cc
          ? cc
              .split(',')
              .map((e) => e.trim())
              .filter(Boolean)
          : []),
        ...(showBcc && bcc
          ? bcc
              .split(',')
              .map((e) => e.trim())
              .filter(Boolean)
          : []),
      ];

      for (const emailString of allEmailStrings) {
        try {
          const emailMatch = emailString.match(/^(.+?)\s*<([^\s@]+@[^\s@]+\.[^\s@]+)>$/);
          const emailAddress = emailMatch ? emailMatch[2]!.trim() : emailString.trim();
          const emailName = emailMatch ? emailMatch[1]!.trim() : undefined;

          if (emailAddress && validateEmail(emailAddress)) {
            await fetch('/api/contacts', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                email: emailAddress,
                name: emailName,
              }),
            });
          }
        } catch (error) {
          console.error('Failed to save contact:', error);
        }
      }

      toast.success(t('sent'));
      // The sent draft is gone from the server, whatever is open now, so its tab
      // goes; a composer that was opened meanwhile must not be closed.
      onDraftSent?.(sendTabId);
      if (sessionIdRef.current === sendSession) onClose();
    } catch (error) {
      console.error('Send error:', error);
      const errorMessage = error instanceof Error ? error.message : t('sendError');
      toast.error(errorMessage);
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

  const handleFileSelect = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    const session = sessionIdRef.current;
    const newAttachments: AttachmentFile[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];

      if (file.size > MAX_FILE_SIZE) {
        toast.error(
          t('fileTooLarge', { filename: file.name, size: (MAX_FILE_SIZE / 1024 / 1024).toFixed(0) })
        );
        continue;
      }

      try {
        const data = await readFileAsBase64(file);
        // Another draft may have been opened while the file was read; a file
        // picked for one draft must not land in another.
        if (sessionIdRef.current !== session) return;
        const id = `${Date.now()}-${i}`;
        newAttachments.push({
          id,
          clientId: id,
          filename: file.name,
          size: file.size,
          data,
          mime: file.type || 'application/octet-stream',
        });
      } catch (error) {
        console.error('Error reading file:', error);
        toast.error(t('fileReadError', { filename: file.name }));
      }
    }

    if (newAttachments.length > 0) {
      setAttachments((prev) => [...prev, ...newAttachments]);
      markDirty();
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    handleFileSelect(e.target.files);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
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
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    handleFileSelect(e.dataTransfer.files);
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((att) => att.id !== id));
    markDirty();
  };

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };

  const handleClose = async () => {
    // A send owns the draft: saving now would replace what is being sent.
    if (sendInProgressRef.current) return;

    let result = await saveDraft();

    // Nothing worth keeping (no recipient, subject or body): close as before.
    if (result.status === 'empty') {
      onClose();
      return;
    }

    // A file or text changed while the request was running: the response does
    // not describe it, so save the newer revision before folding away.
    if (result.status === 'saved' && isDirtyRef.current) {
      result = await saveDraft();
    }

    // A stale response belongs to a draft that is no longer open: nothing to fold
    // away here.
    if (result.status === 'stale') return;

    // A failed save, or a revision still unsaved, keeps the editor open: the
    // text and the files exist only in the browser at this point.
    if (result.status !== 'saved' || isDirtyRef.current) return;

    // The tab holds the confirmed snapshot, not the values this handler closed
    // over, so a file removed during the request is not restored with it.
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
        // The live rows carry the references of the saved revision and the local
        // ids a later reopening keeps.
        attachments: snapshot.attachments,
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
        {attachments.length > 0 && (
          <div className="rounded-control border border-border bg-surface-subtle p-2 max-md:p-1.5">
            <div className="text-sm font-medium mb-2 max-md:text-xs">
              {t('attachments', { count: attachments.length })}
            </div>
            <div className="space-y-1">
              {attachments.map((att) => (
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
          <label
            htmlFor="file-upload"
            className="flex cursor-pointer items-center gap-2"
          >
            <Paperclip className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground max-md:text-xs">
              {t('dropzone')}
            </span>
            <span className="flex-shrink-0 text-xs text-muted-foreground/70 max-md:hidden">
              {t('maxFileSize', { size: (MAX_FILE_SIZE / 1024 / 1024).toFixed(0) })}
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
                    min={new Date().toISOString().split('T')[0]}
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
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="encryptMessage"
                checked={encryptMessage}
                onChange={(e) => setEncryptMessage(e.target.checked)}
                className="h-4 w-4 rounded border-[hsl(var(--border-strong))] accent-primary"
              />
              <label
                htmlFor="encryptMessage"
                className="text-sm font-medium flex items-center gap-2"
              >
                <Lock className="h-4 w-4" />
                {t('encryptPgp')}
              </label>
            </div>
          </div>
        )}
      </div>
      <div className="flex flex-shrink-0 items-center gap-2 border-t border-border px-4 py-3">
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
          disabled={sending || saving}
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
