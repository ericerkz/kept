import { Capacitor, registerPlugin } from '@capacitor/core';

const KeptAuthBrowser = registerPlugin<{ open(options: { url: string }): Promise<void> }>('KeptAuthBrowser');

// Single sign-on leaves the app for the identity provider. The Android app
// opens it in a Custom Tab: an ordinary browser tab, as before, can refuse to
// return to the app (Brave does, #244). Older apps and the web keep navigating.
// Resolves true when the sign-in page opened outside this page.
export async function openSignInPage(url: string): Promise<boolean> {
  const absolute = new URL(url, window.location.href).href;
  if (Capacitor.isPluginAvailable('KeptAuthBrowser')) {
    try {
      await KeptAuthBrowser.open({ url: absolute });
      return true;
    } catch { /* No browser could open it: fall back to navigating. */ }
  }
  window.location.assign(absolute);
  return false;
}
