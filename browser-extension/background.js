// Save to Kept: opens your Kept server's quick add link, /new#title=…&text=…&url=…,
// in a small window. Kept saves it as a new note, already signed in, says so
// and closes the window, unless you move the mouse in it or type, to add to the
// note. The extension never talks to the server itself, so it needs no account
// details and no access to any site: it only reads the tab you're on when you
// click it (activeTab).

const MAX_TEXT = 20000;

async function serverAddress() {
  const { server } = await chrome.storage.sync.get('server');
  return typeof server === 'string' ? server : '';
}

// The labels, colour, and pattern chosen for new notes on the options page.
async function noteDefaults() {
  const { labels, color, pattern } = await chrome.storage.sync.get(['labels', 'color', 'pattern']);
  return {
    labels: Array.isArray(labels) ? labels.filter(label => typeof label === 'string') : [],
    color: typeof color === 'string' ? color : '',
    pattern: typeof pattern === 'string' ? pattern : ''
  };
}

// The address the extension opens for these details.
function quickAddUrl(server, { title = '', text = '', url = '' }, { labels = [], color = '', pattern = '' } = {}) {
  const base = new URL(server.endsWith('/') ? server : server + '/');
  const link = new URL('new', base);
  const details = new URLSearchParams();
  if (title) details.set('title', title);
  if (text) details.set('text', text.slice(0, MAX_TEXT));
  if (url && /^https?:/i.test(url)) details.set('url', url);
  for (const label of labels) details.append('label', label);
  if (color) details.set('color', color);
  if (pattern) details.set('pattern', pattern);
  details.set('close', '1');
  link.hash = details.toString();
  return link.href;
}

// The text selected in the tab, with its line breaks. Some pages (the browser's
// own, and its add-on stores) can't be read; then the menu's copy is used.
async function selectedText(tab, fallback = '') {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => String(globalThis.getSelection?.() || '')
    });
    return String(result?.result || '').trim() || fallback;
  } catch {
    return fallback;
  }
}

async function saveToKept(tab, details) {
  const server = await serverAddress();
  if (!server) {
    await chrome.runtime.openOptionsPage();
    return;
  }
  const url = quickAddUrl(server, details, await noteDefaults());
  // Firefox for Android has no windows: open a tab there.
  if (chrome.windows?.create) await chrome.windows.create({ url, type: 'popup', width: 520, height: 720 });
  else await chrome.tabs.create({ url, index: tab ? tab.index + 1 : undefined });
}

async function savePage(tab) {
  await saveToKept(tab, { title: tab?.title || '', text: tab ? await selectedText(tab) : '', url: tab?.url || '' });
}

chrome.action.onClicked.addListener(tab => { void savePage(tab); });

const MENUS = [
  { id: 'kept-page', title: 'Save page to Kept', contexts: ['page'] },
  { id: 'kept-selection', title: 'Save selection to Kept', contexts: ['selection'] },
  { id: 'kept-link', title: 'Save link to Kept', contexts: ['link'] }
];

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (chrome.contextMenus) {
    await chrome.contextMenus.removeAll();
    for (const menu of MENUS) chrome.contextMenus.create(menu);
  }
  if (reason === 'install' && !(await serverAddress())) await chrome.runtime.openOptionsPage();
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'kept-link') {
    void saveToKept(tab, { title: info.linkText || '', url: info.linkUrl || '' });
  } else if (info.menuItemId === 'kept-selection') {
    void (async () => saveToKept(tab, { title: tab?.title || '', text: tab ? await selectedText(tab, info.selectionText || '') : info.selectionText || '', url: info.pageUrl || tab?.url || '' }))();
  } else if (info.menuItemId === 'kept-page') {
    void savePage(tab);
  }
});

// For the extension's tests.
globalThis.keptExtension = { quickAddUrl, saveToKept, savePage };
