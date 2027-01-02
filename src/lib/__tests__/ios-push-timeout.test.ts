import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PLUGIN = path.resolve(__dirname, '../../../plugins/ios-push');
const hasSwift = process.platform === 'darwin' && spawnSync('swiftc', ['--version']).status === 0;
const SOURCES = ['Jmap.swift', 'PushRenewal.swift', 'NewMail.swift', 'VerificationCode.swift', 'PushedBody.swift', 'NotificationService.swift'];

describe.skipIf(!hasSwift)('an iPhone notification whose message is slow to download', () => {
  let dir: string;
  let binary: string;
  let server: http.Server;
  let apiUrl: string;
  let bodyRequests = 0;

  const email = (id: string, name: string, subject: string) => ({
    id,
    threadId: `t-${id}`,
    from: [{ name, email: 'sender@example.org' }],
    subject,
    preview: `Preview of ${id}`,
    receivedAt: new Date().toISOString(),
  });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulwark-timeout-'));
    binary = path.join(dir, 'tests');
    const main = path.join(dir, 'main.swift');
    fs.copyFileSync(path.join(PLUGIN, 'tests/NotificationTimeoutTests.swift'), main);
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    await run('swiftc', ['-target', `${arch}-apple-macos13.0`, '-o', binary, ...SOURCES.map((file) => path.join(PLUGIN, file)), main]);
    server = http.createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => { text += chunk; });
      req.on('end', () => {
        const { methodCalls } = JSON.parse(text) as { methodCalls: Array<[string, Record<string, unknown>, string]> };
        if (methodCalls[0][1].fetchHTMLBodyValues) {
          bodyRequests += 1;
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          methodResponses: [
            ['Email/get', { list: [email('e1', 'Alice', 'Your verification code is 482913'), email('e2', 'Bob', 'Lunch')] }, '0'],
            ['Mailbox/get', { list: [{ unreadEmails: 4 }] }, '2'],
          ],
        }));
      });
    });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }, 180_000);

  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const deliver = async (env: Record<string, string>) => {
    bodyRequests = 0;
    const { stdout } = await run(binary, [], { env: { ...process.env, API_URL: apiUrl, ...env } });
    expect(bodyRequests).toBe(1);
    return JSON.parse(stdout) as Record<string, unknown>;
  };

  const COMPLETE = {
    title: 'Alice',
    subtitle: 'Your verification code is 482913',
    body: 'Preview of e1\nand 1 more',
    badge: 4,
    category: 'BULWARK_MAIL_CODE',
    emailId: 'e1',
    code: '482913',
  };

  it('is complete when iOS runs out of patience', async () => {
    expect(await deliver({ EXPIRE_AFTER: '2' })).toMatchObject(COMPLETE);
  }, 30_000);

  it('does not wait long for the message', async () => {
    const shown = await deliver({});
    expect(shown).toMatchObject(COMPLETE);
    expect(shown.seconds).toBeLessThan(8);
  }, 30_000);
});
