import { NativeModules } from 'react-native';

interface Srv { priority: number; weight: number; port: number; target: string }
interface Mx { preference: number; exchange: string }

export function dnsHost(value: unknown): string | null {
  if (typeof value !== 'string' || /[^a-zA-Z0-9.-]/.test(value)) return null;
  const host = value.replace(/\.$/, '').toLowerCase();
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || /^(?:\d+|0x[\da-f]*)$/.test(labels[labels.length - 1])) return null;
  return labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? host : null;
}

function uint16(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 65535;
}

function query<T>(method: 'querySrv' | 'queryMx', name: string, ms: number,
  signal: AbortSignal | undefined, parse: (row: Record<string, unknown>) => T | null): Promise<T[]> {
  return new Promise(resolve => {
    const native = NativeModules?.BulwarkDns;
    if (!native?.[method] || ms <= 0 || signal?.aborted) return resolve([]);
    const finish = (rows: T[]) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(rows);
    };
    const cancel = () => finish([]);
    const timer = setTimeout(cancel, ms);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      Promise.resolve(native[method](name, ms)).then(rows => {
        if (!Array.isArray(rows)) return cancel();
        const records: T[] = [];
        for (const row of rows) {
          const record = row && typeof row === 'object' ? parse(row) : null;
          if (record) records.push(record);
        }
        finish(records);
      }).catch(cancel);
    } catch {
      cancel();
    }
  });
}

export function querySrv(name: string, ms: number, signal?: AbortSignal): Promise<Srv[]> {
  return query('querySrv', name, ms, signal, ({ priority, weight, port, target }) => {
    if (!uint16(priority) || !uint16(weight) || !uint16(port)) return null;
    // The no-service sentinel commonly has port zero.
    if (target === '.') return { priority, weight, port, target };
    const host = dnsHost(target);
    return host && port ? { priority, weight, port, target: host } : null;
  });
}

export function queryMx(name: string, ms: number, signal?: AbortSignal): Promise<Mx[]> {
  return query('queryMx', name, ms, signal, ({ preference, exchange }) => {
    const host = dnsHost(exchange);
    return host && uint16(preference) ? { preference, exchange: host } : null;
  });
}

// RFC 2782 draws from [0, sum] inclusive, with zero weights at the front.
export function orderSrv(records: Srv[], random = Math.random, limit = records.length): Srv[] {
  const pool = records.filter(r => r.target !== '.').sort((a, b) =>
    a.priority - b.priority || Number(a.weight > 0) - Number(b.weight > 0));
  const ordered: Srv[] = [];
  while (pool.length && ordered.length < limit) {
    let sum = 0;
    for (const record of pool) {
      if (record.priority !== pool[0].priority) break;
      sum += record.weight;
    }
    let draw = Math.floor(random() * (sum + 1));
    const index = pool.findIndex(r => (draw -= r.weight) <= 0);
    ordered.push(...pool.splice(index, 1));
  }
  return ordered;
}
