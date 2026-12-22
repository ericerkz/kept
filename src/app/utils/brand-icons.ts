import { Capacitor, registerPlugin } from '@capacitor/core';

// "I'm boring": the minimalist icons in the places the system shows Kept
// (browser tab, home screen, installed app). The header and side menu swap
// their own artwork in their templates.

export type KeptAppIconName = 'default' | 'minimal';
interface KeptAppIconPlugin { setIcon(options: { name: KeptAppIconName }): Promise<void>; }
const KeptAppIcon = registerPlugin<KeptAppIconPlugin>('KeptAppIcon');

const BORING = '/assets/images/boring';
const SWAPPED = ['href', 'type'];
const original = new Map<HTMLLinkElement, (string | null)[]>();
let themeWatcher: MutationObserver | null = null;
let nativeIcon: KeptAppIconName | null = null;

export function applyBrandIcons(boring: boolean, doc: Document = document) {
  applyBrowserIcons(boring, doc);
  applyNativeIcon(boring ? 'minimal' : 'default');
}

function applyBrowserIcons(boring: boolean, doc: Document) {
  const links = Array.from(doc.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="apple-touch-icon"], link[rel="manifest"]'));
  for (const link of links) {
    if (!original.has(link)) original.set(link, SWAPPED.map(name => link.getAttribute(name)));
    original.get(link)!.forEach((value, i) => value === null ? link.removeAttribute(SWAPPED[i]) : link.setAttribute(SWAPPED[i], value));
    if (!boring) continue;
    if (link.rel === 'manifest') link.setAttribute('href', '/assets/boring.webmanifest');
    else if (link.rel === 'apple-touch-icon') {
      link.setAttribute('href', `${BORING}/kept-icon-yellow-${link.getAttribute('sizes') === '512x512' ? 512 : 180}.png`);
    } else link.setAttribute('type', 'image/png');
  }
  themeWatcher?.disconnect();
  themeWatcher = null;
  if (!boring) return;
  // The tab icon follows Kept's light or dark theme.
  const tabIcons = links.filter(link => link.rel === 'icon');
  const showTheme = () => {
    const href = `${BORING}/favicon-${doc.body?.classList.contains('light-theme') ? 'yellow' : 'dark'}-32.png`;
    tabIcons.forEach(link => { if (link.getAttribute('href') !== href) link.setAttribute('href', href); });
  };
  showTheme();
  if (doc.body && typeof MutationObserver !== 'undefined') {
    themeWatcher = new MutationObserver(showTheme);
    themeWatcher.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
  }
}

// The phone apps switch their home-screen icon; they leave it alone when it
// already matches. Builds without the plugin just keep the mascot.
function applyNativeIcon(name: KeptAppIconName) {
  if (!Capacitor.isNativePlatform() || nativeIcon === name) return;
  nativeIcon = name;
  KeptAppIcon.setIcon({ name }).catch(() => { if (nativeIcon === name) nativeIcon = null; });
}
