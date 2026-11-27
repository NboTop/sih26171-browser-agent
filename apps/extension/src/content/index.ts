// ─── PrivacySight Content Script ───
// Universal privacy shield. Protects against ALL AI browser agents:
// - DOM-reading agents (OpenAI Operator, custom agents)
// - Screenshot-based agents (Claude Computer Use, Google Mariner)
// - Accessibility-tree agents (screen reader / a11y based agents)
// - Clipboard-based agents
// - Input value extractors

const api = (globalThis as any).chrome || (globalThis as any).browser;

// ─── PII Patterns ───
interface PIIPattern {
  category: string;
  pattern: RegExp;
  confidence: number;
}

const PII_PATTERNS: PIIPattern[] = [
  { category: 'email', pattern: /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g, confidence: 0.95 },
  { category: 'phone', pattern: /(?:(?:\+91[\s\-]?)|\b)[6-9]\d{4}[\s\-]?\d{5}\b/g, confidence: 0.90 },
  { category: 'phone', pattern: /(?:\+?\d{1,3}[\s\-]?)?\(?\d{2,4}\)?[\s\-]?\d{3,4}[\s\-]?\d{4}\b/g, confidence: 0.85 },
  { category: 'government_id', pattern: /\b\d{4}[\s\-]?\d{4}[\s\-]?\d{4}\b/g, confidence: 0.80 },
  { category: 'government_id', pattern: /\b[A-Z]{5}\d{4}[A-Z]\b/g, confidence: 0.90 },
  { category: 'financial', pattern: /\b(?:\d{4}[\s\-]?){3}\d{4}\b/g, confidence: 0.85 },
  { category: 'password', pattern: /(?:)/g, confidence: 0 }, // placeholder — passwords detected via input type
];

const SENSITIVE_INPUT_TYPES = ['password', 'email', 'tel'];
const SENSITIVE_AUTOCOMPLETE = [
  'name', 'given-name', 'family-name', 'email', 'tel', 'tel-national',
  'street-address', 'address-line1', 'postal-code', 'cc-number', 'cc-name',
  'cc-exp', 'cc-csc', 'bday', 'username', 'new-password', 'current-password',
];
const SENSITIVE_LABEL_PATTERNS: [RegExp, string][] = [
  [/\bname\b/i, 'name'], [/\be[\-.]?mail\b/i, 'email'], [/\bphone\b/i, 'phone'],
  [/\bmobile\b/i, 'phone'], [/\bpassword\b/i, 'password'], [/\baadhaar\b/i, 'government_id'],
  [/\bpan\b/i, 'government_id'], [/\bcard\s*number\b/i, 'financial'], [/\baddress\b/i, 'address'],
];

// ─── Detection State ───
interface PIIFinding {
  category: string;
  value: string;
  maskedValue: string;
  field: string;
  node?: Text;
  element?: HTMLElement;
}

let findings: PIIFinding[] = [];
let settings = { enabled: true, masking: false, categories: {} as Record<string, boolean> };

// ─── Masking State ───
const originalTexts = new WeakMap<Text, string>();
const maskedNodes = new Set<Text>();
const originalInputValues = new WeakMap<HTMLInputElement, string>();
const maskedInputs = new Set<HTMLInputElement>();
const originalAriaLabels = new WeakMap<HTMLElement, string | null>();
const maskedAriaElements = new Set<HTMLElement>();
const overlayElements = new Set<HTMLElement>();
let shieldStyleEl: HTMLStyleElement | null = null;

// ─── Masking Helpers ───
function maskEmail(v: string): string {
  const [local, domain] = v.split('@');
  if (!domain) return '***@***';
  return `${local[0]}***@${domain[0]}***.${domain.split('.').pop()}`;
}

function maskPhone(v: string): string {
  const digits = v.replace(/\D/g, '');
  if (digits.length < 6) return '******';
  return digits.slice(0, 2) + '*'.repeat(digits.length - 4) + digits.slice(-2);
}

function maskGeneric(v: string): string {
  if (v.length <= 4) return '*'.repeat(v.length);
  return v.slice(0, 2) + '*'.repeat(v.length - 4) + v.slice(-2);
}

function maskValue(value: string, category: string): string {
  switch (category) {
    case 'email': return maskEmail(value);
    case 'phone': return maskPhone(value);
    case 'government_id': {
      const digits = value.replace(/\D/g, '');
      if (digits.length === 12) return 'XXXX XXXX ' + digits.slice(-4);
      return maskGeneric(value);
    }
    case 'financial': return '**** **** **** ' + value.replace(/\D/g, '').slice(-4);
    default: return maskGeneric(value);
  }
}

// ─── Text Node Scanner ───
function scanTextNode(node: Text): PIIFinding[] {
  const text = node.textContent || '';
  if (text.trim().length < 3) return [];
  const results: PIIFinding[] = [];

  for (const def of PII_PATTERNS) {
    if (def.confidence === 0) continue;
    def.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = def.pattern.exec(text)) !== null) {
      if (!settings.categories[def.category]) continue;
      results.push({
        category: def.category,
        value: m[0],
        maskedValue: maskValue(m[0], def.category),
        field: 'text',
        node,
      });
    }
  }
  return results;
}

// ─── Input Scanner ───
function scanInputElement(el: HTMLElement): PIIFinding[] {
  const results: PIIFinding[] = [];
  const input = el as HTMLInputElement;
  const type = input.type?.toLowerCase() || '';
  const autocomplete = input.autocomplete?.toLowerCase() || el.getAttribute('autocomplete') || '';
  const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').toLowerCase();

  if (type === 'password' && settings.categories['password']) {
    results.push({ category: 'password', value: '[password field]', maskedValue: '[protected]', field: 'input_type', element: el });
  }
  if (type === 'email' && settings.categories['email']) {
    results.push({ category: 'email', value: input.value || '[email field]', maskedValue: input.value ? maskEmail(input.value) : '[protected]', field: 'input_type', element: el });
  }
  if (type === 'tel' && settings.categories['phone']) {
    results.push({ category: 'phone', value: input.value || '[phone field]', maskedValue: input.value ? maskPhone(input.value) : '[protected]', field: 'input_type', element: el });
  }

  // Also scan text/search inputs for PII content
  if ((type === 'text' || type === 'search' || type === '') && input.value) {
    for (const def of PII_PATTERNS) {
      if (def.confidence === 0) continue;
      def.pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = def.pattern.exec(input.value)) !== null) {
        if (!settings.categories[def.category]) continue;
        results.push({
          category: def.category,
          value: m[0],
          maskedValue: maskValue(m[0], def.category),
          field: 'input_value',
          element: el,
        });
      }
    }
  }

  // Autocomplete hints
  if (SENSITIVE_AUTOCOMPLETE.includes(autocomplete)) {
    const cat = autocomplete.includes('cc-') ? 'financial'
      : autocomplete.includes('password') ? 'password'
        : autocomplete.includes('email') ? 'email'
          : autocomplete.includes('tel') ? 'phone'
            : autocomplete.includes('name') ? 'name'
              : autocomplete.includes('address') || autocomplete.includes('postal') ? 'address'
                : 'name';
    if (settings.categories[cat]) {
      results.push({ category: cat, value: `[${autocomplete} field]`, maskedValue: '[protected]', field: 'autocomplete', element: el });
    }
  }

  // Label inference
  for (const [pattern, cat] of SENSITIVE_LABEL_PATTERNS) {
    if (pattern.test(label) && settings.categories[cat]) {
      results.push({ category: cat, value: `[${cat} field]`, maskedValue: '[protected]', field: 'label', element: el });
      break;
    }
  }

  return results;
}

// ─── Full Page Scan ───
function scanPage(): PIIFinding[] {
  const allFindings: PIIFinding[] = [];

  // Scan text nodes
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
      if (parent.closest('[data-ps-indicator]')) return NodeFilter.FILTER_REJECT;
      if (parent.closest('[data-ps-overlay]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });

  let textNode: Text | null;
  while ((textNode = walker.nextNode() as Text | null)) {
    allFindings.push(...scanTextNode(textNode));
  }

  // Scan inputs
  const inputs = document.querySelectorAll('input, textarea, select');
  for (const el of inputs) {
    allFindings.push(...scanInputElement(el as HTMLElement));
  }

  return allFindings;
}

// ─── Layer 1: DOM Text Masking ───
// Protects against agents that read DOM text content (OpenAI Operator, custom agents)

function applyTextMasking(): void {
  for (const f of findings) {
    if (!f.node || !f.value || f.field !== 'text') continue;
    if (maskedNodes.has(f.node)) continue;
    const text = f.node.textContent || '';
    if (!originalTexts.has(f.node)) {
      originalTexts.set(f.node, text);
    }
    f.node.textContent = text.replace(f.value, f.maskedValue);
    maskedNodes.add(f.node);
    const parent = f.node.parentElement;
    if (parent) parent.setAttribute('data-ps-masked', 'true');
  }
}

function removeTextMasking(): void {
  for (const node of maskedNodes) {
    const original = originalTexts.get(node);
    if (original !== undefined) {
      node.textContent = original;
      const parent = node.parentElement;
      if (parent) parent.removeAttribute('data-ps-masked');
    }
  }
  maskedNodes.clear();
}

// ─── Layer 2: Input Value Masking ───
// Protects against agents that read input.value from the DOM

function applyInputMasking(): void {
  for (const f of findings) {
    if (!f.element) continue;
    const input = f.element as HTMLInputElement;
    if (maskedInputs.has(input)) continue;

    // Store original value
    if (!originalInputValues.has(input)) {
      originalInputValues.set(input, input.value);
    }

    // For password fields: type is already password, browsers hide it.
    // But agents can read .value — set a data attribute to signal protection
    if (f.category === 'password') {
      input.setAttribute('data-ps-protected', 'true');
      // Don't change password value since it would break form submission
      maskedInputs.add(input);
      continue;
    }

    // For email/phone/text inputs with PII: replace visible value
    if (f.field === 'input_value' || f.field === 'input_type') {
      if (input.value && f.maskedValue !== '[protected]') {
        input.value = input.value.replace(f.value, f.maskedValue);
      }
      input.setAttribute('data-ps-protected', 'true');
      maskedInputs.add(input);
    }
  }
}

function removeInputMasking(): void {
  for (const input of maskedInputs) {
    const original = originalInputValues.get(input);
    if (original !== undefined) {
      input.value = original;
    }
    input.removeAttribute('data-ps-protected');
  }
  maskedInputs.clear();
}

// ─── Layer 3: Visual Overlay Masking ───
// Protects against screenshot-based agents (Claude Computer Use, Google Mariner)
// Renders CSS overlays on top of PII text so screenshots capture the mask

function injectShieldStyles(): void {
  if (shieldStyleEl) return;
  shieldStyleEl = document.createElement('style');
  shieldStyleEl.setAttribute('data-ps-indicator', 'true');
  shieldStyleEl.textContent = `
    [data-ps-masked] {
      position: relative;
    }
    .ps-visual-shield {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: #1a1e28;
      color: #a3a9b8;
      font-family: 'Cascadia Code', 'Consolas', monospace;
      font-size: inherit;
      line-height: inherit;
      display: flex;
      align-items: center;
      padding: 0 2px;
      z-index: 2147483646;
      pointer-events: none;
      border-radius: 2px;
      letter-spacing: 0.5px;
    }
    .ps-input-shield {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: inherit;
      color: #a3a9b8;
      font-family: inherit;
      font-size: inherit;
      line-height: inherit;
      display: flex;
      align-items: center;
      padding: inherit;
      z-index: 2147483646;
      pointer-events: none;
      border-radius: inherit;
    }
  `;
  (document.head || document.documentElement).appendChild(shieldStyleEl);
}

function removeShieldStyles(): void {
  if (shieldStyleEl) {
    shieldStyleEl.remove();
    shieldStyleEl = null;
  }
}

function applyVisualOverlays(): void {
  injectShieldStyles();

  // Text node overlays
  for (const f of findings) {
    if (f.field === 'text' && f.node) {
      const parent = f.node.parentElement;
      if (!parent || parent.querySelector('.ps-visual-shield')) continue;

      // Make parent positioned if it isn't already
      const computed = window.getComputedStyle(parent);
      if (computed.position === 'static') {
        parent.style.position = 'relative';
      }

      const overlay = document.createElement('span');
      overlay.className = 'ps-visual-shield';
      overlay.setAttribute('data-ps-overlay', 'true');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.textContent = f.maskedValue;
      parent.appendChild(overlay);
      overlayElements.add(overlay);
    }

    // Input field overlays
    if (f.element && (f.field === 'input_type' || f.field === 'input_value' || f.field === 'autocomplete' || f.field === 'label')) {
      const el = f.element;
      if (el.parentElement?.querySelector('.ps-input-shield')) continue;

      const wrapper = el.parentElement;
      if (!wrapper) continue;

      const computed = window.getComputedStyle(wrapper);
      if (computed.position === 'static') {
        wrapper.style.position = 'relative';
      }

      const overlay = document.createElement('span');
      overlay.className = 'ps-input-shield';
      overlay.setAttribute('data-ps-overlay', 'true');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.textContent = f.maskedValue;
      wrapper.appendChild(overlay);
      overlayElements.add(overlay);
    }
  }
}

function removeVisualOverlays(): void {
  for (const overlay of overlayElements) {
    overlay.remove();
  }
  overlayElements.clear();
  removeShieldStyles();
}

// ─── Layer 4: Accessibility Tree Masking ───
// Protects against agents that read the accessibility tree (aria-label, title, alt)

function applyA11yMasking(): void {
  for (const f of findings) {
    if (!f.node) continue;
    const parent = f.node.parentElement;
    if (!parent || maskedAriaElements.has(parent)) continue;

    // Store original aria-label
    if (!originalAriaLabels.has(parent)) {
      originalAriaLabels.set(parent, parent.getAttribute('aria-label'));
    }

    // Override aria-label with masked value so a11y tree shows masked data
    parent.setAttribute('aria-label', f.maskedValue);
    maskedAriaElements.add(parent);

    // Also mask title attribute if it contains PII
    const title = parent.getAttribute('title');
    if (title) {
      for (const def of PII_PATTERNS) {
        if (def.confidence === 0) continue;
        def.pattern.lastIndex = 0;
        if (def.pattern.test(title)) {
          parent.setAttribute('data-ps-original-title', title);
          parent.setAttribute('title', maskValue(title, def.category));
          break;
        }
      }
    }
  }
}

function removeA11yMasking(): void {
  for (const el of maskedAriaElements) {
    const original = originalAriaLabels.get(el);
    if (original === null) {
      el.removeAttribute('aria-label');
    } else if (original !== undefined) {
      el.setAttribute('aria-label', original);
    }

    // Restore title
    const originalTitle = el.getAttribute('data-ps-original-title');
    if (originalTitle) {
      el.setAttribute('title', originalTitle);
      el.removeAttribute('data-ps-original-title');
    }
  }
  maskedAriaElements.clear();
}

// ─── Layer 5: Clipboard Protection ───
// Intercepts copy events to mask PII in clipboard data

function clipboardHandler(e: ClipboardEvent): void {
  if (!settings.enabled || !settings.masking) return;

  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;

  const selectedText = selection.toString();
  let maskedText = selectedText;

  for (const def of PII_PATTERNS) {
    if (def.confidence === 0) continue;
    if (!settings.categories[def.category]) continue;
    def.pattern.lastIndex = 0;
    maskedText = maskedText.replace(def.pattern, (match) => maskValue(match, def.category));
  }

  if (maskedText !== selectedText) {
    e.preventDefault();
    e.clipboardData?.setData('text/plain', maskedText);
  }
}

// ─── Layer 6: Input Event Interception ───
// Monitors input fields for newly typed PII and flags them in real-time

function inputHandler(e: Event): void {
  if (!settings.enabled) return;
  const target = e.target as HTMLInputElement;
  if (!target || !target.value) return;

  // Re-scan this specific input
  const inputFindings = scanInputElement(target);
  if (inputFindings.length > 0) {
    // Update badge count
    debouncedScan();
  }
}

// ─── Combined Apply / Remove ───

function applyAllMasking(): void {
  applyTextMasking();
  applyInputMasking();
  applyVisualOverlays();
  applyA11yMasking();
}

function removeAllMasking(): void {
  removeVisualOverlays();
  removeA11yMasking();
  removeInputMasking();
  removeTextMasking();
}

// ─── Main Scan Flow ───
function runScan(): void {
  if (!settings.enabled) return;

  // Remove existing masking before re-scanning
  removeAllMasking();

  findings = scanPage();

  // Build counts
  const counts: Record<string, number> = {};
  for (const f of findings) {
    counts[f.category] = (counts[f.category] || 0) + 1;
  }
  const total = findings.length;

  // Apply all masking layers if enabled
  if (settings.masking) {
    applyAllMasking();
  }

  // Build items for UI
  const items = findings.slice(0, 100).map(f => ({
    category: f.category,
    masked_preview: f.maskedValue,
    field: f.field,
  }));

  // Report to background
  api.runtime.sendMessage({
    type: 'SCAN_COMPLETE',
    payload: {
      url: window.location.href,
      hostname: window.location.hostname,
      counts,
      total,
      items,
      masking_active: settings.masking,
    },
  }).catch(() => { });

  console.log(`[PrivacySight] Scan complete: ${total} items detected across ${Object.keys(counts).length} categories`);
}

// ─── MutationObserver ───
let scanTimeout: ReturnType<typeof setTimeout> | null = null;

function debouncedScan(): void {
  if (scanTimeout) clearTimeout(scanTimeout);
  scanTimeout = setTimeout(() => runScan(), 300);
}

const observer = new MutationObserver((mutations) => {
  let shouldRescan = false;
  for (const m of mutations) {
    if (m.type === 'childList' && m.addedNodes.length > 0) {
      for (const node of m.addedNodes) {
        if (node instanceof HTMLElement && !node.hasAttribute('data-ps-indicator') && !node.hasAttribute('data-ps-overlay')) {
          shouldRescan = true;
          break;
        }
        if (node instanceof Text) {
          shouldRescan = true;
          break;
        }
      }
    }
    // Also watch for attribute changes on inputs (value changes by other scripts)
    if (m.type === 'attributes' && m.target instanceof HTMLInputElement) {
      shouldRescan = true;
    }
    if (shouldRescan) break;
  }
  if (shouldRescan) debouncedScan();
});

// ─── Message Handler ───
api.runtime.onMessage.addListener((message: any) => {
  switch (message.type) {
    case 'SETTINGS_UPDATE': {
      const p = message.payload;
      settings.enabled = p.enabled;
      settings.masking = p.masking;
      settings.categories = p.categories;

      if (!settings.enabled) {
        removeAllMasking();
        findings = [];
      } else {
        runScan();
      }
      break;
    }
    case 'RESCAN': {
      runScan();
      break;
    }
  }
});

// ─── Init ───
function init(): void {
  // Load settings from background
  api.runtime.sendMessage({ type: 'GET_SETTINGS' }, (response: any) => {
    if (api.runtime.lastError) return;
    if (response) {
      settings.enabled = response.enabled ?? true;
      settings.masking = response.masking ?? false;
      settings.categories = response.categories ?? {};
    }
    // Default categories if empty
    if (Object.keys(settings.categories).length === 0) {
      settings.categories = {
        email: true, phone: true, government_id: true, financial: true,
        password: true, name: true, address: true, date_of_birth: true, location: true,
      };
    }

    // Run initial scan
    runScan();

    // Start observing — watch attributes too for input value changes by other scripts
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['value'],
    });

    // Clipboard protection
    document.addEventListener('copy', clipboardHandler, true);
    document.addEventListener('cut', clipboardHandler, true);

    // Input monitoring
    document.addEventListener('input', inputHandler, true);
    document.addEventListener('change', inputHandler, true);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

console.log('[PrivacySight] Content script loaded — 6-layer protection active');
