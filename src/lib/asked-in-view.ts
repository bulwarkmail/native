import { useLocaleStore } from '../stores/locale-store';

/**
 * Another folder, search or account was opened while a question about the
 * rows of the first was up (a widget, a link and a notification can do that).
 */
export class ViewMovedError extends Error {
  constructor() {
    super(useLocaleStore.getState().t(
      'notifications.view_moved',
      'Not changed: another folder was opened in the meantime.',
    ));
    this.name = 'ViewMovedError';
  }
}

/**
 * The answer to a question about rows, good only for the list they were
 * picked in: message ids are unique within one account, so in another list
 * the same ids name other mail. After a yes with that list gone it throws,
 * and the caller says that nothing was changed.
 */
export async function askedInView(question: Promise<boolean>, stillShown: () => boolean): Promise<boolean> {
  if (!(await question)) return false;
  if (!stillShown()) throw new ViewMovedError();
  return true;
}
