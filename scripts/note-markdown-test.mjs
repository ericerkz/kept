import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';

// Notes export as Markdown that other tools can read, not as HTML in a .md file.
const helper = buildSync({ entryPoints: ['src/app/utils/note-markdown.ts'], bundle: true, format: 'iife', globalName: 'noteMarkdown', write: false }).outputFiles[0].text;
const cases = {
  'plain lines keep their breaks': ['Milk<br>Bread<div>Eggs</div><div><br></div><div>Later</div>', 'Milk  \nBread  \nEggs\n\nLater'],
  'line breaks in the text itself': ['one\ntwo\n\nthree', 'one  \ntwo\n\nthree'],
  'formatting': ['<b>Bold</b>, <i>italic</i>, <strike>gone</strike>, <mark class="hl">marked</mark> and <b><i>both</i></b>', '**Bold**, _italic_, ~~gone~~, ==marked== and **_both_**'],
  'formatting saved as styles': ['<span style="font-weight: bold">Bold</span> <span style="font-style: italic">it</span> <span style="text-decoration: line-through">gone</span> <span style="color: red">red</span>', '**Bold** _it_ ~~gone~~ red'],
  'spaces stay outside the formatting': ['a<b> bold </b>b', 'a **bold** b'],
  'part of a word': ['un<b>believ</b>able, un<i>believ</i>able', 'un**believ**able, un*believ*able'],
  'formatting Markdown cannot express there': ['a<b>"b"</b>c <u>under</u> H<sub>2</sub>O', 'a<strong>"b"</strong>c <u>under</u> H<sub>2</sub>O'],
  'headings sit below the title': ['<h1>Plan</h1><h2>Day <b>1</b></h2>text', '## Plan\n\n### Day **1**\n\ntext'],
  'links': ['<a href="https://example.com/a_b">https://example.com/a_b</a> and <a href="https://example.com/x (1)">a [site]</a>', 'https://example.com/a_b and [a \\[site\\]](<https://example.com/x (1)>)'],
  'addresses typed as text': ['See https://example.com/a_b_c*d now', 'See https://example.com/a_b_c*d now'],
  'lists': ['Buy:<ul><li>Milk<ul><li>Oat</li></ul></li><li>Bread</li></ul><ol start="3"><li>Three</li><li>Four</li></ol>', 'Buy:\n\n- Milk\n  - Oat\n- Bread\n\n3. Three\n4. Four'],
  'a list indented by the browser': ['<ul><li>One</li><ul><li>Inside</li></ul><li>Two</li></ul>', '- One\n  - Inside\n- Two'],
  'lists typed as text': ['Buy<div>• Milk</div><div style="margin-left: 24px">- Oat</div><div>1. First</div><div>Done</div>', 'Buy\n\n- Milk\n  - Oat\n1. First\n\nDone'],
  'quotes, rules and code': ['<blockquote>One<br>two</blockquote><hr>Run <code>a `b`</code><pre class="kept-code" data-code-language="javascript"><code>if (a &lt; b) {\n\n  "```"\n}</code></pre>', '> One  \n> two\n\n---\n\nRun `` a `b` ``\n\n````javascript\nif (a < b) {\n\n  "```"\n}\n````'],
  'tables': ['<table><tr><th>A</th><th>B|C</th></tr><tr><td>1<br>2</td><td><b>3</b></td></tr></table>', '| A | B\\|C |\n| --- | --- |\n| 1<br>2 | **3** |'],
  'ordinary text is left alone': ['5 * 3 = 15, snake_case, #tag, a_b, R&amp;D, (x) [y], 2 &lt; 3, 50% ~ 60', '5 * 3 = 15, snake_case, #tag, a_b, R&D, (x) [y], 2 < 3, 50% ~ 60'],
  'text that looks like Markdown stays text': ['# not a heading<br>&gt; not a quote<br>**not bold** `code` [x](y) &lt;b&gt; &amp;amp;<br>---', '\\# not a heading  \n\\> not a quote  \n\\*\\*not bold\\*\\* \\`code\\` \\[x](y) \\<b> \\&amp;  \n\\---'],
  'images': ['Look<div class="inline-note-image-wrap" contenteditable="false"><img class="inline-note-image" src="/api/uploads/images/1.png" alt="My cat"></div>end', 'Look  \n![My cat](images/1.png)  \nend'],
  'nothing is escaped that does not need it': ['Headings, too!<br><b>R&amp;</b> done!<br>a drawing <img src="/api/uploads/images/2.png" alt="Shopping|bg:rules">', 'Headings, too!  \n**R&** done!  \na drawing ![Shopping](images/2.png)'],
  'right-to-left text': ['<div dir="rtl">שלום <b>עולם</b></div>', 'שלום **עולם**']
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent('<!doctype html><title>Markdown</title>');
  await page.addScriptTag({ content: helper });
  const results = await page.evaluate(cases => Object.fromEntries(Object.entries(cases).map(([name, [html]]) => [name,
    noteMarkdown.noteHtmlToMarkdown(html, { image: (src, alt) => noteMarkdown.imageMarkdown(src.replace('/api/uploads/', ''), alt) })])), cases);
  let failed = 0;
  for (const [name, [, expected]] of Object.entries(cases)) if (results[name] !== expected) { failed++; console.error(`${name}:\n  got      ${JSON.stringify(results[name])}\n  expected ${JSON.stringify(expected)}`); }

  const file = await page.evaluate(() => {
    const note = { noteTitle: 'Trip &amp; "plans"', noteBody: 'Before<div class="kept-checklist-anchor"></div>After', isCbox: true, pinned: true, archived: false, trashed: false,
      createdAt: '2026-01-02T03:04:05.000Z', updatedAt: '2026-01-03T03:04:05.000Z', binder: 'Home: 1', labels: [{ name: 'Two words', added: true }, { name: 'Off', added: false }],
      checkBoxes: [{ id: 1, data: '<b>Pack</b>', done: true, indentLevel: 0 }, { id: 2, data: 'socks<br>and shoes', done: false, indentLevel: 3 }, { id: 3, data: '# Book', done: false }] };
    return noteMarkdown.noteMarkdownFile(note, { title: noteMarkdown.noteHtmlToText(note.noteTitle), body: noteMarkdown.noteBodyToMarkdown(note), images: { top: ['![](images/a.png)'], bottom: [] } });
  });
  assert.equal(file, `---
title: "Trip & \\"plans\\""
created: 2026-01-02T03:04:05.000Z
updated: 2026-01-03T03:04:05.000Z
tags:
  - "Two words"
binder: "Home: 1"
pinned: true
---

# Trip & "plans"

![](images/a.png)

Before

- [x] **Pack**
  - [ ] socks  
    and shoes
- [ ] \\# Book

After
`);
  assert.equal(failed, 0, `${failed} conversions differ`);
  console.log(`Markdown export: ${Object.keys(cases).length} conversions and a whole note are right.`);
} finally { await browser.close(); }
