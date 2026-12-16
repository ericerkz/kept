// Links to a single note: https://<server>/?note=<id>. The apps keep the
// server's address in KEPT_API_URL; in a browser the page is the server.
function serverOrigin(): string {
  const configured = typeof window !== 'undefined' ? (window as Window & { KEPT_API_URL?: string }).KEPT_API_URL : '';
  try { if (configured) return new URL(configured).origin; } catch { /* fall back to the page */ }
  return typeof location !== 'undefined' ? location.origin : '';
}

export function noteLink(id: number): string {
  return `${serverOrigin()}/?note=${id}`;
}

// A pasted link to a note on this server, turned into the #id search for it.
// Links to other sites stay as they are, so they can still be searched for.
export function noteLinksAsIds(text: string): string {
  const origin = serverOrigin();
  return text.replace(/https?:\/\/[^\s"'<>]+/g, value => {
    try {
      const url = new URL(value);
      const id = url.searchParams.get('note');
      return url.origin === origin && id && /^[1-9]\d*$/.test(id) ? `#${id}` : value;
    } catch {
      return value;
    }
  });
}
