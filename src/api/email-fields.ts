import type { JMAPClient } from './jmap-client';
import type { Mailbox } from './types';
import type { RulePreviewTarget } from '../lib/sieve/rule-preview';
import { stayInLogin } from '../lib/login-guard';
import { requireMethodResult } from './jmap-result';

type FieldsClient = Pick<JMAPClient, 'request' | 'accountId' | 'getMaxObjectsInGet' | 'isConnected' | 'username' | 'serverUrl'>;

export async function queryEmailFields(
  client: FieldsClient,
  filter: Record<string, unknown>,
  properties: string[],
  accountId?: string,
  limit = 10000,
): Promise<Array<Record<string, unknown>>> {
  const targetAccountId = accountId || client.accountId;
  const pageSize = Math.max(1, Math.min(500, client.getMaxObjectsInGet()));
  const seen = new Set<string>();
  const list: Array<Record<string, unknown>> = [];
  let position = 0;
  const stay = stayInLogin(client);
  while (list.length < limit) {
    stay();
    const requested = Math.min(pageSize, limit - list.length);
    const response = await client.request([
      ['Email/query', {
        accountId: targetAccountId,
        filter,
        sort: [{ property: 'receivedAt', isAscending: false }],
        position,
        limit: requested,
        calculateTotal: true,
      }, '0'],
      ['Email/get', {
        accountId: targetAccountId,
        '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
        properties: ['id', ...properties],
      }, '1'],
    ]);
    const query = requireMethodResult<{ ids?: string[]; total?: number }>(response, '0', 'Email/query');
    const got = requireMethodResult<{ list?: Array<Record<string, unknown>> }>(response, '1', 'Email/get');
    const ids = query.ids ?? [];
    for (const email of got.list ?? []) {
      const id = String(email.id);
      if (seen.has(id)) continue;
      seen.add(id);
      list.push(email);
    }
    position += ids.length;
    // A page shorter than asked for ends the matches only when no total says more are left.
    if (ids.length === 0 || (typeof query.total === 'number' ? position >= query.total : ids.length < requested)) break;
  }
  return list;
}

export function ownMailTarget(client: FieldsClient, mailboxes: Mailbox[]): RulePreviewTarget {
  return {
    client: { queryEmailFields: (filter, properties, accountId, limit) => queryEmailFields(client, filter, properties, accountId, limit) },
    get accountId() { return client.accountId; },
    mailboxes,
  };
}
