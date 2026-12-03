// node scripts/build-extension-appearance.mjs [--check]
// Writes browser-extension/appearance.json: Kept's note colours and patterns,
// with English names, for the extension's options page to preview. It comes
// from shared/note-palette.json and shared/note-appearance.json, so run this
// (npm run extension:zip does) when those change. --check fails if it's stale.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const palette = await read('shared/note-palette.json');
const tokens = await read('shared/note-appearance.json');
const english = (await read('translations/en.json')).shared;

// The ink Kept draws a pattern preview in over a colour (see note-appearance.ts).
const rgb = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
const dark = hex => { const [r, g, b] = rgb(hex); return 0.299 * r + 0.587 * g + 0.114 * b < 128; };
const mix = (hex, white, amount) => '#' + rgb(hex)
  .map(channel => Math.round(channel + ((white ? 255 : 0) - channel) * amount).toString(16).padStart(2, '0')).join('');
const pickerInk = hex => tokens.noteColours.find(colour => colour.hex === hex.toLowerCase())?.pickerInk
  || mix(hex, dark(hex), dark(hex) ? 0.4 : 0.3);

const appearance = {
  families: palette.families.map(family => ({
    name: english[family.label] || family.key,
    colours: family.colors.filter(key => palette.colors[key]).map(key => ({
      key, name: palette.colorNames[key] || key, hex: palette.colors[key], ink: pickerInk(palette.colors[key])
    }))
  })),
  none: Object.fromEntries(Object.entries({ light: tokens.noColour.lightTheme, dark: tokens.noColour.darkTheme })
    .map(([theme, { background }]) => [theme, { hex: background, ink: pickerInk(background) }])),
  patterns: tokens.patterns.map(pattern => ({ id: pattern.id, name: english[`patterns.${pattern.id}`] || pattern.name, motif: pattern.motif }))
};

const file = path.join(root, 'browser-extension/appearance.json');
const json = JSON.stringify(appearance, null, 2) + '\n';
if (process.argv.includes('--check')) {
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current !== json) {
    console.error('browser-extension/appearance.json is out of date: run node scripts/build-extension-appearance.mjs');
    process.exit(1);
  }
} else {
  await writeFile(file, json);
}
