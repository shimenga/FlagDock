# Native browser extension verification

Checked on 2026-12-31 using the installed Edge 159.0.4402.78 and the existing global `puppeteer-core` package. No dependency was installed.

Run from the repository root:

```powershell
node review/native-extension-smoke.ts
```

The script creates an isolated temporary browser profile and loads `extension/` with the browser's native `Extensions.loadUnpacked` debugging API. It opens the actual `chrome-extension://` popup without replacing any Chrome APIs.

Passed checks:

- Native unpacked extension installation and manifest V3.
- Popup initialization and default localhost endpoint.
- Saving a non-secret test value with native `chrome.storage.local`.
- Restoring the saved value after reloading the popup.
- No popup runtime errors.
- Temporary browser profile removed after closing the browser.

The generated evidence is in `native-extension-evidence.json`. The script uses headless Edge and browser debugging flags only for this review. Normal extension installation does not require these flags.

This check does not invoke the native browser toolbar or exercise the user gesture that grants `activeTab`. Those steps remain a manual extension-installation smoke check. DOM collection, popup capture flow, localhost capture API, and downloaded bytes were covered separately by `extension-review.ts`, whose Chrome API bridge is described in `extension-review.md`.

The native check performs no capture requests, authenticated competition requests, or model requests. It does not access the user's existing browser profile.
