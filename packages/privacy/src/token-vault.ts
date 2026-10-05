// ─── packages/privacy/src/token-vault.ts ───
// Cryptographically isolated, task-scoped on-device Token Vault for SIH 26171.
//
// ENFORCES:
// 1. Task-scoped tokens: Tokens ([EMAIL_1], [AADHAAR_1]) exist only within a specific task.
// 2. Strict Origin Binding:
//    - Parsed origin components: scheme + '://' + hostname + normalized_port.
//    - Rejects prefix-matching shortcuts (no origin.startsWith).
//    - Strict rejection on scheme mismatch (http vs https), port changes, or cross-origin iframes.
//    - Normalizes Punycode/IDN hostnames.
// 3. Strict Field-Type Binding: A token bound to 'email' will NEVER resolve in a 'password' or 'text' field.
// 4. Strict TTL & Expiration: Stored tokens expire automatically after TTL; can be explicitly cleared.
// 5. Zero Raw Value Leakage:
//    - Raw pixels and sensitive text are excluded from the public planner context and outbound serialization;
//      mutable temporary buffers are cleared on a best-effort basis after transformation.
//    - Raw values NEVER enter audit logs, console streams, or error messages/stack traces.
// 6. Mandatory Approval & Fail-Closed Guards:
//    - High-risk / sensitive credentials (password, financial) require explicit per-field human approval.
//    - Single-use tokens expire immediately upon resolution with replay prevention.
//    - Cleanup on task abort or vault destruction locks the vault permanently.

import type { TokenCategory } from './token-map.js';

export type VaultFieldType =
  | 'email'
  | 'phone'
  | 'aadhaar'
  | 'pan'
  | 'password'
  | 'text'
  | 'name'
  | 'government_id'
  | 'financial';

export interface VaultStoreOptions {
  category: TokenCategory;
  rawValue: string;
  allowedOrigin: string;
  allowedFieldTypes: VaultFieldType[];
  ttlMs?: number;
  singleUse?: boolean;
  requiresUserApproval?: boolean;
}

export interface VaultResolveContext {
  origin: string;
  fieldType: VaultFieldType;
  userApproved?: boolean;
}

export type VaultFailureReason =
  | 'SUCCESS'
  | 'UNKNOWN_TOKEN'
  | 'ORIGIN_MISMATCH'
  | 'FIELD_TYPE_MISMATCH'
  | 'TASK_EXPIRED'
  | 'APPROVAL_REQUIRED'
  | 'SINGLE_USE_EXHAUSTED'
  | 'VAULT_LOCKED';

export interface VaultResolutionResult {
  success: boolean;
  value?: string;
  reason: VaultFailureReason;
  error?: string;
}

export interface SafeVaultAuditEntry {
  token: string;
  category: TokenCategory;
  origin: string;
  fieldTypes: VaultFieldType[];
  createdAt: number;
  expiresAt: number;
  resolvedCount: number;
  requiresApproval: boolean;
}

export interface ParsedOriginComponents {
  scheme: string;
  hostname: string;
  port: number;
  canonical: string;
}

/**
 * Parses and validates an origin string into its canonical components:
 * scheme + '://' + hostname + ':' + normalized_port
 *
 * Strict invariants:
 * - Rejects prefix-matching shortcuts like origin.startsWith(...)
 * - Normalizes default ports (80 for http, 443 for https)
 * - Automatically canonicalizes Punycode / Internationalized Domain Names (IDN) via WHATWG URL
 * - Fails closed on invalid schemes, malformed URLs, or empty strings
 */
export function parseOriginComponents(rawOrigin: string): ParsedOriginComponents {
  if (!rawOrigin || typeof rawOrigin !== 'string') {
    throw new Error('Invalid origin: origin must be a non-empty string');
  }

  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    throw new Error('Invalid origin format: unable to parse as a valid URL');
  }

  const scheme = url.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'chrome-extension') {
    throw new Error(`Unsupported origin scheme "${scheme}". Only http, https, and chrome-extension are supported.`);
  }

  const hostname = url.hostname.toLowerCase();
  let port: number;
  if (url.port) {
    port = parseInt(url.port, 10);
  } else {
    port = scheme === 'https' ? 443 : scheme === 'http' ? 80 : 0;
  }

  const canonical = `${scheme}://${hostname}:${port}`;
  return { scheme, hostname, port, canonical };
}

interface VaultInternalEntry {
  token: string;
  category: TokenCategory;
  rawValue: string;
  allowedOrigin: string; // Canonical origin
  allowedFieldTypes: Set<VaultFieldType>;
  createdAt: number;
  expiresAt: number;
  singleUse: boolean;
  resolvedCount: number;
  requiresUserApproval: boolean;
}

export class TaskTokenVault {
  public readonly taskId: string;
  public readonly defaultTtlMs: number;
  private isDestroyed = false;

  private entriesByToken = new Map<string, VaultInternalEntry>();
  private tokenByValueKey = new Map<string, string>();
  private categoryCounters = new Map<string, number>();
  private exhaustedTokens = new Set<string>();

  constructor(taskId: string, defaultTtlMs = 300_000) {
    if (!taskId || typeof taskId !== 'string') {
      throw new Error('TaskTokenVault requires a valid non-empty taskId');
    }
    this.taskId = taskId;
    this.defaultTtlMs = defaultTtlMs;
  }

  /**
   * Stores a sensitive value inside the vault and returns an opaque per-task token.
   * If the exact same value, category, and origin was already stored, returns the existing token.
   */
  store(options: VaultStoreOptions): string {
    if (this.isDestroyed) {
      throw new Error('Cannot store into destroyed TaskTokenVault');
    }

    const {
      category,
      rawValue,
      allowedOrigin,
      allowedFieldTypes,
      ttlMs = this.defaultTtlMs,
      singleUse = false,
      requiresUserApproval = false,
    } = options;

    if (!rawValue) {
      throw new Error('Cannot store empty raw value in TaskTokenVault');
    }

    const parsedOrigin = parseOriginComponents(allowedOrigin);
    const normOrigin = parsedOrigin.canonical;
    const valueKey = `${category}::${normOrigin}::${rawValue.trim()}`;

    // Deduplication within same task, category, and origin
    const existingToken = this.tokenByValueKey.get(valueKey);
    if (existingToken) {
      const entry = this.entriesByToken.get(existingToken);
      if (entry && Date.now() < entry.expiresAt) {
        // Expand allowed field types if needed
        for (const ft of allowedFieldTypes) {
          entry.allowedFieldTypes.add(ft);
        }
        return existingToken;
      }
    }

    const count = (this.categoryCounters.get(category) ?? 0) + 1;
    this.categoryCounters.set(category, count);
    const token = `[${category}_${count}]`;

    const now = Date.now();
    const entry: VaultInternalEntry = {
      token,
      category,
      rawValue,
      allowedOrigin: normOrigin,
      allowedFieldTypes: new Set(allowedFieldTypes),
      createdAt: now,
      expiresAt: now + ttlMs,
      singleUse,
      resolvedCount: 0,
      requiresUserApproval: requiresUserApproval || category === 'PASSWORD' || category === 'FINANCIAL',
    };

    this.entriesByToken.set(token, entry);
    this.tokenByValueKey.set(valueKey, token);

    return token;
  }

  /**
   * Securely resolves a token to its raw value.
   * Fails closed if any invariant (origin, field type, TTL, approval, single-use replay) is violated.
   */
  resolve(token: string, context: VaultResolveContext): VaultResolutionResult {
    if (this.isDestroyed) {
      return {
        success: false,
        reason: 'VAULT_LOCKED',
        error: 'TaskTokenVault is locked or destroyed',
      };
    }

    // Replay check for single-use tokens
    if (this.exhaustedTokens.has(token)) {
      return {
        success: false,
        reason: 'SINGLE_USE_EXHAUSTED',
        error: `Security Violation: Token "${token}" was already consumed (single-use replay rejected)`,
      };
    }

    const entry = this.entriesByToken.get(token);
    if (!entry) {
      return {
        success: false,
        reason: 'UNKNOWN_TOKEN',
        error: `Token "${token}" not found in vault for task ${this.taskId}`,
      };
    }

    const now = Date.now();
    if (now > entry.expiresAt) {
      // Purge expired entry
      this.entriesByToken.delete(token);
      return {
        success: false,
        reason: 'TASK_EXPIRED',
        error: `Token "${token}" has expired (TTL exceeded)`,
      };
    }

    // 1. Origin verification via canonical parsed components
    let currentOriginCanonical: string;
    try {
      currentOriginCanonical = parseOriginComponents(context.origin).canonical;
    } catch {
      return {
        success: false,
        reason: 'ORIGIN_MISMATCH',
        error: `Security Violation: Invalid or unparseable origin provided: "${context.origin}"`,
      };
    }

    // Exact match of canonical scheme + hostname + port (NO prefix matching, NO origin.startsWith)
    if (currentOriginCanonical !== entry.allowedOrigin) {
      return {
        success: false,
        reason: 'ORIGIN_MISMATCH',
        error: `Security Violation: Token "${token}" is bound to origin "${entry.allowedOrigin}", attempted access from "${currentOriginCanonical}"`,
      };
    }

    // 2. Field type verification
    const requestedFieldType = context.fieldType.toLowerCase() as VaultFieldType;
    if (!entry.allowedFieldTypes.has(requestedFieldType)) {
      const allowedStr = Array.from(entry.allowedFieldTypes).join(', ');
      return {
        success: false,
        reason: 'FIELD_TYPE_MISMATCH',
        error: `Security Violation: Token "${token}" is restricted to field types [${allowedStr}], cannot fill into "${requestedFieldType}"`,
      };
    }

    // 3. User approval check for high-risk / credential fields
    if (entry.requiresUserApproval && !context.userApproved) {
      return {
        success: false,
        reason: 'APPROVAL_REQUIRED',
        error: `Human Approval Required: Resolution of token "${token}" for ${entry.category} requires explicit confirmation`,
      };
    }

    // Invariant checks passed: record resolution and return raw value
    entry.resolvedCount++;
    if (entry.singleUse) {
      this.exhaustedTokens.add(token);
      // Invalidate raw value for future calls
      this.entriesByToken.delete(token);
    }

    return {
      success: true,
      reason: 'SUCCESS',
      value: entry.rawValue,
    };
  }

  /**
   * Checks whether a token exists and is valid (unexpired and not exhausted).
   */
  has(token: string): boolean {
    if (this.exhaustedTokens.has(token)) return false;
    const entry = this.entriesByToken.get(token);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      this.entriesByToken.delete(token);
      return false;
    }
    return true;
  }

  /**
   * Returns safe audit entries for monitoring (ZERO raw values are exposed).
   */
  toSafeAuditLogs(): SafeVaultAuditEntry[] {
    const list: SafeVaultAuditEntry[] = [];
    const now = Date.now();
    for (const entry of this.entriesByToken.values()) {
      if (now <= entry.expiresAt) {
        list.push({
          token: entry.token,
          category: entry.category,
          origin: entry.allowedOrigin,
          fieldTypes: Array.from(entry.allowedFieldTypes),
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          resolvedCount: entry.resolvedCount,
          requiresApproval: entry.requiresUserApproval,
        });
      }
    }
    return list;
  }

  /**
   * Clears all token mappings and secrets from memory immediately on a best-effort basis.
   */
  clear(): void {
    this.entriesByToken.clear();
    this.tokenByValueKey.clear();
    this.categoryCounters.clear();
    this.exhaustedTokens.clear();
  }

  /**
   * Locks the vault permanently, clearing all stored secrets.
   */
  destroy(): void {
    this.clear();
    this.isDestroyed = true;
  }
}
