export interface CustomHotkey {
  id: string;
  action: string;
  keys: string;
  enabled: boolean;
}

export const HOTKEY_ACTION_IDS = ['compose', 'reply', 'forward', 'delete'] as const;

export type HotkeyActionId = (typeof HOTKEY_ACTION_IDS)[number];

export const DEFAULT_HOTKEYS: CustomHotkey[] = [
  { id: 'compose', action: 'compose', keys: 'ctrl+k,cmd+k', enabled: true },
  { id: 'reply', action: 'reply', keys: 'r', enabled: true },
  { id: 'forward', action: 'forward', keys: 'f', enabled: true },
  { id: 'delete', action: 'delete', keys: 'delete,backspace', enabled: true },
];

export function isKnownHotkeyAction(id: string): id is HotkeyActionId {
  return (HOTKEY_ACTION_IDS as readonly string[]).includes(id);
}

/**
 * Converts stored Command bindings to the modifier name used by the hotkey
 * library, so bindings saved with `cmd` keep working.
 *
 * Args:
 *   keys: Comma-separated key bindings.
 *
 * Returns:
 *   Bindings with `cmd` and `command` replaced by `meta`.
 */
export function normalizeHotkeyKeys(keys: string): string {
  return keys
    .split(',')
    .map((binding) =>
      binding
        .split('+')
        .map((part) => {
          const token = part.trim();
          const lower = token.toLowerCase();
          return lower === 'cmd' || lower === 'command' ? 'meta' : token;
        })
        .join('+')
    )
    .filter((binding) => binding.length > 0)
    .join(',');
}

/**
 * Returns the enabled key bindings of one action, or null when the action is
 * disabled or has no keys assigned.
 *
 * Args:
 *   hotkeys: Resolved hotkey list.
 *   id: Action identifier.
 *
 * Returns:
 *   The comma-separated key bindings, or null when the action is inactive.
 */
export function activeHotkeyKeys(
  hotkeys: readonly CustomHotkey[],
  id: HotkeyActionId
): string | null {
  const hotkey = hotkeys.find((entry) => entry.id === id);
  if (!hotkey || !hotkey.enabled) return null;
  const keys = hotkey.keys.trim();
  return keys.length > 0 ? normalizeHotkeyKeys(keys) : null;
}

/**
 * Loads the account's hotkeys and resolves defaults for an account that has
 * never saved a list.
 *
 * An empty saved list means the user cleared every binding, so it must stay
 * empty instead of falling back to defaults. The server reports whether a
 * stored list exists in `X-Hotkeys-Configured`.
 *
 * Returns:
 *   Saved hotkeys, cleared empty list, or defaults when nothing was stored.
 */
export async function fetchHotkeys(): Promise<CustomHotkey[]> {
  const res = await fetch('/api/settings/hotkeys');
  if (!res.ok) {
    return [];
  }

  const configuredHeader = res.headers?.get?.('x-hotkeys-configured');
  const configured = configuredHeader == null || configuredHeader !== 'false';
  const data = (await res.json()) as unknown;

  if (Array.isArray(data) && data.length > 0) {
    return data as CustomHotkey[];
  }
  if (!configured) {
    return DEFAULT_HOTKEYS;
  }
  return Array.isArray(data) ? (data as CustomHotkey[]) : [];
}
