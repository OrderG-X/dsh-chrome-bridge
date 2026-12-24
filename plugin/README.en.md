# Chrome Bridge

Lets DSH work in the Chrome you already use: real clicks and typing, a cursor you can see on the page, and your own logins.

- Ships 16 native `browser_*` tools: read pages (cross-site iframes & `mode="page"`), single-hop fast click/input/drag, multi-step `browser_batch`, default `observe="diff"` auto-diffs, batch form fill, downloads (including files that only exist after a click), in-page & network waits, console / network inspection, network mocks and redacted HAR export, `browser_handoff` when a login, captcha, 2FA or payment step needs you, and `browser_record` to save the session as an animated GIF.
- Screenshots can number the clickable elements in view (`marks`), and actions work inside cross-site iframes; several browsers and profiles can be connected at once.
- It won't touch a page you mark as protected without asking: the list starts empty, and once you add a domain in the popup, a confirmation window (deny by default, 15-minute grants) appears before it reads or acts there.
- Pages it opens go into a separate window, so your own window gets no new tabs and keeps focus.
- It never touches the page you are looking at on its own.
- Pause it any time: press `Alt+Shift+X`, or click the DSH Bridge icon in Chrome's toolbar and turn off "Let DSH control the browser". Clicking Cancel on Chrome's debugging bar also pauses — only the panel can resume it.
- It hands the page back for sign-in, captcha, 2FA or a payment confirmation and waits for "I'm done"; if you use the page yourself while it is working, it steps aside.

## Install

1. In DSH, open **Plugins**, click **Add plugin**, enter `dsh-chrome-bridge`, then restart DSH.
2. Add the DSH Bridge extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/bippcbbbipppmhjkjomgdnjbooecbimo).

Once both are in, the plugin shows "Connected" on the Plugins page.

To let DSH upload files into web pages: open the extension's **Details** in Chrome and turn on **Allow access to file URLs** (Chrome keeps it off by default). The DSH Bridge popup also shows a "File uploads · Open" row.

## Update

Open it on the Plugins page and click "Update to …". A new version can be installed about a day after it is released.

## Languages

- The extension panel in Chrome follows Chrome's language: English, Chinese or Russian.
- The settings card on the Plugins page follows DSH's language.
- To give the model English or Russian tool descriptions too, see "Tool text in English or Russian" in the [full guide](https://github.com/OrderG-X/dsh-chrome-bridge#-tool-text-in-english-or-russian).

## Requirements

**DSH compatibility:** 0.3.x and 0.4.x, including their alpha, beta and RC updates. The package's DSH requirement is `<0.5.0-0` (no new minimum version), so earlier supported releases remain eligible. The verified builds are 0.3.0-rc.4, 0.3.0-rc.5 and 0.4.0-alpha.1 on macOS and Windows. Other eligible builds are not claims of completed testing; 0.5.x and later are not yet supported.

macOS, Windows or Linux, and Chrome 116 or newer.

Full guide: https://github.com/OrderG-X/dsh-chrome-bridge
