import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    request: vi.fn(),
    updatePassword: vi.fn(),
  },
}));

import { jmapClient } from '../jmap-client';
import {
  changePassword, disableTotp, fetchAccountDisplayName, fetchPrincipal, resetPrincipalRefusals,
  createPublicKey, fetchCryptoInfo, fetchPublicKeys, encryptionSchema, updateEncryptionAtRest,
} from '../account-security';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;
const mockUpdatePassword = jmapClient.updatePassword as ReturnType<typeof vi.fn>;

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'];

function singletonUpdate(): Record<string, unknown> {
  const [calls] = mockRequest.mock.calls[0];
  expect(calls[0][0]).toBe('x:AccountPassword/set');
  return calls[0][1].update.singleton;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRequest.mockResolvedValue({ methodResponses: [['x:AccountPassword/set', {}, '0']] });
});

describe('changePassword', () => {
  it('sends only the current and new password without a code', async () => {
    await changePassword('old', 'new-password');
    expect(mockRequest).toHaveBeenCalledWith(
      [['x:AccountPassword/set', { accountId: 'acc-1', update: { singleton: { currentSecret: 'old', secret: 'new-password' } } }, '0']],
      USING,
    );
    expect(mockUpdatePassword).toHaveBeenCalledWith('new-password');
  });

  it('adds the trimmed code as the otpAuth/otpCode pointer, never a whole otpAuth object', async () => {
    await changePassword('old', 'new-password', ' 123456 ');
    expect(singletonUpdate()).toEqual({ currentSecret: 'old', secret: 'new-password', 'otpAuth/otpCode': '123456' });
  });

  it('treats a whitespace-only code as none', async () => {
    await changePassword('old', 'new-password', '   ');
    expect(singletonUpdate()).toEqual({ currentSecret: 'old', secret: 'new-password' });
  });

  it('does not update the stored credential when the server refuses', async () => {
    mockRequest.mockResolvedValue({
      methodResponses: [['x:AccountPassword/set', { notUpdated: { singleton: { type: 'invalidProperties', description: 'Bad code' } } }, '0']],
    });
    await expect(changePassword('old', 'new-password', '000000')).rejects.toThrow('Bad code');
    expect(mockUpdatePassword).not.toHaveBeenCalled();
  });
});

describe('disableTotp', () => {
  it('sends otpUrl null without a code', async () => {
    await disableTotp('pw');
    expect(singletonUpdate()).toEqual({ currentSecret: 'pw', otpAuth: { otpUrl: null } });
  });

  it('sends the trimmed code alongside otpUrl null', async () => {
    await disableTotp('pw', ' 654321 ');
    expect(singletonUpdate()).toEqual({ currentSecret: 'pw', otpAuth: { otpUrl: null, otpCode: '654321' } });
  });

  it('treats a whitespace-only code as none', async () => {
    await disableTotp('pw', '  ');
    expect(singletonUpdate()).toEqual({ currentSecret: 'pw', otpAuth: { otpUrl: null } });
  });
});

describe('fetchAccountDisplayName', () => {
  it('reads the trimmed description of x:AccountSettings, which non-admins may read', async () => {
    mockRequest.mockResolvedValue({ methodResponses: [['x:AccountSettings/get', { list: [{ description: ' Ada Lovelace ' }] }, '0']] });
    await expect(fetchAccountDisplayName()).resolves.toBe('Ada Lovelace');
    expect(mockRequest.mock.calls[0][0][0][0]).toBe('x:AccountSettings/get');
  });

  it('is null when no name is set', async () => {
    mockRequest.mockResolvedValue({ methodResponses: [['x:AccountSettings/get', { list: [{ description: '  ' }] }, '0']] });
    await expect(fetchAccountDisplayName()).resolves.toBeNull();
  });

  it('still yields the name when x:Account/get is forbidden', async () => {
    resetPrincipalRefusals();
    mockRequest.mockImplementation(async (calls: unknown[][]) => ({
      methodResponses: calls[0][0] === 'x:Account/get'
        ? [['error', { type: 'forbidden' }, '0']]
        : [['x:AccountSettings/get', { list: [{ description: 'Ada Lovelace' }] }, '0']],
    }));
    await expect(fetchPrincipal()).rejects.toThrow();
    await expect(fetchAccountDisplayName()).resolves.toBe('Ada Lovelace');
  });
});

describe('createPublicKey', () => {
  it('retries without emailAddresses when the server sets them itself (1.0.2+)', async () => {
    mockRequest
      .mockResolvedValueOnce({ methodResponses: [['x:PublicKey/set', { notCreated: { new: { type: 'invalidPatch', properties: ['emailAddresses'] } } }, '0']] })
      .mockResolvedValueOnce({ methodResponses: [['x:PublicKey/set', { created: { new: { id: 'k9' } } }, '0']] });
    await expect(createPublicKey({ description: 'd', key: 'K' })).resolves.toBe('k9');
    expect(mockRequest).toHaveBeenCalledTimes(2);
    const second = mockRequest.mock.calls[1][0][0][1].create.new;
    expect('emailAddresses' in second).toBe(false);
    expect(second.key).toBe('K');
  });

  it('sends emailAddresses as before and does not retry other refusals', async () => {
    mockRequest.mockResolvedValue({ methodResponses: [['x:PublicKey/set', { notCreated: { new: { type: 'invalidProperties', properties: ['key'] } } }, '0']] });
    await expect(createPublicKey({ description: 'd', key: 'K' })).rejects.toThrow();
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockRequest.mock.calls[0][0][0][1].create.new.emailAddresses).toEqual({});
  });
});

describe('fetchCryptoInfo', () => {
  const got = (enc: unknown) => ({ methodResponses: [['x:AccountSettings/get', { list: [{ encryptionAtRest: enc }] }, '0']] });

  it('reads @type Enabled as on, with its key and toggles (1.0.2+)', async () => {
    mockRequest.mockResolvedValue(got({ '@type': 'Enabled', publicKey: 'k1', encryptOnAppend: true, allowSpamTraining: false, headerProtection: 'x' }));
    const info = await fetchCryptoInfo();
    expect(info).toMatchObject({ type: 'Enabled', schema: 'enabled', publicKeyId: 'k1', encryptOnAppend: true, allowSpamTraining: false });
  });

  it('keeps headerProtection so a save does not reset it (1.0.2+)', async () => {
    mockRequest.mockResolvedValue(got({ '@type': 'Enabled', publicKey: 'k1', headerProtection: 'baseline' }));
    expect(await fetchCryptoInfo()).toMatchObject({ headerProtection: 'baseline' });
  });

  it('leaves headerProtection unset when the server does not send it', async () => {
    mockRequest.mockResolvedValue(got({ '@type': 'Aes256', publicKey: 'k1' }));
    expect((await fetchCryptoInfo()).headerProtection).toBeUndefined();
  });

  it('reads the legacy cipher types as on', async () => {
    mockRequest.mockResolvedValue(got({ '@type': 'Aes256Gcm', publicKey: 'k1' }));
    expect(await fetchCryptoInfo()).toMatchObject({ type: 'Aes256Gcm', schema: 'legacy' });
  });

  it('reads Disabled with an unknown schema', async () => {
    mockRequest.mockResolvedValue(got({ '@type': 'Disabled' }));
    expect(await fetchCryptoInfo()).toMatchObject({ type: 'Disabled', schema: 'unknown' });
  });
});

describe('encryptionSchema', () => {
  const key = (serverDescribed: boolean) => ({ id: 'k', description: '', emailAddresses: [], createdAt: null, expiresAt: null, serverDescribed });
  it('uses the stored schema when known', () => {
    expect(encryptionSchema({ schema: 'legacy' }, [key(true)])).toBe('legacy');
    expect(encryptionSchema({ schema: 'enabled' }, [])).toBe('enabled');
  });
  it('takes server-described keys as the 1.0.2+ schema', () => {
    expect(encryptionSchema({ schema: 'unknown' }, [key(false), key(true)])).toBe('enabled');
  });
  it('falls back to legacy with plain keys or none', () => {
    expect(encryptionSchema({ schema: 'unknown' }, [key(false)])).toBe('legacy');
    expect(encryptionSchema({ schema: 'unknown' }, [])).toBe('legacy');
  });
});

describe('fetchPublicKeys', () => {
  it('marks keys with keyType or fingerprints as server-described', async () => {
    mockRequest
      .mockResolvedValueOnce({ methodResponses: [['x:PublicKey/query', { ids: ['a', 'b', 'c'] }, '0']] })
      .mockResolvedValueOnce({ methodResponses: [['x:PublicKey/get', { list: [
        { id: 'a', keyType: 'OpenPGP v4: X25519' },
        { id: 'b', fingerprints: ['AB'] },
        { id: 'c' },
      ] }, '0']] });
    const keys = await fetchPublicKeys();
    expect(keys.map((k) => k.serverDescribed)).toEqual([true, true, false]);
  });
});

describe('updateEncryptionAtRest', () => {
  it('sends @type Enabled with the key and toggles', async () => {
    mockRequest.mockResolvedValue({ methodResponses: [['x:AccountSettings/set', {}, '0']] });
    await updateEncryptionAtRest({ type: 'Enabled', publicKeyId: 'k1', encryptOnAppend: true, allowSpamTraining: false });
    expect(mockRequest.mock.calls[0][0][0][1].update.singleton.encryptionAtRest).toEqual({
      '@type': 'Enabled', publicKey: 'k1', encryptOnAppend: true, allowSpamTraining: false,
    });
  });

  it('sends the known headerProtection back with @type Enabled', async () => {
    mockRequest.mockResolvedValue({ methodResponses: [['x:AccountSettings/set', {}, '0']] });
    await updateEncryptionAtRest({
      type: 'Enabled', publicKeyId: 'k1', encryptOnAppend: false, allowSpamTraining: true, headerProtection: 'baseline',
    });
    expect(mockRequest.mock.calls[0][0][0][1].update.singleton.encryptionAtRest).toEqual({
      '@type': 'Enabled', publicKey: 'k1', encryptOnAppend: false, allowSpamTraining: true, headerProtection: 'baseline',
    });
  });

  it('never sends headerProtection with a legacy cipher type (pre-1.0.2)', async () => {
    mockRequest.mockResolvedValue({ methodResponses: [['x:AccountSettings/set', {}, '0']] });
    await updateEncryptionAtRest({ type: 'Aes256', publicKeyId: 'k1', headerProtection: 'baseline' });
    expect(mockRequest.mock.calls[0][0][0][1].update.singleton.encryptionAtRest).not.toHaveProperty('headerProtection');
  });
});
