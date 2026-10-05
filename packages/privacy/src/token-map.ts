// ─── packages/privacy/src/token-map.ts ───
// Per-task tokenization subsystem for PrivacySight Agent.
//
// Generates tokens like [EMAIL_1], [PHONE_1], [AADHAAR_1], [PAN_1], [FACE_1].
// Guarantees:
// 1. Same raw value within a task gets the exact same token.
// 2. Raw values are NEVER sent to planner or serialized to audit logs.
// 3. Tokens are scoped to a task and wiped when task ends.
// 4. Token vault integration status is explicitly reported.

export type TokenCategory =
  | 'EMAIL'
  | 'PHONE'
  | 'AADHAAR'
  | 'PAN'
  | 'FACE'
  | 'GOVERNMENT_ID'
  | 'FINANCIAL'
  | 'NAME'
  | 'PASSWORD'
  | 'LOCATION'
  | 'AUTH_SECRET'
  | 'GENERIC_PII';

export interface TokenEntry {
  token: string;
  category: TokenCategory;
  createdAt: number;
}

export class TaskTokenManager {
  public readonly taskId: string;
  /** Explicit indicator: Hardware/Enclave Token Vault is pending integration */
  public readonly isSecureVaultPending: boolean = true;

  private valueToToken = new Map<string, string>();
  private tokenToValue = new Map<string, string>();
  private categoryCounters = new Map<string, number>();

  constructor(taskId: string) {
    this.taskId = taskId;
  }

  /**
   * Returns or creates a deterministic token for the given raw value within this task.
   */
  getOrCreateToken(category: TokenCategory, rawValue: string): string {
    const canonicalKey = `${category}::${rawValue.trim().toLowerCase()}`;
    const existing = this.valueToToken.get(canonicalKey);
    if (existing) {
      return existing;
    }

    const currentCount = (this.categoryCounters.get(category) ?? 0) + 1;
    this.categoryCounters.set(category, currentCount);

    const token = `[${category}_${currentCount}]`;
    this.valueToToken.set(canonicalKey, token);
    this.tokenToValue.set(token, rawValue);

    return token;
  }

  /**
   * Creates a token for a detected visual region (e.g. FACE_1) without a text value.
   */
  createVisualToken(category: TokenCategory, regionKey: string): string {
    return this.getOrCreateToken(category, regionKey);
  }

  /**
   * Resolves a token to raw value (authorized execution only; never exposed to planner).
   */
  resolveToken(token: string): string | undefined {
    return this.tokenToValue.get(token);
  }

  /**
   * Checks if a token exists in this task.
   */
  hasToken(token: string): boolean {
    return this.tokenToValue.has(token);
  }

  /**
   * Returns safe audit log metadata (contains zero raw secrets).
   */
  toSafeAuditMetadata(): Array<{ token: string; category: string }> {
    const list: Array<{ token: string; category: string }> = [];
    for (const [key, token] of this.valueToToken.entries()) {
      const category = key.split('::')[0];
      list.push({ token, category });
    }
    return list;
  }

  /**
   * Clears all token mappings when the task terminates.
   */
  clear(): void {
    this.valueToToken.clear();
    this.tokenToValue.clear();
    this.categoryCounters.clear();
  }
}
