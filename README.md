# PrivacySight

A privacy shield for the age of AI browser agents.

PrivacySight is a browser extension that detects and masks sensitive data on every page you visit — before any AI agent can read it. Emails, phone numbers, Aadhaar IDs, PAN numbers, credit cards, passwords — all detected locally and optionally replaced in the DOM so agent extensions see masked values instead of your real data.

Think of it as an ad blocker, but for your personal data.

---

## Quick start

```bash
npm install
npm run build
```

### Load in Chrome

1. Open `chrome://extensions`, enable Developer mode
2. Click Load unpacked → select `apps/extension/dist/chrome`
3. Click the PrivacySight icon to see detected items
4. Toggle **Shield from AI agents** to activate masking

### Load in Firefox

1. Open `about:debugging#/runtime/this-firefox`
2. Click Load Temporary Add-on → select `apps/extension/dist/firefox/manifest.json`

---

## Using with your AI agent

PrivacySight runs alongside any AI browser agent. Install PrivacySight first, then use your agent normally. When the shield is on, the agent sees masked data instead of your real information.

### Claude Computer Use

Claude Computer Use takes screenshots of your browser and reads the DOM to perform actions.

1. Install PrivacySight and enable it
2. Turn on **Shield from AI agents** in the popup
3. Start your Claude Computer Use session normally
4. PrivacySight places visual overlays on detected PII — Claude's screenshots capture the masked values, not your real data
5. The DOM is also masked, so Claude cannot read real values through element inspection

### OpenAI Operator

Operator reads the page DOM and interacts with elements on your behalf.

1. Install PrivacySight and enable it
2. Turn on **Shield from AI agents**
3. Open Operator and give it a task
4. Operator reads the DOM — but PrivacySight has already replaced sensitive text nodes with masked versions
5. Input field values are also masked, so Operator cannot extract typed data

### Google Mariner / Project Mariner

Mariner uses the accessibility tree and visual understanding to navigate pages.

1. Install PrivacySight and enable it
2. Turn on **Shield from AI agents**
3. Start a Mariner session
4. PrivacySight overrides `aria-label` and `title` attributes with masked values, so the accessibility tree shows masked data
5. Visual overlays cover PII on screen, so visual understanding also sees masked content

### Browser-Use, LaVague, or custom agents

Any agent that accesses pages through a browser extension, Puppeteer, Playwright, or Selenium:

1. Install PrivacySight in the same browser profile the agent uses
2. Turn on **Shield from AI agents**
3. Run your agent normally
4. PrivacySight's content script runs at `document_end` — before most agent scripts load at `document_idle`
5. By the time the agent reads the page, all 6 protection layers are active

### Any other agent

If your agent reads web pages through a browser, PrivacySight protects you. The 6 protection layers cover every access method:

| Access method | Protection layer |
|---|---|
| Reading DOM text | Text node values replaced with masked versions |
| Reading input values | Input `.value` properties replaced |
| Taking screenshots | CSS overlays render masked text visually |
| Reading accessibility tree | `aria-label` and `title` attributes overridden |
| Copying text via clipboard | Copy/cut events intercepted, PII masked in clipboard |
| Watching user input | Real-time input monitoring flags new PII |

---

## How it works

```
 Page loads
   │
   ▼
 Content script runs at document_end (before agent scripts)
   │
   ▼
 Scans all text nodes and input fields for PII
   │
   ▼
 Badge shows count of detected items
   │
   ▼
 Shield toggle activates 6 protection layers:
   ├─ DOM text masking
   ├─ Input value masking
   ├─ Visual overlays (for screenshots)
   ├─ Accessibility tree masking
   ├─ Clipboard interception
   └─ Real-time input monitoring
   │
   ▼
 MutationObserver re-scans on page changes
```

---

## Features

- **Always-on scanning** — detects PII on every page automatically
- **6-layer protection** — DOM, visual, accessibility, clipboard, input values, and real-time monitoring
- **Per-category toggles** — enable or disable detection for each data type
- **Per-site toggle** — disable protection on sites you trust
- **Badge counter** — shows how many items are shielded on the current page
- **Dashboard** — side panel with full breakdown of detected items
- **Works with any agent** — Claude, Operator, Mariner, Browser-Use, or any browser automation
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
│   ├── content/     # 6-layer PII scanner and masker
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
