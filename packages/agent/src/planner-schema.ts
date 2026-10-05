// ─── packages/agent/src/planner-schema.ts ───
// Strict Action Proposal Schema and Validator for SIH 26171 Agent Planner.
//
// REJECTS:
// 1. Arbitrary JavaScript, CSS selectors, or XPath injections.
// 2. Raw coordinate-only clicks without verified element references.
// 3. Raw text or secret values (only approved tokens like [EMAIL_1] permitted).
// 4. Stale or unknown target references (not present in current scan registry).
// 5. Unknown or unmapped tokens.
// 6. Invalid confidence values outside [0, 1].

export type ActionProposal =
  | {
      action: 'click';
      target: string;
      confidence: number;
      reason: string;
    }
  | {
      action: 'fill_token';
      target: string;
      token: string;
      confidence: number;
      reason: string;
    }
  | {
      action: 'scroll';
      direction: 'up' | 'down';
      amount: number;
      confidence: number;
      reason: string;
    }
  | {
      action: 'focus';
      target: string;
      confidence: number;
      reason: string;
    }
  | {
      action: 'observe';
      confidence: number;
      reason: string;
    };

export interface PlannerValidationContext {
  validReferences?: Set<string> | string[];
  validTokens?: Set<string> | string[];
  allowedOrigin?: string;
}

export interface PlannerValidationResult {
  valid: boolean;
  proposal?: ActionProposal;
  error?: string;
  violations: string[];
}

const EPHEMERAL_REF_REGEX = /^n_[0-9]{4}$/;
const TOKEN_PATTERN_REGEX = /^\[(EMAIL|PHONE|AADHAAR|PAN|PASSWORD|FINANCIAL|GOVERNMENT_ID|NAME|GENERIC_PII|FACE)_[0-9]+\]$/;
const FORBIDDEN_JS_PATTERNS = [
  /javascript:/i,
  /eval\s*\(/i,
  /new\s+Function/i,
  /<script/i,
  /document\./i,
  /window\./i,
  /localStorage/i,
  /sessionStorage/i,
  /document\.cookie/i,
  /innerHTML/i,
  /onclick/i,
];

const CSS_SELECTOR_PATTERNS = [
  /^[#\.][a-z0-9_-]+/i,
  /[>+~]/,
  /\[[a-z0-9_-]+=[^\]]+\]/i,
  /^\/\//, // XPath
  /div|button|input|span|a|form/i,
];

/**
 * Validates that an unparsed or raw action proposal complies strictly with the planner contract.
 */
export function validateActionProposal(
  raw: unknown,
  context: PlannerValidationContext = {},
): PlannerValidationResult {
  const violations: string[] = [];

  if (!raw || typeof raw !== 'object') {
    return {
      valid: false,
      error: 'Proposal must be a non-null object',
      violations: ['NOT_AN_OBJECT'],
    };
  }

  const obj = raw as Record<string, unknown>;
  const action = obj.action;

  // 1. Validate action type
  if (typeof action !== 'string' || !['click', 'fill_token', 'scroll', 'focus', 'observe'].includes(action)) {
    violations.push(`UNSUPPORTED_ACTION: "${String(action)}" is not a valid action type`);
  }

  // 2. Validate confidence
  const confidence = obj.confidence;
  if (typeof confidence !== 'number' || Number.isNaN(confidence) || confidence < 0 || confidence > 1) {
    violations.push(`INVALID_CONFIDENCE: Confidence must be a finite number between 0 and 1 (got: ${String(confidence)})`);
  }

  // 3. Validate reason
  const reason = obj.reason;
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    violations.push('MISSING_REASON: Proposal must include a non-empty descriptive reason');
  }

  // Check for forbidden JS strings across all text properties
  const serialized = JSON.stringify(raw);
  for (const pat of FORBIDDEN_JS_PATTERNS) {
    if (pat.test(serialized)) {
      violations.push(`SECURITY_VIOLATION: Code injection pattern detected: ${pat.source}`);
    }
  }

  // Convert context sets for fast lookup
  const refSet = context.validReferences
    ? context.validReferences instanceof Set
      ? context.validReferences
      : new Set(context.validReferences)
    : undefined;

  const tokenSet = context.validTokens
    ? context.validTokens instanceof Set
      ? context.validTokens
      : new Set(context.validTokens)
    : undefined;

  // 4. Action-specific validation
  if (action === 'click' || action === 'focus') {
    const target = obj.target;
    if (typeof target !== 'string') {
      violations.push(`MISSING_TARGET: "${action}" action requires a string target reference`);
    } else {
      // Must be ephemeral reference, NOT a CSS selector or XPath
      if (!EPHEMERAL_REF_REGEX.test(target)) {
        violations.push(`INVALID_TARGET_FORMAT: Target "${target}" is not a valid ephemeral reference (expected format: n_0001)`);
      }
      if (CSS_SELECTOR_PATTERNS.some(p => p.test(target))) {
        violations.push(`CSS_SELECTOR_REJECTED: Model attempted to supply CSS selector or tag name "${target}"`);
      }
      if (refSet && !refSet.has(target)) {
        violations.push(`UNKNOWN_TARGET_REF: Target reference "${target}" does not exist in current perception registry`);
      }
    }
  } else if (action === 'fill_token') {
    const target = obj.target;
    const token = obj.token;

    if (typeof target !== 'string') {
      violations.push('MISSING_TARGET: "fill_token" action requires a string target reference');
    } else {
      if (!EPHEMERAL_REF_REGEX.test(target)) {
        violations.push(`INVALID_TARGET_FORMAT: Target "${target}" is not a valid ephemeral reference (expected format: n_0001)`);
      }
      if (refSet && !refSet.has(target)) {
        violations.push(`UNKNOWN_TARGET_REF: Target reference "${target}" does not exist in current perception registry`);
      }
    }

    if (typeof token !== 'string') {
      violations.push('MISSING_TOKEN: "fill_token" requires a string token');
    } else {
      if (!TOKEN_PATTERN_REGEX.test(token)) {
        violations.push(`INVALID_TOKEN_FORMAT: Token "${token}" does not match token format (e.g. [EMAIL_1])`);
      }
      // Check for raw secret leaks disguised as token
      if (/@|\+91|[0-9]{12}|[A-Z]{5}[0-9]{4}[A-Z]/.test(token)) {
        violations.push('RAW_SECRET_LEAK_IN_TOKEN: Token contains raw PII string pattern instead of opaque token identifier');
      }
      if (tokenSet && !tokenSet.has(token)) {
        violations.push(`UNKNOWN_TOKEN: Token "${token}" is not registered in the active task token vault`);
      }
    }
  } else if (action === 'scroll') {
    const dir = obj.direction;
    const amt = obj.amount;

    if (dir !== 'up' && dir !== 'down') {
      violations.push(`INVALID_SCROLL_DIRECTION: Scroll direction must be "up" or "down" (got: ${String(dir)})`);
    }
    if (typeof amt !== 'number' || !Number.isInteger(amt) || amt <= 0 || amt > 2000) {
      violations.push(`INVALID_SCROLL_AMOUNT: Scroll amount must be an integer between 1 and 2000 px (got: ${String(amt)})`);
    }
  }

  if (violations.length > 0) {
    return {
      valid: false,
      error: violations.join('; '),
      violations,
    };
  }

  return {
    valid: true,
    proposal: raw as ActionProposal,
    violations: [],
  };
}
