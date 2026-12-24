export type QuickAction =
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'delete'
  | 'archive'
  | 'markUnread'
  | 'star'
  | 'move'
  | 'spam'
  | 'tag';

export type ReaderBarSlot = QuickAction | 'prev' | 'next' | 'none';

export const REPLY_QUICK_ACTIONS: QuickAction[] = ['reply', 'replyAll', 'forward'];

const ALL_QUICK_ACTIONS: QuickAction[] = [
  'reply',
  'replyAll',
  'forward',
  'delete',
  'archive',
  'markUnread',
  'star',
  'move',
  'spam',
  'tag',
];

export const READER_BAR_CHOICES: ReaderBarSlot[] = ['none', 'prev', 'next', ...ALL_QUICK_ACTIONS];

const READER_BAR_SIZE = 5;

export const DEFAULT_READER_BAR: ReaderBarSlot[] = ['prev', ...REPLY_QUICK_ACTIONS, 'next'];

export function normalizeReaderBar(value: unknown): ReaderBarSlot[] {
  if (!Array.isArray(value)) return [...DEFAULT_READER_BAR];
  const slots: unknown[] = value.length === 3 ? ['prev', ...value, 'next'] : value;
  if (slots.length !== READER_BAR_SIZE) return [...DEFAULT_READER_BAR];
  const seen = new Set<ReaderBarSlot>();
  return slots.map((a): ReaderBarSlot => {
    const slot = a as ReaderBarSlot;
    if (!READER_BAR_CHOICES.includes(slot) || seen.has(slot)) return 'none';
    seen.add(slot);
    return slot;
  });
}

export function assignReaderBarSlot(slots: readonly ReaderBarSlot[], index: number, value: ReaderBarSlot): ReaderBarSlot[] {
  const next = [...slots];
  const existing = value === 'none' ? -1 : next.indexOf(value);
  if (existing !== -1 && existing !== index) next[existing] = next[index];
  next[index] = value;
  return next;
}

export function readerBarShown(slots: readonly ReaderBarSlot[], paged: boolean): ReaderBarSlot[] {
  const shown = paged ? [...slots] : slots.filter((s) => s !== 'prev' && s !== 'next');
  return shown.some((s) => s !== 'none') ? shown : [];
}

export type ReaderToolbarOption = 'archive' | 'move' | 'spam' | 'markUnread';

const TOOLBAR_KEEP_ORDER: ReaderToolbarOption[] = ['archive', 'markUnread', 'move', 'spam'];
const TOOLBAR_FIXED_BUTTONS = 2;
export const TOOLBAR_ACTION_MIN = 48;

export function readerToolbarOptions(available: readonly ReaderToolbarOption[], relocated: number, width: number): ReaderToolbarOption[] {
  if (relocated === 0) return [...available];
  const room = Math.max(0, Math.floor(width / TOOLBAR_ACTION_MIN) - TOOLBAR_FIXED_BUTTONS - relocated);
  const kept = TOOLBAR_KEEP_ORDER.filter((a) => available.includes(a)).slice(0, room);
  return available.filter((a) => kept.includes(a));
}

export function toolbarActionMaxWidth(relocated: number, buttons: number, width: number): number | undefined {
  return relocated === 0 ? undefined : Math.floor(width / buttons);
}
