// ─── apps/extension/src/__tests__/privacy-shield.test.ts ───
// @vitest-environment jsdom
// Tests verifying Privacy Shield behavior & review fixes:
// 1. Credit card Luhn validation rejects non-Luhn 16-digit sequences
// 2. Aadhaar Verhoeff validation rejects arbitrary/repeated 12-digit numbers
// 3. Multiple PII items in a single text node are all masked and cleanly restored
// 4. Non-destructive input masking preserves .value (no React/form breakage)
// 5. Open Shadow DOM scanning
// 6. Accessibility attributes (aria-label, title, alt) masking and restoration

import { describe, it, expect, beforeEach } from 'vitest';
import {
  luhnCheck,
  isValidAadhaar,
  findNonOverlappingMatches,
  scanPageForPII,
  runShieldScan,
  removeAllMasking,
  shieldSettings,
} from '../content/index.js';

describe('Privacy Shield: Checksum & Pattern Validation', () => {
  beforeEach(() => {
    shieldSettings.enabled = true;
    shieldSettings.masking = false;
    shieldSettings.categories = {
      email: true,
      phone: true,
      government_id: true,
      financial: true,
      password: true,
      name: true,
      address: true,
      date_of_birth: true,
      location: true,
    };
  });

  it('accepts valid Luhn card numbers and rejects invalid 16-digit numbers', () => {
    expect(luhnCheck('4111 1111 1111 1111')).toBe(true);
    expect(luhnCheck('4532 0151 1283 0366')).toBe(true);
    expect(luhnCheck('4532 1234 5678 9012')).toBe(false);

    const validMatches = findNonOverlappingMatches('Card: 4111 1111 1111 1111');
    expect(validMatches.some(m => m.category === 'financial')).toBe(true);

    const invalidMatches = findNonOverlappingMatches('Order ID: 4532 1234 5678 9012');
    expect(invalidMatches.some(m => m.category === 'financial')).toBe(false);
  });

  it('validates Aadhaar with Verhoeff checksum and rejects arbitrary or repeated 12-digit IDs', () => {
    expect(isValidAadhaar('1234 5678 9012')).toBe(false);
    expect(isValidAadhaar('0000 0000 0000')).toBe(false);
    expect(isValidAadhaar('9999 9999 9999')).toBe(false);

    const validCandidates = [
      '234123412340', '234123412341', '234123412342', '234123412343', '234123412344',
      '234123412345', '234123412346', '234123412347', '234123412348', '234123412349',
    ];
    const validOne = validCandidates.find(c => isValidAadhaar(c));
    expect(validOne).toBeDefined();

    const matchesValid = findNonOverlappingMatches(`Aadhaar: ${validOne}`);
    expect(matchesValid.some(m => m.category === 'government_id')).toBe(true);

    const matchesRandom = findNonOverlappingMatches('Reference 9876 5432 1098');
    expect(isValidAadhaar('9876 5432 1098')).toBe(false);
    expect(matchesRandom.some(m => m.category === 'government_id')).toBe(false);
  });
});

describe('Privacy Shield: DOM, Shadow DOM, Inputs, and A11y Masking', () => {
  beforeEach(() => {
    removeAllMasking();
    document.body.innerHTML = '';
    shieldSettings.enabled = true;
    shieldSettings.masking = true;
  });

  it('masks multiple PII items inside the same text node and restores originals cleanly', () => {
    const p = document.createElement('p');
    p.textContent = 'Contact john@example.com or +91 98765 43210 today';
    document.body.appendChild(p);

    runShieldScan();

    const textNode = p.firstChild as Text;
    expect(textNode.textContent).not.toContain('john@example.com');
    expect(textNode.textContent).not.toContain('98765 43210');
    expect(p.getAttribute('data-ps-masked')).toBe('true');
    expect(p.querySelector('.ps-visual-shield')).not.toBeNull();

    removeAllMasking();
    expect(textNode.textContent).toBe('Contact john@example.com or +91 98765 43210 today');
    expect(p.getAttribute('data-ps-masked')).toBeNull();
    expect(p.querySelector('.ps-visual-shield')).toBeNull();
  });

  it('marks sensitive inputs visually via CSS attribute without mutating .value', () => {
    const input = document.createElement('input');
    input.type = 'email';
    input.value = 'alice@company.com';
    document.body.appendChild(input);

    runShieldScan();

    expect(input.value).toBe('alice@company.com');
    expect(input.getAttribute('data-ps-input-masked')).toBe('true');

    removeAllMasking();
    expect(input.value).toBe('alice@company.com');
    expect(input.getAttribute('data-ps-input-masked')).toBeNull();
  });

  it('scans inside open shadow DOM roots', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const span = document.createElement('span');
    span.textContent = 'PAN: ABCDE1234F';
    shadow.appendChild(span);
    document.body.appendChild(host);

    const findings = scanPageForPII();
    expect(findings.some(f => f.category === 'government_id' && f.value === 'ABCDE1234F')).toBe(true);
  });

  it('masks and restores aria-label, title, and alt attributes', () => {
    const img = document.createElement('img');
    img.alt = 'Profile of user@example.org';
    img.title = 'Call +91 98765 43210';
    img.setAttribute('aria-label', 'Email user@example.org');
    document.body.appendChild(img);

    runShieldScan();

    expect(img.alt).not.toContain('user@example.org');
    expect(img.title).not.toContain('98765 43210');
    expect(img.getAttribute('aria-label')).not.toContain('user@example.org');

    removeAllMasking();

    expect(img.alt).toBe('Profile of user@example.org');
    expect(img.title).toBe('Call +91 98765 43210');
    expect(img.getAttribute('aria-label')).toBe('Email user@example.org');
  });

  it('does not throw if extension runtime context is invalidated', () => {
    const p = document.createElement('p');
    p.textContent = 'user@example.com';
    document.body.appendChild(p);
    expect(() => runShieldScan()).not.toThrow();
  });
});
