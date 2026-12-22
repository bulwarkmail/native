import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINK_HOLD_SCRIPT, mailLinkOf } from '../mail-link';

const open = { phishingMarked: false };

describe('the held link (#250)', () => {
  it('offers a web link with its whole address, and its text only when that differs', () => {
    const url = 'https://example.org/a?b=1';
    expect(mailLinkOf({ url, text: 'Read more' }, 'ios', open)).toEqual({ kind: 'web', url, address: url, text: 'Read more' });
    expect(mailLinkOf({ url, text: 'example.org/a?b=1' }, 'ios', open)?.text).toBeNull();
  });

  it('names the address of a mailto: link and the number of a tel: link', () => {
    expect(mailLinkOf({ url: 'mailto:ada@example.org?subject=Hi', text: 'Write' }, 'android', open))
      .toMatchObject({ kind: 'mail', address: 'ada@example.org' });
    expect(mailLinkOf({ url: 'tel:+49%2030%20123', text: '' }, 'android', open)).toMatchObject({ kind: 'phone', address: '+49 30 123' });
  });

  it('is refused where a tap is: other schemes and mail marked as phishing', () => {
    for (const url of ['javascript:alert(1)', 'intent://x#Intent;end', 'file:///etc/hosts', 'about:blank', 7]) {
      expect(mailLinkOf({ url, text: 'x' }, 'ios', open)).toBeNull();
    }
    expect(mailLinkOf({ url: 'https://example.org/', text: 'x' }, 'ios', { phishingMarked: true })).toBeNull();
  });
});

describe('the page script for a long press', () => {
  type Handler = (e: Record<string, unknown>) => void;
  const handlers: Record<string, Handler> = {};
  const posted: string[] = [];
  const style: Record<string, string> = {};
  const link = {
    nodeType: 1, localName: 'a', href: 'https://example.org/', textContent: ' Read\n more ',
    style: { setProperty: (k: string, v: string) => { style[k] = v; } }, parentNode: null,
  };
  const inside = { nodeType: 1, localName: 'b', parentNode: link };
  const touch = (x: number, y: number, target: unknown = inside) => ({ target, touches: [{ clientX: x, clientY: y }] });

  beforeEach(() => {
    vi.useFakeTimers();
    posted.length = 0;
    const doc = { addEventListener: (type: string, fn: Handler) => { handlers[type] = fn; } };
    const win = { ReactNativeWebView: { postMessage: (m: string) => posted.push(m) } };
    new Function('document', 'window', LINK_HOLD_SCRIPT)(doc, win);
  });
  afterEach(() => vi.useRealTimers());

  it('reports the link once the finger has rested on it, and the release opens nothing', () => {
    handlers.touchstart(touch(10, 10));
    vi.advanceTimersByTime(500);
    expect(posted.map((m) => JSON.parse(m))).toEqual([{ type: 'link', url: 'https://example.org/', text: 'Read more' }]);
    expect(style['-webkit-user-drag']).toBe('none');
    handlers.touchend({});
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    handlers.click(click);
    expect(click.preventDefault).toHaveBeenCalledTimes(1);
    handlers.click(click);
    expect(click.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('leaves a tap, a scroll and a press beside a link alone, and stops a drag of the link', () => {
    handlers.touchstart(touch(10, 10));
    handlers.touchend({});
    handlers.touchstart(touch(10, 10));
    handlers.touchmove(touch(10, 30));
    vi.advanceTimersByTime(500);
    handlers.touchstart(touch(10, 10, { nodeType: 1, localName: 'p', parentNode: null }));
    vi.advanceTimersByTime(500);
    expect(posted).toEqual([]);
    const drag = { target: inside, preventDefault: vi.fn() };
    handlers.dragstart(drag);
    expect(drag.preventDefault).toHaveBeenCalled();
  });
});
