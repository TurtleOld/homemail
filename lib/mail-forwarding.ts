/**
 * Mail forwarding through the managed homemail-forwarding Sieve script.
 *
 * HomeMail owns only this script. Enabling forwarding while another Sieve
 * script is active requires explicit confirmation so a user-authored script is
 * never silently deactivated.
 */

import { validateEmail } from '@/lib/email-validator';
import { ensureLegacyAutoSortSieveCleanup } from '@/lib/legacy-auto-sort-sieve';
import type { SieveScript } from '@/lib/types';
import { SieveStateMismatchError, type MailProvider } from '@/providers/mail-provider';
import {
  JMAP_SIEVE_CAPABILITY,
  UnsupportedCapabilityError,
} from '@/providers/stalwart-jmap/jmap-capabilities';

export const FORWARDING_SCRIPT_NAME = 'homemail-forwarding';

// Stalwart 1.x generates this read-only script for server rules and vacation.
const SYSTEM_MANAGED_SCRIPT_NAME = 'managed';

const REDIRECT_ACTION_RE = /^\s*redirect\s+"((?:[^"\\]|\\.)*)"\s*;/m;
const KEEP_ACTION_RE = /^\s*keep\s*;/m;

export interface ForwardingScriptRef {
  id: string;
  name: string | null;
}

export interface ForwardingState {
  enabled: boolean;
  email: string;
  keepCopy: boolean;
  activeScript: ForwardingScriptRef | null;
  conflict: boolean;
}

export interface ForwardingSettingsInput {
  enabled: boolean;
  email?: string;
  keepCopy?: boolean;
  confirmSwitchActiveScriptId?: string;
}

/** Raised when enabling forwarding would replace another active Sieve script. */
export class ForwardingScriptConflictError extends Error {
  readonly activeScript: ForwardingScriptRef;

  constructor(activeScript: ForwardingScriptRef) {
    super(`Another Sieve script is active: ${activeScript.name ?? activeScript.id}`);
    this.name = 'ForwardingScriptConflictError';
    this.activeScript = activeScript;
  }
}

function unsupportedSieve(): UnsupportedCapabilityError {
  return new UnsupportedCapabilityError(
    JMAP_SIEVE_CAPABILITY,
    'Sieve is not supported by provider'
  );
}

async function listScripts(
  accountId: string,
  provider: MailProvider
): Promise<{ scripts: SieveScript[]; state?: string }> {
  if (typeof provider.getSieveScriptsWithState === 'function') {
    return provider.getSieveScriptsWithState(accountId, { includeContent: false });
  }
  if (typeof provider.getSieveScripts === 'function') {
    const scripts = await provider.getSieveScripts(accountId, { includeContent: false });
    return { scripts };
  }
  throw unsupportedSieve();
}

function quoteSieveString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function isSystemManagedScript(script: { id: string; name: string | null }): boolean {
  return script.name === SYSTEM_MANAGED_SCRIPT_NAME || script.id === SYSTEM_MANAGED_SCRIPT_NAME;
}

function buildForwardingSieveScript(
  email: string,
  keepCopy: boolean,
  includesSystemManaged: boolean
): string {
  const lines: string[] = [];
  if (includesSystemManaged) {
    // Including the generated script keeps server rules and the auto-reply
    // running while this script owns the single active slot.
    lines.push(
      'require ["include"];',
      `include :personal :optional ${quoteSieveString(SYSTEM_MANAGED_SCRIPT_NAME)};`
    );
  }
  lines.push(`redirect ${quoteSieveString(email)};`);
  if (keepCopy) {
    lines.push('keep;');
  }
  return `${lines.join('\n')}\n`;
}

function parseForwardingSieveContent(content: string): { email: string; keepCopy: boolean } {
  const redirect = REDIRECT_ACTION_RE.exec(content);
  return {
    email: redirect ? redirect[1].replace(/\\(["\\])/g, '$1') : '',
    keepCopy: KEEP_ACTION_RE.test(content),
  };
}

function toScriptRef(script: SieveScript): ForwardingScriptRef {
  return { id: script.id, name: script.name ?? null };
}

/**
 * Reads the forwarding state from the managed Sieve script.
 *
 * Args:
 *   accountId: Account whose Sieve scripts are inspected.
 *   provider: Mail provider exposing Sieve script access.
 *
 * Returns:
 *   Whether forwarding is active, the parsed redirect settings, the active
 *   script and whether another script occupies the active slot.
 *
 * Raises:
 *   UnsupportedCapabilityError: The provider or server exposes no Sieve access.
 */
export async function getForwardingState(
  accountId: string,
  provider: MailProvider
): Promise<ForwardingState> {
  const { scripts } = await listScripts(accountId, provider);
  const managed = scripts.find((script) => script.name === FORWARDING_SCRIPT_NAME);
  const active = scripts.find((script) => script.isActive) ?? null;

  let email = '';
  let keepCopy = true;
  if (managed) {
    let content = managed.content;
    if (
      content === undefined &&
      managed.blobId &&
      typeof provider.getSieveScriptContent === 'function'
    ) {
      content = await provider.getSieveScriptContent(managed.blobId, accountId);
    }
    if (content !== undefined) {
      const parsed = parseForwardingSieveContent(content);
      email = parsed.email;
      keepCopy = parsed.keepCopy;
    }
  }

  return {
    enabled: managed?.isActive === true,
    email,
    keepCopy,
    activeScript: active ? toScriptRef(active) : null,
    conflict: Boolean(
      active && active.id !== managed?.id && !isSystemManagedScript(active)
    ),
  };
}

/**
 * Applies forwarding settings through the managed Sieve script.
 *
 * Disabling forwarding deletes only the managed script. Enabling it creates or
 * updates and activates that script, unless another script is active and the
 * caller has not confirmed switching the active script.
 *
 * Args:
 *   accountId: Account whose forwarding settings are applied.
 *   provider: Mail provider exposing Sieve script access.
 *   input: Desired forwarding state and explicit conflict confirmation.
 *
 * Returns:
 *   The resulting forwarding state.
 *
 * Raises:
 *   ForwardingScriptConflictError: Another script is active without confirmation.
 *   UnsupportedCapabilityError: The provider or server exposes no Sieve access.
 *   Error: The address is invalid or the legacy cleanup could not run.
 */
export async function applyForwardingSettings(
  accountId: string,
  provider: MailProvider,
  input: ForwardingSettingsInput
): Promise<ForwardingState> {
  const keepCopy = input.keepCopy ?? true;

  if (!input.enabled) {
    if (typeof provider.deleteSieveScript !== 'function') {
      throw unsupportedSieve();
    }
    let current = await listScripts(accountId, provider);
    const managed = current.scripts.find((script) => script.name === FORWARDING_SCRIPT_NAME);
    if (managed) {
      await provider.deleteSieveScript(managed.id, accountId, {
        ...(current.state ? { state: current.state } : {}),
        isActive: managed.isActive,
      });
      current = await listScripts(accountId, provider);
    }
    let active = current.scripts.find((script) => script.isActive) ?? null;
    const systemManaged = current.scripts.find(isSystemManagedScript);
    if (
      !active &&
      systemManaged &&
      typeof provider.activateSieveScript === 'function'
    ) {
      // Stalwart 1.x deactivates its generated script when another script
      // takes the active slot, so deleting forwarding gives the slot back.
      await provider.activateSieveScript(systemManaged.id, accountId, {
        ...(current.state ? { ifInState: current.state } : {}),
      });
      active = systemManaged;
    }
    return {
      enabled: false,
      email: '',
      keepCopy,
      activeScript: active ? toScriptRef(active) : null,
      conflict: Boolean(active && !isSystemManagedScript(active)),
    };
  }

  if (typeof provider.createOrUpdateSieveScript !== 'function') {
    throw unsupportedSieve();
  }
  if (!(await ensureLegacyAutoSortSieveCleanup(accountId, provider))) {
    throw new Error('Legacy auto-sort Sieve cleanup failed');
  }

  const rawEmail = input.email?.trim() ?? '';
  const validation = validateEmail(rawEmail);
  if (!validation.valid) {
    throw new Error(`Enter a valid email address: ${validation.errors.join(', ')}`);
  }

  const { scripts, state } = await listScripts(accountId, provider);

  let result: { id: string; blobId: string } | undefined;
  let listed: { scripts: SieveScript[]; state?: string } = { scripts, state };
  for (let attempt = 0; attempt < 2 && !result; attempt += 1) {
    if (attempt > 0) {
      listed = await listScripts(accountId, provider);
    }
    const managedScript = listed.scripts.find(
      (script) => script.name === FORWARDING_SCRIPT_NAME
    );
    const activeScript = listed.scripts.find((script) => script.isActive) ?? null;
    if (
      activeScript &&
      activeScript.id !== managedScript?.id &&
      !isSystemManagedScript(activeScript) &&
      input.confirmSwitchActiveScriptId !== activeScript.id
    ) {
      throw new ForwardingScriptConflictError(toScriptRef(activeScript));
    }
    const content = buildForwardingSieveScript(
      rawEmail,
      keepCopy,
      listed.scripts.some(isSystemManagedScript)
    );
    try {
      result = await provider.createOrUpdateSieveScript({
        accountId,
        existingId: managedScript?.id,
        name: FORWARDING_SCRIPT_NAME,
        content,
        activate: true,
        ...(listed.state ? { ifInState: listed.state } : {}),
      });
    } catch (error) {
      if (!(error instanceof SieveStateMismatchError)) {
        throw error;
      }
      const latest = await listScripts(accountId, provider);
      const latestManaged = latest.scripts.find(
        (script) => script.name === FORWARDING_SCRIPT_NAME
      );
      const latestActive = latest.scripts.find((script) => script.isActive) ?? null;
      if (
        latestActive &&
        latestActive.id !== latestManaged?.id &&
        !isSystemManagedScript(latestActive)
      ) {
        throw new ForwardingScriptConflictError(toScriptRef(latestActive));
      }
      // A parallel request may have created the managed script first; retry
      // against that script instead of reporting it as a foreign conflict.
      const createdByParallelRequest = Boolean(
        latestManaged && latestManaged.id !== managedScript?.id
      );
      if (!createdByParallelRequest || attempt === 1) {
        throw error;
      }
      listed = latest;
    }
  }
  if (!result) {
    throw new Error('Forwarding Sieve script update did not complete');
  }

  return {
    enabled: true,
    email: rawEmail,
    keepCopy,
    activeScript: { id: result.id, name: FORWARDING_SCRIPT_NAME },
    conflict: false,
  };
}
