import { beforeEach, describe, expect, it, vi } from 'vitest';

const { alert } = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock('react-native', () => ({ Alert: { alert }, NativeModules: {} }));

import { mayReplaceClientCert } from '../replace-client-cert';

const t = (_key: string, fallback: string, params: Record<string, string | number> = {}) =>
  fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]));
const cert = { alias: 'corp', host: 'mail.example.com' };

describe('picking a certificate while another server has one', () => {
  beforeEach(() => alert.mockReset());

  it('asks nothing for the first certificate or a new one for the same server', async () => {
    await expect(mayReplaceClientCert(null, 'https://mail.example.com', t)).resolves.toBe(true);
    await expect(mayReplaceClientCert(cert, 'https://mail.example.com', t)).resolves.toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it('names the server that would lose it, and does what is chosen', async () => {
    for (const [index, answer] of [[0, false], [1, true]] as const) {
      alert.mockImplementationOnce((_title, _message, buttons) => buttons[index].onPress());
      await expect(mayReplaceClientCert(cert, 'https://other.example.com', t)).resolves.toBe(answer);
    }
    expect(alert.mock.calls[0][1]).toBe('Active: corp (mail.example.com)');
  });
});
