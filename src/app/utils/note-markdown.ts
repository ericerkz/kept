import type { NoteI } from '../interfaces/notes';
import { checklistBodyParts, checklistId } from './checklist-placement';
import { codeText, readCodeLanguage } from './code-blocks';
import { createNoteHtmlContainer, sanitizeNoteHtml } from './note-html';

/**
 * Notes as Markdown that other tools can use: CommonMark with GitHub's tables,
 * task lists and strikethrough, and ==highlights== as in Obsidian. Only
 * underline, sub- and superscript stay HTML, as Markdown has nothing for them.
 */

type Mark = 'highlight' | 'bold' | 'strike' | 'underline' | 'sub' | 'sup' | 'italic';
// Outermost first.
const MARKS: Mark[] = ['underline', 'highlight', 'strike', 'bold', 'italic', 'sub', 'sup'];
const DELIMITERS: Partial<Record<Mark, string>> = { highlight: '==', strike: '~~', bold: '**' };
const TAGS: Record<Mark, string> = { underline: 'u', highlight: 'mark', strike: 'del', bold: 'strong', italic: 'em', sub: 'sub', sup: 'sup' };

interface Run { text: string; marks: ReadonlySet<Mark>; link?: { href: string }; code?: boolean; raw?: boolean; }
interface Line { runs: Run[]; indent: number; }
type Item = { line: Line } | { block: string; list?: boolean };
interface Options { image?: (src: string, alt: string) => string; }
interface Context { marks: ReadonlySet<Mark>; link?: Run['link']; indent: number; options: Options; }

const BLOCKS = /^(?:DIV|P|H[1-6]|UL|OL|LI|BLOCKQUOTE|PRE|HR|TABLE)$/;
// A bare address, up to anything that isn't normally part of one.
const URL_TEXT = /\bhttps?:\/\/(?:(?!~~|\*\*|==)[^\s<>"`\\[\]{}|^])*(?:[\p{L}\p{N}/#&%+$@-]|=(?!=))/giu;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const isSpace = (value: string) => !value || /\s/.test(value);
const isPunctuation = (value: string) => !!value && PUNCTUATION.test(value);

// Only characters that would really be read as Markdown get a backslash, so
// ordinary text like "5 * 3", snake_case and #tags stays as it was typed.
// At either end, what follows isn't known here, so be careful there.
function escapeText(text: string): string {
  const letter = (value: string | undefined) => !!value && /[\p{L}\p{N}]/u.test(value);
  const space = (value: string | undefined) => value !== undefined && /\s/.test(value);
  return text.replace(URL_TEXT, url => `\u0000${url}\u0001`).split(/(\u0000[^\u0001]*\u0001)/).map(part => part.startsWith('\u0000') ? part.slice(1, -1) : part
    .replace(/\\(?=[!-/:-@[-`{-~]|$)/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\*/g, (star, at: number, all: string) => space(all[at - 1]) && space(all[at + 1]) ? star : '\\*')
    .replace(/_/g, (line, at: number, all: string) => letter(all[at - 1]) && letter(all[at + 1]) || space(all[at - 1]) && space(all[at + 1]) ? line : '\\_')
    .replace(/~~|==|^[~=]|[~=]$/g, pair => pair.replace(/./g, '\\$&'))
    // "[x]" alone is only text; with (…), […] or : after it, or unfinished, it could be a link.
    .replace(/\[(?![^[\]]*\](?!\(|\[|:|$))|\[(?=\^)/g, '\\[')
    .replace(/!$/, '\\!')
    .replace(/<(?=[a-z/!?]|$)/gi, '\\<')
    .replace(/&(?=#?\w+;|#?\w*$)/g, '\\&')).join('');
}

// Characters that only mean something at the start of a line.
function escapeLineStart(text: string): string {
  return text.replace(/^(#{1,6})(?=\s|$)/, '\\$1').replace(/^>/, '\\>').replace(/^([-+*])(?=\s|$)/, '\\$1')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2').replace(/^(?=(?:-{2,}|={2,})\s*$)/, '\\').replace(/^\|/, '\\|');
}

function finishLine(text: string): string {
  return text.trim()
    // Escaped only in case more followed; now it's clear nothing does.
    .replace(/\\([^])/g, (escaped, character: string, at: number, all: string) => {
      const rest = all.slice(at + 2);
      return character === '!' && rest[0] !== '[' || character === '&' && !/^#?\w+;/.test(rest) ? character : escaped;
    })
    // A backslash at the end of a line would swallow the line break.
    .replace(/(?<!\\)(?:\\\\)*\\$/, '$&\\');
}

function linkTarget(href: string) {
  return /[\s()<>]/.test(href) ? `<${href.replace(/[<>\n]/g, encodeURIComponent)}>` : href;
}

function inlineCode(text: string) {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), match => match[0].length));
  const fence = '`'.repeat(longest + 1), pad = /^`|`$|^ .* $/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

// Spaces at the edge of bold text and the like go outside it: "** a**" isn't bold.
function separateSpaces(runs: Run[]): Run[] {
  const pieces = runs.flatMap(run => run.raw || run.code || !run.marks.size && !run.link ? [run]
    : (run.text.match(/^\s+|\s+$|\S(?:.*\S)?/gsu) || []).map(text => ({ ...run, text })));
  return pieces.map((run, index) => {
    if (run.raw || run.code || /\S/.test(run.text)) return run;
    const before = pieces[index - 1], after = pieces[index + 1];
    return { ...run, marks: new Set([...run.marks].filter(mark => before?.marks.has(mark) && after?.marks.has(mark))),
      link: before?.link === run.link && after?.link === run.link ? run.link : undefined };
  });
}

function renderRuns(runs: Run[], marks: Mark[], before: string, after: string): string {
  let output = '';
  for (let index = 0; index < runs.length;) {
    const previous = output.slice(-1) || before;
    const following = (end: number) => end >= runs.length ? after : runs[end].raw || runs[end].code || marks.some(mark => runs[end].marks.has(mark)) ? '*' : runs[end].text[0] || '';
    const run = runs[index], level = marks.findIndex(mark => run.marks.has(mark));
    let end = index + 1;
    if (level < 0) {
      output += run.raw ? run.text : run.code ? inlineCode(run.text) : escapeText(run.text);
      index = end;
      continue;
    }
    const mark = marks[level];
    while (end < runs.length && runs[end].marks.has(mark) && !marks.slice(0, level).some(outer => runs[end].marks.has(outer))) end++;
    const next = following(end);
    const word = (value: string) => !isSpace(value) && !isPunctuation(value);
    const delimiter = mark === 'italic' ? (word(previous) || word(next) ? '*' : '_') : DELIMITERS[mark];
    const inner = renderRuns(runs.slice(index, end), marks.slice(level + 1), delimiter || '>', delimiter || '<');
    // CommonMark only accepts a delimiter against punctuation when the other side isn't a letter.
    const works = delimiter && !isSpace(inner[0]) && !isSpace(inner.slice(-1)) &&
      (!isPunctuation(inner[0]) || !word(previous)) && (!isPunctuation(inner.slice(-1)) || !word(next)) &&
      previous !== delimiter[0] && next !== delimiter[0];
    output += works ? `${delimiter}${inner}${delimiter}` : `<${TAGS[mark]}>${inner}</${TAGS[mark]}>`;
    index = end;
  }
  return output;
}

function renderInline(source: Run[], after = ''): string {
  const runs = separateSpaces(source);
  let output = '';
  for (let index = 0; index < runs.length;) {
    let end = index + 1;
    while (end < runs.length && runs[end].link === runs[index].link) end++;
    const group = runs.slice(index, end), link = group[0].link;
    const next = end < runs.length ? (runs[end].link ? '[' : runs[end].text[0]) : after;
    if (!link) output += renderRuns(group, MARKS, output.slice(-1), next || '');
    else {
      const text = group.map(run => run.text).join('');
      const plain = !group.some(run => run.marks.size || run.raw || run.code);
      if (plain && text === link.href && /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?*_~]$/i.test(text)) output += text;
else {
        const label = renderRuns(group, MARKS, '[', ']');
        output += `[${group.some(run => run.raw || run.code) ? label : label.replace(/\\[^]|[[\]]/g, part => part.length > 1 ? part : `\\${part}`)}](${linkTarget(link.href)})`;
      }
    }
    index = end;
  }
  return output;
}

function marksOf(element: HTMLElement, marks: ReadonlySet<Mark>): ReadonlySet<Mark> {
  const next = new Set(marks);
  const tag = element.tagName, style = element.style;
  if (/^(?:B|STRONG)$/.test(tag)) next.add('bold');
  if (/^(?:I|EM)$/.test(tag)) next.add('italic');
  if (/^(?:S|STRIKE|DEL)$/.test(tag)) next.add('strike');
  if (tag === 'U') next.add('underline');
  if (tag === 'MARK') next.add('highlight');
  if (tag === 'SUB') next.add('sub');
  if (tag === 'SUP') next.add('sup');
  const weight = style.fontWeight;
  if (/^(?:bold|bolder|[6-9]00)$/.test(weight)) next.add('bold'); else if (weight) next.delete('bold');
  if (/^(?:italic|oblique)$/.test(style.fontStyle)) next.add('italic'); else if (style.fontStyle === 'normal') next.delete('italic');
  const decoration = `${style.textDecoration} ${style.getPropertyValue('text-decoration-line')}`;
  if (decoration.includes('line-through')) next.add('strike');
  if (decoration.includes('underline') && tag !== 'A') next.add('underline');
  return next;
}

/** Collects a note's lines and blocks in reading order. */
class Collector {
  readonly items: Item[] = [];
  private line?: Line;
  constructor(private indent = 0) {}

  text(run: Run, indent = this.indent) { (this.line ||= { runs: [], indent }).runs.push(run); }
  /** Ends the line; an empty one is a blank line. */
  break(indent = this.indent) { this.items.push({ line: this.line || { runs: [], indent } }); this.line = undefined; }
  /** Starts on a new line, without adding a blank one. */
  fresh() { if (this.line) this.break(); }
  block(block: string, list = false) { this.fresh(); if (block) this.items.push({ block, list }); }
}

function collect(node: Node, out: Collector, context: Context) {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      let text = (child.textContent || '').replace(/[\u200b\u2060\ufeff]/g, '').replace(/\u00a0/g, ' ');
      const beside = [child.previousSibling, child.nextSibling].some(sibling => sibling && BLOCKS.test(sibling.nodeName));
      if (beside && !text.trim() && text.includes('\n')) continue;
      // Kept shows line breaks in the text itself, too.
      text.split(/\r\n?|\n/).forEach((part, index) => {
        if (index) out.break(context.indent);
        if (part) out.text({ text: part, marks: context.marks, link: context.link }, context.indent);
      });
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as HTMLElement, tag = element.tagName;
    if (tag === 'BR') { out.break(context.indent); continue; }
    if (tag === 'BUTTON' || element.hasAttribute('data-inline-image-tool') || element.classList.contains('kept-checklist-anchor')) continue;
    const { options } = context;
    if (tag === 'IMG') {
      const text = options.image?.(element.getAttribute('src') || '', element.getAttribute('alt') || '') ?? imageMarkdown(element.getAttribute('src') || '', element.getAttribute('alt') || '');
      if (text) out.text({ text, marks: new Set(), link: context.link, raw: true }, context.indent);
      continue;
    }
    if (tag === 'HR') { out.block('---'); continue; }
    if (tag === 'PRE') { out.block(codeBlock(element)); continue; }
    if (tag === 'CODE') {
      const text = codeText(element);
      if (text.includes('\n')) out.block(fence(text)); else if (text) out.text({ text, marks: context.marks, link: context.link, code: true }, context.indent);
      continue;
    }
    if (tag === 'UL' || tag === 'OL') { out.block(list(element, options), true); continue; }
    if (tag === 'TABLE') { out.block(table(element, options)); continue; }
    if (tag === 'BLOCKQUOTE') {
      const quoted = markdown(element, options);
      if (quoted) out.block(quoted.split('\n').map(line => line ? `> ${line}` : '>').join('\n'));
      continue;
    }
    if (/^H[1-6]$/.test(tag)) {
      // The note's title is the document's only first-level heading.
      const heading = singleLine(element, options);
      if (heading) out.block(`${'#'.repeat(Math.min(6, Number(tag[1]) + 1))} ${heading}`);
      continue;
    }
    if (element.dataset['url'] && element.classList.contains('editor-link-preview-slot')) {
      const href = element.dataset['url']!;
      out.fresh(); out.text({ text: href, marks: new Set(), link: { href } }, context.indent); out.fresh();
      continue;
    }
    const href = tag === 'A' ? element.getAttribute('href') || '' : '';
    const next: Context = { ...context, marks: marksOf(element, context.marks), link: href ? { href } : context.link };
    if (!BLOCKS.test(tag)) { collect(element, out, next); continue; }
    // The editor indents lines by 24px a level, from the right in right-to-left text.
    const margin = parseFloat(element.style.marginLeft) || parseFloat(element.style.marginRight) || 0;
    if (margin > 0) next.indent = context.indent + Math.max(1, Math.round(margin / 24));
    out.fresh();
    if (tag === 'P' && out.items.length) out.block('');
    collect(element, out, next);
    out.fresh();
    if (tag === 'P' && child.nextSibling) out.break();
  }
}

function imageMarkdown(src: string, alt: string) {
  // Drawings keep their paper in the name, as "Drawing|bg:rules".
  return src ? `![${alt.replace(/\|bg:[\w-]*$/, '').replace(/[[\]\\|\n]/g, ' ').trim()}](${linkTarget(src)})` : '';
}

function fence(text: string, language = '') {
  let length = 3;
  // Longer than any run in the snippet, so its own backticks stay literal.
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  return `${'`'.repeat(length)}${language}\n${text}\n${'`'.repeat(length)}`;
}

function codeBlock(pre: HTMLElement) {
  const language = readCodeLanguage(pre);
  return fence(codeText(pre.querySelector('code') || pre), ['auto', 'plaintext'].includes(language) ? '' : language === 'xml' ? 'html' : language);
}

function indentAfterFirst(text: string, width: number) {
  return text.split('\n').map((line, index) => index && line ? ' '.repeat(width) + line : line).join('\n');
}

function list(element: HTMLElement, options: Options): string {
  const items: string[] = [];
  let number = Number(element.getAttribute('start')) || 1;
  for (const child of Array.from(element.children) as HTMLElement[]) {
    // Browsers put an indented list beside its item rather than inside it.
    if (/^(?:UL|OL)$/.test(child.tagName)) {
      const nested = list(child, options), last = items.length - 1;
      if (last >= 0) items[last] += `\n${indentAfterFirst(`\n${nested}`, items[last].match(/^(?:- |\d+\. )/)![0].length).slice(1)}`;
      else if (nested) items.push(nested);
      continue;
    }
    const marker = element.tagName === 'OL' ? `${number++}. ` : '- ';
    items.push(`${marker}${indentAfterFirst(markdown(child, options, true), marker.length)}`.trimEnd());
  }
  return items.join('\n');
}

function table(element: HTMLElement, options: Options): string {
  const rows = Array.from(element.querySelectorAll('tr')).filter(row => row.closest('table') === element)
    .map(row => Array.from(row.children).map(cell => singleLine(cell as HTMLElement, options, '<br>').replace(/(?<!\\)\|/g, '\\|')));
  const width = Math.max(0, ...rows.map(row => row.length));
  if (!width) return '';
  // Markdown tables always have a header row.
  if (!element.querySelector('th')) rows.unshift([]);
  const format = (row: string[]) => `| ${Array.from({ length: width }, (_, index) => row[index] || '').join(' | ')} |`;
  return [format(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(format)].join('\n');
}

function lineText(line: Line): string { return line.runs.map(run => run.raw ? 'x' : run.text).join(''); }

function singleLine(element: HTMLElement, options: Options, separator = ' '): string {
  const out = new Collector();
  collect(element, out, { marks: new Set(), indent: 0, options });
  out.fresh();
  return out.items.map(item => 'line' in item ? finishLine(renderInline(item.line.runs)) : item.block.replace(/\s*\n\s*/g, separator)).filter(Boolean).join(separator);
}

// A list typed as text, the way Kept's editor continues it.
const TYPED_LIST = /^\s*(?:([-*•])|(\d{1,9})([.)]))\s+(?=\S)/;

function markdown(element: HTMLElement, options: Options, tight = false): string {
  const out = new Collector();
  collect(element, out, { marks: new Set(), indent: 0, options });
  out.fresh();
  let output = '', previous: 'none' | 'text' | 'list' | 'block' = 'none';
  // Where the text of each open list item starts, so nested items line up under it.
  let columns: number[] = [];
  for (const item of out.items) {
    if ('block' in item) {
      if (!item.block) continue;
      output += output ? (tight && item.list && previous === 'text' ? '\n' : '\n\n') : '';
      output += item.block;
      previous = 'block';
      continue;
    }
    const { line } = item, text = lineText(line);
    if (!text.trim()) { if (previous !== 'none') previous = 'block'; continue; }
    const typed = TYPED_LIST.exec(text);
    // Its first run holds the marker unless only part of it is formatted.
    if (typed && !line.runs[0].raw && !line.runs[0].code && line.runs[0].text.length >= typed[0].length) {
      const [first, ...rest] = line.runs;
      const marker = typed[2] ? `${typed[2]}${typed[3]} ` : '- ';
      const content = finishLine(renderInline([{ ...first, text: first.text.slice(typed[0].length) }, ...rest]));
      columns = previous === 'list' ? columns.slice(0, line.indent) : [];
      const column = columns.at(-1) || 0;
      columns.push(column + marker.length);
      output += output ? (previous === 'list' ? '\n' : '\n\n') : '';
      output += `${' '.repeat(column)}${marker}${escapeLineStart(content)}`;
      previous = 'list';
      continue;
    }
    const content = escapeLineStart(finishLine(renderInline(line.runs)));
    // Two spaces keep the line break; Markdown would join the lines otherwise.
    output += output ? (previous === 'text' ? '  \n' : '\n\n') : '';
    output += content;
    previous = 'text';
  }
  return output;
}

function container(html: string) {
  const root = createNoteHtmlContainer();
  root.innerHTML = sanitizeNoteHtml(html);
  return root;
}

export function noteHtmlToMarkdown(html: string, options: Options = {}): string {
  return markdown(container(html), options);
}

/** A title or label as plain text, for file names and properties. */
export function noteHtmlToText(html: string): string {
  return (container(html).textContent || '').replace(/\s+/g, ' ').trim();
}

/** The note's text and lists, in order. */
export function noteBodyToMarkdown(note: Pick<NoteI, 'noteBody' | 'checkBoxes' | 'isCbox'>, options: Options = {}): string {
  const sections: string[] = [];
  for (const part of checklistBodyParts(note.noteBody || '', note.checkBoxes, !!note.isCbox)) {
    if (part.type === 'text') { sections.push(noteHtmlToMarkdown(part.html, options)); continue; }
    let depth = -1;
    sections.push((note.checkBoxes || []).filter(row => checklistId(row) === part.id).map(row => {
      // An item can only be one level below the one above it.
      depth = Math.min(depth + 1, Math.max(0, Number(row.indentLevel) || 0));
      const indent = '  '.repeat(depth);
      return `${indent}- [${row.done ? 'x' : ' '}] ${indentAfterFirst(markdown(container(row.data), options, true), indent.length + 2)}`.trimEnd();
    }).join('\n'));
  }
  return sections.filter(Boolean).join('\n\n');
}

export interface MarkdownNoteParts { title: string; body: string; images: { top: string[]; bottom: string[] }; }

/** The file for one note: its details as properties, then its title and content. */
export function noteMarkdownFile(note: NoteI, { title, body, images }: MarkdownNoteParts): string {
  const text = (value: unknown) => JSON.stringify(String(value));
  const labels = (note.labels || []).filter(label => label.added !== false).map(label => label.name);
  const properties = [
    `title: ${text(title)}`,
    note.createdAt && `created: ${note.createdAt}`,
    note.updatedAt && `updated: ${note.updatedAt}`,
    labels.length && `tags:\n${labels.map(label => `  - ${text(label)}`).join('\n')}`,
    note.binder && `binder: ${text(note.binder)}`,
    note.pinned && 'pinned: true',
    note.archived && 'archived: true',
    note.trashed && 'trashed: true'
  ].filter(Boolean);
  const heading = noteHtmlToMarkdown(note.noteTitle || '').replace(/\s*\n\s*/g, ' ') || escapeText(title);
  return `---\n${properties.join('\n')}\n---\n\n${[`# ${heading}`, images.top.join('\n\n'), body, images.bottom.join('\n\n')].filter(Boolean).join('\n\n')}\n`;
}

export { imageMarkdown };
