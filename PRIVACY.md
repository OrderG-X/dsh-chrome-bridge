# Privacy Policy — DSH Bridge (Chrome extension)

_Last updated: 2026-12-04 (extension 2.0.0)_

DSH Bridge is a local bridge. **It has no server, no analytics, and no network endpoint of its own.** Nothing it reads is sent anywhere by the extension.

## What the extension can see

When you turn it on, it can read and control the pages in your Chrome — that is its entire purpose:

- page content, DOM, console and network activity of tabs (via `chrome.debugger` / CDP),
- tab list, titles and URLs (`tabs`),
- the pages you are signed into, including form fields if an agent types into them.

It reads these **only while a local agent (DSH) asks it to**, over Chrome's native-messaging pipe to a helper process running as your own OS user.

## Where the data goes

1. Chrome → native host: over Chrome's native messaging pipe (stdio). **Local only.**
2. Native host → your DSH agent: over a Unix socket (`/tmp/dsh-bridge-<uid>/dsh-bridge.sock`, inside a per-user `0700` directory, plus a token file); on Windows over a named pipe with a random name, whose name and token sit in `%TEMP%\dsh-bridge\` in your own user folder. **Local only.**
3. What your DSH agent then does with that content — including sending it to whichever model provider you configured in DSH — is decided by **DSH and your own configuration, not by this extension**. Please read DSH's own privacy terms for that.

The extension itself makes no outbound requests: no telemetry, no update pings, no third-party scripts. **All extension code is in this repository and ships inside the package** — the background worker, the popup, the protected-site confirmation window, the welcome page and the on-page cursor (`in-page-cursor.js`). Nothing is fetched at runtime, and the cursor is injected from the packaged file (`chrome.scripting.executeScript({ files: ["in-page-cursor.js"] })`), not from a string. **No remote code.**

The agent can explicitly run page JavaScript in a tab via `browser_eval`, as it could in DevTools. The JavaScript runs inside that page.

## What it can do on a page, and what it refuses

- Real input through `chrome.debugger` (CDP), on the tab you pointed it at: clicks, typing, keys, scrolling, drag, file pickers, navigation, screenshots, DOM/text/console/network reads.
- On that same tab, and only while asked: screencast frames for `browser_record`, network mocking through CDP Fetch, and HAR capture. These never attach to another tab.
- Only a **whitelist of CDP methods** is allowed. `Target.*`, `Browser.*`, `Storage.*`, `DOM.setFileInputFiles` and other privileged calls are refused, so the agent cannot reach other tabs, browser settings or stored credentials through the raw-CDP escape hatch.
- `browser_eval` defaults to `userGesture: false`. It does not provide the user activation required by some popups or permission prompts.

## Recording (v2.0)

`browser_record` (and `cb record`) captures Chrome's own screencast frames of **the one tab the agent is working on** — the same visible pixels a screenshot would show.

- **GIF is encoded on your machine.** The default `format=gif` uses a pure-JavaScript encoder that ships inside the plugin package and runs as your OS user. No frame, image or partial recording is sent anywhere; the file is written straight to your Downloads folder or the session's working directory.
- **A 3×3 keyframe contact sheet** of the recording is saved as an image attachment for the agent to look at, just like a screenshot.
- **Video is opt-in.** Only when the agent (or you) explicitly asks for `format=mp4` or `format=webm` does the plugin run the **local** `ffmpeg` executable, feeding frames over stdin. If ffmpeg is missing or fails, it silently saves the `.gif` instead.
- Files are created exclusively (`O_EXCL`, never overwriting an existing file) with mode `0600` on macOS/Linux.

## Network mocks and HAR exports (v2.0)

`browser_devtools` gained `mock` / `unmock` / `mocks` and `har_start` / `har_export`. Both act only on the controlled tab, over the same `chrome.debugger` session.

- **Mocks live in the extension's memory**, per tab: a URL pattern, optional method, status, headers, body, delay or abort. They are served through CDP's Fetch interception, so they keep working across page reloads and downloads; each rule expires after 10 minutes, and all of them are dropped when the tab is detached, the bridge is paused, or the extension restarts. Nothing about a mock leaves the machine.
- **HAR is recorded only after `har_start`** and only for that tab. Entries are capped and kept in memory.
- **HAR is redacted inside the extension, before the file exists.** URL credentials and fragments are stripped; query parameters, JSON keys and form fields whose names look like secrets (authorization, token, api key, password, session, secret, signature…) are replaced with `[REDACTED]`; `Authorization`, `Cookie`, `Set-Cookie` and similar headers are redacted; referer/location values are stripped of credentials; bodies are size-limited and sanitized the same way. Response bodies are included only when `includeBodies: true` and still pass through the same redaction.
- The exported file is HAR 1.2, written to Downloads or the session's working directory with **exclusive create and mode `0600`** on macOS/Linux; existing files are never overwritten.
- Redaction is best-effort by field name and pattern, not a guarantee that every secret in every application is recognized. Treat an exported HAR as sensitive and review it before sharing.

## Protected sites (v2.0)

This is a list **you** build by hand in the DSH Bridge popup (bank, payment, webmail — whatever you choose). It starts empty.

- The list is stored only in `chrome.storage.local` on your machine. It is never synced, and the site names are never sent to DSH — DSH only sees how many entries exist. The list is **never written to logs or to the “Copy report” diagnostics**; the log records only that an entry was added or removed and the count, not which site.
- When the agent asks to read or act on a site on that list, the extension opens a **separate confirmation window** before anything happens. The window carries a single-use nonce, focuses **Deny** by default, treats `Esc` as Deny, and cannot be opened, clicked or answered by a web page, by `cb`, by the DSH settings card, or by the model; the extension's own pages are also off-limits to automation. Approving grants that tab + origin for **15 minutes only**, in memory; navigating away, closing the tab, detaching, pausing or restarting the extension revokes it immediately.
- If you deny, the same place is not asked again for 30 seconds; the agent gets a refusal and cannot proceed by another route.

## Multiple browsers and profiles (v2.0)

Several Chrome/Edge profiles (including a store build and an unpacked build side by side) can be connected at once.

- Each running native host opens its own per-host local channel (`h-<pid>.sock` on macOS/Linux, or a per-host named pipe on Windows) and writes one small registry file, `hosts/<pid>.json`, inside the same per-user directory as the socket (`/tmp/dsh-bridge-<uid>/hosts/` on macOS/Linux, `%TEMP%\dsh-bridge\hosts\` on Windows): `0700` directory and `0600` file on macOS/Linux (on Windows, your own user-profile folder's access control), no symlink following. It holds the host's pid, socket path, a per-host token, browser/profile label, extension id and version, and timestamps — **no page content, no URLs, no history**.
- Stale entries for dead or expired processes are ignored and removed on the next start or heartbeat. Deleting `/tmp/dsh-bridge-<uid>/hosts/` (macOS/Linux) or `%TEMP%\dsh-bridge\hosts\` (Windows) removes them; `cb profiles` only reads these local files.

## Downloads

`browser_download` saves a file **onto your machine**, into `Downloads` or the session's working directory:

- URL downloads from public pages block localhost and private-network destinations. A page already on localhost or a private address can download from its own hostname on another port.
- The plugin does not forward Chrome cookies to cross-site URLs. When a cross-CORS download falls back to the local helper, the plugin uses `Network.getCookies` only for same-site URLs. Extension v2.0.0 also requires each URL to have the same hostname as the current controlled tab.
- `click: true` clicks the page's own export button and can capture a resulting file response up to 45 MB or a `blob:` / `data:` download initiated by the page up to 300 MB.
- Existing files are never overwritten.

## What is stored

- The extension keeps a small amount of local state (`chrome.storage`) for its own settings and the protected-site list you build yourself (see above); mock rules and 15-minute grants live in memory only.
- Recordings (`.gif` / `.mp4` / `.webm`), their contact sheets and exported HAR files are written where you asked for them (Downloads or the session working directory). They are yours; the plugin does not upload them anywhere.
- The native host writes nothing to disk except its own log (`/tmp/dsh-bridge-<uid>/dsh-bridge.log`; on Windows `%TEMP%\dsh-bridge\dsh-bridge.log`), the socket/token files listed above, and the small `hosts/<pid>.json` registry entries; the DSH plugin keeps its own trace log (`plugin.log`) in the same directory.
- To remove all of it:
  - **macOS / Linux**: from a source checkout run `./bridge uninstall` (or `install.sh --uninstall`) — it removes the host, the native-messaging registration, `cb` and the copied extension — then remove the DSH Bridge extension in `chrome://extensions`.
  - **Windows**: uninstall the plugin on DSH's Plugins page, remove the DSH Bridge extension in `chrome://extensions`, then delete `%USERPROFILE%\.dsh\chrome-bridge` and `%USERPROFILE%\dsh-bridge-extension`, plus the `com.dsh.bridge` entry under `HKCU\Software\Google\Chrome\NativeMessagingHosts` (and under `HKCU\Software\Microsoft\Edge\NativeMessagingHosts` if Edge was registered).

## Permissions and why they are needed

| Permission | Why |
|---|---|
| `debugger` | Dispatches real CDP input events (clicks, typing, navigation, screenshots) and reads DOM/console/network on the tabs the agent works with. Also serves network mocks (Fetch), records HAR and captures screencast frames for a recording — only on that same tab. |
| `tabs` | Lists your tabs so the agent can pick the right one; switches/closes tabs on request. |
| `tabGroups` | Puts the tabs an agent is currently driving into one labelled tab group (and takes the group apart when it lets go), so you can see at a glance which pages are under control. |
| `scripting` | Injects small local UI/control helpers into tabs the agent is actively working on: the on-page cursor overlay (the packaged `in-page-cursor.js`), a temporary favicon link (small mouse indicator), an isolated-world user-input watcher (records only that a mouse or keyboard event occurred so the agent yields — never which key or text), and the isolated-world handoff banner during `browser_handoff`. The same isolated-world scripts go into subframes of that tab, including cross-site iframes, so the agent can read and operate what you already see there. Nothing is injected into any other tab. |
| `nativeMessaging` | The only channel to the local helper process. |
| `alarms`, `storage` | Keeps the service worker alive while attached; stores local settings and the protected-site list you create. |
| `<all_urls>` (host permission) | The agent works on whatever page you point it at, and the page-side cursor overlay must be able to draw on any page. |

The `Alt+Shift+X` emergency stop is a manifest `commands` entry: it needs no permission, shows no prompt, and can be rebound at `chrome://extensions/shortcuts`. **Extension 2.0.0 adds no permission and no host permission** — the table above is exactly the 1.x set, so an existing install updates silently and is not disabled.

## Control and revocation

- **`Alt+Shift+X` is an emergency stop.** It pauses all control immediately, from any tab. Rebind or disable it at `chrome://extensions/shortcuts`; the popup also has a red **Stop DSH** button.
- Chrome shows a permanent “*DSH Bridge is debugging this browser*” banner while attached. **Clicking Cancel on that banner pauses the bridge** — it does not keep driving the tab, and it does not silently reattach. **Control only comes back when you turn it on again in the extension popup**; nothing on the DSH side, and nothing the model asks for, can resume it.
- **If you touch the page yourself** (keyboard or mouse) while the agent is driving that tab, the extension notices, pauses its own input and asks you to hand control back — so a person and the agent never type over each other.
- **`browser_handoff` exists for the same reason.** When a step needs a human (login, captcha, 2FA, a payment confirmation), the agent pauses, a small banner appears on the page and a note in the panel, and it waits for you to click **“I'm done”** before it continues.
- **Protected sites are yours alone.** Add or remove them only in the DSH Bridge popup; a 15-minute approval lasts for that tab and origin and is revoked by navigating away, closing the tab, detaching, pausing or restarting the extension. `cb`, a web page, the DSH settings card and the model can neither edit the list nor answer the confirmation window.
- **The welcome page opens once**, on a fresh install from the Chrome Web Store only — never on an update, a developer-mode load, or an automated browser.
- Turn the extension off (or uninstall it) in `chrome://extensions` and the bridge stops working immediately.
- `cb detach <tab>` detaches a single tab.

## Contact

Open an issue at <https://github.com/OrderG-X/dsh-chrome-bridge/issues>.
