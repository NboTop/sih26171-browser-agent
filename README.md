# PrivacySight Agent (SIH26171)
## On-device Visual Perception for Lightweight Browser Agents

> **Tagline:** Perceive locally. Protect locally. Reason centrally.  
> **Problem Statement ID:** SIH26171 (Smart India Hackathon 2026)  
> **Core Differentiator:** A client-side privacy firewall that inspects, masks, and budgets DOM accessibility geometry before cloud reasoning, enforcing a non-bypassable local risk approval policy and zero screenshot-pixel transmission in the MVP.

---

## 1. Compliance & Measurement Invariants

To maintain strict scientific honesty and verifiable claims:
1. **“Live Chrome validation completed on the seeded synthetic fixture; this does not establish arbitrary-website support.”**
2. **“Zero screenshot-pixel transmission in the MVP.”**
3. **“Pixel-level screenshot redaction is planned, not implemented.”**
4. **“96.8% is a synthetic-fixture evaluation score.”**
5. **“External repositories were studied, not integrated.”**

---

## 2. Architecture & Data Flow

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│  USER'S BROWSER RUNTIME (Local Trust Boundary)                                         │
│                                                                                        │
│  [ Web Page ]                                                                          │
│         │                                                                              │
│         ▼                                                                              │
│  [ Content Script ] ─── DOM traversal, normalized BBox [0,1], aria-hidden exclusion   │
│         │                                                                              │
│         ▼                                                                              │
│  [ Local Perception ] ─ packages/perception (context ranking, max 40 els, 32 KB limit) │
│         │                                                                              │
│         ▼                                                                              │
│  [ PII Firewall ] ───── packages/privacy (detects emails, phones, PAN, cards, secrets) │
│         │               substitutes category placeholders; verification gates send     │
│         ▼                                                                              │
│  [ Sanitized Outbound ] image_base64: "", raw_pixels_sent: false, zero raw secrets     │
└─────────┬──────────────────────────────────────────────────────────────────────────────┘
          │
          │ HTTPS (Sanitized Context Only)
          ▼
┌───────────────────────────────────┐
│  REASONING SERVER (Remote or Local)│
│  • Matches user goal to target    │
│  • Proposes candidate action      │
│  • Cannot override local policy   │
└─────────┬─────────────────────────┘
          │
          │ Action Proposal (e.g. click #download-report)
          ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│  POLICY & EXECUTION ENGINE (Local Governance Boundary)                                 │
│                                                                                        │
│  [ Policy Engine ] ──── packages/policy (RiskLevel: LOW | MEDIUM | HIGH | BLOCKED)     │
│         │               server responses CANNOT reduce risk or bypass confirmation     │
│         ▼                                                                              │
│  [ Side Panel HUD ] ─── Renders HIGH-risk approval card with bound session token       │
│         │               User gesture triggers NONE → PENDING → APPROVED transition     │
│         ▼                                                                              │
│  [ Target Revalidation] Re-reads live DOM; checks connectivity, visibility, mutation   │
│         │                                                                              │
│         ▼                                                                              │
│  [ Safe Action ] ────── Dispatches synthetic DOM event; updates sanitized audit log    │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Quick Start (Fresh Clone)

### Prerequisites
- Node.js $\ge$ 20.x
- npm $\ge$ 10.x
- Google Chrome (optional, for live CDP validation)

### Build & Verification Commands
```bash
# 1. Install dependencies
npm install

# 2. Build packages and extension in topological dependency order
npm run build

# 3. Run all unit and integration test suites (113 passing tests)
npm test

# 4. Run evaluation benchmark harness (96.8% score + 10-run repeatability statistics)
npm run evaluate

# 5. Run static security audit (0 unsafe patterns in bundles)
node scripts/static-security-scan.cjs

# 6. Run live Chrome validation (drives installed chrome.exe via native CDP)
node scripts/validate-live-chrome.cjs
```

---

## 4. Repository Structure

```text
sih26171-browser-agent/
├── apps/
│   ├── extension/            # Manifest V3 browser extension (Variant B)
│   │   ├── src/
│   │   │   ├── background/   # Service worker orchestration & privacy gating
│   │   │   ├── content/      # DOM extraction, target revalidation, click synthesis
│   │   │   ├── sidepanel/    # Split-view Privacy HUD & Action Approval UI
│   │   │   └── popup/        # Quick controls & configuration
│   │   └── dist/             # Generated bundles (Chrome & Firefox)
│   └── server/               # Fastify mock reasoning server & local fixtures
├── packages/
│   ├── protocol/             # Pure types, schemas, and coordinate bounds validation
│   ├── privacy/              # PII detectors, Verhoeff checksum, token vault, fail-closed sanitizer
│   ├── perception/           # DOM traversal, context ranking, payload budgeting (40 els / 32 KB)
│   ├── policy/               # RiskLevel rules, formal ApprovalState machine, fingerprinting
│   ├── vision/               # On-device ONNX WASM models (UltraFace + PaddleOCR)
│   ├── agent/                # Browser agent orchestration and task execution
│   └── evaluation/           # Benchmark evaluation harness & held-out test suite
├── fixtures/                 # Seeded and held-out test fixtures with synthetic credentials
└── scripts/                  # Static scan, live Chrome CDP validation, and verification suite
```

---

## 5. Empirical Verification Status

| Capability / Benchmark | Measured Value | Testing Tier | Status |
| :--- | :---: | :--- | :---: |
| **Workspace Compilation** | Exit 0 | Build (`npm run build`) | `[automated-tested]` |
| **Automated Tests Count** | **254 passed, 0 failed** | Vitest (`npm test`) | `[automated-tested]` |
| **Synthetic Fixture Benchmark** | **96.8% weighted score** | Harness (`npm run evaluate`) | `[synthetic-only]` |
| **Local Pipeline Latency (10 runs)** | $\mu = 0.37\text{ ms} \pm 0.38\text{ ms}$ | Harness (`npm run evaluate`) | `[synthetic-only]` |
| **Payload Budget Compliance** | **1.36 KB** (vs 32 KB limit) | Vitest payload budget suite | `[automated-tested]` |
| **Outbound Zero-Pixel Invariant** | `image_base64: ""` | Transport inspection test | `[automated-tested]` |
| **Real Task Transport Secrets** | 0 leaked credentials/canaries | Transport inspection test | `[automated-tested]` |
| **Static Security Scan** | **0 unsafe patterns** | Script (`static-security-scan.cjs`) | `[automated-tested]` |
| **Live Chrome GUI Execution** | **18/18 criteria verified** | CDP script (`validate-live-chrome.cjs`) | `[manually validated]` |

---

## 6. Honest Scope & Architectural Boundaries

- **Local Perception & Redaction Models (Deployed):** 
  - **UltraFace RFB-320 ONNX WASM:** Verified locally (`packages/vision/models/version-RFB-320.onnx`, smoke test: `npm run vision:smoke`) for client-side face detection and pixel masking.
  - **PaddleOCR PP-OCRv3 ONNX WASM:** Verified locally (`packages/vision/models/ch_PP-OCRv3_det_infer.onnx` and `en_PP-OCRv3_rec_infer.onnx`, smoke test: `npm run ocr:smoke`) for client-side text recognition and PII classification.
  - **Zero Raw Secret Egress:** Both face and sensitive visual text regions are redacted before any observation payload is serialized or dispatched.
- **Task-Scoped Token Vault (Phase 4):** Sensitive values (Aadhaar, PAN, phone, email) remain isolated in memory and origin-bound; the planner operates exclusively on opaque reference tokens (`token_xxx`).
- **Reasoning Model Boundary:** The included browser agent planner operates in governed deterministic/mock mode with post-action verification and a human-in-the-loop approval gate for high-risk actions. Unconstrained general-purpose autonomous planning is decoupled from this privacy layer.
- **Evaluation Claims:** Benchmark scores are verified via 8 reproducible stages (`npm run verify:submission` and `npm run evaluate:capability`).
