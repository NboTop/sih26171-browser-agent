// ─── PrivacySight Content Script ───
// Always-on PII scanner and DOM masker. Runs on every page.
// Detects sensitive data, reports to background, optionally masks DOM.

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
const originalTexts = new WeakMap<Text, string>();
const maskedNodes = new Set<Text>();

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
    results.push({ category: 'email', value: '[email field]', maskedValue: '[protected]', field: 'input_type', element: el });
  }
  if (type === 'tel' && settings.categories['phone']) {
    results.push({ category: 'phone', value: '[phone field]', maskedValue: '[protected]', field: 'input_type', element: el });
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

// ─── Apply / Remove Masking ───
function applyMasking(): void {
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

function removeMasking(): void {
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

// ─── Main Scan Flow ───
function runScan(): void {
  if (!settings.enabled) return;

  // Remove existing masking before re-scanning
  removeMasking();

  findings = scanPage();

  // Build counts
  const counts: Record<string, number> = {};
  for (const f of findings) {
    counts[f.category] = (counts[f.category] || 0) + 1;
  }
  const total = findings.length;

  // Apply masking if enabled
  if (settings.masking) {
    applyMasking();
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

  console.log(`[PrivacySight] Scan complete: ${total} items detected`);
}

// ─── MutationObserver ───
let scanTimeout: ReturnType<typeof setTimeout> | null = null;

function debouncedScan(): void {
  if (scanTimeout) clearTimeout(scanTimeout);
  scanTimeout = setTimeout(() => runScan(), 500);
}

const observer = new MutationObserver((mutations) => {
  let shouldRescan = false;
  for (const m of mutations) {
    if (m.type === 'childList' && m.addedNodes.length > 0) {
      for (const node of m.addedNodes) {
        if (node instanceof HTMLElement && !node.hasAttribute('data-ps-indicator')) {
          shouldRescan = true;
          break;
        }
        if (node instanceof Text) {
          shouldRescan = true;
          break;
        }
      }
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
        removeMasking();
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

    // Start observing
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

console.log('[PrivacySight] Content script loaded');
