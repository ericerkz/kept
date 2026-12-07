// Conflicted copies (#225). Saving stays last-write-wins; when two devices
// change a note before they sync, the version that loses is kept as a copy
// instead of disappearing.

// What a person sees of a note: its title, its body text and how many images
// it has. Markup and image addresses are left out, because the server may
// rewrite them without changing what the note says.
export function noteContentKey(note: { noteTitle?: unknown; noteBody?: unknown; images?: unknown } | null | undefined): string {
  if (!note) return '';
  const text = (value: unknown) => String(value ?? '')
    .replace(/<br\s*\/?>|<\/(?:div|p|li|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[​-‍﻿]/g, '')
    .replace(/\s+/g, ' ').trim();
  const images = Array.isArray(note.images) ? note.images.length : 0;
  return JSON.stringify([text(note.noteTitle), text(note.noteBody), images]);
}

// Fields that belong to the original note or to sync, not to a new copy.
const NOT_COPIED = ['id', 'syncId', 'ownerUserId', 'lastEditorUserId', 'collaborators', 'attachments', 'sharedOrganization', 'sharedBinder',
  'binderTargetId', 'encryptedContent', 'locked', 'lockSalt', 'lockHash', 'isDemo', 'pinned', 'archived', 'trashed', 'trashedAt',
  'createdAt', 'updatedAt', 'lwwPhysicalMs', 'lwwLogical', 'lwwDeviceId', 'lwwOperationId', 'sortOrder'];

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A new note holding the losing version: "❗" before its title, a line at the
// top explaining why it exists, and a marker the overview highlights.
export function conflictCopy(note: Record<string, any>, explanation: string): Record<string, any> {
  const copy: Record<string, any> = { ...note };
  for (const field of NOT_COPIED) delete copy[field];
  const title = String(note['noteTitle'] || '').trim();
  return {
    ...copy,
    noteTitle: title ? `❗ ${title}` : '❗',
    noteBody: `<div>⚠️ ${escapeHtml(explanation)}</div><div><br></div>${note['noteBody'] || ''}`,
    syncConflict: true
  };
}
