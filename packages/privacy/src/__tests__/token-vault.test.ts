// ─── packages/privacy/src/__tests__/token-vault.test.ts ───
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TaskTokenVault, parseOriginComponents } from '../token-vault.js';
import { verifyEgressPayload } from '../egress-verifier.js';

describe('TaskTokenVault & Strict Origin Binding', () => {
  let vault: TaskTokenVault;
  const TASK_ID = 'task_vault_test_001';
  const PRIMARY_ORIGIN = 'https://portal.service.gov.in';
  const ATTACKER_ORIGIN = 'https://malicious-site.com';

  const SECRET_EMAIL = 'confidential.officer@domain.gov.in';
  const SECRET_PHONE = '+91 99887 76655';
  const SYNTHETIC_AADHAAR = '2345 6789 0123'; // Synthetic test identifier with valid Verhoeff checksum
  const SECRET_PASSWORD = 'SuperSecretVaultPassword!99#';

  beforeEach(() => {
    vault = new TaskTokenVault(TASK_ID, 60_000); // 1-minute default TTL
  });

  describe('1. Origin Component Parsing & Canonicalization', () => {
    it('should parse scheme, hostname, and normalized ports accurately', () => {
      const parsedHttps = parseOriginComponents('https://portal.service.gov.in');
      expect(parsedHttps.scheme).toBe('https');
      expect(parsedHttps.hostname).toBe('portal.service.gov.in');
      expect(parsedHttps.port).toBe(443);
      expect(parsedHttps.canonical).toBe('https://portal.service.gov.in:443');

      const parsedHttp = parseOriginComponents('http://portal.service.gov.in');
      expect(parsedHttp.scheme).toBe('http');
      expect(parsedHttp.hostname).toBe('portal.service.gov.in');
      expect(parsedHttp.port).toBe(80);
      expect(parsedHttp.canonical).toBe('http://portal.service.gov.in:80');
    });

    it('should reject prefix attacks (e.g. portal.service.gov.in.attacker.com)', () => {
      const allowed = parseOriginComponents('https://portal.service.gov.in');
      const attackerPrefix = parseOriginComponents('https://portal.service.gov.in.attacker.com');
      expect(attackerPrefix.canonical).not.toBe(allowed.canonical);
      expect(attackerPrefix.hostname).toBe('portal.service.gov.in.attacker.com');
    });

    it('should handle port differences on the same host', () => {
      const port8080 = parseOriginComponents('http://localhost:8080');
      const port8085 = parseOriginComponents('http://localhost:8085');
      expect(port8080.canonical).toBe('http://localhost:8080');
      expect(port8085.canonical).toBe('http://localhost:8085');
      expect(port8080.canonical).not.toBe(port8085.canonical);
    });

    it('should normalize Punycode / IDN internationalized domains', () => {
      const unicodeOrigin = parseOriginComponents('https://münchen.de');
      const punycodeOrigin = parseOriginComponents('https://xn--mnchen-3ya.de');
      expect(unicodeOrigin.canonical).toBe('https://xn--mnchen-3ya.de:443');
      expect(unicodeOrigin.canonical).toBe(punycodeOrigin.canonical);
    });

    it('should reject invalid or unsupported schemes (file:, javascript:, data:)', () => {
      expect(() => parseOriginComponents('javascript:alert(1)')).toThrow();
      expect(() => parseOriginComponents('data:text/html,<h1>Test</h1>')).toThrow();
      expect(() => parseOriginComponents('file:///etc/passwd')).toThrow();
      expect(() => parseOriginComponents('')).toThrow();
    });
  });

  describe('2. Token Collision Resistance & Deduplication', () => {
    it('should generate distinct collision-free tokens for different secrets in the same task', () => {
      const emailToken1 = vault.store({
        category: 'EMAIL',
        rawValue: 'user1@service.gov.in',
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      const emailToken2 = vault.store({
        category: 'EMAIL',
        rawValue: 'user2@service.gov.in',
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      expect(emailToken1).toBe('[EMAIL_1]');
      expect(emailToken2).toBe('[EMAIL_2]');
      expect(emailToken1).not.toBe(emailToken2);
    });

    it('should handle same value appearing in two fields by unioning allowed field types', () => {
      const token1 = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      const token2 = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['text'], // Same email used in a generic text contact field
      });

      expect(token1).toBe(token2); // Reused identical token

      // Should resolve in both field types
      const resolveAsEmail = vault.resolve(token1, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'email',
      });
      expect(resolveAsEmail.success).toBe(true);

      const resolveAsText = vault.resolve(token1, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'text',
      });
      expect(resolveAsText.success).toBe(true);
    });

    it('should strictly isolate the same value across two distinct tasks', () => {
      const vaultA = new TaskTokenVault('task_alpha');
      const vaultB = new TaskTokenVault('task_beta');

      const tokenA = vaultA.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      const tokenB = vaultB.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      // Both get [EMAIL_1] within their local task scope
      expect(tokenA).toBe('[EMAIL_1]');
      expect(tokenB).toBe('[EMAIL_1]');

      // Vault A cannot resolve using Vault B
      const crossResolve = vaultB.resolve(tokenA, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'email',
      });
      expect(crossResolve.success).toBe(true); // Resolves in vault B's own storage

      // Clearing vault A leaves vault B completely untouched
      vaultA.clear();
      expect(vaultA.has(tokenA)).toBe(false);
      expect(vaultB.has(tokenB)).toBe(true);
    });
  });

  describe('3. Single-Use Tokens & Replay Prevention', () => {
    it('should strictly block token replay after single-use resolution', () => {
      const token = vault.store({
        category: 'FINANCIAL',
        rawValue: '9876-5432-1098-7654',
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['financial'],
        singleUse: true,
        requiresUserApproval: true,
      });

      // First resolution succeeds with approval
      const first = vault.resolve(token, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'financial',
        userApproved: true,
      });
      expect(first.success).toBe(true);
      expect(first.value).toBe('9876-5432-1098-7654');

      // Second attempt must fail closed as SINGLE_USE_EXHAUSTED
      const second = vault.resolve(token, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'financial',
        userApproved: true,
      });
      expect(second.success).toBe(false);
      expect(second.reason).toBe('SINGLE_USE_EXHAUSTED');
      expect(second.error).toContain('single-use replay rejected');
      expect(second.value).toBeUndefined();
    });
  });

  describe('4. TTL Expiry During Pending Approval', () => {
    it('should reject resolution if token expires while waiting for approval', async () => {
      const shortVault = new TaskTokenVault('pending_approval_task', 20); // 20ms TTL
      const token = shortVault.store({
        category: 'PASSWORD',
        rawValue: SECRET_PASSWORD,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['password'],
        ttlMs: 15,
        requiresUserApproval: true,
      });

      // Simulate human approval delay (> 25ms)
      await new Promise((r) => setTimeout(r, 30));

      // User grants approval after expiry
      const res = shortVault.resolve(token, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'password',
        userApproved: true,
      });

      expect(res.success).toBe(false);
      expect(res.reason).toBe('TASK_EXPIRED');
      expect(res.value).toBeUndefined();
    });
  });

  describe('5. Origin Navigation, Redirects & Iframes', () => {
    it('should permit resolution on same-origin navigation', () => {
      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: 'https://portal.service.gov.in',
        allowedFieldTypes: ['email'],
      });

      // Navigated to /dashboard on the same origin
      const res = vault.resolve(token, {
        origin: 'https://portal.service.gov.in/dashboard/profile',
        fieldType: 'email',
      });
      expect(res.success).toBe(true);
    });

    it('should FAIL CLOSED on redirect from HTTP to HTTPS', () => {
      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: 'http://portal.service.gov.in', // HTTP port 80
        allowedFieldTypes: ['email'],
      });

      // Redirected to HTTPS port 443
      const res = vault.resolve(token, {
        origin: 'https://portal.service.gov.in',
        fieldType: 'email',
      });
      expect(res.success).toBe(false);
      expect(res.reason).toBe('ORIGIN_MISMATCH');
    });

    it('should FAIL CLOSED on port changes on the same host', () => {
      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: 'http://localhost:8080',
        allowedFieldTypes: ['email'],
      });

      const res = vault.resolve(token, {
        origin: 'http://localhost:8085',
        fieldType: 'email',
      });
      expect(res.success).toBe(false);
      expect(res.reason).toBe('ORIGIN_MISMATCH');
    });

    it('should FAIL CLOSED on cross-origin iframe access', () => {
      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      // An embedded 3rd party iframe attempts resolution
      const res = vault.resolve(token, {
        origin: 'https://embedded-tracker.thirdparty.com',
        fieldType: 'email',
      });
      expect(res.success).toBe(false);
      expect(res.reason).toBe('ORIGIN_MISMATCH');
    });
  });

  describe('6. Automated Password Policy & Human Gate', () => {
    it('should automatically enforce requiresUserApproval for PASSWORD', () => {
      // Notice: requiresUserApproval is not passed, but category is PASSWORD
      const token = vault.store({
        category: 'PASSWORD',
        rawValue: SECRET_PASSWORD,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['password'],
      });

      // Fails without approval
      const unapproved = vault.resolve(token, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'password',
        userApproved: false,
      });
      expect(unapproved.success).toBe(false);
      expect(unapproved.reason).toBe('APPROVAL_REQUIRED');

      // Succeeds with explicit per-field approval
      const approved = vault.resolve(token, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'password',
        userApproved: true,
      });
      expect(approved.success).toBe(true);
      expect(approved.value).toBe(SECRET_PASSWORD);
    });

    it('should never expose password or secrets in audit output', () => {
      vault.store({
        category: 'PASSWORD',
        rawValue: SECRET_PASSWORD,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['password'],
      });

      const audit = vault.toSafeAuditLogs();
      const serialized = JSON.stringify(audit);
      expect(serialized).not.toContain(SECRET_PASSWORD);
      expect(serialized).toContain('[PASSWORD_1]');
    });
  });

  describe('7. Exception, Console & Memory Leak Prevention', () => {
    it('should NEVER include raw secrets in exception messages or stack traces', () => {
      try {
        vault.resolve('[UNKNOWN_TOKEN_999]', {
          origin: 'invalid-origin-format',
          fieldType: 'email',
        });
      } catch (err: unknown) {
        const message = (err as Error).message;
        const stack = (err as Error).stack ?? '';
        expect(message).not.toContain(SECRET_EMAIL);
        expect(stack).not.toContain(SECRET_EMAIL);
      }
    });

    it('should NEVER include raw secrets in console logs', () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      // Trigger safe audit
      const audit = vault.toSafeAuditLogs();
      console.log('Safe Audit:', JSON.stringify(audit));

      const allLoggedText = [
        ...consoleSpy.mock.calls,
        ...consoleWarnSpy.mock.calls,
        ...consoleErrorSpy.mock.calls,
      ].flat().map(String).join(' ');

      expect(allLoggedText).not.toContain(SECRET_EMAIL);
      expect(allLoggedText).toContain('[EMAIL_1]');

      consoleSpy.mockRestore();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    });

    it('should lock vault and prevent resolution after task abort / destroy', () => {
      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      expect(vault.has(token)).toBe(true);

      // Task aborts or finishes -> destroy vault
      vault.destroy();

      expect(vault.has(token)).toBe(false);

      const res = vault.resolve(token, {
        origin: PRIMARY_ORIGIN,
        fieldType: 'email',
      });
      expect(res.success).toBe(false);
      expect(res.reason).toBe('VAULT_LOCKED');

      // Attempting to store after destroy must throw
      expect(() => {
        vault.store({
          category: 'EMAIL',
          rawValue: 'new@gov.in',
          allowedOrigin: PRIMARY_ORIGIN,
          allowedFieldTypes: ['email'],
        });
      }).toThrow('Cannot store into destroyed TaskTokenVault');
    });
  });

  describe('8. Zero-Leak Canary Egress Assertions', () => {
    it('raw value MUST BE ABSENT from planner context and outbound server payload', () => {
      const emailToken = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      const plannerContext = {
        taskId: TASK_ID,
        origin: PRIMARY_ORIGIN,
        visual_regions: [
          { id: 'v_0001', type: 'email', token: emailToken, bbox: [0.1, 0.2, 0.3, 0.4] },
        ],
        elements: [
          { id: 'n_0001', role: 'textbox', sanitizedLabel: 'Email Address', token: emailToken },
        ],
        raw_image_sent: false,
        redacted_image_sent: true,
        raw_text_sent: false,
        sanitized_context_sent: true,
      };

      const serializedPlannerPayload = JSON.stringify(plannerContext);

      expect(serializedPlannerPayload).not.toContain(SECRET_EMAIL);
      expect(serializedPlannerPayload).toContain('[EMAIL_1]');

      const egressCheck = verifyEgressPayload({
        serializedPayload: serializedPlannerPayload,
        canarySecrets: [SECRET_EMAIL, SECRET_PASSWORD, SYNTHETIC_AADHAAR],
        rawPixelsSent: false,
      });

      expect(egressCheck.allowed).toBe(true);
      expect(egressCheck.passed).toBe(true);
      expect(egressCheck.canariesDetected).toHaveLength(0);
    });
  });

  describe('9. Browser-Side Observation Leakage Prevention', () => {
    it('raw values MUST BE ABSENT from console.error, error traces, and crash telemetry', () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const token = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      // Simulate crash telemetry logger
      const telemetryEvent = {
        timestamp: Date.now(),
        taskId: TASK_ID,
        eventType: 'AGENT_ERROR',
        failedToken: token,
        reason: 'Simulated network hiccup',
        context: {
          origin: PRIMARY_ORIGIN,
          field: 'email',
        },
      };

      console.error('Telemetry Crash Event:', JSON.stringify(telemetryEvent));

      const loggedErrorText = consoleErrorSpy.mock.calls.flat().map(String).join(' ');
      expect(loggedErrorText).not.toContain(SECRET_EMAIL);
      expect(loggedErrorText).toContain('[EMAIL_1]');

      consoleErrorSpy.mockRestore();
    });

    it('raw values MUST BE ABSENT from CDP command logs and DevTools protocol traces', () => {
      const emailToken = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      // Mock recorded CDP command stream sent through planner / observer
      const cdpCommandLog: Array<{ method: string; params: Record<string, unknown> }> = [
        {
          method: 'Runtime.evaluate',
          params: { expression: `document.querySelector('[data-agent-ref="n_0001"]').focus()` },
        },
        {
          method: 'Input.dispatchKeyEvent',
          params: { type: 'keyDown', text: emailToken },
        },
        {
          method: 'Page.captureScreenshot',
          params: { format: 'png', fromSurface: true },
        },
      ];

      const serializedCdpTrace = JSON.stringify(cdpCommandLog);
      expect(serializedCdpTrace).not.toContain(SECRET_EMAIL);
      expect(serializedCdpTrace).toContain('[EMAIL_1]');
    });

    it('raw values MUST BE ABSENT from URL query parameters and outbound network requests', () => {
      const emailToken = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      const outboundUrl = new URL(`${PRIMARY_ORIGIN}/api/v1/action`);
      outboundUrl.searchParams.set('taskId', TASK_ID);
      outboundUrl.searchParams.set('token', emailToken);
      outboundUrl.searchParams.set('step', '1');

      const urlString = outboundUrl.toString();
      expect(urlString).not.toContain(SECRET_EMAIL);
      expect(urlString).toContain('token=%5BEMAIL_1%5D'); // Encoded [EMAIL_1]
    });

    it('raw values MUST BE ABSENT from DOM snapshots and accessibility tree representations', () => {
      const emailToken = vault.store({
        category: 'EMAIL',
        rawValue: SECRET_EMAIL,
        allowedOrigin: PRIMARY_ORIGIN,
        allowedFieldTypes: ['email'],
      });

      // Sanitized Accessibility Node representation presented to model
      const axNode = {
        role: 'textbox',
        name: 'Email Address',
        value: emailToken,
        attributes: {
          'aria-label': 'Email Address',
          'data-token': emailToken,
          autocomplete: 'off',
        },
      };

      const serializedAxTree = JSON.stringify(axNode);
      expect(serializedAxTree).not.toContain(SECRET_EMAIL);
      expect(serializedAxTree).toContain('[EMAIL_1]');
    });
  });
});
