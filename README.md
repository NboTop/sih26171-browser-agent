# PrivacySight

A privacy-first browser agent with a built-in fail-closed PII firewall — plus an external-agent Privacy Shield for masking sensitive data when you run third-party AI browser agents.

PrivacySight is built around two modes in one extension:

1. **Built-in Browser Agent (Primary)**: Execute browser tasks through PrivacySight's local DOM-first perception pipeline, PII redactor, fail-closed privacy firewall, and explicit human approval cards for high-risk actions.
2. **External Agent Privacy Shield**: Enable DOM text masking, visual overlays, non-destructive input CSS hiding, accessibility attribute masking, and clipboard redaction when using third-party extension agents (such as Claude Computer Use extensions, OpenAI Operator, Mariner, or custom browser scripts).

---

## Quick start

```bash
npm install
npm run build
```

### Load in Chrome

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `apps/extension/dist/chrome`.
3. Click the **PrivacySight** toolbar icon to open the **Built-in Agent** or switch to the **Privacy Shield** tab, or click **Open Dashboard** for the side panel.

### Load in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `apps/extension/dist/firefox/manifest.json`.

---

## Mode 1: Built-in PrivacySight Agent

PrivacySight's native agent keeps sensitive values local and never sends raw passwords, hidden elements, or raw screenshot pixels when operating in local mode:

- **Local DOM-first perception**: Extracts visible interactive elements, drops `aria-hidden` and invisible elements, and never serializes typed password values.
- **Privacy firewall**: Pattern-based redaction of emails, phone numbers, Aadhaar-shaped IDs, PANs, payment cards and common API key formats across page text, element attributes, the page title and the task goal. A separate final scan blocks the request if it still finds a likely value. Detection is heuristic: names, addresses in free text and unknown secret formats can be missed.
- **Local deterministic reasoner**: Runs offline out of the box (`Local Mode`) with optional sanitized dispatch to a configured endpoint.
- **Risk-gated approval flow**: High-risk actions (file downloads, form submissions, destructive actions) pause execution behind an explicit **Approve and execute / Cancel** card with target revalidation.
- **Sanitized audit log**: Records action metadata without storing secret values.

---

## Mode 2: Using Privacy Shield with External AI Agents

When you prefer to run another AI agent in your browser, switch to the **Privacy Shield** tab (in the popup or side panel) and turn on **Shield from external AI agents**.

### Supported setup with external agents

- **Extension-based agents in the same browser profile**: Install PrivacySight in the same browser profile. Turn on **Shield from external AI agents** before starting your session so detected text nodes, visual overlays, accessibility attributes (`aria-label`, `title`, `alt`), and copy/cut clipboard selections are masked in the active tab.
- **Claude Computer Use / visual browser extensions**: Visual overlays cover detected text PII inside page containers so extension-visible page captures reflect masked values.
- **DOM / accessibility-tree extension agents (Operator, Mariner, custom scripts)**: Masked text nodes and overridden `aria-label`, `title`, and `alt` attributes replace detected PII values in the live DOM tree.

### Protection layers

| Access path | Mechanism | Notes |
|---|---|---|
| DOM text nodes | Replaces matched PII substrings with masked values (supports multiple matches per node) | Reversible on toggle off |
| Visual overlays | Renders `.ps-visual-shield` overlays over masked text nodes | Can be affected by complex CSS stacking contexts or `<canvas>` |
| Input fields | Applies `-webkit-text-security: disc` via `data-ps-input-masked` when unfocused | Preserves `.value` so React/Vue controlled forms still work; scripts reading `.value` directly are not blocked |
| Accessibility attributes | Masks PII inside `aria-label`, `title`, and `alt` attributes | Does not override computed accessible names of arbitrary nested elements |
| Clipboard | Intercepts `copy` and `cut` events and masks matched PII in clipboard text | Covers user/selection copy events, not arbitrary programmatic `navigator.clipboard.writeText()` |
| Dynamic & embedded DOM | `MutationObserver` rescans on DOM changes, open Shadow DOM roots, and same-origin iframes | Cross-origin iframes and closed Shadow DOMs are inaccessible |

---

## Known Limitations & Threat Model

Browser extensions operate inside the content-script security boundary and have well-defined limits:

- **Timing (`document_end`)**: PrivacySight injects at `document_end`. It does **not** guarantee execution before scripts injected earlier (`document_start`), browser-internal scripts, or automation already attached to the page.
- **CDP / OS-level agents**: Automation tools connecting outside the browser profile, reading page memory via Chrome DevTools Protocol (CDP), or capturing OS-level screen buffers bypass extension DOM/CSS protections. PrivacySight is designed primarily as a first-party privacy-gated browser agent plus an in-profile extension shield for other extension agents.
- **Non-destructive inputs**: To avoid breaking typing, validation, and React/Vue controlled form state, PrivacySight does **not** overwrite `HTMLInputElement.value`. An external script with DOM access that explicitly reads `input.value` can still read non-password field values.
- **Detection heuristics**:
  - Credit cards require a 13–19 digit **Luhn checksum** match.
  - Aadhaar numbers require a 12-digit **UIDAI Verhoeff checksum** match (and reject `0`/`1` prefixes and repeated-digit sequences).
  - Name, address, and password-field detection on inputs uses HTML `type`, `autocomplete`, and label/placeholder heuristics, which can miss unlabeled fields or flag generic labels.
- **Stacking contexts & cross-origin frames**: Visual overlays may be occluded by elements with isolated stacking contexts or rendered inside `<canvas>`/`WebGL`. Cross-origin iframes cannot be inspected or masked by a parent page content script.

---

## Architecture

```
apps/extension/
├── src/
│   ├── content/     # Built-in agent DOM extraction/execution + Privacy Shield scanner/masker
│   ├── background/  # Agent loop, fail-closed firewall, approval gates, shield badge/settings
│   ├── popup/       # Quick switcher UI (Built-in Agent + Privacy Shield)
│   └── sidepanel/   # Full Privacy HUD, approval cards, audit log, & Shield dashboard
└── dist/
    ├── chrome/      # Manifest V3
    └── firefox/     # Manifest V3 + gecko

packages/
├── agent/           # Browser agent orchestration
├── policy/          # Risk classification and approval state machine
├── privacy/         # PII detection, Verhoeff checksum, redaction, verification
├── perception/      # DOM ranking and payload budgeting
├── protocol/        # Typed messages, schemas, validation
└── vision/          # On-device ONNX WASM detection & OCR utilities
```

---

## Development

```bash
# Install dependencies
npm install

# Build packages + Chrome & Firefox extension bundles
npm run build

# Build Chrome extension only
npm run build:extension:chrome

# Build Firefox extension only
npm run build:extension:firefox

# Run all workspace test suites
npm test
```

---

## Privacy guarantee

- All detection, redaction, DOM masking, and local deterministic reasoning run on your device.
- In default offline mode, no page content, DOM values, or screenshots leave the browser.
- Zero external CDN dependencies.
