export interface TakeoutEntry { entryName: string; isDirectory: boolean; size: number; getData(): Promise<Uint8Array<ArrayBuffer>>; }
export interface KeepNoteFields {
  noteTitle: string; noteBody: string; bgColor: string; isCbox: boolean;
  checkBoxes: Array<{ id: number; data: string; done: boolean; indentLevel: number }>;
  labels: string[]; images: Array<{ name: string; mimeType: string; entry: TakeoutEntry }>;
  pinned: boolean; archived: boolean; createdAt: string; updatedAt: string; sortOrder: number;
}
export function readTakeoutEntries(reader: { getEntriesGenerator(): AsyncIterable<any> }, limits?: { maxEntries?: number; maxEntryBytes?: number; maxTotalBytes?: number }): Promise<TakeoutEntry[]>;
export function findKeepJsonEntries(entries: TakeoutEntry[], options?: { maxSamples?: number }): Promise<TakeoutEntry[]>;
export function filesByName(entries: TakeoutEntry[]): Map<string, TakeoutEntry>;
export function keptNoteFromKeep(note: any, files: Map<string, TakeoutEntry>, helpers: {
  sanitizeHtml(html: string): string; safeUrl(url: unknown): string; plainText(value: unknown): string; now?: string;
}): KeepNoteFields;
export function importedNoteFingerprint(note: { createdAt?: string; noteTitle?: string; noteBody?: string }): string;
