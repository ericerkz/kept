import { LabelI } from './labels';
import { ShareUserI } from './users';

export interface SharedNoteOrganization {
    ownerLabels: LabelI[]
    ownerBinder: string
    personalLabels: LabelI[]
    personalBinder: string
}

export interface NoteI {
    binderTargetId?: number
    sharedOrganization?: SharedNoteOrganization
    sharedBinder?: { id: number; name: string; ownerUserId: number; ownerDisplayName: string; ownerUsername: string }
    id?: number
    syncId?: string
    ownerUserId?: number
    // Shared with this person as view only (#138).
    viewOnly?: boolean
    ownerDisplayName?: string
    ownerUsername?: string
    ownerAvatarDataUrl?: string
    ownerAvatarPreset?: string
    noteTitle: string
    noteBody?: string
    searchText?: string
    previewText?: string
    linkPreviews?: boolean
    linkCount?: number
    nextCursor?: string
    isCardPreview?: boolean
    // A version of a note kept because another device's edit replaced it (#225).
    syncConflict?: boolean
    hasMoreImages?: boolean
    hasAttachments?: boolean
    attachmentCount?: number
    pinned: boolean
    bgColor: string
    bgImage: string
    pattern?: string | null
    checkBoxes?: CheckboxI[]
    images?: NoteImageI[]
    attachments?: NoteAttachmentI[]
    isCbox: boolean
    labels: LabelI[]
    binder?: string
    locked?: boolean
    lockSalt?: string
    lockHash?: string
    // AES-GCM envelope for an encrypted locked note (see utils/note-crypto.ts).
    encryptedContent?: string
    completedChecklistCollapsed?: boolean
    archived: boolean
    trashed: boolean
    trashedAt?: string
    sortOrder?: number
    createdAt?: string
    updatedAt?: string
    lwwPhysicalMs?: number
    lwwLogical?: number
    lwwDeviceId?: string
    lwwOperationId?: string
    ownerOnline?: boolean
    lastEditorUserId?: number
    lastEditorDisplayName?: string
    collaborators?: ShareUserI[]
    isDemo?: boolean
}

export interface NoteImageI {
    id: string
    dataUrl: string
    name: string
    placement: 'top' | 'bottom'
}

export interface NoteAttachmentI {
    id: number
    syncId?: string
    noteId?: number
    originalName: string
    fileSize: number
    mimeType: string
    uploadedAt: string
    // A decrypted view of an encrypted note's file (issue #27); the stored
    // attachment row is an `encrypted.keptenc` blob.
    encrypted?: boolean
    lwwPhysicalMs?: number
    lwwLogical?: number
    lwwDeviceId?: string
    lwwOperationId?: string
}

export interface CheckboxI {
    listId?: string
    done: boolean,
    data: any,
    id: number
    indentLevel?: number
}

export type UpdateKeyI = {
    [key in keyof NoteI]?: any
}

export interface NoteModelI {
    id: number
    pinned: NoteI[]
    unpinned: NoteI[]
    all: NoteI[]
    db: {
        add(data: NoteI): Promise<number>
        update(data: NoteI): Promise<void>
        updateKey(object: UpdateKeyI): Promise<void>
        updateAllLabels(labelId: number, labelValue: string): Promise<void>
        uploadImage(file: File): Promise<{ url: string, name: string }>
        uploadAttachment(noteId: number, file: File): Promise<NoteAttachmentI>
        deleteAttachment(noteId: number, attachmentId: number): Promise<void>
        downloadAttachment(attachment: NoteAttachmentI): Promise<void>
        get(): Promise<NoteI>
        listShareUsers(): Promise<ShareUserI[]>
        getCollaborators(): Promise<ShareUserI[]>
        updateCollaborators(userIds: number[]): Promise<ShareUserI[]>
        moveBinder(id: number, target: {binderId?: number | null; binderName?: string; binder?: string; sharedBinder?: NoteI['sharedBinder']}): Promise<void>
        reorder(ids: number[], movedId?: number): Promise<void>
        clone(): Promise<void>
        delete(): Promise<void>
        trash(): Promise<void>
    }
}
