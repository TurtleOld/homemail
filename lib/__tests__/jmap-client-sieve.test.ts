import { describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

const SIEVE_SESSION = {
  apiUrl: 'https://stalwart.example.test/jmap',
  accounts: {
    'account-1': {
      accountCapabilities: {
        'urn:ietf:params:jmap:sieve': { maxSizeScriptName: 512 },
      },
    },
  },
  primaryAccounts: { mail: 'account-1' },
  capabilities: {
    'urn:ietf:params:jmap:sieve': { implementation: 'test' },
  },
};

function sieveClient(): JMAPClient {
  const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue(SIEVE_SESSION as never);
  return client;
}

function clientWithUploadedBlob(blobId = 'blob-1') {
  const client = sieveClient();
  vi.spyOn(client, 'uploadBlob').mockResolvedValue(blobId);
  return client;
}

describe('JMAPClient SieveScript/validate', () => {
  it('reports the invalid script error returned inside the method response', async () => {
    const client = clientWithUploadedBlob('blob-invalid');
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'SieveScript/validate',
          {
            accountId: 'account-1',
            error: { type: 'invalidScript', description: 'Unterminated block at line 1' },
          },
          '0',
        ],
      ],
    });

    await expect(client.validateSieveScript('if true { keep;', 'account-1')).resolves.toEqual({
      valid: false,
      error: 'Unterminated block at line 1',
    });
  });

  it('reports a script as valid when the method response error is null', async () => {
    const client = clientWithUploadedBlob('blob-valid');
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['SieveScript/validate', { accountId: 'account-1', error: null }, '0'],
      ],
    });

    await expect(client.validateSieveScript('keep;', 'account-1')).resolves.toEqual({
      valid: true,
    });
  });

  it('falls back to a generic message when the error has no description', async () => {
    const client = clientWithUploadedBlob('blob-invalid');
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['SieveScript/validate', { accountId: 'account-1', error: { type: 'invalidScript' } }, '0'],
      ],
    });

    await expect(client.validateSieveScript('bad', 'account-1')).resolves.toEqual({
      valid: false,
      error: 'Invalid script',
    });
  });
});

describe('JMAPClient getSieveScriptContent', () => {
  it('cancels the body and keeps the HTTP status when the blob download is unauthorized', async () => {
    const client = sieveClient();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true;
      },
    });
    vi.spyOn(client, 'downloadBlob').mockResolvedValue(new Response(body, { status: 401 }));

    const error = await client
      .getSieveScriptContent('blob-1', 'account-1')
      .catch((caught: Error) => caught);

    expect(error).toMatchObject({ status: 401 });
    expect(cancelled).toBe(true);
  });
});

describe('JMAPClient SieveScript/set destroy', () => {
  it('destroys an inactive script without deactivating the active one', async () => {
    const client = sieveClient();
    const requestWithUsing = vi
      .spyOn(client, 'requestWithUsing')
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'SieveScript/get',
            {
              list: [
                { id: 'script-inactive', name: 'Old', blobId: 'blob-1', isActive: false },
                { id: 'script-active', name: 'Current', blobId: 'blob-2', isActive: true },
              ],
            },
            '0',
          ],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [['SieveScript/set', { destroyed: ['script-inactive'] }, '0']],
      });

    await client.deleteSieveScript('script-inactive', 'account-1');

    expect(requestWithUsing).toHaveBeenCalledTimes(2);
    expect(requestWithUsing.mock.calls[1][0]).toEqual([
      ['SieveScript/set', { accountId: 'account-1', destroy: ['script-inactive'] }, '0'],
    ]);
    const wireRequests = JSON.stringify(requestWithUsing.mock.calls);
    expect(wireRequests).not.toContain('onSuccessActivateScript');
    expect(wireRequests).not.toContain('onSuccessDeactivateScript');
  });

  it('deactivates the active script before destroying it', async () => {
    const client = sieveClient();
    const requestWithUsing = vi
      .spyOn(client, 'requestWithUsing')
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'SieveScript/get',
            {
              state: 'script-state-1',
              list: [
                { id: 'script-active', name: 'Current', blobId: 'blob-2', isActive: true },
              ],
            },
            '0',
          ],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'SieveScript/set',
            {
              oldState: 'script-state-1',
              newState: 'script-state-2',
              updated: { 'script-active': { isActive: false } },
            },
            '0',
          ],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [['SieveScript/set', { destroyed: ['script-active'] }, '0']],
      });

    await client.deleteSieveScript('script-active', 'account-1');

    expect(requestWithUsing).toHaveBeenCalledTimes(3);
    expect(requestWithUsing.mock.calls[1][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-1',
          onSuccessDeactivateScript: true,
        },
        '0',
      ],
    ]);
    expect(requestWithUsing.mock.calls[2][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-2',
          destroy: ['script-active'],
        },
        '0',
      ],
    ]);
    expect(JSON.stringify(requestWithUsing.mock.calls)).not.toContain('onSuccessActivateScript');
  });

  it('uses the state from the caller listing without reading scripts again', async () => {
    const client = sieveClient();
    const requestWithUsing = vi
      .spyOn(client, 'requestWithUsing')
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'SieveScript/set',
            { newState: 'script-state-2', updated: { 'script-active': { isActive: false } } },
            '0',
          ],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [['SieveScript/set', { destroyed: ['script-active'] }, '0']],
      });

    await client.deleteSieveScript('script-active', 'account-1', {
      state: 'script-state-1',
      isActive: true,
    });

    expect(requestWithUsing).toHaveBeenCalledTimes(2);
    expect(requestWithUsing.mock.calls[0][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-1',
          onSuccessDeactivateScript: true,
        },
        '0',
      ],
    ]);
    expect(requestWithUsing.mock.calls[1][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-2',
          destroy: ['script-active'],
        },
        '0',
      ],
    ]);
  });

  it('destroys an inactive script with caller state without deactivating the active script', async () => {
    const client = sieveClient();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [['SieveScript/set', { destroyed: ['script-inactive'] }, '0']],
    });

    await client.deleteSieveScript('script-inactive', 'account-1', {
      state: 'script-state-1',
      isActive: false,
    });

    expect(requestWithUsing).toHaveBeenCalledTimes(1);
    expect(requestWithUsing.mock.calls[0][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-1',
          destroy: ['script-inactive'],
        },
        '0',
      ],
    ]);
    expect(JSON.stringify(requestWithUsing.mock.calls)).not.toContain(
      'onSuccessDeactivateScript'
    );
  });

  it('does not destroy when another script becomes active before the destroy step', async () => {
    const client = sieveClient();
    const requestWithUsing = vi
      .spyOn(client, 'requestWithUsing')
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'SieveScript/set',
            { newState: 'script-state-2', updated: { 'script-active': { isActive: false } } },
            '0',
          ],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'error',
            { type: 'stateMismatch', description: 'Sieve script state changed' },
            '0',
          ],
        ],
      });

    await expect(
      client.deleteSieveScript('script-active', 'account-1', {
        state: 'script-state-1',
        isActive: true,
      })
    ).rejects.toThrow(/stateMismatch/);
    expect(requestWithUsing.mock.calls[1][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-2',
          destroy: ['script-active'],
        },
        '0',
      ],
    ]);
  });

  it('aborts deletion without destroying when deactivation hits a stateMismatch', async () => {
    const client = sieveClient();
    const requestWithUsing = vi
      .spyOn(client, 'requestWithUsing')
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'SieveScript/get',
            {
              state: 'script-state-1',
              list: [
                { id: 'script-active', name: 'Current', blobId: 'blob-2', isActive: true },
              ],
            },
            '0',
          ],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [
          [
            'error',
            { type: 'stateMismatch', description: 'Sieve script state changed' },
            '0',
          ],
        ],
      });

    await expect(client.deleteSieveScript('script-active', 'account-1')).rejects.toThrow(
      /stateMismatch/
    );
    expect(requestWithUsing).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(requestWithUsing.mock.calls)).not.toContain('destroy');
  });
});

describe('JMAPClient activateSieveScript', () => {
  it('activates an existing script through onSuccessActivateScript without updating it', async () => {
    const client = sieveClient();
    const uploadBlob = vi.spyOn(client, 'uploadBlob');
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['SieveScript/set', { accountId: 'account-1', newState: 'script-state-2' }, '0'],
      ],
    });

    await client.activateSieveScript('managed', 'account-1', { ifInState: 'script-state-1' });

    expect(uploadBlob).not.toHaveBeenCalled();
    expect(requestWithUsing).toHaveBeenCalledTimes(1);
    expect(requestWithUsing.mock.calls[0][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-1',
          onSuccessActivateScript: 'managed',
        },
        '0',
      ],
    ]);
    const wireRequest = JSON.stringify(requestWithUsing.mock.calls);
    expect(wireRequest).not.toContain('"update"');
    expect(wireRequest).not.toContain('"create"');
  });

  it('raises a state mismatch error when activation finds the state changed', async () => {
    const client = sieveClient();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'error',
          { type: 'stateMismatch', description: 'Sieve script state changed' },
          '0',
        ],
      ],
    });

    await expect(
      client.activateSieveScript('managed', 'account-1', { ifInState: 'script-state-1' })
    ).rejects.toMatchObject({ name: 'SieveStateMismatchError' });
  });
});

describe('JMAPClient SieveScript/set write state', () => {
  it('passes ifInState when saving a script', async () => {
    const client = clientWithUploadedBlob('blob-1');
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'SieveScript/set',
          { created: { script0: { id: 'script-1', blobId: 'blob-1' } } },
          '0',
        ],
      ],
    });

    await client.setSieveScript({
      accountId: 'account-1',
      name: 'homemail-forwarding',
      content: 'redirect "destination@example.test";',
      activate: true,
      ifInState: 'script-state-1',
    });

    expect(requestWithUsing.mock.calls[0][0]).toEqual([
      [
        'SieveScript/set',
        {
          accountId: 'account-1',
          ifInState: 'script-state-1',
          create: {
            script0: { name: 'homemail-forwarding', blobId: 'blob-1' },
          },
          onSuccessActivateScript: '#script0',
        },
        '0',
      ],
    ]);
  });

  it('raises a state mismatch error when the script state changed', async () => {
    const client = clientWithUploadedBlob('blob-1');
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'error',
          { type: 'stateMismatch', description: 'Sieve script state changed' },
          '0',
        ],
      ],
    });

    await expect(
      client.setSieveScript({
        accountId: 'account-1',
        existingId: 'script-1',
        name: 'homemail-forwarding',
        content: 'keep;',
        activate: true,
        ifInState: 'script-state-1',
      })
    ).rejects.toMatchObject({ name: 'SieveStateMismatchError' });
  });
});
