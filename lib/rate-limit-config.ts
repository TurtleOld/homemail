import net from 'node:net';

export interface RateLimitConfig {
  max: number;
  window: number;
  adaptive?: boolean;
  blockDuration?: number;
}

export const RATE_LIMITS: Record<string, RateLimitConfig> = {
  mobile_ntfy_poll: {
    max: parseInt(process.env.RATE_LIMIT_MOBILE_NTFY_POLL_MAX || '60', 10),
    window: parseInt(process.env.RATE_LIMIT_MOBILE_NTFY_POLL_WINDOW || '60000', 10),
  },
  bulk: {
    max: parseInt(process.env.RATE_LIMIT_BULK_MAX || '10', 10),
    window: parseInt(process.env.RATE_LIMIT_BULK_WINDOW || '60000', 10),
  },
  send: {
    max: parseInt(process.env.RATE_LIMIT_SEND_MAX || '20', 10),
    window: parseInt(process.env.RATE_LIMIT_SEND_WINDOW || '60000', 10),
  },
  oauth_callback: {
    max: parseInt(process.env.RATE_LIMIT_OAUTH_CALLBACK_MAX || '20', 10),
    window: parseInt(process.env.RATE_LIMIT_OAUTH_CALLBACK_WINDOW || '60000', 10),
  },
  mail_import: {
    max: parseInt(process.env.RATE_LIMIT_MAIL_IMPORT_MAX || '10', 10),
    window: parseInt(process.env.RATE_LIMIT_MAIL_IMPORT_WINDOW || '60000', 10),
  },
  translate: {
    max: parseInt(process.env.RATE_LIMIT_TRANSLATE_MAX || '30', 10),
    window: parseInt(process.env.RATE_LIMIT_TRANSLATE_WINDOW || '60000', 10),
  },
  backup: {
    max: parseInt(process.env.RATE_LIMIT_BACKUP_MAX || '10', 10),
    window: parseInt(process.env.RATE_LIMIT_BACKUP_WINDOW || '60000', 10),
  },
  statistics: {
    max: parseInt(process.env.RATE_LIMIT_STATISTICS_MAX || '30', 10),
    window: parseInt(process.env.RATE_LIMIT_STATISTICS_WINDOW || '60000', 10),
  },
  image_resource: {
    max: parseInt(process.env.RATE_LIMIT_IMAGE_RESOURCE_MAX || '120', 10),
    window: parseInt(process.env.RATE_LIMIT_IMAGE_RESOURCE_WINDOW || '60000', 10),
  },
  csp_report: {
    max: parseInt(process.env.RATE_LIMIT_CSP_REPORT_MAX || '20', 10),
    window: parseInt(process.env.RATE_LIMIT_CSP_REPORT_WINDOW || '60000', 10),
  },
  api: {
    max: parseInt(process.env.RATE_LIMIT_API_MAX || '100', 10),
    window: parseInt(process.env.RATE_LIMIT_API_WINDOW || '60000', 10),
  },
  auto_sort_run: {
    max: parseInt(process.env.RATE_LIMIT_AUTO_SORT_RUN_MAX || '5', 10),
    window: parseInt(process.env.RATE_LIMIT_AUTO_SORT_RUN_WINDOW || '60000', 10),
  },
  default: {
    max: parseInt(process.env.RATE_LIMIT_DEFAULT_MAX || '100', 10),
    window: parseInt(process.env.RATE_LIMIT_DEFAULT_WINDOW || '60000', 10),
  },
};

interface IpBlockLists {
  ipv4: net.BlockList;
  ipv6: net.BlockList;
}

/**
 * Parses a comma-separated IP allow/deny list into validated IPv4 and IPv6
 * block lists.
 *
 * Invalid entries and invalid prefixes are dropped: a malformed entry must
 * never widen the list or match an address it was not written for.
 *
 * Args:
 *   value: Comma-separated addresses or CIDR blocks.
 *
 * Returns:
 *   Separate block lists per address family.
 */
function parseIpBlockLists(value: string | undefined): IpBlockLists {
  const lists: IpBlockLists = {
    ipv4: new net.BlockList(),
    ipv6: new net.BlockList(),
  };

  for (const rawEntry of (value ?? '').split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const [address, prefixText, ...rest] = entry.split('/');
    if (rest.length > 0) continue;

    const family = net.isIP(address);
    if (family === 0) continue;

    const maxPrefix = family === 4 ? 32 : 128;
    if (prefixText !== undefined && !/^\d+$/.test(prefixText)) continue;
    const prefix = prefixText === undefined ? maxPrefix : Number(prefixText);
    if (prefix < 0 || prefix > maxPrefix) continue;

    const blockList = family === 4 ? lists.ipv4 : lists.ipv6;
    try {
      blockList.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
    } catch {
      // An entry the runtime rejects cannot match anything.
    }
  }

  return lists;
}

const IP_WHITELIST = parseIpBlockLists(process.env.RATE_LIMIT_IP_WHITELIST);
const IP_BLACKLIST = parseIpBlockLists(process.env.RATE_LIMIT_IP_BLACKLIST);

/**
 * Checks an address against a parsed block list of its own family.
 *
 * Args:
 *   ip: Client address, possibly `'unknown'`.
 *   lists: Block lists parsed from the environment.
 *
 * Returns:
 *   True only when the value is a valid address matching the list.
 */
function matchesIpList(ip: string, lists: IpBlockLists): boolean {
  const family = net.isIP(ip);
  if (family === 4) return lists.ipv4.check(ip, 'ipv4');
  if (family === 6) return lists.ipv6.check(ip, 'ipv6');
  return false;
}

export function isIpWhitelisted(ip: string): boolean {
  return matchesIpList(ip, IP_WHITELIST);
}

export function isIpBlacklisted(ip: string): boolean {
  return matchesIpList(ip, IP_BLACKLIST);
}
