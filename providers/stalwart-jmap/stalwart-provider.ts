import {
  AttachmentMissingError,
  type DelayedSendCapability,
  type MailProvider,
  type MessageKeywordChanges,
  type ProviderDraft,
  type ScheduledSubmission,
  type SendMessageResult,
} from '../mail-provider';
import { withInProcessLock } from '@/lib/in-process-lock';
import type {
  Account,
  FilterGroup,
  Folder,
  MessageListItem,
  MessageDetail,
  MessageThreadDetail,
  Draft,
  DraftAttachment,
  Attachment,
  AttachmentHandle,
  MessageSourceHandle,
  MessageSourceDiagnostics,
  MessageHeaderSummary,
  SourceAuthResult,
  SourceAuthStatus,
  OutgoingAttachment,
  SavedDraft,
  MailboxQuota,
  VacationResponse,
  VacationResponseUpdate,
} from '@/lib/types';
import { selectMailboxQuota } from '@/lib/quota';
import { draftAttachmentsFromMessage } from '@/lib/draft-attachments';
import { createInlineContentId } from '@/lib/inline-images';
import { logger } from '@/lib/logger';
import {
  JMAPClient,
  UnsupportedFilterError,
  expandEventSourceUrl,
  type JMAPBodyPart,
  type JMAPEmail,
} from './jmap-client';
import {
  JMAP_SIEVE_CAPABILITY,
  JMAP_VACATION_RESPONSE_CAPABILITY,
  UnsupportedCapabilityError,
  checkDelayedSubmission,
  resolveJmapCapabilities,
  type DelayedSubmissionCheck,
  type JmapSubmissionCapabilities,
  type NegotiatedJmapCapabilities,
} from './jmap-capabilities';
import { resolveActualAccountId } from '@/lib/jmap-account-id';
import {
  andFilters,
  collectFilterConditions,
  convertFilterToJMAP,
  hasFolderCondition,
  isFilterOperator,
  type JMAPFilter,
} from '@/lib/filter-to-jmap';
import { OAuthJMAPClient } from '@/lib/oauth-jmap-client';
import { readStorage, writeStorage } from '@/lib/storage';
import { keywordPatchPath } from '@/lib/label-keywords';
import { isHttpCredentialRejection, OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import { resolveOAuthDiscoveryUrls } from '@/lib/oauth-discovery-url';
import { EVENT_SOURCE_PING_SECONDS, isEventStreamContentType } from './jmap-event-source';
import {
  subscribeToSharedJmapUpdates,
  type JmapSubscriptionEvent,
  type JmapSubscriptionState,
  type JmapSubscriptionSyncOutcome,
} from './jmap-subscription-manager';

// A body fallback is only a convenience copy of the message content; a blob
// past this size is not a body any client can render and must not fill memory.
const MAX_FALLBACK_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Reads a response body as text without buffering more than the limit.
 *
 * Args:
 *   response: Response carrying the body blob.
 *   maxBytes: Largest body accepted.
 *
 * Returns:
 *   The decoded body text.
 *
 * Raises:
 *   Error: The body exceeds `maxBytes`.
 */
async function readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Fallback body exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Fallback body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The lock is already gone when the stream was cancelled.
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface JMAPStateSnapshot {
  mailboxState: string;
  emailObjectState: string;
  savedAt: number;
}

interface StalwartConfig {
  baseUrl: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  oauthDiscoveryUrls: string[];
  oauthClientId?: string;
}

const baseUrl = process.env.STALWART_BASE_URL || 'http://stalwart:8080';
const oauthDiscoveryUrls = resolveOAuthDiscoveryUrls({
  STALWART_BASE_URL: baseUrl,
  STALWART_PUBLIC_URL: process.env.STALWART_PUBLIC_URL,
  OAUTH_DISCOVERY_URL: process.env.OAUTH_DISCOVERY_URL,
});
if (oauthDiscoveryUrls.length > 0) {
  logger.debug(`[StalwartProvider] Using OAuth discovery URL: ${oauthDiscoveryUrls[0]}`);
} else {
  logger.error(
    `[StalwartProvider] OAuth discovery URL not configured. OAUTH_DISCOVERY_URL: ${process.env.OAUTH_DISCOVERY_URL || 'not set'}, STALWART_PUBLIC_URL: ${process.env.STALWART_PUBLIC_URL || 'not set'}, STALWART_BASE_URL: ${baseUrl}`
  );
}

const config: StalwartConfig = {
  baseUrl,
  smtpHost: process.env.STALWART_SMTP_HOST || 'stalwart',
  smtpPort: parseInt(process.env.STALWART_SMTP_PORT || '587', 10),
  smtpSecure: process.env.STALWART_SMTP_SECURE === 'true',
  oauthDiscoveryUrls,
  oauthClientId: process.env.OAUTH_CLIENT_ID || '',
};

/** Returns whether a MIME type names a body part rather than an attachment. */
function isRenderedBodyType(type: unknown): boolean {
  if (typeof type !== 'string') return false;
  const mime = type.split(';')[0].trim().toLowerCase();
  return mime === 'text/plain' || mime === 'text/html';
}

/** Reads the server's Email/get limit from a JMAP session, with a safe fallback. */
function maxObjectsInGetForSession(session: unknown, accountId?: string): number {
  return resolveJmapCapabilities(session, accountId).core.maxObjectsInGet;
}

/**
 * Builds the JMAP keyword patch for one set of keyword changes.
 *
 * Args:
 *   changes: Direct keyword values plus added and removed keywords.
 *
 * Returns:
 *   A patch keyed by escaped `keywords/...` paths.
 */
function keywordPatchForChanges(changes: MessageKeywordChanges): Record<string, boolean | null> {
  const patch: Record<string, boolean | null> = {};

  for (const [key, value] of Object.entries(changes)) {
    if (key === 'add' || key === 'remove') continue;
    if (value === true || value === false || value === null) {
      patch[keywordPatchPath(key)] = value === false ? null : value;
    }
  }
  for (const keyword of changes.remove ?? []) {
    if (keyword) patch[keywordPatchPath(keyword)] = null;
  }
  for (const keyword of changes.add ?? []) {
    if (keyword) patch[keywordPatchPath(keyword)] = true;
  }

  return patch;
}

/** Reads the server's Email/set limit from a JMAP session, with a safe fallback. */
function maxObjectsInSetForSession(session: unknown, accountId?: string): number {
  return resolveJmapCapabilities(session, accountId).core.maxObjectsInSet;
}

/**
 * Resolves the disposition of a leaf body part.
 *
 * RFC 8621 allows `disposition` to be null, and senders routinely leave it
 * unset on real attachments; a named non-body leaf is still an attachment.
 */
function resolveAttachmentDisposition(node: any): Attachment['disposition'] | undefined {
  if (node.disposition === 'attachment' || node.disposition === 'inline') {
    return node.disposition;
  }
  if (node.disposition !== undefined && node.disposition !== null) {
    return undefined;
  }
  const hasName = Boolean(node.name || node.filename);
  const hasCid = typeof node.cid === 'string' && node.cid.length > 0;
  if (!hasName && !hasCid && isRenderedBodyType(node.type)) {
    return undefined;
  }
  return hasCid ? 'inline' : 'attachment';
}

function mapServerAttachments(parts: JMAPBodyPart[]): Attachment[] {
  return parts
    .filter((part) => Boolean(part?.blobId))
    .map((part) => ({
      id: part.blobId!,
      filename: part.name || 'attachment',
      mime: part.type || 'application/octet-stream',
      size: part.size || 0,
      contentId: typeof part.cid === 'string' ? part.cid : undefined,
      disposition: (part.disposition === 'inline' ? 'inline' : 'attachment') as Attachment['disposition'],
    }));
}

/**
 * Resolves the attachments of one email.
 *
 * The server-computed `attachments` list is authoritative when present; the
 * `bodyStructure` walk is kept for responses that predate or omit it.
 */
function extractAttachmentsFromEmail(email: {
  attachments?: JMAPBodyPart[] | null;
  bodyStructure?: any;
}): Attachment[] {
  if (Array.isArray(email.attachments)) return mapServerAttachments(email.attachments);
  return email.bodyStructure ? extractAttachmentsFromBodyStructure(email.bodyStructure) : [];
}

function extractAttachmentsFromBodyStructure(part: any): Attachment[] {
  const attachments: Attachment[] = [];

  const walk = (node: any): void => {
    if (!node) return;
    const isMultipart =
      /^multipart\//i.test(node.type || '') ||
      Array.isArray(node.subParts) ||
      Array.isArray(node.parts);
    if (!isMultipart && node.blobId) {
      const disposition = resolveAttachmentDisposition(node);
      if (disposition) {
        attachments.push({
          id: node.blobId,
          filename: node.name || node.filename || 'attachment',
          mime: node.type || 'application/octet-stream',
          size: node.size || 0,
          contentId: typeof node.cid === 'string' ? node.cid : undefined,
          disposition,
        });
      }
    }
    if (Array.isArray(node.subParts)) {
      for (const subPart of node.subParts) walk(subPart);
    }
    if (Array.isArray(node.parts)) {
      for (const subPart of node.parts) walk(subPart);
    }
  };

  walk(part);
  return attachments;
}

/** Reads the value of the topmost instance from a `:all` header property. */
function unfoldHeaderValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\r?\n[ \t]+/g, ' ').trim();
}

function topHeaderValue(value: unknown): string {
  if (Array.isArray(value)) {
    return unfoldHeaderValue(value[0]);
  }
  return unfoldHeaderValue(value);
}

function normalizeHost(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '').replace(/\.+$/g, '').toLowerCase();
}

/**
 * Collects host/domain names allowed to author Authentication-Results.
 *
 * The topmost header can also come from an imported or client-supplied
 * message, so its authserv-id must match a configured server host or the
 * mailbox domain before its results are trusted.
 */
function collectTrustedAuthServIds(
  accountId?: string,
  accountAddress?: string
): string[] {
  const ids = new Set<string>();
  const configured = process.env.STALWART_AUTH_SERV_ID;
  if (configured) {
    for (const part of configured.split(/[\s,]+/)) {
      const host = normalizeHost(part);
      if (host) ids.add(host);
    }
  }
  const base = process.env.STALWART_BASE_URL?.trim() || config.baseUrl;
  try {
    const host = normalizeHost(new URL(base).hostname);
    if (host) ids.add(host);
  } catch {}
  const publicUrl = process.env.STALWART_PUBLIC_URL?.trim();
  if (publicUrl) {
    try {
      const host = normalizeHost(new URL(publicUrl).hostname);
      if (host) ids.add(host);
    } catch {}
  }
  for (const source of [accountId, accountAddress]) {
    if (!source) continue;
    const at = source.lastIndexOf('@');
    if (at < 0) continue;
    const domain = normalizeHost(source.slice(at + 1));
    if (domain) ids.add(domain);
  }
  return [...ids];
}

function parseAuthServId(header: string): string | undefined {
  let first = header.split(';')[0]?.trim() || '';
  first = first.replace(/^Authentication-Results:\s*/i, '');
  if (!first) return undefined;
  const quoted = first.match(/^"((?:[^"\\]|\\.)*)"/);
  const value = quoted
    ? quoted[1].replace(/\\(.)/g, '$1')
    : first.split(/\s+/)[0];
  const host = normalizeHost(value);
  return host || undefined;
}

function isTrustedAuthServId(header: string, trustedIds: string[]): boolean {
  if (!header) return false;
  const authServId = parseAuthServId(header);
  if (!authServId) return false;
  return trustedIds.some(
    (trusted) =>
      authServId === trusted || (trusted.includes('.') && authServId.endsWith(`.${trusted}`))
  );
}

function trustedAuthResultsHeader(rawHeader: string, trustedIds: string[]): string {
  return isTrustedAuthServId(rawHeader, trustedIds) ? rawHeader : '';
}

function sessionAccountAddress(session: unknown, accountId: string): string | undefined {
  const accounts = (session as { accounts?: Record<string, unknown> } | null)?.accounts;
  const account = accounts?.[accountId] as { email?: unknown; name?: unknown } | undefined;
  for (const value of [account?.email, account?.name]) {
    if (typeof value === 'string' && value.includes('@')) return value;
  }
  return undefined;
}

/** Reads the result token at the start of a Received-SPF header. */
function parseReceivedSpfStatus(header: string): SourceAuthStatus | undefined {
  const match = header.trimStart().match(/^([a-z]+)/i);
  if (!match) return undefined;
  const status = match[1].toLowerCase();
  return SOURCE_AUTH_STATUS_VALUES.has(status as SourceAuthStatus)
    ? (status as SourceAuthStatus)
    : undefined;
}

function splitOutsideQuotes(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  let escaped = false;
  for (const char of input) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (inQuote && char === '\\') {
      current += char;
      escaped = true;
      continue;
    }
    if (char === '"') {
      inQuote = !inQuote;
      current += char;
      continue;
    }
    if (char === delimiter && !inQuote) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function parseSpfParameterValue(rawValue: string): string {
  const value = rawValue.trim();
  if (!value) return '';
  if (value.startsWith('"')) {
    let result = '';
    let escaped = false;
    for (let i = 1; i < value.length; i++) {
      const char = value[i];
      if (escaped) {
        result += char;
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        break;
      } else {
        result += char;
      }
    }
    return result;
  }
  const token = value.match(/^[^\s(]+/);
  return token ? token[0].replace(/^<|>$/g, '') : '';
}

function parseReceivedSpfParameters(header: string): Map<string, string> {
  const params = new Map<string, string>();
  const paramPattern = /([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*("(?:\\.|[^"])*"|[^\s;()]+)/g;
  for (const segment of splitOutsideQuotes(header, ';')) {
    for (const match of segment.matchAll(paramPattern)) {
      const name = match[1].toLowerCase();
      const value = parseSpfParameterValue(match[2]);
      if (name && value) params.set(name, value);
    }
  }
  return params;
}

/** Reads the sender domain from envelope-from or helo of a Received-SPF header. */
function extractReceivedSpfDomain(header: string): string | undefined {
  const params = parseReceivedSpfParameters(header);
  const identity = params.get('identity')?.toLowerCase();
  const value =
    identity === 'helo'
      ? params.get('helo')
      : params.get('envelope-from') ?? params.get('helo');
  if (!value) return undefined;
  const cleaned = value.replace(/^<|>$/g, '');
  const at = cleaned.lastIndexOf('@');
  return at >= 0 ? cleaned.slice(at + 1) : cleaned;
}

const SOURCE_AUTH_STATUS_VALUES = new Set<SourceAuthStatus>([
  'pass',
  'fail',
  'neutral',
  'softfail',
  'temperror',
  'permerror',
  'none',
]);

// Auth-Results header clauses look like:
// "dkim=pass header.d=example.com header.s=selector; spf=pass smtp.mailfrom=user@example.com; dmarc=pass header.from=example.com"
// Scope every lookup to the clause for the requested mechanism so that a
// field belonging to a different mechanism is never picked up by mistake.
function findAuthClause(header: string, mechanism: string): string | undefined {
  return header
    .split(';')
    .map((part) => part.trim())
    .find((part) => new RegExp(`^${mechanism}\\s*=`, 'i').test(part));
}

function parseClauseStatus(clause: string, mechanism: string): SourceAuthStatus | undefined {
  const match = clause.match(new RegExp(`^${mechanism}\\s*=\\s*(\\w+)`, 'i'));
  if (!match) return undefined;
  const value = match[1].toLowerCase();
  return SOURCE_AUTH_STATUS_VALUES.has(value as SourceAuthStatus)
    ? (value as SourceAuthStatus)
    : undefined;
}

function extractAuthField(text: string, field: string): string | undefined {
  const match = text.match(new RegExp(`${field}=([^\\s;]+)`, 'i'));
  if (!match) return undefined;
  const value = match[1];
  const at = value.indexOf('@');
  return at >= 0 ? value.slice(at + 1) : value;
}

function parseSpfResult(
  authResultsHeader: string,
  receivedSpfHeader: string,
  allowReceivedSpfFallback = true
): SourceAuthResult {
  const clause = findAuthClause(authResultsHeader, 'spf');
  if (clause) {
    return {
      status: parseClauseStatus(clause, 'spf') ?? 'unavailable',
      domain: extractAuthField(clause, 'smtp\\.mailfrom') || extractAuthField(clause, 'smtp\\.helo'),
    };
  }
  if (!allowReceivedSpfFallback) return { status: 'unavailable' };
  const status = parseReceivedSpfStatus(receivedSpfHeader);
  if (status) {
    return {
      status,
      domain: extractReceivedSpfDomain(receivedSpfHeader),
    };
  }
  return { status: 'unavailable' };
}

function parseDkimResult(authResultsHeader: string, dkimSignatureHeader: string): SourceAuthResult {
  const clause = findAuthClause(authResultsHeader, 'dkim');
  const domain =
    (clause && extractAuthField(clause, 'header\\.d')) || extractAuthField(dkimSignatureHeader, 'd');
  if (clause) {
    return { status: parseClauseStatus(clause, 'dkim') ?? 'unavailable', domain };
  }
  return { status: 'unavailable', domain };
}

/** An attachment leaf of an email body structure (RFC 8621, section 4.1.4). */
type AttachmentPart = {
  blobId: string;
  type: string;
  name: string;
  disposition: 'attachment' | 'inline';
  cid?: string;
};

/**
 * Stores the content of one attachment as a blob of its own.
 *
 * Args:
 *   client: JMAP client of the account.
 *   accountId: Account that stores the message.
 *   attachment: Attachment to store, carrying either content or a blob id of
 *     the draft being replaced (its content is embedded in the new message).
 *
 * Returns:
 *   The body part referencing the stored content.
 */
async function uploadAttachmentPart(
  client: JMAPClient,
  accountId: string,
  attachment: OutgoingAttachment
): Promise<AttachmentPart> {
  let blobId = attachment.blobId;

  if (!blobId) {
    if (!attachment.data) {
      throw new Error(`Attachment ${attachment.filename} has no content and no blob id`);
    }
    blobId = await client.uploadBlob(attachment.data, accountId, attachment.mime);
  }

  const disposition = attachment.disposition === 'inline' ? 'inline' : 'attachment';
  const contentId = attachment.contentId?.trim().replace(/^<|>$/g, '');

  return {
    blobId,
    type: attachment.mime,
    name: attachment.filename,
    disposition,
    ...(disposition === 'inline' ? { cid: contentId || createInlineContentId() } : {}),
  };
}

/**
 * Assembles the body structure of an outgoing email.
 *
 * RFC 8621 (section 4.6) forbids setting `attachments` next to `bodyStructure`,
 * so attachments are leaves of a multipart/mixed tree instead.
 *
 * Args:
 *   bodyPart: Part carrying the body text.
 *   attachmentParts: Attachment leaves to append.
 *
 * Returns:
 *   The body structure to send.
 */
function buildBodyStructure(
  bodyPart: Record<string, unknown>,
  attachmentParts: AttachmentPart[]
): Record<string, unknown> {
  if (attachmentParts.length === 0) {
    return bodyPart;
  }

  const inlineParts = attachmentParts.filter((part) => part.disposition === 'inline');
  const regularParts = attachmentParts.filter((part) => part.disposition !== 'inline');
  // Inline images referenced from the HTML belong in multipart/related next to
  // the HTML part, or clients show them as separate attachments instead of in
  // place. RFC 8621 EmailBodyPart.type carries only the media type.
  let bodyWithInline = bodyPart;
  if (inlineParts.length > 0) {
    const mediaType =
      typeof bodyPart.type === 'string'
        ? bodyPart.type.split(';')[0].trim().toLowerCase()
        : '';
    const alternativeParts = Array.isArray(bodyPart.subParts)
      ? (bodyPart.subParts as Array<Record<string, unknown>>)
      : undefined;
    if (mediaType === 'multipart/alternative' && alternativeParts && alternativeParts.length > 0) {
      const htmlIndex = alternativeParts.findIndex(
        (part) =>
          typeof part.type === 'string' &&
          part.type.split(';')[0].trim().toLowerCase() === 'text/html'
      );
      const index = htmlIndex >= 0 ? htmlIndex : alternativeParts.length - 1;
      const related = {
        type: 'multipart/related',
        subParts: [alternativeParts[index]!, ...inlineParts],
      };
      bodyWithInline = {
        ...bodyPart,
        subParts: [
          ...alternativeParts.slice(0, index),
          related,
          ...alternativeParts.slice(index + 1),
        ],
      };
    } else {
      bodyWithInline = {
        type: 'multipart/related',
        subParts: [bodyPart, ...inlineParts],
      };
    }
  }

  if (regularParts.length === 0) {
    return bodyWithInline;
  }
  return { type: 'multipart/mixed', subParts: [bodyWithInline, ...regularParts] };
}

/**
 * Stores every attachment of an outgoing email.
 *
 * Args:
 *   client: JMAP client of the account.
 *   accountId: Account that stores the message.
 *   attachments: Attachments to store.
 *
 * Returns:
 *   The attachment leaves of the email body structure.
 */
async function uploadAttachmentParts(
  client: JMAPClient,
  accountId: string,
  attachments: OutgoingAttachment[]
): Promise<AttachmentPart[]> {
  const parts: AttachmentPart[] = [];
  for (const attachment of attachments) {
    parts.push(await uploadAttachmentPart(client, accountId, attachment));
  }
  return parts;
}

/**
 * Reads the attachment references of a stored draft.
 *
 * Every save replaces the draft object, so the composer has to be handed the
 * references of the replacement: a blob id only works while the email holding
 * it exists.
 *
 * Args:
 *   client: JMAP client of the account.
 *   accountId: Account holding the draft.
 *   draftId: Stored draft to read.
 *
 * Returns:
 *   The attachments of the draft, addressed by blob id.
 */
async function readDraftAttachments(
  client: JMAPClient,
  accountId: string,
  draftId: string
): Promise<DraftAttachment[]> {
  const emails = await client.getEmails([draftId], { accountId, properties: ['bodyStructure'] });
  const bodyStructure = emails[0]?.bodyStructure;
  return draftAttachmentsFromMessage(
    bodyStructure ? extractAttachmentsFromBodyStructure(bodyStructure) : []
  );
}


/**
 * Refuses attachment references that do not belong to the draft being replaced.
 *
 * A blob id is only valid while an email references it; accepting one from an
 * arbitrary message would let a caller attach stored content it cannot read or
 * lose the blob when the original draft disappears.
 *
 * Args:
 *   client: JMAP client of the account.
 *   accountId: JMAP account holding the draft.
 *   draftId: Draft being replaced, if any.
 *   attachments: Attachments requested for the replacement.
 *
 * Raises:
 *   Error: when a referenced blob is not an attachment of the draft.
 */
async function validateDraftAttachmentReferences(
  client: JMAPClient,
  accountId: string,
  draftId: string | undefined,
  attachments: OutgoingAttachment[]
): Promise<void> {
  const blobAttachments = attachments.filter((attachment) => attachment.blobId);
  if (blobAttachments.length === 0) return;

  if (!draftId) {
    throw new Error(
      `Attachment ${blobAttachments[0]!.filename} references blob ${blobAttachments[0]!.blobId} without an existing draft`
    );
  }

  const existing = await readDraftAttachments(client, accountId, draftId);
  const existingBlobs = new Set(existing.map((attachment) => attachment.blobId));
  const invalid = blobAttachments.find(
    (attachment) => !existingBlobs.has(attachment.blobId)
  );
  if (invalid) {
    throw new Error(
      `Attachment ${invalid.filename} references blob ${invalid.blobId} that does not belong to draft ${draftId}`
    );
  }
}

function parseDmarcResult(authResultsHeader: string): SourceAuthResult {
  const clause = findAuthClause(authResultsHeader, 'dmarc');
  if (!clause) return { status: 'unavailable' };
  return {
    status: parseClauseStatus(clause, 'dmarc') ?? 'unavailable',
    domain: extractAuthField(clause, 'header\\.from'),
  };
}

/** Maps one Authentication-Results mechanism onto the message auth badge value. */
function parseAuthResultValue(
  text: string,
  mechanism: string
): import('@/lib/types').AuthResult {
  const escaped = mechanism.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `(?:^|[;\\s])${escaped}\\s*=\\s*(pass|fail|none|neutral|softfail|temperror|permerror)`,
    'gi'
  );
  const matches = [...text.matchAll(re)];
  if (matches.length === 0) return 'none';
  let result: import('@/lib/types').AuthResult = 'none';
  for (const match of matches) {
    const value = match[1].toLowerCase();
    if (value === 'fail' || value === 'softfail' || value === 'permerror' || value === 'temperror') {
      return 'fail';
    }
    if (value === 'pass') result = 'pass';
  }
  return result;
}

/** Maps a Received-SPF header onto the message auth badge value. */
function parseReceivedSpfAuthResult(header: string): import('@/lib/types').AuthResult {
  const status = parseReceivedSpfStatus(header);
  if (!status) return 'none';
  if (status === 'fail' || status === 'softfail' || status === 'permerror' || status === 'temperror') {
    return 'fail';
  }
  return status === 'pass' ? 'pass' : 'none';
}

function normalizeMimeType(type: unknown): string {
  return typeof type === 'string' ? type.split(';')[0].trim().toLowerCase() : '';
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Renders the server's ordered body part list into the text or HTML body.
 *
 * RFC 8621 section 4.1.4 can place a text/plain part in `htmlBody` (for a
 * plain-text-only message) and a text/html part in `textBody` (for an
 * HTML-only message); an HTML body must therefore escape plain-text parts.
 */
function findBodyPartByType(
  part: any,
  type: 'text/plain' | 'text/html'
): JMAPBodyPart | undefined {
  if (!part) return undefined;
  const partType = part.type || '';
  if (partType.includes(type) && part.blobId && !resolveAttachmentDisposition(part)) {
    return part as JMAPBodyPart;
  }
  for (const child of [...(part.subParts ?? []), ...(part.parts ?? [])]) {
    const found = findBodyPartByType(child, type);
    if (found) return found;
  }
  return undefined;
}

async function renderBodyParts(
  parts: JMAPBodyPart[] | undefined,
  mode: 'text' | 'html',
  bodyValues: JMAPEmail['bodyValues'] | undefined,
  downloadPart: (
    part: JMAPBodyPart,
    mime: 'text/plain' | 'text/html'
  ) => Promise<string | undefined>
): Promise<string | undefined> {
  if (!parts || parts.length === 0) return undefined;
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const type = normalizeMimeType(part.type);
    const isHtml = type === 'text/html';
    const isPlain = type === 'text/plain';
    if (!isHtml && !isPlain && type !== '') continue;
    const partId = part.partId ?? undefined;
    let value = partId ? bodyValues?.[partId]?.value : undefined;
    if (typeof value !== 'string' && part.blobId) {
      value = await downloadPart(part, isHtml ? 'text/html' : 'text/plain');
    }
    if (typeof value !== 'string' || value.length === 0) continue;
    if (mode === 'html') {
      chunks.push(isHtml ? value : escapeHtmlText(value));
    } else if (!isHtml) {
      chunks.push(value);
    }
  }
  return chunks.length > 0 ? chunks.join('\n') : undefined;
}

/**
 * Collects the `List-Unsubscribe` headers returned by a JMAP `Email/get`.
 *
 * Args:
 *   email: Email object as returned by the server.
 *
 * Returns:
 *   The headers keyed by their lowercase name, or undefined when the message
 *   carries neither.
 */
function listUnsubscribeHeaders(email: Record<string, unknown>): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const unsubscribe = unfoldHeaderValue(email['header:List-Unsubscribe']);
  const post = unfoldHeaderValue(email['header:List-Unsubscribe-Post']);
  if (unsubscribe) {
    headers['list-unsubscribe'] = unsubscribe;
  }
  if (post) {
    headers['list-unsubscribe-post'] = post;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Builds the source handle of one message from its Email/get object.
 *
 * The handle resolves the blob lazily: reading the diagnostics of a selection
 * must not download the messages themselves.
 *
 * Args:
 *   client: JMAP client of the account.
 *   actualAccountId: JMAP account that owns the message.
 *   email: Email object as the server returned it.
 *   trustedAuthServIds: Hosts allowed to author Authentication-Results.
 *
 * Returns:
 *   The source handle, or null when the server reported no blob for the message.
 */
function buildMessageSourceHandle(
  client: JMAPClient,
  actualAccountId: string,
  email: JMAPEmail & Record<string, any>,
  trustedAuthServIds: string[]
): MessageSourceHandle | null {
  // email.blobId (RFC 8621 §4.1.1), not bodyStructure.blobId — a
  // multipart container has no raw content blob of its own.
  const blobId: string | undefined = email.blobId;
  if (!blobId) {
    return null;
  }

  const messageId = email.id;
  const size: number = typeof email.size === 'number' ? email.size : 0;
  const from = email.from?.[0] || { email: 'unknown' };
  const rawAuthResultsHeader = topHeaderValue(email['header:Authentication-Results:all']);
  const authHeaderRejected =
    rawAuthResultsHeader.length > 0 &&
    !isTrustedAuthServId(rawAuthResultsHeader, trustedAuthServIds);
  const authResultsHeader = authHeaderRejected
    ? ''
    : trustedAuthResultsHeader(rawAuthResultsHeader, trustedAuthServIds);
  const receivedSpfHeader = topHeaderValue(email['header:Received-SPF:all']);
  const dkimSignatureHeader = topHeaderValue(email['header:DKIM-Signature:all']);
  const rawMessageId = unfoldHeaderValue(email['header:Message-ID']);
  const messageIdHeader: string | undefined = rawMessageId || undefined;

  const diagnostics: MessageSourceDiagnostics = {
    from: { email: from.email, name: from.name },
    to: (email.to || []).map((t: any) => ({ email: t.email, name: t.name })),
    cc: email.cc?.map((c: any) => ({ email: c.email, name: c.name })),
    subject: email.subject || '',
    messageId: messageIdHeader,
    spf: parseSpfResult(authResultsHeader, receivedSpfHeader, !authHeaderRejected),
    dkim: parseDkimResult(authResultsHeader, dkimSignatureHeader),
    dmarc: parseDmarcResult(authResultsHeader),
  };

  return {
    size,
    diagnostics,
    openStream: async () => {
      const response = await client.downloadBlob(blobId, actualAccountId, {
        name: `${messageId}.eml`,
        type: 'message/rfc822',
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(
          new Error(
            `Failed to download message source: ${response.status} ${response.statusText}`
          ),
          { status: response.status }
        );
      }
      return response.body;
    },
  };
}

/**
 * Raised when the draft a save would replace no longer exists.
 *
 * Another window replaced or deleted it, so storing this save would leave a
 * second copy of the same draft behind. Routes answer it with a conflict.
 */
export class DraftConflictError extends Error {
  constructor(draftId: string) {
    super(`Draft ${draftId} no longer exists; refusing to save a duplicate`);
    this.name = 'DraftConflictError';
  }
}

/**
 * Raised when a bulk archive cannot reach any archive folder.
 *
 * Archiving into an empty mailbox set is rejected by RFC 8621 servers and any
 * other folder loses the message, so the request is refused instead.
 */
export class ArchiveFolderUnavailableError extends Error {
  constructor() {
    super('Archive folder is missing and could not be created; no messages were archived');
    this.name = 'ArchiveFolderUnavailableError';
  }
}

/**
 * Raised when a message cannot be marked as spam because the account has no Spam folder.
 *
 * Moving into a missing folder used to be a silent no-op, leaving the user
 * with a message that never left its mailbox.
 */
export class SpamFolderUnavailableError extends Error {
  constructor() {
    super('Spam folder is missing; no messages were moved to spam');
    this.name = 'SpamFolderUnavailableError';
  }
}

const ARCHIVE_FOLDER_NAME = 'Archive';

/**
 * Finds the archive mailbox among the mailboxes of an account.
 *
 * The role wins over the name: a mailbox called "Archived Trash" still carries
 * the trash role, and archiving into it deletes mail. Only a mailbox without a
 * role is recognised by its name.
 *
 * Args:
 *   mailboxes: Mailboxes as the server reports them.
 *
 * Returns:
 *   The archive mailbox, or undefined when the account has none.
 */
function findArchiveMailbox<T extends { name: string; role?: string | null }>(
  mailboxes: T[]
): T | undefined {
  return (
    mailboxes.find((mailbox) => mailbox.role === 'archive') ??
    mailboxes.find((mailbox) => !mailbox.role && mailbox.name.toLowerCase().includes('archive'))
  );
}

/**
 * Creates the archive mailbox and returns its id.
 *
 * The role is assigned first so other clients recognise the folder; servers that
 * refuse to assign a role on create still get a plain folder, which the name
 * lookup finds.
 *
 * Args:
 *   client: JMAP client of the account.
 *   accountId: Account to create the folder in.
 *
 * Returns:
 *   The id of the created mailbox, or undefined when the server refused.
 *
 * Raises:
 *   Error: The request itself failed, so the outcome is unknown.
 */
async function createArchiveMailbox(
  client: JMAPClient,
  accountId: string
): Promise<string | undefined> {
  // Servers may refuse to assign a role on create, so a plain folder serves as a fallback.
  for (const role of ['archive', null]) {
    const response = await client.request([
      [
        'Mailbox/set',
        {
          accountId,
          create: { archive: { name: ARCHIVE_FOLDER_NAME, role } },
        },
        '0',
      ],
    ]);

    const data = response.methodResponses[0]?.[1] as
      | { created?: Record<string, { id: string }> }
      | undefined;
    const createdId = data?.created ? Object.values(data.created)[0]?.id : undefined;
    if (createdId) {
      return createdId;
    }
  }

  return undefined;
}

/**
 * Returns the id of the account's archive mailbox, creating it when missing.
 *
 * Archiving must land in a real archive folder: an empty `mailboxIds` is
 * rejected by RFC 8621 servers and any other folder silently loses the message.
 *
 * Args:
 *   client: JMAP client of the account.
 *   accountId: Account to resolve the folder for.
 *   mailboxes: Mailboxes the account reported.
 *
 * Returns:
 *   Id of the existing or newly created archive mailbox.
 *
 * Raises:
 *   ArchiveFolderUnavailableError: The folder is missing and the server refused to create it.
 *   Error: A request failed, so the archive state of the account is unknown.
 */
async function resolveArchiveMailbox(
  client: JMAPClient,
  accountId: string,
  mailboxes: Array<{ id: string; name: string; role?: string | null }>
): Promise<string> {
  const existing = findArchiveMailbox(mailboxes);
  if (existing) {
    return existing.id;
  }

  let creationFailure: Error | null = null;
  try {
    const createdId = await createArchiveMailbox(client, accountId);
    if (createdId) {
      return createdId;
    }
  } catch (error) {
    creationFailure = error instanceof Error ? error : new Error(String(error));
  }

  // A parallel request may have created the folder after this account was listed.
  const refreshed = findArchiveMailbox(await client.getMailboxes(accountId));
  if (refreshed) {
    return refreshed.id;
  }

  // A failed request means the folder may exist despite the refusal: report the failure, not the absence.
  if (creationFailure) {
    throw creationFailure;
  }

  throw new ArchiveFolderUnavailableError();
}

/**
 * Maps a JMAP mailbox onto the folder shape of the mail workspace.
 *
 * Args:
 *   mailbox: Mailbox as the server reports it.
 *
 * Returns:
 *   Folder carrying the role, counts, parent id and sort order.
 */
function toFolder(mailbox: {
  id: string;
  name: string;
  role?: string | null;
  unreadEmails?: number;
  totalEmails?: number;
  parentId?: string | null;
  sortOrder?: number;
}): Folder {
  let role: Folder['role'] = 'custom';
  if (mailbox.role) {
    if (mailbox.role === 'junk') {
      role = 'spam';
    } else if (['inbox', 'sent', 'drafts', 'trash', 'spam', 'archive'].includes(mailbox.role)) {
      role = mailbox.role as Folder['role'];
    }
  }

  return {
    id: mailbox.id,
    name: mailbox.name,
    role,
    unreadCount: mailbox.unreadEmails || 0,
    totalCount: mailbox.totalEmails || 0,
    parentId: mailbox.parentId ?? undefined,
    sortOrder: mailbox.sortOrder,
  };
}

const SYSTEM_FOLDER_ROLE_IDS = new Set(['inbox', 'sent', 'drafts', 'trash', 'spam', 'archive']);

/**
 * Finds the mailbox a concrete id, system role, or display name names.
 *
 * Exact id matches win over roles, and roles win over names, so a custom
 * folder named like a system folder never shadows it.
 *
 * Args:
 *   mailboxes: Mailboxes of the account.
 *   folderId: Concrete mailbox id, system folder role, or mailbox name.
 *
 * Returns:
 *   The matching mailbox, or undefined when none matches.
 */
function findMailboxForFolder<
  T extends { id: string; role?: string | null; name?: string | null }
>(mailboxes: T[], folderId: string): T | undefined {
  const normalized = folderId.toLowerCase();
  return (
    mailboxes.find((mailbox) => mailbox.id === folderId) ??
    mailboxes.find(
      (mailbox) =>
        mailbox.role?.toLowerCase() === normalized ||
        (normalized === 'spam' && mailbox.role?.toLowerCase() === 'junk')
    ) ??
    mailboxes.find((mailbox) => mailbox.name?.toLowerCase() === normalized)
  );
}

// A role mapping only changes when a folder is renamed or recreated, so keeping
// it turns a listing of a system folder into one request instead of two.
const MAILBOX_ROLE_CACHE_TTL_MS = 5 * 60 * 1000;

const MESSAGE_ID_QUERY_LIMIT = 10_000;
// Pages can repeat ids when messages move between requests, so termination
// counts what the server returned rather than what was kept.
const MESSAGE_ID_SCAN_LIMIT = 50_000;
const QUICK_FILTER_SCAN_LIMIT = 1000;
const QUICK_FILTER_KEYS = new Set(['inMailbox', 'hasKeyword', 'notKeyword', 'hasAttachment']);
const LISTING_PROPERTIES = [
  'id',
  'threadId',
  'from',
  'to',
  'subject',
  'receivedAt',
  'preview',
  'hasAttachment',
  'size',
  'keywords',
  'bodyStructure',
];
// A counter needs nothing but who sent a message, when it arrived, and its labels.
const COUNTER_PROPERTIES = ['id', 'from', 'receivedAt', 'keywords'];

/**
 * Tells whether a quick filter alone may be reapplied on the client.
 *
 * Only a filter that names nothing but the quick-filter predicates can be
 * rebuilt here: dropping any other predicate would widen the result to messages
 * the caller never asked for. A conjunction is checked server-side, and with
 * search terms present a local scan would return messages they exclude.
 *
 * Args:
 *   cleanFilter: Filter sent to the server.
 *   quickFilter: Named quick filter of the listing, when there is one.
 *
 * Returns:
 *   True when the whole filter can be evaluated locally.
 */
function isQuickFilterOnly(cleanFilter: JMAPFilter, quickFilter?: string): boolean {
  const conditions = collectFilterConditions(cleanFilter);
  return (
    !isFilterOperator(cleanFilter) &&
    Object.keys(conditions).every((key) => QUICK_FILTER_KEYS.has(key)) &&
    (conditions.hasAttachment !== undefined ||
      conditions.hasKeyword !== undefined ||
      conditions.notKeyword !== undefined ||
      quickFilter !== undefined)
  );
}

/**
 * Builds the JMAP filter for one folder listing.
 *
 * The search text becomes one more condition rather than a filter of its own, so
 * a quick filter the user left on cannot drop it, and the composed tree keeps
 * the mailbox scope `convertFilterToJMAP` applies to every branch.
 *
 * Args:
 *   folderId: Folder the listing is scoped to.
 *   options: Search text, quick filter and the structured message filter.
 *   resolveFolderId: Maps a folder role or name to its mailbox id.
 *
 * Returns:
 *   The mailbox the query is scoped to and the filter to send to the server.
 */
function buildEmailQueryFilter(
  folderId: string,
  options: {
    q?: string;
    filter?: 'unread' | 'starred' | 'attachments';
    messageFilter?: import('@/lib/types').MessageFilter;
  },
  resolveFolderId?: (value: string) => string
): { mailboxId: string; cleanFilter: JMAPFilter } {
  const parts: JMAPFilter[] = [];

  if (options.messageFilter) {
    parts.push(
      convertFilterToJMAP(
        options.messageFilter.filterGroup,
        options.messageFilter.quickFilter,
        options.messageFilter.securityFilter,
        folderId,
        resolveFolderId
      )
    );
  } else {
    parts.push({ inMailbox: folderId });
  }

  if (options.filter === 'unread') {
    parts.push({ notKeyword: '$seen' });
  } else if (options.filter === 'starred') {
    parts.push({ hasKeyword: '$flagged' });
  } else if (options.filter === 'attachments') {
    parts.push({ hasAttachment: true });
  }

  if (options.q) {
    const q = options.q;
    parts.push({
      operator: 'OR',
      conditions: [{ from: q }, { to: q }, { subject: q }, { body: q }],
    });
  }

  const cleanFilter = andFilters(parts);
  const mailboxId = collectFilterConditions(cleanFilter).inMailbox || folderId;

  return { mailboxId, cleanFilter };
}

/**
 * Tells whether a query page leaves matching messages behind.
 *
 * A server may clamp the requested page size, so the ids of one page say nothing
 * about further matches on its own; the reported total does, and the cursor
 * advances by the ids the page actually returned.
 *
 * Args:
 *   page: Ids of the page, the position it reports and its match count.
 *   requestedPosition: Position the page was requested at.
 *   returned: Number of ids the caller kept from the page.
 *
 * Returns:
 *   True when more matches follow the page.
 */
function hasMoreAfterPage(
  page: { ids: string[]; position?: number; total?: number },
  requestedPosition: number,
  returned: number
): boolean {
  if (typeof page.total === 'number' && Number.isFinite(page.total)) {
    return (page.position ?? requestedPosition) + returned < page.total;
  }

  return page.ids.length > returned;
}

/**
 * Wraps a JMAP client so every call retries once through a token refresh.
 *
 * The stored expiry of an access token is a claim, not a fact: a token revoked,
 * or expired earlier than recorded, only fails once a request reaches the
 * server. Routing each call through `handleJMAPRequest` turns that failure into
 * one token refresh and one repeat of the same call, and keeps the decision
 * there: a reauthorization only when the credential stays refused, and no retry
 * at all for a network or server failure.
 *
 * Args:
 *   oauthClient: Client that owns the account's token and can refresh it.
 *   client: Client built from the account's current token.
 *
 * Returns:
 *   A client whose methods behave like the ones of `client`, each retried once
 *   when the server rejects the credential.
 */
function withTokenRefreshRetry(oauthClient: OAuthJMAPClient, client: JMAPClient): JMAPClient {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }

      return (...args: unknown[]) =>
        oauthClient.handleJMAPRequest(async (refreshedClient) => {
          const method = (refreshedClient as unknown as Record<PropertyKey, unknown>)[property];
          return (method as (...methodArgs: unknown[]) => Promise<unknown>).apply(
            refreshedClient,
            args
          );
        });
    },
  });
}

export class StalwartJMAPProvider implements MailProvider {
  private readonly mailboxRoleCache = new Map<string, { mailboxId: string; expiresAt: number }>();

  /**
   * Build the OAuth client for an account.
   *
   * Args:
   *   accountId: Account the client acts for.
   *
   * Returns:
   *   A client bound to the account's stored grant.
   *
   * Raises:
   *   Error: The OAuth configuration is missing.
   */
  private async getOAuthClient(accountId: string): Promise<OAuthJMAPClient> {
    const discoveryUrl = config.oauthDiscoveryUrls[0];
    if (!discoveryUrl || !config.oauthClientId) {
      throw new Error(
        'OAuth configuration missing: OAUTH_DISCOVERY_URL and OAUTH_CLIENT_ID are required'
      );
    }

    return new OAuthJMAPClient({
      discoveryUrl,
      discoveryUrls: config.oauthDiscoveryUrls,
      clientId: config.oauthClientId,
      baseUrl: config.baseUrl,
      accountId: accountId,
    });
  }

  /**
   * Refuse an account that holds no OAuth token.
   *
   * Args:
   *   oauthClient: Client bound to the account.
   *
   * Raises:
   *   OAuthReauthorizationRequiredError: Nothing can be sent without a token,
   *     so the user has to sign in again.
   */
  private async requireGrant(oauthClient: OAuthJMAPClient): Promise<void> {
    if (!(await oauthClient.hasValidToken())) {
      throw new OAuthReauthorizationRequiredError('No valid OAuth token stored for this account');
    }
  }

  /**
   * Build a JMAP client for an account from its stored OAuth token.
   *
   * Every call made through the returned client recovers from a token the
   * server rejects, so a token revoked before its stored expiry costs one
   * refresh instead of failing the operation.
   *
   * Args:
   *   accountId: Account whose token is used.
   *
   * Returns:
   *   A client that authenticates with the account's access token.
   *
   * Raises:
   *   Error: The OAuth configuration is missing.
   *   OAuthReauthorizationRequiredError: The account holds no valid token.
   */
  private async getClient(accountId: string): Promise<JMAPClient> {
    const oauthClient = await this.getOAuthClient(accountId);
    await this.requireGrant(oauthClient);
    return withTokenRefreshRetry(oauthClient, await oauthClient.getJMAPClient());
  }

  async syncAliases(
    accountId: string,
    aliases: Array<{ email: string; name?: string }>,
    options?: { removedEmails?: string[] }
  ): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const removedEmails = options?.removedEmails ?? [];

    if (removedEmails.length === 0) {
      await client.setIdentities(aliases, actualAccountId);
      return;
    }

    const account = session.accounts[actualAccountId] as
      | { name?: string; email?: string }
      | undefined;
    const primaryEmail = account?.name || account?.email || accountId;
    await client.setIdentities(aliases, actualAccountId, {
      previousEmails: removedEmails,
      protectedEmails: [primaryEmail],
    });
  }

  async getAccount(accountId: string): Promise<Account | null> {
    try {
      // The mailbox page treats a failed account lookup as a dead session, so a
      // revoked token is refreshed and classified here rather than left to
      // surface as an indistinguishable failure.
      const oauthClient = await this.getOAuthClient(accountId);
      await this.requireGrant(oauthClient);
      const session = await oauthClient.handleJMAPRequest((client) => client.getSession());

      const account = session.accounts[resolveActualAccountId(session, accountId)];

      if (!account) {
        const { logger } = await import('@/lib/logger');
        logger.warn(`No account found in session for accountId: ${accountId}`);
        return null;
      }

      return {
        id: account.id || accountId,
        email: account.name || accountId,
        displayName: account.name || accountId.split('@')[0],
      };
    } catch (error) {
      const { logger } = await import('@/lib/logger');
      logger.error('Failed to get account:', error instanceof Error ? error.message : error);
      throw error;
    }
  }

  /**
   * Reads the addresses the server reports as identities of an account.
   *
   * Args:
   *   accountId: Account whose identities are read.
   *
   * Returns:
   *   Identity addresses as the server reports them.
   */
  async getIdentityEmails(accountId: string): Promise<string[]> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const identities = await client.getIdentities(resolveActualAccountId(session, accountId));
    return identities.map((identity) => identity.email);
  }

  /**
   * Reads the identities the account may send from.
   *
   * Args:
   *   accountId: Account whose identities are read.
   *
   * Returns:
   *   Identities with their server ids, addresses and display names.
   */
  async getIdentities(
    accountId: string
  ): Promise<Array<{ id: string; email: string; name?: string }>> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    return client.getIdentities(resolveActualAccountId(session, accountId));
  }

  /**
   * Resolves the sender identity selected by the composer.
   *
   * Args:
   *   client: JMAP client of the account.
   *   accountId: JMAP account that owns the message.
   *   identityId: Identity picked by the user, if any.
   *
   * Returns:
   *   The matching identity, or null when the account default is used.
   *
   * Raises:
   *   Error: when the id does not belong to an identity of the account.
   */
  private async resolveSenderIdentity(
    client: JMAPClient,
    accountId: string,
    identityId?: string
  ): Promise<{ id: string; email: string; name?: string } | null> {
    if (!identityId) return null;

    const identities = await client.getIdentities(accountId);
    const identity = identities.find((item) => item.id === identityId);
    if (!identity) {
      throw new Error(`Sender identity ${identityId} was not found for the account`);
    }
    return identity;
  }

  /**
   * Counts the distinct messages the account holds across all its mailboxes.
   *
   * A mailbox reports a message once per mailbox it is filed in, so summing the
   * mailbox totals would count such a message twice. The count is reported only
   * when the query asks for it explicitly, and a missing count is an error
   * rather than zero, which would misreport the mailbox as empty.
   *
   * Args:
   *   accountId: Account to count.
   *
   * Returns:
   *   The number of messages the server reports for the account.
   *
   * Raises:
   *   Error: When the server answers without a usable total.
   */
  async getAccountMessageTotal(accountId: string): Promise<number> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const result = await client.queryEmails('', {
      accountId: actualAccountId,
      limit: 1,
      filter: {},
      calculateTotal: true,
    });

    if (typeof result.total !== 'number' || !Number.isFinite(result.total)) {
      throw new Error('Email/query did not report an account message total');
    }

    return result.total;
  }

  /**
   * Reads the mailbox storage quota of an account.
   *
   * Args:
   *   accountId: Account to inspect.
   *
   * Returns:
   *   The mailbox quota, or null when the server or account has no quota capability.
   */
  async getMailboxQuota(accountId: string): Promise<MailboxQuota | null> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    if (!resolveJmapCapabilities(session, actualAccountId).quota) {
      return null;
    }
    return selectMailboxQuota(await client.getQuotas(actualAccountId));
  }

  /**
   * Counts distinct messages carrying one keyword across the whole account.
   *
   * Args:
   *   accountId: Account to count.
   *   keyword: Native JMAP keyword to count.
   *
   * Returns:
   *   The number of messages the server reports for the keyword.
   *
   * Raises:
   *   Error: When the server answers without a usable total.
   */
  async getKeywordMessageCount(accountId: string, keyword: string): Promise<number> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const result = await client.queryEmails('', {
      accountId: actualAccountId,
      limit: 1,
      filter: { hasKeyword: keyword },
      calculateTotal: true,
    });

    if (typeof result.total !== 'number' || !Number.isFinite(result.total)) {
      throw new Error('Email/query did not report a keyword message count');
    }

    return result.total;
  }

  /**
   * Lists every message in the account that carries one keyword.
   *
   * Args:
   *   accountId: Account to query.
   *   keyword: Native JMAP keyword to match.
   *
   * Returns:
   *   Message ids carrying the keyword, newest first.
   */
  async getMessageIdsByKeyword(accountId: string, keyword: string): Promise<string[]> {
    if (!keyword) return [];

    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const pageSize = maxObjectsInGetForSession(session, actualAccountId);
    const ids = new Set<string>();
    let position = 0;

    for (;;) {
      const page = await client.queryEmails('', {
        accountId: actualAccountId,
        position,
        limit: pageSize,
        filter: { hasKeyword: keyword },
        sort: [{ property: 'receivedAt', isAscending: false }],
        calculateTotal: true,
      });
      const pageIds = page.ids ?? [];
      if (pageIds.length === 0) break;
      for (const id of pageIds) ids.add(id);
      position += pageIds.length;
      if (
        typeof page.total === 'number'
          ? position >= page.total
          : pageIds.length < pageSize
      ) {
        break;
      }
    }

    return [...ids];
  }

  async getFolders(accountId: string): Promise<Folder[]> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);
      const mailboxes = await client.getMailboxes(actualAccountId);

      if (!mailboxes || mailboxes.length === 0) {
        logger.warn(
          `[StalwartProvider] No mailboxes found for accountId: ${accountId}, actualAccountId: ${actualAccountId}`
        );
        return [];
      }

      this.rememberMailboxRoles(actualAccountId, mailboxes);

      return mailboxes.map(toFolder);
    } catch (error) {
      const stalwartUrl = config.baseUrl;
      if (
        error instanceof Error &&
        (error.message.includes('ECONNREFUSED') || error.message.includes('fetch failed'))
      ) {
        logger.error(
          `[StalwartProvider] Connection error in getFolders for accountId ${accountId}. Cannot connect to Stalwart at ${stalwartUrl}:`,
          error
        );
      } else {
        logger.error(`[StalwartProvider] Error in getFolders for accountId ${accountId}:`, error);
      }
      throw error;
    }
  }

  /**
   * Remembers the mailbox each system role names.
   *
   * The folder list is what a mailbox view loads first, so the mapping it
   * already carries saves the lookup the first listing would otherwise make.
   *
   * Args:
   *   accountId: JMAP account that owns the mailboxes.
   *   mailboxes: Mailboxes as the server reported them.
   */
  private rememberMailboxRoles(
    accountId: string,
    mailboxes: Array<{ id: string; role?: string | null }>
  ): void {
    const expiresAt = Date.now() + MAILBOX_ROLE_CACHE_TTL_MS;
    for (const mailbox of mailboxes) {
      if (!mailbox.role) continue;
      // Stalwart names the spam mailbox role "junk"; the app addresses it as
      // "spam", so both spellings share the entry.
      const role = mailbox.role === 'junk' ? 'spam' : mailbox.role;
      if (!SYSTEM_FOLDER_ROLE_IDS.has(role)) continue;
      this.mailboxRoleCache.set(`${accountId}:${role}`, { mailboxId: mailbox.id, expiresAt });
    }
  }

  /**
   * Resolves a system folder role to its mailbox id, remembering the result.
   *
   * Args:
   *   client: JMAP client of the account.
   *   accountId: JMAP account whose mailboxes are searched.
   *   folderId: Concrete mailbox id or a system folder role.
   *
   * Returns:
   *   The mailbox id of the matching folder, or the input when nothing matches.
   */
  private async cachedMailboxId(
    client: JMAPClient,
    accountId: string,
    folderId: string,
    options: { fresh?: boolean } = {}
  ): Promise<string> {
    if (!SYSTEM_FOLDER_ROLE_IDS.has(folderId)) {
      return folderId;
    }

    const key = `${accountId}:${folderId}`;
    if (!options.fresh) {
      const cached = this.mailboxRoleCache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.mailboxId;
      }
    }

    const mailboxes = await client.getMailboxes(accountId);
    const mailboxId = findMailboxForFolder(mailboxes, folderId)?.id ?? folderId;
    if (mailboxId !== folderId) {
      this.mailboxRoleCache.set(key, {
        mailboxId,
        expiresAt: Date.now() + MAILBOX_ROLE_CACHE_TTL_MS,
      });
    }
    return mailboxId;
  }

  /**
   * Builds a resolver from folder roles and names to mailbox ids.
   *
   * Args:
   *   client: JMAP client of the account.
   *   accountId: JMAP account whose mailboxes are read.
   *   filterGroup: Structured search filter to inspect.
   *
   * Returns:
   *   A resolver for folder conditions, or undefined when the filter names none.
   */
  private async buildFolderFilterResolver(
    client: JMAPClient,
    accountId: string,
    filterGroup: FilterGroup | undefined
  ): Promise<((value: string) => string) | undefined> {
    if (!filterGroup || !hasFolderCondition(filterGroup)) return undefined;
    const mailboxes = await client.getMailboxes(accountId);
    this.rememberMailboxRoles(accountId, mailboxes);
    return (value) => findMailboxForFolder(mailboxes, value)?.id ?? value;
  }

  async getMessages(
    accountId: string,
    folderId: string,
    options: {
      cursor?: string;
      limit?: number;
      q?: string;
      filter?: 'unread' | 'starred' | 'attachments';
      messageFilter?: import('@/lib/types').MessageFilter;
      lightweight?: boolean;
    }
  ): Promise<{ messages: MessageListItem[]; nextCursor?: string }> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);

      let position = 0;
      let queryState: string | undefined;
      let clientFilterOffset: number | undefined;

      if (options.cursor) {
        try {
          const cursorData = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf-8'));
          position = cursorData.position || 0;
          queryState = cursorData.queryState;
          clientFilterOffset =
            typeof cursorData.clientFilterOffset === 'number'
              ? cursorData.clientFilterOffset
              : undefined;
        } catch {
          position = 0;
        }
      }

      const resolvedFolderId = await this.cachedMailboxId(client, actualAccountId, folderId);
      const resolveFolderId = await this.buildFolderFilterResolver(
        client,
        actualAccountId,
        options.messageFilter?.filterGroup
      );
      const { mailboxId: mailboxIdToQuery, cleanFilter } = buildEmailQueryFilter(
        resolvedFolderId,
        options,
        resolveFolderId
      );
      const limit = options.limit || 50;

      logger.debug('[StalwartProvider] getMessages called:', {
        accountId,
        folderId,
        mailboxIdToQuery,
        options: {
          cursor: options.cursor,
          limit: options.limit,
          q: options.q,
          filter: options.filter,
          messageFilter: options.messageFilter ? JSON.stringify(options.messageFilter) : undefined,
        },
        cleanFilter: JSON.stringify(cleanFilter, null, 2),
      });

      const parsedMessageFilter =
        typeof options.messageFilter === 'string'
          ? JSON.parse(options.messageFilter)
          : options.messageFilter;

      const quickFilter = parsedMessageFilter?.quickFilter;
      const properties = options.lightweight ? COUNTER_PROPERTIES : LISTING_PROPERTIES;
      const quickFilterOnly = isQuickFilterOnly(cleanFilter, quickFilter);
      let emailIds: string[];
      let listedEmails: JMAPEmail[] | undefined;
      let hasMore: boolean;
      let nextClientFilterOffset: number | undefined;
      let nextQueryState = queryState;

      if (clientFilterOffset !== undefined) {
        // A page that already comes from the client-side scan continues there:
        // the server position would skip the messages the scan had to filter.
        const scan = await this.scanQuickFilteredIds(
          client,
          actualAccountId,
          mailboxIdToQuery,
          cleanFilter,
          quickFilter
        );
        emailIds = scan.ids.slice(clientFilterOffset, clientFilterOffset + limit);
        hasMore = scan.ids.length > clientFilterOffset + limit;
        nextClientFilterOffset = hasMore ? clientFilterOffset + limit : undefined;
      } else {
        try {
          const page = await client.listEmails(mailboxIdToQuery, {
            accountId: actualAccountId,
            position,
            limit: limit + 1,
            filter: cleanFilter,
            sort: [{ property: 'receivedAt', isAscending: false }],
            calculateTotal: true,
            properties,
          });

          logger.debug('[StalwartProvider] Query result:', {
            idsCount: page.ids.length,
            total: page.total,
            position: page.position,
            firstFewIds: page.ids.slice(0, 5),
          });

          emailIds = page.ids.slice(0, limit);
          listedEmails = page.emails;
          // A clamped page reports a total the cursor cannot be derived from, and
          // the ids it returned say how far the next page starts.
          hasMore = hasMoreAfterPage(page, position, emailIds.length);
          nextQueryState = page.queryState;
        } catch (error) {
          // An empty page stays authoritative: only a server that says it cannot
          // evaluate the filter justifies scanning the mailbox locally.
          if (!(error instanceof UnsupportedFilterError) || !quickFilterOnly || position > 0) {
            throw error;
          }

          logger.debug(
            '[StalwartProvider] Server rejected the quick filter, scanning client-side'
          );

          const scan = await this.scanQuickFilteredIds(
            client,
            actualAccountId,
            mailboxIdToQuery,
            cleanFilter,
            quickFilter
          );
          emailIds = scan.ids.slice(0, limit);
          hasMore = scan.ids.length > limit;
          nextClientFilterOffset = hasMore ? limit : undefined;
        }
      }

      if (emailIds.length === 0) {
        return { messages: [] };
      }

      const emails =
        listedEmails ??
        (await client.getEmails(emailIds, { accountId: actualAccountId, properties }));

      const emailsById = new Map(emails.map((email) => [email.id, email]));
      const messages: MessageListItem[] = emailIds.flatMap((id) => {
        const email = emailsById.get(id);
        if (!email) return [];
        const from = email.from?.[0] || { email: 'unknown' };
        const to = email.to || [];
        const isUnread = !email.keywords?.['$seen'];
        const isStarred = email.keywords?.['$flagged'] === true;
        const isImportant = email.keywords?.['$important'] === true;
        const attachments =
          email.hasAttachment && (email.attachments || email.bodyStructure)
            ? extractAttachmentsFromEmail(email)
                .filter((att) => att.disposition !== 'inline')
                .map((att) => ({ filename: att.filename, mime: att.mime }))
            : undefined;

        return [{
          id: email.id,
          threadId: email.threadId || email.id,
          from: {
            email: from.email,
            name: from.name,
          },
          to: to.map((addr) => ({
            email: addr.email || '',
            name: addr.name,
          })),
          subject: email.subject || '',
          snippet: email.preview || '',
          date: new Date(email.receivedAt),
          flags: {
            unread: isUnread,
            starred: isStarred,
            important: isImportant,
            hasAttachments: email.hasAttachment || false,
          },
          size: email.size || 0,
          attachments,
          keywords: email.keywords ?? {},
          isDraft: email.keywords?.['$draft'] === true,
        }];
      });

      let nextCursor: string | undefined;
      if (hasMore) {
        nextCursor = Buffer.from(
          JSON.stringify({
            position: clientFilterOffset === undefined ? position + emailIds.length : position,
            queryState: nextQueryState,
            clientFilterOffset: nextClientFilterOffset,
            folderId,
            q: options.q,
            filter: options.filter,
          })
        ).toString('base64url');
      }

      return { messages, nextCursor };
    } catch (error) {
      const stalwartUrl = config.baseUrl;
      if (
        error instanceof Error &&
        (error.message.includes('ECONNREFUSED') || error.message.includes('fetch failed'))
      ) {
        logger.error(
          `[StalwartProvider] Connection error in getMessages for accountId ${accountId}, folderId ${folderId}. Cannot connect to Stalwart at ${stalwartUrl}:`,
          error
        );
      } else {
        logger.error(
          `[StalwartProvider] Error in getMessages for accountId ${accountId}, folderId ${folderId}:`,
          error
        );
      }
      throw error;
    }
  }

  /**
   * Lists the ids of the messages a folder listing would show, without their content.
   *
   * Args:
   *   accountId: Account to read.
   *   folderId: Folder the listing is scoped to.
   *   options: Search text, quick filter and the structured message filter.
   *
   * Returns:
   *   Matching message ids, most recent first, at most MESSAGE_ID_QUERY_LIMIT.
   */
  async getMessageIds(
    accountId: string,
    folderId: string,
    options: {
      q?: string;
      filter?: 'unread' | 'starred' | 'attachments';
      messageFilter?: import('@/lib/types').MessageFilter;
    } = {}
  ): Promise<string[]> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const resolvedFolderId = await this.cachedMailboxId(client, actualAccountId, folderId);
    const resolveFolderId = await this.buildFolderFilterResolver(
      client,
      actualAccountId,
      options.messageFilter?.filterGroup
    );
    const { mailboxId, cleanFilter } = buildEmailQueryFilter(
      resolvedFolderId,
      options,
      resolveFolderId
    );

    const pageSize = maxObjectsInGetForSession(session, actualAccountId);
    const ids = new Set<string>();
    let position = 0;
    let scanned = 0;

    while (ids.size < MESSAGE_ID_QUERY_LIMIT && scanned < MESSAGE_ID_SCAN_LIMIT) {
      const page = await this.queryEmailIds(client, actualAccountId, mailboxId, cleanFilter, {
        position,
        limit: pageSize,
        quickFilter: options.messageFilter?.quickFilter,
      });

      for (const id of page.ids) ids.add(id);
      position += page.ids.length;
      scanned += page.ids.length;

      // A server may return fewer ids than asked for (RFC 8620 §5.5), so only
      // an empty page, the reported total or the client-side fallback ends it.
      if (page.ids.length === 0 || page.filteredByClient) break;
      if (page.total !== undefined && position >= page.total) break;
    }

    return [...ids].slice(0, MESSAGE_ID_QUERY_LIMIT);
  }

  /**
   * Runs one Email/query page and returns the ids it matches.
   *
   * A quick filter that yields nothing server-side is applied here instead:
   * Stalwart ignores filters it cannot evaluate, and an empty listing would
   * otherwise hide the matching messages from the folder view.
   *
   * Args:
   *   client: Client of the account.
   *   actualAccountId: JMAP account to query.
   *   mailboxId: Mailbox the filter is scoped to.
   *   cleanFilter: Filter to send to the server.
   *   options: Page to read and the quick filter to fall back to.
   *
   * Returns:
   *   The matching ids, the page the server reports and whether the ids came
   *   from the client-side fallback.
   */
  private async queryEmailIds(
    client: JMAPClient,
    actualAccountId: string,
    mailboxId: string,
    cleanFilter: JMAPFilter,
    options: { position?: number; limit: number; quickFilter?: string }
  ): Promise<{
    ids: string[];
    position?: number;
    total?: number;
    queryState?: string;
    filteredByClient?: boolean;
  }> {
    const quickFilterOnly = isQuickFilterOnly(cleanFilter, options.quickFilter);
    const mayFallBack = quickFilterOnly && (options.position || 0) === 0;

    try {
      return await client.queryEmails(mailboxId, {
        accountId: actualAccountId,
        position: options.position,
        limit: options.limit,
        filter: cleanFilter,
        sort: [{ property: 'receivedAt', isAscending: false }],
        calculateTotal: true,
        allowUnsupportedFilter: mayFallBack,
      });
    } catch (error) {
      // An empty answer stays authoritative: only a filter the server cannot
      // evaluate is reapplied here, so a legitimately empty quick filter costs
      // no mailbox scan.
      if (!(error instanceof UnsupportedFilterError) || !mayFallBack) {
        throw error;
      }
    }

    logger.debug('[StalwartProvider] Server rejected the quick filter, scanning client-side');

    const scan = await this.scanQuickFilteredIds(
      client,
      actualAccountId,
      mailboxId,
      cleanFilter,
      options.quickFilter
    );

    return { ids: scan.ids, filteredByClient: true };
  }

  /**
   * Rebuilds one page from a quick filter the server did not apply.
   *
   * The newest messages of the mailbox are requested without the filter and
   * the predicates are reapplied here over a bounded scan, so this path costs
   * an Email/get for the scanned ids rather than a query alone.
   *
   * Args:
   *   client: Client of the account.
   *   actualAccountId: JMAP account to query.
   *   mailboxId: Mailbox the filter is scoped to.
   *   cleanFilter: Filter whose quick-filter predicates are reapplied.
   *   quickFilter: Named quick filter of the listing, when there is one.
   *
   * Returns:
   *   Matching ids newest first and whether the scan stopped at its bound.
   */
  private async scanQuickFilteredIds(
    client: JMAPClient,
    actualAccountId: string,
    mailboxId: string,
    cleanFilter: JMAPFilter,
    quickFilter?: string
  ): Promise<{ ids: string[]; scanLimited: boolean }> {
    const unfiltered = await client.queryEmails(mailboxId, {
      accountId: actualAccountId,
      position: 0,
      limit: QUICK_FILTER_SCAN_LIMIT,
      filter: { inMailbox: mailboxId },
      sort: [{ property: 'receivedAt', isAscending: false }],
    });

    if (unfiltered.ids.length === 0) {
      return { ids: [], scanLimited: false };
    }

    const emails = await client.getEmails(unfiltered.ids, {
      accountId: actualAccountId,
      properties: ['id', 'hasAttachment', 'keywords'],
    });

    let filteredEmails = emails;
    const conditions = collectFilterConditions(cleanFilter);

    if (conditions.hasAttachment === true || quickFilter === 'hasAttachments') {
      filteredEmails = filteredEmails.filter((email) => email.hasAttachment === true);
    }

    if (conditions.hasKeyword) {
      const keyword = conditions.hasKeyword;
      filteredEmails = filteredEmails.filter((email) => {
        return email.keywords?.[keyword] === true;
      });
    }

    if (conditions.notKeyword) {
      const keyword = conditions.notKeyword;
      filteredEmails = filteredEmails.filter((email) => {
        return email.keywords?.[keyword] !== true;
      });
    }

    const scanLimited = unfiltered.ids.length >= QUICK_FILTER_SCAN_LIMIT;
    if (scanLimited) {
      logger.warn(
        '[StalwartProvider] Quick filter scan reached its bound; older matches may be missing',
        { mailboxId, scanned: unfiltered.ids.length }
      );
    }

    logger.debug('[StalwartProvider] Client-side filtering result:', {
      totalEmails: unfiltered.ids.length,
      filteredCount: filteredEmails.length,
      quickFilterType: quickFilter,
    });

    return { ids: filteredEmails.map((email) => email.id), scanLimited };
  }

  async getMessage(accountId: string, messageId: string): Promise<MessageDetail | null> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);
      const trustedAuthServIds = collectTrustedAuthServIds(
        accountId,
        sessionAccountAddress(session, actualAccountId)
      );
      const [message] = await this.loadMessageDetails(client, actualAccountId, [messageId], {
        throwOnMappingError: true,
        trustedAuthServIds,
      });
      return message ?? null;
    } catch (error) {
      // A failed lookup is not an absent message: the caller must be able to
      // answer with a server error instead of a 404 its user would trust.
      logger.error(
        `[StalwartProvider] Error in getMessage for accountId ${accountId}, messageId ${messageId}:`,
        error
      );
      throw error;
    }
  }

  /**
   * Loads the full view of several messages with one Email/get call.
   *
   * Args:
   *   client: Client of the account.
   *   actualAccountId: JMAP account the messages belong to.
   *   messageIds: Messages to load, in the order the caller wants them back.
   *   options: How a message the mapper cannot read is handled. A thread load
   *     skips it, since the rest of the conversation is still worth showing;
   *     a single-message load rethrows, because reporting it as absent would
   *     answer a failed read with a 404 its user would trust.
   *
   * Returns:
   *   Details of the messages the server still has and the mapper could read,
   *   in the order given.
   *
   * Raises:
   *   Error: A message could not be mapped and `throwOnMappingError` is set.
   */
  private async loadMessageDetails(
    client: JMAPClient,
    actualAccountId: string,
    messageIds: string[],
    options: { throwOnMappingError?: boolean; trustedAuthServIds?: string[] } = {}
  ): Promise<MessageDetail[]> {
    if (messageIds.length === 0) return [];

    const emails = await client.getEmails(messageIds, {
      accountId: actualAccountId,
      properties: [
        'id',
        'threadId',
        'mailboxIds',
        'keywords',
        'from',
        'to',
        'cc',
        'bcc',
        'replyTo',
        'subject',
        'receivedAt',
        'messageId',
        'inReplyTo',
        'references',
        'bodyStructure',
        'bodyValues',
        'textBody',
        'htmlBody',
        'attachments',
        'hasAttachment',
        'size',
        // Use RFC 8621 §4.1.2.1 raw header form so strict JMAP servers
        // (Stalwart v1+) accept structured RFC 2369/5322 headers.
        'header:Authentication-Results:all',
        'header:Received-SPF:all',
        'header:DKIM-Signature:all',
        'header:List-Unsubscribe',
        'header:List-Unsubscribe-Post',
      ],
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
    });

    const details = new Map<string, MessageDetail>();
    for (const email of emails) {
      try {
        details.set(
          email.id,
          await this.mapEmailToDetail(
            client,
            actualAccountId,
            email,
            options.trustedAuthServIds ?? []
          )
        );
      } catch (error) {
        logger.error('[StalwartProvider] Failed to map email to message detail', {
          messageId: email.id,
          error: error instanceof Error ? error.message : String(error),
        });
        if (options.throwOnMappingError) throw error;
      }
    }

    return messageIds
      .map((messageId) => details.get(messageId))
      .filter((message): message is MessageDetail => message !== undefined);
  }

  /**
   * Maps one JMAP email onto the message detail a client renders.
   *
   * Args:
   *   client: Client of the account, used when a body part has to be fetched.
   *   actualAccountId: JMAP account the email belongs to.
   *   email: Email object as returned by the server.
   *   trustedAuthServIds: Hosts allowed to author Authentication-Results.
   *
   * Returns:
   *   The message detail.
   */
  private async mapEmailToDetail(
    client: JMAPClient,
    actualAccountId: string,
    email: JMAPEmail,
    trustedAuthServIds: string[]
  ): Promise<MessageDetail> {
    const from = email.from?.[0] || { email: 'unknown' };

    const attachments = extractAttachmentsFromEmail(email);

    const downloadPart = async (
      part: JMAPBodyPart,
      mime: 'text/plain' | 'text/html'
    ): Promise<string | undefined> => {
      if (!part.blobId) return undefined;
      try {
        const response = await client.downloadBlob(part.blobId, actualAccountId, { type: mime });
        if (response.ok) {
          return await readResponseTextWithLimit(response, MAX_FALLBACK_BODY_BYTES);
        }
        await response.body?.cancel().catch(() => {});
      } catch (error) {
        if (isHttpCredentialRejection(error) || error instanceof OAuthReauthorizationRequiredError) {
          throw error;
        }
      }
      return undefined;
    };

    let textBody = await renderBodyParts(email.textBody, 'text', email.bodyValues, downloadPart);
    let htmlBody = await renderBodyParts(email.htmlBody, 'html', email.bodyValues, downloadPart);

    if ((!textBody || !htmlBody) && email.bodyStructure) {
      if (!textBody) {
        const textPart = findBodyPartByType(email.bodyStructure, 'text/plain');
        if (textPart) {
          textBody = await renderBodyParts([textPart], 'text', email.bodyValues, downloadPart);
        }
      }
      if (!htmlBody) {
        const htmlPart = findBodyPartByType(email.bodyStructure, 'text/html');
        if (htmlPart) {
          htmlBody = await renderBodyParts([htmlPart], 'html', email.bodyValues, downloadPart);
        }
      }
    }

    // Parse DKIM/SPF/DMARC from the topmost server-added headers
    const rawAuthHeader = topHeaderValue((email as any)['header:Authentication-Results:all']);
    const authHeaderRejected =
      rawAuthHeader.length > 0 && !isTrustedAuthServId(rawAuthHeader, trustedAuthServIds);
    const authHeader = authHeaderRejected
      ? ''
      : trustedAuthResultsHeader(rawAuthHeader, trustedAuthServIds);
    const spfHeader = topHeaderValue((email as any)['header:Received-SPF:all']);
    const parsedSpf = parseAuthResultValue(authHeader, 'spf');

    const authResults: import('@/lib/types').MessageAuthResults = {
      dkim: parseAuthResultValue(authHeader, 'dkim'),
      spf:
        parsedSpf !== 'none'
          ? parsedSpf
          : authHeaderRejected
            ? 'none'
            : parseReceivedSpfAuthResult(spfHeader),
      dmarc: parseAuthResultValue(authHeader, 'dmarc'),
    };

    return {
      id: email.id,
      threadId: email.threadId,
      folderIds: Object.keys(email.mailboxIds ?? {}),
      from: {
        email: from.email,
        name: from.name,
      },
      to: (email.to || []).map((t) => ({ email: t.email, name: t.name })),
      cc: email.cc?.map((c) => ({ email: c.email, name: c.name })),
      bcc: email.bcc?.map((b) => ({ email: b.email, name: b.name })),
      replyTo: email.replyTo?.map((r) => ({ email: r.email, name: r.name })),
      subject: email.subject || '',
      date: new Date(email.receivedAt),
      body: {
        text: textBody,
        html: htmlBody,
      },
      attachments,
      flags: {
        unread: !email.keywords?.['$seen'],
        starred: email.keywords?.['$flagged'] === true,
        important: email.keywords?.['$important'] === true,
        hasAttachments: attachments.length > 0,
      },
      ...(typeof email.size === 'number' ? { size: email.size } : {}),
      messageId: email.messageId?.[0],
      inReplyTo: email.inReplyTo?.[0],
      references: email.references,
      authResults,
      headers: listUnsubscribeHeaders(email as unknown as Record<string, unknown>),
      isDraft: email.keywords?.['$draft'] === true,
      keywords: email.keywords ?? {},
    };
  }

  // openStream is lazy so a diagnostics-only caller never downloads the body.
  async getMessageSource(accountId: string, messageId: string): Promise<MessageSourceHandle | null> {
    const sources = await this.getMessageSources(accountId, [messageId]);
    return sources.get(messageId) ?? null;
  }

  /**
   * Resolves the source of several messages with one Email/get call.
   *
   * The blob streams stay lazy, so exporting a selection costs one request that
   * names every message, however many of them the selection holds.
   *
   * Args:
   *   accountId: Account to read.
   *   messageIds: Messages to resolve.
   *
   * Returns:
   *   A handle per message the server still has, keyed by message id.
   */
  async getMessageSources(
    accountId: string,
    messageIds: string[]
  ): Promise<Map<string, MessageSourceHandle>> {
    const handles = new Map<string, MessageSourceHandle>();
    if (messageIds.length === 0) return handles;

    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const trustedAuthServIds = collectTrustedAuthServIds(
      accountId,
      sessionAccountAddress(session, actualAccountId)
    );

    const emails = await client.getEmails(messageIds, {
      accountId: actualAccountId,
      properties: [
        'id',
        'blobId',
        'from',
        'to',
        'cc',
        'subject',
        'size',
        'header:Message-ID',
        'header:Authentication-Results:all',
        'header:Received-SPF:all',
        'header:DKIM-Signature:all',
      ],
    });

    for (const email of emails) {
      const handle = buildMessageSourceHandle(
        client,
        actualAccountId,
        email as JMAPEmail & Record<string, any>,
        trustedAuthServIds
      );
      if (handle) handles.set(email.id, handle);
    }

    return handles;
  }

  /**
   * Reads selected headers of several messages with one Email/get call.
   *
   * Args:
   *   accountId: Account to read.
   *   messageIds: Messages to inspect, in the order the caller wants them back.
   *   headerNames: Header names to read, in their original spelling.
   *
   * Returns:
   *   The summaries of the messages the server still has, in the order given.
   */
  async getMessageHeaders(
    accountId: string,
    messageIds: string[],
    headerNames: string[]
  ): Promise<MessageHeaderSummary[]> {
    if (messageIds.length === 0) return [];

    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);

    const emails = await client.getEmails(messageIds, {
      accountId: actualAccountId,
      properties: [
        'id',
        'from',
        'receivedAt',
        ...headerNames.map((name) => `header:${name}`),
      ],
    });

    const emailsById = new Map(
      emails.map((email) => [email.id, email as JMAPEmail & Record<string, unknown>])
    );

    return messageIds.flatMap((messageId) => {
      const email = emailsById.get(messageId);
      if (!email) return [];

      const headers: Record<string, string> = {};
      for (const name of headerNames) {
        const value = unfoldHeaderValue(email[`header:${name}`]);
        if (value) {
          headers[name.toLowerCase()] = value;
        }
      }

      const from = email.from?.[0] || { email: 'unknown' };
      return [
        {
          id: email.id,
          from: { email: from.email, name: from.name },
          date: new Date(email.receivedAt),
          headers,
        },
      ];
    });
  }

  /**
   * Loads a conversation and the details of its most recent messages.
   *
   * Args:
   *   accountId: Account to read.
   *   threadId: Thread to load.
   *   limit: Messages to load, clamped to 50.
   *
   * Returns:
   *   The thread with its messages in thread order, or null when the thread or
   *   every message in it is gone.
   *
   * Raises:
   *   Error: The messages could not be loaded, so the thread state is unknown.
   */
  async getThread(
    accountId: string,
    threadId: string,
    limit = 50
  ): Promise<MessageThreadDetail | null> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const emailIds = await client.getThreadEmailIds(threadId, actualAccountId);

    if (!emailIds) return null;

    const boundedLimit = Math.max(1, Math.min(limit, 50));
    const selectedIds = emailIds.slice(-boundedLimit);
    const trustedAuthServIds = collectTrustedAuthServIds(
      accountId,
      sessionAccountAddress(session, actualAccountId)
    );

    const messages = await this.loadMessageDetails(client, actualAccountId, selectedIds, {
      trustedAuthServIds,
    });

    if (messages.length === 0 && selectedIds.length > 0) return null;

    return {
      id: threadId,
      messages,
      total: emailIds.length,
      truncated: emailIds.length > selectedIds.length,
    };
  }

  async updateMessageFlags(
    accountId: string,
    messageId: string,
    flags: Partial<{ unread: boolean; starred: boolean; important: boolean }>
  ): Promise<void> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);
      const patch: Record<string, boolean | null> = {};

      if (flags.unread !== undefined) {
        patch['keywords/$seen'] = flags.unread ? null : true;
      }
      if (flags.starred !== undefined) {
        patch['keywords/$flagged'] = flags.starred ? true : null;
      }
      if (flags.important !== undefined) {
        patch['keywords/$important'] = flags.important ? true : null;
      }

      if (Object.keys(patch).length === 0) return;

      await client.setEmailFlags(messageId, { accountId: actualAccountId, ...patch });
    } catch (error) {
      throw error;
    }
  }

  /**
   * Patches added and removed label keywords of one message atomically.
   *
   * Args:
   *   accountId: Account owning the message.
   *   messageId: Message to patch.
   *   changes: Keywords to set and keywords to unset.
   */
  async updateMessageKeywords(
    accountId: string,
    messageId: string,
    changes: MessageKeywordChanges
  ): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const patch = keywordPatchForChanges(changes);

    if (Object.keys(patch).length === 0) return;

    await client.setEmailFlags(messageId, { accountId: actualAccountId, ...patch });
  }

  /**
   * Patches keyword changes of several messages in batched Email/set calls.
   *
   * Args:
   *   accountId: Account owning the messages.
   *   updates: Keyword changes keyed by message id.
   */
  async updateMessagesKeywords(
    accountId: string,
    updates: Record<string, MessageKeywordChanges>
  ): Promise<void> {
    const entries: Record<string, Record<string, boolean | null>> = {};
    for (const [messageId, changes] of Object.entries(updates)) {
      const patch = keywordPatchForChanges(changes);
      if (Object.keys(patch).length > 0) {
        entries[messageId] = patch;
      }
    }
    if (Object.keys(entries).length === 0) return;

    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    await client.bulkSetEmails(entries, actualAccountId);
  }

  /**
   * Removes one keyword from every message of the account that carries it.
   *
   * Args:
   *   accountId: Account to clean up.
   *   keyword: Keyword to remove.
   */
  async removeKeywordFromMessages(accountId: string, keyword: string): Promise<void> {
    if (!keyword) return;

    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const pageSize = maxObjectsInGetForSession(session, actualAccountId);
    const ids: string[] = [];
    let position = 0;

    for (;;) {
      const page = await client.queryEmails('', {
        accountId: actualAccountId,
        position,
        limit: pageSize,
        filter: { hasKeyword: keyword },
        sort: [{ property: 'receivedAt', isAscending: false }],
        calculateTotal: true,
      });
      if (!page.ids || page.ids.length === 0) {
        break;
      }
      ids.push(...page.ids);
      position += page.ids.length;
      if (
        typeof page.total === 'number'
          ? position >= page.total
          : page.ids.length < pageSize
      ) {
        break;
      }
    }

    if (ids.length === 0) return;

    const patch = { [keywordPatchPath(keyword)]: null };
    await client.bulkSetEmails(
      Object.fromEntries(ids.map((id) => [id, patch])),
      actualAccountId,
      { ignoreNotFound: true }
    );
  }

  async bulkUpdateMessages(
    accountId: string,
    action: {
      ids: string[];
      action:
        | 'markRead'
        | 'markUnread'
        | 'move'
        | 'delete'
        | 'spam'
        | 'notSpam'
        | 'star'
        | 'unstar'
        | 'markImportant'
        | 'unmarkImportant'
        | 'archive';
      payload?: { folderId?: string; sourceFolderId?: string };
    }
  ): Promise<void> {
    try {
      const client = await this.getClient(accountId);

      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);
      const batchSize = maxObjectsInSetForSession(session, actualAccountId);
      const chunkIds = <T>(items: T[]): T[][] => {
        const chunks: T[][] = [];
        for (let i = 0; i < items.length; i += batchSize) {
          chunks.push(items.slice(i, i + batchSize));
        }
        return chunks;
      };
      const applyEmailUpdates = async (
        updates: Record<string, Record<string, unknown>>,
        targetAccountId: string
      ) => {
        const entries = Object.entries(updates);
        for (let i = 0; i < entries.length; i += batchSize) {
          await client.bulkSetEmails(
            Object.fromEntries(entries.slice(i, i + batchSize)),
            targetAccountId
          );
        }
      };
      const destroyInBatches = async (ids: string[], targetAccountId: string) => {
        for (const batchIds of chunkIds(ids)) {
          await client.destroyEmails(batchIds, targetAccountId);
        }
      };

      if (action.action === 'delete') {
        const mailboxes = await client.getMailboxes(actualAccountId);
        const trashMailbox = mailboxes.find((mb) => mb.role === 'trash');

        if (trashMailbox) {
          const sourceFolderId = action.payload?.sourceFolderId
            ? await this.cachedMailboxId(
                client,
                actualAccountId,
                action.payload.sourceFolderId,
                { fresh: true }
              )
            : undefined;
          const deletingFromTrash = sourceFolderId === trashMailbox.id;

          try {
            if (!deletingFromTrash) {
              const updates: Record<string, Record<string, unknown>> = {};
              for (const id of action.ids) {
                updates[id] =
                  sourceFolderId && sourceFolderId !== trashMailbox.id
                    ? {
                        [`mailboxIds/${trashMailbox.id}`]: true,
                        [`mailboxIds/${sourceFolderId}`]: null,
                      }
                    : { mailboxIds: { [trashMailbox.id]: true } };
              }
              await applyEmailUpdates(updates, actualAccountId);
            } else {
              const emails = await client.getEmails(action.ids, {
                accountId: actualAccountId,
                properties: ['mailboxIds'],
              });
              const emailMap = new Map(emails.map((email) => [email.id, email]));
              const emailsToMove: Record<string, Record<string, unknown>> = {};
              const emailsToDestroy: string[] = [];

              for (const id of action.ids) {
                const email = emailMap.get(id);
                if (!email) continue;
                const isInTrash = email.mailboxIds?.[trashMailbox.id] === true;
                if (isInTrash) {
                  emailsToDestroy.push(id);
                } else {
                  emailsToMove[id] = { mailboxIds: { [trashMailbox.id]: true } };
                }
              }

              if (Object.keys(emailsToMove).length > 0) {
                await applyEmailUpdates(emailsToMove, actualAccountId);
              }
              if (emailsToDestroy.length > 0) {
                await destroyInBatches(emailsToDestroy, actualAccountId);
              }
            }
          } catch (error) {
            const { logger } = await import('@/lib/logger');
            logger.error(
              `Error in bulk delete for account ${accountId}:`,
              error instanceof Error ? error.message : error
            );
            throw error;
          }
        } else {
          await destroyInBatches(action.ids, actualAccountId);
        }
        return;
      }

      if (action.action === 'spam' || action.action === 'notSpam') {
        const mailboxes = await client.getMailboxes(actualAccountId);
        const spamMailbox = mailboxes.find((mb) => mb.role === 'spam' || mb.role === 'junk');
        const inboxMailbox = mailboxes.find((mb) => mb.role === 'inbox');
        const targetMailbox = action.action === 'spam' ? spamMailbox : inboxMailbox;

        if (!targetMailbox) {
          if (action.action === 'spam') {
            throw new SpamFolderUnavailableError();
          }
          throw new Error('Inbox folder is missing; no messages were moved out of spam');
        }

        const sourceFolder = action.payload?.sourceFolderId;
        const fallbackSource = action.action === 'spam' ? inboxMailbox : spamMailbox;
        const sourceMailbox = sourceFolder
          ? findMailboxForFolder(mailboxes, sourceFolder)
          : fallbackSource;
        const patch: Record<string, boolean | null> = {
          [`mailboxIds/${targetMailbox.id}`]: true,
        };
        if (sourceMailbox && sourceMailbox.id !== targetMailbox.id) {
          patch[`mailboxIds/${sourceMailbox.id}`] = null;
        }
        if (action.action === 'spam') {
          patch['keywords/$junk'] = true;
          patch['keywords/$notjunk'] = null;
        } else {
          patch['keywords/$junk'] = null;
          patch['keywords/$notjunk'] = true;
        }

        try {
          const updates: Record<string, Record<string, unknown>> = {};
          for (const id of action.ids) {
            updates[id] = patch;
          }
          await applyEmailUpdates(updates, actualAccountId);
        } catch (error) {
          const { logger } = await import('@/lib/logger');
          logger.error(
            `Error in bulk ${action.action} for account ${accountId}:`,
            error instanceof Error ? error.message : String(error)
          );
          throw error;
        }
        return;
      }

      if (action.action === 'archive') {
        const mailboxes = await client.getMailboxes(actualAccountId);
        const sourceFolder = action.payload?.sourceFolderId;
        const sourceMailbox = sourceFolder
          ? findMailboxForFolder(mailboxes, sourceFolder)
          : findMailboxForFolder(mailboxes, 'inbox');

        try {
          const archiveMailboxId = await resolveArchiveMailbox(client, actualAccountId, mailboxes);
          const patch: Record<string, boolean | null> = {
            [`mailboxIds/${archiveMailboxId}`]: true,
          };
          if (sourceMailbox && sourceMailbox.id !== archiveMailboxId) {
            patch[`mailboxIds/${sourceMailbox.id}`] = null;
          }
          const updates: Record<string, Record<string, unknown>> = {};
          for (const id of action.ids) {
            updates[id] = patch;
          }
          await applyEmailUpdates(updates, actualAccountId);
        } catch (error) {
          const { logger } = await import('@/lib/logger');
          logger.error(
            `Error in bulk archive for account ${accountId}:`,
            error instanceof Error ? error.message : error
          );
          throw error;
        }
        return;
      }

      if (action.action === 'move' && action.payload?.folderId) {
        // A write resolves the role fresh: a reassigned role must not send
        // messages into the mailbox it named when the cache was filled.
        const destinationFolderId = await this.cachedMailboxId(
          client,
          actualAccountId,
          action.payload.folderId,
          { fresh: true }
        );
        const sourceFolderId = action.payload.sourceFolderId
          ? await this.cachedMailboxId(client, actualAccountId, action.payload.sourceFolderId, {
              fresh: true,
            })
          : undefined;
        if (sourceFolderId === destinationFolderId) return;

        const updates: Record<string, Record<string, unknown>> = {};
        if (sourceFolderId) {
          const patch: Record<string, unknown> = {
            [`mailboxIds/${sourceFolderId}`]: null,
            [`mailboxIds/${destinationFolderId}`]: true,
          };
          for (const id of action.ids) {
            updates[id] = patch;
          }
        } else if (action.ids.length > 0) {
          const readBatchSize = maxObjectsInGetForSession(session, actualAccountId);
          const emailMap = new Map<string, { id: string; mailboxIds?: Record<string, boolean> }>();
          for (let i = 0; i < action.ids.length; i += readBatchSize) {
            const batchIds = action.ids.slice(i, i + readBatchSize);
            const emails = await client.getEmails(batchIds, {
              accountId: actualAccountId,
              properties: ['mailboxIds'],
            });
            for (const email of emails) emailMap.set(email.id, email);
          }
          for (const id of action.ids) {
            const email = emailMap.get(id);
            if (!email) continue;
            const currentIds = Object.keys(email.mailboxIds ?? {}).filter(
              (mailboxId) => email.mailboxIds?.[mailboxId] === true
            );
            const oldIds = currentIds.filter((mailboxId) => mailboxId !== destinationFolderId);
            if (oldIds.length === 0 && currentIds.includes(destinationFolderId)) continue;
            const patch: Record<string, unknown> = {
              [`mailboxIds/${destinationFolderId}`]: true,
            };
            for (const oldId of oldIds) {
              patch[`mailboxIds/${oldId}`] = null;
            }
            updates[id] = patch;
          }
        }
        if (Object.keys(updates).length > 0) {
          await applyEmailUpdates(updates, actualAccountId);
        }
        return;
      }

      const flagPatches: Record<string, Record<string, boolean | null>> = {
        markRead: { 'keywords/$seen': true },
        markUnread: { 'keywords/$seen': null },
        star: { 'keywords/$flagged': true },
        unstar: { 'keywords/$flagged': null },
        markImportant: { 'keywords/$important': true },
        unmarkImportant: { 'keywords/$important': null },
      };
      const flagPatch = flagPatches[action.action];
      if (flagPatch) {
        const updates: Record<string, Record<string, unknown>> = {};
        for (const id of action.ids) {
          updates[id] = flagPatch;
        }
        await applyEmailUpdates(updates, actualAccountId);
      }
    } catch (error) {
      throw error;
    }
  }

  async sendMessage(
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
      holdUntil?: string;
      holdForSeconds?: number;
    }
  ): Promise<string | SendMessageResult> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);

    const mailboxes = await client.getMailboxes(actualAccountId);
    const sentMailbox = mailboxes.find((mb) => mb.role === 'sent');
    const draftsMailbox = mailboxes.find((mb) => mb.role === 'drafts');

    if (!sentMailbox) {
      throw new Error('Sent mailbox not found');
    }
    if (!draftsMailbox) {
      throw new Error('Drafts mailbox not found');
    }

    const account = await this.getAccount(accountId);
    if (!account) {
      throw new Error('Account not found');
    }
    const selectedIdentity = await this.resolveSenderIdentity(
      client,
      actualAccountId,
      message.identityId
    );
    const fromEmail = selectedIdentity?.email ?? account.email;

    const from = [
      {
        email: fromEmail,
        name: selectedIdentity?.name || fromEmail.split('@')[0],
      },
    ];
    const to = message.to.map((email) => ({ email }));
    const cc = message.cc?.map((email) => ({ email }));
    const bcc = message.bcc?.map((email) => ({ email }));

    const emailAttachments = await uploadAttachmentParts(
      client,
      actualAccountId,
      message.attachments ?? []
    );

    // Ensure HTML body has a proper <html> wrapper
    const htmlContent = message.html.trimStart().startsWith('<html')
      ? message.html
      : `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>${message.html}</body></html>`;

    // Generate plain text fallback by stripping HTML tags
    const plainText = message.html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<\/li>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const emailBody: any = {
      mailboxIds: { [draftsMailbox.id]: true },
      keywords: { $draft: true },
      from,
      to,
      subject: message.subject,
      bodyStructure: buildBodyStructure(
        {
          type: 'multipart/alternative',
          subParts: [
            { partId: 'plain', type: 'text/plain' },
            { partId: 'html', type: 'text/html' },
          ],
        },
        emailAttachments
      ),
      bodyValues: {
        plain: { value: plainText },
        html: { value: htmlContent },
      },
    };

    if (cc && cc.length > 0) {
      emailBody.cc = cc;
    }
    if (bcc && bcc.length > 0) {
      emailBody.bcc = bcc;
    }
    if (message.inReplyTo) {
      emailBody.inReplyTo = [message.inReplyTo];
    }
    if (message.references && message.references.length > 0) {
      emailBody.references = message.references;
    }

    if (message.requestReadReceipt) {
      // RFC 8098 MDN request; JMAP exposes address-list headers as `asAddresses`
      // (RFC 8621, section 4.1.4).
      emailBody['header:Disposition-Notification-To:asAddresses'] = [{ email: fromEmail }];
    }

    let sentFolderMoveFailed = false;
    let submissionId: string | undefined;
    const emailId = await client.createAndSendEmail({
      accountId: actualAccountId,
      identityId: selectedIdentity?.id,
      fromEmail,
      sentMailboxId: sentMailbox.id,
      email: emailBody,
      ...(message.holdUntil ? { holdUntil: message.holdUntil } : {}),
      ...(message.holdForSeconds !== undefined ? { holdForSeconds: message.holdForSeconds } : {}),
      onSubmissionCreated: (createdId) => {
        submissionId = createdId;
      },
      onSentFolderMoveFailed: () => {
        sentFolderMoveFailed = true;
      },
    });

    return {
      messageId: emailId,
      ...(submissionId ? { submissionId } : {}),
      ...(sentFolderMoveFailed ? { sentFolderMoveFailed: true } : {}),
    };
  }

  async importMessage(
    accountId: string,
    message: {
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
  ): Promise<string> {
    if (!message.emlContent || message.emlContent.length === 0) {
      throw new Error('EML content is required to import a message');
    }

    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);

      const mailboxes = await client.getMailboxes(actualAccountId);
      const targetFolderId = message.folderId || 'inbox';
      const targetMailbox = findMailboxForFolder(mailboxes, targetFolderId);

      if (!targetMailbox) {
        throw new Error(`Target folder ${targetFolderId} not found`);
      }

      const emlBuffer = Buffer.isBuffer(message.emlContent)
        ? message.emlContent
        : message.emlContent instanceof Uint8Array
          ? Buffer.from(message.emlContent)
          : Buffer.from(message.emlContent, 'utf8');
      const blobId = await client.uploadBlob(
        emlBuffer,
        actualAccountId,
        'message/rfc822'
      );

      const importedEmail: Record<string, unknown> = {
        blobId,
        mailboxIds: { [targetMailbox.id]: true },
        keywords: {},
      };
      if (message.date && !Number.isNaN(message.date.getTime())) {
        importedEmail.receivedAt = message.date.toISOString();
      }

      const response = await client.request([
        [
          'Email/import',
          {
            accountId: actualAccountId,
            emails: {
              message1: importedEmail,
            },
          },
          '0',
        ],
      ]);

      const importResponse = response.methodResponses[0];
      if (importResponse[0] !== 'Email/import') {
        throw new Error('Invalid email import response');
      }

      const data = importResponse[1] as {
        created?: Record<string, { id: string }>;
        notCreated?: Record<string, any>;
      };
      if (data.notCreated && Object.keys(data.notCreated).length > 0) {
        throw new Error(`Email/import failed: ${JSON.stringify(data.notCreated)}`);
      }
      const created = data.created && Object.values(data.created)[0];
      if (!created?.id) {
        throw new Error('Failed to import email');
      }

      return created.id;
    } catch (error) {
      throw error;
    }
  }

  async saveDraft(accountId: string, draft: ProviderDraft): Promise<SavedDraft> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);
      const mailboxes = await client.getMailboxes(actualAccountId);
      const draftsMailbox = mailboxes.find((mb) => mb.role === 'drafts');

      if (!draftsMailbox) {
        const { logger } = await import('@/lib/logger');
        logger.error(
          `[saveDraft] Drafts mailbox not found. Available mailboxes: ${mailboxes.map((mb) => `${mb.name} (${mb.role || 'no role'})`).join(', ')}`
        );
        throw new Error('Drafts mailbox not found');
      }

      const sessionAccount = session.accounts[actualAccountId] as
        | { name?: string; email?: string }
        | undefined;
      const selectedIdentity = await this.resolveSenderIdentity(
        client,
        actualAccountId,
        draft.identityId
      );
      const fromEmail = selectedIdentity?.email ?? (sessionAccount?.name || accountId);
      const from = [
        {
          email: fromEmail,
          name: selectedIdentity?.name || fromEmail.split('@')[0],
        },
      ];
      const to = (draft.to || []).map((email) => ({ email }));
      const cc = draft.cc && draft.cc.length > 0 ? draft.cc.map((email) => ({ email })) : undefined;
      const bcc =
        draft.bcc && draft.bcc.length > 0 ? draft.bcc.map((email) => ({ email })) : undefined;

      const replace = async (): Promise<SavedDraft> => {
        if (draft.id) {
          await this.ensureDraftTarget(client, actualAccountId, draft.id, draftsMailbox.id);
        }
        await validateDraftAttachmentReferences(
          client,
          actualAccountId,
          draft.id,
          draft.attachments ?? []
        );

        // Attachments are stored before the old draft is touched, so a failed
        // upload leaves the stored draft intact instead of wiping it.
        const draftAttachments = await uploadAttachmentParts(
          client,
          actualAccountId,
          draft.attachments ?? []
        );

        const draftEmail = {
          mailboxIds: { [draftsMailbox.id]: true },
          from,
          to,
          cc,
          bcc,
          subject: draft.subject || '',
          keywords: { $draft: true },
          bodyStructure: buildBodyStructure(
            { partId: 'body', type: 'text/html' },
            draftAttachments
          ),
          bodyValues: {
            body: {
              value: draft.html || '',
            },
          },
          ...(draft.inReplyTo ? { inReplyTo: [draft.inReplyTo] } : {}),
          ...(draft.references && draft.references.length > 0
            ? { references: draft.references }
            : {}),
        };

        // bodyValues is immutable on update in JMAP (RFC 8621), so the draft is
        // replaced. The replacement is created first: Email/set processes deletes
        // even when the create fails, which would otherwise lose the old draft.
        const response = await client.request([
          [
            'Email/set',
            {
              accountId: actualAccountId,
              create: {
                draft1: draftEmail,
              },
            },
            '0',
          ],
        ]);

        const setResponse = response.methodResponses[0];
        if (setResponse[0] !== 'Email/set') {
          throw new Error('Invalid draft save response');
        }

        const data = setResponse[1] as {
          created?: Record<string, { id: string }>;
          updated?: Record<string, any>;
          notCreated?: Record<string, any>;
          notUpdated?: Record<string, any>;
        };
        if (!data.created || Object.keys(data.created).length === 0) {
          const notCreated = data.notCreated ? JSON.stringify(data.notCreated) : undefined;
          const notUpdated = data.notUpdated ? JSON.stringify(data.notUpdated) : undefined;
          if (notCreated || notUpdated) {
            throw new Error(
              `Failed to get draft ID. notCreated=${notCreated || 'n/a'} notUpdated=${notUpdated || 'n/a'}`
            );
          }
          throw new Error('Failed to get draft ID (no created/updated returned)');
        }

        const createdId = Object.values(data.created)[0].id;

        const rollback = async (error: unknown): Promise<never> => {
          try {
            await client.destroyEmails([createdId], actualAccountId);
          } catch (cleanupError) {
            logger.error(
              `[saveDraft] Draft ${createdId} left behind after a failed save`,
              cleanupError
            );
          }
          throw error instanceof Error ? error : new Error(String(error));
        };

        // The references must be read back before the old draft disappears: the
        // composer addresses its attachments through them, and a partial list
        // would leave content behind a draft that no longer exists.
        let attachments: DraftAttachment[] = [];
        try {
          if (draftAttachments.length > 0) {
            attachments = await readDraftAttachments(client, actualAccountId, createdId);
          }
        } catch (error) {
          await rollback(error);
        }

        if (attachments.length !== draftAttachments.length) {
          await rollback(new Error('Saved draft attachments could not be read back'));
        }

        if (draft.id) {
          try {
            await this.destroyDraftEmail(client, actualAccountId, draft.id, draftsMailbox.id);
          } catch (error) {
            // A lost response leaves the outcome unknown: the server may already
            // have removed the original. Dropping the replacement then would lose
            // both copies, so it goes only when the original is provably still
            // there.
            let originalAlive: boolean | null = null;
            try {
              originalAlive = await this.emailExists(client, actualAccountId, draft.id);
            } catch (checkError) {
              logger.error(
                `[saveDraft] Could not check whether ${draft.id} still exists`,
                checkError
              );
            }

            if (originalAlive === true) {
              await rollback(error);
            }

            logger.error(
              `[saveDraft] Draft ${draft.id} could not be confirmed removed; kept replacement ${createdId}`,
              error
            );
          }
        }

        return { id: createdId, attachments };
      };

      if (!draft.id) return await replace();

      // Two windows saving one draft would otherwise create a copy each and
      // destroy "the" original twice; the mutex serialises them, so the second
      // finds the draft already replaced and reports a conflict. The key uses the
      // canonical account id, so the same draft is one key whatever the login
      // spelling was.
      return await withInProcessLock(`draft-save:${actualAccountId}:${draft.id}`, replace);
    } catch (error) {
      throw error;
    }
  }

  async getDraft(accountId: string, draftId: string): Promise<Draft | null> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);

      const emails = await client.getEmails([draftId], {
        accountId: actualAccountId,
        properties: [
          'id',
          'to',
          'cc',
          'bcc',
          'subject',
          'bodyValues',
          'htmlBody',
          'attachments',
          'bodyStructure',
          'inReplyTo',
          'references',
        ],
        fetchHTMLBodyValues: true,
        fetchTextBodyValues: true,
      });

      if (emails.length === 0) {
        return null;
      }

      const email = emails[0];
      const html =
        (await renderBodyParts(
          email.htmlBody,
          'html',
          email.bodyValues,
          async () => undefined
        )) || '';

      const attachments = draftAttachmentsFromMessage(extractAttachmentsFromEmail(email));
      return {
        id: email.id,
        to: email.to?.map((t) => t.email) || [],
        cc: email.cc?.map((c) => c.email),
        bcc: email.bcc?.map((b) => b.email),
        subject: email.subject || '',
        html,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(email.inReplyTo?.[0] ? { inReplyTo: email.inReplyTo[0] } : {}),
        ...(email.references?.length ? { references: email.references } : {}),
      };
    } catch (error) {
      throw error;
    }
  }

  /**
   * Refuses to replace an email that is not a draft.
   *
   * Args:
   *   client: JMAP client of the account.
   *   accountId: Account holding the email.
   *   emailId: Email the composer claims is its draft.
   *   draftsMailboxId: Mailbox with the drafts role.
   *
   * Throws:
   *   Error: when the email exists but is neither flagged `$draft` nor stored in
   *     the drafts mailbox, and when it is gone altogether — a save must then
   *     report a conflict instead of storing a second copy of the same draft.
   */
  private async ensureDraftTarget(
    client: JMAPClient,
    accountId: string,
    emailId: string,
    draftsMailboxId: string
  ): Promise<void> {
    const emails = await client.getEmails([emailId], {
      accountId,
      properties: ['id', 'keywords', 'mailboxIds'],
    });
    const email = emails[0];
    if (!email) {
      throw new DraftConflictError(emailId);
    }

    const isDraft =
      email.keywords?.['$draft'] === true || email.mailboxIds?.[draftsMailboxId] === true;
    if (!isDraft) {
      throw new Error(`Refusing to replace non-draft email ${emailId}`);
    }
  }

  /**
   * Checks whether an email is still stored in the account.
   *
   * Args:
   *   client: JMAP client of the account.
   *   accountId: Account to look the email up in.
   *   emailId: Email to look for.
   *
   * Returns:
   *   True when the email is still there.
   *
   * Throws:
   *   Error: when the lookup itself fails, so an unknown state stays unknown.
   */
  private async emailExists(
    client: JMAPClient,
    accountId: string,
    emailId: string
  ): Promise<boolean> {
    const emails = await client.getEmails([emailId], { accountId, properties: ['id'] });
    return emails.length > 0;
  }

  async deleteDraft(accountId: string, draftId: string): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const mailboxes = await client.getMailboxes(actualAccountId);
    const draftsMailbox = mailboxes.find((mailbox) => mailbox.role === 'drafts');
    await this.destroyDraftEmail(client, actualAccountId, draftId, draftsMailbox?.id);
  }

  /**
   * Destroys an email the caller proved to be a draft.
   *
   * The check is repeated here even when the caller just made it: the email is
   * still on the server between the two reads, and a destroy that turned into a
   * non-draft removal would lose a message.
   *
   * Args:
   *   client: JMAP client of the account.
   *   accountId: JMAP account holding the email.
   *   draftId: Email to destroy.
   *   draftsMailboxId: Mailbox with the drafts role, when the caller knows it.
   *
   * Raises:
   *   Error: The email exists but is not a draft.
   */
  private async destroyDraftEmail(
    client: JMAPClient,
    accountId: string,
    draftId: string,
    draftsMailboxId?: string
  ): Promise<void> {
    const emails = await client.getEmails([draftId], {
      accountId,
      properties: ['id', 'keywords', 'mailboxIds'],
    });

    if (emails.length === 0) return;

    const email = emails[0];
    const isDraft = email.keywords?.['$draft'] === true ||
      (draftsMailboxId ? email.mailboxIds?.[draftsMailboxId] === true : false);

    if (!isDraft) {
      throw new Error(`Refusing to destroy non-draft email ${draftId}`);
    }

    await client.destroyEmails([draftId], accountId);
  }

  /**
   * Reads an attachment into memory.
   *
   * Args:
   *   accountId: Account to read.
   *   messageId: Message the attachment belongs to.
   *   attachmentId: Blob id of the attachment part.
   *
   * Returns:
   *   The attachment with its content, or null when it cannot be read. Callers
   *   that relay the content should use getAttachmentStream instead.
   */
  async getAttachment(
    accountId: string,
    messageId: string,
    attachmentId: string
  ): Promise<(Attachment & { data: Buffer }) | null> {
    try {
      const handle = await this.getAttachmentStream(accountId, messageId, attachmentId);
      if (!handle) return null;

      const { openStream, ...attachment } = handle;
      const data = Buffer.from(await new Response(await openStream()).arrayBuffer());
      return { ...attachment, data };
    } catch (error) {
      logger.error(
        `[StalwartProvider] Error in getAttachment: accountId=${accountId}, messageId=${messageId}, attachmentId=${attachmentId}`,
        error instanceof Error ? error.message : error
      );
      return null;
    }
  }

  /**
   * Resolves an attachment of a message without downloading its content.
   *
   * Only the message structure is requested, so opening the stream is the one
   * step that moves the attachment bytes.
   *
   * Args:
   *   accountId: Account to read.
   *   messageId: Message the attachment belongs to.
   *   attachmentId: Blob id of the attachment part.
   *
   * Returns:
   *   The attachment with a lazily opened content stream, or null when the
   *   message or the part is gone.
   *
   * Raises:
   *   Error: The message structure or the attachment content could not be
   *     read. AttachmentMissingError when the content itself is gone.
   */
  async getAttachmentStream(
    accountId: string,
    messageId: string,
    attachmentId: string
  ): Promise<AttachmentHandle | null> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);

    const emails = await client.getEmails([messageId], {
      accountId: actualAccountId,
      properties: ['id', 'bodyStructure', 'attachments'],
    });

    if (emails.length === 0) {
      return null;
    }

    const attachment = extractAttachmentsFromEmail(emails[0]).find(
      (att) => att.id === attachmentId
    );

    if (!attachment) {
      return null;
    }

    return {
      ...attachment,
      openStream: async () => {
        const response = await client.downloadBlob(attachment.id, actualAccountId, {
          name: attachment.filename,
          type: attachment.mime,
        });

        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => {});
          // A part whose blob the server no longer has is missing, not a
          // failure: retrying cannot bring it back.
          if (response.status === 404) {
            throw new AttachmentMissingError(`Attachment content is gone: ${attachment.id}`);
          }
          throw Object.assign(
            new Error(
              `Failed to download attachment: ${response.status} ${response.statusText}`
            ),
            { status: response.status }
          );
        }

        return response.body;
      },
    };
  }

  async createFolder(accountId: string, name: string, parentId?: string): Promise<Folder> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);

      const response = await client.request([
        [
          'Mailbox/set',
          {
            accountId: actualAccountId,
            create: {
              newFolder: {
                name,
                parentId: parentId || null,
                role: null,
              },
            },
          },
          '0',
        ],
      ]);

      const setResponse = response.methodResponses[0];
      if (setResponse[0] !== 'Mailbox/set') {
        throw new Error('Invalid mailbox create response');
      }

      const data = setResponse[1] as { created?: Record<string, { id: string }> };
      if (!data.created || Object.keys(data.created).length === 0) {
        throw new Error('Failed to create mailbox');
      }

      const mailboxId = Object.values(data.created)[0].id;
      const mailboxes = await client.getMailboxes(actualAccountId);
      const newMailbox = mailboxes.find((mb) => mb.id === mailboxId);

      if (!newMailbox) {
        throw new Error('Created mailbox not found');
      }

      return toFolder(newMailbox);
    } catch (error) {
      throw error;
    }
  }

  async updateFolder(
    accountId: string,
    folderId: string,
    updates: { name?: string; parentId?: string | null }
  ): Promise<Folder> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);

      const updatesPayload: any = {};
      if (updates.name) {
        updatesPayload.name = updates.name;
      }
      if (updates.parentId !== undefined) {
        updatesPayload.parentId = updates.parentId || null;
      }

      const response = await client.request([
        [
          'Mailbox/set',
          {
            accountId: actualAccountId,
            update: {
              [folderId]: updatesPayload,
            },
          },
          '0',
        ],
      ]);

      const setResponse = response.methodResponses[0];
      if (setResponse[0] !== 'Mailbox/set') {
        throw new Error('Invalid mailbox update response');
      }
      // A refused change still answers 200: the rejection is in `notUpdated`
      // (RFC 8620, section 5.3).
      const notUpdated = (setResponse[1] as { notUpdated?: Record<string, unknown> }).notUpdated;
      if (notUpdated?.[folderId]) {
        throw new Error(
          `Failed to update folder ${folderId}: ${JSON.stringify(notUpdated[folderId])}`
        );
      }

      const folders = await this.getFolders(accountId);
      const updatedFolder = folders.find((f) => f.id === folderId);
      if (!updatedFolder) {
        throw new Error('Folder not found after update');
      }

      return updatedFolder;
    } catch (error) {
      throw error;
    }
  }

  async deleteFolder(accountId: string, folderId: string): Promise<void> {
    try {
      const client = await this.getClient(accountId);
      const session = await client.getSession();
      const actualAccountId = resolveActualAccountId(session, accountId);

      const mailboxes = await client.getMailboxes(actualAccountId);
      const folder = mailboxes.find((mb) => mb.id === folderId);

      if (!folder) {
        throw new Error('Folder not found');
      }

      if (
        folder.role &&
        ['inbox', 'sent', 'drafts', 'trash', 'spam', 'junk', 'archive'].includes(folder.role)
      ) {
        throw new Error('Cannot delete system folder');
      }

      const response = await client.request([
        [
          'Mailbox/set',
          {
            accountId: actualAccountId,
            destroy: [folderId],
          },
          '0',
        ],
      ]);

      const setResponse = response.methodResponses[0];
      if (setResponse[0] !== 'Mailbox/set') {
        throw new Error('Invalid mailbox delete response');
      }
      // A refused destroy still answers 200: the rejection is in `notDestroyed`
      // (RFC 8620, section 5.3).
      const notDestroyed = (setResponse[1] as { notDestroyed?: Record<string, unknown> })
        .notDestroyed;
      if (notDestroyed?.[folderId]) {
        throw new Error(
          `Failed to delete folder ${folderId}: ${JSON.stringify(notDestroyed[folderId])}`
        );
      }
    } catch (error) {
      throw error;
    }
  }

  async syncMessages(
    accountId: string,
    inMemoryState?: { mailboxState: string; emailObjectState: string }
  ): Promise<{
    created: string[];
    updated: string[];
    destroyed: string[];
    mailboxCountsChanged: boolean;
    needsFullRefresh: boolean;
    newMailboxState: string;
    newEmailObjectState: string;
  }> {
    const STATE_KEY = `jmapState:${accountId}`;
    const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);

    // Use in-memory state if provided, otherwise read from disk
    let stored: JMAPStateSnapshot | null;
    if (inMemoryState) {
      stored = { ...inMemoryState, savedAt: Date.now() };
    } else {
      stored = await readStorage<JMAPStateSnapshot | null>(STATE_KEY, null);
    }

    // Stale or missing state → seed and request full refresh
    if (!stored || (!inMemoryState && Date.now() - stored.savedAt > STATE_TTL_MS)) {
      const { state: mailboxState } = await client.getMailboxesWithState(actualAccountId);
      const seedResp = await client.request([
        ['Email/get', { accountId: actualAccountId, ids: [] }, '0'],
      ]);
      const emailObjectState: string =
        seedResp.methodResponses?.[0]?.[1] != null
          ? ((seedResp.methodResponses[0][1] as any).state ?? '')
          : '';
      await writeStorage<JMAPStateSnapshot>(STATE_KEY, {
        mailboxState,
        emailObjectState,
        savedAt: Date.now(),
      });
      logger.debug('[stalwart-provider] syncMessages: seeded state', {
        mailboxState,
        emailObjectState,
      });
      return {
        created: [],
        updated: [],
        destroyed: [],
        mailboxCountsChanged: true,
        needsFullRefresh: true,
        newMailboxState: mailboxState,
        newEmailObjectState: emailObjectState,
      };
    }

    let newMailboxState = stored.mailboxState;
    let newEmailObjectState = stored.emailObjectState;
    let mailboxCountsChanged = false;
    let needsFullRefresh = false;

    // Mailbox/changes
    const mailboxChanges = await client.getMailboxChanges(stored.mailboxState, actualAccountId);
    if ('cannotCalculateChanges' in mailboxChanges) {
      mailboxCountsChanged = true;
      needsFullRefresh = true;
      const { state } = await client.getMailboxesWithState(actualAccountId);
      newMailboxState = state;
    } else {
      newMailboxState = mailboxChanges.newState;
      if (mailboxChanges.changed.length > 0 || mailboxChanges.destroyed.length > 0) {
        mailboxCountsChanged = true;
      }
    }

    // Email/changes; follow every page so no created id is skipped before the
    // next state-change notification arrives.
    const created: string[] = [];
    const updated: string[] = [];
    const destroyed: string[] = [];
    let emailChanges = await client.getEmailChanges(
      stored.emailObjectState,
      actualAccountId
    );

    if ('cannotCalculateChanges' in emailChanges) {
      needsFullRefresh = true;
      const seedResp = await client.request([
        ['Email/get', { accountId: actualAccountId, ids: [] }, '0'],
      ]);
      newEmailObjectState =
        seedResp.methodResponses?.[0]?.[1] != null
          ? ((seedResp.methodResponses[0][1] as any).state ?? stored.emailObjectState)
          : stored.emailObjectState;
    } else {
      let sinceState = stored.emailObjectState;
      while (true) {
        created.push(...emailChanges.created);
        updated.push(...emailChanges.updated);
        destroyed.push(...emailChanges.destroyed);
        newEmailObjectState = emailChanges.newState;

        if (!emailChanges.hasMoreChanges) break;

        if (!emailChanges.newState || emailChanges.newState === sinceState) {
          needsFullRefresh = true;
          break;
        }
        sinceState = emailChanges.newState;
        emailChanges = await client.getEmailChanges(sinceState, actualAccountId);

        if ('cannotCalculateChanges' in emailChanges) {
          needsFullRefresh = true;
          const seedResp = await client.request([
            ['Email/get', { accountId: actualAccountId, ids: [] }, '0'],
          ]);
          newEmailObjectState =
            seedResp.methodResponses?.[0]?.[1] != null
              ? ((seedResp.methodResponses[0][1] as any).state ?? sinceState)
              : sinceState;
          break;
        }
      }
    }

    // Persist to disk only when state actually changed (restart recovery).
    // When using in-memory state, only write if emailObjectState advanced
    // to avoid cross-process race on the same file.
    const stateChanged =
      newEmailObjectState !== stored.emailObjectState || newMailboxState !== stored.mailboxState;
    if (stateChanged) {
      await writeStorage<JMAPStateSnapshot>(STATE_KEY, {
        mailboxState: newMailboxState,
        emailObjectState: newEmailObjectState,
        savedAt: Date.now(),
      });
    }

    return {
      created,
      updated,
      destroyed,
      mailboxCountsChanged,
      needsFullRefresh,
      newMailboxState,
      newEmailObjectState,
    };
  }

  /**
   * Opens the account event source stream used by the shared listener.
   *
   * Args:
   *   accountId: Account whose stream is opened.
   *   signal: Aborts the long-lived connection when the listener stops.
   *
   * Returns:
   *   The streaming response, or null when the session publishes no eventSourceUrl.
   */
  private async openAccountEventSource(
    accountId: string,
    signal: AbortSignal
  ): Promise<Response | null> {
    const client = await this.getClient(accountId);
    if (typeof client.openEventSource === 'function') {
      return client.openEventSource({
        signal,
        types: ['Email', 'EmailDelivery', 'Mailbox'],
        closeafter: 'no',
        ping: EVENT_SOURCE_PING_SECONDS,
      });
    }

    const session = await client.getSession();
    if (!session.eventSourceUrl) {
      return null;
    }
    const url =
      typeof client.buildEventSourceUrl === 'function'
        ? client.buildEventSourceUrl(session.eventSourceUrl, {
            types: ['Email', 'EmailDelivery', 'Mailbox'],
            closeafter: 'no',
            ping: EVENT_SOURCE_PING_SECONDS,
          })
        : expandEventSourceUrl(session.eventSourceUrl, {
            types: ['Email', 'EmailDelivery', 'Mailbox'],
            closeafter: 'no',
            ping: EVENT_SOURCE_PING_SECONDS,
          });
    const authorization = (client as unknown as { authHeader?: string }).authHeader;
    const response = await fetch(url, {
      headers: {
        Accept: 'text/event-stream',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Event source failed: ${response.status} ${response.statusText}`);
    }
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!isEventStreamContentType(contentType)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Event source returned unexpected Content-Type: ${contentType || 'missing'}`
      );
    }
    return response;
  }

  /**
   * Runs one sync cycle and turns the changes into client events.
   *
   * Args:
   *   accountId: Account to synchronise.
   *   previousState: State carried by the shared listener, when known.
   *
   * Returns:
   *   Events to fan out and the state for the next cycle.
   */
  private async runSubscriptionSync(
    accountId: string,
    previousState?: JmapSubscriptionState
  ): Promise<JmapSubscriptionSyncOutcome> {
    const result = await this.syncMessages(accountId, previousState);
    const state: JmapSubscriptionState = {
      mailboxState: result.newMailboxState,
      emailObjectState: result.newEmailObjectState,
    };
    const events: JmapSubscriptionEvent[] = [];

    if (result.needsFullRefresh) {
      if (result.mailboxCountsChanged) {
        events.push({ type: 'mailbox.counts', data: {} });
      }
      events.push({ type: 'message.updated', data: {} });
    } else {
      if (result.mailboxCountsChanged) {
        events.push({ type: 'mailbox.counts', data: {} });
      }
      if (result.updated.length > 0 || result.destroyed.length > 0) {
        events.push({ type: 'message.updated', data: {} });
      }
    }

    if (result.created.length > 0) {
      try {
        const client = await this.getClient(accountId);
        const session = await client.getSession();
        const actualAccountId = resolveActualAccountId(session, accountId);
        const newEmails = await client.getEmails(result.created, {
          accountId: actualAccountId,
          properties: ['id', 'mailboxIds'],
        });
        for (const email of newEmails) {
          const mailboxId = Object.keys((email as any).mailboxIds || {})[0] || '';
          events.push({
            type: 'message.new',
            data: { messageId: email.id, id: email.id, folderId: mailboxId, mailboxId },
          });
        }
      } catch (error) {
        if (error instanceof OAuthReauthorizationRequiredError) {
          throw error;
        }
        events.push({ type: 'message.updated', data: {} });
      }
    }

    return { events, state };
  }

  subscribeToUpdates(
    accountId: string,
    callback: (event: { type: string; data: any }) => void
  ): () => void {
    return subscribeToSharedJmapUpdates(
      accountId,
      {
        openEvents: (id, signal) => this.openAccountEventSource(id, signal),
        sync: (id, state) => this.runSubscriptionSync(id, state),
      },
      callback
    );
  }

  /**
   * Reads the negotiated capabilities of an account.
   *
   * Args:
   *   accountId: Account to inspect.
   *
   * Returns:
   *   Limits and extension availability of the selected account.
   */
  async getCapabilities(accountId: string): Promise<NegotiatedJmapCapabilities> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    return resolveJmapCapabilities(session, actualAccountId);
  }

  /**
   * Reads the submission restrictions of an account.
   *
   * Args:
   *   accountId: Account to inspect.
   *
   * Returns:
   *   The account's submission extensions and maximum delayed send.
   */
  async getSubmissionCapabilities(accountId: string): Promise<JmapSubmissionCapabilities> {
    return (await this.getCapabilities(accountId)).submission;
  }

  /**
   * Checks a delayed submission against an account's capabilities.
   *
   * Args:
   *   accountId: Account to inspect.
   *   delaySeconds: Requested delay in seconds.
   *
   * Returns:
   *   Whether the delay is supported and the server maximum.
   */
  async validateDelayedSubmission(
    accountId: string,
    delaySeconds: number
  ): Promise<DelayedSubmissionCheck> {
    return checkDelayedSubmission(await this.getCapabilities(accountId), delaySeconds);
  }

  // ── VacationResponse (RFC 8621 section 7) ─────────────────────────────────

  private assertVacationResponseSupported(session: unknown, accountId: string): void {
    if (!resolveJmapCapabilities(session, accountId).vacationResponse) {
      throw new UnsupportedCapabilityError(
        JMAP_VACATION_RESPONSE_CAPABILITY,
        'Auto-reply is not supported by this account'
      );
    }
  }

  /**
   * Reads the account's native auto-reply state.
   *
   * Args:
   *   accountId: Account whose VacationResponse is read.
   *
   * Returns:
   *   The VacationResponse singleton reported by the server.
   */
  async getVacationResponse(accountId: string): Promise<VacationResponse> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    this.assertVacationResponseSupported(session, actualAccountId);
    return client.getVacationResponse(actualAccountId);
  }

  /**
   * Updates the account's native auto-reply state.
   *
   * Args:
   *   accountId: Account whose VacationResponse is written.
   *   updates: Properties to change on the singleton.
   *   options: Optional conditional write guard from VacationResponse/get.
   */
  async setVacationResponse(
    accountId: string,
    updates: VacationResponseUpdate,
    options?: { ifInState?: string }
  ): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    this.assertVacationResponseSupported(session, actualAccountId);
    if (options?.ifInState !== undefined) {
      await client.setVacationResponse(actualAccountId, updates, options);
    } else {
      await client.setVacationResponse(actualAccountId, updates);
    }
  }

  /**
   * Reports whether the account can hold a submission for later delivery.
   *
   * Args:
   *   accountId: Account to inspect.
   *
   * Returns:
   *   Whether FUTURERELEASE and maxDelayedSend allow delayed sending.
   */
  async getDelayedSendCapability(accountId: string): Promise<DelayedSendCapability> {
    const submission = (await this.getCapabilities(accountId)).submission;
    if (!submission.supported) {
      return {
        supported: false,
        maxDelayedSend: submission.maxDelayedSend,
        futureRelease: false,
        reason: 'capability-missing',
      };
    }
    if (!submission.futureRelease) {
      return {
        supported: false,
        maxDelayedSend: submission.maxDelayedSend,
        futureRelease: false,
        reason: 'future-release-unsupported',
      };
    }
    if (submission.maxDelayedSend <= 0) {
      return {
        supported: false,
        maxDelayedSend: 0,
        futureRelease: true,
        reason: 'delay-exceeds-maximum',
      };
    }
    return {
      supported: true,
      maxDelayedSend: submission.maxDelayedSend,
      futureRelease: true,
    };
  }

  /**
   * Lists the delayed submissions the server still holds for the account.
   *
   * Args:
   *   accountId: Account to inspect.
   *
   * Returns:
   *   Pending delayed submissions ordered by send time.
   */
  async getScheduledSubmissions(accountId: string): Promise<ScheduledSubmission[]> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    if (!resolveJmapCapabilities(session, actualAccountId).submission.supported) {
      return [];
    }
    return client.getScheduledSubmissions(actualAccountId);
  }

  /**
   * Cancels a pending submission and returns its message to Drafts.
   *
   * Args:
   *   accountId: Account owning the submission.
   *   submissionId: Id of the submission to cancel.
   *
   * Raises:
   *   Error: The submission no longer exists or can no longer be canceled.
   */
  async cancelScheduledSubmission(accountId: string, submissionId: string): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const submission = await client.getEmailSubmission(submissionId, actualAccountId);
    if (!submission) {
      throw new Error('Scheduled submission not found');
    }
    if (submission.undoStatus !== 'pending') {
      const conflict = new Error(
        submission.undoStatus === 'final'
          ? 'Scheduled message has already been sent'
          : 'Scheduled message has already been canceled',
      );
      conflict.name = 'SubmissionConflictError';
      throw conflict;
    }
    const mailboxes = await client.getMailboxes(actualAccountId);
    const drafts = mailboxes.find((mailbox) => mailbox.role === 'drafts');
    if (!drafts) {
      throw new Error('Drafts mailbox not found');
    }
    try {
      await client.cancelEmailSubmission(submissionId, actualAccountId, {
        emailId: submission.emailId,
        moveToMailboxId: drafts.id,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'CannotUnsendError') {
        const conflict = new Error('Scheduled message has already been sent');
        conflict.name = 'SubmissionConflictError';
        throw conflict;
      }
      throw error;
    }
  }

  /**
   * Cancels a held submission and submits the same message immediately.
   *
   * Only a pending submission may be released; a canceled or finalized
   * submission is reported as a conflict instead of creating a second
   * delivery. The cancellation also moves the message to Drafts through
   * `onSuccessUpdateEmail`, so the retry can move it back to Sent only when it
   * succeeds and a failed retry leaves it in Drafts.
   *
   * Args:
   *   accountId: Account owning the submission.
   *   submissionId: Id of the held submission.
   *
   * Returns:
   *   Id of the submitted message.
   *
   * Raises:
   *   Error: The submission is missing, no longer pending, or immediate
   *     submission failed.
   */
  async sendScheduledSubmissionNow(
    accountId: string,
    submissionId: string,
  ): Promise<string | SendMessageResult> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    const submission = await client.getEmailSubmission(submissionId, actualAccountId);
    if (!submission) {
      throw new Error('Scheduled submission not found');
    }
    if (submission.undoStatus !== 'pending') {
      const conflict = new Error(
        submission.undoStatus === 'final'
          ? 'Scheduled message has already been sent'
          : 'Scheduled message has already been canceled',
      );
      conflict.name = 'SubmissionConflictError';
      throw conflict;
    }
    const mailboxes = await client.getMailboxes(actualAccountId);
    const sent = mailboxes.find((mailbox) => mailbox.role === 'sent');
    const drafts = mailboxes.find((mailbox) => mailbox.role === 'drafts');
    if (!sent) {
      throw new Error('Sent mailbox not found');
    }
    if (!drafts) {
      throw new Error('Drafts mailbox not found');
    }

    try {
      await client.cancelEmailSubmission(submissionId, actualAccountId, {
        emailId: submission.emailId,
        moveToMailboxId: drafts.id,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'CannotUnsendError') {
        const conflict = new Error('Scheduled message has already been sent');
        conflict.name = 'SubmissionConflictError';
        throw conflict;
      }
      throw error;
    }

    await client.sendEmail(submission.emailId, actualAccountId, submission.identityId, {
      sentMailboxId: sent.id,
    });
    return submission.emailId;
  }

  // ── Sieve script management (RFC 9661) ────────────────────────────────────

  private assertSieveSupported(session: unknown, accountId: string): void {
    if (!resolveJmapCapabilities(session, accountId).sieve) {
      throw new UnsupportedCapabilityError(
        JMAP_SIEVE_CAPABILITY,
        'Sieve is not supported by this account'
      );
    }
  }

  private async attachSieveScriptContent(
    client: JMAPClient,
    sieveAccountId: string,
    scripts: Array<{ id: string; name: string | null; blobId: string; isActive: boolean }>,
    includeContent: boolean,
    failOnContentError = false
  ): Promise<import('@/lib/types').SieveScript[]> {
    if (!includeContent) {
      return scripts.map((s) => ({
        id: s.id,
        name: s.name,
        blobId: s.blobId,
        isActive: s.isActive,
      }));
    }
    return Promise.all(
      scripts.map(async (s) => {
        let content: string | undefined;
        try {
          content = await client.getSieveScriptContent(s.blobId, sieveAccountId);
        } catch (error) {
          // Non-fatal for the editor, which can show an empty body; callers
          // that must verify script contents need the failure to retry later.
          if (failOnContentError) {
            throw error;
          }
        }
        return { id: s.id, name: s.name, blobId: s.blobId, isActive: s.isActive, content };
      })
    );
  }

  async getSieveScripts(
    accountId: string,
    options: { includeContent?: boolean } = {}
  ): Promise<import('@/lib/types').SieveScript[]> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const sieveAccountId = resolveActualAccountId(session, accountId);
    this.assertSieveSupported(session, sieveAccountId);
    const scripts = await client.getSieveScripts(sieveAccountId);
    return this.attachSieveScriptContent(
      client,
      sieveAccountId,
      scripts,
      options.includeContent !== false
    );
  }

  async getSieveScriptsWithState(
    accountId: string,
    options: { includeContent?: boolean } = {}
  ): Promise<{ scripts: import('@/lib/types').SieveScript[]; state?: string }> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const sieveAccountId = resolveActualAccountId(session, accountId);
    this.assertSieveSupported(session, sieveAccountId);
    const { scripts, state } = await client.getSieveScriptsWithState(sieveAccountId);
    return {
      scripts: await this.attachSieveScriptContent(
        client,
        sieveAccountId,
        scripts,
        options.includeContent !== false,
        true
      ),
      state,
    };
  }

  async getSieveScriptContent(blobId: string, accountId: string): Promise<string> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const sieveAccountId = resolveActualAccountId(session, accountId);
    this.assertSieveSupported(session, sieveAccountId);
    return client.getSieveScriptContent(blobId, sieveAccountId);
  }

  async createOrUpdateSieveScript(params: {
    accountId: string;
    existingId?: string;
    name: string | null;
    content: string;
    activate?: boolean;
    ifInState?: string;
  }): Promise<{ id: string; blobId: string }> {
    const client = await this.getClient(params.accountId);
    const session = await client.getSession();
    const sieveAccountId = resolveActualAccountId(session, params.accountId);
    this.assertSieveSupported(session, sieveAccountId);
    return client.setSieveScript({
      ...params,
      accountId: sieveAccountId,
    });
  }

  /**
   * Activates an existing Sieve script without changing its content.
   *
   * Args:
   *   id: Identifier of the script to activate.
   *   accountId: HomeMail account that owns the script.
   *   options: Optional state guard for the activation request.
   */
  async activateSieveScript(
    id: string,
    accountId: string,
    options: { ifInState?: string } = {}
  ): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const sieveAccountId = resolveActualAccountId(session, accountId);
    this.assertSieveSupported(session, sieveAccountId);
    return client.activateSieveScript(id, sieveAccountId, options);
  }

  async deleteSieveScript(
    id: string,
    accountId: string,
    options: { state?: string; isActive?: boolean } = {}
  ): Promise<void> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const actualAccountId = resolveActualAccountId(session, accountId);
    this.assertSieveSupported(session, actualAccountId);
    return options.state !== undefined || options.isActive !== undefined
      ? client.deleteSieveScript(id, actualAccountId, options)
      : client.deleteSieveScript(id, actualAccountId);
  }

  async validateSieveScript(
    content: string,
    accountId: string
  ): Promise<{ valid: boolean; error?: string }> {
    const client = await this.getClient(accountId);
    const session = await client.getSession();
    const sieveAccountId = resolveActualAccountId(session, accountId);
    this.assertSieveSupported(session, sieveAccountId);
    return client.validateSieveScript(content, sieveAccountId);
  }
}
