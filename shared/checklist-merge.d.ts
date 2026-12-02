export interface MergeableChecklistItem { id: number; data?: any; done?: boolean; indentLevel?: number; listId?: string; [key: string]: any }
export function mergeChecklists<T extends MergeableChecklistItem>(current: T[] | undefined, incoming: T[], base: T[] | undefined,
  options?: { incomingWins?: boolean; random?: () => number }): { checkBoxes: T[]; renamed: Map<number, number> } | null;
export function newChecklistItemId(taken?: Iterable<number>, random?: () => number): number;
export const MIN_RANDOM_ID: number;
export const MAX_RANDOM_ID: number;
