// Whether the template editor holds changes that closing it would drop.

export interface TemplateDraftFields {
  name: string;
  subject: string;
  body: string;
  category: string;
  isFavorite: boolean;
  isHTML?: boolean;
}

export function templateDraftChanged(opened: TemplateDraftFields | null, draft: TemplateDraftFields): boolean {
  if (!opened) return false;
  return opened.name !== draft.name
    || opened.subject !== draft.subject
    || opened.body !== draft.body
    || opened.category !== draft.category
    || opened.isFavorite !== draft.isFavorite
    || !!opened.isHTML !== !!draft.isHTML;
}
