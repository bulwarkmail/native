import { describe, expect, it } from 'vitest';
import {
  DEFAULT_READER_BAR,
  assignReaderBarSlot,
  normalizeReaderBar,
  readerBarShown,
  readerToolbarOptions,
  toolbarActionMaxWidth,
} from '../reader-bar';

describe('reader bottom bar', () => {
  it('starts as Prev, Reply, Reply All, Forward, Next', () => {
    expect(DEFAULT_READER_BAR).toEqual(['prev', 'reply', 'replyAll', 'forward', 'next']);
    expect(normalizeReaderBar(undefined)).toEqual(DEFAULT_READER_BAR);
    expect(normalizeReaderBar('bogus')).toEqual(DEFAULT_READER_BAR);
  });

  it('keeps the three actions someone picked before, between Prev and Next', () => {
    expect(normalizeReaderBar(['delete', 'archive', 'star'])).toEqual(['prev', 'delete', 'archive', 'star', 'next']);
    expect(normalizeReaderBar(['reply'])).toEqual(DEFAULT_READER_BAR);
  });

  it('lets any slot hold Prev, Next, an action or nothing', () => {
    expect(normalizeReaderBar(['delete', 'none', 'next', 'prev', 'none'])).toEqual(['delete', 'none', 'next', 'prev', 'none']);
    expect(normalizeReaderBar(['none', 'none', 'none', 'none', 'none'])).toEqual(['none', 'none', 'none', 'none', 'none']);
  });

  it('empties a slot that repeats another or holds an unknown action', () => {
    expect(normalizeReaderBar(['reply', 'reply', 'bogus', 'next', 'next'])).toEqual(['reply', 'none', 'none', 'next', 'none']);
  });

  it('swaps an action into a slot with the slot that already held it', () => {
    expect(assignReaderBarSlot(DEFAULT_READER_BAR, 0, 'next')).toEqual(['next', 'reply', 'replyAll', 'forward', 'prev']);
    expect(assignReaderBarSlot(DEFAULT_READER_BAR, 1, 'delete')).toEqual(['prev', 'delete', 'replyAll', 'forward', 'next']);
  });

  it('empties any number of slots', () => {
    const one = assignReaderBarSlot(DEFAULT_READER_BAR, 0, 'none');
    expect(one).toEqual(['none', 'reply', 'replyAll', 'forward', 'next']);
    expect(assignReaderBarSlot(one, 4, 'none')).toEqual(['none', 'reply', 'replyAll', 'forward', 'none']);
  });

  it('drops Prev and Next when there is no other message to go to', () => {
    expect(readerBarShown(DEFAULT_READER_BAR, true))
      .toEqual(['prev', 'reply', 'replyAll', 'forward', 'next']);
    expect(readerBarShown(DEFAULT_READER_BAR, false))
      .toEqual(['reply', 'replyAll', 'forward']);
  });

  it('keeps an empty slot as a gap so the other buttons stay where they were put', () => {
    expect(readerBarShown(['none', 'none', 'delete', 'none', 'none'], true))
      .toEqual(['none', 'none', 'delete', 'none', 'none']);
  });

  it('hides the bar when nothing is left in it', () => {
    expect(readerBarShown(['none', 'none', 'none', 'none', 'none'], true)).toEqual([]);
    expect(readerBarShown(['prev', 'none', 'none', 'none', 'next'], false)).toEqual([]);
  });

  it('keeps the whole phone toolbar while every reply action is in the bar', () => {
    expect(readerToolbarOptions(['archive', 'move', 'spam', 'markUnread'], 0, 320))
      .toEqual(['archive', 'move', 'spam', 'markUnread']);
  });

  it('makes room for moved reply actions by dropping what More also offers', () => {
    const all = ['archive', 'move', 'spam', 'markUnread'] as const;
    expect(readerToolbarOptions(all, 1, 330)).toEqual(['archive', 'move', 'markUnread']);
    expect(readerToolbarOptions(all, 2, 330)).toEqual(['archive', 'markUnread']);
    expect(readerToolbarOptions(all, 3, 330)).toEqual(['archive']);
    expect(readerToolbarOptions(all, 3, 240)).toEqual([]);
    expect(readerToolbarOptions(all, 3, 900)).toEqual([...all]);
  });

  it('caps long toolbar labels so More stays on screen once reply actions move up', () => {
    expect(toolbarActionMaxWidth(0, 6, 342)).toBeUndefined();
    expect(toolbarActionMaxWidth(1, 7, 342)).toBe(48);
    expect(toolbarActionMaxWidth(3, 5, 342)! * 5).toBeLessThanOrEqual(342);
  });
});
