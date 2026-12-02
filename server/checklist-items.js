const { Parser } = require('htmlparser2');
const { newChecklistItemId } = require('../shared/checklist-merge');

// One checklist item changed on the server, against the note as stored now,
// for integrations and AI tools (#208). They used to read the whole list,
// change it and write it back, which could undo changes made in between.

const LIST_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const MAX_ROWS = 2000;
const listOf = item => (typeof item?.listId === 'string' && LIST_ID.test(item.listId) ? item.listId : 'default');

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

// Checklist blocks placed in the body: <div class="kept-checklist-anchor kept-list-ID">.
function checklistAnchors(html = '') {
  const ids = new Set();
  const parser = new Parser({ onopentag(tag, attrs) {
    const classes = String(attrs.class || '').split(/\s+/);
    if (tag !== 'div' || !classes.includes('kept-checklist-anchor')) return;
    const id = classes.find(name => name.startsWith('kept-list-'))?.slice(10) || 'default';
    if (LIST_ID.test(id)) ids.add(id);
  } });
  parser.write(String(html || ''));
  parser.end();
  return ids;
}

const checklistAnchor = id => `<div class="kept-checklist-anchor${id === 'default' ? '' : ` kept-list-${id}`}"></div>`;

/**
 * Applies one change to a note's checklist.
 * @param note      { checkBoxes, noteBody } as stored now
 * @param change    { action: 'add' | 'update' | 'move' | 'delete', itemId?, data?, done?, indentLevel?, beforeItemId?, listId? }
 *                  `data` is already-sanitised HTML.
 * @returns { checkBoxes, noteBody, item }
 */
function applyChecklistItemChange(note, change, { random } = {}) {
  const items = (Array.isArray(note.checkBoxes) ? note.checkBoxes : []).map(item => ({ ...item }));
  const anchors = checklistAnchors(note.noteBody);
  const lists = new Set([...anchors, ...items.map(listOf)]);
  const { action } = change;
  if (change.listId !== undefined && change.listId !== null && !LIST_ID.test(String(change.listId))) {
    throw failure(400, 'listId may contain only letters, numbers, - and _, up to 80 characters.');
  }
  if (change.indentLevel !== undefined && (!Number.isInteger(change.indentLevel) || change.indentLevel < 0 || change.indentLevel > 4)) {
    throw failure(400, 'indentLevel must be a whole number from 0 to 4.');
  }
  const findIndex = id => items.findIndex(item => Number(item.id) === Number(id));
  let destination, item;

  if (action === 'add') {
    if (typeof change.data !== 'string' || !change.data.trim()) throw failure(400, 'Text is required when adding an item.');
    if (change.listId == null && lists.size > 1) throw failure(400, 'Specify listId when adding to a note with more than one checklist.');
    if (items.length >= MAX_ROWS) throw failure(400, `A checklist supports at most ${MAX_ROWS} items.`);
    destination = change.listId ?? [...lists][0] ?? 'default';
    item = { id: newChecklistItemId(items.map(row => Number(row.id)), random), ...(destination === 'default' ? {} : { listId: destination }),
      data: change.data, done: !!change.done, indentLevel: change.indentLevel || 0 };
    if (change.beforeItemId != null) {
      const at = findIndex(change.beforeItemId);
      if (at < 0) throw failure(404, 'The item to insert before was not found.');
      if (listOf(items[at]) !== destination) throw failure(400, 'beforeItemId must belong to the same list.');
      items.splice(at, 0, item);
    } else {
      items.splice(items.findLastIndex(row => listOf(row) === destination) + 1 || items.length, 0, item);
    }
  } else {
    if (change.itemId === undefined || change.itemId === null) throw failure(400, 'itemId is required.');
    const index = findIndex(change.itemId);
    if (index < 0) throw failure(404, 'Checklist item not found.');
    if (action === 'delete') {
      [item] = items.splice(index, 1);
    } else if (action === 'update' || action === 'move') {
      if (change.data !== undefined && (typeof change.data !== 'string' || !change.data.trim())) throw failure(400, 'Text cannot be empty.');
      item = items[index];
      if (change.data !== undefined) item.data = change.data;
      if (change.done !== undefined) item.done = !!change.done;
      if (change.indentLevel !== undefined) item.indentLevel = change.indentLevel;
      const moving = action === 'move' || change.beforeItemId !== undefined || (change.listId != null && change.listId !== listOf(item));
      if (moving) {
        if (change.beforeItemId != null && Number(change.beforeItemId) === Number(item.id)) throw failure(400, 'An item cannot be moved before itself.');
        const before = change.beforeItemId == null ? null : items.find(row => Number(row.id) === Number(change.beforeItemId));
        if (change.beforeItemId != null && !before) throw failure(404, 'The item to move before was not found.');
        destination = change.listId ?? (before ? listOf(before) : listOf(item));
        if (before && listOf(before) !== destination) throw failure(400, 'beforeItemId must belong to the destination list.');
        items.splice(index, 1);
        if (destination === 'default') delete item.listId; else item.listId = destination;
        const target = before ? findIndex(before.id) : items.findLastIndex(row => listOf(row) === destination) + 1 || items.length;
        items.splice(target, 0, item);
      }
    } else {
      throw failure(400, 'action must be add, update, move or delete.');
    }
  }

  let noteBody = note.noteBody || '';
  if (destination && !lists.has(destination)) {
    // A new list goes after the body. Anchor older lists first so their place doesn't change.
    noteBody += [...lists, destination].filter(id => !anchors.has(id)).map(checklistAnchor).join('');
  }
  return { checkBoxes: items, noteBody, item };
}

module.exports = { applyChecklistItemChange, checklistAnchors, checklistAnchor };
