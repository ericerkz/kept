const form = document.getElementById('form');
const input = document.getElementById('server');
const status = document.getElementById('status');
const labelsInput = document.getElementById('labels');
const colours = document.getElementById('colours');
const patterns = document.getElementById('patterns');
const defaultsStatus = document.getElementById('defaults-status');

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

function show(element, message, isError = false) {
  element.textContent = message;
  element.classList.toggle('error', isError);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  let server;
  try {
    server = normalize(input.value);
  } catch (error) {
    show(status, error.message, true);
    return;
  }
  await chrome.storage.sync.set({ server });
  input.value = server;
  show(status, 'Saved. ');
  const open = document.createElement('a');
  open.href = server;
  open.target = '_blank';
  open.textContent = 'Open Kept to check you\'re signed in';
  status.append(open);
});

// "Reading list, Web, reading list" → ["Reading list", "Web"]
function parseLabels(value) {
  const labels = [];
  for (const name of value.split(',').map(label => label.trim().slice(0, 100))) {
    if (name && labels.length < 10 && !labels.some(label => label.toLowerCase() === name.toLowerCase())) labels.push(name);
  }
  return labels;
}

// Defaults for new notes: labels, and Kept's own colours and patterns, drawn
// from appearance.json (built from Kept's palette).
let appearance;
let defaults = { labels: [], color: '', pattern: '' };
const dark = matchMedia('(prefers-color-scheme: dark)');

async function saveDefaults(patch) {
  defaults = { ...defaults, ...patch };
  await chrome.storage.sync.set(patch);
  show(defaultsStatus, 'Saved.');
  render();
}

function colourOf(key) {
  for (const family of appearance.families) {
    const colour = family.colours.find(item => item.key === key);
    if (colour) return colour;
  }
  return appearance.none[dark.matches ? 'dark' : 'light'];
}

function choice(className, name, pressed, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.title = name;
  button.setAttribute('aria-label', name);
  button.setAttribute('aria-pressed', String(pressed));
  button.addEventListener('click', onClick);
  return button;
}

function render() {
  const none = appearance.none[dark.matches ? 'dark' : 'light'];
  const defaultColour = choice('swatch none', 'Default colour', !defaults.color, () => saveDefaults({ color: '' }));
  defaultColour.style.background = none.hex;
  const columns = appearance.families.map(family => {
    const column = document.createElement('div');
    column.className = 'family';
    column.setAttribute('role', 'group');
    column.setAttribute('aria-label', family.name);
    for (const colour of family.colours) {
      const swatch = choice('swatch', colour.name, defaults.color === colour.key, () => saveDefaults({ color: colour.key }));
      swatch.dataset.color = colour.key;
      swatch.style.background = colour.hex;
      column.append(swatch);
    }
    return column;
  });
  colours.replaceChildren(defaultColour, ...columns);

  // Patterns show on the chosen colour, as in Kept's own picker.
  const colour = colourOf(defaults.color);
  const noPattern = choice('pattern none', 'No pattern', !defaults.pattern, () => saveDefaults({ pattern: '' }));
  noPattern.style.backgroundColor = colour.hex;
  patterns.replaceChildren(noPattern, ...appearance.patterns.map(pattern => {
    const button = choice('pattern', pattern.name, defaults.pattern === pattern.id, () => saveDefaults({ pattern: pattern.id }));
    button.dataset.pattern = pattern.id;
    button.style.backgroundColor = colour.hex;
    // Only the bundled pattern drawings are used here, never anything typed.
    button.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(pattern.motif.replaceAll('currentColor', colour.ink))}")`;
    return button;
  }));
}

labelsInput.addEventListener('change', () => {
  const labels = parseLabels(labelsInput.value);
  labelsInput.value = labels.join(', ');
  void saveDefaults({ labels });
});
dark.addEventListener('change', () => { if (appearance) render(); });

(async () => {
  const [stored, data] = await Promise.all([
    chrome.storage.sync.get(['server', 'labels', 'color', 'pattern']),
    fetch('appearance.json').then(response => response.json())
  ]);
  appearance = data;
  if (stored.server) input.value = stored.server;
  defaults = {
    labels: Array.isArray(stored.labels) ? stored.labels : [],
    color: typeof stored.color === 'string' ? stored.color : '',
    pattern: typeof stored.pattern === 'string' ? stored.pattern : ''
  };
  labelsInput.value = defaults.labels.join(', ');
  render();
})();
