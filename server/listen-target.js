const fs = require('node:fs');

// PORT is normally a TCP port. Hosts such as iisnode on Windows pass a named
// pipe instead, and a Unix socket lets a reverse proxy reach Kept without a
// port (#199). A value that is neither is a mistake: refuse it rather than
// silently creating a socket file named after a mistyped port.
const WINDOWS_PIPE = /^\\\\[.?]\\pipe\\.+/i;

function parseListenTarget(value, fallback = 3000) {
  const raw = String(value ?? '').trim();
  if (!raw) return { listen: fallback, path: null };
  if (/^\d+$/.test(raw)) {
    const port = Number(raw);
    if (port > 65535) throw new Error(`PORT ${raw} is out of range. Use a port from 0 to 65535.`);
    return { listen: port, path: null };
  }
  if (WINDOWS_PIPE.test(raw) || raw.includes('/')) return { listen: raw, path: raw };
  throw new Error(`PORT "${raw}" isn't a port number, a Windows named pipe (\\\\.\\pipe\\name) or a socket path.`);
}

// A Unix socket left behind by an earlier run blocks listening again. Remove
// it only if it really is a socket, never an ordinary file at that path.
function removeStaleSocket(target, { stat = fs.statSync, unlink = fs.unlinkSync } = {}) {
  if (!target.path || WINDOWS_PIPE.test(target.path)) return false;
  let info;
  try { info = stat(target.path); } catch { return false; }
  if (!info.isSocket()) throw new Error(`PORT points to ${target.path}, which exists and isn't a socket.`);
  unlink(target.path);
  return true;
}

module.exports = { parseListenTarget, removeStaleSocket };
