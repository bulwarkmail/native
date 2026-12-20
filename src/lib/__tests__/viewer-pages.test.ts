import { describe, it, expect } from 'vitest';
import { logicalPageIndex, pageAfterScroll, pagerWindow, viewerInstance, viewerPages, visualPageIndex } from '../viewer-pages';
import type { Email } from '../../api/types';

function row(id: string, threadId = id): Email {
  return { id, threadId, subject: id } as Email;
}

const LIST = [row('n1'), row('q2', 'tq'), row('q1', 'tq'), row('o3')];

describe('viewerPages', () => {
  it('collapses the open folder to one page per thread, the opened message standing in', () => {
    const pages = viewerPages({
      emailId: 'q1', threadId: 'tq', list: LIST, threading: true,
    });
    expect(pages.map((e) => e.id)).toEqual(['n1', 'q1', 'o3']);
  });

  it('pages over every row when threading is off', () => {
    const pages = viewerPages({
      emailId: 'q1', threadId: 'tq', list: LIST, threading: false,
    });
    expect(pages.map((e) => e.id)).toEqual(['n1', 'q2', 'q1', 'o3']);
  });

  it('does not follow the list once taken, so new mail cannot shift the page (B5)', () => {
    const list = [...LIST];
    const pages = viewerPages({
      emailId: 'q2', threadId: 'tq', list, threading: false,
    });
    list.unshift(row('new1'), row('new2'));
    expect(pages.map((e) => e.id)).toEqual(['n1', 'q2', 'q1', 'o3']);
    expect(pages.findIndex((e) => e.id === 'q2')).toBe(1);
  });

  it('pages over the ids another list handed over, using the store row when there is one', () => {
    const pages = viewerPages({
      emailId: 'u1', threadId: 't-u1', emailIds: ['u1', 'o3'],
      list: LIST, threading: true,
    });
    expect(pages).toEqual([{ id: 'u1', threadId: 't-u1' }, LIST[3]]);
  });

  it('is a single page when opened with a single emailId from notification tap', () => {
    const pages = viewerPages({
      emailId: 'q2', threadId: 'tq', emailIds: ['q2'],
      list: LIST, threading: true,
    });
    expect(pages).toEqual([LIST[1]]);
  });

  it('is a single page for a message the list does not hold', () => {
    const pages = viewerPages({
      emailId: 'm9', threadId: 't9', list: LIST, threading: true,
    });
    expect(pages).toEqual([{ id: 'm9', threadId: 't9' }]);
  });

  it('pages over nothing of a list of another account (B3)', () => {
    // The caller hands over only the rows of the message's account.
    const opened = viewerPages({
      emailId: 'q1', threadId: 'tq', list: [], threading: true,
    });
    expect(opened).toEqual([{ id: 'q1', threadId: 'tq' }]);

    const handed = viewerPages({
      emailId: 'o3', threadId: 't-o3', emailIds: ['o3'],
      list: [], threading: true,
    });
    expect(handed).toEqual([{ id: 'o3', threadId: 't-o3' }]);
  });
});

describe('viewerInstance', () => {
  it('keeps the instance while the params stay the same', () => {
    const params = { emailId: 'e1' };
    const first = viewerInstance(null, params);
    expect(viewerInstance(first, params)).toBe(first);
  });

  it('starts a new instance for every new open, even of the same message', () => {
    const first = viewerInstance(null, { emailId: 'e1' });
    const other = viewerInstance(first, { emailId: 'e2', jmapAccountId: 'group' });
    const again = viewerInstance(other, { emailId: 'e2', jmapAccountId: 'group' });

    expect(other.key).not.toBe(first.key);
    expect(other.key).toContain('group|e2');
    expect(again.key).not.toBe(other.key);
  });
});

describe('pageAfterScroll', () => {
  it('follows a page the user swiped to', () => {
    expect(pageAfterScroll({ settling: false, offset: 750, pageWidth: 375, count: 10 })).toBe(2);
  });

  it('follows a page reached without a touch, such as with a keyboard', () => {
    expect(pageAfterScroll({ settling: false, offset: 1125, pageWidth: 375, count: 10 })).toBe(3);
  });

  it('ignores the offset the system moved while the window was resized', () => {
    expect(pageAfterScroll({ settling: true, offset: 3375, pageWidth: 375, count: 10 })).toBeNull();
  });

  it('stays within the pages', () => {
    expect(pageAfterScroll({ settling: false, offset: 99999, pageWidth: 375, count: 10 })).toBe(9);
    expect(pageAfterScroll({ settling: false, offset: -40, pageWidth: 375, count: 10 })).toBe(0);
    expect(pageAfterScroll({ settling: false, offset: 0, pageWidth: 0, count: 10 })).toBeNull();
  });

  it('maps between logical and visual page indices in RTL', () => {
    expect(visualPageIndex(0, 5, false)).toBe(0);
    expect(visualPageIndex(0, 5, true)).toBe(4);
    expect(visualPageIndex(4, 5, true)).toBe(0);
    expect(visualPageIndex(1, 5, true)).toBe(3);
    expect(logicalPageIndex(4, 5, true)).toBe(0);
    expect(logicalPageIndex(0, 5, true)).toBe(4);
    expect(logicalPageIndex(2, 5, false)).toBe(2);
    expect(visualPageIndex(0, 0, true)).toBe(0);
    expect(logicalPageIndex(0, 0, true)).toBe(0);
  });

  it('inverts scroll offset back to the logical index when rtl is true', () => {
    expect(pageAfterScroll({ settling: false, offset: 0, pageWidth: 375, count: 4, rtl: true })).toBe(3);
    expect(pageAfterScroll({ settling: false, offset: 1125, pageWidth: 375, count: 4, rtl: true })).toBe(0);
    expect(pageAfterScroll({ settling: false, offset: 750, pageWidth: 375, count: 4, rtl: true })).toBe(1);
    expect(pageAfterScroll({ settling: false, offset: 750, pageWidth: 375, count: 4, rtl: false })).toBe(2);
  });
});

describe('pagerWindow (#243)', () => {
  const list = [row('m0'), row('m1'), row('m2'), row('m3')];

  it('handles empty and single-page lists', () => {
    expect(pagerWindow([], 0, false)).toEqual({ pages: [], activeSlot: 0, logicalIndices: [] });
    expect(pagerWindow([list[0]], 0, true)).toEqual({ pages: [list[0]], activeSlot: 0, logicalIndices: [0] });
  });

  it('keeps at most 3 pages in visual LTR order for LTR and RTL', () => {
    expect(pagerWindow(list, 0, false)).toEqual({ pages: [list[0], list[1]], activeSlot: 0, logicalIndices: [0, 1] });
    expect(pagerWindow(list, 2, false)).toEqual({ pages: [list[1], list[2], list[3]], activeSlot: 1, logicalIndices: [1, 2, 3] });
    expect(pagerWindow(list, 3, false)).toEqual({ pages: [list[2], list[3]], activeSlot: 1, logicalIndices: [2, 3] });

    expect(pagerWindow(list, 0, true)).toEqual({ pages: [list[1], list[0]], activeSlot: 1, logicalIndices: [1, 0] });
    expect(pagerWindow(list, 2, true)).toEqual({ pages: [list[3], list[2], list[1]], activeSlot: 1, logicalIndices: [3, 2, 1] });
    expect(pagerWindow(list, 3, true)).toEqual({ pages: [list[3], list[2]], activeSlot: 0, logicalIndices: [3, 2] });
  });
});

describe('viewerPages for a message whose conversation shows a newer row', () => {
  const list = [
    { id: 'X', threadId: 'TX' },
    { id: 'NEW', threadId: 'T1' },
    { id: 'Y', threadId: 'TY' },
  ] as Email[];

  it('opens the linked message in its conversation\'s place, with the other rows around it', () => {
    const pages = viewerPages({ emailId: 'OLD', threadId: 'T1', list, threading: true });
    expect(pages.map((p) => p.id)).toEqual(['X', 'OLD', 'Y']);
  });

  it('opens it on its own when each message has its own row', () => {
    const pages = viewerPages({ emailId: 'OLD', threadId: 'T1', list, threading: false });
    expect(pages.map((p) => p.id)).toEqual(['OLD']);
  });
});
