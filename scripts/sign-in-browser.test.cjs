const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// #244: the Android app opens single sign-on in a Custom Tab through its
// KeptAuthBrowser plugin; without the plugin, or if it fails, the page navigates as before.
const source = ts.transpileModule(fs.readFileSync('src/app/utils/sign-in-browser.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function load({ available, open }) {
  const assigned = [];
  const opened = [];
  const exports = {};
  vm.runInNewContext(source, {
    exports, URL,
    window: { location: { href: 'https://kept.example.com/login', assign: url => assigned.push(url) } },
    require(name) {
      assert.equal(name, '@capacitor/core');
      return {
        Capacitor: { isPluginAvailable: plugin => plugin === 'KeptAuthBrowser' && available },
        registerPlugin: () => ({ open: async options => { opened.push(options.url); if (open === 'fail') throw new Error('No browser'); } })
      };
    }
  });
  return { openSignInPage: exports.openSignInPage, assigned, opened };
}

test('the app opens sign-in through the plugin and stays on its page', async () => {
  const page = load({ available: true });
  assert.equal(await page.openSignInPage('/api/auth/oidc/start?return_url=kept%3A%2F%2Fauth%2Foidc'), true);
  assert.deepEqual(page.opened, ['https://kept.example.com/api/auth/oidc/start?return_url=kept%3A%2F%2Fauth%2Foidc']);
  assert.deepEqual(page.assigned, []);
});

test('if the plugin cannot open it, the page navigates as before', async () => {
  const page = load({ available: true, open: 'fail' });
  assert.equal(await page.openSignInPage('https://idp.example.com/authorize?x=1'), false);
  assert.deepEqual(page.assigned, ['https://idp.example.com/authorize?x=1']);
});

test('older apps and the web navigate as before', async () => {
  const page = load({ available: false });
  assert.equal(await page.openSignInPage('https://idp.example.com/authorize'), false);
  assert.deepEqual(page.opened, []);
  assert.deepEqual(page.assigned, ['https://idp.example.com/authorize']);
});
