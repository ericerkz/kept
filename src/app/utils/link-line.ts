import { NO_LINK_PREVIEW_CLASS } from './note-html';

const LINE_EDGE = 'address, blockquote, br, div, h1, h2, h3, h4, h5, h6, hr, img, li, ol, p, pre, table, tbody, td, th, thead, tr, ul, .editor-link-preview-slot, .editor-link-caret-line, [data-preview-url]';
const PREVIEWABLE_LINK = `a[href^="http:" i]:not(.${NO_LINK_PREVIEW_CLASS}), a[href^="https:" i]:not(.${NO_LINK_PREVIEW_CLASS})`;

// The text between a node and the start or end of its line, without any links.
function restOfLine(from: Node, root: Node, side: 'previousSibling' | 'nextSibling'): string {
  let text = '';
  // Returns true once the line has ended.
  const read = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) {
      const lines = (node.textContent || '').split('\n');
      const line = side === 'nextSibling' ? lines[0] : lines[lines.length - 1];
      text = side === 'nextSibling' ? text + line : line + text;
      return lines.length > 1;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    if ((node as Element).matches(LINE_EDGE)) return true;
    if ((node as Element).matches(PREVIEWABLE_LINK)) return false;
    const children = Array.from(node.childNodes);
    return (side === 'nextSibling' ? children : children.reverse()).some(read);
  };
  for (let node: Node | null = from; node && node !== root; node = node.parentNode) {
    if (node !== from && node.nodeType === Node.ELEMENT_NODE && (node as Element).matches(LINE_EDGE)) break;
    for (let sibling = node[side]; sibling; sibling = sibling[side]) if (read(sibling)) return text;
  }
  return text;
}

// Whether a link has other text beside it on its line, as in a sentence or a
// command. Those links stay in the text: a preview card would split the line.
// Other links don't count, so a line of links keeps its cards.
export function linkSharesLine(node: Node, root: Node, start = 0, end = node.textContent?.length || 0): boolean {
  let before = '';
  let after = '';
  if (node.nodeType === Node.TEXT_NODE) {
    before = node.textContent!.slice(0, start);
    after = node.textContent!.slice(end);
  }
  const line = (before.includes('\n') ? '' : restOfLine(node, root, 'previousSibling')) + before.slice(before.lastIndexOf('\n') + 1)
    + ' ' + after.split('\n', 1)[0] + (after.includes('\n') ? '' : restOfLine(node, root, 'nextSibling'));
  return /[^\s\u200b\ufeff]/.test(line.replace(/https?:\/\/[^\s"'<>]+/g, ' '));
}
