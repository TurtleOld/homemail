import { logger } from '@/lib/logger';
import { resolveActualAccountId } from '@/lib/jmap-account-id';
import { isHttpCredentialRejection } from '@/lib/oauth-errors';
import type { JMAPFilter } from '@/lib/filter-to-jmap';
import type { VacationResponse, VacationResponseUpdate } from '@/lib/types';
import {
  DelayedSendError,
  ScheduledSendRecoveryError,
  SendRejectedError,
  SendUnknownError,
  SieveStateMismatchError,
  type ScheduledSubmission,
} from '../mail-provider';
import {
  JMAP_CORE_CAPABILITY,
  JMAP_QUOTA_CAPABILITY,
  JMAP_SIEVE_CAPABILITY,
  JMAP_SUBMISSION_CAPABILITY,
  JMAP_VACATION_RESPONSE_CAPABILITY,
  UnsupportedCapabilityError,
  checkDelayedSubmission,
  resolveJmapCapabilities,
  type DelayedSubmissionCheck,
  type JmapSubmissionCapabilities,
  type NegotiatedJmapCapabilities,
} from './jmap-capabilities';
import { EVENT_SOURCE_PING_SECONDS, isEventStreamContentType } from './jmap-event-source';

export { UnsupportedCapabilityError } from './jmap-capabilities';
export { EVENT_SOURCE_PING_SECONDS as DEFAULT_EVENT_SOURCE_PING_SECONDS } from './jmap-event-source';

const DEFAULT_EMAIL_PROPERTIES = [
  'id',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'hasAttachment',
  'preview',
  'subject',
  'from',
  'to',
  'cc',
  'bcc',
  'bodyStructure',
  'bodyValues',
  'textBody',
  'htmlBody',
];

/**
 * Raised when the server cannot evaluate the filter of an `Email/query`.
 *
 * RFC 8620 (section 5.5) makes the server say so instead of answering with an
 * empty page, which lets a caller that knows a local fallback apply the filter
 * itself without scanning a result that is legitimately empty.
 */
export class UnsupportedFilterError extends Error {
  constructor(description?: string) {
    super(`JMAP unsupported filter${description ? `: ${description}` : ''}`);
    this.name = 'UnsupportedFilterError';
  }
}

// An upstream that stops answering must not hold a worker, an SSE poller or a
// draft lock for the lifetime of the process.
const JMAP_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TRUSTED_REDIRECTS = 5;
export const SSE_OPEN_TIMEOUT_MS = 10_000;
export const MAX_SCHEDULED_SUBMISSION_PAGES = 20;

/** Raised when a session or redirect names an origin outside the trusted set. */
export class UntrustedOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UntrustedOriginError';
  }
}

export interface EventSourceTemplateOptions {
  types?: string[];
  closeafter?: 'no' | 'state';
  ping?: number;
}

/**
 * Expands the URI template of the session eventSourceUrl.
 *
 * RFC 8620 (section 7.3) requires the template to carry types, closeafter and
 * ping variables; variables the template does not mention are left out.
 *
 * Args:
 *   template: eventSourceUrl value reported by the session.
 *   options: Push event types, connection mode and ping interval.
 *
 * Returns:
 *   The event source URL with template variables substituted.
 */
export function expandEventSourceUrl(
  template: string,
  options: EventSourceTemplateOptions = {}
): string {
  const variables: Record<string, string> = {
    types: (options.types ?? ['Email', 'EmailDelivery', 'Mailbox']).join(','),
    closeafter: options.closeafter ?? 'no',
    ping: String(options.ping ?? EVENT_SOURCE_PING_SECONDS),
  };

  return template.replace(/\{(\w+)\}|%7B(\w+)%7D/gi, (match, plain: string, encoded: string) => {
    const variable = plain ?? encoded;
    if (!Object.prototype.hasOwnProperty.call(variables, variable)) {
      return match;
    }
    return encodeURIComponent(variables[variable]);
  });
}

interface JMAPSession {
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  eventSourceUrl?: string;
  accounts: Record<string, JMAPAccount>;
  primaryAccounts?: {
    mail?: string;
    [capability: string]: string | undefined;
  };
  capabilities: Record<string, any>;
  coreLimits?: Record<string, any>;
}

interface JMAPAccount {
  id: string;
  name: string;
  isPersonal: boolean;
  isReadOnly: boolean;
  accountCapabilities: Record<string, any>;
}

interface JMAPRequest {
  using: string[];
  methodCalls: Array<[string, Record<string, any>, string]>;
}

interface JMAPResponse {
  methodResponses: Array<
    [string, Record<string, any> | { type: string; description?: string }, string]
  >;
  sessionState?: string;
}

interface JMAPMailbox {
  id: string;
  name: string;
  parentId?: string;
  role?: 'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'junk' | 'archive';
  sortOrder?: number;
  totalEmails?: number;
  unreadEmails?: number;
  totalThreads?: number;
  unreadThreads?: number;
  myRights?: {
    mayReadItems?: boolean;
    mayAddItems?: boolean;
    mayRemoveItems?: boolean;
  };
}

interface JMAPIdentity {
  id: string;
  name?: string;
  email: string;
  mayDelete?: boolean;
}

export interface JMAPQuota {
  id: string;
  resourceType: string;
  used: number;
  hardLimit: number;
  scope: string;
  name: string;
  types: string[];
  warnLimit?: number | null;
  softLimit?: number | null;
}

export interface JMAPBodyPart {
  partId?: string | null;
  blobId?: string | null;
  size?: number;
  name?: string | null;
  type?: string;
  charset?: string | null;
  disposition?: string | null;
  cid?: string | null;
  subParts?: JMAPBodyPart[] | null;
}

export interface JMAPEmail {
  id: string;
  blobId?: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  size: number;
  receivedAt: string;
  hasAttachment: boolean;
  preview?: string;
  subject?: string;
  from?: Array<{ name?: string; email: string }>;
  to?: Array<{ name?: string; email: string }>;
  cc?: Array<{ name?: string; email: string }>;
  bcc?: Array<{ name?: string; email: string }>;
  replyTo?: Array<{ name?: string; email: string }>;
  messageId?: string[];
  inReplyTo?: string[];
  references?: string[];
  bodyStructure?: any;
  bodyValues?: Record<
    string,
    { value: string; isEncodingProblem?: boolean; isTruncated?: boolean }
  >;
  textBody?: JMAPBodyPart[];
  htmlBody?: JMAPBodyPart[];
  attachments?: JMAPBodyPart[];
}

interface JMAPThread {
  id: string;
  emailIds: string[];
}

const sessionCache = new Map<
  string,
  { session: JMAPSession; expiresAt: number; authHeader: string }
>();
const SESSION_CACHE_TTL = 5 * 60 * 1000;

/**
 * Returns how many JMAP sessions are currently cached.
 *
 * Tests use this to verify that a refreshed OAuth access token replaces an
 * account's cache entry instead of accumulating stale ones.
 */
export function getJmapSessionCacheSize(): number {
  return sessionCache.size;
}

/**
 * Describes a failed HTTP response for an error message.
 *
 * HTTP/2 carries no reason phrase, so the numeric status is the only part that
 * always names the failure, and the credential check in `lib/oauth-errors`
 * keys on it to tell a dead token from a transient server error.
 *
 * Args:
 *   action: What the client was doing.
 *   response: Response the server rejected.
 *
 * Returns:
 *   A message naming the status and, when the server sent one, its reason.
 */
function describeHttpFailure(
  action: string,
  response: { status: number; statusText: string }
): string {
  const reason = response.statusText ? ` ${response.statusText}` : '';
  return `${action}: ${response.status}${reason}`;
}

/**
 * Throws when Email/set rejected individual messages.
 *
 * Email/set resolves without a top-level error even when the server refuses
 * some messages (e.g. a Junk move or a destroy), so without this check the
 * client reports success while the message stays where it was.
 *
 * Args:
 *   data: The `Email/set` method response arguments.
 *   field: The rejection map to inspect, `notUpdated` or `notDestroyed`.
 *
 * Raises:
 *   Error: The server rejected one or more messages; the message names the
 *     count and the first rejected id.
 */
function throwIfEmailsRejected(data: unknown, field: 'notUpdated' | 'notDestroyed'): void {
  const rejected = (data as { [key: string]: Record<string, any> | undefined } | undefined)?.[
    field
  ];
  if (!rejected) return;
  const failedIds = Object.keys(rejected);
  if (failedIds.length === 0) return;
  const [firstId] = failedIds;
  const action = field === 'notDestroyed' ? 'destroy' : 'update';
  const firstRejection = rejected[firstId!] as { type?: unknown } | undefined;
  const error = new Error(
    `JMAP email set error: server rejected the ${action} of ${failedIds.length} message(s) (e.g. ${firstId}: ${JSON.stringify(rejected[firstId!])})`
  );
  Object.assign(error, { [field]: rejected });
  if (firstRejection && typeof firstRejection.type === 'string') {
    Object.assign(error, { code: firstRejection.type, type: firstRejection.type });
  }
  throw error;
}

/**
 * Formats a JMAP SetError for an error message.
 *
 * Args:
 *   error: SetError value returned by the server.
 *
 * Returns:
 *   The SetError type and description when present, or its JSON form.
 */
function formatJmapError(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error ?? 'unknown');
  const data = error as { type?: string; description?: string };
  const parts = [data.type, data.description].filter(Boolean);
  return parts.length > 0 ? parts.join(': ') : JSON.stringify(error);
}

/**
 * Recognizes a submission rejection caused by SMTP FUTURERELEASE being off.
 *
 * Stalwart may advertise FUTURERELEASE in account capabilities while the SMTP
 * futureRelease option is disabled, so the rejection only appears when the
 * held submission is created and mentions the extension or its parameters.
 *
 * Args:
 *   failures: Error objects, strings or SetError values to inspect.
 *
 * Returns:
 *   True when the text points at FUTURERELEASE, HOLDUNTIL or HOLDFOR.
 */
function isFutureReleaseRejection(...failures: unknown[]): boolean {
  const text = failures
    .map((failure) =>
      failure instanceof Error
        ? failure.message
        : typeof failure === 'string'
          ? failure
          : formatJmapError(failure),
    )
    .join(' ')
    .toLowerCase();
  return /future\s*release|holduntil|holdfor/.test(text);
}

/**
 * SetError and method-error codes that prove the submission was never sent.
 *
 * serverFail, requestTooLarge and any unlisted code are deliberately excluded:
 * the server may already have handed the message to SMTP before failing.
 */
const CONFIRMED_PRE_SEND_REJECTION_CODES = new Set([
  'invalidArguments',
  'invalidRequest',
  'invalidProperties',
  'forbidden',
  'forbiddenFrom',
  'forbiddenToSend',
  'forbiddenMailFrom',
  'invalidEmail',
  'invalidRecipients',
  'noRecipients',
  'tooManyRecipients',
  'tooManyKeywords',
  'cannotUnsend',
  'tooLarge',
  'notFound',
  'accountNotFound',
  'invalidAccount',
  'unknownMethod',
  'unsupportedSort',
]);

/**
 * Reads the structured JMAP error code of a rejection object.
 *
 * Args:
 *   failure: SetError value or method error payload.
 *
 * Returns:
 *   The error type string when present.
 */
function rejectionCode(failure: unknown): string | undefined {
  if (!failure || typeof failure !== 'object') {
    return undefined;
  }
  const type = (failure as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * Builds the structured error for a rejected submission.
 *
 * Args:
 *   failure: SetError value or method error payload.
 *   holdParameters: Hold parameters requested for the submission, if any.
 *   message: Human-readable error message to expose.
 *
 * Returns:
 *   DelayedSendError for a FUTURERELEASE rejection, SendRejectedError for a
 *   confirmed pre-SMTP refusal, or SendUnknownError otherwise.
 */
function buildSubmissionError(
  failure: unknown,
  holdParameters: Record<string, string> | null,
  message: string,
): Error {
  const code = rejectionCode(failure);
  // The structured code decides first: serverFail, requestTooLarge and unknown
  // errors may have reached SMTP even when their text mentions HOLDFOR/HOLDUNTIL.
  if (!code || !CONFIRMED_PRE_SEND_REJECTION_CODES.has(code)) {
    return new SendUnknownError(message, { cause: failure });
  }
  if (holdParameters && isFutureReleaseRejection(failure)) {
    return new DelayedSendError(
      'future-release-unsupported',
      'The mail server rejected delayed sending; enable futureRelease in SMTP settings',
    );
  }
  return new SendRejectedError(message, { code, cause: failure });
}

/**
 * Returns why the implicit Email/set update of a successful submission failed.
 *
 * RFC 8621 section 7.5 appends an implicit Email/set response after the
 * EmailSubmission/set response, with the same call id; its `notUpdated` or a
 * method error means the message was sent but the Sent copy was not updated.
 */
function findSubmissionEmailUpdateFailure(
  responses: JMAPResponse['methodResponses'],
  emailId: string
): string | undefined {
  const updateResponse = responses.find(([method]) => method === 'Email/set' || method === 'error');
  if (!updateResponse) return undefined;
  if (updateResponse[0] === 'error') return formatJmapError(updateResponse[1]);
  const data = updateResponse[1] as { notUpdated?: Record<string, unknown> };
  const notUpdated = data?.notUpdated;
  if (!notUpdated || Object.keys(notUpdated).length === 0) return undefined;
  return formatJmapError(notUpdated[emailId] ?? Object.values(notUpdated)[0]);
}

/**
 * Throws when a JMAP method response reports an error.
 *
 * JMAP signals a failed method as `["error", { type, description }, callId]`
 * rather than as a payload with `type: "error"`, so only the method name tells
 * a caller that the server rejected the request.
 *
 * Args:
 *   response: The parsed JMAP response to inspect.
 *
 * Raises:
 *   Error: The first method-level error, carrying the server-provided type
 *     and description.
 */
function throwIfMethodError(response: JMAPResponse): void {
  for (const [method, data] of response.methodResponses || []) {
    if (method !== 'error') continue;
    const errorData = data as { type?: string; description?: string };
    throw new Error(
      `JMAP method error (${errorData.type || 'unknown'}): ${errorData.description || 'no description'}`
    );
  }
}


/**
 * Builds the envelope recipients of a submission from the message headers.
 *
 * RFC 8621 section 7 requires envelope.rcptTo when the envelope is set
 * explicitly, deduplicated because SMTP recipients are a set.
 *
 * Args:
 *   email: Email body carrying to/cc/bcc address lists.
 *
 * Returns:
 *   Envelope recipient objects for the submission.
 */
function dedupeRecipients(email: Record<string, any>): Array<{ email: string }> {
  const addresses = [
    ...(Array.isArray(email?.to) ? email.to : []),
    ...(Array.isArray(email?.cc) ? email.cc : []),
    ...(Array.isArray(email?.bcc) ? email.bcc : []),
  ] as Array<{ email?: string }>;
  const seen = new Set<string>();
  const recipients: Array<{ email: string }> = [];
  for (const address of addresses) {
    const value = typeof address?.email === 'string' ? address.email.trim() : '';
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push({ email: value });
  }
  return recipients;
}

export class JMAPClient {
  private baseUrl: string;
  private authHeader: string;
  private accountId: string;

  /**
   * Build a client that authenticates every JMAP request with an OAuth access token.
   *
   * Args:
   *   baseUrl: Stalwart base URL, with or without a trailing slash.
   *   accessToken: OAuth access token, sent as the bearer credential.
   *   accountId: Account the requests are made for.
   */
  constructor(baseUrl: string, accessToken: string, accountId: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.accountId = accountId;
    this.authHeader = `Bearer ${accessToken}`;
  }

  /**
   * Origins that may receive the client's bearer token.
   *
   * The configured base origin is always trusted; ALLOWED_STALWART_ORIGINS
   * permits explicitly configured external origins such as a blob host.
   *
   * Returns:
   *   The set of trusted origins.
   */
  private trustedOrigins(): Set<string> {
    const origins = new Set<string>();
    try {
      origins.add(new URL(this.baseUrl).origin);
    } catch {
      throw new UntrustedOriginError(`Configured Stalwart base URL is invalid: ${this.baseUrl}`);
    }

    const configured = process.env.ALLOWED_STALWART_ORIGINS;
    if (configured) {
      for (const entry of configured.split(',')) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        try {
          origins.add(new URL(trimmed).origin);
        } catch {
          logger.warn(`[JMAPClient] Ignoring invalid ALLOWED_STALWART_ORIGINS entry: ${trimmed}`);
        }
      }
    }

    return origins;
  }

  /**
   * Parses a URL and verifies that its origin may receive the bearer token.
   *
   * Args:
   *   rawUrl: Absolute URL or path relative to the configured base URL.
   *   context: Field or step naming the URL in errors.
   *
   * Returns:
   *   The parsed URL.
   *
   * Raises:
   *   UntrustedOriginError: The URL is invalid or points outside trusted origins.
   */
  private resolveTrustedUrl(rawUrl: string, context: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, this.baseUrl);
    } catch {
      throw new UntrustedOriginError(`JMAP ${context} is not a valid URL: ${rawUrl}`);
    }
    if (!this.trustedOrigins().has(parsed.origin)) {
      throw new UntrustedOriginError(
        `JMAP ${context} origin ${parsed.origin} is not allowed; configure ALLOWED_STALWART_ORIGINS to trust it`
      );
    }
    return parsed;
  }

  private bindSessionUrls(session: JMAPSession): JMAPSession {
    const bind = (
      raw: string | undefined,
      context: string,
      trimTrailingSlash = false
    ): string | undefined => {
      if (typeof raw !== 'string' || raw.length === 0) return raw;
      const bound = this.resolveTrustedUrl(raw, context).toString();
      return trimTrailingSlash ? bound.replace(/\/$/, '') : bound;
    };

    return {
      ...session,
      apiUrl: bind(session.apiUrl, 'apiUrl', true) ?? session.apiUrl,
      downloadUrl: bind(session.downloadUrl, 'downloadUrl') ?? session.downloadUrl,
      uploadUrl: bind(session.uploadUrl, 'uploadUrl') ?? session.uploadUrl,
      eventSourceUrl: bind(session.eventSourceUrl, 'eventSourceUrl'),
    };
  }

  /**
   * Fetches a URL with manual redirects restricted to trusted origins.
   *
   * Bearer credentials and request bodies must never reach a host outside the
   * allowlist, so no redirect is followed automatically.
   *
   * Args:
   *   url: Initial request URL.
   *   context: Step name used in errors and logs.
   *   init: Fetch options for the initial request.
   *
   * Returns:
   *   The final non-redirect response.
   *
   * Raises:
   *   UntrustedOriginError: A redirect points outside the trusted origins.
   */
  private async fetchWithTrustedRedirects(
    url: string,
    context: string,
    init: RequestInit
  ): Promise<Response> {
    let current = url;
    let currentInit: RequestInit = { ...init, redirect: 'manual' };

    for (let redirects = 0; redirects <= MAX_TRUSTED_REDIRECTS; redirects += 1) {
      const trustedUrl = this.resolveTrustedUrl(current, context).toString();
      const response = await fetch(trustedUrl, currentInit);

      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }

      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`JMAP ${context} redirect is missing a Location header`);
      }

      const next = new URL(location, trustedUrl).toString();
      this.resolveTrustedUrl(next, `${context} redirect`);

      const method = (currentInit.method ?? 'GET').toUpperCase();
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === 'POST')
      ) {
        const headers = currentInit.headers
          ? new Headers(currentInit.headers)
          : undefined;
        headers?.delete('Content-Type');
        headers?.delete('Content-Length');
        currentInit = {
          ...currentInit,
          method: 'GET',
          body: undefined,
          headers,
        };
      }

      logger.debug(`[JMAPClient] Following ${context} redirect to ${next}`);
      current = next;
    }

    throw new Error(`JMAP ${context} exceeded ${MAX_TRUSTED_REDIRECTS} redirects`);
  }

  /**
   * Fetches a session document following only trusted redirects.
   *
   * Args:
   *   url: Initial session URL.
   *   context: Step name used in errors and logs.
   *
   * Returns:
   *   The final non-redirect response.
   *
   * Raises:
   *   UntrustedOriginError: A redirect points outside the trusted origins.
   */
  private async fetchSessionDocument(url: string, context: string): Promise<Response> {
    return this.fetchWithTrustedRedirects(url, context, {
      headers: {
        Accept: 'application/json',
        Authorization: this.authHeader,
      },
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });
  }

  /**
   * Reads how many objects one get call may carry.
   *
   * Returns:
   *   The negotiated limit, or the fallback when the session publishes none.
   */
  private async maxObjectsInGet(): Promise<number> {
    try {
      const session = await this.getSession();
      return resolveJmapCapabilities(session, this.accountId).core.maxObjectsInGet;
    } catch {}
    return resolveJmapCapabilities(null).core.maxObjectsInGet;
  }

  /**
   * Reads how many objects one set call may carry.
   *
   * Returns:
   *   The negotiated limit, or the fallback when the session publishes none.
   */
  async maxObjectsInSet(): Promise<number> {
    try {
      const session = await this.getSession();
      return resolveJmapCapabilities(session, this.accountId).core.maxObjectsInSet;
    } catch {}
    return resolveJmapCapabilities(null).core.maxObjectsInSet;
  }

  /**
   * Reads the negotiated capabilities of the session and selected account.
   *
   * Args:
   *   accountId: Account to inspect; defaults to the client account.
   *
   * Returns:
   *   Limits and extension availability of that account.
   */
  async getCapabilities(accountId?: string): Promise<NegotiatedJmapCapabilities> {
    const session = await this.getSession();
    return resolveJmapCapabilities(session, accountId || this.accountId);
  }

  /**
   * Reads the submission restrictions of the selected account.
   *
   * Args:
   *   accountId: Account to inspect; defaults to the client account.
   *
   * Returns:
   *   The account's submission extensions and maximum delayed send.
   */
  async getSubmissionCapabilities(accountId?: string): Promise<JmapSubmissionCapabilities> {
    return (await this.getCapabilities(accountId)).submission;
  }

  /**
   * Checks a delayed submission against the selected account's capabilities.
   *
   * Args:
   *   delaySeconds: Requested delay in seconds.
   *   accountId: Account to inspect; defaults to the client account.
   *
   * Returns:
   *   Whether the delay is supported and the server maximum.
   */
  async validateDelayedSubmission(
    delaySeconds: number,
    accountId?: string
  ): Promise<DelayedSubmissionCheck> {
    return checkDelayedSubmission(await this.getCapabilities(accountId), delaySeconds);
  }

  /**
   * Builds the authenticated event source URL of the session.
   *
   * Args:
   *   eventSourceUrl: eventSourceUrl template reported by the session.
   *   options: Push event types, connection mode and ping interval.
   *
   * Returns:
   *   The trusted, fully expanded event source URL.
   */
  buildEventSourceUrl(eventSourceUrl: string, options: EventSourceTemplateOptions = {}): string {
    const expanded = expandEventSourceUrl(eventSourceUrl, options);
    return this.resolveTrustedUrl(expanded, 'eventSourceUrl').toString();
  }

  /**
   * Opens the session event source stream.
   *
   * Args:
   *   options: Push event types, connection mode and ping interval.
   *
   * Returns:
   *   The streaming response, or null when the session advertises no event
   *   source URL.
   */
  async openEventSource(
    options: EventSourceTemplateOptions & { signal?: AbortSignal } = {}
  ): Promise<Response | null> {
    const session = await this.getSession();
    if (!session.eventSourceUrl) {
      return null;
    }

    const url = this.buildEventSourceUrl(session.eventSourceUrl, options);
    const controller = new AbortController();
    const externalSignal = options.signal;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), {
          once: true,
        });
      }
    }

    let timedOut = false;
    const openTimeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Event source connection timed out'));
    }, SSE_OPEN_TIMEOUT_MS);

    let response: Response;
    try {
      response = await this.fetchWithTrustedRedirects(url, 'eventSourceUrl', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          Authorization: this.authHeader,
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new Error(`Event source connection timed out after ${SSE_OPEN_TIMEOUT_MS}ms`);
      }
      throw error;
    } finally {
      clearTimeout(openTimeout);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(describeHttpFailure('Event source failed', response)), {
        status: response.status,
      });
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

  private async requireCapability(capability: string, accountId?: string): Promise<void> {
    const session = await this.getSession();
    const capabilities = resolveJmapCapabilities(session, accountId || this.accountId);
    if (
      !capabilities.hasSessionCapability(capability) ||
      !capabilities.hasAccountCapability(capability)
    ) {
      throw new UnsupportedCapabilityError(capability);
    }
  }

  async getSession(): Promise<JMAPSession> {
    // Keyed by account only: the bearer token rotates on OAuth refresh, and
    // including it in the key would leave one dead entry per refresh forever.
    const cacheKey = this.accountId;
    const cached = sessionCache.get(cacheKey);

    if (
      cached &&
      cached.expiresAt > Date.now() &&
      cached.authHeader === this.authHeader
    ) {
      return cached.session;
    }

    const directSessionUrl = `${this.baseUrl}/jmap/session`;
    let credentialFailure: Error | null = null;

    try {
      const directRes = await this.fetchSessionDocument(directSessionUrl, 'direct session');

      if (directRes.status === 401 || directRes.status === 403) {
        await directRes.body?.cancel().catch(() => {});
        credentialFailure = Object.assign(
          new Error(describeHttpFailure('JMAP session failed', directRes)),
          { status: directRes.status }
        );
      } else if (directRes.ok) {
        const directSession = this.bindSessionUrls((await directRes.json()) as JMAPSession);
        if (directSession.accounts && Object.keys(directSession.accounts).length > 0) {
          sessionCache.set(cacheKey, {
            session: directSession,
            expiresAt: Date.now() + SESSION_CACHE_TTL,
            authHeader: this.authHeader,
          });
          return directSession;
        }
      } else {
        const directErrorText = await directRes.text().catch(() => '');
        logger.warn(
          `[JMAPClient] Direct session endpoint failed: ${directRes.status} ${directRes.statusText}, response: ${directErrorText.substring(0, 200)}`
        );
      }
    } catch (error) {
      if (error instanceof UntrustedOriginError) {
        throw error;
      }
      logger.error(`[JMAPClient] Connection error to ${directSessionUrl}:`, error);
      if (error instanceof TypeError && error.message.includes('fetch failed')) {
        const cause = (error as any).cause;
        if (cause) {
          logger.error(`[JMAPClient] Fetch error cause:`, {
            code: cause.code,
            errno: cause.errno,
            syscall: cause.syscall,
            address: cause.address,
            port: cause.port,
          });
        }
      }
    }

    if (credentialFailure) {
      throw credentialFailure;
    }

    const discoveryUrl = `${this.baseUrl}/.well-known/jmap`;
    logger.debug(`[JMAPClient] Attempting discovery at: ${discoveryUrl}`);

    try {
      const discoveryRes = await this.fetchSessionDocument(discoveryUrl, 'discovery');

      if (!discoveryRes.ok) {
        const errorText = await discoveryRes.text().catch(() => '');
        logger.error(
          `[JMAPClient] Discovery failed: ${discoveryRes.status} ${discoveryRes.statusText}, response: ${errorText.substring(0, 200)}`
        );
        const error = new Error(
          `JMAP discovery failed: ${discoveryRes.status} ${discoveryRes.statusText}`
        );
        Object.assign(error, { status: discoveryRes.status });
        throw error;
      }

      // RFC 8620 (section 2.2): the well-known endpoint answers with the
      // Session object itself, so no second request is made for it.
      let parsedSession: JMAPSession;
      try {
        parsedSession = (await discoveryRes.json()) as JMAPSession;
      } catch (e) {
        logger.error('[JMAPClient] Discovery response is not a JMAP session:', e);
        throw new Error('JMAP discovery returned an unreadable session');
      }
      const session = this.bindSessionUrls(parsedSession);

      if (!session.accounts || Object.keys(session.accounts).length === 0) {
        throw new Error('No accounts found in JMAP session. User may need mail access configured.');
      }

      sessionCache.set(cacheKey, {
        session,
        expiresAt: Date.now() + SESSION_CACHE_TTL,
        authHeader: this.authHeader,
      });

      return session;
    } catch (error) {
      if (error instanceof UntrustedOriginError) {
        throw error;
      }
      logger.error(`[JMAPClient] Error in getSession for baseUrl ${this.baseUrl}:`, error);

      if (error instanceof TypeError && error.message.includes('fetch failed')) {
        const cause = (error as any).cause;
        if (cause) {
          logger.error(`[JMAPClient] Fetch error details:`, {
            code: cause.code,
            errno: cause.errno,
            syscall: cause.syscall,
            address: cause.address,
            port: cause.port,
            message: cause.message,
          });

          if (cause.code === 'ECONNREFUSED') {
            throw new Error(
              `Cannot connect to Stalwart server at ${this.baseUrl}. Please check that Stalwart is running and STALWART_BASE_URL is correct. DNS resolved to: ${cause.address}:${cause.port}`
            );
          }

          if (cause.code === 'ENOTFOUND' || cause.code === 'EAI_AGAIN') {
            throw new Error(
              `DNS resolution failed for ${this.baseUrl}. Hostname ${new URL(this.baseUrl).hostname} could not be resolved. Please check network configuration.`
            );
          }
        }
      }
      throw error;
    }
  }

  async request(
    methodCalls: Array<[string, Record<string, any>, string]>,
    options?: { allowMethodError?: boolean }
  ): Promise<JMAPResponse> {
    const session = await this.getSession();
    const apiUrl = session.apiUrl || `${this.baseUrl}/jmap`;

    const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];
    const request: JMAPRequest = {
      using,
      methodCalls,
    };

    const response = await this.fetchWithTrustedRedirects(apiUrl, 'apiUrl', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.authHeader,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const error = new Error(describeHttpFailure('JMAP request failed', response));
      Object.assign(error, { status: response.status });
      throw error;
    }

    const jsonResponse: JMAPResponse = await response.json();
    // /changes errors are expected and mean "re-seed", so those callers opt out.
    if (!options?.allowMethodError) {
      throwIfMethodError(jsonResponse);
    }
    return jsonResponse;
  }

  async requestWithUsing(
    methodCalls: Array<[string, Record<string, any>, string]>,
    using: string[]
  ): Promise<JMAPResponse> {
    const session = await this.getSession();
    const apiUrl = session.apiUrl || `${this.baseUrl}/jmap`;

    const request: JMAPRequest = {
      using,
      methodCalls,
    };

    const requestBody = JSON.stringify(request);

    const response = await this.fetchWithTrustedRedirects(apiUrl, 'apiUrl', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.authHeader,
      },
      body: requestBody,
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      logger.error('[JMAPClient] Request failed:', {
        status: response.status,
        statusText: response.statusText,
        url: apiUrl,
        methodCalls: methodCalls.map((m) => m[0]),
        errorBody: errorText,
      });
      const error = new Error(describeHttpFailure('JMAP request failed', response));
      Object.assign(error, { status: response.status });
      throw error;
    }

    const jsonResponse = await response.json();

    return jsonResponse;
  }

  async getMailboxes(accountId?: string): Promise<JMAPMailbox[]> {
    const { mailboxes } = await this.getMailboxesWithState(accountId);
    return mailboxes;
  }

  /**
   * Lists the quotas of an account through the JMAP Quota capability.
   *
   * RFC 9425 filters quota types by the capabilities listed in `using`, so
   * the mail capability travels with the quota capability to keep mail
   * storage quotas visible.
   *
   * Args:
   *   accountId: JMAP account to query.
   *
   * Returns:
   *   Quota objects as the server reports them.
   *
   * Raises:
   *   UnsupportedCapabilityError: The server or account does not advertise quota.
   */
  async getQuotas(accountId?: string): Promise<JMAPQuota[]> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_QUOTA_CAPABILITY, targetAccountId);
    const response = await this.requestWithUsing(
      [['Quota/get', { accountId: targetAccountId, ids: null }, '0']],
      ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', JMAP_QUOTA_CAPABILITY]
    );
    const quotaResponse = response.methodResponses[0];
    if (!quotaResponse) {
      throw new Error('Invalid quota response');
    }
    if (quotaResponse[0] === 'error') {
      const errorData = quotaResponse[1] as { description?: string };
      throw new Error(`Quota/get error: ${errorData.description || 'unknown'}`);
    }
    if (quotaResponse[0] !== 'Quota/get') {
      throw new Error('Invalid quota response');
    }
    const data = quotaResponse[1] as { list?: JMAPQuota[] };
    return data.list || [];
  }

  async getMailboxesWithState(
    accountId?: string
  ): Promise<{ mailboxes: JMAPMailbox[]; state: string }> {
    const targetAccountId = accountId || this.accountId;
    const response = await this.request([['Mailbox/get', { accountId: targetAccountId }, '0']]);

    const mailboxResponse = response.methodResponses[0];
    if (mailboxResponse[0] !== 'Mailbox/get') {
      throw new Error('Invalid mailbox response');
    }
    const data = mailboxResponse[1] as { list: JMAPMailbox[]; state: string };
    return { mailboxes: data.list || [], state: data.state || '' };
  }

  async getMailboxChanges(
    sinceState: string,
    accountId?: string
  ): Promise<
    | { changed: string[]; destroyed: string[]; newState: string; hasMoreChanges: boolean }
    | { cannotCalculateChanges: true }
  > {
    const targetAccountId = accountId || this.accountId;
    const response = await this.request(
      [['Mailbox/changes', { accountId: targetAccountId, sinceState }, '0']],
      { allowMethodError: true }
    );

    const [method, data] = response.methodResponses[0];
    if (method === 'error') {
      // Treat any error (invalidState, cannotCalculateChanges, etc.) as a signal to re-seed
      return { cannotCalculateChanges: true };
    }

    const d = data as {
      newState: string;
      hasMoreChanges: boolean;
      changed: string[];
      destroyed: string[];
    };
    return {
      changed: d.changed || [],
      destroyed: d.destroyed || [],
      newState: d.newState,
      hasMoreChanges: d.hasMoreChanges,
    };
  }

  async getEmailChanges(
    sinceState: string,
    accountId?: string,
    maxChanges?: number
  ): Promise<
    | {
        created: string[];
        updated: string[];
        destroyed: string[];
        newState: string;
        hasMoreChanges: boolean;
      }
    | { cannotCalculateChanges: true }
  > {
    const targetAccountId = accountId || this.accountId;
    const effectiveMaxChanges = maxChanges ?? (await this.maxObjectsInGet());
    const response = await this.request(
      [['Email/changes', { accountId: targetAccountId, sinceState, maxChanges: effectiveMaxChanges }, '0']],
      { allowMethodError: true }
    );

    const [method, data] = response.methodResponses[0];
    if (method === 'error') {
      // Treat any error (invalidState, cannotCalculateChanges, etc.) as a signal to re-seed
      return { cannotCalculateChanges: true };
    }

    const d = data as {
      newState: string;
      hasMoreChanges: boolean;
      created: string[];
      updated: string[];
      destroyed: string[];
    };
    return {
      created: d.created || [],
      updated: d.updated || [],
      destroyed: d.destroyed || [],
      newState: d.newState,
      hasMoreChanges: d.hasMoreChanges,
    };
  }

  async getIdentities(accountId?: string): Promise<JMAPIdentity[]> {
    const session = await this.getSession();

    const targetAccountId = accountId || resolveActualAccountId(session, this.accountId);

    if (!targetAccountId || typeof targetAccountId !== 'string') {
      throw new Error(`Invalid accountId: ${targetAccountId}`);
    }

    const requestBody = {
      accountId: targetAccountId,
    };

    const response = await this.requestWithUsing(
      [['Identity/get', requestBody, '0']],
      ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:submission']
    );

    if (!response || !response.methodResponses) {
      logger.error('[JMAPClient] Invalid response structure');
      throw new Error('Invalid identity response: missing methodResponses');
    }

    if (!Array.isArray(response.methodResponses) || response.methodResponses.length === 0) {
      logger.error('[JMAPClient] Empty methodResponses');
      throw new Error('Invalid identity response: empty methodResponses');
    }

    const identityResponse = response.methodResponses[0];
    if (!identityResponse || !Array.isArray(identityResponse)) {
      logger.error('[JMAPClient] Invalid identityResponse structure');
      throw new Error(
        `Invalid identity response: unexpected response structure. Got: ${JSON.stringify(identityResponse)}`
      );
    }

    if (identityResponse[0] === 'error') {
      const errorData = identityResponse[1] as { type?: string; description?: string };
      const errorType = errorData?.type || 'unknown';
      const errorDesc = errorData?.description || 'Unknown error';
      logger.error('[JMAPClient] Identity/get server error:', {
        type: errorType,
        description: errorDesc,
      });
      throw new Error(`JMAP identity error (${errorType}): ${errorDesc}`);
    }

    if (identityResponse[0] !== 'Identity/get') {
      logger.error(
        '[JMAPClient] Unexpected method name:',
        identityResponse[0],
        'Expected: Identity/get'
      );
      throw new Error(
        `Invalid identity response: expected 'Identity/get', got '${identityResponse[0]}'`
      );
    }

    const data = identityResponse[1] as { list: JMAPIdentity[] };
    if (!data || typeof data !== 'object') {
      logger.error('[JMAPClient] Invalid data structure');
      throw new Error('Invalid identity response: missing or invalid data');
    }

    return data.list || [];
  }

  async setIdentities(
    identities: Array<{ email: string; name?: string }>,
    accountId?: string,
    options: { previousEmails?: string[]; protectedEmails?: string[] } = {}
  ): Promise<{
    created?: Record<string, JMAPIdentity>;
    updated?: Record<string, JMAPIdentity>;
    destroyed?: string[];
    notCreated?: Record<string, any>;
    notUpdated?: Record<string, any>;
    notDestroyed?: Record<string, any>;
  }> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SUBMISSION_CAPABILITY, targetAccountId);

    const existingIdentities = await this.getIdentities(targetAccountId);
    const existingByEmail = new Map(
      existingIdentities.map((identity) => [identity.email.toLowerCase(), identity])
    );
    const wantedEmails = new Set(identities.map((identity) => identity.email.toLowerCase()));

    const create: Record<string, { email: string; name?: string }> = {};
    const update: Record<string, { name?: string }> = {};

    for (const identity of identities) {
      const existing = existingByEmail.get(identity.email.toLowerCase());
      if (existing) {
        // Identity email is immutable: RFC 8621 only allows updating name
        // (and signature/replyTo/bcc/textSignature), and Stalwart rejects an
        // email in the update object. Unchanged names are left out so the
        // server is not asked to rewrite every identity on each sync.
        if (existing.name !== identity.name) {
          update[existing.id] = { name: identity.name };
        }
      } else {
        const tempId = `temp-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        create[tempId] = { email: identity.email, name: identity.name };
      }
    }

    const previousEmails = new Set(
      (options.previousEmails ?? []).map((email) => email.toLowerCase())
    );
    const protectedEmails = new Set(
      (options.protectedEmails ?? []).map((email) => email.toLowerCase())
    );
    const destroy = existingIdentities
      .filter((identity) => identity.mayDelete !== false)
      .filter((identity) => !protectedEmails.has(identity.email.toLowerCase()))
      .filter((identity) => previousEmails.has(identity.email.toLowerCase()))
      .filter((identity) => !wantedEmails.has(identity.email.toLowerCase()))
      .map((identity) => identity.id);

    const requestBody: any = {
      accountId: targetAccountId,
    };

    if (Object.keys(create).length > 0) {
      requestBody.create = create;
    }
    if (Object.keys(update).length > 0) {
      requestBody.update = update;
    }
    if (destroy.length > 0) {
      requestBody.destroy = destroy;
    }

    if (
      Object.keys(create).length === 0 &&
      Object.keys(update).length === 0 &&
      destroy.length === 0
    ) {
      return { created: {}, updated: {}, destroyed: [] };
    }

    const response = await this.requestWithUsing(
      [['Identity/set', requestBody, '0']],
      ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:submission']
    );

    // requestWithUsing leaves method errors to callers; Sieve validation relies on that.
    throwIfMethodError(response);

    const setResponse = response.methodResponses[0];
    if (setResponse[0] !== 'Identity/set') {
      throw new Error('Invalid identity set response');
    }

    const data = setResponse[1] as {
      created?: Record<string, JMAPIdentity>;
      updated?: Record<string, JMAPIdentity>;
      notCreated?: Record<string, any>;
      notUpdated?: Record<string, any>;
      notDestroyed?: Record<string, any>;
    };

    if (data.notCreated && Object.keys(data.notCreated).length > 0) {
      throw new Error(
        `Identity/set could not create ${Object.keys(data.notCreated).length} identity(ies): ${JSON.stringify(data.notCreated)}`
      );
    }
    if (data.notUpdated && Object.keys(data.notUpdated).length > 0) {
      throw new Error(
        `Identity/set could not update ${Object.keys(data.notUpdated).length} identity(ies): ${JSON.stringify(data.notUpdated)}`
      );
    }
    if (data.notDestroyed && Object.keys(data.notDestroyed).length > 0) {
      throw new Error(
        `Identity/set could not destroy ${Object.keys(data.notDestroyed).length} identity(ies): ${JSON.stringify(data.notDestroyed)}`
      );
    }

    return {
      created: data.created || {},
      updated: data.updated || {},
      destroyed: destroy,
      notCreated: data.notCreated,
      notUpdated: data.notUpdated,
      notDestroyed: data.notDestroyed,
    };
  }

  /**
   * Builds the arguments of one `Email/query` call.
   *
   * Args:
   *   mailboxId: Mailbox the query is scoped to when no filter names one.
   *   targetAccountId: JMAP account to query.
   *   options: Filter, page and sort of the query.
   *
   * Returns:
   *   The method arguments for `Email/query`.
   */
  private emailQueryArgs(
    mailboxId: string,
    targetAccountId: string,
    options: {
      position?: number;
      limit?: number;
      filter?: JMAPFilter;
      sort?: Array<{ property: string; isAscending?: boolean }>;
      calculateTotal?: boolean;
    }
  ): Record<string, any> {
    return {
      accountId: targetAccountId,
      filter: options.filter || { inMailbox: mailboxId },
      sort: options.sort || [{ property: 'receivedAt', isAscending: false }],
      position: options.position || 0,
      limit: options.limit || 50,
      ...(options.calculateTotal ? { calculateTotal: true } : {}),
    };
  }

  /**
   * Reads the result of an `Email/query` call of a response.
   *
   * Args:
   *   response: Response of the request.
   *   callId: Method call id of the query.
   *
   * Returns:
   *   The matched ids, the page position and the optional match count.
   *
   * Raises:
   *   UnsupportedFilterError: The server cannot evaluate the filter.
   *   Error: The server answered with another error or without a query.
   */
  private emailQueryResult(
    response: JMAPResponse,
    callId: string
  ): { ids: string[]; position: number; total?: number; queryState?: string } {
    const queryResponse = response.methodResponses.find(([, , id]) => id === callId);
    if (queryResponse?.[0] === 'error') {
      const errorData = queryResponse[1] as { type?: string; description?: string };
      if (errorData?.type === 'unsupportedFilter') {
        throw new UnsupportedFilterError(errorData.description);
      }
      throwIfMethodError(response);
    }
    if (queryResponse?.[0] !== 'Email/query') {
      throw new Error('Invalid email query response');
    }
    return queryResponse[1] as {
      ids: string[];
      position: number;
      total?: number;
      queryState?: string;
    };
  }

  /**
   * Reads the emails of an `Email/get` call of a response.
   *
   * Args:
   *   response: Response of the request.
   *   callId: Method call id of the get.
   *
   * Returns:
   *   The emails the server returned.
   *
   * Raises:
   *   Error: The server answered with an error or without a list.
   */
  private emailGetList(response: JMAPResponse, callId: string): JMAPEmail[] {
    const getResponse = response.methodResponses.find(([, , id]) => id === callId);
    if (getResponse?.[0] === 'error') {
      throwIfMethodError(response);
    }
    if (getResponse?.[0] !== 'Email/get') {
      throw new Error('Invalid email get response');
    }
    const list = (getResponse[1] as { list?: JMAPEmail[] }).list;
    if (!Array.isArray(list)) {
      throw new Error('Invalid email get response: missing list');
    }
    return list;
  }

  async queryEmails(
    mailboxId: string,
    options: {
      accountId?: string;
      position?: number;
      limit?: number;
      filter?: JMAPFilter;
      sort?: Array<{ property: string; isAscending?: boolean }>;
      /** Asks the server to report the match count; Stalwart omits it otherwise. */
      calculateTotal?: boolean;
      /** Turns a filter the server cannot evaluate into an UnsupportedFilterError. */
      allowUnsupportedFilter?: boolean;
    }
  ): Promise<{ ids: string[]; position: number; total?: number; queryState?: string }> {
    const targetAccountId = options.accountId || this.accountId;
    const finalFilter = options.filter || { inMailbox: mailboxId };

    logger.debug('[JMAPClient] queryEmails called:', {
      mailboxId,
      accountId: targetAccountId,
      filter: JSON.stringify(finalFilter, null, 2),
      position: options.position,
      limit: options.limit,
    });

    const result = this.emailQueryResult(
      await this.request(
        [['Email/query', this.emailQueryArgs(mailboxId, targetAccountId, options), '0']],
        { allowMethodError: options.allowUnsupportedFilter === true }
      ),
      '0'
    );

    logger.debug('[JMAPClient] Email/query result:', {
      idsCount: result.ids?.length || 0,
      total: result.total,
      position: result.position,
      firstFewIds: result.ids?.slice(0, 5),
    });

    return result;
  }

  /**
   * Reads one page of matching emails together with their content.
   *
   * The `Email/get` call references the ids `Email/query` produced through a
   * resultReference, so the whole page travels in one JMAP request. The page is
   * bounded by the session limit for `Email/get`, because a request that names
   * more ids than that is rejected.
   *
   * Args:
   *   mailboxId: Mailbox the query is scoped to when no filter names one.
   *   options: Filter, page, sort and the properties to read.
   *
   * Returns:
   *   The ids and emails of the page, its position and, when requested, its
   *   match count.
   *
   * Raises:
   *   UnsupportedFilterError: The server cannot evaluate the filter.
   *   Error: The server answered with an invalid or failed response.
   */
  async listEmails(
    mailboxId: string,
    options: {
      accountId?: string;
      position?: number;
      limit?: number;
      filter?: JMAPFilter;
      sort?: Array<{ property: string; isAscending?: boolean }>;
      calculateTotal?: boolean;
      properties?: string[];
      fetchTextBodyValues?: boolean;
      fetchHTMLBodyValues?: boolean;
    }
  ): Promise<{
    ids: string[];
    position: number;
    total?: number;
    queryState?: string;
    emails: JMAPEmail[];
  }> {
    const targetAccountId = options.accountId || this.accountId;
    const limit = Math.min(options.limit || 50, await this.maxObjectsInGet());
    const getArgs: Record<string, any> = {
      accountId: targetAccountId,
      // RFC 8620 (section 3.7) names the argument a result reference replaces
      // with a leading hash.
      '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
      properties: options.properties || DEFAULT_EMAIL_PROPERTIES,
    };
    if (options.fetchTextBodyValues !== undefined) {
      getArgs.fetchTextBodyValues = options.fetchTextBodyValues;
    }
    if (options.fetchHTMLBodyValues !== undefined) {
      getArgs.fetchHTMLBodyValues = options.fetchHTMLBodyValues;
    }

    const response = await this.request(
      [
        [
          'Email/query',
          this.emailQueryArgs(mailboxId, targetAccountId, { ...options, limit }),
          '0',
        ],
        ['Email/get', getArgs, '1'],
      ],
      { allowMethodError: true }
    );

    const queryData = this.emailQueryResult(response, '0');
    return {
      ids: queryData.ids,
      position: queryData.position,
      total: queryData.total,
      queryState: queryData.queryState,
      emails: this.emailGetList(response, '1'),
    };
  }

  async getThreadEmailIds(threadId: string, accountId?: string): Promise<string[] | null> {
    const targetAccountId = accountId || this.accountId;
    const response = await this.request([
      ['Thread/get', { accountId: targetAccountId, ids: [threadId] }, '0'],
    ]);
    const threadResponse = response.methodResponses[0];

    if (!threadResponse || threadResponse[0] !== 'Thread/get') {
      throw new Error('Invalid thread get response');
    }
    const data = threadResponse[1] as {
      accountId?: string;
      list?: JMAPThread[];
      notFound?: string[];
    };
    if (data.accountId !== targetAccountId) {
      throw new Error('JMAP thread get returned a different account');
    }
    const thread = data.list?.find((item) => item.id === threadId);
    return thread ? thread.emailIds : null;
  }

  async getEmails(
    ids: string[],
    options?: {
      accountId?: string;
      properties?: string[];
      fetchTextBodyValues?: boolean;
      fetchHTMLBodyValues?: boolean;
    }
  ): Promise<JMAPEmail[]> {
    if (ids.length === 0) {
      return [];
    }

    const maxObjectsInGet = await this.maxObjectsInGet();
    const allEmails: JMAPEmail[] = [];

    for (let i = 0; i < ids.length; i += maxObjectsInGet) {
      const batchIds = ids.slice(i, i + maxObjectsInGet);
      const targetAccountId = options?.accountId || this.accountId;
      const properties = options?.properties;
      const requestBody: any = {
        accountId: targetAccountId,
        ids: batchIds,
        properties: properties || DEFAULT_EMAIL_PROPERTIES,
      };

      if (options?.fetchTextBodyValues !== undefined) {
        requestBody.fetchTextBodyValues = options.fetchTextBodyValues;
      }
      if (options?.fetchHTMLBodyValues !== undefined) {
        requestBody.fetchHTMLBodyValues = options.fetchHTMLBodyValues;
      }

      const response = await this.request([['Email/get', requestBody, '0']]);

      if (!response || !response.methodResponses || response.methodResponses.length === 0) {
        logger.error('[JMAPClient] Invalid response structure');
        throw new Error('Invalid email get response: missing methodResponses');
      }

      const getResponse = response.methodResponses[0];
      if (!Array.isArray(getResponse) || getResponse.length < 2) {
        logger.error('[JMAPClient] Invalid getResponse structure');
        throw new Error('Invalid email get response: unexpected response structure');
      }

      if (getResponse[0] !== 'Email/get') {
        logger.error(
          '[JMAPClient] Unexpected method name:',
          getResponse[0],
          'Expected: Email/get'
        );
        throw new Error(
          `Invalid email get response: expected 'Email/get', got '${getResponse[0]}'`
        );
      }

      const data = getResponse[1] as { list: JMAPEmail[] };
      if (!data || typeof data !== 'object') {
        logger.error('[JMAPClient] Invalid data structure');
        throw new Error('Invalid email get response: missing or invalid data');
      }

      // The `list` member is mandatory in an Email/get response, so its absence
      // means the server failed rather than that the ids do not exist.
      if (!Array.isArray(data.list)) {
        logger.error('[JMAPClient] Email/get response without a list');
        throw new Error('Invalid email get response: missing list');
      }

      allEmails.push(...data.list);
    }

    return allEmails;
  }

  async setEmailFlags(
    emailId: string,
    flags: { accountId?: string } & Record<string, unknown>
  ): Promise<void> {
    const targetAccountId = flags.accountId || this.accountId;
    const { accountId: _, ...flagsData } = flags;
    const response = await this.request([
      [
        'Email/set',
        {
          accountId: targetAccountId,
          update: {
            [emailId]: flagsData,
          },
        },
        '0',
      ],
    ]);

    const setResponse = response.methodResponses[0];
    if (setResponse[0] !== 'Email/set') {
      throw new Error('Invalid email set response');
    }

    throwIfEmailsRejected(setResponse[1], 'notUpdated');
  }

  /**
   * Applies Email/set patches in batches within the account's limit.
   *
   * Args:
   *   updates: Email id to patch mappings.
   *   accountId: Account that owns the emails.
   *   options: Whether a deleted message may be skipped during cleanup.
   *
   * Raises:
   *   Error: The server rejected one or more updates.
   */
  async bulkSetEmails(
    updates: Record<string, Record<string, unknown>>,
    accountId?: string,
    options: { ignoreNotFound?: boolean } = {}
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    const entries = Object.entries(updates);
    if (entries.length === 0) return;
    const batchSize = await this.maxObjectsInSet();
    const rejections: Record<string, unknown> = {};

    for (let i = 0; i < entries.length; i += batchSize) {
      const response = await this.request([
        [
          'Email/set',
          {
            accountId: targetAccountId,
            update: Object.fromEntries(entries.slice(i, i + batchSize)),
          },
          '0',
        ],
      ]);

      const setResponse = response.methodResponses[0];
      if (setResponse[0] !== 'Email/set') {
        throw new Error('Invalid email set response');
      }

      const notUpdated = (setResponse[1] as {
        notUpdated?: Record<string, { type?: string } | undefined>;
      })?.notUpdated;
      if (notUpdated) {
        for (const [id, failure] of Object.entries(notUpdated)) {
          // A message deleted between the query and this batch has nothing left
          // to update; keep processing the remaining batches for the rest.
          if (options.ignoreNotFound && failure?.type === 'notFound') continue;
          rejections[id] = failure;
        }
      }
    }

    if (Object.keys(rejections).length > 0) {
      throwIfEmailsRejected({ notUpdated: rejections }, 'notUpdated');
    }
  }

  async destroyEmails(emailIds: string[], accountId?: string): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    if (emailIds.length === 0) return;
    const batchSize = await this.maxObjectsInSet();

    for (let i = 0; i < emailIds.length; i += batchSize) {
      const response = await this.request([
        [
          'Email/set',
          {
            accountId: targetAccountId,
            destroy: emailIds.slice(i, i + batchSize),
          },
          '0',
        ],
      ]);

      const setResponse = response.methodResponses[0];
      if (setResponse[0] !== 'Email/set') {
        throw new Error('Invalid email destroy response');
      }

      throwIfEmailsRejected(setResponse[1], 'notDestroyed');
    }
  }

  /**
   * Builds the URL that downloads one blob.
   *
   * Args:
   *   blobId: Blob to download.
   *   accountId: Account the blob belongs to.
   *   name: File name the server reports back.
   *   type: MIME type the server sets on the response.
   *
   * Returns:
   *   The download URL with every template variable substituted.
   */
  async getBlobDownloadUrl(
    blobId: string,
    accountId: string,
    name?: string,
    type?: string
  ): Promise<string> {
    const session = await this.getSession();
    const downloadUrl =
      session.downloadUrl || `${this.baseUrl}/jmap/download/{accountId}/{blobId}/{name}`;
    const variables: Record<string, string> = {
      accountId,
      blobId,
      name: name || 'attachment',
      type: type || 'application/octet-stream',
    };

    // Stalwart may hand the template back percent-encoded (%7BaccountId%7D etc.),
    // and RFC 8620 (section 6.2) leaves the encoding of the values to the client.
    // One pass over the template: a substituted value that looks like a variable
    // (a file named report-{type}.pdf) must never be substituted again.
    const url = downloadUrl.replace(
      /\{(\w+)\}|%7B(\w+)%7D/gi,
      (match, plain: string, encoded: string) => {
        const variable = plain ?? encoded;
        if (!Object.prototype.hasOwnProperty.call(variables, variable)) {
          return match;
        }
        return encodeURIComponent(variables[variable]);
      }
    );
    this.resolveTrustedUrl(url, 'downloadUrl');
    return url;
  }

  /**
   * Downloads a blob through the session download endpoint.
   *
   * Args:
   *   blobId: Blob to download.
   *   accountId: Account the blob belongs to.
   *   options: File name and MIME type the server reports back.
   *
   * Returns:
   *   The server response, whose body is the blob content.
   */
  async downloadBlob(
    blobId: string,
    accountId: string,
    options?: { name?: string; type?: string }
  ): Promise<Response> {
    const url = await this.getBlobDownloadUrl(blobId, accountId, options?.name, options?.type);
    const response = await this.fetchWithTrustedRedirects(url, 'downloadUrl', {
      headers: { Authorization: this.authHeader },
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(describeHttpFailure('Blob download failed', response)), {
        status: response.status,
      });
    }
    return response;
  }

  async uploadBlob(blob: Buffer, accountId?: string, contentType?: string): Promise<string> {
    const targetAccountId = accountId || this.accountId;
    const session = await this.getSession();
    const rawUploadUrl = session.uploadUrl || `${this.baseUrl}/jmap/upload/{accountId}/`;
    const encodedAccountId = encodeURIComponent(targetAccountId);
    // Stalwart may return URL-encoded placeholders (%7BaccountId%7D), so one
    // pass replaces both spellings without altering the account id's encoding.
    const resolvedUploadUrl = rawUploadUrl.replace(
      /\{accountId\}|%7BaccountId%7D/gi,
      encodedAccountId
    );

    logger.debug('[JMAPClient] uploadBlob:', {
      rawUploadUrl,
      resolvedUploadUrl,
      accountId: targetAccountId,
      contentType,
      size: blob.length,
    });

    const headers: Record<string, string> = {
      Authorization: this.authHeader,
    };

    if (contentType) {
      headers['Content-Type'] = contentType;
    } else {
      headers['Content-Type'] = 'application/octet-stream';
    }

    const response = await this.fetchWithTrustedRedirects(
      resolvedUploadUrl,
      'uploadUrl',
      {
        method: 'POST',
        headers,
        body: new Uint8Array(blob),
        signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      logger.error('[JMAPClient] uploadBlob failed:', {
        status: response.status,
        statusText: response.statusText,
        url: resolvedUploadUrl,
        errorText,
      });
      throw Object.assign(
        new Error(`${describeHttpFailure('Blob upload failed', response)} - ${errorText}`),
        { status: response.status }
      );
    }

    const uploadData = await response.json();
    if (!uploadData || !uploadData.blobId) {
      throw new Error('Invalid blob upload response');
    }

    return uploadData.blobId;
  }

  /**
   * Resolves the submission identity for a sender address.
   *
   * Args:
   *   targetAccountId: Account whose identities are queried.
   *   fromEmail: Sender address to match; the first identity when omitted.
   *
   * Returns:
   *   Id of the matching Identity object.
   *
   * Raises:
   *   Error: The account has no identity or none matches the sender address.
   */
  private async resolveIdentityId(targetAccountId: string, fromEmail?: string): Promise<string> {
    const identities = await this.getIdentities(targetAccountId);
    if (identities.length === 0) {
      throw new Error('No identity found for account');
    }
    const matchingIdentity = fromEmail
      ? identities.find((identity) => identity.email.toLowerCase() === fromEmail.toLowerCase())
      : undefined;
    if (fromEmail && !matchingIdentity) {
      throw new Error(`No identity found for sender address ${fromEmail}`);
    }
    return matchingIdentity?.id ?? identities[0].id;
  }

  /**
   * Destroys a created draft after its submission was explicitly rejected.
   *
   * Args:
   *   emailId: Email that was created for the rejected submission.
   *   accountId: Account that stores the email.
   */
  private async discardRejectedDraft(emailId: string, accountId: string): Promise<void> {
    try {
      await this.destroyEmails([emailId], accountId);
    } catch (error) {
      logger.error('[JMAPClient] Failed to destroy a rejected draft', {
        emailId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Submits an email that already exists in the account.
   *
   * Args:
   *   emailId: Id of the email to submit.
   *   accountId: Account that owns the email; defaults to the client account.
   *   identityId: Explicit submission identity. When omitted, the identity
   *     matching `options.fromEmail` is used.
   *   options: Submission options. `fromEmail` selects the identity;
   *     `sentMailboxId` moves the email once the server accepts it, and
   *     `onSentFolderMoveFailed` reports when that move could not be repaired.
   *     JMAP applies the update only on success, so a rejected submission
   *     leaves the email where it was created.
   *
   * Returns:
   *   Id of the created EmailSubmission.
   *
   * Raises:
   *   SendUnknownError: The request may have reached the server, but its result
   *     was not received.
   *   Error: The server explicitly rejected the submission.
   */
  async sendEmail(
    emailId: string,
    accountId?: string,
    identityId?: string,
    options?: {
      fromEmail?: string;
      sentMailboxId?: string;
      onSentFolderMoveFailed?: () => void;
    }
  ): Promise<string> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SUBMISSION_CAPABILITY, targetAccountId);

    const actualIdentityId =
      identityId ?? (await this.resolveIdentityId(targetAccountId, options?.fromEmail));

    const submission: Record<string, any> = {
      emailId,
      identityId: actualIdentityId,
      envelope: null,
    };

    const setArguments: Record<string, any> = {
      accountId: targetAccountId,
      create: {
        submission1: submission,
      },
    };

    if (options?.sentMailboxId) {
      setArguments.onSuccessUpdateEmail = {
        '#submission1': {
          mailboxIds: { [options.sentMailboxId]: true },
          keywords: { $seen: true },
        },
      };
    }

    let response: JMAPResponse;
    try {
      response = await this.requestWithUsing(
        [['EmailSubmission/set', setArguments, '0']],
        ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission']
      );
    } catch (error) {
      // A rejected credential proves the submission was never accepted, and the
      // OAuth retry wrapper has to see it instead of an unknown outcome.
      if (isHttpCredentialRejection(error)) {
        throw error;
      }
      // The request may have been accepted before the connection broke.
      throw new SendUnknownError('Email submission result is unknown', { cause: error });
    }

    const submissionResponse = response.methodResponses[0];
    if (!submissionResponse) {
      throw new SendUnknownError('Email submission response contained no method response');
    }
    if (submissionResponse[0] === 'error') {
      const errorData = submissionResponse[1] as { type?: string; description?: string };
      throw buildSubmissionError(
        errorData,
        null,
        `Email submission rejected: ${errorData.type || 'unknown'}: ${errorData.description || 'no description'}`,
      );
    }
    if (submissionResponse[0] !== 'EmailSubmission/set') {
      throw new SendUnknownError('Invalid email submission response');
    }

    const data = submissionResponse[1] as {
      created?: Record<string, { id: string }>;
      notCreated?: Record<string, unknown>;
      notUpdated?: Record<string, unknown>;
    };
    if (!data.created || Object.keys(data.created).length === 0) {
      if (data.notCreated && Object.keys(data.notCreated).length > 0) {
        const failure = Object.values(data.notCreated)[0];
        throw buildSubmissionError(
          failure,
          null,
          `Email submission rejected: ${JSON.stringify(data.notCreated)}`,
        );
      }
      // A successful response without `created` is malformed, but the server
      // may already have queued the submission. Never invite a blind retry.
      throw new SendUnknownError('Email submission response did not report a created submission');
    }

    const created = Object.values(data.created)[0];
    if (!created?.id) {
      throw new SendUnknownError('Email submission response did not include a submission id');
    }

    if (options?.sentMailboxId) {
      const responses = response.methodResponses;
      const submissionIndex = responses.indexOf(submissionResponse);
      const inlineUpdateFailure =
        data.notUpdated && Object.keys(data.notUpdated).length > 0
          ? formatJmapError(data.notUpdated[emailId] ?? Object.values(data.notUpdated)[0])
          : undefined;
      const updateFailure =
        inlineUpdateFailure ??
        findSubmissionEmailUpdateFailure(responses.slice(submissionIndex + 1), emailId);
      if (updateFailure) {
        await this.recoverFailedSentUpdate(
          emailId,
          targetAccountId,
          options.sentMailboxId,
          updateFailure,
          options.onSentFolderMoveFailed
        );
      }
    }

    return created.id;
  }

  /**
   * Creates an email draft and submits it in one JMAP request.
   *
   * The submission references the created email with a creation id, so the
   * server either sends the message and applies the Sent updates or rejects the
   * submission; a rejected submission is answered with the created draft
   * destroyed again so no orphan remains.
   *
   * Args:
   *   params: Account, sender address, optional Sent mailbox and email body.
   *
   * Returns:
   *   Id of the email created by the first method call.
   *
   * Raises:
   *   SendUnknownError: The connection dropped or the response did not report
   *     whether the submission happened.
   *   Error: The server rejected the email creation or the submission.
   */
  async createAndSendEmail(params: {
    accountId?: string;
    identityId?: string;
    fromEmail?: string;
    sentMailboxId?: string;
    email: Record<string, any>;
    holdUntil?: string;
    holdForSeconds?: number;
    onSubmissionCreated?: (submissionId: string) => void;
    onSentFolderMoveFailed?: () => void;
  }): Promise<string> {
    const targetAccountId = params.accountId || this.accountId;
    await this.requireCapability(JMAP_SUBMISSION_CAPABILITY, targetAccountId);
    const identityId =
      params.identityId ?? (await this.resolveIdentityId(targetAccountId, params.fromEmail));

    const holdParameters = await this.buildHoldParameters(params, targetAccountId);
    const envelope = holdParameters
      ? {
          mailFrom: {
            email: await this.resolveEnvelopeFrom(params, targetAccountId, identityId),
            parameters: holdParameters,
          },
          rcptTo: dedupeRecipients(params.email),
        }
      : null;

    const setArguments: Record<string, any> = {
      accountId: targetAccountId,
      create: {
        submission1: {
          emailId: '#message1',
          identityId,
          envelope,
        },
      },
    };
    if (params.sentMailboxId) {
      setArguments.onSuccessUpdateEmail = {
        '#submission1': {
          mailboxIds: { [params.sentMailboxId]: true },
          keywords: { $seen: true },
        },
      };
    }

    let response: JMAPResponse;
    try {
      response = await this.requestWithUsing(
        [
          [
            'Email/set',
            {
              accountId: targetAccountId,
              create: { message1: params.email },
            },
            '0',
          ],
          ['EmailSubmission/set', setArguments, '1'],
        ],
        ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission']
      );
    } catch (error) {
      if (isHttpCredentialRejection(error)) {
        throw error;
      }
      // A transport failure carries no structured rejection code; its text
      // must never turn it into a confirmed FUTURERELEASE rejection.
      throw new SendUnknownError('Email submission result is unknown', { cause: error });
    }

    const responses = response.methodResponses || [];
    const emailResponse = responses.find(([, , callId]) => callId === '0') ?? responses[0];
    if (!emailResponse) {
      throw new SendUnknownError('Email create response contained no method response');
    }
    if (emailResponse[0] === 'error') {
      throw new Error(`Email create rejected: ${formatJmapError(emailResponse[1])}`);
    }
    if (emailResponse[0] !== 'Email/set') {
      throw new Error('Invalid email create response');
    }

    const emailData = emailResponse[1] as {
      created?: Record<string, { id: string }>;
      notCreated?: Record<string, unknown>;
    };
    if (emailData.notCreated && Object.keys(emailData.notCreated).length > 0) {
      const failure = emailData.notCreated.message1 ?? Object.values(emailData.notCreated)[0];
      throw new Error(`Email/set notCreated: ${formatJmapError(failure)}`);
    }
    const emailId =
      emailData.created?.message1?.id ??
      Object.values(emailData.created ?? {})[0]?.id;
    if (!emailId) {
      throw new Error('Email/set notCreated: response did not report a created email');
    }

    const submissionResponse =
      responses.find(([, , callId]) => callId === '1') ??
      responses.find(
        ([method]) => method === 'EmailSubmission/set' || method === 'error'
      );
    if (!submissionResponse) {
      throw new SendUnknownError('Email submission response contained no method response');
    }
    if (submissionResponse[0] === 'error') {
      const errorData = submissionResponse[1] as { type?: string; description?: string };
      const rejection = buildSubmissionError(
        errorData,
        holdParameters,
        `Email submission rejected: ${errorData.type || 'unknown'}: ${errorData.description || 'no description'}`,
      );
      if (!(rejection instanceof SendUnknownError)) {
        await this.discardRejectedDraft(emailId, targetAccountId);
      }
      throw rejection;
    }
    if (submissionResponse[0] !== 'EmailSubmission/set') {
      throw new SendUnknownError('Invalid email submission response');
    }

    const submissionData = submissionResponse[1] as {
      created?: Record<string, { id: string }>;
      notCreated?: Record<string, unknown>;
      notUpdated?: Record<string, unknown>;
    };
    if (submissionData.notCreated && Object.keys(submissionData.notCreated).length > 0) {
      const failure =
        submissionData.notCreated.submission1 ?? Object.values(submissionData.notCreated)[0];
      const rejection = buildSubmissionError(
        failure,
        holdParameters,
        `EmailSubmission/set notCreated: ${formatJmapError(failure)}`,
      );
      if (!(rejection instanceof SendUnknownError)) {
        await this.discardRejectedDraft(emailId, targetAccountId);
      }
      throw rejection;
    }
    if (!submissionData.created || Object.keys(submissionData.created).length === 0) {
      throw new SendUnknownError('Email submission response did not report a created submission');
    }
    const created = Object.values(submissionData.created)[0];
    if (!created?.id) {
      throw new SendUnknownError('Email submission response did not include a submission id');
    }
    params.onSubmissionCreated?.(created.id);

    if (params.sentMailboxId) {
      const submissionIndex = responses.indexOf(submissionResponse);
      const inlineUpdateFailure =
        submissionData.notUpdated && Object.keys(submissionData.notUpdated).length > 0
          ? formatJmapError(
              submissionData.notUpdated[emailId] ?? Object.values(submissionData.notUpdated)[0]
            )
          : undefined;
      const updateFailure =
        inlineUpdateFailure ??
        findSubmissionEmailUpdateFailure(responses.slice(submissionIndex + 1), emailId);
      if (updateFailure) {
        await this.recoverFailedSentUpdate(
          emailId,
          targetAccountId,
          params.sentMailboxId,
          updateFailure,
          params.onSentFolderMoveFailed
        );
      }
    }

    return emailId;
  }

  /**
   * Retries the Sent copy update of an email the server already submitted.
   *
   * A permanently failed move clears the draft flag so the delivered message
   * is never mistaken for an unsent draft.
   *
   * Args:
   *   emailId: Email the server accepted for delivery.
   *   accountId: Account owning the email.
   *   sentMailboxId: Sent mailbox the submission should have moved it to.
   *   updateFailure: Server failure of the implicit Email/set update.
   *   onSentFolderMoveFailed: Invoked when the retried move also fails.
   */
  private async recoverFailedSentUpdate(
    emailId: string,
    accountId: string,
    sentMailboxId: string,
    updateFailure: string,
    onSentFolderMoveFailed?: () => void
  ): Promise<void> {
    logger.warn(
      '[JMAPClient] Email was submitted but updating the Sent copy failed; retrying only the move',
      { emailId, error: updateFailure }
    );
    try {
      await this.setEmailFlags(emailId, {
        accountId,
        mailboxIds: { [sentMailboxId]: true },
        keywords: { $seen: true },
      });
    } catch (retryError) {
      logger.error(
        '[JMAPClient] Email was submitted but the Sent copy update retry failed',
        {
          emailId,
          error: retryError instanceof Error ? retryError.message : String(retryError),
        }
      );
      onSentFolderMoveFailed?.();
      try {
        await this.setEmailFlags(emailId, {
          accountId,
          'keywords/$draft': null,
          'keywords/$seen': true,
        });
      } catch (clearError) {
        logger.error(
          '[JMAPClient] Email was submitted but clearing the draft flag also failed',
          {
            emailId,
            error: clearError instanceof Error ? clearError.message : String(clearError),
          }
        );
      }
    }
  }

  // ── VacationResponse (RFC 8621 section 7) ─────────────────────────────────

  private readonly VACATION_USING = [JMAP_CORE_CAPABILITY, JMAP_VACATION_RESPONSE_CAPABILITY];

  /**
   * Reads the account's VacationResponse singleton.
   *
   * Args:
   *   accountId: Account whose auto-reply state is read.
   *
   * Returns:
   *   The normalized singleton, or a disabled one when the list is empty.
   */
  async getVacationResponse(accountId?: string): Promise<VacationResponse> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_VACATION_RESPONSE_CAPABILITY, targetAccountId);
    const response = await this.requestWithUsing(
      [['VacationResponse/get', { accountId: targetAccountId, ids: null }, '0']],
      this.VACATION_USING
    );
    const res = response.methodResponses[0];
    if (res[0] === 'error') {
      const errorData = res[1] as { type?: string; description?: string };
      throw new Error(
        `VacationResponse/get error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`
      );
    }
    if (res[0] !== 'VacationResponse/get') {
      throw new Error('Invalid VacationResponse/get response');
    }
    const data = res[1] as { state?: string; list?: Array<Partial<VacationResponse>> };
    const list = data.list || [];
    const item = list.find((entry) => entry.id === 'singleton') ?? list[0];
    return {
      id: typeof item?.id === 'string' && item.id ? item.id : 'singleton',
      ...(typeof data.state === 'string' ? { state: data.state } : {}),
      isEnabled: item?.isEnabled === true,
      fromDate: typeof item?.fromDate === 'string' ? item.fromDate : null,
      toDate: typeof item?.toDate === 'string' ? item.toDate : null,
      subject: typeof item?.subject === 'string' ? item.subject : null,
      textBody: typeof item?.textBody === 'string' ? item.textBody : null,
      htmlBody: typeof item?.htmlBody === 'string' ? item.htmlBody : null,
    };
  }

  /**
   * Updates the account's VacationResponse singleton.
   *
   * Args:
   *   accountId: Account whose auto-reply state is written.
   *   updates: Properties to change; omitted properties stay untouched.
   *   options: Optional conditional write guard from VacationResponse/get.
   *
   * Raises:
   *   SieveStateMismatchError: The server rejected the update because the
   *     VacationResponse state changed.
   *   Error: The server rejected the update.
   */
  async setVacationResponse(
    accountId: string | undefined,
    updates: VacationResponseUpdate,
    options: { ifInState?: string } = {}
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_VACATION_RESPONSE_CAPABILITY, targetAccountId);
    const patch: Record<string, unknown> = {};
    for (const key of [
      'isEnabled',
      'fromDate',
      'toDate',
      'subject',
      'textBody',
      'htmlBody',
    ] as const) {
      if (updates[key] !== undefined) {
        patch[key] = updates[key];
      }
    }
    if (Object.keys(patch).length === 0) {
      return;
    }
    const requestBody: Record<string, unknown> = {
      accountId: targetAccountId,
      update: { singleton: patch },
      ...(options.ifInState ? { ifInState: options.ifInState } : {}),
    };
    const response = await this.requestWithUsing(
      [['VacationResponse/set', requestBody, '0']],
      this.VACATION_USING
    );
    const res = response.methodResponses[0];
    if (res[0] === 'error') {
      const errorData = res[1] as { type?: string; description?: string };
      const message = `VacationResponse/set error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`;
      if (errorData.type === 'stateMismatch') {
        throw new SieveStateMismatchError(message);
      }
      throw new Error(message);
    }
    if (res[0] !== 'VacationResponse/set') {
      throw new Error('Invalid VacationResponse/set response');
    }
    const data = res[1] as { notUpdated?: Record<string, unknown> };
    if (data.notUpdated && Object.keys(data.notUpdated).length > 0) {
      const [id] = Object.keys(data.notUpdated);
      const updateError = data.notUpdated[id] as { type?: string } | undefined;
      const message = `VacationResponse/set update failed: ${JSON.stringify(data.notUpdated[id])}`;
      if (updateError?.type === 'stateMismatch') {
        throw new SieveStateMismatchError(message);
      }
      throw new Error(message);
    }
  }

  /**
   * Builds the FUTURERELEASE mail-from parameters for a held submission.
   *
   * RFC 8621 section 7 passes SMTP submission parameters on the envelope
   * sender, and RFC 4865 carries the hold time as HOLDUNTIL or HOLDFOR. The
   * account capabilities are checked here so an unsupported hold never creates
   * an Email or a submission that the server would reject or deliver early.
   *
   * Args:
   *   params: Hold time requested for the submission.
   *   accountId: Account owning the submission.
   *
   * Returns:
   *   Mail-from parameters, or null when the submission is immediate.
   *
   * Raises:
   *   DelayedSendError: The account cannot hold the submission for that delay.
   */
  private async buildHoldParameters(
    params: { holdUntil?: string; holdForSeconds?: number },
    accountId: string,
  ): Promise<Record<string, string> | null> {
    let delaySeconds: number | null = null;
    if (params.holdUntil) {
      const untilMs = Date.parse(params.holdUntil);
      if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
        throw new DelayedSendError(
          'delay-exceeds-maximum',
          'Delayed send time must be in the future',
        );
      }
      delaySeconds = Math.ceil((untilMs - Date.now()) / 1000);
    } else if (params.holdForSeconds !== undefined) {
      delaySeconds = Math.ceil(params.holdForSeconds);
    }
    if (delaySeconds === null) {
      return null;
    }

    const capabilities = await this.getCapabilities(accountId);
    const check = checkDelayedSubmission(capabilities, delaySeconds);
    if (!check.supported) {
      const code = check.reason ?? 'capability-missing';
      throw new DelayedSendError(
        code,
        code === 'delay-exceeds-maximum'
          ? `Delayed send exceeds the account limit of ${check.maxDelayedSend} seconds`
          : 'The account does not support delayed sending',
        check.maxDelayedSend,
      );
    }

    return params.holdUntil
      ? { HOLDUNTIL: new Date(params.holdUntil).toISOString().replace(/\.\d{3}Z$/, 'Z') }
      : { HOLDFOR: String(Math.max(1, Math.ceil(params.holdForSeconds ?? 0))) };
  }

  /**
   * Resolves the envelope sender address for a held submission.
   *
   * An omitted envelope makes the server derive mailFrom from the Identity,
   * which drops the HOLDUNTIL/HOLDFOR parameter, so a held submission must
   * name its sender explicitly.
   *
   * Args:
   *   params: Send request carrying an explicit or derivable sender address.
   *   accountId: Account owning the submission.
   *   identityId: Identity used to submit the message.
   *
   * Returns:
   *   Address to place on the SMTP MAIL FROM command.
   */
  private async resolveEnvelopeFrom(
    params: { fromEmail?: string; email: Record<string, any> },
    accountId: string,
    identityId: string,
  ): Promise<string> {
    const explicit = params.fromEmail ?? params.email?.from?.[0]?.email;
    if (explicit) {
      return explicit;
    }
    const identities = await this.getIdentities(accountId);
    return identities.find((identity) => identity.id === identityId)?.email ?? identities[0]?.email ?? '';
  }

  /**
   * Reads the delayed submissions the server still holds for an account.
   *
   * The query intentionally does not filter by undoStatus: servers may index
   * held submissions under another status, so filtering by pending returns
   * nothing. Pending submissions are selected after EmailSubmission/get instead.
   *
   * Args:
   *   accountId: Account whose submissions are listed.
   *
   * Returns:
   *   Pending delayed submissions with their message subject and recipients.
   */
  async getScheduledSubmissions(accountId?: string): Promise<ScheduledSubmission[]> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SUBMISSION_CAPABILITY, targetAccountId);
    const using = [
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:mail',
      'urn:ietf:params:jmap:submission',
    ];

    const queryIds: string[] = [];
    const pageSize = 100;
    for (let page = 0; page < MAX_SCHEDULED_SUBMISSION_PAGES; page += 1) {
      const position = page * pageSize;
      const queryResponse = await this.requestWithUsing(
        [
          [
            'EmailSubmission/query',
            {
              accountId: targetAccountId,
              position,
              limit: pageSize,
              sort: [{ property: 'sentAt', isAscending: false }],
            },
            '0',
          ],
        ],
        using,
      );
      const queryResult = queryResponse.methodResponses[0];
      if (!queryResult) {
        throw new Error('Invalid EmailSubmission/query response');
      }
      throwIfMethodError(queryResponse);
      if (queryResult[0] !== 'EmailSubmission/query') {
        throw new Error('Invalid EmailSubmission/query response');
      }
      const data = queryResult[1] as { ids?: string[]; cannotCalculateChanges?: boolean };
      const ids = Array.isArray(data.ids) ? data.ids : [];
      queryIds.push(...ids);
      if (ids.length < pageSize) {
        break;
      }
    }
    if (queryIds.length === 0) {
      return [];
    }

    const maxObjectsInGet = await this.maxObjectsInGet();
    const submissions: Array<{
      id: string;
      emailId: string;
      identityId?: string;
      sendAt: string;
      undoStatus: string;
    }> = [];
    for (let i = 0; i < queryIds.length; i += maxObjectsInGet) {
      const batchIds = queryIds.slice(i, i + maxObjectsInGet);
      const getResponse = await this.requestWithUsing(
        [
          [
            'EmailSubmission/get',
            {
              accountId: targetAccountId,
              ids: batchIds,
              properties: ['id', 'emailId', 'identityId', 'sendAt', 'undoStatus'],
            },
            '0',
          ],
        ],
        using,
      );
      throwIfMethodError(getResponse);
      const getResult = getResponse.methodResponses[0];
      if (!getResult || getResult[0] !== 'EmailSubmission/get') {
        throw new Error('Invalid EmailSubmission/get response');
      }
      const list = (getResult[1] as { list?: typeof submissions }).list ?? [];
      submissions.push(...list);
    }

    const pending = submissions.filter((submission) => submission.undoStatus === 'pending');
    if (pending.length === 0) {
      return [];
    }

    const emailIds = [...new Set(pending.map((submission) => submission.emailId))];
    const emails = await this.getEmails(emailIds, {
      accountId: targetAccountId,
      properties: ['id', 'subject', 'to', 'cc', 'bcc', 'from'],
    });
    const emailById = new Map(emails.map((email) => [email.id, email]));

    return pending
      .map((submission): ScheduledSubmission => {
        const email = emailById.get(submission.emailId);
        return {
          id: submission.id,
          emailId: submission.emailId,
          ...(submission.identityId ? { identityId: submission.identityId } : {}),
          sendAt: submission.sendAt,
          undoStatus: 'pending',
          ...(email?.subject !== undefined ? { subject: email.subject } : {}),
          ...(email?.to ? { to: email.to.map(({ email: address, name }) => ({ email: address, ...(name ? { name } : {}) })) } : {}),
        };
      })
      .sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt));
  }

  /**
   * Reads one EmailSubmission of an account.
   *
   * Args:
   *   submissionId: Id of the submission.
   *   accountId: Account owning the submission.
   *
   * Returns:
   *   The submission, or null when it no longer exists.
   */
  async getEmailSubmission(
    submissionId: string,
    accountId?: string,
  ): Promise<{
    id: string;
    emailId: string;
    identityId?: string;
    sendAt: string;
    undoStatus: 'pending' | 'final' | 'canceled';
  } | null> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SUBMISSION_CAPABILITY, targetAccountId);
    const response = await this.requestWithUsing(
      [
        [
          'EmailSubmission/get',
          {
            accountId: targetAccountId,
            ids: [submissionId],
            properties: ['id', 'emailId', 'identityId', 'sendAt', 'undoStatus'],
          },
          '0',
        ],
      ],
      ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
    );
    throwIfMethodError(response);
    const result = response.methodResponses[0];
    if (!result || result[0] !== 'EmailSubmission/get') {
      throw new Error('Invalid EmailSubmission/get response');
    }
    const list = (result[1] as { list?: Array<{
      id: string;
      emailId: string;
      identityId?: string;
      sendAt: string;
      undoStatus: 'pending' | 'final' | 'canceled';
    }> }).list ?? [];
    return list[0] ?? null;
  }

  /**
   * Cancels a pending EmailSubmission, removing it from the server queue.
   *
   * When `moveToMailboxId` is given, the message move rides on the same
   * EmailSubmission/set call through `onSuccessUpdateEmail`. If that move
   * fails after cancellation, retry only the mailbox update.
   *
   * Args:
   *   submissionId: Id of the submission to cancel.
   *   accountId: Account owning the submission.
   *   options: Optional message id and destination mailbox for the implicit
   *     Email/set update tied to the cancellation.
   *
   * Raises:
   *   Error: The server refused cancellation, for example because the message
   *     has already left the queue.
   *   ScheduledSendRecoveryError: Cancellation succeeded but the implicit
   *     mailbox update failed, with the result of the recovery attempt.
   */
  async cancelEmailSubmission(
    submissionId: string,
    accountId?: string,
    options?: { emailId: string; moveToMailboxId: string }
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SUBMISSION_CAPABILITY, targetAccountId);
    const setArguments: Record<string, any> = {
      accountId: targetAccountId,
      update: { [submissionId]: { undoStatus: 'canceled' } },
    };
    const mailboxIds = options && { [options.moveToMailboxId]: true };
    if (mailboxIds) {
      setArguments.onSuccessUpdateEmail = { [submissionId]: { mailboxIds, keywords: { $draft: true } } };
    }
    const response = await this.requestWithUsing(
      [['EmailSubmission/set', setArguments, '0']],
      ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
    );
    const [result, ...laterResponses] = response.methodResponses;
    if (result?.[0] === 'error') {
      throwIfMethodError({ ...response, methodResponses: [result] });
    }
    if (!result || result[0] !== 'EmailSubmission/set') {
      throw new Error('Invalid EmailSubmission/set response');
    }
    const data = result[1] as {
      updated?: Record<string, unknown>;
      notUpdated?: Record<string, unknown>;
    };
    if (data.notUpdated && Object.keys(data.notUpdated).length > 0) {
      const failure = data.notUpdated[submissionId] ?? Object.values(data.notUpdated)[0];
      const error = new Error(`Email submission could not be canceled: ${formatJmapError(failure)}`);
      if (failure && typeof failure === 'object' && (failure as { type?: string }).type === 'cannotUnsend') {
        error.name = 'CannotUnsendError';
      }
      throw error;
    }
    if (options && mailboxIds) {
      if (!data.updated || !Object.hasOwn(data.updated, submissionId)) {
        throw new Error('EmailSubmission/set did not confirm cancellation');
      }
      const emailSetResponse = laterResponses.find(([method]) => method === 'Email/set');
      const updateFailure = findSubmissionEmailUpdateFailure(
        laterResponses,
        options.emailId
      );
      if (emailSetResponse && !updateFailure) return;

      const moveError = new Error(updateFailure ?? 'Missing implicit Email/set response');
      try {
        await this.setEmailFlags(options.emailId, {
          accountId: targetAccountId,
          mailboxIds,
          'keywords/$draft': true,
        });
      } catch (recoveryError) {
        throw new ScheduledSendRecoveryError(false, {
          cause: new AggregateError([moveError, recoveryError]),
        });
      }
      throw new ScheduledSendRecoveryError(true, { cause: moveError });
    }
  }

  // ── Sieve (RFC 9661) ──────────────────────────────────────────────────────

  private readonly SIEVE_USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:sieve'];

  async getSieveScripts(accountId?: string): Promise<
    Array<{
      id: string;
      name: string | null;
      blobId: string;
      isActive: boolean;
    }>
  > {
    const { scripts } = await this.getSieveScriptsWithState(accountId);
    return scripts;
  }

  async getSieveScriptsWithState(accountId?: string): Promise<{
    scripts: Array<{ id: string; name: string | null; blobId: string; isActive: boolean }>;
    state?: string;
  }> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SIEVE_CAPABILITY, targetAccountId);
    const response = await this.requestWithUsing(
      [['SieveScript/get', { accountId: targetAccountId, ids: null }, '0']],
      this.SIEVE_USING
    );
    const res = response.methodResponses[0];
    if (res[0] === 'error') {
      throw new Error(`SieveScript/get error: ${(res[1] as any).description || 'unknown'}`);
    }
    const data = res[1] as {
      state?: string;
      list: Array<{ id: string; name: string | null; blobId: string; isActive: boolean }>;
    };
    return { scripts: data.list || [], state: data.state };
  }

  async getSieveScriptContent(blobId: string, accountId?: string): Promise<string> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SIEVE_CAPABILITY, targetAccountId);
    const res = await this.downloadBlob(blobId, targetAccountId, {
      name: 'script.sieve',
      type: 'application/sieve',
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(
        new Error(describeHttpFailure('Failed to download Sieve script blob', res)),
        { status: res.status }
      );
    }
    return res.text();
  }

  async setSieveScript(params: {
    accountId?: string;
    existingId?: string;
    name: string | null;
    content: string;
    activate?: boolean;
    ifInState?: string;
  }): Promise<{ id: string; blobId: string }> {
    const targetAccountId = params.accountId || this.accountId;
    await this.requireCapability(JMAP_SIEVE_CAPABILITY, targetAccountId);

    // RFC 9661: blobId is mandatory — upload content as blob first
    const blobId = await this.uploadBlob(
      Buffer.from(params.content, 'utf-8'),
      targetAccountId,
      'application/sieve'
    );

    const scriptProps = { name: params.name, blobId };
    const tempKey = 'script0';

    const requestBody: Record<string, any> = { accountId: targetAccountId };
    if (params.ifInState) {
      requestBody.ifInState = params.ifInState;
    }

    if (params.existingId) {
      requestBody.update = { [params.existingId]: scriptProps };
      if (params.activate === true) {
        requestBody.onSuccessActivateScript = params.existingId;
      } else if (params.activate === false) {
        // Explicitly deactivate: null deactivates whichever script is currently active
        requestBody.onSuccessActivateScript = null;
      }
    } else {
      requestBody.create = { [tempKey]: scriptProps };
      if (params.activate === true) {
        requestBody.onSuccessActivateScript = `#${tempKey}`;
      } else if (params.activate === false) {
        requestBody.onSuccessActivateScript = null;
      }
    }

    const response = await this.requestWithUsing(
      [['SieveScript/set', requestBody, '0']],
      this.SIEVE_USING
    );
    const res = response.methodResponses[0];
    if (res[0] === 'error') {
      const errorData = res[1] as { type?: string; description?: string };
      const message = `SieveScript/set error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`;
      if (errorData.type === 'stateMismatch') {
        throw new SieveStateMismatchError(message);
      }
      throw new Error(message);
    }
    const data = res[1] as {
      created?: Record<string, { id: string; blobId: string }>;
      updated?: Record<string, null>;
      notCreated?: Record<string, any>;
      notUpdated?: Record<string, any>;
    };

    if (params.existingId) {
      if (data.notUpdated?.[params.existingId]) {
        throw new Error(
          `SieveScript/set update failed: ${JSON.stringify(data.notUpdated[params.existingId])}`
        );
      }
      return { id: params.existingId, blobId };
    }

    const created = data.created?.[tempKey];
    if (!created) {
      const err = data.notCreated?.[tempKey];
      throw new Error(`SieveScript/set create failed: ${err ? JSON.stringify(err) : 'unknown'}`);
    }
    return { id: created.id, blobId };
  }

  /**
   * Activates an existing Sieve script without changing its content.
   *
   * RFC 9661 allows `onSuccessActivateScript` to name an existing script id
   * directly, which is the only way to reactivate a read-only system script.
   *
   * Args:
   *   id: Identifier of the script to activate.
   *   accountId: Account owning the script.
   *   options: Optional state guard for the SieveScript/set request.
   *
   * Raises:
   *   SieveStateMismatchError: The script state changed before the request.
   *   Error: The server rejected the activation.
   */
  async activateSieveScript(
    id: string,
    accountId?: string,
    options: { ifInState?: string } = {}
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SIEVE_CAPABILITY, targetAccountId);

    const requestBody: Record<string, unknown> = {
      accountId: targetAccountId,
      onSuccessActivateScript: id,
    };
    if (options.ifInState) {
      requestBody.ifInState = options.ifInState;
    }

    const response = await this.requestWithUsing(
      [['SieveScript/set', requestBody, '0']],
      this.SIEVE_USING
    );
    const res = response.methodResponses[0];
    if (res[0] === 'error') {
      const errorData = res[1] as { type?: string; description?: string };
      const message = `SieveScript/set error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`;
      if (errorData.type === 'stateMismatch') {
        throw new SieveStateMismatchError(message);
      }
      throw new Error(message);
    }
    if (res[0] !== 'SieveScript/set') {
      throw new Error('Invalid SieveScript/set response');
    }
  }

  async deleteSieveScript(
    id: string,
    accountId?: string,
    options: { state?: string; isActive?: boolean } = {}
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SIEVE_CAPABILITY, targetAccountId);

    // RFC 9661: an active script must be deactivated before it can be destroyed,
    // but deactivating when the target is inactive would silently disable the
    // user's current active script. `ifInState` guards every step against
    // another session changing the active script between the operations.
    let state = options.state;
    let targetIsActive = options.isActive === true;

    if (state === undefined) {
      const listed = await this.getSieveScriptsWithState(targetAccountId);
      state = listed.state;
      if (options.isActive === undefined) {
        targetIsActive = listed.scripts.find((script) => script.id === id)?.isActive === true;
      }
    }

    let ifInState = state;

    if (targetIsActive) {
      const deactivateResponse = await this.requestWithUsing(
        [
          [
            'SieveScript/set',
            {
              accountId: targetAccountId,
              ...(state ? { ifInState: state } : {}),
              onSuccessDeactivateScript: true,
            },
            '0',
          ],
        ],
        this.SIEVE_USING
      );
      const deactivateResult = deactivateResponse.methodResponses[0];
      if (deactivateResult[0] === 'error') {
        const errorData = deactivateResult[1] as { type?: string; description?: string };
        const message = `SieveScript/set deactivate error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`;
        if (errorData.type === 'stateMismatch') {
          throw new SieveStateMismatchError(message);
        }
        throw new Error(message);
      }
      if (deactivateResult[0] !== 'SieveScript/set') {
        throw new Error('Invalid SieveScript/set deactivate response');
      }
      const deactivated = deactivateResult[1] as { newState?: string };
      ifInState = typeof deactivated.newState === 'string' ? deactivated.newState : undefined;
    }

    // Step 2: destroy
    const response = await this.requestWithUsing(
      [
        [
          'SieveScript/set',
          {
            accountId: targetAccountId,
            destroy: [id],
            ...(ifInState ? { ifInState } : {}),
          },
          '0',
        ],
      ],
      this.SIEVE_USING
    );
    const res = response.methodResponses[0];
    if (res[0] === 'error') {
      const errorData = res[1] as { type?: string; description?: string };
      const message = `SieveScript/set destroy error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`;
      if (errorData.type === 'stateMismatch') {
        throw new SieveStateMismatchError(message);
      }
      throw new Error(message);
    }
    const data = res[1] as { notDestroyed?: Record<string, any> };
    if (data.notDestroyed?.[id]) {
      throw new Error(`SieveScript destroy failed: ${JSON.stringify(data.notDestroyed[id])}`);
    }
  }

  async validateSieveScript(
    content: string,
    accountId?: string
  ): Promise<{ valid: boolean; error?: string }> {
    const targetAccountId = accountId || this.accountId;
    await this.requireCapability(JMAP_SIEVE_CAPABILITY, targetAccountId);

    // Upload as blob first (validate endpoint requires blobId too)
    const blobId = await this.uploadBlob(
      Buffer.from(content, 'utf-8'),
      targetAccountId,
      'application/sieve'
    );

    const response = await this.requestWithUsing(
      [['SieveScript/validate', { accountId: targetAccountId, blobId }, '0']],
      this.SIEVE_USING
    );
    const res = response.methodResponses[0];

    if (res[0] === 'error') {
      const errData = res[1] as { type?: string; description?: string };
      // A parse error from validate is a validation failure, not a protocol error
      if (errData.type === 'invalidScript' || errData.type === 'invalidArguments') {
        return { valid: false, error: errData.description || 'Invalid script' };
      }
      throw new Error(`SieveScript/validate error: ${errData.description || 'unknown'}`);
    }

    if (res[0] !== 'SieveScript/validate') {
      throw new Error('Invalid SieveScript/validate response');
    }

    const data = res[1] as {
      accountId?: string;
      error?: { type?: string; description?: string } | null;
    };
    if (data?.error) {
      return { valid: false, error: data.error.description || 'Invalid script' };
    }

    return { valid: true };
  }
}
