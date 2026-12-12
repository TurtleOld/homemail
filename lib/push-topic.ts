/**
 * Derivation of the push topic shared by ntfy, Firebase and the mobile poll proxy.
 *
 * The topic must stay stable per account and acceptable to ntfy, whose topics
 * are limited to 64 characters from `[-_A-Za-z0-9]`. Firebase accepts a wider
 * name, so ntfy's alphabet and length are the governing constraint.
 */
import { createHash } from 'node:crypto';

/** Placeholder replaced with the account token inside a topic pattern. */
const ACCOUNT_PLACEHOLDER = '{accountId}';

const DEFAULT_TOPIC_PATTERN = `homemail-user-${ACCOUNT_PLACEHOLDER}`;

/** ntfy rejects topics longer than this or outside its alphabet. */
const TOPIC_MAX_LENGTH = 64;
const TOPIC_ALPHABET = /^[-_A-Za-z0-9]+$/;
const TOPIC_PATTERN_AFFIX = /^[-_A-Za-z0-9]*$/;

/** Prefix marking a hashed token, so a digest can never look like a plain id. */
const HASHED_TOKEN_PREFIX = 'h-';

/** 160 bits: enough to keep two accounts from ever sharing a topic by accident. */
const HASH_LENGTH = 40;

/**
 * Tells whether a pattern can carry exactly one account id.
 *
 * Args:
 *   pattern: Pattern with the account placeholder.
 *
 * Returns:
 *   True when the pattern holds the placeholder once and has valid affixes.
 */
function hasSingleAccountPlaceholder(pattern: string): boolean {
  const parts = pattern.split(ACCOUNT_PLACEHOLDER);

  return parts.length === 2 && parts.every((part) => TOPIC_PATTERN_AFFIX.test(part));
}

/**
 * Builds the account part of a hashed push topic.
 *
 * Account ids are email addresses, which ntfy refuses in a topic name, and the
 * readable sanitizers collapse distinct accounts such as `a-b@c.test` and
 * `a@b-c.test` onto one name. A digest keeps every account on its own topic.
 *
 * Args:
 *   accountId: Account the topic identifies.
 *
 * Returns:
 *   A prefixed lowercase hexadecimal token derived from the account id.
 */
function hashedAccountToken(accountId: string): string {
  const digest = createHash('sha256')
    .update(accountId.trim().toLowerCase())
    .digest('hex')
    .slice(0, HASH_LENGTH);

  return `${HASHED_TOKEN_PREFIX}${digest}`;
}

/**
 * Returns a pattern that can carry one account id, or the default pattern.
 *
 * A pattern without the placeholder (or with several) would put two accounts on
 * the same topic, letting one account poll the feed of another, so it is not
 * used at all.
 *
 * Args:
 *   pattern: Pattern to validate.
 *
 * Returns:
 *   The pattern, or the default one when it is unusable.
 */
function usablePattern(pattern: string): string {
  return hasSingleAccountPlaceholder(pattern) ? pattern : DEFAULT_TOPIC_PATTERN;
}

/**
 * Reads the topic pattern configured for this deployment.
 *
 * Returns:
 *   The configured pattern, or the default one when none is set.
 */
export function getPushTopicPattern(): string {
  return process.env.NTFY_TOPIC_PATTERN?.trim() || DEFAULT_TOPIC_PATTERN;
}

/**
 * Derives the single topic an account publishes to, polls and routes pushes on.
 *
 * A JMAP account id that is already a safe alphabet token is used verbatim, with
 * its exact case: the Android client (`TurtleOld/mobilemail`) builds and parses
 * these topics itself, so `homemail-user-acc-1` must keep working. Every other
 * id, such as an email address, is replaced by a deterministic digest instead,
 * because ntfy rejects the characters of an address and a readable sanitizer
 * would map distinct accounts onto one topic.
 *
 * Args:
 *   accountId: Account the topic belongs to.
 *   pattern: Pattern with the account placeholder; defaults to the deployment one.
 *
 * Returns:
 *   A topic name both ntfy and Firebase accept.
 */
export function derivePushTopic(accountId: string, pattern = getPushTopicPattern()): string {
  const topicPattern = usablePattern(pattern);
  const trimmedAccountId = accountId.trim();

  if (TOPIC_ALPHABET.test(trimmedAccountId)) {
    const verbatimTopic = topicPattern.replace(ACCOUNT_PLACEHOLDER, trimmedAccountId);
    if (verbatimTopic.length <= TOPIC_MAX_LENGTH) {
      return verbatimTopic;
    }
  }

  const hashedTopic = topicPattern.replace(ACCOUNT_PLACEHOLDER, hashedAccountToken(trimmedAccountId));
  if (hashedTopic.length <= TOPIC_MAX_LENGTH) {
    return hashedTopic;
  }

  // A long configured prefix can push even the digest past the limit.
  return `homemail-${hashedAccountToken(trimmedAccountId)}`;
}
