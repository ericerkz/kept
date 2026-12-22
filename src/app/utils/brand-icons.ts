import { Capacitor, registerPlugin } from '@capacitor/core';

// "I'm boring": the minimalist icons in the places the system shows Kept
// (browser tab, home screen, installed app). The header and side menu swap
// their own artwork in their templates.

export type KeptAppIconName = 'default' | 'minimal';
interface KeptAppIconPlugin { setIcon(options: { name: KeptAppIconName }): Promise<void>; }
const KeptAppIcon = registerPlugin<KeptAppIconPlugin>('KeptAppIcon');

const BORING = '/assets/images/boring';
const SWAPPED = ['href', 'media', 'type', 'sizes'];
const original = new Map<HTMLLinkElement, (string | null)[]>();
let added: HTMLLinkElement[] = [];
let nativeIcon: KeptAppIconName | null = null;

export function applyBrandIcons(boring: boolean, doc: Document = document) {
  applyBrowserIcons(boring, doc);
  applyNativeIcon(boring ? 'minimal' : 'default');
}

function applyBrowserIcons(boring: boolean, doc: Document) {
  const links = Array.from(doc.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="apple-touch-icon"], link[rel="manifest"]'))
    .filter(link => !added.includes(link));
  for (const link of links) {
    if (!original.has(link)) original.set(link, SWAPPED.map(name => link.getAttribute(name)));
  }
  added.forEach(link => link.remove());
  added = [];
  for (const link of links) {
    original.get(link)!.forEach((value, i) => value === null ? link.removeAttribute(SWAPPED[i]) : link.setAttribute(SWAPPED[i], value));
    if (!boring) continue;
    if (link.rel === 'manifest') link.setAttribute('href', '/assets/boring.webmanifest');
    else if (link.rel === 'apple-touch-icon') {
      link.setAttribute('href', `${BORING}/kept-icon-yellow-${link.getAttribute('sizes') === '512x512' ? 512 : 180}.png`);
    } else {
      // The tab icon follows the system's appearance, like the browser around it.
      link.setAttribute('href', `${BORING}/favicon-yellow-32.png`);
      link.setAttribute('type', 'image/png');
      link.setAttribute('media', '(prefers-color-scheme: light)');
      const dark = doc.createElement('link');
      dark.rel = 'icon';
      dark.type = 'image/png';
      dark.setAttribute('href', `${BORING}/favicon-dark-32.png`);
      dark.setAttribute('media', '(prefers-color-scheme: dark)');
      link.after(dark);
      added.push(dark);
    }
  }
}

// The phone apps switch their home-screen icon; they leave it alone when it
// already matches. Builds without the plugin just keep the mascot.
function applyNativeIcon(name: KeptAppIconName) {
  if (!Capacitor.isNativePlatform() || nativeIcon === name) return;
  nativeIcon = name;
  KeptAppIcon.setIcon({ name }).catch(() => { if (nativeIcon === name) nativeIcon = null; });
}
