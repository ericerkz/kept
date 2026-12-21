export type UserRole = 'admin' | 'user'
export type UserTheme = 'dark' | 'light'

export interface UserI {
    id?: number
    username: string
    displayName: string
    role: UserRole
    theme: UserTheme
    defaultNoteColor?: string
    followSystemTheme?: boolean
    language?: string
    languagePreferencesSupported?: boolean
    avatarDataUrl: string
    avatarPreset: string
    inheritSharedLabels?: boolean
    inheritSharedBinders?: boolean
    showPastReminders?: boolean
    useTwentyFourHourTime?: boolean
    moveCompletedChecklistItemsToBottom?: boolean
    totpEnabled?: boolean
    hasBackupCodes?: boolean
    email?: string
    enabled?: boolean
    createdAt: string
    demoNotesCreatedAt?: string | null
}

export interface AuthSessionI {
    token: string
    id: number
    username: string
    displayName: string
    role: UserRole
    theme: UserTheme
    defaultNoteColor?: string
    followSystemTheme?: boolean
    language?: string
    languagePreferencesSupported?: boolean
    avatarDataUrl: string
    avatarPreset: string
    inheritSharedLabels?: boolean
    inheritSharedBinders?: boolean
    showPastReminders?: boolean
    useTwentyFourHourTime?: boolean
    moveCompletedChecklistItemsToBottom?: boolean
    totpEnabled?: boolean
    hasBackupCodes?: boolean
    demoNotesCreatedAt?: string | null
}

export interface ShareUserI {
    directShare?: boolean
    // Whether the note's owner lets this person edit it, or only view it (#138).
    access?: 'edit' | 'view'
    sharedViaBinder?: string
    binderAccess?: 'edit' | 'view'
    id: number
    username: string
    displayName: string
    avatarDataUrl: string
    avatarPreset: string
    shareCount: number
    online?: boolean
}
