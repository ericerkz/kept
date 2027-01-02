<div align="center">
  <img src="docs/assets/images/kept-logo-transparent.png" alt="Kept logo" width="96">
  <br>
  <img src="docs/assets/images/kept-wordmark-transparent.png" alt="Kept" width="180">

# Kept

### Google Keep-style notes, on your device, your server, or Kept Cloud

</div>

<p align="center">
  Kept is an open-source notes app for the web, iOS and Android. Fast, colourful, offline-first, and designed to stay simple.
</p>

<p align="center">
  <a href="https://apps.apple.com/ca/app/kept-notes/id6768974473">
    <img src="https://img.shields.io/badge/App%20Store-Kept%20Notes-000000?logo=apple&logoColor=white" alt="Download Kept Notes on the App Store">
  </a>
  <a href="https://play.google.com/store/apps/details?id=xyz.keepitkept.app">
    <img src="https://img.shields.io/badge/Google%20Play-Kept%20Notes-000000?logo=googleplay&logoColor=white" alt="Get Kept Notes on Google Play">
  </a>
  <a href="https://ko-fi.com/kept_notes">
    <img src="https://img.shields.io/badge/Ko--fi-Support%20Me-ff5e5b?logo=ko-fi&logoColor=white" alt="Ko-fi">
  </a>
</p>

<p align="center">
  <a href="https://cloud.keepitkept.xyz/">
    <img src="docs/assets/images/kept-cloud-button.svg?v=b1ee644e564b" alt="Get Kept Cloud — sync across your devices" width="360" height="110">
  </a>
</p>

<p align="center">
  <a href="#self-hosting">Self-host Kept</a> ·
  <a href="#technical-documentation">Technical documentation</a> ·
  <a href="translations/README.md">Help us translate Kept!</a>
</p>

## Use Kept your way

### Your own server

Run Kept with Docker and keep control of your data. Access your notes in a browser or sync with the native mobile apps.

### Kept Cloud

Add sync, backups, collaboration and web access without maintaining your own infrastructure.

### On your device

Keep notes on your device with no account or server. Use the native app offline, back up your notes, or move them to a server later.

## Screenshots

### Web app

<a href="docs/assets/images/kept-web.png"><img src="docs/assets/images/kept-web.png" alt="Kept web app in light and dark theme" width="100%"></a>

### Mobile

<a href="docs/assets/images/kept-mobile.png"><img src="docs/assets/images/kept-mobile.png" alt="Kept on a phone, with the note editor, code blocks and nested checklists" width="100%"></a>

### Features

<a href="docs/assets/images/kept-features.png"><img src="docs/assets/images/kept-features.png" alt="Rich notes, drawings, code blocks, reminders, colours and patterns, sharing" width="100%"></a>

## More than basic notes

- Text and rich notes, including code blocks with syntax highlighting
- Voice notes: record up to an hour in the iOS and Android apps, with live transcription on supported phones, and play them back on any device
- Rich hyperlinks - copy and paste just a URL and a pretty whole-card preview will get created
- Nested checklists with drag-to-reorder
- Images, drawings, links and file attachments
- Labels, binders, colours and backgrounds
- [Passcode-protected encrypted notes](#locked-note-encryption), using AES-256-GCM for note content, images and attachments
- See [Search and filters](docs/search.md) for search operators and creation-date examples.
- Customisable appearance, note density, checklist behaviour and shared-note organization
- Time-based (one-off or recurring) and location-based reminders.
- Native iOS and Android widgets
- Apple Watch companion app included with the iOS app
- Siri note creation without opening Kept on supported iPhones running iOS 27 or later
- [Save to Kept browser extension](#save-to-kept-browser-extension) for Firefox and Chrome
- Native sharing - share links, photos, files to kept on iOS or Android and they will automatically make a note with that captured
- Real-time collaboration and shared binders
- Offline-first sync
- Google Keep Takeout import
- Full backup and restore
- Automated scheduled database backups, with configurable retention
- OIDC / SSO
- OAuth 2.1
- Local and remote MCP access
- On-device Smart Capture on supported phones

## Capture from anywhere

Share links, photos, text and files into Kept from other apps. On iOS and Android, Home Screen widgets let you browse notes, tick off checklist items and quickly capture something new.

### Save to Kept browser extension

Save pages, links and selected text from [Firefox](https://addons.mozilla.org/en-CA/firefox/addon/save-to-kept/) or [Chrome](https://chromewebstore.google.com/detail/save-to-kept/goepjfbogohfjpgngkfipflejdmbolmj) (also works in Edge and other Chromium browsers). Your Kept server must run **1.9.10 or later**.

Enter your server address in the extension's options and sign in to Kept in that browser. Save with the toolbar button, the right-click menu, or **Alt+Shift+K** (**Option+Shift+K** on Mac). You can also choose default labels, a colour and a pattern for saved notes.

The extension uses your existing browser sign-in and only reads a page when you use it. It stores no Kept password or access token. See the [extension privacy information](https://keepitkept.xyz/#browser-extension-privacy).

## Open source, by design

Built in the open, with the immediacy of Google Keep and control over where your notes live.

---

# Technical documentation

## Use Kept Locally Without a Server

With the native iOS and Android apps, you can start using Kept without Docker, a server, or a Kept account:

1. Install the native app using the App Store or Google Play links above.
2. Choose **Use on this device** on the welcome screen.
3. Create and organize your notes offline.

Device-only mode keeps your notes, checklists, images, drawings, attachments, labels, and reminders on the device. Sharing, collaboration, web access, access across devices, and server integrations still require a Kept server.

In **Settings → Notes on this device**, use **Save a complete backup** to save your library, or **Restore a backup** to restore it on an iOS or Android device. Save backups somewhere outside the app: deleting the app or losing the device can mean losing its local notes.

If you decide to sync across devices later, choose **Move my notes to a server** in the same section, then choose Kept Cloud or your own server. This transfers your entire local library, including images and attachments.



<a id="self-hosting"></a>

## Install a Server With Docker

Requirements:

- Docker with Compose
- Git

Kept's recommended install path is to use the published Docker image: `ghcr.io/ericerkz/kept:latest`.

```bash
git clone https://github.com/ericerkz/kept.git
cd kept
docker compose up -d
```

Open `http://localhost:6767` and create the first admin account.

Kept stores its database, uploads, attachments, and generated server data in `./data`. Back that folder up if you are not using the built-in backup tools.

<details>
<summary>Alternative: install on Unraid</summary>

Already running Unraid? Install [Kept from Community Applications](https://ca.unraid.net/apps/kept-158xyap1pzllg5?q=kept&view=sidebar) instead of setting up Docker Compose manually.

1. Open **Apps** on your Unraid server and search for **Kept**.
2. Review the storage and port settings, then install.
3. Open Kept's **WebUI** and create your first admin account.

</details>

<details>
<summary>Optional: start the container as a non-root user</summary>

By default, Kept briefly starts as root to prepare the data folder, then runs the app as the user set by `PUID`/`PGID`. You can also start it as non-root from the beginning.

Add `user:` under the existing `kept` service in your Compose file:

```yaml
services:
  kept:
    user: "1000:1000"
```

Replace `1000:1000` with the Linux user and group IDs that should own Kept's files. Prepare the data folder on your host before starting:

```bash
mkdir -p ./data
sudo chown -R 1000:1000 ./data
docker compose up -d
```

With `user:` set, Kept uses that identity and keeps its supplementary groups. `PUID`/`PGID` are ignored, and Kept cannot fix file ownership for you. The data folder and existing files must be writable by that user or one of its groups; mounted secret files must be readable. If permissions prevent access, startup stops with an error.

For Kubernetes, the equivalent pod settings are:

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
```

Use IDs appropriate for your deployment. Your storage driver must support `fsGroup`, or the volume permissions need to be prepared separately. No root startup or extra user-switching capabilities are needed in this mode.

</details>

## Kept Cloud — Hosting Handled for You

Want web access, sharing, and sync across devices without setting up Docker or managing a server? Kept Cloud runs and maintains your own private Kept server for you.

[![Get Kept Cloud — sync across your devices](docs/assets/images/kept-cloud-button.svg?v=b1ee644e564b)](https://cloud.keepitkept.xyz/)

- Hosting, automatic backups, and updates are handled for you.
- Use Kept on iOS, Android, and the web at your own server address.
- Add family, friends, or teammates. Everyone shares one subscription, with no per-user charge.
- Use the same Kept features available when self-hosting.

Visit [Kept Cloud](https://cloud.keepitkept.xyz/) to create your account and set up your server. Once it's ready, open your server address in a browser or connect the native mobile apps.

Kept remains free to self-host on any platform that supports Docker. Device-only mode in the native apps also works without a server or subscription.

## Native iOS App

[Kept Notes is available on the App Store](https://apps.apple.com/ca/app/kept-notes/id6768974473). Use it on your iPhone or iPad without a server, or connect to Kept Cloud or your own Kept server:

- Device-only notes, complete backups and restore, and offline editing with automatic sync when connected to a server.
- Apple Reminders support.
- Location reminders with arrival/departure settings, and the ability to save locations
- Quick share into Kept from the iOS share sheet.
- On-device Smart Capture using Apple Intelligence.
- Apple Watch companion app included with the iOS app from version 1.9.10. Browse pinned notes, checklists and binders, read notes, and tick off checklist items. Record a thought on your watch to turn it into a text note through your paired iPhone.
- Siri can create notes without opening Kept on supported iPhones running iOS 27 or later. For example: **“Hey Siri, create a note in Kept with a reminder to buy the groceries at 7pm tonight.”** You can also say **“Hey Siri, quick note in Kept”** and dictate the note when prompted.
- Move device-only notes to a Kept server later.

<p align="center">
  <img src="docs/assets/images/03-reminders.png" width="220" alt="Kept on iOS: set time reminders or get a reminder when you arrive at or leave a place">
  &nbsp;&nbsp;
  <img src="docs/assets/images/05-checklists.png" width="220" alt="Kept on iOS: reorder checklist items and tuck completed items away">
</p>

## Native Android App

[Kept Notes is available on Google Play](https://play.google.com/store/apps/details?id=xyz.keepitkept.app). Use it without a server, or connect to Kept Cloud or your own Kept server:

- Device-only notes, complete backups and restore, and offline editing with automatic sync when connected to a server.
- Location reminders with arrival/departure settings, background geofencing, and saved places.
- Quick share into Kept from the Android share sheet.
- Home screen widgets for recent notes, pinned notes, filtered labels/binders, quick note creation, and a single selected note.
- On-device Smart Capture using Android's native Gemini Nano when available, or Kept's local Gemma fallback model on Android devices that need it.
- Move device-only notes to a Kept server later.

<img src="docs/assets/images/android-widget.webp" alt="Kept's Android home screen widget showing recent notes and shortcuts to create a note, checklist, drawing, or photo note" width="360">

*Browse recent notes and capture something new from your Android home screen.*

## PWA / Mobile Browser

The Kept web app can also be installed as a PWA on iOS and Android. PWA use requires a Kept server; device-only mode is available in the native apps. For push notifications and reliable mobile installs, serve Kept from a secure `https://` URL. Location-based reminders require the native iOS or Android app.

The short setup guide is on the [Kept website](https://www.keepitkept.xyz/#pwa-mobile).

## Translations

Kept currently supports **English, Chinese (Simplified, 简体中文), French (Français), German (Deutsch), Hebrew (עברית), Japanese (日本語), Lithuanian (Lietuvių), Polish (Polski), Spanish (Español), and Ukrainian (Українська)**. Translation coverage varies by language and platform; messages that haven’t been translated yet use English.

Help translate Kept’s web/in-app UI and native Android/iOS screens together in this repository. New languages and improvements to existing translations are welcome. See the [translation contribution guide](translations/README.md).

## Keyboard shortcuts

<details>
<summary>Show web keyboard shortcuts</summary>

Use **Ctrl** on Windows/Linux or **⌘** on Mac where both are listed. Shortcuts act on the focused field; selecting or deleting notes does not override normal text editing.

### Notes overview

| Shortcut | Action |
| --- | --- |
| Ctrl/⌘ + A | Select all notes in the current view or search, when not editing text or inside a dialog. |
| Delete / Backspace | Move selected notes to Trash on desktop. Does not permanently delete notes already in Trash. |
| Escape | Clear the selection on desktop, or save and close an open note when no popup is open. |
| Escape while dragging | Cancel dragging a note into a binder or reordering labels/binders. |

### Note editing

| Shortcut | Action |
| --- | --- |
| Ctrl/⌘ + Enter | From note text, save the note and start another. Inside a code block, leave the block instead. |
| Ctrl/⌘ + Z | Undo. |
| Ctrl/⌘ + Shift + Z | Redo. |
| Ctrl/⌘ + B / I / U | Apply bold, italic or underline in rich text; these do not format code blocks. |
| Three backticks (` ``` `) on their own line, then Enter | Insert a code block. |

### Checklists

| Shortcut | Action |
| --- | --- |
| Enter | Split the current item at the cursor and create the next row. |
| Enter in an empty “List item” field | Continue with regular text below the list. |
| Tab / Shift + Tab | Indent / outdent an item. When completed-item suggestions are visible, Tab first moves to the suggestions. |
| ↑ / ↓ | Move between checklist rows when the cursor reaches the top or bottom of a row. |
| Backspace at the start of an item | Join it with the preceding item, preserving the text. |
| Backspace / Delete in an empty checklist | Remove the list when it has no items, or only one empty item with no unfinished text below it. Undo restores it. |
| Enter / Space in a checklist menu | Activate the focused action. |
| Escape in a checklist menu | Close the menu and return focus to its button. |

### Code blocks

| Shortcut | Action |
| --- | --- |
| Tab / Shift + Tab | Insert two spaces / remove indentation. |
| Ctrl/⌘ + Enter or Escape | Leave the code block and continue writing below it. |
| Backspace in an empty code block | Replace it with an ordinary text line. |

</details>

## OAuth, MCP, And External Access

Kept includes an optional OAuth 2.1 authorization server for third-party apps and integrations. OAuth clients can request read-only or read/write access to the supported Kept API without receiving a user's password or long-lived local MCP token. See [the OAuth integration guide](docs/oauth.md).

Remote MCP is one consumer of that OAuth layer. Local MCP clients can use stdio with a dedicated token; remote clients such as ChatGPT can connect to the Streamable HTTP endpoint at `/mcp`. OAuth app access and local MCP access are independent, off-by-default settings, so either can be enabled or revoked without affecting the other. Locked notes and permanent deletion have separate shared opt-in controls. See [the MCP setup and security guide](docs/mcp.md).

## Reverse Proxy / HTTPS

Use HTTPS if you want public access, PWA installs, OAuth redirects, or push notifications. Point your proxy at `127.0.0.1:6767`.

Serve Kept at the root of a dedicated domain or subdomain, such as `https://kept.example.com/`. Hosting under a subpath such as `https://example.com/kept/` is not currently supported reliably across the web and native apps. Setting `BASE_URL` to a subpath does not enable subpath support. Use the root address when connecting the mobile apps too.

Realtime presence and collaborative editing use WebSockets at `/api/realtime`, so proxy that path with WebSocket upgrade support.

Apache example:

```apache
# Required once:
# sudo a2enmod proxy proxy_http proxy_wstunnel rewrite ssl
# sudo systemctl reload apache2

<VirtualHost *:80>
    ServerName kept.example.com
    Redirect permanent / https://kept.example.com/
</VirtualHost>

<IfModule mod_ssl.c>
<VirtualHost *:443>
    ServerName kept.example.com
    ProxyRequests Off
    ProxyPreserveHost On

    ProxyPass /api/realtime ws://127.0.0.1:6767/api/realtime
    ProxyPassReverse /api/realtime ws://127.0.0.1:6767/api/realtime

    ProxyPass / http://127.0.0.1:6767/
    ProxyPassReverse / http://127.0.0.1:6767/

    SSLEngine on
    SSLCertificateFile /etc/letsencrypt/live/kept.example.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/kept.example.com/privkey.pem
</VirtualHost>
</IfModule>
```

Nginx example:

```nginx
server {
    listen 80;
    server_name kept.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name kept.example.com;

    ssl_certificate /etc/letsencrypt/live/kept.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/kept.example.com/privkey.pem;

    location /api/realtime {
        proxy_pass http://127.0.0.1:6767/api/realtime;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:6767;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### Advanced config

#### VPN/Tailscale/WireGuard setups

If you access Kept through Tailscale, WireGuard, another VPN, a LAN hostname/IP, or more than one reverse-proxy domain, the CORS settings may be relevant. These setups do not require special CORS settings by themselves; CORS only matters when the browser page and Kept API are reached through different origins, or when you restrict origins with `KEPT_CORS_ORIGINS`. If you use `KEPT_CORS_ORIGINS`, include each exact browser origin you use, such as your Tailnet name, VPN-only domain, LAN IP, or public reverse-proxy domain, including the scheme and port when applicable. Same-origin access does not need extra CORS configuration. Browser sessions use HttpOnly cookies: a separate SPA origin requires an explicit `KEPT_CORS_ORIGINS` allowlist and must be on the same site as the API. `KEPT_CORS_ALLOW_ALL=1` supports bearer-authenticated native/API clients; it cannot authorize cross-origin browser cookies. See the [1.8.2 release notes](docs/releases/1.8.2.md#updating) for upgrade details.

#### Custom header support in the mobile apps

The native iOS and Android app origins are allowed automatically when neither CORS option is configured. You do not need `KEPT_CORS_ALLOW_ALL=1` just to connect the mobile apps. This default allows exact app origins without cross-origin cookie credentials; API authentication is still required. Explicit CORS allowlists and wildcard mode continue to work as configured.

The native iOS and Android apps support optional custom connection headers for reverse proxies or access gateways that require them, such as Cloudflare Access service tokens or shared-secret proxy headers. Configure these only if your proxy setup requires them.

Custom headers help the mobile apps pass normal Kept HTTP requests through a header-auth gateway, including login, loading notes, saving notes, attachments, and settings. They are not a replacement for Kept login; users still need a Kept account/session.

Custom headers do not apply to realtime WebSocket connections. Realtime presence and live collaboration use WebSockets at `/api/realtime`, and browser/WebView WebSockets cannot attach arbitrary custom headers. Behind gateways that require header auth on WebSocket upgrade requests, normal reads/writes should still work, but live updates may only appear after refocusing the app or manually refreshing.

#### OpenID Connect single sign-on

Kept can use an OpenID Connect provider for optional single sign-on. Username/password login stays available by default. Set `BASE_URL`, `KEPT_OIDC_ISSUER`, and `KEPT_OIDC_CLIENT_ID`; confidential clients should also set `KEPT_OIDC_CLIENT_SECRET`. Existing users can choose **Connect SSO account** in Settings. If self-registration is enabled, new users can sign in with the provider and finish creating their Kept account, subject to the existing approval setting. Kept never links accounts by matching email addresses.

After linking and testing SSO for your existing users, including an administrator, you can require SSO with `KEPT_DISABLE_PASSWORD_LOGIN=1`. New users can still register through OIDC when self-registration is enabled; email invitations are paused. See the [OIDC setup guide](docs/oidc.md#require-single-sign-on) for setup and recovery instructions.

The callback URL to register with your identity provider is `https://your-kept.example/api/auth/oidc/callback`. OIDC sign-in is an additional authentication path, not a replacement for Kept's own authorization rules. See the [OIDC setup guide](docs/oidc.md) for configuration and account-linking details.



## Locked-note encryption

Lock a note with a passcode to encrypt its text, checklists, images and attachments on your device before they are saved or synced. Kept uses **AES-256-GCM authenticated encryption**, with a separate random 256-bit key for each note. Your passcode protects that key using **PBKDF2-HMAC-SHA-256 with 600,000 iterations** and a random salt. Encryption uses the platform’s built-in Web Crypto API.

Titles and basic note metadata remain visible. 

## Backups And Restore

For device-only notes, use **Settings → Notes on this device → Save a complete backup** in the native app. The backup includes notes, images, attachments, reminders, and device preferences. Use **Restore a backup** in either native app to restore that library on a device. Backup reminders are optional in-app prompts; they do not create backups automatically.

For servers, admins can choose **User management → Download a full backup** to save a ZIP containing a consistent SQLite snapshot, uploaded images, attachments, and web-push keys for all accounts. This is a server-wide backup containing private data for every user; store it somewhere private. Server environment variables and reverse-proxy configuration must be configured separately on the destination. If you supply VAPID keys through environment variables, configure those consistently on the destination too.

Scheduled daily, weekly, or monthly backups remain database-only SQLite snapshots. The readable JSON/CSV/Markdown exports in Settings are per-user exports, exclude media files, and cannot be imported back into Kept.

<details>
<summary>See automated backup settings</summary>

<p align="center">
  <img src="docs/assets/images/scheduled-backups.png" width="760" alt="Kept's automated database snapshot settings showing a daily backup schedule and the last completed backup">
</p>

</details>

To restore from a backup during setup:

1. Set `KEPT_ALLOW_RESTORE=1`.
2. Restart Kept.
3. Before creating any accounts, upload the full server ZIP or an older `.sqlite` backup from the setup screen. Full ZIP backups restore images and attachments too; SQLite-only backups do not include those files. Device-only mobile backups use a different format and must be restored in a native app.
4. Remove `KEPT_ALLOW_RESTORE` and restart again.

The restore flag is intentionally opt-in so the restore endpoint is not left open on a public instance. Restore uploads and their expanded contents are limited to 20 GB by default; set `KEPT_BACKUP_UPLOAD_MAX` (for example, `40GB`) if necessary, and allow sufficient temporary disk space. A reverse proxy may impose a lower upload limit.

## Updating

```bash
cd kept
docker compose pull
docker compose up -d
```

Your `./data` folder is not replaced by updates.

## Forgotten Password

An admin can set a new password for anyone in User Management. If no admin can sign in, set one from the server itself. Kept can stay running:

```bash
docker exec -it kept-app node server/reset-password.js
```

This lists the accounts. Add a username to set its new password, which is asked for without being shown:

```bash
docker exec -it kept-app node server/reset-password.js <username>
```

The account is then signed out everywhere. If you have also lost your authenticator and backup codes, add `--turn-off-2fa`.

Use your own container's name if it isn't `kept-app`. On Unraid, open the container's **Console** and run the part starting with `node`. Without Docker, run that part in Kept's folder with the same `SQLITE_PATH` or `DATA_DIR` that Kept uses.

This doesn't unlock locked notes, which have their own passcodes.

## Configuration

Useful environment variables are documented in `docker-compose.yml`. The common ones are:

- `BASE_URL`: public origin used for OAuth/callback generation. Required for remote MCP/OAuth and OIDC.
- `KEPT_OIDC_ISSUER` / `KEPT_OIDC_CLIENT_ID` / `KEPT_OIDC_CLIENT_SECRET`: optional upstream OIDC single sign-on provider.
- `KEPT_OIDC_NAME`: label shown on the sign-in button. Defaults to `Single sign-on`.
- `KEPT_OIDC_SCOPES`: scopes requested from the provider. Defaults to `openid profile email`.
- `KEPT_DISABLE_PASSWORD_LOGIN`: set to `1` to require configured OIDC sign-in after linking an enabled administrator and your users. Off by default.
- `KEPT_SESSION_TTL_DAYS`: how many days a sign-in lasts without being used. Each use starts the count again. Defaults to 90 days.
- `KEPT_CORS_ALLOW_ALL` / `KEPT_CORS_ORIGINS`: CORS behavior for remote clients and native shells. Native app WebView origins are allowed automatically when using `KEPT_CORS_ORIGINS`.
- `KEPT_CALDAV_ALLOWED_PRIVATE_ORIGINS`: optional comma-separated origins for trusted CalDAV services on private networks, for example `http://calendar:5232,https://calendar.home:8443`.
- `KEPT_PUSH_ALLOWED_PRIVATE_ORIGINS`: optional comma-separated HTTPS origins for custom private web-push services. Standard browser push providers need no exception.
- `KEPT_TAKEOUT_UPLOAD_MAX`: Google Takeout ZIP upload cap. Defaults to `5GB`; only affects Takeout imports.
- `PUID` / `PGID`: choose the app user/group when the container starts as root. An explicit Compose `user:` overrides these; see the optional non-root setup above.
- `KEPT_ALLOW_RESTORE`: temporarily enables restore from backup during setup.
- `VAPID_SUBJECT`: optional public URL/contact identity for web push. Kept auto-generates VAPID keys if you do not set them; only set this if push notifications need a more explicit public origin.

CalDAV and web-push delivery block private, loopback, link-local, and reserved destinations by default, including for previously saved integrations. If your calendar or custom push service is internal, add only its exact origin (scheme, hostname/IP, and port) to the corresponding setting above and restart Kept. Paths, wildcards, and credentials are not accepted in these settings. An exception lets accounts on the instance reach that service; only list services you trust. CalDAV supports HTTP and HTTPS; push delivery requires HTTPS, and HTTPS certificate checks remain enabled. Use the final CalDAV URL, since redirects are not followed.

These settings govern outgoing integration requests, not the address used to access Kept. They do not require an HTTP/LAN Kept installation to change its own URL or reverse-proxy setup.

### Docker secrets

Secret values can come from mounted files instead of environment variables. For example, add this to your Compose configuration:

```yaml
services:
  kept:
    environment:
      KEPT_OIDC_CLIENT_SECRET_FILE: /run/secrets/oidc_client_secret
    secrets:
      - oidc_client_secret

secrets:
  oidc_client_secret:
    file: ./secrets/oidc_client_secret.txt
```

Put the secret value in that file and keep it out of version control. This example shows only the additions; keep your existing image, ports, volumes, and other settings. If your existing `environment` uses list syntax, add `- KEPT_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret` there instead.

The `_FILE` alternative is supported for `KEPT_OIDC_CLIENT_SECRET`, `KEPT_SMTP_USER`, `KEPT_SMTP_PASS`, `KEPT_SETUP_TOKEN`, `KEPT_METRICS_TOKEN`, `VAPID_PUBLIC_KEY`, and `VAPID_PRIVATE_KEY`. Existing direct variables continue to work. Set only one source per value; an empty direct variable is treated as unset.

Files are read once at startup and must be readable by the runtime user configured through Compose `user:` or `PUID`/`PGID`. Kept removes trailing line endings while preserving spaces. Missing, unreadable, empty, invalid UTF-8, oversized (over 64 KiB), or conflicting secrets stop startup with an error naming the setting, without printing the value. Restart Kept after replacing a secret. The example's `secrets/` directory is excluded from Git and Docker builds; if you use another location, keep it out of version control and the Docker build context too.

### Inviting users by email (optional)

Admins can always create accounts directly from User Management. If you'd rather send someone a link they set their own username/password from, configure an SMTP relay and an admin can turn on "Invite by email" in User Management — the option is hidden entirely until SMTP is configured, and off by default even then.

- `KEPT_SMTP_HOST`: SMTP server hostname. Leaving this unset disables invite-by-email entirely; no UI for it appears anywhere.
- `KEPT_SMTP_PORT`: SMTP port. Defaults to `587`.
- `KEPT_SMTP_SECURE`: set to `1` for implicit TLS (typically port `465`). Defaults to STARTTLS.
- `KEPT_SMTP_USER` / `KEPT_SMTP_PASS`: optional SMTP credentials.
- `KEPT_SMTP_FROM`: the `From` address on invite emails. Defaults to `Kept <no-reply@example.com>`.

This works with any SMTP relay — a personal email account's SMTP, or any transactional-email provider's free tier — nothing here is tied to a specific vendor.

## Development

Kept is an Angular app with a Node/Express backend and SQLite storage.

```bash
npm install
npm run start
```

Useful scripts:

- `npm run build`
- `npm run test:sync`
- `npm run test:proxy-image`
- `npm run test:proxy-image:browser` (run `npx playwright install chromium` once first)
- `npm run api`
- `npm run client`

## Build It Yourself

If you want to build from the local source instead of pulling the published image, use the dev compose override:

```bash
git clone https://github.com/ericerkz/kept.git
cd kept
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

## Acknowledgement

Kept's original UI scaffolding was forked from [aBrihoum/google-keep-clone](https://github.com/aBrihoum/google-keep-clone). The project has since been substantially rewritten and extended into a full self-hosted notes platform — but the visual foundation came from that earlier work, and the credit is gratefully due.
