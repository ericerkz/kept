import { Injectable } from '@angular/core';
import { ActivatedRouteSnapshot, Router, UrlTree } from '@angular/router';

// "Quick add" link: /new#title=…&text=…&url=…
// Opens a new note with these filled in and saves it, for the browser
// extension, a bookmarklet or any other app. The details sit in the fragment,
// so they never reach the server or its logs. They're kept in this tab's
// session storage until the user is signed in, so they survive the sign-in
// page and SSO. With close=1, a window opened just for the note closes itself
// once it's saved.

export type QuickAdd = { title: string; text: string; url: string; close: boolean };

const KEY = 'kept_quick_add';
const MAX_AGE = 30 * 60 * 1000;
const LIMITS = { title: 1000, text: 50000, url: 4096 };

export function parseQuickAdd(fragment: string | null | undefined): QuickAdd | null {
  const params = new URLSearchParams(String(fragment || '').replace(/^#/, ''));
  const value = (name: keyof typeof LIMITS) => String(params.get(name) || '').trim().slice(0, LIMITS[name]);
  let url = value('url');
  try { if (!/^https?:$/.test(new URL(url).protocol)) url = ''; } catch { url = ''; }
  const quickAdd = { title: value('title'), text: value('text'), url, close: params.get('close') === '1' };
  return quickAdd.title || quickAdd.text || quickAdd.url ? quickAdd : null;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

// The selected text, then the link to the page.
export function quickAddBodyHtml({ text, url }: QuickAdd): string {
  const parts = [];
  if (text) parts.push(escapeHtml(text).replace(/\r?\n/g, '<br>'));
  if (url && !text.includes(url)) parts.push(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
  return parts.join('<br><br>');
}

@Injectable({ providedIn: 'root' })
export class QuickAddService {
  save(quickAdd: QuickAdd) {
    try { sessionStorage.setItem(KEY, JSON.stringify({ ...quickAdd, at: Date.now() })); } catch { /* Private windows can refuse storage. */ }
  }

  // Returns the waiting quick add once, and forgets it.
  take(): QuickAdd | null {
    try {
      const raw = sessionStorage.getItem(KEY);
      sessionStorage.removeItem(KEY);
      const saved = raw ? JSON.parse(raw) : null;
      if (!saved || !(Date.now() - Number(saved.at) < MAX_AGE)) return null;
      return parseQuickAdd(new URLSearchParams({ title: saved.title || '', text: saved.text || '', url: saved.url || '', close: saved.close ? '1' : '' }).toString());
    } catch {
      return null;
    }
  }
}

@Injectable({ providedIn: 'root' })
export class QuickAddGuard {
  constructor(private quickAdd: QuickAddService, private router: Router) {}

  canActivate(route: ActivatedRouteSnapshot): UrlTree {
    // The router decodes the fragment, which would split a URL's own "&"s.
    const quickAdd = parseQuickAdd(/\/new\/?$/.test(window.location.pathname) ? window.location.hash : route.fragment);
    if (quickAdd) this.quickAdd.save(quickAdd);
    // The notes page signs the user in first if needed, then opens the note.
    return this.router.createUrlTree(['/']);
  }
}
