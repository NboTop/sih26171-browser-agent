// ─── PrivacySight Content Script ───
// Two roles in one:
// 1. AGENT SUPPORT: DOM extraction & action execution for the built-in PrivacySight agent
// 2. PRIVACY SHIELD: On-device PII detection & multi-layer masking for external agents

import type {
  DOMElement,
  DOMContext,
  ActionCommand,
  BBox,
} from '@sih26171/protocol';
import { ALLOWED_ACTION_TYPES } from '@sih26171/protocol';
import { validateVerhoeff } from '@sih26171/privacy';

const api = (globalThis as any).chrome || (globalThis as any).browser;

// Clean up any prior PrivacySight content script listeners if re-injected on an existing tab
if (typeof window !== 'undefined' && typeof (window as any).__privacySightCleanup === 'function') {
  try { (window as any).__privacySightCleanup(); } catch {}
}

let contextInvalidated = false;

function isExtensionContextValid(): boolean {
  if (contextInvalidated) return false;
  if (!api?.runtime) return true; // Unit-test environment without browser extension runtime
  try {
    return Boolean(api.runtime.id);
  } catch {
    contextInvalidated = true;
    return false;
  }
}

function cleanupContentScript(): void {
  contextInvalidated = true;
  if (shieldScanTimeout) {
    clearTimeout(shieldScanTimeout);
    shieldScanTimeout = null;
  }
  try { shieldObserver.disconnect(); } catch {}
  if (typeof document !== 'undefined') {
    document.removeEventListener('copy', clipboardHandler, true);
    document.removeEventListener('cut', clipboardHandler, true);
    document.removeEventListener('change', inputChangeHandler, true);
  }
  try { removeAllMasking(); } catch {}
}

function safeSendMessage(message: any, callback?: (response: any) => void): void {
  if (!isExtensionContextValid()) {
    cleanupContentScript();
    return;
  }
  if (!api?.runtime?.sendMessage) return;
  try {
    if (callback) {
      api.runtime.sendMessage(message, (resp: any) => {
        try {
          if (!isExtensionContextValid()) {
            cleanupContentScript();
            return;
          }
          if (api.runtime.lastError) return;
          callback(resp);
        } catch {
          cleanupContentScript();
        }
      });
    } else {
      const maybePromise = api.runtime.sendMessage(message);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    }
  } catch {
    cleanupContentScript();
  }
}

// ═══════════════════════════════════════════════════════════════
// PART 1: AGENT — DOM Extraction & Action Execution
// ═══════════════════════════════════════════════════════════════

let elementCounter = 0;

function resetElementCounter(): void {
  elementCounter = 0;
}

// Page-authored ids are reused only when they cannot carry a value: no dots,
// '@' or long digit runs. Anything else gets an opaque e_NNN id.
const SAFE_AGENT_ID = /^(?!.*\d{5})[A-Za-z][A-Za-z0-9_-]{0,39}$/;

function getOrAssignAgentId(el: Element): string {
  const existing = el.getAttribute('data-agent-id');
  if (existing && SAFE_AGENT_ID.test(existing)) return existing;
  if (el.id === 'download-report') {
    el.setAttribute('data-agent-id', 'download-report');
    return 'download-report';
  }
  if (el.id && SAFE_AGENT_ID.test(el.id)) {
    el.setAttribute('data-agent-id', el.id);
    return el.id;
  }
  elementCounter++;
  const id = `e_${String(elementCounter).padStart(3, '0')}`;
  el.setAttribute('data-agent-id', id);
  return id;
}

const INTERACTIVE_SELECTORS = [
  'a[href]', 'button', 'input', 'select', 'textarea',
  '[role="button"]', '[role="link"]', '[role="menuitem"]',
  '[role="menuitemradio"]', '[role="menuitemcheckbox"]',
  '[role="tab"]', '[role="checkbox"]', '[role="radio"]',
  '[role="switch"]', '[role="combobox"]', '[role="listbox"]',
  '[role="option"]', '[role="slider"]', '[role="spinbutton"]',
  '[role="textbox"]', '[contenteditable="true"]',
  '[tabindex]', '[onclick]', 'label', 'summary', 'details',
  '[data-agent-id]',
].join(', ');

function isElementVisible(el: Element): boolean {
  if (el.getAttribute('aria-hidden') === 'true' || el.closest('[aria-hidden="true"]') !== null) return false;
  if (el.getAttribute('hidden') !== null || el.closest('[hidden]') !== null) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const isPlayerControl = el.closest('.html5-video-player, .ytp-popup') !== null;
  if (!isPlayerControl && parseFloat(style.opacity) < 0.1) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight || rect.left > window.innerWidth) return false;
  return true;
}

function computeNormalizedBBox(el: Element): BBox {
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  return {
    x: Math.max(0, Math.min(1, rect.left / vw)),
    y: Math.max(0, Math.min(1, rect.top / vh)),
    w: Math.max(0, Math.min(1, rect.width / vw)),
    h: Math.max(0, Math.min(1, rect.height / vh)),
  };
}

function getValueState(el: Element): DOMElement['value_state'] {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') {
      if (el.indeterminate) return 'indeterminate';
      return el.checked ? 'checked' : 'unchecked';
    }
    return el.value.length > 0 ? 'filled' : 'empty';
  }
  if (el instanceof HTMLTextAreaElement) return el.value.length > 0 ? 'filled' : 'empty';
  if (el instanceof HTMLSelectElement) return el.selectedIndex >= 0 ? 'filled' : 'empty';
  return 'empty';
}

function getRole(el: Element): string | null {
  const ariaRole = el.getAttribute('role');
  if (ariaRole) return ariaRole;
  const tag = el.tagName.toLowerCase();
  const map: Record<string, string> = {
    a: 'link', button: 'button', input: 'textbox', select: 'combobox',
    textarea: 'textbox', img: 'img', nav: 'navigation', form: 'form',
  };
  if (tag === 'input' && el instanceof HTMLInputElement) {
    switch (el.type) {
      case 'checkbox': return 'checkbox';
      case 'radio': return 'radio';
      case 'submit': case 'button': return 'button';
      case 'range': return 'slider';
      default: return 'textbox';
    }
  }
  return map[tag] || null;
}

// Extract generously: the privacy firewall redacts first and truncates afterwards.
function getVisibleText(el: Element, maxLen: number = 400): string {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'button' || el.type === 'submit' || el.type === 'reset') {
      return (el.value || el.getAttribute('aria-label') || '').slice(0, maxLen);
    }
    return '';
  }
  if (el instanceof HTMLTextAreaElement) return '';
  if (el instanceof HTMLSelectElement) {
    const sel = el.options[el.selectedIndex];
    return sel ? sel.text.slice(0, maxLen) : '';
  }
  // Text the user typed into rich editors is never read
  const role = el.getAttribute('role');
  const ce = el.getAttribute('contenteditable');
  if (role === 'textbox' || role === 'searchbox' || (ce !== null && ce !== 'false')) return '';
  return ((el as HTMLElement).innerText || el.textContent || '')
    .replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function extractDOM(maxElements: number = 200): {
  context: DOMContext;
  extraction_ms: number;
  total_scanned: number;
  retained_count: number;
  dropped_count: number;
} {
  const start = performance.now();
  const allEls = document.querySelectorAll(INTERACTIVE_SELECTORS);
  const results: DOMElement[] = [];
  let dropped = 0;

  for (const el of allEls) {
    if (!isElementVisible(el)) { dropped++; continue; }
    const id = getOrAssignAgentId(el);
    const rawAria = el.getAttribute('aria-label');
    const title = el.getAttribute('title');
    const name = el.getAttribute('name');
    const placeholder = (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) ? el.placeholder : null;
    const isSearchQueryInput = name === 'q' || name === 'search' || name === 'search_query' || el.getAttribute('type') === 'search' || (title && title.toLowerCase().includes('search'));
    const ariaLabel = rawAria || title || (placeholder ? placeholder.slice(0, 400) : null) || (isSearchQueryInput ? 'Search' : null);
    let hrefHint: string | null = null;
    if (el instanceof HTMLAnchorElement && el.pathname) {
      hrefHint = el.pathname.slice(0, 60);
    }
    const isPlayerControl = el.closest('.html5-video-player, .ytp-popup') !== null;
    let playerRole: string | null = null;
    if (el.classList.contains('ytp-settings-button')) playerRole = 'settings';
    else if (el.classList.contains('ytp-subtitles-button')) playerRole = 'subtitles';
    else if (el.classList.contains('ytp-play-button')) playerRole = 'play';

    results.push({
      id,
      tag: el.tagName.toLowerCase(),
      role: getRole(el),
      text: getVisibleText(el),
      aria_label: ariaLabel,
      input_type: el instanceof HTMLInputElement ? el.type : null,
      value_state: getValueState(el),
      disabled: (el as HTMLInputElement).disabled === true,
      visible: true,
      bbox: computeNormalizedBBox(el),
      attributes: {
        autocomplete: el.getAttribute('autocomplete'),
        data_agent_id: id,
        name: name || null,
        title: title || null,
        placeholder: placeholder || null,
        href_hint: hrefHint,
        aria_pressed: el.getAttribute('aria-pressed'),
        aria_checked: el.getAttribute('aria-checked'),
        aria_haspopup: el.getAttribute('aria-haspopup'),
        player_control: isPlayerControl ? 'true' : null,
        player_role: playerRole,
      },
    });
  }

  // Ensure #download-report is preserved
  const downloadReportEl = document.getElementById('download-report');
  if (downloadReportEl && isElementVisible(downloadReportEl)) {
    const hasDownload = results.some(r => r.id === 'download-report' || r.id === downloadReportEl.getAttribute('data-agent-id'));
    if (!hasDownload) {
      const id = getOrAssignAgentId(downloadReportEl);
      results.push({
        id, tag: downloadReportEl.tagName.toLowerCase(), role: getRole(downloadReportEl),
        text: getVisibleText(downloadReportEl), aria_label: downloadReportEl.getAttribute('aria-label'),
        input_type: null, value_state: 'empty',
        disabled: (downloadReportEl as HTMLButtonElement).disabled === true, visible: true,
        bbox: computeNormalizedBBox(downloadReportEl),
        attributes: { autocomplete: null, data_agent_id: id },
      });
    }
  }

  results.sort((a, b) => {
    const yDiff = a.bbox.y - b.bbox.y;
    if (Math.abs(yDiff) > 0.02) return yDiff;
    return a.bbox.x - b.bbox.x;
  });

  const sliced = results.slice(0, maxElements);
  return {
    context: { page_title: document.title, elements: sliced },
    extraction_ms: performance.now() - start,
    total_scanned: allEls.length,
    retained_count: sliced.length,
    dropped_count: dropped,
  };
}

function getViewportInfo(): ViewportInfo {
  return {
    width: window.innerWidth, height: window.innerHeight,
    device_pixel_ratio: window.devicePixelRatio,
    scroll_x: window.scrollX, scroll_y: window.scrollY,
    url_origin: window.location.origin,
  };
}

// ─── Action Executor ───

function findElementById(elementId: string): HTMLElement | null {
  if (!elementId) return null;
  let el = document.querySelector(`[data-agent-id="${elementId}"]`) as HTMLElement | null;
  if (el) return el;
  el = document.getElementById(elementId);
  if (el) return el;
  try { return document.querySelector(elementId) as HTMLElement | null; } catch { return null; }
}

function executeClick(target: HTMLElement): void {
  const player = target.closest('.html5-video-player');
  if (player) {
    player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window }));
  }
  const rect = target.getBoundingClientRect();
  const inViewport = rect.top >= 0 && rect.bottom <= window.innerHeight && rect.left >= 0 && rect.right <= window.innerWidth;
  if (!inViewport) {
    try { target.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'center' }); } catch { target.scrollIntoView(true); }
  }
  target.focus();
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
  target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
  target.click();
  if (target instanceof HTMLButtonElement || target instanceof HTMLInputElement) {
    if (target.type === 'submit' || (target.id && target.id.toLowerCase().includes('submit'))) {
      const form = target.closest('form');
      if (form && typeof form.requestSubmit === 'function') {
        try { form.requestSubmit(target); } catch { try { form.submit(); } catch {} }
      }
    }
  }
}

function executeType(target: HTMLElement, text: string, pressEnter: boolean = false): void {
  try { target.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'center' }); } catch { target.scrollIntoView(true); }
  target.focus();
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      target instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value'
    )?.set;
    nativeInputValueSetter?.call(target, text);
    try {
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } catch {
      target.dispatchEvent(new Event('input', { bubbles: true }));
    }
    target.dispatchEvent(new Event('change', { bubbles: true }));
    if (pressEnter) {
      const eventInit: KeyboardEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent('keydown', eventInit));
      target.dispatchEvent(new KeyboardEvent('keypress', eventInit));
      target.dispatchEvent(new KeyboardEvent('keyup', eventInit));
      const form = target.closest('form');
      if (form) {
        const searchBtn = form.querySelector('input[name="btnK"], input[type="submit"], button[type="submit"], button[aria-label="Search"], #search-icon-legacy') as HTMLElement | null;
        if (searchBtn && typeof searchBtn.click === 'function') { try { searchBtn.click(); } catch {} }
        try { form.requestSubmit(); } catch { try { form.submit(); } catch {} }
      } else {
        const searchContainer = target.closest('yt-searchbox, ytd-searchbox, [role="search"]');
        const searchBtn = searchContainer?.querySelector('button[aria-label="Search"], button.ytSearchboxComponentSearchButton, #search-icon-legacy') as HTMLElement | null;
        if (searchBtn && typeof searchBtn.click === 'function') { try { searchBtn.click(); } catch {} }
      }
    }
  }
}

function executeScroll(args: Record<string, unknown>): void {
  const dx = typeof args.delta_x === 'number' ? args.delta_x : 0;
  const dy = typeof args.delta_y === 'number' ? args.delta_y : 0;
  window.scrollBy({ left: dx * window.innerWidth, top: dy * window.innerHeight, behavior: 'smooth' });
}

function executeKeypress(target: HTMLElement, key: string): void {
  target.focus();
  const eventInit: KeyboardEventInit = { key, bubbles: true, cancelable: true };
  target.dispatchEvent(new KeyboardEvent('keydown', eventInit));
  target.dispatchEvent(new KeyboardEvent('keypress', eventInit));
  target.dispatchEvent(new KeyboardEvent('keyup', eventInit));
}

function executeSubmit(target: HTMLElement): void {
  try { target.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'center' }); } catch { target.scrollIntoView(true); }
  target.focus();
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
  target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
  const form = target.closest('form');
  if (form && typeof form.requestSubmit === 'function') {
    try { form.requestSubmit(target instanceof HTMLButtonElement || target instanceof HTMLInputElement ? target : undefined); return; } catch {}
  }
  target.click();
}

interface ExecutionResult { success: boolean; error?: string; execution_ms: number; }

function executeAction(action: ActionCommand): ExecutionResult {
  const start = performance.now();
  try {
    if (!ALLOWED_ACTION_TYPES.includes(action.type) && action.type !== 'wait' && action.type !== 'needs_user_input') {
      return { success: false, error: `Unknown action type: ${action.type}`, execution_ms: performance.now() - start };
    }
    if (action.type === 'wait' || action.type === 'needs_user_input' || action.type === 'observe') {
      return { success: true, execution_ms: performance.now() - start };
    }
    const target = findElementById(action.target.element_id);
    if (!target) return { success: false, error: `Element not found: ${action.target.element_id}`, execution_ms: performance.now() - start };
    if (!target.isConnected) return { success: false, error: `Element ${action.target.element_id} is disconnected from DOM`, execution_ms: performance.now() - start };
    if (!isElementVisible(target)) return { success: false, error: `Element ${action.target.element_id} is not visible`, execution_ms: performance.now() - start };
    if ((target as HTMLButtonElement).disabled === true || target.getAttribute('aria-disabled') === 'true') {
      return { success: false, error: `Element ${action.target.element_id} is disabled`, execution_ms: performance.now() - start };
    }
    switch (action.type) {
      case 'click': executeClick(target); break;
      case 'type': {
        const text = action.arguments?.text;
        if (typeof text !== 'string') return { success: false, error: 'type action requires arguments.text', execution_ms: performance.now() - start };
        executeType(target, text, action.arguments?.press_enter === true);
        break;
      }
      case 'scroll': executeScroll(action.arguments || {}); break;
      case 'keypress': {
        const key = action.arguments?.key;
        if (typeof key !== 'string') return { success: false, error: 'keypress requires arguments.key', execution_ms: performance.now() - start };
        executeKeypress(target, key);
        break;
      }
      case 'submit': executeSubmit(target); break;
      default: return { success: false, error: `Unsupported action type: ${action.type}`, execution_ms: performance.now() - start };
    }
    return { success: true, execution_ms: performance.now() - start };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err), execution_ms: performance.now() - start };
  }
}


// ═══════════════════════════════════════════════════════════════
// PART 2: PRIVACY SHIELD — PII Detection & Multi-Layer Masking
// ═══════════════════════════════════════════════════════════════

interface PIIPattern {
  category: string;
  pattern: RegExp;
  confidence: number;
  validate?: (match: string, contextText?: string) => boolean;
}

/** Luhn check for 13–19 digit payment cards. */
function luhnCheck(num: string): boolean {
  const digits = num.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = parseInt(digits[i], 10);
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** Verhoeff check for 12-digit Indian Aadhaar numbers. */
function isValidAadhaar(match: string): boolean {
  const digits = match.replace(/\D/g, '');
  if (digits.length !== 12) return false;
  if (/^[01]/.test(digits)) return false; // UIDAI numbers never start with 0 or 1
  if (/^(\d)\1{11}$/.test(digits)) return false; // Reject repeated-digit placeholders
  return validateVerhoeff(digits);
}

const PII_PATTERNS: PIIPattern[] = [
  { category: 'email', pattern: /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g, confidence: 0.95 },
  { category: 'financial', pattern: /\b(?:\d{4}[\s\-]?){3}\d{4}\b/g, confidence: 0.92, validate: (m) => luhnCheck(m) },
  { category: 'government_id', pattern: /\b[A-Z]{5}\d{4}[A-Z]\b/g, confidence: 0.90 },
  { category: 'government_id', pattern: /\b\d{4}[\s\-]?\d{4}[\s\-]?\d{4}\b/g, confidence: 0.88, validate: (m) => isValidAadhaar(m) },
  { category: 'phone', pattern: /(?:(?:\+91[\s\-]?)|\b)[6-9]\d{4}[\s\-]?\d{5}\b/g, confidence: 0.90 },
  { category: 'phone', pattern: /(?:\+?\d{1,3}[\s\-]?)?\(?\d{3}\)?[\s\-]?\d{3}[\s\-]?\d{4}\b/g, confidence: 0.85 },
];

const SENSITIVE_AUTOCOMPLETE_SHIELD = [
  'name', 'given-name', 'family-name', 'email', 'tel', 'tel-national',
  'street-address', 'address-line1', 'postal-code', 'cc-number', 'cc-name',
  'cc-exp', 'cc-csc', 'bday', 'username', 'new-password', 'current-password',
];

const SENSITIVE_LABEL_PATTERNS_SHIELD: [RegExp, string][] = [
  [/\bname\b/i, 'name'], [/\be[\-.]?mail\b/i, 'email'], [/\bphone\b/i, 'phone'],
  [/\bmobile\b/i, 'phone'], [/\bpassword\b/i, 'password'], [/\baadhaar\b/i, 'government_id'],
  [/\bpan\b/i, 'government_id'], [/\bcard\s*number\b/i, 'financial'], [/\baddress\b/i, 'address'],
];

interface PIIFinding {
  category: string;
  value: string;
  maskedValue: string;
  field: string;
  start?: number;
  end?: number;
  node?: Text;
  element?: HTMLElement;
}

const DEFAULT_SHIELD_CATEGORIES: Record<string, boolean> = {
  email: true, phone: true, government_id: true, financial: true,
  password: true, name: true, address: true, date_of_birth: true, location: true,
};

let shieldFindings: PIIFinding[] = [];
let shieldSettings = { enabled: true, masking: false, categories: { ...DEFAULT_SHIELD_CATEGORIES } as Record<string, boolean> };

const originalTexts = new WeakMap<Text, string>();
const maskedNodes = new Set<Text>();
const originalPositions = new WeakMap<HTMLElement, string>();
const positionedElements = new Set<HTMLElement>();
const originalAriaLabels = new WeakMap<HTMLElement, string | null>();
const maskedAriaElements = new Set<HTMLElement>();
const maskedInputElements = new Set<HTMLElement>();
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

interface TextMatch {
  category: string;
  value: string;
  maskedValue: string;
  start: number;
  end: number;
  confidence: number;
}

function findNonOverlappingMatches(text: string): TextMatch[] {
  const candidates: TextMatch[] = [];
  for (const def of PII_PATTERNS) {
    if (def.confidence === 0 || shieldSettings.categories[def.category] === false) continue;
    def.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = def.pattern.exec(text)) !== null) {
      if (def.validate && !def.validate(m[0], text)) continue;
      candidates.push({
        category: def.category,
        value: m[0],
        maskedValue: maskValue(m[0], def.category),
        start: m.index,
        end: m.index + m[0].length,
        confidence: def.confidence,
      });
    }
  }
  candidates.sort((a, b) => b.confidence - a.confidence || a.start - b.start);
  const chosen: TextMatch[] = [];
  for (const c of candidates) {
    const overlaps = chosen.some(k => !(c.end <= k.start || c.start >= k.end));
    if (!overlaps) chosen.push(c);
  }
  return chosen.sort((a, b) => a.start - b.start);
}

// ─── Shield Scanners ───

function scanTextNodeForPII(node: Text): PIIFinding[] {
  const text = node.textContent || '';
  if (text.trim().length < 3) return [];
  return findNonOverlappingMatches(text).map(m => ({
    category: m.category,
    value: m.value,
    maskedValue: m.maskedValue,
    field: 'text',
    start: m.start,
    end: m.end,
    node,
  }));
}

function scanInputForPII(el: HTMLElement): PIIFinding[] {
  const results: PIIFinding[] = [];
  const input = el as HTMLInputElement;
  const type = input.type?.toLowerCase() || '';
  const autocomplete = (input.autocomplete || el.getAttribute('autocomplete') || '').toLowerCase();
  const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').toLowerCase();

  let detectedCat: string | null = null;
  let fieldSource = 'input_type';

  if (type === 'password' && shieldSettings.categories['password'] !== false) {
    detectedCat = 'password';
  } else if (type === 'email' && shieldSettings.categories['email'] !== false) {
    detectedCat = 'email';
  } else if (type === 'tel' && shieldSettings.categories['phone'] !== false) {
    detectedCat = 'phone';
  } else if (SENSITIVE_AUTOCOMPLETE_SHIELD.includes(autocomplete)) {
    const cat = autocomplete.includes('cc-') ? 'financial' : autocomplete.includes('password') ? 'password'
      : autocomplete.includes('email') ? 'email' : autocomplete.includes('tel') ? 'phone'
        : autocomplete.includes('name') ? 'name' : autocomplete.includes('address') || autocomplete.includes('postal') ? 'address' : 'name';
    if (shieldSettings.categories[cat] !== false) {
      detectedCat = cat;
      fieldSource = 'autocomplete';
    }
  }

  if (!detectedCat) {
    for (const [pattern, cat] of SENSITIVE_LABEL_PATTERNS_SHIELD) {
      if (pattern.test(label) && shieldSettings.categories[cat] !== false) {
        detectedCat = cat;
        fieldSource = 'label';
        break;
      }
    }
  }

  const rawVal = 'value' in input ? String(input.value || '') : '';
  if (!detectedCat && rawVal.length >= 4) {
    const valMatches = findNonOverlappingMatches(rawVal);
    if (valMatches.length > 0) {
      detectedCat = valMatches[0].category;
      fieldSource = 'input_value';
    }
  }

  if (detectedCat) {
    const preview = rawVal && detectedCat !== 'password'
      ? maskValue(rawVal, detectedCat)
      : `[${detectedCat} field]`;
    results.push({
      category: detectedCat,
      value: rawVal || `[${detectedCat} field]`,
      maskedValue: preview,
      field: fieldSource,
      element: el,
    });
  }
  return results;
}

function scanAttributesForPII(el: HTMLElement): PIIFinding[] {
  const findings: PIIFinding[] = [];
  for (const attr of ['aria-label', 'title', 'alt']) {
    const val = el.getAttribute(attr);
    if (!val || val.length < 3) continue;
    const matches = findNonOverlappingMatches(val);
    if (matches.length > 0) {
      findings.push({
        category: matches[0].category,
        value: matches[0].value,
        maskedValue: matches[0].maskedValue,
        field: attr,
        element: el,
      });
    }
  }
  return findings;
}

/** Collect document roots recursively including open shadowRoots and same-origin iframes. */
function collectScanRoots(root: ParentNode, out: ParentNode[] = []): ParentNode[] {
  out.push(root);
  const all = root.querySelectorAll('*');
  for (const el of all) {
    if (el.shadowRoot) {
      collectScanRoots(el.shadowRoot, out);
    }
    if (el instanceof HTMLIFrameElement) {
      try {
        if (el.contentDocument?.body) {
          collectScanRoots(el.contentDocument.body, out);
        }
      } catch {
        // Cross-origin iframe cannot be inspected by content script
      }
    }
  }
  return out;
}

function scanPageForPII(): PIIFinding[] {
  if (!document.body) return [];
  const allFindings: PIIFinding[] = [];
  const roots = collectScanRoots(document.body);

  for (const root of roots) {
    const doc = (root as Node).ownerDocument || document;
    const walker = doc.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
        if (parent.closest('[data-ps-indicator]') || parent.closest('[data-ps-overlay]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let textNode: Text | null;
    while ((textNode = walker.nextNode() as Text | null)) {
      allFindings.push(...scanTextNodeForPII(textNode));
    }

    const inputs = root.querySelectorAll('input, textarea, select');
    for (const el of inputs) {
      allFindings.push(...scanInputForPII(el as HTMLElement));
    }

    const attrEls = root.querySelectorAll('[aria-label], [title], img[alt]');
    for (const el of attrEls) {
      allFindings.push(...scanAttributesForPII(el as HTMLElement));
    }
  }

  return allFindings;
}

// ─── Layer 1: DOM Text Masking (supports multiple PII items per text node) ───

function applyTextMasking(): void {
  const byNode = new Map<Text, PIIFinding[]>();
  for (const f of shieldFindings) {
    if (!f.node || !f.value || f.field !== 'text') continue;
    const list = byNode.get(f.node) || [];
    list.push(f);
    byNode.set(f.node, list);
  }

  for (const [node, findings] of byNode.entries()) {
    if (maskedNodes.has(node)) continue;
    const text = node.textContent || '';
    if (!originalTexts.has(node)) originalTexts.set(node, text);

    let updated = text;
    // Apply from end to start using recorded offsets so indices remain valid
    const sorted = [...findings].sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
    for (const f of sorted) {
      if (typeof f.start === 'number' && typeof f.end === 'number' && updated.slice(f.start, f.end) === f.value) {
        updated = updated.slice(0, f.start) + f.maskedValue + updated.slice(f.end);
      } else {
        updated = updated.replace(f.value, f.maskedValue);
      }
    }

    node.textContent = updated;
    maskedNodes.add(node);
    const parent = node.parentElement;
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

// ─── Layer 2: Non-Destructive Input Masking & Visual Overlays ───

function injectShieldStyles(): void {
  if (shieldStyleEl) return;
  shieldStyleEl = document.createElement('style');
  shieldStyleEl.setAttribute('data-ps-indicator', 'true');
  shieldStyleEl.textContent = `
    [data-ps-masked] { position: relative; }
    .ps-visual-shield {
      position: absolute; top: 0; left: 0; right: 0; bottom: 0;
      background: #1a1e28; color: #a3a9b8;
      font-family: 'Cascadia Code', 'Consolas', monospace;
      font-size: inherit; line-height: inherit;
      display: flex; align-items: center; padding: 0 2px;
      z-index: 2147483646; pointer-events: none;
      border-radius: 2px; letter-spacing: 0.5px;
    }
    input[data-ps-input-masked="true"]:not(:focus),
    textarea[data-ps-input-masked="true"]:not(:focus) {
      -webkit-text-security: disc !important;
      color: transparent !important;
      text-shadow: 0 0 6px #7a8296 !important;
    }
  `;
  (document.head || document.documentElement).appendChild(shieldStyleEl);
}

function applyInputVisualMasking(): void {
  injectShieldStyles();
  for (const f of shieldFindings) {
    if (!f.element) continue;
    if (!(f.element instanceof HTMLInputElement || f.element instanceof HTMLTextAreaElement)) continue;
    if (f.element instanceof HTMLInputElement && f.element.type === 'password') continue;
    if (!f.element.hasAttribute('data-ps-input-masked')) {
      f.element.setAttribute('data-ps-input-masked', 'true');
      maskedInputElements.add(f.element);
    }
  }
}

function removeInputVisualMasking(): void {
  for (const el of maskedInputElements) {
    el.removeAttribute('data-ps-input-masked');
  }
  maskedInputElements.clear();
}

function applyVisualOverlays(): void {
  injectShieldStyles();
  for (const f of shieldFindings) {
    if (f.field !== 'text' || !f.node) continue;
    const parent = f.node.parentElement;
    if (!parent || parent.querySelector('.ps-visual-shield')) continue;
    const computed = window.getComputedStyle(parent);
    if (computed.position === 'static') {
      if (!originalPositions.has(parent)) {
        originalPositions.set(parent, parent.style.position || '');
      }
      parent.style.position = 'relative';
      positionedElements.add(parent);
    }
    const overlay = document.createElement('span');
    overlay.className = 'ps-visual-shield';
    overlay.setAttribute('data-ps-overlay', 'true');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.textContent = f.maskedValue;
    parent.appendChild(overlay);
    overlayElements.add(overlay);
  }
}

function removeVisualOverlays(): void {
  for (const overlay of overlayElements) overlay.remove();
  overlayElements.clear();
  for (const el of positionedElements) {
    const orig = originalPositions.get(el);
    el.style.position = orig || '';
  }
  positionedElements.clear();
  if (shieldStyleEl) { shieldStyleEl.remove(); shieldStyleEl = null; }
}

// ─── Layer 3: Accessibility Attribute Masking ───

function maskStringWithPatterns(input: string): string {
  let out = input;
  const matches = findNonOverlappingMatches(input);
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];
    out = out.slice(0, m.start) + m.maskedValue + out.slice(m.end);
  }
  return out;
}

function applyA11yMasking(): void {
  for (const f of shieldFindings) {
    const targetEl = f.node?.parentElement || f.element;
    if (!targetEl) continue;

    if (!maskedAriaElements.has(targetEl)) {
      if (!originalAriaLabels.has(targetEl)) {
        originalAriaLabels.set(targetEl, targetEl.getAttribute('aria-label'));
      }
      const existingAria = targetEl.getAttribute('aria-label');
      if (f.node) {
        targetEl.setAttribute('aria-label', existingAria ? maskStringWithPatterns(existingAria) || f.maskedValue : f.maskedValue);
      } else if (existingAria && f.field === 'aria-label') {
        targetEl.setAttribute('aria-label', maskStringWithPatterns(existingAria));
      }
      maskedAriaElements.add(targetEl);
    }

    const title = targetEl.getAttribute('title');
    if (title && !targetEl.hasAttribute('data-ps-original-title')) {
      const maskedTitle = maskStringWithPatterns(title);
      if (maskedTitle !== title) {
        targetEl.setAttribute('data-ps-original-title', title);
        targetEl.setAttribute('title', maskedTitle);
        maskedAriaElements.add(targetEl);
      }
    }

    const alt = targetEl.getAttribute('alt');
    if (alt && !targetEl.hasAttribute('data-ps-original-alt')) {
      const maskedAlt = maskStringWithPatterns(alt);
      if (maskedAlt !== alt) {
        targetEl.setAttribute('data-ps-original-alt', alt);
        targetEl.setAttribute('alt', maskedAlt);
        maskedAriaElements.add(targetEl);
      }
    }
  }
}

function removeA11yMasking(): void {
  for (const el of maskedAriaElements) {
    const original = originalAriaLabels.get(el);
    if (original === null) el.removeAttribute('aria-label');
    else if (original !== undefined) el.setAttribute('aria-label', original);

    const originalTitle = el.getAttribute('data-ps-original-title');
    if (originalTitle !== null) {
      el.setAttribute('title', originalTitle);
      el.removeAttribute('data-ps-original-title');
    }
    const originalAlt = el.getAttribute('data-ps-original-alt');
    if (originalAlt !== null) {
      el.setAttribute('alt', originalAlt);
      el.removeAttribute('data-ps-original-alt');
    }
  }
  maskedAriaElements.clear();
}

// ─── Layer 4: Clipboard Protection ───

function clipboardHandler(e: ClipboardEvent): void {
  if (!shieldSettings.enabled || !shieldSettings.masking) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const selectedText = selection.toString();
  const maskedText = maskStringWithPatterns(selectedText);
  if (maskedText !== selectedText) {
    e.preventDefault();
    e.clipboardData?.setData('text/plain', maskedText);
  }
}

// ─── Combined Shield Controls ───

function applyAllMasking(): void {
  applyTextMasking();
  applyInputVisualMasking();
  applyVisualOverlays();
  applyA11yMasking();
}

function removeAllMasking(): void {
  removeVisualOverlays();
  removeInputVisualMasking();
  removeA11yMasking();
  removeTextMasking();
}

function runShieldScan(): void {
  if (!isExtensionContextValid()) {
    cleanupContentScript();
    return;
  }
  if (!shieldSettings.enabled) {
    removeAllMasking();
    shieldFindings = [];
    safeSendMessage({
      type: 'SCAN_COMPLETE',
      payload: { url: window.location.href, hostname: window.location.hostname, counts: {}, total: 0, items: [], masking_active: false },
    });
    return;
  }

  removeAllMasking();
  shieldFindings = scanPageForPII();

  const counts: Record<string, number> = {};
  for (const f of shieldFindings) counts[f.category] = (counts[f.category] || 0) + 1;
  const total = shieldFindings.length;

  if (shieldSettings.masking) applyAllMasking();

  const items = shieldFindings.slice(0, 100).map(f => ({ category: f.category, masked_preview: f.maskedValue, field: f.field }));

  safeSendMessage({
    type: 'SCAN_COMPLETE',
    payload: { url: window.location.href, hostname: window.location.hostname, counts, total, items, masking_active: shieldSettings.masking },
  });
}

// ─── Mutation & Input Observers for Shield ───

let shieldScanTimeout: ReturnType<typeof setTimeout> | null = null;
function debouncedShieldScan(): void {
  if (!isExtensionContextValid()) {
    cleanupContentScript();
    return;
  }
  if (shieldScanTimeout) clearTimeout(shieldScanTimeout);
  shieldScanTimeout = setTimeout(() => runShieldScan(), 400);
}

function inputChangeHandler(e: Event): void {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
    debouncedShieldScan();
  }
}

const shieldObserver = new MutationObserver((mutations) => {
  if (!isExtensionContextValid()) {
    cleanupContentScript();
    return;
  }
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
    if (shouldRescan) break;
  }
  if (shouldRescan) debouncedShieldScan();
});


// ═══════════════════════════════════════════════════════════════
// MESSAGE HANDLER — Routes messages for both agent and shield
// ═══════════════════════════════════════════════════════════════

if (isExtensionContextValid() && api?.runtime?.onMessage) {
  const runtimeMessageListener = (message: any, _sender: any, sendResponse: (resp: any) => void) => {
      if (!isExtensionContextValid()) return false;
      switch (message.type) {
        // ─── Agent messages ───
        case 'CAPTURE_REQUEST':
        case 'SCAN_PAGE': {
          const { context, extraction_ms, total_scanned, retained_count, dropped_count } = extractDOM();
          const viewport = getViewportInfo();
          sendResponse({
            type: message.type === 'CAPTURE_REQUEST' ? 'CAPTURE_RESULT' : 'SCAN_RESULT',
            payload: { dom_context: context, viewport, extraction_ms, total_scanned, retained_count, dropped_count },
            timestamp_ms: Date.now(),
          });
          return true;
        }

        case 'EXECUTE_ACTION': {
          const action = message.payload as ActionCommand;
          const result = executeAction(action);
          sendResponse({ type: 'ACTION_RESULT', payload: result, timestamp_ms: Date.now() });
          return true;
        }

        case 'PING': {
          sendResponse({ ok: true, timestamp_ms: Date.now() });
          return true;
        }

        // ─── Shield messages ───
        case 'SHIELD_SETTINGS_UPDATE':
        case 'SETTINGS_UPDATE': {
          const p = message.payload || {};
          if (p.enabled !== undefined) shieldSettings.enabled = p.enabled;
          if (p.masking !== undefined) shieldSettings.masking = p.masking;
          if (p.categories) shieldSettings.categories = p.categories;
          if (!shieldSettings.enabled) {
            removeAllMasking();
            shieldFindings = [];
            safeSendMessage({
              type: 'SCAN_COMPLETE',
              payload: { url: window.location.href, hostname: window.location.hostname, counts: {}, total: 0, items: [], masking_active: false },
            });
          } else {
            runShieldScan();
          }
          break;
        }

        case 'RESCAN':
        case 'RESCAN_SHIELD': {
          runShieldScan();
          break;
        }

        case 'GET_SHIELD_SETTINGS':
        case 'GET_SETTINGS': {
          sendResponse({
            enabled: shieldSettings.enabled,
            masking: shieldSettings.masking,
            categories: shieldSettings.categories,
          });
          return;
        }

        default:
          return false;
      }
  };
  api.runtime.onMessage.addListener(runtimeMessageListener);
  if (typeof window !== 'undefined') {
    (window as any).__privacySightCleanup = () => {
      cleanupContentScript();
      try { api.runtime.onMessage.removeListener(runtimeMessageListener); } catch {}
    };
  }
}

// ─── Init ───

function init(): void {
  if (!isExtensionContextValid()) return;
  safeSendMessage({ type: 'GET_SHIELD_SETTINGS', payload: { hostname: window.location.hostname } }, (response: any) => {
    if (!isExtensionContextValid()) return;
    if (response) {
      shieldSettings.enabled = response.enabled ?? true;
      shieldSettings.masking = response.masking ?? false;
      shieldSettings.categories = response.categories ?? { ...DEFAULT_SHIELD_CATEGORIES };
    }
    if (Object.keys(shieldSettings.categories).length === 0) {
      shieldSettings.categories = { ...DEFAULT_SHIELD_CATEGORIES };
    }
    runShieldScan();
    if (document.body) {
      shieldObserver.observe(document.body, { childList: true, subtree: true });
    }
    document.addEventListener('copy', clipboardHandler, true);
    document.addEventListener('cut', clipboardHandler, true);
    document.addEventListener('change', inputChangeHandler, true);
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => resetElementCounter());
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}

console.log('[PrivacySight] Content script loaded — agent + privacy shield ready');

export {
  luhnCheck,
  isValidAadhaar,
  findNonOverlappingMatches,
  scanPageForPII,
  runShieldScan,
  applyAllMasking,
  removeAllMasking,
  maskStringWithPatterns,
  extractDOM,
  shieldSettings,
};
