/**
 * Negotiation of JMAP session and account capabilities.
 *
 * Optional extensions and server limits are read from the Session object
 * (RFC 8620, section 2) and from the selected account's accountCapabilities
 * instead of being assumed by the client.
 */

export const JMAP_CORE_CAPABILITY = 'urn:ietf:params:jmap:core';
export const JMAP_MAIL_CAPABILITY = 'urn:ietf:params:jmap:mail';
export const JMAP_SUBMISSION_CAPABILITY = 'urn:ietf:params:jmap:submission';
export const JMAP_SIEVE_CAPABILITY = 'urn:ietf:params:jmap:sieve';
export const JMAP_VACATION_RESPONSE_CAPABILITY = 'urn:ietf:params:jmap:vacationresponse';
export const JMAP_QUOTA_CAPABILITY = 'urn:ietf:params:jmap:quota';

export const FALLBACK_MAX_OBJECTS_IN_GET = 200;
export const FALLBACK_MAX_OBJECTS_IN_SET = 200;

export interface JmapCoreLimits {
  maxObjectsInGet: number;
  maxObjectsInSet: number;
  maxSizeUpload?: number;
  maxConcurrentUpload?: number;
  maxSizeRequest?: number;
  maxConcurrentRequests?: number;
  maxCallsInRequest?: number;
  [key: string]: unknown;
}

export interface JmapSubmissionCapabilities {
  /** Whether the account grants the submission capability at all. */
  supported: boolean;
  /** Maximum delayed send in seconds; zero means delayed sending is unavailable. */
  maxDelayedSend: number;
  /** Submission extensions keyed by EHLO name, upper-cased. */
  submissionExtensions: Record<string, string[]>;
  /** Whether FUTURERELEASE is advertised by the selected account. */
  futureRelease: boolean;
}

export interface NegotiatedJmapCapabilities {
  accountId: string;
  core: JmapCoreLimits;
  sessionCapabilities: Record<string, unknown>;
  accountCapabilities: Record<string, unknown>;
  mail: boolean;
  submission: JmapSubmissionCapabilities;
  sieve: boolean;
  vacationResponse: boolean;
  quota: boolean;
  hasSessionCapability(capability: string): boolean;
  hasAccountCapability(capability: string): boolean;
}

export interface DelayedSubmissionCheck {
  supported: boolean;
  maxDelayedSend: number;
  reason?: 'capability-missing' | 'future-release-unsupported' | 'delay-exceeds-maximum';
}

/** Raised when an operation needs a capability the server or account does not advertise. */
export class UnsupportedCapabilityError extends Error {
  readonly capability: string;

  constructor(capability: string, message?: string) {
    super(message ?? `JMAP capability is not supported: ${capability}`);
    this.name = 'UnsupportedCapabilityError';
    this.capability = capability;
  }
}

function isEnabled(capabilityValue: unknown): boolean {
  return capabilityValue !== undefined && capabilityValue !== null && capabilityValue !== false;
}

function positiveIntegerOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function resolveSelectedAccountId(
  session: {
    primaryAccounts?: Record<string, string | undefined>;
    accounts?: Record<string, unknown>;
  } | null | undefined,
  accountId?: string
): string {
  const accounts = session?.accounts ?? {};
  if (accountId && Object.prototype.hasOwnProperty.call(accounts, accountId)) {
    return accountId;
  }
  const primary = session?.primaryAccounts;
  const primaryId =
    primary?.[JMAP_MAIL_CAPABILITY] ||
    primary?.mail ||
    primary?.[JMAP_SIEVE_CAPABILITY] ||
    primary?.[JMAP_SUBMISSION_CAPABILITY];
  if (primaryId && Object.prototype.hasOwnProperty.call(accounts, primaryId)) {
    return primaryId;
  }
  if (primaryId) return primaryId;
  const firstAccount = Object.keys(accounts)[0];
  return firstAccount ?? accountId ?? '';
}

function readSubmissionExtensions(value: unknown): Record<string, string[]> {
  const extensions: Record<string, string[]> = {};
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim()) {
        extensions[entry.trim().toUpperCase()] = [];
      }
    }
    return extensions;
  }
  if (value && typeof value === 'object') {
    for (const [name, args] of Object.entries(value as Record<string, unknown>)) {
      if (!name.trim()) continue;
      extensions[name.trim().toUpperCase()] = Array.isArray(args)
        ? args.filter((arg): arg is string => typeof arg === 'string')
        : [];
    }
  }
  return extensions;
}

/**
 * Resolves the effective capabilities of a JMAP session and one account.
 *
 * Args:
 *   session: Session object returned by the server.
 *   accountId: Account to select; defaults to the primary mail account.
 *
 * Returns:
 *   Session limits, extension availability and submission restrictions of the
 *   selected account.
 */
export function resolveJmapCapabilities(
  session: unknown,
  accountId?: string
): NegotiatedJmapCapabilities {
  const sessionRecord = (session ?? {}) as {
    capabilities?: Record<string, unknown>;
    coreLimits?: Record<string, unknown>;
    accounts?: Record<string, { accountCapabilities?: Record<string, unknown> }>;
    primaryAccounts?: Record<string, string | undefined>;
  };
  const sessionCapabilities = sessionRecord.capabilities ?? {};
  const selectedAccountId = resolveSelectedAccountId(sessionRecord, accountId);
  const accountCapabilities =
    sessionRecord.accounts?.[selectedAccountId]?.accountCapabilities ?? {};

  const hasSessionCapability = (capability: string): boolean =>
    isEnabled(sessionCapabilities[capability]);
  const hasAccountCapability = (capability: string): boolean =>
    isEnabled(accountCapabilities[capability]);

  const coreSource = (sessionCapabilities[JMAP_CORE_CAPABILITY] ??
    sessionRecord.coreLimits ??
    {}) as Record<string, unknown>;
  const coreLimitsSource = sessionRecord.coreLimits ?? {};
  const getLimit = (name: string, fallback: number): number =>
    positiveIntegerOr(
      coreSource[name] ?? coreLimitsSource[name],
      fallback
    );
  const core: JmapCoreLimits = {
    ...coreSource,
    maxObjectsInGet: getLimit('maxObjectsInGet', FALLBACK_MAX_OBJECTS_IN_GET),
    maxObjectsInSet: getLimit('maxObjectsInSet', FALLBACK_MAX_OBJECTS_IN_SET),
  };

  const hasExtension = (capability: string): boolean =>
    hasSessionCapability(capability) && hasAccountCapability(capability);

  const submissionCapability = accountCapabilities[JMAP_SUBMISSION_CAPABILITY] as
    | { maxDelayedSend?: unknown; submissionExtensions?: unknown }
    | undefined;
  const submissionSupported =
    hasSessionCapability(JMAP_SUBMISSION_CAPABILITY) &&
    hasAccountCapability(JMAP_SUBMISSION_CAPABILITY);
  const submissionExtensions = readSubmissionExtensions(submissionCapability?.submissionExtensions);
  const rawMaxDelayedSend = submissionCapability?.maxDelayedSend;
  const maxDelayedSend =
    typeof rawMaxDelayedSend === 'number' && Number.isFinite(rawMaxDelayedSend) && rawMaxDelayedSend > 0
      ? Math.floor(rawMaxDelayedSend)
      : 0;

  return {
    accountId: selectedAccountId,
    core,
    sessionCapabilities,
    accountCapabilities,
    mail: hasExtension(JMAP_MAIL_CAPABILITY),
    submission: {
      supported: submissionSupported,
      maxDelayedSend,
      submissionExtensions,
      futureRelease:
        submissionSupported &&
        Object.prototype.hasOwnProperty.call(submissionExtensions, 'FUTURERELEASE'),
    },
    sieve: hasExtension(JMAP_SIEVE_CAPABILITY),
    vacationResponse: hasExtension(JMAP_VACATION_RESPONSE_CAPABILITY),
    quota: hasExtension(JMAP_QUOTA_CAPABILITY),
    hasSessionCapability,
    hasAccountCapability,
  };
}

/**
 * Checks whether a delayed submission fits the account's submission capabilities.
 *
 * RFC 8621 (section 1.3.2) reports FUTURERELEASE in submissionExtensions and
 * the longest supported delay in maxDelayedSend, where zero disables delayed
 * sending.
 *
 * Args:
 *   capabilities: Negotiated capabilities of the selected account.
 *   delaySeconds: Requested delay in seconds.
 *
 * Returns:
 *   Whether delayed submission is supported for that delay and why not.
 */
export function checkDelayedSubmission(
  capabilities: NegotiatedJmapCapabilities,
  delaySeconds: number
): DelayedSubmissionCheck {
  const submission = capabilities.submission;
  const maxDelayedSend = submission.maxDelayedSend;
  if (!submission.supported) {
    return { supported: false, maxDelayedSend, reason: 'capability-missing' };
  }
  if (!submission.futureRelease) {
    return { supported: false, maxDelayedSend, reason: 'future-release-unsupported' };
  }
  if (maxDelayedSend <= 0) {
    return { supported: false, maxDelayedSend, reason: 'delay-exceeds-maximum' };
  }
  if (!Number.isFinite(delaySeconds) || delaySeconds < 0 || delaySeconds > maxDelayedSend) {
    return { supported: false, maxDelayedSend, reason: 'delay-exceeds-maximum' };
  }
  return { supported: true, maxDelayedSend };
}
