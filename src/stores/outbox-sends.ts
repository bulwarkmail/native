import AsyncStorage from '@react-native-async-storage/async-storage';
import { restoreAfterRestart, type QueuedSend } from '../lib/send-queue';

// The outgoing message is immutable. Write its parts before publishing the
// index, so a failed write leaves every previously queued message readable.
// 500k UTF-16 units fit Android's ~2 MB CursorWindow even as UTF-8.
const PART_SIZE = 500_000;
type StoredSend = (QueuedSend & { parts?: undefined }) | (Omit<QueuedSend, 'payload'> & {
  payload: Omit<QueuedSend['payload'], 'outgoing'>;
  parts: number;
});

async function readIndex(key: string): Promise<StoredSend[]> {
  const raw = await AsyncStorage.getItem(key);
  const rows = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(rows) || rows.some((s) => !s?.id || !s.payload ||
    (!s.payload.outgoing && !(Number.isSafeInteger(s.parts) && s.parts > 0)))) {
    throw new Error('Unreadable Outbox');
  }
  return rows;
}

function partKeys(key: string, id: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${key}:${id}:${i}`);
}

export async function readSends(key: string): Promise<QueuedSend[]> {
  const rows = await readIndex(key);
  const sends = await Promise.all(rows.map(async (row) => {
    if (row.parts === undefined) return row; // Earlier versions stored the whole queue inline.
    const { parts, ...send } = row;
    const values = await AsyncStorage.multiGet(partKeys(key, send.id, parts));
    if (values.length !== parts || values.some(([, value]) => value === null)) throw new Error('Missing Outbox message');
    const outgoing = JSON.parse(values.map(([, value]) => value).join(''));
    return { ...send, payload: { ...send.payload, outgoing } };
  }));
  return restoreAfterRestart(sends);
}

export async function writeSends(key: string, sends: QueuedSend[]): Promise<void> {
  const old = new Map((await readIndex(key)).map((s) => [s.id, s.parts]));
  const added: [string, string][] = [];
  const rows = sends.map((send) => {
    const { outgoing, ...payload } = send.payload;
    let parts = old.get(send.id);
    old.delete(send.id);
    if (!parts) {
      const raw = JSON.stringify(outgoing);
      parts = 0;
      for (let start = 0; start < raw.length;) {
        let end = Math.min(start + PART_SIZE, raw.length);
        // Keep a surrogate pair in one row across the native bridge.
        if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1])) end--;
        added.push([`${key}:${send.id}:${parts++}`, raw.slice(start, end)]);
        start = end;
      }
    }
    return { ...send, payload, parts };
  });
  const index = JSON.stringify(rows);
  if (index.length > PART_SIZE) throw new Error('Outbox index too large');
  try {
    if (added.length) await AsyncStorage.multiSet(added);
    await AsyncStorage.setItem(key, index);
  } catch (err) {
    if (added.length) await AsyncStorage.multiRemove(added.map(([k]) => k)).catch(() => undefined);
    throw err;
  }
  const gone = [...old].flatMap(([id, n]) => partKeys(key, id, n ?? 0));
  if (gone.length) await AsyncStorage.multiRemove(gone).catch((err) => console.warn('[outbox] cleanup failed', err));
}

export async function clearSends(key: string): Promise<void> {
  const parts = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(key + ':'));
  await AsyncStorage.multiRemove([key, ...parts]);
}
