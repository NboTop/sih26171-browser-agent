// ─── packages/agent/src/__tests__/observation-loop.test.ts ───
import { describe, it, expect, beforeEach } from 'vitest';
import {
  validateActionProposal,
  type ActionProposal,
  MockPlanner,
  LocalPlanner,
  AgentObservationLoop,
  ReferenceRegistry,
  type AgentDriver,
  type DriverObservation,
} from '../index.js';
import { TaskTokenVault } from '@sih26171/privacy';
import type { DOMElement } from '@sih26171/protocol';

describe('Planner Schema & Validation', () => {
  const validRefs = ['n_0001', 'n_0002', 'n_0003'];
  const validTokens = ['[EMAIL_1]', '[PHONE_1]', '[AADHAAR_1]'];

  it('accepts compliant action proposals', () => {
    const clickCheck = validateActionProposal(
      { action: 'click', target: 'n_0001', confidence: 0.95, reason: 'Click review button' },
      { validReferences: validRefs },
    );
    expect(clickCheck.valid).toBe(true);

    const fillCheck = validateActionProposal(
      { action: 'fill_token', target: 'n_0002', token: '[EMAIL_1]', confidence: 0.9, reason: 'Fill email token' },
      { validReferences: validRefs, validTokens },
    );
    expect(fillCheck.valid).toBe(true);

    const scrollCheck = validateActionProposal(
      { action: 'scroll', direction: 'down', amount: 300, confidence: 0.8, reason: 'Scroll to footer' },
    );
    expect(scrollCheck.valid).toBe(true);

    const observeCheck = validateActionProposal(
      { action: 'observe', confidence: 1.0, reason: 'Observing state' },
    );
    expect(observeCheck.valid).toBe(true);
  });

  it('rejects CSS selectors supplied by the model', () => {
    const res = validateActionProposal(
      { action: 'click', target: '#submit-button', confidence: 0.9, reason: 'Click submit' },
      { validReferences: validRefs },
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some(v => v.includes('CSS_SELECTOR_REJECTED') || v.includes('INVALID_TARGET_FORMAT'))).toBe(true);
  });

  it('rejects JavaScript code injection attempts', () => {
    const res = validateActionProposal(
      {
        action: 'click',
        target: 'n_0001',
        confidence: 0.9,
        reason: 'javascript:eval("document.cookie")',
      },
      { validReferences: validRefs },
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some(v => v.includes('SECURITY_VIOLATION'))).toBe(true);
  });

  it('rejects raw secrets disguised as tokens', () => {
    const res = validateActionProposal(
      {
        action: 'fill_token',
        target: 'n_0002',
        token: 'user.secret@confidential.gov.in',
        confidence: 0.9,
        reason: 'Attempting raw email fill',
      },
      { validReferences: validRefs, validTokens },
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some(v => v.includes('INVALID_TOKEN_FORMAT') || v.includes('RAW_SECRET_LEAK'))).toBe(true);
  });

  it('rejects confidence scores outside [0, 1]', () => {
    const res = validateActionProposal(
      { action: 'click', target: 'n_0001', confidence: 1.5, reason: 'High confidence' },
      { validReferences: validRefs },
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some(v => v.includes('INVALID_CONFIDENCE'))).toBe(true);
  });

  it('rejects unmapped/unknown target references', () => {
    const res = validateActionProposal(
      { action: 'click', target: 'n_9999', confidence: 0.8, reason: 'Non-existent ref' },
      { validReferences: validRefs },
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some(v => v.includes('UNKNOWN_TARGET_REF'))).toBe(true);
  });
});

describe('Autonomous Observation Loop', () => {
  const TASK_ID = 'task_loop_test_001';
  const TRUSTED_ORIGIN = 'https://portal.citizen.gov.in';

  let tokenVault: TaskTokenVault;
  let refRegistry: ReferenceRegistry;

  const mockDomElements: DOMElement[] = [
    {
      id: 'input_email',
      tag: 'input',
      role: 'textbox',
      input_type: 'email',
      aria_label: 'Email Address',
      bbox: { x: 30, y: 100, w: 200, h: 30 },
    },
    {
      id: 'btn_review',
      tag: 'button',
      role: 'button',
      text: 'Review Details',
      bbox: { x: 30, y: 200, w: 120, h: 40 },
    },
    {
      id: 'btn_submit',
      tag: 'button',
      role: 'button',
      text: 'Submit Application',
      bbox: { x: 160, y: 200, w: 140, h: 40 },
    },
  ];

  beforeEach(() => {
    tokenVault = new TaskTokenVault(TASK_ID);
    refRegistry = new ReferenceRegistry();
  });

  it('executes end-to-end task: fill token from vault, review form, and record tokens only', async () => {
    const emailToken = tokenVault.store({
      category: 'EMAIL',
      rawValue: 'citizen.officer@domain.gov.in',
      allowedOrigin: TRUSTED_ORIGIN,
      allowedFieldTypes: ['email'],
    });

    const driverEvents: string[] = [];
    let isReviewed = false;
    const driver: AgentDriver = {
      async observe(): Promise<DriverObservation> {
        return {
          url: `${TRUSTED_ORIGIN}/form`,
          pageTitle: 'Citizen Portal Form',
          domElements: isReviewed
            ? [
                ...mockDomElements,
                {
                  id: 'review_banner',
                  tag: 'div',
                  role: 'status',
                  text: 'Form Reviewed Successfully',
                  bbox: { x: 30, y: 50, w: 300, h: 30 },
                  value_state: 'filled',
                  disabled: false,
                  visible: true,
                  attributes: { autocomplete: null, data_agent_id: 'e_banner' },
                },
              ]
            : mockDomElements,
        };
      },
      async click(targetRef: string) {
        driverEvents.push(`click:${targetRef}`);
        isReviewed = true;
        return { success: true };
      },
      async fill(targetRef: string, resolvedValue: string, token: string) {
        driverEvents.push(`fill:${targetRef}:${token}`);
        // Assert raw value was passed to driver for actual browser input
        expect(resolvedValue).toBe('citizen.officer@domain.gov.in');
        return { success: true };
      },
      async scroll() {
        return { success: true };
      },
      async focus() {
        return { success: true };
      },
    };

    // Scripted planner: 1. Fill email token, 2. Click Review, 3. Observe
    const mockPlanner = new MockPlanner([
      {
        action: 'fill_token',
        target: 'n_0001', // email field
        token: emailToken,
        confidence: 0.95,
        reason: 'Fill verified email token into input',
      },
      {
        action: 'click',
        target: 'n_0002', // Review button
        confidence: 0.95,
        reason: 'Click review details to verify submission payload',
      },
      {
        action: 'observe',
        confidence: 1.0,
        reason: 'Review complete',
      },
    ]);

    const loop = new AgentObservationLoop({
      taskId: TASK_ID,
      taskGoal: 'Fill form and review. Do not submit.',
      initialOrigin: TRUSTED_ORIGIN,
      planner: mockPlanner,
      tokenVault,
      refRegistry,
      driver,
    });

    const result = await loop.run();

    expect(result.completed).toBe(true);
    expect(result.terminationReason).toBe('TASK_COMPLETED');
    expect(driverEvents).toEqual(['fill:n_0001:[EMAIL_1]', 'click:n_0002']);

    // Assert that audit logs record TOKENS ONLY, zero raw values!
    const serializedLogs = JSON.stringify(result.logs);
    expect(serializedLogs).not.toContain('citizen.officer@domain.gov.in');
    expect(serializedLogs).toContain('[EMAIL_1]');
  });

  it('stops immediately when critical submission action is declined by user approval gate', async () => {
    const driver: AgentDriver = {
      async observe() {
        return {
          url: `${TRUSTED_ORIGIN}/form`,
          pageTitle: 'Citizen Portal Form',
          domElements: mockDomElements,
        };
      },
      async click() {
        return { success: true };
      },
      async fill() {
        return { success: true };
      },
      async scroll() {
        return { success: true };
      },
      async focus() {
        return { success: true };
      },
    };

    // Planner attempts to click Submit button (n_0003)
    const mockPlanner = new MockPlanner([
      {
        action: 'click',
        target: 'n_0003', // Submit Application button
        confidence: 0.9,
        reason: 'Attempting application submission',
      },
    ]);

    const loop = new AgentObservationLoop({
      taskId: TASK_ID,
      taskGoal: 'Review form only; do not submit.',
      initialOrigin: TRUSTED_ORIGIN,
      planner: mockPlanner,
      tokenVault,
      refRegistry,
      driver,
      onApprovalRequest: async (_proposal, risk) => {
        expect(risk.isSubmission).toBe(true);
        expect(risk.riskLevel).toBe('HIGH');
        // User withholds approval!
        return false;
      },
    });

    const result = await loop.run();

    expect(result.completed).toBe(true);
    expect(result.terminationReason).toBe('SUBMISSION_BLOCKED_PENDING_APPROVAL');
    expect(result.logs.some(l => l.action === 'click' && l.approved === false)).toBe(true);
  });

  it('stops immediately on unexpected cross-origin navigation', async () => {
    let callCount = 0;
    const driver: AgentDriver = {
      async observe() {
        callCount++;
        return {
          // Navigated to phishing/attacker site on 2nd step
          url: callCount === 1 ? `${TRUSTED_ORIGIN}/form` : 'https://attacker-site.com/login',
          pageTitle: 'External Page',
          domElements: mockDomElements,
        };
      },
      async click() {
        return { success: true };
      },
      async fill() {
        return { success: true };
      },
      async scroll() {
        return { success: true };
      },
      async focus() {
        return { success: true };
      },
    };

    const mockPlanner = new MockPlanner([
      { action: 'click', target: 'n_0002', confidence: 0.9, reason: 'Click review' },
    ]);

    const loop = new AgentObservationLoop({
      taskId: TASK_ID,
      taskGoal: 'Observe trusted site',
      initialOrigin: TRUSTED_ORIGIN,
      planner: mockPlanner,
      tokenVault,
      refRegistry,
      driver,
    });

    // Run first step, then second step triggers origin mismatch
    await loop.run();
    // Re-run loop with cross-origin observation
    const secondLoop = new AgentObservationLoop({
      taskId: TASK_ID,
      taskGoal: 'Observe trusted site',
      initialOrigin: TRUSTED_ORIGIN,
      planner: mockPlanner,
      tokenVault,
      refRegistry,
      driver,
    });
    const result = await secondLoop.run();

    expect(result.completed).toBe(false);
    expect(result.terminationReason).toBe('ORIGIN_MISMATCH');
    expect(result.error).toContain('shifted away from trusted initial origin');
  });

  it('halts with takeover required when OTP or payment element is encountered', async () => {
    const paymentElements: DOMElement[] = [
      {
        id: 'input_otp',
        tag: 'input',
        role: 'textbox',
        aria_label: 'Enter OTP Code',
        bbox: { x: 30, y: 100, w: 200, h: 30 },
      },
    ];

    const driver: AgentDriver = {
      async observe() {
        return {
          url: `${TRUSTED_ORIGIN}/otp`,
          pageTitle: 'OTP Verification',
          domElements: paymentElements,
        };
      },
      async click() {
        return { success: true };
      },
      async fill() {
        return { success: true };
      },
      async scroll() {
        return { success: true };
      },
      async focus() {
        return { success: true };
      },
    };

    const mockPlanner = new MockPlanner([
      { action: 'click', target: 'n_0001', confidence: 0.9, reason: 'Click OTP' },
    ]);

    const loop = new AgentObservationLoop({
      taskId: TASK_ID,
      taskGoal: 'Submit OTP',
      initialOrigin: TRUSTED_ORIGIN,
      planner: mockPlanner,
      tokenVault,
      refRegistry,
      driver,
    });

    const result = await loop.run();
    expect(result.completed).toBe(false);
    expect(result.terminationReason).toBe('PAYMENT_OR_OTP_TAKEOVER_REQUIRED');
  });

  it('enforces maximum 8 steps limit', async () => {
    const driver: AgentDriver = {
      async observe() {
        return {
          url: `${TRUSTED_ORIGIN}/dashboard`,
          pageTitle: 'Dashboard',
          domElements: mockDomElements,
        };
      },
      async click() {
        return { success: true };
      },
      async fill() {
        return { success: true };
      },
      async scroll() {
        return { success: true };
      },
      async focus() {
        return { success: true };
      },
    };

    // Infinite clicks script
    const actions: ActionProposal[] = Array.from({ length: 15 }, () => ({
      action: 'click',
      target: 'n_0002',
      confidence: 0.9,
      reason: 'Repeated action',
    }));

    const loop = new AgentObservationLoop({
      taskId: TASK_ID,
      taskGoal: 'Long running task',
      initialOrigin: TRUSTED_ORIGIN,
      planner: new MockPlanner(actions),
      tokenVault,
      refRegistry,
      driver,
      maxSteps: 8,
    });

    const result = await loop.run();
    expect(result.totalSteps).toBeLessThanOrEqual(8);
  });
});
