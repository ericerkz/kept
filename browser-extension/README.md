# Save to Kept

A browser extension for Chrome, Edge and Firefox that saves the page you're on,
a link or the text you've selected as a note on your Kept server.

It opens your server's quick add link, `/new#title=…&text=…&url=…`, in a small
window, where Kept shows the new note filled in. Close it to save it, as with
any new note. The extension never talks to your server itself: it uses the
account you're signed in to in that browser, needs no password or token, and
asks for no access to the sites you visit. It only reads the tab you're on
when you click it.

The same link works without the extension, for example as a bookmarklet:

```js
javascript:void open('https://kept.example.com/new#'+new URLSearchParams({title:document.title,url:location.href,text:String(getSelection())}),'kept','width=520,height=720')
```

## Use it

- Click the Kept button in the toolbar, or press Alt+Shift+K.
- Or right-click a page, a link or selected text and choose Save to Kept.

The first time, enter your Kept server address on the options page.

## Try it from this folder

- Chrome or Edge: open `chrome://extensions`, turn on Developer mode, choose
  Load unpacked, and pick this folder.
- Firefox: open `about:debugging#/runtime/this-firefox`, choose Load Temporary
  Add-on, and pick `manifest.json`.

## Package it

`npm run extension:zip` writes `dist/kept-browser-extension.zip`.

`npm run test:extension` runs its test in Chromium (after `npm run build`).
