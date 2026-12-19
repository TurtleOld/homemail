import type {
  Account,
  Folder,
  MessageListItem,
  MessageDetail,
  MessageThreadDetail,
  Draft,
  Attachment,
  AttachmentHandle,
  MessageFilter,
  MessageHeaderSummary,
  MessageSourceHandle,
  OutgoingAttachment,
  SavedDraft,
  SieveScript,
  MailboxQuota,
  VacationResponse,
  VacationResponseUpdate,
} from '@/lib/types';

/** A draft with attachment content decoded, as a provider stores it. */
export type ProviderDraft = Omit<Draft, 'attachments'> & {
  attachments?: OutgoingAttachment[];
};

/**
 * Raised when a submission request may have reached the server but no
 * response was received.
 *
 * Retrying such a send could deliver the message twice, so callers must treat
 * the delivery result as unknown rather than as a normal failure.
 */
/**
 * Raised when an attachment is still listed in a message but its content is gone.
 *
 * A caller distinguishes this from a failed request: the attachment will not
 * appear again, while a failed download may succeed when retried.
 */
export type MessageKeywordChanges = {
  add?: string[];
  remove?: string[];
  [keyword: string]: string[] | boolean | null | undefined;
};

export class AttachmentMissingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AttachmentMissingError';
  }
}

export class SendUnknownError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SendUnknownError';
  }
}

/** Reports the mailbox recovery result after canceling a scheduled send. */
export class ScheduledSendRecoveryError extends Error {
  constructor(readonly restoredToDrafts: boolean, options?: ErrorOptions) {
    super(
      restoredToDrafts
        ? 'Scheduled send canceled. The message is in Drafts.'
        : 'Scheduled send canceled. Could not restore the message to Drafts. Check Drafts and Sent.',
      options
    );
    this.name = 'ScheduledSendRecoveryError';
  }
}

/** Raised when a Sieve script write was rejected because the script state changed. */
export class SieveStateMismatchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SieveStateMismatchError';
  }
}

/**
 * Raised when the server explicitly rejected a submission before SMTP delivery.
 *
 * Unlike SendUnknownError, the message provably was not sent, so callers may
 * discard the draft or report the rejection without reconciliation.
 */
export class SendRejectedError extends Error {
  readonly code?: string;

  constructor(message: string, options?: ErrorOptions & { code?: string }) {
    super(message, options);
    this.name = 'SendRejectedError';
    this.code = options?.code;
  }
}

export interface SendMessageResult {
  messageId: string;
  /** Id of the created EmailSubmission when the send was held or delayed. */
  submissionId?: string;
  sentFolderMoveFailed?: boolean;
}

/** Negotiated ability of an account to hold a submission for later delivery. */
export interface DelayedSendCapability {
  supported: boolean;
  maxDelayedSend: number;
  futureRelease: boolean;
  reason?: 'capability-missing' | 'future-release-unsupported' | 'delay-exceeds-maximum';
}

/** A delayed EmailSubmission the server still holds in its queue. */
export interface ScheduledSubmission {
  id: string;
  emailId: string;
  identityId?: string;
  sendAt: string;
  undoStatus: 'pending' | 'final' | 'canceled';
  subject?: string;
  to?: Array<{ email: string; name?: string }>;
}

/**
 * Raised when an account cannot hold a submission for the requested delay.
 *
 * The code matches DelayedSendCapability reasons and maxDelayedSend carries
 * the account limit so routes can report a useful hint.
 */
export class DelayedSendError extends Error {
  readonly code: NonNullable<DelayedSendCapability['reason']>;
  readonly maxDelayedSend: number;

  constructor(
    code: NonNullable<DelayedSendCapability['reason']>,
    message: string,
    maxDelayedSend = 0,
  ) {
    super(message);
    this.name = 'DelayedSendError';
    this.code = code;
    this.maxDelayedSend = maxDelayedSend;
  }
}

/** Raw message handed to a provider's native import operation. */
export interface ImportMessageInput {
  emlContent?: string | Buffer | Uint8Array;
  folderId?: string;
  date?: Date;
  from?: { email: string; name?: string };
  to?: Array<{ email: string }>;
  cc?: Array<{ email: string }>;
  bcc?: Array<{ email: string }>;
  subject?: string;
  html?: string;
  attachments?: Array<{ filename: string; mime: string; data: Buffer }>;
}

export interface MailProvider {
  getAccount(accountId: string): Promise<Account | null>;
  /** Addresses the server itself reports as identities of the account. */
  getIdentityEmails(accountId: string): Promise<string[]>;
  /** Identities the server reports for the account, with their display names. */
  getIdentities(accountId: string): Promise<Array<{ id: string; email: string; name?: string }>>;
  /** Number of distinct messages the account holds across all its mailboxes. */
  getAccountMessageTotal(accountId: string): Promise<number>;
  /** Mailbox storage quota, or null when the server does not report one. */
  getMailboxQuota?(accountId: string): Promise<MailboxQuota | null>;
  /** Distinct messages across all mailboxes carrying one keyword. */
  getKeywordMessageCount(accountId: string, keyword: string): Promise<number>;
  /** Ids of all messages across the account carrying one keyword. */
  getMessageIdsByKeyword(accountId: string, keyword: string): Promise<string[]>;
  getFolders(accountId: string): Promise<Folder[]>;
  getMessages(
    accountId: string,
    folderId: string,
    options: {
      cursor?: string;
      limit?: number;
      q?: string;
      filter?: 'unread' | 'starred' | 'attachments';
      messageFilter?: MessageFilter;
      /** Requests only sender and date, for counters that need nothing else. */
      lightweight?: boolean;
    }
  ): Promise<{ messages: MessageListItem[]; nextCursor?: string }>;
  getMessage(accountId: string, messageId: string): Promise<MessageDetail | null>;
  // Ids a folder listing would show, resolved without fetching message content.
  getMessageIds(
    accountId: string,
    folderId: string,
    options?: {
      q?: string;
      filter?: 'unread' | 'starred' | 'attachments';
      messageFilter?: MessageFilter;
    }
  ): Promise<string[]>;
  // Exact server-provided RFC 822/MIME source of one message. Never
  // reconstructed from MessageDetail; the blob is resolved server-side
  // from the authenticated JMAP account, not accepted from the client.
  getMessageSource(accountId: string, messageId: string): Promise<MessageSourceHandle | null>;
  /** Sources of several messages resolved together, keyed by message id. */
  getMessageSources(
    accountId: string,
    messageIds: string[]
  ): Promise<Map<string, MessageSourceHandle>>;
  /** Selected headers of several messages, read without their bodies. */
  getMessageHeaders(
    accountId: string,
    messageIds: string[],
    headerNames: string[]
  ): Promise<MessageHeaderSummary[]>;
  getThread(accountId: string, threadId: string, limit?: number): Promise<MessageThreadDetail | null>;
  updateMessageFlags(
    accountId: string,
    messageId: string,
    flags: Partial<{ unread: boolean; starred: boolean; important: boolean }>
  ): Promise<void>;
  /** Patches native JMAP keywords of one message in one atomic update. */
  updateMessageKeywords(
    accountId: string,
    messageId: string,
    changes: MessageKeywordChanges
  ): Promise<void>;
  /** Patches native JMAP keywords of several messages in batched updates. */
  updateMessagesKeywords?(
    accountId: string,
    updates: Record<string, MessageKeywordChanges>
  ): Promise<void>;
  /** Removes a keyword from every message of the account that carries it. */
  removeKeywordFromMessages(accountId: string, keyword: string): Promise<void>;
  bulkUpdateMessages(
    accountId: string,
    action: {
      ids: string[];
      action: 'markRead' | 'markUnread' | 'move' | 'delete' | 'spam' | 'notSpam' | 'star' | 'unstar' | 'markImportant' | 'unmarkImportant' | 'archive';
      // Folder the action was started from. A delete only destroys messages
      // permanently when it came from the trash itself, so a retried request
      // cannot turn the trash it just filled into a permanent delete.
      payload?: { folderId?: string; sourceFolderId?: string };
    }
  ): Promise<void>;
  sendMessage(
    accountId: string,
    message: {
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject: string;
      html: string;
      identityId?: string;
      attachments?: OutgoingAttachment[];
      inReplyTo?: string;
      references?: string[];
      requestReadReceipt?: boolean;
      /** Absolute release time passed to FUTURERELEASE as HOLDUNTIL. */
      holdUntil?: string;
      /** Relative hold duration in seconds passed to FUTURERELEASE as HOLDFOR. */
      holdForSeconds?: number;
    }
  ): Promise<string | SendMessageResult>;
  /** Whether FUTURERELEASE and maxDelayedSend allow holding a submission. */
  getDelayedSendCapability?(accountId: string): Promise<DelayedSendCapability>;
  /** Pending delayed submissions the server currently holds for the account. */
  getScheduledSubmissions?(accountId: string): Promise<ScheduledSubmission[]>;
  /** Cancels a pending submission and returns its message to Drafts. */
  cancelScheduledSubmission?(accountId: string, submissionId: string): Promise<void>;
  /** Cancels a held submission and submits the same message immediately. */
  sendScheduledSubmissionNow?(
    accountId: string,
    submissionId: string
  ): Promise<string | SendMessageResult>;
  saveDraft(accountId: string, draft: ProviderDraft): Promise<SavedDraft>;
  getDraft(accountId: string, draftId: string): Promise<Draft | null>;
  deleteDraft(accountId: string, draftId: string): Promise<void>;
  getAttachment(accountId: string, messageId: string, attachmentId: string): Promise<Attachment & { data: Buffer } | null>;
  getAttachmentStream(
    accountId: string,
    messageId: string,
    attachmentId: string
  ): Promise<AttachmentHandle | null>;
  createFolder(accountId: string, name: string, parentId?: string): Promise<Folder>;
  updateFolder?(accountId: string, folderId: string, updates: { name?: string; parentId?: string | null }): Promise<Folder>;
  deleteFolder(accountId: string, folderId: string): Promise<void>;
  subscribeToUpdates(
    accountId: string,
    callback: (event: { type: string; data: any }) => void
  ): () => void;
  /** Reads Sieve scripts of the account through the server's Sieve capability. */
  getSieveScripts?(
    accountId: string,
    options?: { includeContent?: boolean }
  ): Promise<SieveScript[]>;
  getSieveScriptsWithState?(
    accountId: string,
    options?: { includeContent?: boolean }
  ): Promise<{ scripts: SieveScript[]; state?: string }>;
  getSieveScriptContent?(blobId: string, accountId: string): Promise<string>;
  createOrUpdateSieveScript?(params: {
    accountId: string;
    existingId?: string;
    name: string | null;
    content: string;
    activate?: boolean;
    ifInState?: string;
  }): Promise<{ id: string; blobId: string }>;
  /** Activates an existing Sieve script without changing its content. */
  activateSieveScript?(
    id: string,
    accountId: string,
    options?: { ifInState?: string }
  ): Promise<void>;
  deleteSieveScript?(
    id: string,
    accountId: string,
    options?: { state?: string; isActive?: boolean }
  ): Promise<void>;
  validateSieveScript?(content: string, accountId: string): Promise<{ valid: boolean; error?: string }>;
  /** Reads the account's native JMAP VacationResponse singleton. */
  getVacationResponse?(accountId: string): Promise<VacationResponse>;
  /** Updates the account's native JMAP VacationResponse singleton. */
  setVacationResponse?(
    accountId: string,
    updates: VacationResponseUpdate,
    options?: { ifInState?: string }
  ): Promise<void>;
  /** Imports a raw RFC 822 message into the account's mail store. */
  importMessage?(accountId: string, message: ImportMessageInput): Promise<string>;
  /** Synchronises account aliases with the server identities. */
  syncAliases?(
    accountId: string,
    aliases: Array<{ email: string; name?: string }>,
    options?: { removedEmails?: string[] }
  ): Promise<void>;
}
