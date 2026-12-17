import type { AutoSortRule, MessageListItem, MessageDetail, FilterGroup, FilterCondition } from './types';
import type { MailProvider } from '@/providers/mail-provider';
import { findArchiveFolder } from './archive-folder';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import { labelKeywordFromTagValue } from './label-keywords';
import { clearLabelSuppression } from './label-migration';
import {
  hasTagsCondition,
  labelKeyword,
  loadLabels,
  removeInactiveLabelKeywords,
  resolveLabelFilterGroup,
  resolveLabelKeywordValue,
  withLabelMutationLock,
} from './label-store';

function isValidFilterGroup(group: FilterGroup | undefined | null): group is FilterGroup {
  if (!group) return false;
  const hasConditions = Array.isArray(group.conditions) && group.conditions.length > 0;
  const hasGroups = Array.isArray(group.groups) && group.groups.length > 0;
  return hasConditions || hasGroups;
}

const DETAIL_CONDITION_FIELDS = new Set(['body', 'cc', 'bcc']);

function needsMessageDetail(group: FilterGroup): boolean {
  if (group.conditions?.some((c) => DETAIL_CONDITION_FIELDS.has(c.field))) {
    return true;
  }
  if (group.groups) {
    return group.groups.some((g) => needsMessageDetail(g));
  }
  return false;
}

export async function checkMessageMatchesRule(
  message: MessageListItem | MessageDetail,
  rule: AutoSortRule,
  provider: MailProvider,
  accountId: string,
  folderId: string
): Promise<boolean> {
  if (!rule.enabled) {
    return false;
  }

  if (!isValidFilterGroup(rule.conditions)) {
    console.error('[apply-auto-sort-rules] Rule has invalid conditions:', rule.name);
    return false;
  }

  let conditions = rule.conditions;
  if (hasTagsCondition(conditions)) {
    try {
      conditions = resolveLabelFilterGroup(conditions, await loadLabels(accountId));
    } catch (error) {
      console.error('[apply-auto-sort-rules] Failed to load label metadata:', error);
    }
  }

  let messageToCheck: MessageListItem | MessageDetail = message;

  if (!('body' in message) && needsMessageDetail(rule.conditions)) {
    let fullMessage: MessageDetail | null = null;
    const maxRetries = 3;

    for (let attempt = 0; attempt < maxRetries && !fullMessage; attempt++) {
      try {
        const delay = 200 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));

        fullMessage = await provider.getMessage(accountId, message.id);
        if (fullMessage) {
          const listSize = 'size' in message ? message.size : undefined;
          messageToCheck =
            fullMessage.size === undefined && listSize !== undefined
              ? { ...fullMessage, size: listSize }
              : fullMessage;
        }
      } catch (error) {
        if (error instanceof OAuthReauthorizationRequiredError) {
          throw error;
        }
        console.error('[apply-auto-sort-rules] Error loading full message (attempt ' + (attempt + 1) + '):', error);
        if (error instanceof Error && error.message.includes('Too Many Requests')) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    }
  }

  return checkMessageMatchesFilterGroup(messageToCheck, conditions, provider, accountId, folderId);
}

async function checkMessageMatchesFilterGroup(
  message: MessageListItem | MessageDetail,
  group: FilterGroup,
  provider: MailProvider,
  accountId: string,
  folderId: string
): Promise<boolean> {
  if (!isValidFilterGroup(group)) {
    return false;
  }

  const conditionResults = await Promise.all(
    group.conditions.map((condition) => checkMessageMatchesCondition(message, condition))
  );

  let result: boolean;
  if (group.logic === 'AND') {
    result = conditionResults.every((r) => r);
  } else {
    result = conditionResults.some((r) => r);
  }

  if (group.groups) {
    const groupResults = await Promise.all(
      group.groups.map((subGroup) =>
        checkMessageMatchesFilterGroup(message, subGroup, provider, accountId, folderId)
      )
    );
    if (group.logic === 'AND') {
      result = result && groupResults.every((r) => r);
    } else {
      result = result || groupResults.some((r) => r);
    }
  }

  return result;
}

async function checkMessageMatchesCondition(
  message: MessageListItem | MessageDetail,
  condition: FilterCondition
): Promise<boolean> {
  const { field, operator, value } = condition;

  switch (field) {
    case 'from': {
      const fromEmail = message.from.email;
      const fromName = message.from.name || '';
      return checkStringMatch(fromEmail, operator, value as string) ||
        checkStringMatch(fromName, operator, value as string);
    }
    case 'to':
      if ('to' in message) {
        return message.to.some((t) =>
          checkStringMatch(t.email, operator, value as string) ||
          checkStringMatch(t.name || '', operator, value as string)
        );
      }
      return false;
    case 'cc':
    case 'bcc': {
      const addresses = field === 'cc'
        ? ('cc' in message ? message.cc : undefined)
        : ('bcc' in message ? message.bcc : undefined);
      if (!addresses) return false;
      return addresses.some(
        (recipient) =>
          checkStringMatch(recipient.email, operator, value as string) ||
          checkStringMatch(recipient.name || '', operator, value as string)
      );
    }
    case 'subject':
      return checkStringMatch(message.subject, operator, value as string);
    case 'body':
      if ('body' in message) {
        let bodyText = message.body.text || '';

        if (!bodyText && message.body.html) {
          bodyText = message.body.html
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        }

        if (bodyText) {
          return checkStringMatch(bodyText, operator, value as string);
        }
      }
      if ('snippet' in message) {
        return checkStringMatch(message.snippet, operator, value as string);
      }
      return false;
    case 'date': {
      const messageDateObj = message.date instanceof Date ? message.date : new Date(message.date);
      const messageDate = messageDateObj.getTime();
      if (operator === 'gte' || operator === 'gt') {
        const filterDate = typeof value === 'string' ? new Date(value).getTime() : (value as number);
        return operator === 'gte' ? messageDate >= filterDate : messageDate > filterDate;
      } else if (operator === 'lte' || operator === 'lt') {
        const filterDate = typeof value === 'string' ? new Date(value).getTime() : (value as number);
        return operator === 'lte' ? messageDate <= filterDate : messageDate < filterDate;
      }
      return false;
    }
    case 'size':
      if ('size' in message && message.size !== undefined) {
        const messageSize = message.size;
        const filterSize = typeof value === 'number' ? value : parseInt(String(value), 10);
        if (operator === 'equals') {
          return messageSize === filterSize;
        }
        if (operator === 'gt' || operator === 'gte') {
          return operator === 'gte' ? messageSize >= filterSize : messageSize > filterSize;
        } else if (operator === 'lt' || operator === 'lte') {
          return operator === 'lte' ? messageSize <= filterSize : messageSize < filterSize;
        }
      }
      return false;
    case 'status':
      if ('flags' in message) {
        if (operator === 'equals' && value === 'unread') {
          return message.flags.unread;
        } else if (operator === 'equals' && value === 'read') {
          return !message.flags.unread;
        } else if (operator === 'equals' && value === 'starred') {
          return message.flags.starred;
        }
      }
      return false;
    case 'tags': {
      const keywords = message.keywords ?? {};
      const active = new Set(
        Object.entries(keywords)
          .filter(([, enabled]) => enabled === true)
          .map(([keyword]) => keyword.toLowerCase()),
      );
      const values = (Array.isArray(value) ? value : [String(value)])
        .flatMap((entry) => String(entry).split(','))
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => labelKeywordFromTagValue(entry).toLowerCase())
        .filter((keyword) => keyword.startsWith('$label_'));
      if (values.length === 0) {
        return false;
      }
      if (active.size === 0) {
        return operator === 'notIn';
      }
      if (operator === 'notIn') {
        return values.every((keyword) => !active.has(keyword));
      }
      if (operator === 'in' || operator === 'equals' || operator === 'contains') {
        return values.some((keyword) => active.has(keyword));
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * Matches `text` against a wildcard pattern where `*` stands for any run of
 * characters and `?` for exactly one.
 *
 * The loop keeps a single backtrack point, so a pattern made of many `*`
 * cannot drive exponential backtracking the way a translated regexp can.
 * `*` is taken as a wildcard before anything else: a text that itself
 * contains an asterisk must not be matched against the star literally.
 *
 * Args:
 *   text: Text to test, compared case-insensitively.
 *   pattern: Wildcard pattern from the rule condition.
 *
 * Returns:
 *   True when the pattern matches the whole text.
 */
function matchesWildcard(text: string, pattern: string): boolean {
  const lowerText = text.toLowerCase();
  const lowerPattern = pattern.toLowerCase();

  let textIndex = 0;
  let patternIndex = 0;
  let starIndex = -1;
  let starTextIndex = 0;

  while (textIndex < lowerText.length) {
    const patternChar = patternIndex < lowerPattern.length ? lowerPattern[patternIndex] : undefined;

    if (patternChar === '*') {
      starIndex = patternIndex++;
      starTextIndex = textIndex;
    } else if (patternChar !== undefined && (patternChar === '?' || patternChar === lowerText[textIndex])) {
      textIndex++;
      patternIndex++;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      textIndex = ++starTextIndex;
    } else {
      return false;
    }
  }

  while (patternIndex < lowerPattern.length && lowerPattern[patternIndex] === '*') {
    patternIndex++;
  }
  return patternIndex === lowerPattern.length;
}

function checkStringMatch(text: string, operator: string, value: string | string[]): boolean {
  const searchText = Array.isArray(value) ? value.join(' ') : value;
  const lowerText = text.toLowerCase();
  const lowerValue = searchText.toLowerCase();

  switch (operator) {
    case 'equals':
      return lowerText === lowerValue;
    case 'contains':
      return lowerText.includes(lowerValue);
    case 'startsWith':
      return lowerText.startsWith(lowerValue);
    case 'endsWith':
      return lowerText.endsWith(lowerValue);
    case 'matches':
      return matchesWildcard(text, searchText);
    case 'in':
      if (Array.isArray(value)) {
        return value.some((v) => lowerText.includes(v.toLowerCase()));
      }
      return lowerText.includes(lowerValue);
    case 'notIn':
      if (Array.isArray(value)) {
        return !value.some((v) => lowerText.includes(v.toLowerCase()));
      }
      return !lowerText.includes(lowerValue);
    default:
      return false;
  }
}

const SYSTEM_FOLDER_ROLE_IDS = new Set(['inbox', 'sent', 'drafts', 'trash', 'spam', 'archive']);

/**
 * Resolves a folder id that may be the role of a system folder.
 *
 * Rules saved from the UI can carry `inbox`/`trash`/… instead of a mailbox id.
 * Only role-like ids cost a folder lookup, so the common case stays free.
 *
 * Args:
 *   provider: Provider of the account the message belongs to.
 *   accountId: Account whose folders are looked up.
 *   folderId: Folder id or system folder role.
 *
 * Returns:
 *   The real folder id, or the input when nothing matches.
 */
async function resolveFolderId(
  provider: MailProvider,
  accountId: string,
  folderId: string
): Promise<string> {
  if (!SYSTEM_FOLDER_ROLE_IDS.has(folderId)) {
    return folderId;
  }
  const folders = await provider.getFolders(accountId);
  return folders.find((f) => f.role === folderId)?.id ?? folderId;
}

/**
 * Applies every action of a rule to one message, in order.
 *
 * Args:
 *   messageId: Message the rule matched.
 *   rule: Rule whose actions are applied.
 *   provider: Provider of the account the message belongs to.
 *   accountId: Account that owns the message.
 *   sourceFolderId: Folder the message is known to sit in, when the caller
 *     has it, so a move can skip a no-op and patch individual mailbox ids.
 */
export async function applyRuleActions(
  messageId: string,
  rule: AutoSortRule,
  provider: MailProvider,
  accountId: string,
  sourceFolderId?: string
): Promise<{ deferred: boolean }> {
  let deferred = false;
  for (let i = 0; i < rule.actions.length; i++) {
    const action = rule.actions[i];
    try {
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      switch (action.type) {
        case 'moveToFolder':
        case 'move': {
          const folderId = action.folderId ?? action.payload?.folderId;
          if (!folderId) {
            break;
          }
          const targetFolderId = await resolveFolderId(provider, accountId, folderId);
          if (sourceFolderId && sourceFolderId === targetFolderId) {
            break;
          }
          await provider.bulkUpdateMessages(accountId, {
            ids: [messageId],
            action: 'move',
            payload: {
              folderId: targetFolderId,
              ...(sourceFolderId ? { sourceFolderId } : {}),
            },
          });
          break;
        }
        case 'delete':
          await provider.bulkUpdateMessages(accountId, { ids: [messageId], action: 'delete' });
          break;
        case 'markRead':
          await provider.updateMessageFlags(accountId, messageId, { unread: false });
          break;
        case 'markImportant':
          await provider.updateMessageFlags(accountId, messageId, { important: true });
          break;
        case 'label': {
          const labelIds = action.payload?.labelIds ?? [];
          if (labelIds.length === 0) {
            break;
          }
          await withLabelMutationLock(accountId, async () => {
            const labels = await loadLabels(accountId);
            const keywords = Array.from(
              new Set(
                labelIds
                  .map((labelId) => resolveLabelKeywordValue(labelId, labels))
                  .filter((keyword) => keyword.startsWith('$label_')),
              ),
            );
            if (keywords.length === 0) {
              return;
            }
            const assignedLabelIds = labels
              .filter((label) =>
                labelIds.some(
                  (value) =>
                    value === label.id ||
                    resolveLabelKeywordValue(value, labels) === labelKeyword(label),
                ),
              )
              .map((label) => label.id);
            await provider.updateMessageKeywords(accountId, messageId, { add: keywords });
            if (assignedLabelIds.length > 0) {
              await clearLabelSuppression(accountId, messageId, assignedLabelIds);
            }
            await removeInactiveLabelKeywords(accountId, provider, messageId, keywords);
          });
          break;
        }
        case 'autoArchive': {
          const message = await provider.getMessage(accountId, messageId);
          if (message) {
            const messageDate = new Date(message.date);
            const daysSinceMessage = Math.floor((Date.now() - messageDate.getTime()) / (1000 * 60 * 60 * 24));
            const days = action.payload?.days;
            if (days && daysSinceMessage >= days) {
              const folders = await provider.getFolders(accountId);
              const archiveFolder = findArchiveFolder(folders);
              if (archiveFolder && !message.folderIds?.includes(archiveFolder.id)) {
                const sourceFolderId =
                  message.folderIds?.length === 1 ? message.folderIds[0] : undefined;
                await provider.bulkUpdateMessages(accountId, {
                  ids: [messageId],
                  action: 'move',
                  payload: {
                    folderId: archiveFolder.id,
                    ...(sourceFolderId ? { sourceFolderId } : {}),
                  },
                });
              }
            } else if (days) {
              deferred = true;
            }
          }
          break;
        }
        case 'autoDelete': {
          const message = await provider.getMessage(accountId, messageId);
          if (message) {
            const messageDate = new Date(message.date);
            const daysSinceMessage = Math.floor((Date.now() - messageDate.getTime()) / (1000 * 60 * 60 * 24));
            const days = action.payload?.days;
            if (days && daysSinceMessage >= days) {
              await provider.bulkUpdateMessages(accountId, {
                ids: [messageId],
                action: 'delete',
              });
            } else if (days) {
              deferred = true;
            }
          }
          break;
        }
        case 'forward':
          break;
      }
    } catch (error) {
      if (error instanceof OAuthReauthorizationRequiredError) {
        throw error;
      }
      console.error(`[apply-auto-sort-rules] Error applying action ${action.type}:`, error);
      if (error instanceof Error && error.message.includes('Too Many Requests')) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  return { deferred };
}
