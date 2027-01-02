import { describe, it, expect } from 'vitest';
import { createServerProbe, mapByGroupWithConcurrency, type ServerOutcome } from '../concurrency';

describe('createServerProbe', () => {
  it('does not mark a server dead when neutral peers finish together after one unreachable failure', async () => {
    const probe = createServerProbe<string>();
    const items = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    let releaseNeutrals!: () => void;
    const neutralsGate = new Promise<void>((r) => { releaseNeutrals = r; });
    let neutralsStarted = 0;

    const results = await mapByGroupWithConcurrency(
      items,
      () => 'srv',
      4,
      async (id, _i, srv) =>
        probe.run(
          srv,
          async (): Promise<{ outcome: ServerOutcome<string>; value: string }> => {
            if (id === 'a1') {
              return { outcome: { status: 'unreachable', error: 'ECONNRESET' }, value: 'err' };
            }
            if (id === 'a2' || id === 'a3' || id === 'a4') {
              neutralsStarted += 1;
              if (neutralsStarted === 3) queueMicrotask(releaseNeutrals);
              await neutralsGate;
              return { outcome: { status: 'neutral' }, value: 'neutral' };
            }
            return { outcome: { status: 'answered' }, value: `ok:${id}` };
          },
          (err) => `skipped:${err}`,
        ),
    );

    expect(probe.isDead('srv')).toBe(false);
    expect(results).toEqual(['err', 'neutral', 'neutral', 'neutral', 'ok:a5', 'ok:a6']);
  });

  it('wakes waiting unreachable workers without marking the server dead when the last peer throws', async () => {
    const probe = createServerProbe<string>();
    let releaseThrow!: () => void;
    const gate = new Promise<void>((r) => { releaseThrow = r; });

    const p1 = probe.run(
      'srv',
      async () => ({ outcome: { status: 'unreachable', error: 'timeout' }, value: 'failed' }),
      () => 'skipped',
    );
    const p2 = probe.run(
      'srv',
      async () => {
        await gate;
        throw new Error('unexpected');
      },
      () => 'skipped',
    );
    releaseThrow();

    await expect(p2).rejects.toThrow('unexpected');
    expect(await p1).toBe('failed');
    expect(probe.isDead('srv')).toBe(false);
  });

  it('marks the server dead and skips queued items when every in-flight attempt is unreachable', async () => {
    const probe = createServerProbe<string>();
    const items = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    const ran: string[] = [];

    const results = await mapByGroupWithConcurrency(
      items,
      () => 'srv',
      4,
      async (id, _i, srv) =>
        probe.run(
          srv,
          async () => {
            ran.push(id);
            await new Promise((r) => setTimeout(r, 5));
            return { outcome: { status: 'unreachable', error: 'down' }, value: `err:${id}` };
          },
          (err) => `skipped:${err}`,
        ),
    );

    expect(probe.isDead('srv')).toBe(true);
    expect(probe.deadError('srv')).toBe('down');
    expect(ran).toHaveLength(4);
    expect(results.slice(4)).toEqual(['skipped:down', 'skipped:down']);
  });
});
