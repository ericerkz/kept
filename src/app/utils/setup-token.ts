// A hosting provider can send someone to finish setup with a link ending in
// #token=…, the server's one-time setup token. It is read once as the app
// loads, before a redirect to /setup drops it, and removed from the address so
// it stays out of history and bookmarks. Only the setup requests send it.
let linkSetupToken: string | null = null;

type AddressBar = { location: Pick<Location, 'pathname' | 'search' | 'hash'>; history: Pick<History, 'state' | 'replaceState'> };

export function captureSetupToken({ location, history }: AddressBar = window) {
  const params = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
  const token = params.get('token');
  if (!token) return;
  linkSetupToken = token;
  params.delete('token');
  const rest = params.toString();
  history.replaceState(history.state, '', `${location.pathname}${location.search}${rest ? `#${rest}` : ''}`);
}

export function setupToken() {
  return linkSetupToken;
}
