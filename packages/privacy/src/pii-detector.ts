// ─── packages/privacy/src/pii-detector.ts ───
// Client-side PII detection using regex patterns.
// This is the baseline detector; a real deployment would use a local
// NER model (ONNX/WASM) for higher recall. The regex approach scores
// well on precision and is fast (<5ms for typical pages).

import { validateVerhoeff } from './ocr-pii-classifier.js';
import type { PIICategory, DOMElement, RedactionEntry } from '@sih26171/protocol';

export interface PIIMatch {
  category: PIICategory;
  value: string;
  field: string;       // which field on the DOMElement matched
  start: number;
  end: number;
  confidence: number;
}

// ─── Pattern Registry ───

interface PatternDef {
  category: PIICategory;
  pattern: RegExp;
  confidence: number;
  validate?: (match: string) => boolean;
}

export const MAX_SCAN_CHARS = 2000;

function isValidAadhaar(match: string): boolean {
  const d = match.replace(/\D/g, '');
  return d.length === 12 && !/^[01]/.test(d) && !/^(\d)\1{11}$/.test(d) && validateVerhoeff(d);
}

function isValidIPv4(match: string): boolean {
  return match.split('.').every(o => Number(o) >= 0 && Number(o) <= 255);
}

function isValidIban(match: string): boolean {
  const iban = match.replace(/\s/g, '').toUpperCase();
  if (iban.length < 15 || iban.length > 34) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const digits = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const dch of digits) rem = (rem * 10 + Number(dch)) % 97;
  }
  return rem === 1;
}

export function luhnCheck(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

const PII_PATTERNS: PatternDef[] = [
  // Email
  {
    category: 'email',
    pattern: /[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,255}\.[A-Za-z]{2,63}\b/g,
    confidence: 0.95,
  },
  // Indian phone numbers: +91 98765 43210, +91 90000 12345, 9876543210, 90000-12345
  {
    category: 'phone',
    pattern: /(?:(?:\+91[\s\-]?)|\b)[6-9]\d{4}[\s\-\/.]?\d{5}\b/g,
    confidence: 0.90,
  },
  // International phone formats: (555) 123-4567, +1-555-123-4567
  {
    category: 'phone',
    pattern: /(?:\+?\d{1,3}[\s\-]?)?\(?\d{2,4}\)?[\s\-]?\d{3,4}[\s\-]?\d{4}\b/g,
    confidence: 0.85,
  },
  // Indian Aadhaar
  {
    category: 'government_id',
    pattern: /\b\d{4}[\s\-]?\d{4}[\s\-]?\d{4}\b/g,
    confidence: 0.80,
    validate: isValidAadhaar,
  },
  // Indian PAN
  {
    category: 'government_id',
    pattern: /\b[A-Z]{5}\d{4}[A-Z]\b/g,
    confidence: 0.90,
  },
  // SSN (US)
  {
    category: 'government_id',
    pattern: /\b\d{3}[\-\s]?\d{2}[\-\s]?\d{4}\b/g,
    confidence: 0.75,
  },
  // 13–19 digit cards in any grouping (e.g. Amex 4-6-5), confirmed by Luhn
  {
    category: 'financial',
    pattern: /(?<!\d)\d(?:[ \-\/.]?\d){12,18}(?!\d)/g,
    confidence: 0.96,
    validate: luhnCheck,
  },
  // API keys and access tokens with well-known prefixes
  {
    category: 'authentication_secret',
    pattern: /\b(?:sk|pk|rk)[-_](?:[A-Za-z0-9]{1,32}[-_]){0,6}[A-Za-z0-9]{16,}/g,
    confidence: 0.95,
  },
  {
    category: 'authentication_secret',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9\-]{10,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{30,})/g,
    confidence: 0.97,
  },
  // Credentials stated in words. An explicit '=' or ':' after a strong label is enough;
  // with only a space or "is" the value must contain a digit or symbol.
  {
    category: 'authentication_secret',
    pattern: /\b(?:password|passwd|pwd|passcode|secret|api[_\- ]?key|apikey|(?:access|auth|bearer|session|refresh)[_\- ]?token)\b[ \t]*[=:][ \t]*['"]?[^\s'",;\[]{6,80}/gi,
    confidence: 0.9,
  },
  {
    category: 'authentication_secret',
    pattern: /\b(?:password|passwd|pwd|passcode|secret|api[_\- ]?key)\b(?:[ \t]+is[ \t]+|[ \t]+)['"]?(?=[^\s'",;]{0,60}[\d!@#$%^&*])[^\s'",;]{6,80}/gi,
    confidence: 0.9,
  },
  {
    category: 'authentication_secret',
    pattern: /\btoken\b[ \t]*[=:][ \t]*['"]?(?=[^\s'",;]{0,60}[\d!@#$%^&*])[^\s'",;\[]{6,80}/gi,
    confidence: 0.85,
  },
  {
    category: 'authentication_secret',
    pattern: /\bAuthorization[ \t]*:[ \t]*(?:(?:Bearer|Token|Basic|ApiKey|Digest)[ \t]*:?[ \t]*)?[^\s'",;\[]{8,200}/gi,
    confidence: 0.95,
  },
  { category: 'authentication_secret', pattern: /\bBearer[ \t]*:?[ \t]+[A-Za-z0-9._~+\/=\-]{16,256}/g, confidence: 0.95 },
  // Credentials embedded in URLs: scheme://user:pass@host
  {
    category: 'authentication_secret',
    pattern: /\b[a-z][a-z0-9+.\-]{1,15}:\/\/[^\s\/:@]{1,64}(?::[^\s\/@]{1,64})?@[^\s\/]{1,255}/gi,
    confidence: 0.95,
  },
  // Email with a domain literal: user@[192.0.2.1]
  { category: 'email', pattern: /[A-Za-z0-9._%+\-]{1,64}@\[[0-9A-Fa-f:.]{3,45}\]/g, confidence: 0.9 },
  // Values introduced by a name or address label
  {
    category: 'name',
    pattern: /\b(?:customer(?: name)?|full name|first name|last name|recipient|contact person|account holder)[ \t]*:[ \t]*[A-Za-z][A-Za-z.'\-]{1,30}(?:[ \t]+[A-Za-z][A-Za-z.'\-]{1,30}){0,2}/gi,
    confidence: 0.8,
  },
  {
    category: 'address',
    pattern: /\b(?:(?:deliver(?:y)?|ship(?:ping)?|bill(?:ing)?)[ \t]+to[ \t]*:?[ \t]*|(?:home|billing|shipping|delivery|mailing|permanent|current|residential)[ \t]+address[ \t]*:[ \t]*)[^\n;|]{6,90}/gi,
    confidence: 0.8,
  },
  // IBAN and UPI ids
  { category: 'financial', pattern: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, confidence: 0.85, validate: isValidIban },
  {
    category: 'financial',
    pattern: /\b[\w.\-]{2,64}@(?:ok[a-z]{2,10}|ybl|ibl|axl|apl|paytm|upi|sbi|hdfcbank|icici|axisbank)\b/gi,
    confidence: 0.9,
  },
  // JSON Web Tokens
  {
    category: 'authentication_secret',
    pattern: /\beyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}/g,
    confidence: 0.97,
  },
  // Date of birth patterns
  {
    category: 'date_of_birth',
    // Only when introduced as a birth date: a bare date is usually not personal
    pattern: /\b(?:dob|d\.o\.b\.?|date of birth|birth[ _\-]?date|birthday|born(?: on)?)\b[ \t]*[:\-]?[ \t]*(?:\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{4}-\d{2}-\d{2})\b/gi,
    confidence: 0.80,
  },
  // Indian PIN codes
  {
    category: 'address',
    pattern: /\b\d{6}\b/g,
    confidence: 0.40,
  },
  // Vehicle registration (Indian)
  {
    category: 'vehicle_identifier',
    pattern: /\b[A-Z]{2}[\s\-]?\d{1,2}[\s\-]?[A-Z]{1,3}[\s\-]?\d{4}\b/g,
    confidence: 0.85,
  },
  // IP Addresses
  {
    category: 'location',
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    validate: isValidIPv4,
    confidence: 0.70,
  },
  // Geospatial Coordinates (ISRO Bhuvan / Bhoonidhi / Defense / GPS)
  // 1. Explicit Lat / Long labeling: e.g. "Lat: 13.0827, Long: 80.2707"
  {
    category: 'location',
    pattern: /(?:(?:Lat(?:itude)?|Coords?|Position)[:\s]+[+\-]?\d{1,3}(?:\.\d+)?°?\s*[NS]?[\s,]+(?:Long(?:itude)?|Lon)[:\s]+[+\-]?\d{1,3}(?:\.\d+)?°?\s*[EW]?)/gi,
    confidence: 0.95,
  },
  // 2. DMS coordinates: e.g. 13°04'58"N, 80°16'15"E
  {
    category: 'location',
    pattern: /\b\d{1,3}°\s*\d{1,2}'(?:\s*\d{1,2}(?:\.\d+)?")?\s*[NS][\s,]+\d{1,3}°\s*\d{1,2}'(?:\s*\d{1,2}(?:\.\d+)?")?\s*[EW]\b/gi,
    confidence: 0.95,
  },
  // 3. Decimal degrees with cardinal direction: e.g. 13.0827° N, 80.2707° E
  {
    category: 'location',
    pattern: /\b\d{1,3}\.\d{3,7}°?\s*[NS][\s,]+\d{1,3}\.\d{3,7}°?\s*[EW]\b/gi,
    confidence: 0.92,
  },
  // Satellite, Mission & Telemetry Identifiers (ISRO Spacecraft / Downlink)
  {
    category: 'authentication_secret',
    pattern: /\b(?:SAT-ID|MISSION-ID|ORBIT-REV|DOWNLINK-FREQ|TELEMETRY-STREAM|PAYLOAD-ID)[:\s]+[A-Za-z0-9\-_.]+\b/gi,
    confidence: 0.90,
  },
  // Spacecraft Telemetry APID (Application Process Identifier)
  {
    category: 'authentication_secret',
    pattern: /\bAPID[:\s]+(?:0x[0-9A-Fa-f]{3,4}|\d{3,5})\b/gi,
    confidence: 0.92,
  },
  // Government / ISRO Employee Identifier
  {
    category: 'government_id',
    pattern: /\b(?:ISRO|DOS|DRDO|SAC|NRSC|URSC|VSSC)-EMP-\d{4,6}\b/gi,
    confidence: 0.95,
  },
  // Government PRAN (Permanent Retirement Account Number)
  {
    category: 'government_id',
    pattern: /\bPRAN[:\s]+\d{12}\b/gi,
    confidence: 0.92,
  },
  // Government e-Marketplace (GeM) & Tender Bids (Procurement)
  {
    category: 'financial',
    pattern: /\bGEM\/\d{4}\/[A-Z]\/\d{6,8}\b/gi,
    confidence: 0.95,
  },
  {
    category: 'financial',
    pattern: /\b(?:TENDER-ID|BID-NO|RFP-ID)[:\s]+[A-Za-z0-9\/\-_.]+\b/gi,
    confidence: 0.90,
  },
  // Indian Currency in Lakhs/Crores (Tender values)
  {
    category: 'financial',
    pattern: /(?:₹|Rs\.?|INR)\s*\d+(?:,\d+)*(?:\.\d+)?\s*(?:Cr(?:ore)?s?|Lakhs?|L)\b/gi,
    confidence: 0.88,
  },
];

// ─── Input-type based detection ───

const INPUT_TYPE_CATEGORY_MAP: Record<string, PIICategory> = {
  'email': 'email',
  'tel': 'phone',
  'password': 'password',
  'date': 'date_of_birth',
  'number': 'unknown_sensitive', // may be financial
};

const AUTOCOMPLETE_CATEGORY_MAP: Record<string, PIICategory> = {
  'name': 'name',
  'given-name': 'name',
  'family-name': 'name',
  'email': 'email',
  'tel': 'phone',
  'tel-national': 'phone',
  'street-address': 'address',
  'address-line1': 'address',
  'address-line2': 'address',
  'postal-code': 'address',
  'cc-number': 'financial',
  'cc-name': 'financial',
  'cc-exp': 'financial',
  'cc-csc': 'financial',
  'bday': 'date_of_birth',
  'username': 'authentication_secret',
  'new-password': 'password',
  'current-password': 'password',
};

const LABEL_CATEGORY_MAP: [RegExp, PIICategory][] = [
  [/\bname\b/i, 'name'],
  [/\bfirst\s*name\b/i, 'name'],
  [/\blast\s*name\b/i, 'name'],
  [/\be[\-\.]?mail\b/i, 'email'],
  [/\bphone\b/i, 'phone'],
  [/\bmobile\b/i, 'phone'],
  [/\baddress\b/i, 'address'],
  [/\bpassword\b/i, 'password'],
  [/\baadhaar\b/i, 'government_id'],
  [/\bpan\b/i, 'government_id'],
  [/\bssn\b/i, 'government_id'],
  [/\bdate\s*of\s*birth\b/i, 'date_of_birth'],
  [/\bdob\b/i, 'date_of_birth'],
  [/\bcredit\s*card\b/i, 'financial'],
  [/\bcard\s*number\b/i, 'financial'],
  [/\bcvv\b/i, 'financial'],
  [/\b(latitude|longitude|coords|coordinates|lat|lon|long|geospatial)\b/i, 'location'],
  [/\b(satellite|telemetry|apid|downlink|transponder|spacecraft|orbit)\b/i, 'authentication_secret'],
  [/\b(tender|bid\s*amount|gem\s*bid|procurement)\b/i, 'financial'],
  [/\b(isro\s*id|employee\s*id|pran)\b/i, 'government_id'],
];

// ─── Core Detection ───

export function detectPIIInText(
  text: string,
  field: string
): PIIMatch[] {
  if (!text || text.length === 0) return [];
  // Bound the work done per string; callers truncate to the same prefix
  if (text.length > MAX_SCAN_CHARS) text = text.slice(0, MAX_SCAN_CHARS);
  const matches: PIIMatch[] = [];

  for (const def of PII_PATTERNS) {
    // Reset regex state (global flag)
    def.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = def.pattern.exec(text)) !== null) {
      if (def.validate && !def.validate(m[0])) {
        // Retry just after this start so a valid value inside the span is still found
        def.pattern.lastIndex = m.index + 1;
        continue;
      }
      matches.push({
        category: def.category,
        value: m[0],
        field,
        start: m.index,
        end: m.index + m[0].length,
        confidence: def.confidence,
      });
    }
  }

  return matches;
}

export function detectPIIInElement(element: DOMElement): PIIMatch[] {
  const matches: PIIMatch[] = [];

  // Text content scan
  matches.push(...detectPIIInText(element.text, 'text'));

  // Aria label scan
  if (element.aria_label) {
    matches.push(...detectPIIInText(element.aria_label, 'aria_label'));
  }

  // Input type heuristic
  if (element.input_type && INPUT_TYPE_CATEGORY_MAP[element.input_type]) {
    matches.push({
      category: INPUT_TYPE_CATEGORY_MAP[element.input_type],
      value: '', // Not the actual value — we never expose values
      field: 'input_type',
      start: 0,
      end: 0,
      confidence: 0.90,
    });
  }

  // Autocomplete attribute heuristic
  const ac = element.attributes.autocomplete;
  if (ac && AUTOCOMPLETE_CATEGORY_MAP[ac]) {
    matches.push({
      category: AUTOCOMPLETE_CATEGORY_MAP[ac],
      value: '',
      field: 'autocomplete',
      start: 0,
      end: 0,
      confidence: 0.92,
    });
  }

  // Label / aria_label category inference
  const labelText = [element.aria_label, element.text].filter(Boolean).join(' ');
  for (const [pattern, category] of LABEL_CATEGORY_MAP) {
    if (pattern.test(labelText)) {
      matches.push({
        category,
        value: '',
        field: 'label_inference',
        start: 0,
        end: 0,
        confidence: 0.70,
      });
    }
  }

  return matches;
}

export function detectAllPII(elements: DOMElement[]): Map<string, PIIMatch[]> {
  const result = new Map<string, PIIMatch[]>();
  for (const el of elements) {
    const matches = detectPIIInElement(el);
    if (matches.length > 0) {
      result.set(el.id, matches);
    }
  }
  return result;
}
