const form = document.getElementById('form');
const input = document.getElementById('server');
const status = document.getElementById('status');

// "kept.example.com/notes/" → "https://kept.example.com"
function normalize(value) {
  const text = value.trim();
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch { url = null; }
  if (!url || /\s/.test(text) || !/^([a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/i.test(url.hostname)) {
    throw new Error('That doesn\'t look like a web address.');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Use an http:// or https:// address.');
  return url.origin + url.pathname.replace(/\/(new|login|settings)?\/?$/, '');
}

function show(message, isError = false) {
  status.textContent = message;
  status.className = isError ? 'error' : '';
}

chrome.storage.sync.get('server').then(({ server }) => { if (server) input.value = server; });

form.addEventListener('submit', async event => {
  event.preventDefault();
  let server;
  try {
    server = normalize(input.value);
  } catch (error) {
    show(error.message, true);
    return;
  }
  await chrome.storage.sync.set({ server });
  input.value = server;
  show('Saved. ');
  const open = document.createElement('a');
  open.href = server;
  open.target = '_blank';
  open.textContent = 'Open Kept to check you\'re signed in';
  status.append(open);
});
