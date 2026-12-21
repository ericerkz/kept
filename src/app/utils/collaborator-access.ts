import type { ShareUserI } from '../interfaces/users';

// Sharing a note as Edit or View (#138). New people can edit; the owner
// switches them to View. With a mouse each shared person's row has an
// Edit/View toggle; on touch screens tapping a shared person opens a short
// list of choices for them instead, which leaves the rows uncluttered.
export type CollaboratorAccess = 'edit' | 'view';

export function viewOnlyCollaboratorIds(users: ShareUserI[]) {
  return users.filter(user => user.access === 'view' && (!user.sharedViaBinder || user.directShare)).map(user => user.id);
}

// Someone with View on a binder the note is in. Broader access wins, so the
// owner can still let them edit this one note: Edit adds a direct share, and
// View removes it again, leaving the binder's View. Edit through a binder
// can't be lowered per note, so those rows stay locked.
export function isBinderViewer(user: ShareUserI | undefined) {
  return !!user?.sharedViaBinder && user.binderAccess === 'view';
}

export function binderViewerAccess(selectedIds: number[], viewOnlyIds: number[], userId: number): CollaboratorAccess {
  return selectedIds.includes(userId) && !viewOnlyIds.includes(userId) ? 'edit' : 'view';
}

export function withBinderViewerAccess(selectedIds: number[], viewOnlyIds: number[], userId: number, access: CollaboratorAccess) {
  const others = selectedIds.filter(id => id !== userId);
  return {
    selectedIds: access === 'edit' ? [...others, userId] : others,
    viewOnlyIds: viewOnlyIds.filter(id => id !== userId)
  };
}

export function usesCollaboratorAccessSheet() {
  return typeof window === 'undefined' || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
}
