// Checklist items in a note, merged item by item (#208).
//
// A note is saved as a whole, so an app saving from a copy that predates an
// item added elsewhere (another person, an integration) used to delete that
// item. A save now carries the checklist it started from (`base`), and the
// three copies are merged:
// - items added on either side since the base are kept;
// - items deleted on either side are removed;
// - for items both kept, each field (text, ticked, indent, list) takes the
//   side that changed it, or the winning side when both did.
// - an item new since the base that both sides have is one item, unless it has
//   an old-style small ID with different text there (see below).
// The server applies this to saves, and the apps use it to show items added
// elsewhere while their own edit is still waiting to sync.

const ITEM_FIELDS = ['data', 'done', 'indentLevel', 'listId'];

// New items get a large random ID rather than "highest + 1", so two devices
// adding items at once don't pick the same one. Below 2^52, so older apps
// that still add 1 to the highest ID stay within JavaScript's safe integers.
const MIN_RANDOM_ID = 2 ** 40;
const MAX_RANDOM_ID = 2 ** 52;

function newChecklistItemId(taken = [], random = Math.random) {
  const used = new Set(Array.from(taken, Number));
  for (;;) {
    const id = MIN_RANDOM_ID + Math.floor(random() * (MAX_RANDOM_ID - MIN_RANDOM_ID));
    if (!used.has(id)) return id;
  }
}

const same = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const itemId = item => (item && Number.isSafeInteger(Number(item.id)) ? Number(item.id) : null);
const byId = items => new Map(items.map(item => [itemId(item), item]).filter(([id]) => id !== null));

// Did this side move any of the shared items relative to each other?
function reordered(list, base, keep) {
  const order = items => items.map(itemId).filter(id => keep.has(id));
  return !same(order(list), order(base));
}

/**
 * @param current  the checklist stored now
 * @param incoming the checklist being saved
 * @param base     the checklist the incoming save started from
 * @param options  incomingWins: whether the incoming save wins a field both sides changed
 * @returns { checkBoxes, renamed } or null when there's no base (older apps keep whole-note saves)
 */
function mergeChecklists(current, incoming, base, { incomingWins = true, random } = {}) {
  if (!Array.isArray(base) || !Array.isArray(incoming)) return null;
  current = Array.isArray(current) ? current : [];
  const B = byId(base), C = byId(current), I = byId(incoming);
  const taken = new Set([...B.keys(), ...C.keys(), ...I.keys()]);
  const merged = new Map();
  const renamed = new Map(); // incoming ID -> new ID, when two different items share an ID

  // Items both sides kept from the base: field by field. A deletion on either side wins.
  for (const [id, before] of B) {
    const stored = C.get(id), edited = I.get(id);
    if (!stored || !edited) continue;
    const item = { ...stored };
    for (const field of ITEM_FIELDS) {
      const editedChanged = !same(edited[field], before[field]);
      const storedChanged = !same(stored[field], before[field]);
      if (editedChanged && (!storedChanged || incomingWins)) {
        if (edited[field] === undefined) delete item[field];
        else item[field] = edited[field];
      }
    }
    merged.set(id, item);
  }
  // Added since the base, on either side.
  for (const [id, item] of C) if (!B.has(id)) merged.set(id, item);
  for (const [id, item] of I) {
    if (B.has(id)) continue;
    const stored = C.get(id);
    if (!stored) merged.set(id, item);
    // The same item, sent again or edited since. Saves waiting to sync
    // all carry the base of the first one, so each later autosave of an item
    // typed then arrives with the text so far (#251). Random IDs don't clash,
    // so a matching one is the same item.
    else if (same(stored.data, item.data) || id >= MIN_RANDOM_ID) merged.set(id, incomingWins ? { ...stored, ...item } : stored);
    else {
      // Older apps number new items "highest + 1", so two of them adding an
      // item at once can pick the same ID for different items: keep both.
      const fresh = newChecklistItemId(taken, random);
      taken.add(fresh);
      renamed.set(id, fresh);
      merged.set(fresh, { ...item, id: fresh });
    }
  }

  // Order: the incoming order if it rearranged shared items (unless the stored
  // copy did too and wins), otherwise the stored order. Items only the other
  // side has go after the item they followed there.
  const shared = new Set([...merged.keys()].filter(id => C.has(id) && I.has(id) && B.has(id)));
  const incomingFirst = reordered(incoming, base, shared) && (incomingWins || !reordered(current, base, shared));
  const finalId = (item, fromIncoming) => (fromIncoming && renamed.has(itemId(item)) ? renamed.get(itemId(item)) : itemId(item));
  const primary = incomingFirst ? incoming : current, secondary = incomingFirst ? current : incoming;
  const order = [];
  for (const item of primary) {
    const id = finalId(item, incomingFirst);
    if (merged.has(id) && !order.includes(id)) order.push(id);
  }
  secondary.forEach((item, index) => {
    const id = finalId(item, !incomingFirst);
    if (!merged.has(id) || order.includes(id)) return;
    let at = -1;
    for (let k = index - 1; k >= 0 && at < 0; k--) at = order.indexOf(finalId(secondary[k], !incomingFirst));
    order.splice(at + 1, 0, id);
  });
  for (const id of merged.keys()) if (!order.includes(id)) order.push(id);
  return { checkBoxes: order.map(id => merged.get(id)), renamed };
}

module.exports = { mergeChecklists, newChecklistItemId, MIN_RANDOM_ID, MAX_RANDOM_ID };
