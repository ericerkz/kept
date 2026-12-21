import type { ShareUserI } from '../interfaces/users';

// Sharing a note as Edit or View (#138). New people can edit; the owner
// switches them to View. With a mouse each shared person's row has an
// Edit/View toggle; on touch screens tapping a shared person opens a short
// list of choices for them instead, which leaves the rows uncluttered.
export type CollaboratorAccess = 'edit' | 'view';

export function viewOnlyCollaboratorIds(users: ShareUserI[]) {
  return users.filter(user => user.access === 'view' && !user.sharedViaBinder).map(user => user.id);
}

export function usesCollaboratorAccessSheet() {
  return typeof window === 'undefined' || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
}
