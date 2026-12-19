const { Parser } = require('htmlparser2');

function plainText(value) {
  const text = [];
  let hidden = false;
  const parser = new Parser({
    onopentagname(name) {
      if (name === 'script' || name === 'style') { hidden = true; text.push(' '); }
    },
    ontext(value) { if (!hidden) text.push(value); },
    onclosetag(name) {
      if (name === 'script' || name === 'style') { hidden = false; text.push(' '); }
    }
  }, { decodeEntities: true });
  parser.end(String(value || ''));
  return text.join('').replace(/\s+/g, ' ').trim();
}

function imageSources(value) {
  const sources = [];
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name === 'img' && attributes.src) sources.push(attributes.src);
    }
  }, { decodeEntities: true });
  parser.end(String(value || ''));
  return sources;
}

// Code snippets are literal text, even when they contain URLs or HTML examples.
// Links that show as previews: outside code, and not a link whose preview was
// removed (class "no-link-preview", see src/app/utils/note-html.ts).
function urlsOutsideCode(value) {
  const urls = new Set();
  let depth = 0;
  const plainLinks = [];
  const add = text => {
    for (const match of String(text || '').matchAll(/https?:\/\/[^\s"'<>]+/gi)) urls.add(match[0].replace(/[),.;:!?]+$/, ''));
  };
  const parser = new Parser({
    onopentag(name, attrs) {
      const plain = name === 'a' && /(?:^|\s)no-link-preview(?:\s|$)/.test(attrs.class || '');
      if (name === 'a') plainLinks.push(plain);
      if (name === 'pre' || name === 'code' || plain) depth++;
      if (!depth) Object.values(attrs).forEach(add);
    },
    ontext(text) { if (!depth) add(text); },
    onclosetag(name) {
      const plain = name === 'a' && plainLinks.pop();
      if (name === 'pre' || name === 'code' || plain) depth = Math.max(0, depth - 1);
    }
  }, { decodeEntities: true });
  parser.end(String(value || ''));
  return [...urls].filter(Boolean);
}

function validateEmail(value) {
  if (!value) return true; // Optional for administrator-created accounts.
  const email = String(value).trim();
  if (email.length > 254 || /\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;
  const domain = email.slice(at + 1), dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

function stripTrailingSlashes(value) {
  const text = String(value ?? '');
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end--;
  return text.slice(0, end);
}

module.exports = { urlsOutsideCode, plainText, imageSources, validateEmail, stripTrailingSlashes };
