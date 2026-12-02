const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);
// Smaller responses aren't worth the CPU on a small server.
const MIN_BYTES = 32 * 1024;

/**
 * Sends a JSON payload, gzipped when it's large and the client accepts gzip.
 * Full sync downloads of big libraries are several megabytes of JSON, which
 * otherwise go out uncompressed over a home server's upload (#207).
 */
async function sendCompressedJson(req, res, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.vary('Accept-Encoding');
  res.type('application/json');
  // Proper negotiation: "gzip;q=0" or "*;q=0" refuse gzip, and a client that
  // prefers identity gets plain JSON.
  if (body.length < MIN_BYTES || req.acceptsEncodings('gzip', 'identity') !== 'gzip') return res.send(body);
  res.set('Content-Encoding', 'gzip');
  return res.send(await gzip(body, { level: 6 }));
}

module.exports = { sendCompressedJson, MIN_BYTES };
