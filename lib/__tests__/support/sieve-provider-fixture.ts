/**
 * In-memory Sieve provider fixture for forwarding tests.
 *
 * Script activation and deletion follow the server behavior the managed
 * forwarding script relies on, so tests exercise real state transitions.
 */

import { vi } from 'vitest';
import { SieveStateMismatchError, type MailProvider } from '@/providers/mail-provider';

export interface StoredSieveScript {
  id: string;
  name: string | null;
  content: string;
  isActive: boolean;
}

interface StoredScriptRecord {
  id: string;
  name: string | null;
  blobId: string;
  isActive: boolean;
}

export function createSieveProvider(
  initial: Array<{ id: string; name: string; content: string; isActive: boolean }>
) {
  let state = 1;
  let nextId = 1;
  const scripts: StoredScriptRecord[] = initial.map((script) => ({
    id: script.id,
    name: script.name,
    blobId: `blob-${script.id}`,
    isActive: script.isActive,
  }));
  const contentByBlob = new Map<string, string>(
    initial.map((script) => [`blob-${script.id}`, script.content])
  );

  const listScripts = (includeContent: boolean) =>
    scripts.map((script) => ({
      id: script.id,
      name: script.name,
      blobId: script.blobId,
      isActive: script.isActive,
      ...(includeContent ? { content: contentByBlob.get(script.blobId) } : {}),
    }));

  const getSieveScriptsWithState = vi.fn(
    async (_accountId: string, options: { includeContent?: boolean } = {}) => ({
      scripts: listScripts(options.includeContent !== false),
      state: `state-${state}`,
    })
  );
  const getSieveScripts = vi.fn(
    async (_accountId: string, options: { includeContent?: boolean } = {}) => ({
      ...listScripts(options.includeContent !== false),
    })
  );
  const getSieveScriptContent = vi.fn(async (blobId: string) => {
    const content = contentByBlob.get(blobId);
    if (content === undefined) {
      throw new Error(`missing blob ${blobId}`);
    }
    return content;
  });
  const createOrUpdateSieveScript = vi.fn(
    async (params: {
      accountId: string;
      existingId?: string;
      name: string | null;
      content: string;
      activate?: boolean;
      ifInState?: string;
    }) => {
      if (params.ifInState !== undefined && params.ifInState !== `state-${state}`) {
        throw new SieveStateMismatchError(
          'SieveScript/set error (stateMismatch): state changed'
        );
      }
      const blobId = `blob-new-${nextId++}`;
      contentByBlob.set(blobId, params.content);
      let id = params.existingId;
      if (id) {
        const existing = scripts.find((script) => script.id === id);
        if (!existing) throw new Error(`missing script ${id}`);
        if (existing.id === 'managed' || existing.name === 'managed') {
          throw new Error(`SieveScript/set update failed: read-only script ${existing.id}`);
        }
        existing.name = params.name;
        existing.blobId = blobId;
      } else {
        id = `script-new-${nextId++}`;
        scripts.push({ id, name: params.name, blobId, isActive: false });
      }
      if (params.activate === true) {
        for (const script of scripts) {
          script.isActive = script.id === id;
        }
      } else if (params.activate === false) {
        for (const script of scripts) {
          script.isActive = false;
        }
      }
      state++;
      return { id, blobId };
    }
  );
  /**
   * Activates an existing script without touching its content.
   *
   * Args:
   *   id: Identifier of the script to activate.
   *   _accountId: Account owning the script.
   *   options: Optional Sieve state guard.
   */
  const activateSieveScript = vi.fn(
    async (
      id: string,
      _accountId: string,
      options: { ifInState?: string } = {}
    ) => {
      if (options.ifInState !== undefined && options.ifInState !== `state-${state}`) {
        throw new SieveStateMismatchError(
          'SieveScript/set error (stateMismatch): state changed'
        );
      }
      const script = scripts.find((candidate) => candidate.id === id);
      if (!script) throw new Error(`missing script ${id}`);
      for (const candidate of scripts) {
        candidate.isActive = candidate.id === id;
      }
      state++;
    }
  );
  const deleteSieveScript = vi.fn(
    async (
      id: string,
      _accountId: string,
      options: { state?: string; isActive?: boolean } = {}
    ) => {
      if (options.state !== undefined && options.state !== `state-${state}`) {
        throw new SieveStateMismatchError(
          'SieveScript/set deactivate error (stateMismatch): state changed'
        );
      }
      const index = scripts.findIndex((script) => script.id === id);
      if (index < 0) throw new Error(`missing script ${id}`);
      scripts.splice(index, 1);
      state++;
    }
  );

  const activateExternally = (id: string | null) => {
    for (const script of scripts) {
      script.isActive = id !== null && script.id === id;
    }
    state++;
  };

  const provider = {
    getSieveScriptsWithState,
    getSieveScripts,
    getSieveScriptContent,
    createOrUpdateSieveScript,
    activateSieveScript,
    deleteSieveScript,
  } as unknown as MailProvider;

  return {
    provider,
    scripts,
    contentById: (): StoredSieveScript[] =>
      scripts.map((script) => ({
        id: script.id,
        name: script.name,
        isActive: script.isActive,
        content: contentByBlob.get(script.blobId) ?? '',
      })),
    createOrUpdateSieveScript,
    activateSieveScript,
    deleteSieveScript,
    activateExternally,
  };
}
