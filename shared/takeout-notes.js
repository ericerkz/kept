// Reading a Google Takeout ZIP of Google Keep notes. The server and the
// device-only app (#262) both use this, so an import gives the same notes.
const decode = bytes => new TextDecoder().decode(bytes);

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function limitError(message) {
  return Object.assign(new Error(message), { code: 'TAKEOUT_LIMIT', status: 400 });
}

// Bound output as it is decompressed. Checking a completed buffer's length is
// too late to stop a forged ZIP size or a compression bomb.
async function readTakeoutEntries(reader, {
  maxEntries = 100_000,
  maxEntryBytes = 250 * 1024 * 1024,
  maxTotalBytes = 10 * 1024 * 1024 * 1024
} = {}) {
  let totalExtracted = 0;
  const entries = [], seen = new Set();
  for await (const entry of reader.getEntriesGenerator()) {
    if (entries.length >= maxEntries) throw limitError('ZIP has too many entries.');
    const name = entry.filename.replace(/\\/g, '/');
    if (!name || name.length > 1024 || name.includes('\0') || name.startsWith('/') ||
        /^[A-Za-z]:/.test(name) || name.split('/').includes('..') || seen.has(name)) {
      throw limitError('ZIP contains an unsafe entry path or duplicate filename.');
    }
    seen.add(name);
    if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
      throw limitError('ZIP contains an invalid entry size.');
    }
    entries.push({
      entryName: name, isDirectory: entry.directory, size: entry.uncompressedSize,
      getData: async () => {
        const remaining = maxTotalBytes - totalExtracted;
        if (entry.uncompressedSize > maxEntryBytes || entry.uncompressedSize > remaining) {
          throw limitError('ZIP entry is too large or expands beyond the safe extraction limit.');
        }
        let size = 0;
        const chunks = [];
        await entry.getData(new WritableStream({ write(chunk) {
          size += chunk.length;
          totalExtracted += chunk.length;
          if (size > maxEntryBytes || size > entry.uncompressedSize || totalExtracted > maxTotalBytes) {
            throw limitError('ZIP entry is too large or expands beyond the safe extraction limit.');
          }
          chunks.push(new Uint8Array(chunk));
        } }));
        const data = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
        return data;
      }
    });
  }
  return entries;
}

function isKeepJsonEntry(entry) {
  return !entry.isDirectory && /(^|\/)(?:Takeout\/)?Keep\/[^/]+\.json$/i.test(entry.entryName);
}

// A Google Keep note is exported as NOTE.json next to NOTE.html.
function noteFiles(entries) {
  const folders = new Map();
  for (const entry of entries) {
    const match = !entry.isDirectory && /^(.*\/)?([^/]+)\.(json|html)$/i.exec(entry.entryName);
    if (!match) continue;
    const [, folder = '', name, extension] = match;
    if (!folders.has(folder)) folders.set(folder, { json: new Map(), html: new Set() });
    const files = folders.get(folder);
    if (extension.toLowerCase() === 'json') files.json.set(name, entry);
    else files.html.add(name);
  }
  return folders;
}

async function isKeepNote(entry) {
  let note;
  try { note = JSON.parse(decode(await entry.getData())); }
  catch (error) {
    if (error?.code === 'TAKEOUT_LIMIT') throw error;
    return false;
  }
  return !!note && typeof note === 'object' && !Array.isArray(note) &&
    ('textContent' in note || 'listContent' in note) && 'userEditedTimestampUsec' in note;
}

// Takeout names the Keep folder in the account's language (for example
// "Google Notizen" in German). Prefer a folder named Keep, otherwise find the
// folder by its contents: paired NOTE.json/NOTE.html files with Keep note fields.
async function findKeepJsonEntries(entries, { maxSamples = 3 } = {}) {
  const named = entries.filter(isKeepJsonEntry);
  if (named.length) return named;
  const found = [];
  for (const { json, html } of noteFiles(entries).values()) {
    const samples = [...json.keys()].filter(name => html.has(name)).slice(0, maxSamples);
    for (const name of samples) {
      if (await isKeepNote(json.get(name))) {
        found.push(...json.values());
        break;
      }
    }
  }
  return found;
}

const KEEP_COLOR_MAP = {
  DEFAULT: '', WHITE: '', GRAY: '',
  RED: '#f8c7c0', ORANGE: '#fddcbb', YELLOW: '#fff8b8',
  GREEN: '#ccff90', TEAL: '#e6f4d7', BLUE: '#d2e3fc',
  CERULEAN: '#cbf0f8', PURPLE: '#d7aefb', PINK: '#fdcfe8',
  BROWN: '#fddcbb',
};

function keepListText(item) {
  return String(item?.text ?? item?.title ?? item?.data ?? item?.name ?? '');
}

// Keep in sync with MAX_INDENT_LEVEL in src/app/utils/checkbox-indent.ts.
const MAX_CHECKBOX_INDENT_LEVEL = 3;

function keepListIndentFromValue(value) {
  if (value === true) return 1;
  const numeric = Math.floor(Number(value));
  if (!Number.isFinite(numeric) || numeric < 1) return 0;
  return Math.min(numeric, MAX_CHECKBOX_INDENT_LEVEL);
}

function keepListIndentLevel(item, fallbackLevel = 0) {
  const explicitKeys = [
    'indentLevel',
    'indentationLevel',
    'indent',
    'level',
    'depth',
    'nestingLevel',
    'childLevel'
  ];
  for (const key of explicitKeys) {
    if (item && item[key] !== undefined && item[key] !== null) {
      return keepListIndentFromValue(item[key]);
    }
  }

  const nestedLevel = Math.max(keepListIndentFromValue(fallbackLevel), 1);

  const parentKeys = ['parentId', 'parentItemId', 'parentListItemId', 'superListItemId', 'parent'];
  if (parentKeys.some(key => item && item[key] !== undefined && item[key] !== null && item[key] !== '')) return nestedLevel;

  const text = keepListText(item);
  if (/^(?:\t| {2,}|\u00a0{2,})/.test(text)) return nestedLevel;

  return keepListIndentFromValue(fallbackLevel);
}

function keepListChildren(item) {
  for (const key of ['children', 'childItems', 'subitems', 'subItems', 'items', 'listContent']) {
    if (Array.isArray(item?.[key]) && item[key].length) return item[key];
  }
  return [];
}

function importedKeepChecklistItems(listContent, fallbackLevel = 0, state = { nextId: 0 }) {
  const checkBoxes = [];
  if (!Array.isArray(listContent)) return checkBoxes;

  for (const item of listContent) {
    const rawText = keepListText(item);
    const indentLevel = keepListIndentLevel(item, fallbackLevel);
    checkBoxes.push({
      id: state.nextId++,
      data: escapeHtml(rawText.replace(/^(?:\t| {2,}|\u00a0{2,})/, '')),
      done: !!(item?.isChecked ?? item?.checked ?? item?.done),
      indentLevel
    });

    const children = keepListChildren(item);
    if (children.length) {
      checkBoxes.push(...importedKeepChecklistItems(children, indentLevel + 1, state));
    }
  }

  return checkBoxes;
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'];
const fileName = value => String(value || '').split(/[\\/]/).pop();

function filesByName(entries) {
  return new Map(entries.filter(entry => !entry.isDirectory).map(entry => [fileName(entry.entryName), entry]));
}

// Takeout can list a photo as .jpeg when the file in the ZIP is .jpg.
function attachedFile(files, name) {
  const exact = files.get(name);
  if (exact || !/\.jpe?g$/i.test(name)) return exact;
  const base = name.replace(/\.jpe?g$/i, '');
  return ['.jpg', '.jpeg', '.JPG', '.JPEG'].map(extension => files.get(base + extension)).find(Boolean);
}

/** A Keep note as Kept's fields. `images` are the ZIP's files, for the caller to store. */
function keptNoteFromKeep(note, files, { sanitizeHtml, safeUrl, plainText, now = new Date().toISOString() }) {
  let noteBody = '';
  if (note.textContent) {
    noteBody = String(note.textContent)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');
  }
  const links = (Array.isArray(note.annotations) ? note.annotations : [])
    .filter(annotation => annotation?.url)
    .map(annotation => `<a href="${escapeHtml(safeUrl(annotation.url))}" target="_blank" rel="noopener">${escapeHtml(annotation.title || annotation.url)}</a>`)
    .join('<br>');
  if (links) noteBody = noteBody ? `${noteBody}<br>${links}` : links;

  const labels = new Map();
  for (const label of Array.isArray(note.labels) ? note.labels : []) {
    const name = String(label?.name || '').trim();
    if (name && !labels.has(name.toLowerCase())) labels.set(name.toLowerCase(), name);
  }
  const images = [];
  for (const attachment of Array.isArray(note.attachments) ? note.attachments : []) {
    const mimeType = String(attachment?.mimetype || '').toLowerCase();
    const name = fileName(attachment?.filePath);
    const entry = IMAGE_TYPES.includes(mimeType) && attachedFile(files, name);
    if (entry) images.push({ name, mimeType, entry });
  }
  const isCbox = !!note.listContent?.length;
  const createdAt = note.createdTimestampUsec ? new Date(note.createdTimestampUsec / 1000).toISOString() : now;
  const updatedAt = note.userEditedTimestampUsec ? new Date(note.userEditedTimestampUsec / 1000).toISOString() : now;
  return {
    noteTitle: escapeHtml(plainText(note.title || '')),
    noteBody: sanitizeHtml(noteBody),
    bgColor: KEEP_COLOR_MAP[note.color] ?? '',
    isCbox,
    checkBoxes: isCbox ? importedKeepChecklistItems(note.listContent) : [],
    labels: [...labels.values()],
    images,
    // Google Keep Takeout uses `isPinned`; older or third-party exports
    // sometimes use `pinned`. Accept either to avoid silently dropping pins.
    pinned: !!(note.isPinned || note.pinned),
    archived: !!(note.isArchived || note.archived),
    createdAt,
    updatedAt,
    // Keep imported notes in their original Keep recency order instead of
    // treating the import itself as the note date.
    sortOrder: new Date(updatedAt).getTime() || Date.now()
  };
}

// Recognizes a note that's already here, so importing the same export again
// doesn't double everything. Google keeps these stable across re-exports.
function importedNoteFingerprint(note) {
  return `${note.createdAt}|${(note.noteTitle || '').slice(0, 200)}|${(note.noteBody || '').slice(0, 200)}`;
}

module.exports = { readTakeoutEntries, findKeepJsonEntries, filesByName, keptNoteFromKeep, importedNoteFingerprint };
