# Save to Kept

A browser extension for Chrome, Edge, and Firefox that saves the page you're on,
a link, or the text you've selected as a note on your Kept server.

It opens your server's quick add link, `/new#title=…&text=…&url=…&close=1`, in
a small window. Kept saves the new note, says so, and closes the window a
moment later. Move the mouse in it or start typing and it stays open, so you
can add to the note. The extension never talks to your server itself: it uses the
account you're signed in to in that browser, needs no password or token, and
asks for no access to the sites you visit. It only reads the tab you're on
when you click it.

The same link works without the extension, for example as a bookmarklet:

```js
javascript:void open('https://kept.example.com/new#'+new URLSearchParams({title:document.title,url:location.href,text:String(getSelection()),close:1}),'kept','width=520,height=720')
```

It can also give new notes labels, a colour, and a pattern, chosen on its
options page. They're passed in the same link:

- `label`: once per label, matched to yours whatever the case, and created if
  you don't have it yet.
- `color`: one of Kept's note colours, by name, such as `aqua`.
- `pattern`: one of Kept's patterns, such as `lemons`.

Kept ignores colours and patterns it doesn't know. These need Kept 1.9.10 or
later; older servers save the note without them.

## Use it

- Click the Kept button in the toolbar, or press Alt+Shift+K.
- Or right-click a page, a link, or selected text and choose Save to Kept.

The first time, enter your Kept server address on the options page.

## Try it from this folder

- Chrome or Edge: open `chrome://extensions`, turn on Developer mode, choose
  Load unpacked, and pick this folder.
- Firefox: open `about:debugging#/runtime/this-firefox`, choose Load Temporary
  Add-on, and pick `manifest.json`.

## Package it

`npm run extension:zip` writes `dist/kept-browser-extension.zip`. It first
rebuilds `appearance.json`, the colours and patterns the options page shows,
from Kept's palette in `shared/`.

`npm run test:extension` runs its test in Chromium (after `npm run build`).
