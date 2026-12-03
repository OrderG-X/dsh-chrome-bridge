# Privacy Policy — DSH Bridge (Chrome extension)

_Last updated: 2026-12-03_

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

The extension itself makes no outbound requests: no telemetry, no update pings, no third-party scripts. **All extension code is in this repository and ships inside the package** — the background worker, the popup and the on-page cursor (`in-page-cursor.js`). Nothing is fetched at runtime, and the cursor is injected from the packaged file (`chrome.scripting.executeScript({ files: ["in-page-cursor.js"] })`), not from a string. **No remote code.**

The agent can explicitly run page JavaScript in a tab via `browser_eval`, as it could in DevTools. The JavaScript runs inside that page.

## What it can do on a page, and what it refuses

- Real input through `chrome.debugger` (CDP), on the tab you pointed it at: clicks, typing, keys, scrolling, drag, file pickers, navigation, screenshots, DOM/text/console/network reads.
- Only a **whitelist of CDP methods** is allowed. `Target.*`, `Browser.*`, `Storage.*`, `DOM.setFileInputFiles` and other privileged calls are refused, so the agent cannot reach other tabs, browser settings or stored credentials through the raw-CDP escape hatch.
- `browser_eval` defaults to `userGesture: false`. It does not provide the user activation required by some popups or permission prompts.

## Downloads

`browser_download` saves a file **onto your machine**, into `Downloads` or the session's working directory:

- URL downloads from public pages block localhost and private-network destinations. A page already on localhost or a private address can download from its own hostname on another port.
- The plugin does not forward Chrome cookies to cross-site URLs. When a cross-CORS download falls back to the local helper, the plugin uses `Network.getCookies` only for same-site URLs. Extension v1.16.0 also requires each URL to have the same hostname as the current controlled tab.
- `click: true` clicks the page's own export button and can capture a resulting file response up to 45 MB or a `blob:` / `data:` download initiated by the page up to 300 MB.
- Existing files are never overwritten.

## What is stored

- The extension keeps a small amount of local state (`chrome.storage`) for its own settings.
- The native host writes nothing to disk except its own log (`/tmp/dsh-bridge-<uid>/dsh-bridge.log`; on Windows `%TEMP%\dsh-bridge\dsh-bridge.log`) and the socket/token files listed above; the DSH plugin keeps its own trace log (`plugin.log`) in the same directory.
- To remove all of it:
  - **macOS / Linux**: from a source checkout run `./bridge uninstall` (or `install.sh --uninstall`) — it removes the host, the native-messaging registration, `cb` and the copied extension — then remove the DSH Bridge extension in `chrome://extensions`.
  - **Windows**: uninstall the plugin on DSH's Plugins page, remove the DSH Bridge extension in `chrome://extensions`, then delete `%USERPROFILE%\.dsh\chrome-bridge` and `%USERPROFILE%\dsh-bridge-extension`, plus the `com.dsh.bridge` entry under `HKCU\Software\Google\Chrome\NativeMessagingHosts` (and under `HKCU\Software\Microsoft\Edge\NativeMessagingHosts` if Edge was registered).

## Permissions and why they are needed

| Permission | Why |
|---|---|
| `debugger` | Dispatches real CDP input events (clicks, typing, navigation, screenshots) and reads DOM/console/network on the tabs the agent works with. |
| `tabs` | Lists your tabs so the agent can pick the right one; switches/closes tabs on request. |
| `tabGroups` | Puts the tabs an agent is currently driving into one labelled tab group (and takes the group apart when it lets go), so you can see at a glance which pages are under control. |
| `scripting` | Injects small local UI/control helpers into tabs the agent is actively working on: the on-page cursor overlay (the packaged `in-page-cursor.js`), a temporary favicon link (small mouse indicator), an isolated-world user-input watcher (records only that a mouse or keyboard event occurred so the agent yields — never which key or text), and the isolated-world handoff banner during `browser_handoff`. Nothing is injected into any other tab. |
| `nativeMessaging` | The only channel to the local helper process. |
| `alarms`, `storage` | Keeps the service worker alive while attached and stores local settings. |
| `<all_urls>` (host permission) | The agent works on whatever page you point it at, and the page-side cursor overlay must be able to draw on any page. |

The `Alt+Shift+X` emergency stop is a manifest `commands` entry: it needs no permission, shows no prompt, and can be rebound at `chrome://extensions/shortcuts`. No other permissions are requested.

## Control and revocation

- **`Alt+Shift+X` is an emergency stop.** It pauses all control immediately, from any tab. Rebind or disable it at `chrome://extensions/shortcuts`; the popup also has a red **Stop DSH** button.
- Chrome shows a permanent “*DSH Bridge is debugging this browser*” banner while attached. **Clicking Cancel on that banner pauses the bridge** — it does not keep driving the tab, and it does not silently reattach. **Control only comes back when you turn it on again in the extension popup**; nothing on the DSH side, and nothing the model asks for, can resume it.
- **If you touch the page yourself** (keyboard or mouse) while the agent is driving that tab, the extension notices, pauses its own input and asks you to hand control back — so a person and the agent never type over each other.
- **`browser_handoff` exists for the same reason.** When a step needs a human (login, captcha, 2FA, a payment confirmation), the agent pauses, a small banner appears on the page and a note in the panel, and it waits for you to click **“I'm done”** before it continues.
- Turn the extension off (or uninstall it) in `chrome://extensions` and the bridge stops working immediately.
- `cb detach <tab>` detaches a single tab.

## Contact

Open an issue at <https://github.com/OrderG-X/dsh-chrome-bridge/issues>.
