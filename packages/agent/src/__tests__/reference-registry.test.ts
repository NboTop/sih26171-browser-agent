// ─── packages/agent/src/__tests__/reference-registry.test.ts ───
import { describe, it, expect, beforeEach } from 'vitest';
import {
  ReferenceRegistry,
  classifySensitivity,
  classifyElementRisk,
  sanitizeAccessibleName,
  normalizeBoundingBox,
  computeElementFingerprint,
  type RawElementInput,
} from '../reference-registry.js';

describe('ReferenceRegistry — Milestone A', () => {
  let registry: ReferenceRegistry;

  beforeEach(() => {
    registry = new ReferenceRegistry({
      defaultTtlMs: 5000,
      viewport: { width: 1000, height: 1000 },
    });
    registry.startScan();
  });

  describe('1. Reference Generation (n_0001 format)', () => {
    it('should generate monotonic references starting with n_0001', () => {
      const input1: RawElementInput = {
        tag: 'button',
        role: 'button',
        text: 'Download Report',
        bbox: { x: 100, y: 100, width: 200, height: 50 },
      };
      const input2: RawElementInput = {
        tag: 'a',
        role: 'link',
        text: 'Privacy Policy',
        bbox: { x: 100, y: 200, width: 150, height: 30 },
      };

      const id1 = registry.register(input1);
      const id2 = registry.register(input2);

      expect(id1).toBe('n_0001');
      expect(id2).toBe('n_0002');
      expect(registry.size).toBe(2);
    });

    it('should include role, sanitized name, normalized bbox, state, sensitivity, and risk', () => {
      const input: RawElementInput = {
        tag: 'button',
        role: 'button',
        ariaLabel: 'Download Report',
        disabled: false,
        expanded: true,
        bbox: { x: 250, y: 500, width: 200, height: 50 },
        viewport: { width: 1000, height: 1000 },
      };

      const id = registry.register(input);
      expect(id).toBe('n_0001');

      const descriptors = registry.getSanitizedDescriptors();
      expect(descriptors).toHaveLength(1);
      expect(descriptors[0]).toEqual({
        id: 'n_0001',
        role: 'button',
        name: 'Download Report',
        bbox: { x: 0.25, y: 0.5, width: 0.2, height: 0.05 },
        state: { disabled: false, expanded: true },
        sensitivity: 'NONE',
        risk: 'HIGH', // "Download" triggers HIGH risk
      });
    });
  });

  describe('2. Strict Omission of Raw Input Values', () => {
    it('should NEVER include raw input values in the public descriptor', () => {
      const input: RawElementInput = {
        tag: 'input',
        role: 'textbox',
        inputType: 'text',
        placeholder: 'Enter username',
        value: 'alice_super_secret_username_12345', // MUST NEVER LEAK
        bbox: { x: 50, y: 50, width: 200, height: 40 },
      };

      const id = registry.register(input);
      expect(id).toBe('n_0001');

      const descriptors = registry.getSanitizedDescriptors();
      const serialized = JSON.stringify(descriptors);

      // Verify raw value does not appear in descriptor or serialized output
      expect(descriptors[0].name).toBe('Enter username');
      expect(serialized).not.toContain('alice_super_secret_username_12345');
      expect((descriptors[0] as any).value).toBeUndefined();
    });

    it('should sanitize PII in accessible names if present in raw labels', () => {
      const input: RawElementInput = {
        tag: 'span',
        role: 'text',
        text: 'User email is sensitive.user@example.test and phone is +91 99999 88888',
        bbox: { x: 10, y: 10, width: 300, height: 40 },
      };

      const id = registry.register(input);
      const res = registry.resolve(id!);
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.entry.descriptor.name).toContain('[REDACTED_EMAIL]');
        expect(res.entry.descriptor.name).toContain('[REDACTED_PHONE]');
        expect(res.entry.descriptor.name).not.toContain('sensitive.user@example.test');
      }
    });
  });

  describe('3. Password Field Handling', () => {
    it('should classify password fields as sensitivity=SECRET, risk=HIGH, and omit raw values', () => {
      const passwordInput: RawElementInput = {
        tag: 'input',
        role: 'textbox',
        inputType: 'password',
        placeholder: 'Enter password',
        value: 'CorrectHorseBatteryStaple99!', // SECRET VALUE
        bbox: { x: 100, y: 150, width: 200, height: 40 },
      };

      const id = registry.register(passwordInput);
      const descriptors = registry.getSanitizedDescriptors();

      expect(descriptors[0].sensitivity).toBe('SECRET');
      expect(descriptors[0].risk).toBe('HIGH');
      expect(descriptors[0].name).toBe('Enter password');
      expect(JSON.stringify(descriptors)).not.toContain('CorrectHorseBatteryStaple99!');
    });

    it('should assign "[PASSWORD FIELD]" placeholder when password has no placeholder or aria-label', () => {
      const rawPassword: RawElementInput = {
        tag: 'input',
        inputType: 'password',
        value: 'secret123',
        bbox: { x: 100, y: 200, width: 200, height: 40 },
      };

      const id = registry.register(rawPassword);
      const descriptors = registry.getSanitizedDescriptors();

      expect(descriptors[0].name).toBe('[PASSWORD FIELD]');
      expect(descriptors[0].sensitivity).toBe('SECRET');
      expect(descriptors[0].risk).toBe('HIGH');
    });
  });

  describe('4. Hidden Elements Exclusion', () => {
    it('should reject elements with visible=false', () => {
      const hidden: RawElementInput = {
        tag: 'button',
        visible: false,
        text: 'Hidden Submit',
        bbox: { x: 100, y: 100, width: 100, height: 50 },
      };

      const id = registry.register(hidden);
      expect(id).toBeNull();
      expect(registry.size).toBe(0);
    });

    it('should reject elements with zero or negative width or height', () => {
      const zeroWidth: RawElementInput = {
        tag: 'button',
        text: 'Zero Width',
        bbox: { x: 100, y: 100, width: 0, height: 50 },
      };
      const zeroHeight: RawElementInput = {
        tag: 'button',
        text: 'Zero Height',
        bbox: { x: 100, y: 100, width: 100, height: -10 },
      };

      expect(registry.register(zeroWidth)).toBeNull();
      expect(registry.register(zeroHeight)).toBeNull();
      expect(registry.size).toBe(0);
    });
  });

  describe('5. Duplicate Elements & Independent IDs', () => {
    it('should assign distinct monotonic IDs to identical elements with different positions', () => {
      const button1: RawElementInput = {
        tag: 'button',
        role: 'button',
        text: 'Select',
        bbox: { x: 100, y: 100, width: 80, height: 30 },
      };
      const button2: RawElementInput = {
        tag: 'button',
        role: 'button',
        text: 'Select',
        bbox: { x: 100, y: 150, width: 80, height: 30 },
      };

      const id1 = registry.register(button1);
      const id2 = registry.register(button2);

      expect(id1).toBe('n_0001');
      expect(id2).toBe('n_0002');
      expect(id1).not.toBe(id2);
      expect(registry.size).toBe(2);
    });
  });

  describe('6. Invalidation on Navigation, Mutation, and Rescan (Stale ID Rejection)', () => {
    it('should reject IDs from a previous epoch after navigation', () => {
      const input: RawElementInput = {
        tag: 'button',
        text: 'Proceed',
        bbox: { x: 50, y: 50, width: 100, height: 40 },
      };

      const id = registry.register(input)!;
      expect(registry.resolve(id).success).toBe(true);

      // User navigates to a new page
      registry.invalidate('NAVIGATION');

      const resolveResult = registry.resolve(id);
      expect(resolveResult.success).toBe(false);
      if (!resolveResult.success) {
        expect(resolveResult.error).toBe('STALE_REFERENCE_ERROR');
        expect(resolveResult.reason).toContain('NAVIGATION');
      }
    });

    it('should reject IDs from a previous epoch after DOM mutation', () => {
      const input: RawElementInput = {
        tag: 'button',
        text: 'Save Changes',
        bbox: { x: 10, y: 10, width: 120, height: 40 },
      };

      const id = registry.register(input)!;
      registry.invalidate('MUTATION');

      const resolveResult = registry.resolve(id);
      expect(resolveResult.success).toBe(false);
      if (!resolveResult.success) {
        expect(resolveResult.error).toBe('STALE_REFERENCE_ERROR');
        expect(resolveResult.reason).toContain('MUTATION');
      }
    });

    it('should reject IDs when a new scan starts', () => {
      const input: RawElementInput = {
        tag: 'button',
        text: 'Confirm',
        bbox: { x: 10, y: 10, width: 100, height: 40 },
      };

      const oldId = registry.register(input)!;
      registry.startScan(); // Begins scan epoch 2

      const resolveResult = registry.resolve(oldId);
      expect(resolveResult.success).toBe(false);
      if (!resolveResult.success) {
        expect(resolveResult.error).toBe('STALE_REFERENCE_ERROR');
      }
    });
  });

  describe('7. Target Mutation Detection during Resolution', () => {
    it('should reject action if target element tag or text changed since perception', () => {
      const originalInput: RawElementInput = {
        tag: 'button',
        role: 'button',
        text: 'Download Free PDF',
        bbox: { x: 100, y: 100, width: 150, height: 40 },
        viewport: { width: 1000, height: 1000 },
      };

      const id = registry.register(originalInput)!;

      // Attacker or dynamic script replaced button with "Download Malware"
      const mutatedCurrentTarget: RawElementInput = {
        tag: 'button',
        role: 'button',
        text: 'Download Malware',
        bbox: { x: 100, y: 100, width: 150, height: 40 },
        viewport: { width: 1000, height: 1000 },
      };

      const res = registry.resolve(id, { currentTarget: mutatedCurrentTarget });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error).toBe('TARGET_MUTATED_ERROR');
        expect(res.reason).toContain('mutated');
      }
    });

    it('should accept resolution if target fingerprint matches', () => {
      const input: RawElementInput = {
        tag: 'button',
        role: 'button',
        text: 'Agree and Continue',
        bbox: { x: 100, y: 100, width: 150, height: 40 },
        viewport: { width: 1000, height: 1000 },
      };

      const id = registry.register(input)!;
      const res = registry.resolve(id, { currentTarget: input });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.entry.descriptor.id).toBe(id);
      }
    });
  });

  describe('8. Timeout Expiration', () => {
    it('should reject reference if current time exceeds TTL', () => {
      const input: RawElementInput = {
        tag: 'button',
        text: 'Quick Submit',
        bbox: { x: 100, y: 100, width: 100, height: 40 },
      };

      const id = registry.register(input, 1000)!; // TTL = 1000ms

      // Simulate resolution 2000ms later
      const futureTime = Date.now() + 2000;
      const res = registry.resolve(id, { now: futureTime });

      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error).toBe('EXPIRED_REFERENCE_ERROR');
        expect(res.reason).toContain('Maximum TTL exceeded');
      }
    });
  });

  describe('9. Unknown and Malformed IDs', () => {
    it('should reject malformed ID formats', () => {
      const malformed = registry.resolve('button_1');
      expect(malformed.success).toBe(false);
      if (!malformed.success) {
        expect(malformed.error).toBe('INVALID_ID_FORMAT');
      }
    });

    it('should reject unknown IDs that never existed', () => {
      const unknown = registry.resolve('n_9999');
      expect(unknown.success).toBe(false);
      if (!unknown.success) {
        expect(unknown.error).toBe('UNKNOWN_REFERENCE_ERROR');
      }
    });
  });
});
