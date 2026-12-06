// ─── packages/privacy/src/residual-scan.ts ───
// Last check before dispatch. It deliberately does NOT reuse the detector's
// patterns: these are looser, so a value the detector misses can still block
// the request. Every pattern is length-bounded so scanning stays linear.
// Findings never include the value itself.

import type { AgentRequest } from '@sih26171/protocol';
import { luhnCheck } from './pii-detector.js';

type Residual = { name: string; pattern: RegExp; validate?: (m: string) => boolean };

const RESIDUAL_PATTERNS: Residual[] = [
  { name: 'email', pattern: /[^\s@\[\]\/]{1,64}(?:@|%40)[^\s@\[\]\/]{1,255}\.\p{L}{2,63}/giu },
  { name: 'email', pattern: /[^\s@\[\]\/]{1,64}@\[[0-9A-Fa-f:.]{3,45}\]/g },
  { name: 'pan', pattern: /(?<![A-Za-z])[A-Z]{5}\d{4}[A-Z](?![A-Za-z])/g },
  { name: 'card', pattern: /(?<![A-Za-z0-9])\d(?:[\s.\-_\/]?\d){12,18}(?![A-Za-z0-9])/g, validate: luhnCheck },
  { name: 'phone', pattern: /(?<![A-Za-z0-9])(?:\+?91[\s.\-]?)?[6-9]\d{4}[\s.\-\/]?\d{5}(?![A-Za-z0-9])/g },
  { name: 'secret', pattern: /(?:sk|pk|rk)[-_](?:live|test|proj|ant)[-_][A-Za-z0-9_\-]{12,256}|gh[pousr]_[A-Za-z0-9]{20,256}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_\-]{5,256}\.eyJ[A-Za-z0-9_\-]{5,256}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer[ \t]*:?[ \t]+[A-Za-z0-9._~+\/=\-]{16,256}/g },
  { name: 'credential', pattern: /\b(?:password|passwd|pwd|secret|api[_\- ]?key|apikey|authorization)\b[ \t]*[=:][ \t]*['"]?[^\s'",;\[]{6,80}/gi },
  { name: 'url_credential', pattern: /\b[a-z][a-z0-9+.\-]{1,15}:\/\/[^\s\/:@]{1,64}(?::[^\s\/@]{1,64})?@/gi },
];

/** Strings longer than this are not scanned; they block the request instead. */
const MAX_RESIDUAL_CHARS = 50_000;

function matchesResidual({ pattern, validate }: Residual, text: string): boolean {
  pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (!validate || validate(m[0])) return true;
    pattern.lastIndex = m.index + 1; // a valid value can start inside a failed span
  }
  return false;
}

/**
 * Scans every page- or user-authored string in the outgoing request.
 * Returns one `field:kind` label per finding.
 */
export function scanResidualPII(payload: AgentRequest): string[] {
  const findings = new Set<string>();

  const visit = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      if (node.length > MAX_RESIDUAL_CHARS) { findings.add(`${path}:oversized`); return; }
      for (const r of RESIDUAL_PATTERNS) {
        if (matchesResidual(r, node)) findings.add(`${path}:${r.name}`);
      }
    } else if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) visit(child, `${path}.${key}`);
    }
  };

  // Every top-level field of the request, not a hand-picked subset
  for (const [key, value] of Object.entries(payload)) visit(value, key);
  return [...findings];
}
