# PrivacySight

A privacy shield for the age of AI browser agents.

PrivacySight is a browser extension that detects and masks sensitive data on every page you visit — before any AI agent can read it. Emails, phone numbers, Aadhaar IDs, PAN numbers, credit cards, passwords — all detected locally and optionally replaced in the DOM so agent extensions see masked values instead of your real data.

Think of it as an ad blocker, but for your personal data.

---

## How it works

```
 Page loads
   │
   ▼
 Content script scans all text nodes and input fields
   │
   ▼
 Regex patterns detect emails, phones, IDs, cards
 Input type / autocomplete / label inference for passwords and names
   │
   ▼
 Badge shows count of detected items
   │
   ▼
 Toggle masking → PII replaced in the DOM
 AI agents reading the page see masked values
   │
   ▼
 MutationObserver re-scans on dynamic content changes
```

---

## Install

```bash
npm install
npm run build
```

### Load in Chrome

1. Open `chrome://extensions`, enable Developer mode
2. Click Load unpacked → select `apps/extension/dist/chrome`
3. Click the PrivacySight icon to see detected items

### Load in Firefox

1. Open `about:debugging#/runtime/this-firefox`
2. Click Load Temporary Add-on → select `apps/extension/dist/firefox/manifest.json`

---

## Features

- **Always-on scanning** — detects PII on every page automatically
- **DOM masking** — replaces sensitive text so other extensions and agents see masked values
- **Per-category toggles** — enable or disable detection for each data type
- **Per-site toggle** — disable protection on sites you trust
- **Badge counter** — shows how many items are shielded on the current page
- **Dashboard** — side panel with full breakdown of detected items
- **Works with any agent** — Claude Computer Use, OpenAI Operator, Google Mariner, or any browser automation
- **Fully offline** — zero external network dependencies

---

## What it detects

| Category | Method |
|---|---|
| Email addresses | Regex pattern matching |
| Phone numbers | +91 Indian mobile and international formats |
| Aadhaar numbers | 4-4-4 digit pattern |
| PAN numbers | ABCDE1234F format |
| Credit cards | 4-group 16-digit pattern |
| Passwords | Input type and autocomplete detection |
| Names | Label and autocomplete inference |
| Addresses | Label and autocomplete inference |

---

## Architecture

```
apps/extension/
├── src/
│   ├── content/     # PII scanner, DOM masker, MutationObserver
│   ├── background/  # Badge, settings, message routing
│   ├── popup/       # Quick shield status
│   └── sidepanel/   # Full dashboard
└── dist/
    ├── chrome/      # Manifest V3
    └── firefox/     # Manifest V3 + gecko
```

---

## Development

```bash
npm install
npm run build:extension:chrome    # Chrome build
npm run build:extension:firefox   # Firefox build
npm test                          # 254 tests, 19 suites
```

---

## Privacy guarantee

- Everything runs on your device
- No data is transmitted anywhere
- No external API calls
- No CDN dependencies
- Fully air-gapped capable
