export type Account = {
  id: string;
  email: string;
  displayName: string;
};

export type Contact = {
  id: string;
  email: string;
  name?: string;
  phone?: string;
  notes?: string;
  groups?: string[];
  createdAt: Date;
  updatedAt: Date;
};

export type ContactGroup = {
  id: string;
  name: string;
  color?: string;
  createdAt: Date;
  updatedAt: Date;
};

export type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'archive' | 'custom';

export type Folder = {
  id: string;
  name: string;
  role: FolderRole;
  unreadCount: number;
  totalCount: number;
  parentId?: string;
  sortOrder?: number;
  color?: string;
};

/** Mailbox storage usage reported by the JMAP Quota capability. */
export type MailboxQuota = {
  used: number;
  hardLimit: number;
  warnLimit?: number;
  softLimit?: number;
};

export type Label = {
  id: string;
  name: string;
  color?: string;
  /** Native JMAP keyword carrying this label on messages. */
  keyword?: string;
  /** Hidden while its keyword is being removed from the mail server. */
  deleting?: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type MessageFlags = {
  unread: boolean;
  starred: boolean;
  important: boolean;
  hasAttachments: boolean;
  isDraft?: boolean;
};

export type AttachmentSummary = {
  filename: string;
  mime: string;
};

export type MessageListItem = {
  id: string;
  threadId?: string;
  from: { email: string; name?: string };
  to: Array<{ email: string; name?: string }>;
  subject: string;
  snippet: string;
  date: Date;
  flags: MessageFlags;
  labels?: string[];
  size: number;
  attachments?: AttachmentSummary[];
  isDraft?: boolean;
  keywords?: Record<string, boolean>;
};

export type AuthResult = 'pass' | 'fail' | 'none';

export type MessageAuthResults = {
  dkim?: AuthResult;
  spf?: AuthResult;
  dmarc?: AuthResult;
};

export type MessageDetail = {
  id: string;
  threadId?: string;
  /** Mailboxes the message currently sits in, as the server reports them. */
  folderIds?: string[];
  from: { email: string; name?: string };
  to: Array<{ email: string; name?: string }>;
  cc?: Array<{ email: string; name?: string }>;
  bcc?: Array<{ email: string; name?: string }>;
  subject: string;
  date: Date;
  body: { html?: string; text?: string };
  attachments: Attachment[];
  flags: MessageFlags;
  size?: number;
  labels?: string[];
  replyTo?: Array<{ email: string; name?: string }>;
  inReplyTo?: string;
  references?: string[];
  messageId?: string;
  authResults?: MessageAuthResults;
  headers?: Record<string, string>;
  isDraft?: boolean;
  keywords?: Record<string, boolean>;
};

export type MessageThreadDetail = {
  id: string;
  messages: MessageDetail[];
  total: number;
  truncated: boolean;
};

// Server-provided authentication status for the Message source diagnostic
// summary. Distinct from AuthResult above: 'unavailable' means the server
// supplied no result at all, so HomeMail must not imply pass or fail.
export type SourceAuthStatus =
  | 'pass'
  | 'fail'
  | 'neutral'
  | 'softfail'
  | 'temperror'
  | 'permerror'
  | 'none'
  | 'unavailable';

export type SourceAuthResult = {
  status: SourceAuthStatus;
  domain?: string;
};

export type MessageSourceDiagnostics = {
  from: { email: string; name?: string };
  to: Array<{ email: string; name?: string }>;
  cc?: Array<{ email: string; name?: string }>;
  subject: string;
  messageId?: string;
  spf: SourceAuthResult;
  dkim: SourceAuthResult;
  dmarc: SourceAuthResult;
};

// Result of MailProvider.getMessageSource. The blob stream is opened lazily
// so a diagnostics-only caller never pays for downloading the full message.
export type MessageSourceHandle = {
  size: number;
  diagnostics: MessageSourceDiagnostics;
  openStream(): Promise<ReadableStream<Uint8Array>>;
};

/** Selected headers of one message, read without its body. */
export type MessageHeaderSummary = {
  id: string;
  from: { email: string; name?: string };
  date: Date;
  headers: Record<string, string>;
};

export type Attachment = {
  id: string;
  filename: string;
  mime: string;
  size: number;
  contentId?: string;
  disposition?: 'attachment' | 'inline';
};

// Result of MailProvider.getAttachmentStream. The blob stream is opened lazily
// so a caller that only needs the metadata never downloads the content.
export type AttachmentHandle = Attachment & {
  openStream(): Promise<ReadableStream<Uint8Array>>;
};

/**
 * An attachment of a draft as the composer hands it to the API.
 *
 * A file picked in this session carries its content as base64 `data` until the
 * draft is saved. An attachment restored from a saved draft carries the
 * server-side `blobId` instead, so the content never travels again. `clientId`
 * is the row identity of the composer and never reaches the server: it keeps one
 * row recognisable across saves and reopenings of its tab.
 */
export type DraftAttachment = {
  filename: string;
  mime: string;
  size?: number;
  data?: string;
  blobId?: string;
  clientId?: string;
  disposition?: 'attachment' | 'inline';
  contentId?: string;
  /** Previewable source the composer edits with; never sent to the server. */
  previewSrc?: string;
};

/** A saved draft and the attachment references that hold its content. */
export type SavedDraft = {
  id: string;
  attachments: DraftAttachment[];
};

/** An attachment handed to a mail provider: decoded content, or an existing blob. */
export type OutgoingAttachment = {
  filename: string;
  mime: string;
  data?: Buffer;
  blobId?: string;
  disposition?: 'attachment' | 'inline';
  contentId?: string;
};

export type Draft = {
  id?: string;
  from?: { email: string; name?: string };
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  identityId?: string;
  attachments?: DraftAttachment[];
  inReplyTo?: string;
  references?: string[];
};

export type QuickFilterType =
  | 'unread'
  | 'read'
  | 'starred'
  | 'important'
  | 'hasAttachments';

export type FilterField =
  | 'from'
  | 'to'
  | 'cc'
  | 'bcc'
  | 'subject'
  | 'body'
  | 'date'
  | 'folder'
  | 'tags'
  | 'size'
  | 'messageId'
  | 'status'
  | 'attachment'
  | 'filename';

export type FilterOperator = 'equals' | 'contains' | 'startsWith' | 'endsWith' | 'matches' | 'gt' | 'gte' | 'lt' | 'lte' | 'between' | 'in' | 'notIn';

export type FilterCondition = {
  field: FilterField;
  operator: FilterOperator;
  value: string | number | string[] | { from: Date | string; to: Date | string };
  caseSensitive?: boolean;
};

export type FilterLogic = 'AND' | 'OR';

export type FilterGroup = {
  logic: FilterLogic;
  conditions: FilterCondition[];
  groups?: FilterGroup[];
};

export type SavedFilter = {
  id: string;
  name: string;
  query: string;
  filterGroup?: FilterGroup;
  quickFilter?: QuickFilterType;
  isPinned?: boolean;
  createdAt: Date;
  updatedAt?: Date;
};

export type AutoSortRule = {
  id: string;
  name: string;
  enabled: boolean;
  conditions: FilterGroup;
  actions: Array<{
    type: 'move' | 'moveToFolder' | 'label' | 'markRead' | 'markImportant' | 'delete' | 'forward' | 'autoReply' | 'autoArchive' | 'autoDelete';
    folderId?: string;
    payload?: { folderId?: string; labelIds?: string[]; email?: string; templateId?: string; days?: number };
  }>;
  priority: number;
  applyToExisting?: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type SieveScript = {
  id: string;
  name: string | null;
  blobId?: string;
  isActive: boolean;
  content?: string;
};

export type VacationResponse = {
  id: string;
  state?: string;
  isEnabled: boolean;
  fromDate: string | null;
  toDate: string | null;
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
};

export type VacationResponseUpdate = Partial<
  Pick<VacationResponse, 'isEnabled' | 'fromDate' | 'toDate' | 'subject' | 'textBody' | 'htmlBody'>
>;

export type EmailTemplate = {
  id: string;
  name: string;
  subject: string;
  body: string;
  category?: string;
  variables: string[];
  createdAt: Date;
  updatedAt: Date;
};

export type EmailSubscription = {
  id: string;
  senderEmail: string;
  senderName?: string;
  category?: string;
  unsubscribeUrl?: string;
  listUnsubscribe?: string;
  lastMessageDate: Date;
  messageCount: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type MessageFilter = {
  filterGroup?: FilterGroup;
  quickFilter?: QuickFilterType;
  securityFilter?: any;
};
