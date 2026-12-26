<div align="center">

<img src="assets/hero.svg" alt="dsh-chrome-bridge — native browser tools for DSH, inside the Chrome you already use" width="760" />

<p>
  <a href="https://github.com/OrderG-X/dsh-chrome-bridge/releases"><img src="https://img.shields.io/github/v/release/OrderG-X/dsh-chrome-bridge?label=release&color=4D6BFE" alt="release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT" />
  <a href="https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo"><img src="https://img.shields.io/chrome-web-store/v/bippcbbbipppmhjkjomgdnjbooecbimo?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white&color=4285F4" alt="Chrome Web Store" /></a>
  <img src="https://img.shields.io/badge/chrome-%E2%89%A5%20116-4285F4?logo=googlechrome&logoColor=white" alt="Chrome >= 116" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-000000" alt="macOS | Windows | Linux" />
  <img src="https://img.shields.io/badge/standalone%20CLI-Node.js%2018%2B-43853d?logo=node.js&logoColor=white" alt="Standalone CLI uses Node.js 18+" />
  <img src="https://img.shields.io/badge/CDP-chrome.debugger-4D6BFE" alt="chrome.debugger" />
</p>

<p>
  <a href="README.md"><b>English</b></a> ·
  <a href="README.zh.md">简体中文</a> ·
  <a href="docs/NOTES.zh.md">Development notes</a>
</p>

</div>

---

**Fast Chrome control for DSH, including text-only models.** Click, fill and verify in the Chrome you already use, with your existing tabs and logins.

> **What it is:** a DeepSeek Harness (DSH) plugin that lets the model operate the Chrome you already use: open pages, click, type, fill in forms, read pages, take screenshots and work across tabs, with your existing logins.
>
> **Use it for:** "fill in this web form", "check this admin page for me", "screenshot this site", or anything else the model has to do inside a browser.
>
> **Install** on macOS, Windows or Linux with Chrome 116+. Add `dsh-chrome-bridge` from the DSH Plugins page, restart DSH, then add DSH Bridge from the [Chrome Web Store](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo). DSH includes Node.js. A standalone `cb` installation needs Node.js 18+.
>
> **Chrome’s yellow debugging bar** is Chrome’s normal signal that DSH is controlling a tab. Click **Cancel** to pause control safely. Resume it yourself in the extension panel.
>
> **Chrome and Mac apps** share the same visible cursor style. Use Chrome Bridge for websites and [Mac Computer Use](https://github.com/OrderG-X/dsh-mac-computer-use) for native Mac apps.

![the in-page cursor driving a real page](assets/cursor-demo.gif)

<sub>Every click flies a cursor to the target and labels what it is doing. While it works, the page edge shows a soft glow and the element about to be clicked is outlined. The cursor *does* appear in screenshots; the glow and outline don't, so they never get in the model's way.</sub>

## v2.2.0

- Use `browser_read what=snapshot source=ax` to find controls in closed shadow roots in the main document. The returned refs support clicking, focusing, hovering, and typing. The default `source=dom` keeps the existing fast path.
- Actions on cross-site iframe refs show a small diff from the target frame or tell you when its document could not be verified.
- On macOS, the optional `dsh-mac-computer-use` companion is suggested for native file pickers and download prompts. Chrome permissions are unchanged.

## 🆕 v2.1 — Faster Chrome control with text-only models

- **Single-hop clicks.** The extension resolves a numbered target and clicks it in one local request.
- **Several steps in one call.** Use `browser_batch` to click, fill forms and wait in order, with one page observation at the end.
- **Smaller results by default.** `observe="diff"` returns what changed, saving tokens when the rest of the page stays the same.
- **Read, act and verify in text.** DeepSeek and other text-only models can use numbered snapshots to complete ordinary forms, searches and admin workflows without screenshots.

### Also included since v2.0

- **`browser_record`** — the 15th tool. One call records the tab into a real animated `.gif` (pure-JS encoder, no dependencies; plus a 3×3 keyframe sheet). `format=mp4|webm` uses local `ffmpeg` only when explicitly asked, and falls back to `.gif` when it isn't installed.
- **Numbered screenshots** — `marks: true` draws Set-of-Mark numbers on the clickable elements in view (drawn off-DOM, so the page's DOM is never mutated) with a legend; `maxWidth` (default 1280, `0` off) scales images down to save tokens.
- **Cross-site iframes** — `browser_read` (snapshot/text), `browser_click`, `browser_input` and `browser_fill` now work inside cross-origin frames, using the existing `scripting` permission in the isolated world. No new permission. (File uploads inside a cross-site frame are still out of scope.)
- **Network mocking + redacted HAR** — `browser_devtools` gains `mock` / `unmock` / `mocks` / `har_start` / `har_export`. Mocks survive reloads and downloads; HAR 1.2 is scrubbed of Authorization / Cookie / API keys / tokens / secret fields inside the extension before it is written (`0600`, exclusive create).
- **Several browsers and profiles at once** — each host registers in `hosts/<pid>.json`; `browser_tabs action=profiles`, a `profile` argument, `profile:tabId` names, `cb profiles`, and `cb --host` / `--profile`. A store build and an unpacked build of the same browser are detected as duplicates and the higher version wins.
- **Protected sites, welcome page, stronger confirmation** — the list starts empty and only holds domains you add in the popup; reads and actions there first open a nonce-checked confirmation window (Deny focused, `Esc` denies, approval lasts 15 minutes). The red **Stop DSH (Alt+Shift+X)** button is unmissable, and `welcome.html` opens only on a first store install.
- **Zero new permissions** — the manifest still asks for exactly `debugger`, `tabs`, `scripting`, `tabGroups`, `alarms`, `nativeMessaging`, `storage` and `<all_urls>`, so existing installs update without being disabled.

## ✨ Why another browser bridge?

Every existing option makes you click something, every time:

| Option | What goes wrong |
|---|---|
| `chrome-devtools-mcp --autoConnect` | Chrome asks *"Allow remote debugging?"* on **every** connection |
| Browser MCP (store extension) | You must click the extension icon → **Connect** on **every** tab |
| WebSocket-based bridges | Open a TCP port and trust anything that can reach it |
| **dsh-chrome-bridge** | Nothing to click. Nothing listening on a port. |

Three things make the difference:

- 🔌 **Native messaging, not a port.** The extension talks to a local Node host over Chrome's native messaging pipe; the CLI reaches the host through a `0600` Unix socket guarded by a token. No TCP port to scan, no origin to spoof.
- 🎯 **`chrome.debugger`, not injected scripts.** Clicks and keystrokes are dispatched as real CDP `Input.*` events, so they carry a user gesture — popups open, focus works, and sites that reject synthetic events behave normally. Screenshots, network, console and raw CDP come for free.
- 👀 **A cursor the human can see.** A translucent blue arrow with a "🌐 DSH" name tag glides along a gentle arc to the target; the tag says what it is doing (click / type / drag / scroll) and each click leaves a soft ripple. It shares one style with the desktop cursor of [dsh-mac-computer-use](https://github.com/OrderG-X/dsh-mac-computer-use) (solid there, with a monitor icon), so you can tell at a glance whether the work is in the browser or on the desktop. It sits above modals and fullscreen, and picks up where it was after a navigation. Because it is rendered inside the page, **it appears in screenshots**.

## 🏗 Architecture

```
DSH's agent  (provided by the harness — this repo ships none)
  ├── browser_* tools  (DSH plugin)  ─┐
  └── cb CLI           (shell)       ─┤
                                      ▼
                     Unix socket  /tmp/dsh-bridge-<uid>/   (0700 dir + token)
                                      ▼
                     Node native host  ←─ native messaging (stdio) ─→  Chrome extension (MV3)
                                                                            │ chrome.debugger
                                                                            ▼
                                                                       real CDP
```

**This repo ships no agent** — the agent above is DSH's own; we only give it hands.

The extension ID is fixed by the public key embedded in `plugin/vendor/extension/manifest.json`, so it is **identical on every machine** and the native-host registration never needs editing. The Web Store build has its own store-assigned ID; the host accepts both.

## 🚀 Install

**DSH compatibility:** 0.3.x and 0.4.x, including their alpha, beta and RC updates. The package's DSH requirement is `<0.5.0-0` (no new minimum version), so earlier supported releases remain eligible. The verified builds are 0.3.0-rc.4, 0.3.0-rc.5 and 0.4.0-alpha.1 on macOS and Windows. Other eligible builds are not claims of completed testing; 0.5.x and later are not yet supported.

**The host ships inside the plugin package.** Adding the plugin copies the native host and the MV3 extension into place and registers native messaging for you — no `git clone`, no `install.sh`, no `python3`.

Use **macOS, Windows or Linux** with **Google Chrome 116+**. The plugin uses DSH’s bundled Node.js. If you run `cb` on its own outside DSH, install **Node.js 18+**.

**1.** Sidebar → **Plugins** → **Add plugin** → enter this package name → Install → Enable → **restart DSH**:

```
dsh-chrome-bridge
```

It is an npm package. When DSH installs by package name and can't reach the official npm registry, it falls back to the npmmirror mirror in China, so GitHub is never needed. You can also paste the release tarball `https://github.com/OrderG-X/dsh-chrome-bridge/releases/latest/download/dsh-chrome-bridge.tgz`, which needs GitHub access.

**2.** The plugin installs the host on first load (`~/.dsh/chrome-bridge`, `~/dsh-bridge-extension`, plus `com.dsh.bridge.json` in Chrome's `NativeMessagingHosts`). All that's left is getting the extension into Chrome — pick one:

**Recommended: install from the Chrome Web Store** — open the [DSH Bridge store page](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo) → **Add to Chrome**. No Developer mode, and the extension updates itself.

**Or: load it unpacked** (to run the newest extension from the repo). Chrome 137+ removed `--load-extension`, so that click has to be yours; the plugin walks you to it:

- the first time a `browser_*` tool finds nothing to talk to, it **opens `chrome://extensions` in a background tab** and **puts `~/dsh-bridge-extension` on your clipboard** (once per session; the error text repeats the steps);
- in the file picker press **⌘⇧G**, then **⌘V**, then Enter — no folder hunting (Windows: paste into the picker's address bar, then Enter; Linux: **Ctrl+L**, paste, Enter).

Do it once, ever:

1. open `chrome://extensions`
2. enable **Developer mode** (top right)
3. **Load unpacked** → **⌘⇧G** → **⌘V** → Enter (the folder is already on your clipboard; Windows / Linux: see above)

From a source checkout, `./bridge setup` does exactly this in one command: installs the host, opens the page, copies the path, and waits until the extension connects — printing ✅ when it does.

**3.** Verify (the `cb` CLI is installed along the way):

```bash
cb status     # host pid … | extension connected: ✅
cb tabs
```

Until step 2 is done the `browser_*` tools fail **loudly with exactly these steps** — never silently.

**To let DSH upload files into web pages**: in `chrome://extensions` open DSH Bridge's **Details** and turn on **Allow access to file URLs** (Chrome keeps it off by default, and uploads fail while it is off; the extension popup also shows a "File uploads · Open" row). With it on, when DSH clicks a page's upload button the system file picker stays closed and DSH hands the file over itself.

### 🧩 The sixteen native tools

| Tool | What it does |
|---|---|
| `browser_tabs` | list / find / open / close / activate tabs (`open` defaults to `wait="dom"` + `observe="diff"`), and **`profiles` to see every connected browser / profile**; pass `profile` to target one |
| `browser_read` | **numbered list of clickable / fillable elements** (`snapshot` — **same-origin *and* cross-site iframes included; elements in a cross-site frame get a high number range (≥ 10001) and work with the same `ref`**; `mode="page"` mixes headings/paragraphs with refs, document-side `diff=true`, `scope=viewport`, `query`, `limit` / `cursor` paging), visible text, **Markdown**, **tables**, HTML, attributes, page info |
| `browser_click` | single-hop fast click by element number (`ref`), selector, text, or coordinates — `button`, `count`, `expect`, default `observe="diff"`; works inside cross-site iframes too; reports **what was covering the target** and newly opened `window.open` tab ids |
| `browser_input` | type (with `clear` / `submit`), fill, check, press keys, select, upload, focus, hover, fast scroll — default `observe="diff"`; typing, selecting, hovering and scrolling also work inside cross-site iframes; file uploads stay top-document only |
| `browser_fill` | **fill many fields in one call** — `fields` is a list of `{ ref, value }` (checkboxes **`{ ref, action: "check", checked }`**, dropdowns `action: "select"`), plus `submitRef`, `expect`, and default `observe="diff"` |
| `browser_nav` | go to a URL, **back / forward / reload**, with `wait="dom"|"load"|"idle"|"none"` (default `dom`), `expect`, and default `observe="diff"` |
| `browser_batch` | **run 1–12 safe sequential steps in one turn** (`click`/`type`/`key`/`select`/`check`/`fill`/`hover`/`scroll`/`wait`/`nav`) on one tab with a single trailing observation; stops automatically on navigation, dialog, protected site, error, or human takeover |
| `browser_screenshot` | screenshot **returned as an image** (viewport / full / element); **JPEG by default**; **`marks: true`** numbers the clickable elements in view and appends a legend (Set-of-Mark), **`maxWidth`** (default 1280, `0` off) scales it down to save tokens |
| `browser_eval` | run JS in the page |
| `browser_wait` | wait for an element, **text, a URL or a response URL** (`responseUrl`) — **network idle** (`network: "idle"`), **a new tab** (`newTab: true`), or for it to go away (`gone`) |
| `browser_dialog` | release alert / confirm / prompt |
| `browser_drag` | drag by element number, selector, **visible text** or coordinates — HTML5 drag-and-drop and mouse-driven widgets (sliders, sortable lists) |
| `browser_download` | **Download files** to Downloads or the session's working directory, preserving existing files. Use **`click: true`** to click the page's export button and capture supported file responses (up to 45 MB) or `blob:` / `data:` downloads (up to 300 MB). |
| `browser_devtools` | **console output + uncaught JS errors, network requests (status, timing), a request's response body**; **`mock` / `unmock` / `mocks`** serve fake responses that survive reloads and downloads, **`har_start` / `har_export`** write a HAR 1.2 with secrets redacted inside the extension |
| `browser_handoff` | **hand the page back to you** — login, captcha, 2FA or a payment approval: it pauses, shows a small banner in the page and a note in the panel, and continues only after you click **“I'm done”** |
| `browser_record` | **record the tab as a real animated `.gif`** you can double-click to watch (pure-JS encoder, no dependencies, plus a 3×3 keyframe contact sheet); `format=mp4`/`webm` uses local `ffmpeg` only when explicitly asked, and falls back to `.gif` if it is missing |

> A freshly installed bundle is not hot-loaded; DSH must be restarted once.
> `dsh plugin add` from the CLI refuses the app-managed profile — use the sidebar there.
> Updating: on DSH 0.2.2 or later, open the bundle on the Plugins page and click "Update to …"; on older DSH, uninstall and install again. A new version can be installed about a day after release, because the pnpm that DSH uses skips brand-new versions by default; to get it right away, use the release tarball (a tarball install can't use Update later).

### 🌍 Tool text in English or Russian

What the model reads for the `browser_*` tools — descriptions, parameter docs, the errors for bad arguments or a missing connection, the result messages the tools write themselves (tabs, snapshots, waits, clicks, downloads, DevTools…; page text and captured DevTools data stay as they are), and the install steps shown when Chrome isn't connected — is Chinese by default. Point `config.locale` at `en` or `ru` and DSH hands the model English / Russian text instead; tool names and arguments stay exactly the same:

```yaml
# the profile's patch layer, e.g. ~/.dsh/profiles/<profile>/cordis.patch.yml
- id: chrome-bridge
  config:
    locale: en      # en | ru | zh (default)
```

Restart DSH after changing it — the descriptions are part of the context a session gets when it starts. A translation that misses a key, or drops a `%placeholder` the Chinese text needs, falls back to Chinese for that one string, so nothing ever comes out half-empty or with a missing detail. Still Chinese: the state words inside snapshot lines (checked, expanded, disabled, read-only…, the option count and the cross-site frame note); the few texts the browser extension assembles itself (some of its own error messages and the truncation notes on very long page text) and the native host's own messages (for example when the extension doesn't answer in time) — those live in the extension / host and get their own change; the reason the host writes to `launch-error.txt` when it can't start; and the trace logs that only show up in DSH's log for developers.

### 👀 What you see while it works

- **Click the toolbar icon** for a live panel (in English, Chinese or Russian, following Chrome's language): whether Chrome ↔ local helper ↔ DSH are connected, **which DSH conversations are driving which tabs** (jump to a tab, or release it with one click), the last actions with their errors, a **pause switch** that makes the browser off-limits until you turn it back on, and *Copy report* for bug reports. The icon badge shows how many tabs are under control (`!` = helper down, `⏸` = paused).
- **In DSH, Plugins → Chrome Bridge** has a settings card too: connection status, whether the extension is the local or the Web Store build, which tabs are under control (release them all with one click), plus pause, on-page-cursor and separate-window switches. When it isn't connected it tells you the missing step and can open the install page for you. **Resuming control only works from the Chrome extension panel** — the model can reach the DSH side as well, so that click has to be yours.
- **Protected sites are opt-in.** In the popup you can add a hostname (a bank, a payment site). From then on, before the agent reads or acts there, a separate confirmation window asks you: **Deny** is focused, `Esc` denies, an approval lasts 15 minutes for that tab and origin. The list starts empty, so nothing changes until you add a site.
- **Emergency stop: `Alt+Shift+X`** pauses every tab at once, from any Chrome tab; the panel also has a big red **Stop DSH** button. Pressing **Cancel** on Chrome's debugging banner now *pauses* too: the agent lets go, does not retry, and the page stays off-limits until you switch control back on in the panel. Rebind the shortcut at `chrome://extensions/shortcuts`.
- **It gets out of your way.** If you use the keyboard or mouse in a tab the agent is driving, it notices, stops its own input and asks you to hand control back. When a step genuinely needs you — sign-in, captcha, 2FA, a payment confirmation — the agent calls `browser_handoff`, shows a small banner in the page plus a note in the panel, and waits for **“I'm done”**.
- **Every action reports what changed and auto-observes compact diffs.** `click`, `input`, `fill`, `nav`, `drag` and `batch` default to `observe="diff"`, returning a compact change summary plus incremental page diff on same-origin non-protected pages without dialogs — eliminating follow-up `browser_read` turns.
- **New pages open in their own Chrome window.** Pages the agent opens go into a separate "work" window of the same Chrome profile, so your logins are all there, but your own window gets no new tabs and keeps focus; the window opens in the background and later pages join it. Close it whenever you like — the next page opens a new one. Prefer background tabs in your current window? Turn off *Open new pages in a separate window* in the panel or the DSH settings card (`cb window off`).
- **The agent never falls back to the tab you are looking at.** A `browser_*` call without `tab` keeps using the tab that session opened or last named; if there is none it fails and says so. Acting on your current tab takes an explicit `tab="active"`.
- Every tab the agent touches **gets a tab group titled "DSH · <conversation title>"** ("DSH at work" when there is no title). Your own tabs are grouped in place and never move; only tabs the agent opened are gathered together, and pinned tabs or tabs already in one of your groups are left alone. The group is taken apart the moment it lets go — after 5 minutes idle, on `cb detach`, if the tab is closed, or if you press *Cancel* on Chrome's debugging banner (which pauses the bridge).
- The little mouse (favicon + toolbar icon) means **there is actually a cursor in that page**: it lights up when the agent draws its on-page cursor (clicking, typing), and goes away when that cursor is hidden, the page navigates, or the agent lets go. Reading a page never lights it up.
- Inside the page, the on-page cursor draws every click, keystroke, drag and scroll — and it appears in screenshots (the edge glow and target outline don't). Choose **Fast (default, visible cursor without delaying clicks) / Smooth (waits for glide) / Off** in the panel. Password fields only ever show dots.

### 🛠 From source (development)

```bash
git clone https://github.com/OrderG-X/dsh-chrome-bridge.git
cd dsh-chrome-bridge
./install.sh        # macOS only: same layout as the plugin's auto-install, plus the manager CLI
./bridge status     # repo / installed / running version + connection
```

`./install.sh` is macOS only. On Windows or Linux, skip it and install the plugin in DSH — the host and the native-messaging registration are set up for you on first load.

Then point DSH at the checkout for the native tools: **Plugins → Add plugin** → `/absolute/path/to/dsh-chrome-bridge/plugin` (a `link:`, so a `git pull` is enough to update).

## 📖 Usage

### `cb` — from the shell

```bash
cb doctor / cb status / cb version / cb reload   # checklist with fixes / hot-reload the extension
cb profiles [--json]                    # every live browser / profile (store + unpacked, duplicates merged)

cb tabs                                 # list tabs (* = active)
cb find <keyword>                       # filter by title/URL
cb open <url> [--front]                 # new tab in the work window (background) or in front
cb close <tab> / cb attach|detach <tab>
cb window [on|off]                      # separate work window (default) or background tabs
cb info   active                        # title, URL, viewport, pending dialog
cb logs                                 # recent actions and errors

cb text   active [selector]             # visible text (best first read)
cb html   active [selector]
cb attr   active <selector> <name>
cb wait-for active "<selector>"         # wait until it exists and is visible

cb eval   active "<js>"                 # run JS in the page
cb eval   active --file page.js         # ...or from a JS file
cb click-el   active "<selector>"       # real mouse event
cb click-text active "Sign in"
cb click  active <x> <y>
cb type   active "text" --into "<selector>"
cb key    active Enter                  # combos: "meta+a"
cb focus / cb select / cb upload / cb hover / cb scroll
cb dialog active accept                 # release an alert/confirm — otherwise the page hangs

cb nav    active https://example.com
cb shot   active --out /tmp/x.png       # --full whole page, --sel "<selector>" one element
cb console active / cb network active --reload
cb record active --ms 5000 --out /tmp/frames   # screencast frames (for GIFs; browser_record saves one directly)
cb cursor active click 400 300          # drive the cursor by hand
cb cdp    active Page.reload '{}'       # raw CDP escape hatch
```

`active` can be replaced by a tab id, or by `<profile>:<tabId>` when several browsers are connected. Every command also takes `--host <id|label>` / `--profile <id|label>` (prefix match on id, label or browser name). Add `--json` for raw output.
Clicks and typing move the visible cursor by default; pass `--no-cursor` to skip it.

### Management

```bash
dsh-chrome-bridge status      # repo / installed / running version + connection
dsh-chrome-bridge update      # sync code + hot-reload the extension (no Chrome clicking)
dsh-chrome-bridge test        # end-to-end self test
dsh-chrome-bridge logs        # extension log + host log
dsh-chrome-bridge uninstall
```

## 🔒 Security

Be honest about what this is: **the extension can read and control every page you are logged into.**

- The bridge is **local-only**. Native messaging is a private pipe; the CLI socket is `0600` and additionally token-guarded. **It opens no network listener of its own** (the DSH settings card goes through DSH's built-in local web server; that route only accepts loopback, rejects cross-site requests, and cannot resume control).
- **No remote code.** The extension ships its code in the package and injects `in-page-cursor.js` as a file via `chrome.scripting.executeScript({ files })`. `browser_eval` runs JavaScript in the controlled page with `userGesture: false` by default. The CDP whitelist excludes `Target.*`, `Browser.*`, `Storage.*` and `DOM.setFileInputFiles`.
- **Downloads.** URL downloads from public pages block localhost and private-network destinations. A page on localhost or a private address can download from its own hostname across ports. The plugin does not forward Chrome cookies to cross-site URLs. For the cross-CORS download fallback, the plugin queries `Network.getCookies` only for same-site URLs, and extension v2.0.0 requires those URLs to share the hostname of the current controlled tab.
- **Recordings stay local.** Screencast frames are encoded into a GIF by a bundled encoder on your machine; `ffmpeg` runs locally and only when you explicitly ask for `mp4`/`webm`. Files are created with `0600` and never overwrite an existing file.
- **HAR is redacted before it exists.** Authorization, Cookie, API-key and token headers, secret-named query/JSON/form fields, URL credentials and credentials embedded in referer/location headers are stripped inside the extension; the file is written `0600`, exclusive create. Redaction is pattern-based — still treat a HAR as sensitive.
- **Network mocks never leave the tab.** Rules live in extension memory for 10 minutes, are served through CDP Fetch only on the controlled tab, and disappear on detach, pause or restart.
- **Protected sites are opt-in.** The list is empty until you add a hostname in the popup; it stays in `chrome.storage.local`, is never logged, and only the popup can change it or answer its confirmation window. A grant lasts 15 minutes for one tab + origin.
- Chrome shows a permanent *"… is debugging this browser"* banner while attached. That banner is the point — you can always see that it is active.
- Anything that can already run as your user can read your Chrome profile; this does not widen that boundary. It does make it *convenient*, which is worth a thought before leaving an agent unattended.
- **Once the DSH plugin is installed, the model drives your browser without asking.** Plugin tools run inside the DSH host process, so they are *not* gated by the workspace sandbox or the approval prompts that guard `bash`. That is what "native" buys you — and it means an unattended agent holds your browser. Disable the plugin in the sidebar if you want that gate back.
- Detach any time: **`Alt+Shift+X`** (emergency stop), the red **Stop DSH** button in the panel, click **Cancel** on the banner (pauses — resume in the panel), or `cb detach <tab>`.

## ⚠️ Limitations

- **Windows and Linux support is new** — a daily CI run on GitHub's Windows and Linux machines installs it, connects a real Chrome and reads a page, but it has not been used on a real person's PC yet. Please open an issue if something breaks. On Windows it also registers for Edge (untested).
- **`chrome://` pages are unreachable** — Chrome forbids injection there. Use a normal tab.
- An `alert()` blocks the page: `cb info` warns you, `cb dialog accept` releases it.
- Chrome defers `alert()` in background tabs until the tab is focused.
- Without the Web Store, Chrome 137+ (no more `--load-extension`) needs one manual load through `chrome://extensions`.
- The Web Store build lags the repo a little: new extension versions wait for store review.

## 🔎 Related projects

The DSH browser-plugin space is already busy — these are worth a look:

- [dsh-plugin-browser-use](https://github.com/fatmind/dsh-plugin-browser-use) — reuses your logged-in Chrome, exposes `wc3_*` tools
- [dsh-plugin-browser](https://github.com/menotbobbybrown/dsh-plugin-browser) — Playwright-based browser automation plugin
- [dsh-browser-bridge](https://github.com/liyongzheng666/dsh-browser-bridge) — localhost WebSocket bridge with a Firefox extension
- [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) — the curated catalog of DSH plugins

What is different here: **no listening port** (native messaging), **real CDP input events** via `chrome.debugger`, and an **on-page cursor that shows up in screenshots**.

## 💬 Feedback

Found a bug or want a feature? [Open an issue](https://github.com/OrderG-X/dsh-chrome-bridge/issues/new/choose). Including your DSH and plugin versions helps a lot.

## 🤝 Contributing

Issues and PRs welcome.

`docs/NOTES.zh.md` is the running log of every pitfall hit while building this — read it before changing the extension or the plugin; it will save you a day. It also documents a way to **verify the plugin without restarting your app** (throwaway profile + headless).

MIT licensed.
