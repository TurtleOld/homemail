import * as dns from 'node:dns';
import { promisify } from 'node:util';
import { logger } from '@/lib/logger';
import { resolveActualAccountId } from '@/lib/jmap-account-id';
import type { JMAPFilter } from '@/lib/filter-to-jmap';
import { SendUnknownError } from '../mail-provider';

const lookup = promisify(dns.lookup);
const resolve4 = promisify(dns.resolve4);

const DEFAULT_MAX_OBJECTS_IN_GET = 200;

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

// Module-level DNS resolution cache (TTL: 60 seconds)
const dnsCache = new Map<string, { ip: string; expiresAt: number }>();
const DNS_CACHE_TTL_MS = 60_000;

// An upstream that stops answering must not hold a worker, an SSE poller or a
// draft lock for the lifetime of the process.
const JMAP_REQUEST_TIMEOUT_MS = 30_000;

interface JMAPSession {
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  eventSourceUrl?: string;
  accounts: Record<string, JMAPAccount>;
  primaryAccounts?: {
    mail?: string;
    'urn:ietf:params:jmap:mail'?: string;
  };
  capabilities: {
    'urn:ietf:params:jmap:mail'?: {
      maxMailboxesPerEmail?: number;
      maxMailboxDepth?: number;
    };
    'urn:ietf:params:jmap:core'?: {
      maxObjectsInGet?: number;
      maxObjectsInSet?: number;
    };
  };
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
  throw new Error(
    `JMAP email set error: server rejected the ${action} of ${failedIds.length} message(s) (e.g. ${firstId}: ${JSON.stringify(rejected[firstId])})`
  );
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

  private isDockerInternalIp(ip: string): boolean {
    return (
      ip.startsWith('172.') ||
      ip.startsWith('10.') ||
      ip.startsWith('192.168.') ||
      ip.startsWith('169.254.')
    );
  }

  private isLoopbackIp(ip: string): boolean {
    return ip === '127.0.0.1' || ip === '::1';
  }

  private isAllowedHostIp(ip: string): boolean {
    const allowedNetworks = process.env.ALLOWED_DOCKER_NETWORKS
      ? process.env.ALLOWED_DOCKER_NETWORKS.split(',').map((n) => n.trim())
      : [];

    if (allowedNetworks.length === 0) {
      return false;
    }

    for (const network of allowedNetworks) {
      if (network.includes('/')) {
        const [networkIp, prefix] = network.split('/');
        const prefixLength = Number.parseInt(prefix, 10);
        const networkNum = this.ipToNumber(networkIp);
        const mask = (0xffffffff << (32 - prefixLength)) >>> 0;
        const ipNum = this.ipToNumber(ip);

        if ((networkNum & mask) === (ipNum & mask)) {
          return true;
        }
      } else if (ip.startsWith(network)) {
        return true;
      }
    }

    return false;
  }

  private ipToNumber(ip: string): number {
    const parts = ip.split('.').map(Number);
    return parts[0] * 256 ** 3 + parts[1] * 256 ** 2 + parts[2] * 256 + parts[3];
  }

  private async resolveHostnameToIp(hostname: string): Promise<string | null> {
    try {
      const ips = await resolve4(hostname);
      for (const ip of ips) {
        if (this.isDockerInternalIp(ip) || this.isAllowedHostIp(ip)) return ip;
      }
    } catch {
      // resolve4 failed, try lookup
    }

    try {
      const addresses = await lookup(hostname, { family: 4, all: true });
      for (const addr of addresses) {
        if (this.isDockerInternalIp(addr.address) || this.isAllowedHostIp(addr.address))
          return addr.address;
      }
    } catch (lookupError) {
      logger.debug(`[JMAPClient] DNS lookup failed for ${hostname}:`, lookupError);
    }

    logger.debug(`[JMAPClient] Failed to resolve ${hostname} to internal IP`);
    return null;
  }

  private async resolveUrlToIp(url: string): Promise<string> {
    try {
      const urlObj = new URL(url);
      const hostname = urlObj.hostname;

      if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        /^\d+\.\d+\.\d+\.\d+$/.test(hostname)
      ) {
        if (
          /^\d+\.\d+\.\d+\.\d+$/.test(hostname) &&
          !this.isDockerInternalIp(hostname) &&
          !this.isAllowedHostIp(hostname) &&
          !this.isLoopbackIp(hostname)
        ) {
          throw new Error(
            `URL contains external IP address ${hostname}. This will not work for Docker container communication. Please use container hostname, internal IP, or add IP to ALLOWED_DOCKER_NETWORKS.`
          );
        }
        return url;
      }

      const isContainerName =
        !hostname.includes('.') ||
        hostname === 'stalwart' ||
        hostname === 'homemail-stalwart' ||
        hostname.startsWith('homemail-');

      // Keyed by hostname, never by URL: one server serves every blob, mailbox
      // and script, and a per-URL key would keep one entry per downloaded file
      // for the life of the process.
      const cached = dnsCache.get(hostname);
      const cacheHit = cached !== undefined && cached.expiresAt > Date.now();
      const ip = cacheHit ? cached.ip : await this.resolveHostnameToIp(hostname);

      if (ip && (this.isDockerInternalIp(ip) || this.isAllowedHostIp(ip))) {
        // The TTL counts from the DNS query, not from the last hit: a hit must
        // not push expiry forward, or a container that changed address keeps
        // answering with the old one for as long as traffic keeps coming.
        if (!cacheHit) {
          dnsCache.set(hostname, { ip, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
        }
        urlObj.hostname = ip;
        return urlObj.toString();
      }

      if (isContainerName) {
        logger.error(
          `[JMAPClient] ✗ CRITICAL: Container name ${hostname} resolved to external IP or failed`
        );
        logger.error(`[JMAPClient] ✗ This means Docker DNS is not working - fetch will also fail`);
        logger.error(`[JMAPClient] ✗ Solutions:`);
        throw new Error(
          `Container name ${hostname} cannot be resolved to internal IP. Check Docker network configuration.`
        );
      }

      throw new Error(
        `Failed to resolve ${hostname} to Docker internal or allowed host IP. DNS is resolving to external IP (${ip || 'unknown'}), which indicates Docker DNS is not working or IP is not in ALLOWED_DOCKER_NETWORKS. Please use container name (e.g., 'stalwart' or 'homemail-stalwart') in STALWART_BASE_URL instead of domain name, or add IP to ALLOWED_DOCKER_NETWORKS.`
      );
    } catch (error) {
      logger.error(`[JMAPClient] Error resolving URL ${url}:`, error);
      throw error;
    }
  }

  private normalizeSessionUrls(session: JMAPSession): JMAPSession {
    const baseUrlObj = new URL(this.baseUrl);
    const baseHostname = baseUrlObj.hostname;

    const rewrite = (raw?: string): string | undefined => {
      if (!raw) return raw;
      try {
        const u = new URL(raw);
        const urlHostname = u.hostname;
        const baseProtocol = baseUrlObj.protocol;

        if (u.protocol !== baseProtocol) {
          u.protocol = baseProtocol;
        }

        if (urlHostname === 'localhost' || urlHostname === '127.0.0.1') {
          u.hostname = baseHostname;
          u.port = baseUrlObj.port || u.port;
        } else if (urlHostname.includes('.') && urlHostname !== baseHostname) {
          u.hostname = baseHostname;
          u.port = baseUrlObj.port || u.port;
        }

        return u.toString().replace(/\/$/, '');
      } catch {
        return raw;
      }
    };

    return {
      ...session,
      apiUrl: rewrite(session.apiUrl) || session.apiUrl,
      downloadUrl: rewrite(session.downloadUrl) || session.downloadUrl,
      uploadUrl: rewrite(session.uploadUrl) || session.uploadUrl,
      eventSourceUrl: rewrite(session.eventSourceUrl),
    };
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

    const resolvedDirectUrl = await this.resolveUrlToIp(directSessionUrl);

    try {
      const directRes = await fetch(resolvedDirectUrl, {
        headers: {
          Accept: 'application/json',
          Authorization: this.authHeader,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
      });

      if (directRes.ok) {
        const directSession = this.normalizeSessionUrls((await directRes.json()) as JMAPSession);
        if (directSession.accounts && Object.keys(directSession.accounts).length > 0) {
          sessionCache.set(cacheKey, {
            session: directSession,
            expiresAt: Date.now() + SESSION_CACHE_TTL,
            authHeader: this.authHeader,
          });
          return directSession;
        }
      }

      const directErrorText = await directRes.text().catch(() => '');
      logger.warn(
        `[JMAPClient] Direct session endpoint failed: ${directRes.status} ${directRes.statusText}, response: ${directErrorText.substring(0, 200)}`
      );
    } catch (error) {
      logger.error(
        `[JMAPClient] Connection error to ${resolvedDirectUrl} (original: ${directSessionUrl}):`,
        error
      );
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

    const discoveryUrl = `${this.baseUrl}/.well-known/jmap`;
    logger.debug(`[JMAPClient] Attempting discovery at: ${discoveryUrl}`);

    const resolvedDiscoveryUrl = await this.resolveUrlToIp(discoveryUrl);

    try {
      const discoveryRes = await fetch(resolvedDiscoveryUrl, {
        headers: {
          Accept: 'application/json',
          Authorization: this.authHeader,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
      });

      if (!discoveryRes.ok) {
        const errorText = await discoveryRes.text().catch(() => '');
        logger.error(
          `[JMAPClient] Discovery failed: ${discoveryRes.status} ${discoveryRes.statusText}, response: ${errorText.substring(0, 200)}`
        );
        throw new Error(`JMAP discovery failed: ${discoveryRes.status} ${discoveryRes.statusText}`);
      }

      // RFC 8620 (section 2.2): the well-known endpoint answers with the
      // Session object itself, so no second request is made for it.
      let session: JMAPSession;
      try {
        session = this.normalizeSessionUrls((await discoveryRes.json()) as JMAPSession);
      } catch (e) {
        logger.error('[JMAPClient] Discovery response is not a JMAP session:', e);
        throw new Error('JMAP discovery returned an unreadable session');
      }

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
              `DNS resolution failed for ${this.baseUrl}. Hostname ${new URL(this.baseUrl).hostname} could not be resolved. Please check network configuration and ensure containers are in the same Docker network.`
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

    const resolvedApiUrl = await this.resolveUrlToIp(apiUrl);
    const response = await fetch(resolvedApiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.authHeader,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(describeHttpFailure('JMAP request failed', response));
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

    const resolvedApiUrl = await this.resolveUrlToIp(apiUrl);
    const response = await fetch(resolvedApiUrl, {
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
        url: resolvedApiUrl,
        methodCalls: methodCalls.map((m) => m[0]),
        errorBody: errorText,
      });
      throw new Error(describeHttpFailure('JMAP request failed', response));
    }

    const jsonResponse = await response.json();

    return jsonResponse;
  }

  async getMailboxes(accountId?: string): Promise<JMAPMailbox[]> {
    const { mailboxes } = await this.getMailboxesWithState(accountId);
    return mailboxes;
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
    maxChanges = 500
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
    const response = await this.request(
      [['Email/changes', { accountId: targetAccountId, sinceState, maxChanges }, '0']],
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
        // email in the update object.
        update[existing.id] = { name: identity.name };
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
   * Reads how many ids one `Email/get` call may carry.
   *
   * RFC 8620 (section 5.1) lets the server reject a get that names more objects
   * than the session limit allows, so batching and combined requests keep under
   * the advertised bound.
   *
   * Returns:
   *   The session limit, or the default when the session does not publish one.
   */
  private async maxObjectsInGet(): Promise<number> {
    try {
      const session = await this.getSession();
      const configured = session?.capabilities?.['urn:ietf:params:jmap:core']?.maxObjectsInGet;
      if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
        return Math.floor(configured);
      }
    } catch {}
    return DEFAULT_MAX_OBJECTS_IN_GET;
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

  async bulkSetEmails(
    updates: Record<string, Record<string, unknown>>,
    accountId?: string
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    const response = await this.request([
      [
        'Email/set',
        {
          accountId: targetAccountId,
          update: updates,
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

  async destroyEmails(emailIds: string[], accountId?: string): Promise<void> {
    const targetAccountId = accountId || this.accountId;
    const response = await this.request([
      [
        'Email/set',
        {
          accountId: targetAccountId,
          destroy: emailIds,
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
    return downloadUrl.replace(
      /\{(\w+)\}|%7B(\w+)%7D/gi,
      (match, plain: string, encoded: string) => {
        const variable = plain ?? encoded;
        if (!Object.prototype.hasOwnProperty.call(variables, variable)) {
          return match;
        }
        return encodeURIComponent(variables[variable]);
      }
    );
  }

  /**
   * Downloads a blob through the session download endpoint.
   *
   * The URL goes through the same address resolution as every other request:
   * the session may name the server by a container name this process cannot
   * reach directly.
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
    const resolvedUrl = await this.resolveUrlToIp(url);
    return fetch(resolvedUrl, {
      headers: { Authorization: this.authHeader },
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });
  }

  async uploadBlob(blob: Buffer, accountId?: string, contentType?: string): Promise<string> {
    const targetAccountId = accountId || this.accountId;
    const session = await this.getSession();
    const rawUploadUrl = session.uploadUrl || `${this.baseUrl}/jmap/upload/{accountId}/`;
    // Stalwart may return URL-encoded placeholders (%7BaccountId%7D) — decode before replacing
    const resolvedUploadUrl = rawUploadUrl
      .replace(/%7BaccountId%7D/gi, targetAccountId)
      .replace('{accountId}', targetAccountId);

    logger.debug('[JMAPClient] uploadBlob:', {
      rawUploadUrl,
      resolvedUploadUrl,
      accountId: targetAccountId,
      contentType,
      size: blob.length,
    });

    const resolvedUrl = await this.resolveUrlToIp(resolvedUploadUrl);
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
    };

    if (contentType) {
      headers['Content-Type'] = contentType;
    } else {
      headers['Content-Type'] = 'application/octet-stream';
    }

    const response = await fetch(resolvedUrl, {
      method: 'POST',
      headers,
      body: new Uint8Array(blob),
      signal: AbortSignal.timeout(JMAP_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      logger.error('[JMAPClient] uploadBlob failed:', {
        status: response.status,
        statusText: response.statusText,
        url: resolvedUrl,
        errorText,
      });
      throw new Error(`${describeHttpFailure('Blob upload failed', response)} - ${errorText}`);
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
   *     `sentMailboxId` moves the email once the server accepts it. JMAP
   *     applies that update only on success, so a rejected submission leaves
   *     the email where it was created.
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
    options?: { fromEmail?: string; sentMailboxId?: string }
  ): Promise<string> {
    const targetAccountId = accountId || this.accountId;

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
      // The request may have been accepted before the connection broke.
      throw new SendUnknownError('Email submission result is unknown', { cause: error });
    }

    const submissionResponse = response.methodResponses[0];
    if (!submissionResponse) {
      throw new SendUnknownError('Email submission response contained no method response');
    }
    if (submissionResponse[0] === 'error') {
      const errorData = submissionResponse[1] as { type?: string; description?: string };
      throw new Error(
        `Email submission rejected: ${errorData.type || 'unknown'}: ${errorData.description || 'no description'}`,
      );
    }
    if (submissionResponse[0] !== 'EmailSubmission/set') {
      throw new SendUnknownError('Invalid email submission response');
    }

    const data = submissionResponse[1] as {
      created?: Record<string, { id: string }>;
      notCreated?: Record<string, unknown>;
    };
    if (!data.created || Object.keys(data.created).length === 0) {
      if (data.notCreated && Object.keys(data.notCreated).length > 0) {
        throw new Error(`Email submission rejected: ${JSON.stringify(data.notCreated)}`);
      }
      // A successful response without `created` is malformed, but the server
      // may already have queued the submission. Never invite a blind retry.
      throw new SendUnknownError('Email submission response did not report a created submission');
    }

    const created = Object.values(data.created)[0];
    if (!created?.id) {
      throw new SendUnknownError('Email submission response did not include a submission id');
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
    onSentFolderMoveFailed?: () => void;
  }): Promise<string> {
    const targetAccountId = params.accountId || this.accountId;
    const identityId =
      params.identityId ?? (await this.resolveIdentityId(targetAccountId, params.fromEmail));

    const setArguments: Record<string, any> = {
      accountId: targetAccountId,
      create: {
        submission1: {
          emailId: '#message1',
          identityId,
          envelope: null,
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
      await this.discardRejectedDraft(emailId, targetAccountId);
      const errorData = submissionResponse[1] as { type?: string; description?: string };
      throw new Error(
        `Email submission rejected: ${errorData.type || 'unknown'}: ${errorData.description || 'no description'}`
      );
    }
    if (submissionResponse[0] !== 'EmailSubmission/set') {
      await this.discardRejectedDraft(emailId, targetAccountId);
      throw new SendUnknownError('Invalid email submission response');
    }

    const submissionData = submissionResponse[1] as {
      created?: Record<string, { id: string }>;
      notCreated?: Record<string, unknown>;
      notUpdated?: Record<string, unknown>;
    };
    if (submissionData.notCreated && Object.keys(submissionData.notCreated).length > 0) {
      await this.discardRejectedDraft(emailId, targetAccountId);
      const failure =
        submissionData.notCreated.submission1 ?? Object.values(submissionData.notCreated)[0];
      throw new Error(`EmailSubmission/set notCreated: ${formatJmapError(failure)}`);
    }
    if (!submissionData.created || Object.keys(submissionData.created).length === 0) {
      throw new SendUnknownError('Email submission response did not report a created submission');
    }
    const created = Object.values(submissionData.created)[0];
    if (!created?.id) {
      throw new SendUnknownError('Email submission response did not include a submission id');
    }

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
        logger.warn(
          '[JMAPClient] Email was submitted but updating the Sent copy failed; retrying only the move',
          { emailId, error: updateFailure }
        );
        try {
          await this.setEmailFlags(emailId, {
            accountId: targetAccountId,
            mailboxIds: { [params.sentMailboxId]: true },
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
          params.onSentFolderMoveFailed?.();
          // A permanently failed Sent move must not leave the delivered message
          // looking like an unsent draft.
          try {
            await this.setEmailFlags(emailId, {
              accountId: targetAccountId,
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
    }

    return emailId;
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
    const res = await this.downloadBlob(blobId, targetAccountId, {
      name: 'script.sieve',
      type: 'application/sieve',
    });
    if (!res.ok) {
      throw new Error(describeHttpFailure('Failed to download Sieve script blob', res));
    }
    return res.text();
  }

  async setSieveScript(params: {
    accountId?: string;
    existingId?: string;
    name: string | null;
    content: string;
    activate?: boolean;
  }): Promise<{ id: string; blobId: string }> {
    const targetAccountId = params.accountId || this.accountId;

    // RFC 9661: blobId is mandatory — upload content as blob first
    const blobId = await this.uploadBlob(
      Buffer.from(params.content, 'utf-8'),
      targetAccountId,
      'application/sieve'
    );

    const scriptProps = { name: params.name, blobId };
    const tempKey = 'script0';

    const requestBody: Record<string, any> = { accountId: targetAccountId };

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
      throw new Error(`SieveScript/set error: ${(res[1] as any).description || 'unknown'}`);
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

  async deleteSieveScript(
    id: string,
    accountId?: string,
    options: { state?: string } = {}
  ): Promise<void> {
    const targetAccountId = accountId || this.accountId;

    // RFC 9661: an active script must be deactivated before it can be destroyed,
    // but deactivating when the target is inactive would silently disable the
    // user's current active script. `ifInState` guards every step against
    // another session changing the active script between the operations.
    let state = options.state;
    let targetIsActive = state !== undefined;

    if (state === undefined) {
      const listed = await this.getSieveScriptsWithState(targetAccountId);
      state = listed.state;
      targetIsActive = listed.scripts.find((script) => script.id === id)?.isActive === true;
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
        throw new Error(
          `SieveScript/set deactivate error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`
        );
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
      throw new Error(
        `SieveScript/set destroy error (${errorData.type || 'unknown'}): ${errorData.description || 'unknown'}`
      );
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
