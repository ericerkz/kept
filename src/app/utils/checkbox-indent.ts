/**
 * Checklist rows can be nested up to MAX_INDENT_LEVEL levels deep. A row may
 * never be more than one level deeper than the row above it.
 * Keep in sync with MAX_CHECKBOX_INDENT_LEVEL in shared/takeout-notes.js.
 */
export const MAX_INDENT_LEVEL = 3;

type IndentableI = { indentLevel?: number; listId?: string; done?: boolean };
const sameList = (a?: IndentableI, b?: IndentableI) => (a?.listId || 'default') === (b?.listId || 'default');

/** Nesting edits follow the displayed section when completed rows move down. */
export type IndentOptions = { separateDone?: boolean };
const sameSection = (a: IndentableI | undefined, b: IndentableI | undefined, options?: IndentOptions) =>
  !options?.separateDone || !!a?.done === !!b?.done;

export function normalizeIndentLevel(value: unknown): number {
  const level = Math.floor(Number(value));
  if (!Number.isFinite(level) || level < 1) return 0;
  return Math.min(level, MAX_INDENT_LEVEL);
}

/** Deepest level the row at `index` is allowed to reach. */
export function maxIndentLevelAt(items: IndentableI[], index: number): number {
  const above = index > 0 && sameList(items[index], items[index - 1]) ? items[index - 1] : undefined;
  if (!above) return 0;
  return Math.min(normalizeIndentLevel(above.indentLevel) + 1, MAX_INDENT_LEVEL);
}

/** Clamp rows against the stored tree; completion never changes parentage. */
export function normalizeIndentLevels<T extends IndentableI>(items: T[]): T[] {
  const normalized: T[] = [];
  for (const item of items) {
    const currentLevel = normalizeIndentLevel(item?.indentLevel);
    normalized.push(item);
    const index = normalized.length - 1;
    const nextLevel = Math.min(currentLevel, maxIndentLevelAt(normalized, index));
    if (currentLevel !== nextLevel) normalized[index] = { ...item, indentLevel: nextLevel };
  }
  return normalized;
}

/** Indexes of the stored subtree, including children in the other section. */
export function descendantIndexes(items: IndentableI[], index: number): number[] {
  if (index < 0 || !items[index]) return [];
  const level = normalizeIndentLevel(items[index].indentLevel);
  const indexes: number[] = [];
  for (let i = index + 1; i < items.length; i++) {
    if (!sameList(items[index], items[i]) || normalizeIndentLevel(items[i].indentLevel) <= level) break;
    indexes.push(i);
  }
  return indexes;
}

/** Indentation rendered in the row's section, without changing its stored parent. */
export function displayedIndentLevelAt(items: IndentableI[], index: number, options?: IndentOptions): number {
  if (!items[index]) return 0;
  const section = items.slice(0, index + 1).filter(item => sameList(item, items[index]) && sameSection(item, items[index], options));
  return normalizeIndentLevel(normalizeIndentLevels(section).at(-1)?.indentLevel);
}

/**
 * An explicit nesting edit follows the visible rows, but stores a contiguous
 * subtree. Completion only changes flags afterwards; it must never reinterpret
 * a child's parent from whichever section happens to be visible at that moment.
 * Returns the original array for a no-op, and never mutates its input.
 */
export function reindentChecklistItems<T extends IndentableI>(items: T[], index: number, indentLevel: number, options?: IndentOptions): T[] {
  if (!items[index]) return items;
  const visible = items.map((item, i) => ({ item, index: i }))
    .filter(row => sameList(row.item, items[index]) && sameSection(row.item, items[index], options));
  const position = visible.findIndex(row => row.index === index);
  const shown = normalizeIndentLevels(visible.map(row => row.item));
  const nextLevel = Math.min(normalizeIndentLevel(indentLevel), maxIndentLevelAt(shown, position));
  if (nextLevel === normalizeIndentLevel(shown[position]?.indentLevel)) return items;

  let parentIndex = -1;
  if (nextLevel > 0) {
    for (let i = position - 1; i >= 0; i--) {
      if (normalizeIndentLevel(shown[i].indentLevel) === nextLevel - 1) {
        parentIndex = visible[i].index;
        break;
      }
    }
  }
  const storedLevel = parentIndex < 0 ? 0 : normalizeIndentLevel(items[parentIndex].indentLevel) + 1;
  if (storedLevel > MAX_INDENT_LEVEL) return items;
  const delta = storedLevel - normalizeIndentLevel(items[index].indentLevel);
  const end = descendantIndexes(items, index).at(-1) ?? index;
  const moved = items.slice(index, end + 1).map(item => ({
    ...item, indentLevel: normalizeIndentLevel(normalizeIndentLevel(item.indentLevel) + delta)
  }));

  // A root being outdented goes after the old ancestor's remaining children,
  // so following siblings don't accidentally become children of the moved row.
  let anchorIndex = parentIndex;
  if (anchorIndex < 0) {
    anchorIndex = index;
    for (let i = index - 1; i >= 0 && sameList(items[i], items[index]); i--) {
      if (normalizeIndentLevel(items[i].indentLevel) < normalizeIndentLevel(items[anchorIndex].indentLevel)) anchorIndex = i;
      if (normalizeIndentLevel(items[anchorIndex].indentLevel) === 0) break;
    }
  }
  const anchorEnd = descendantIndexes(items, anchorIndex).at(-1) ?? anchorIndex;
  const remaining = items.filter((_, i) => i < index || i > end);
  const insertAt = anchorEnd + 1 - (anchorEnd >= index ? moved.length : 0);
  remaining.splice(insertAt, 0, ...moved);
  return remaining;
}
