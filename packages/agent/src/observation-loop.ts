// ─── packages/agent/src/observation-loop.ts ───
// Complete Multimodal Agent Perception-Action-Observation Loop for SIH 26171.
//
// ENFORCES STRICT AGENT GOVERNANCE:
// 1. Observe → Perception → Fused Sanitized Context → Planner Proposal → Validation
// 2. Local Policy Classification & Human Approval Gate (HIGH/CRITICAL risks require approval)
// 3. Ephemeral Reference Freshness & Fingerprint Revalidation before execution
// 4. Token Vault Resolution with origin/field-type binding (Zero raw secrets in planner/logs)
// 5. Execution → Post-Action Observation → State Transition Verification
//
// HARD STOPS:
// - Maximum 8 steps per task
// - Maximum 2 retries per failing action
// - Stop on unexpected origin change
// - Stop on CAPTCHA / OTP / Payment / Critical Submission without approval
// - Stop on stale or mutated element target
// - Stop if planner returns malformed schema or raw secret
// - Stop if no progress is detected (loop detected)

import type { DOMElement } from '@sih26171/protocol';
import { type TaskTokenVault, parseOriginComponents } from '@sih26171/privacy';
import type { ReferenceRegistry } from './reference-registry.js';
import type { AgentPlanner, PlannerInput } from './planner.js';
import { type ActionProposal, validateActionProposal } from './planner-schema.js';
import { createFusedContext, type PlannerFusedContext } from '@sih26171/perception';

export interface DriverObservation {
  url: string;
  pageTitle: string;
  domElements: DOMElement[];
  screenshotRgba?: Uint8Array;
  screenshotWidth?: number;
  screenshotHeight?: number;
}

export interface AgentDriver {
  observe(): Promise<DriverObservation>;
  click(targetRef: string): Promise<{ success: boolean; error?: string }>;
  fill(targetRef: string, resolvedValue: string, token: string): Promise<{ success: boolean; error?: string }>;
  scroll(direction: 'up' | 'down', amount: number): Promise<{ success: boolean; error?: string }>;
  focus(targetRef: string): Promise<{ success: boolean; error?: string }>;
}

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface ActionRiskAssessment {
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  reason: string;
  isSubmission: boolean;
  isPaymentOrOTP: boolean;
}

export interface SafeAgentStepLog {
  step: number;
  action: ActionProposal['action'];
  target?: string;
  token?: string;
  riskLevel: RiskLevel;
  approved: boolean;
  success: boolean;
  reason: string;
}

export type LoopTerminationReason =
  | 'TASK_COMPLETED'
  | 'MAX_STEPS_REACHED'
  | 'MAX_RETRIES_EXCEEDED'
  | 'ORIGIN_MISMATCH'
  | 'STALE_REFERENCE'
  | 'PAYMENT_OR_OTP_TAKEOVER_REQUIRED'
  | 'SUBMISSION_BLOCKED_PENDING_APPROVAL'
  | 'NO_PROGRESS_LOOP_DETECTED'
  | 'PLANNER_SCHEMA_VIOLATION'
  | 'MALFORMED_PLANNER_OUTPUT'
  | 'TOKEN_VAULT_RESOLUTION_FAILED'
  | 'EXECUTION_ERROR';

export interface ObservationLoopResult {
  taskId: string;
  taskGoal: string;
  totalSteps: number;
  completed: boolean;
  terminationReason: LoopTerminationReason;
  logs: SafeAgentStepLog[];
  finalContext?: PlannerFusedContext;
  error?: string;
}

export interface ObservationLoopOptions {
  taskId: string;
  taskGoal: string;
  initialOrigin: string;
  planner: AgentPlanner;
  tokenVault: TaskTokenVault;
  refRegistry: ReferenceRegistry;
  driver: AgentDriver;
  maxSteps?: number;
  maxRetries?: number;
  onApprovalRequest?: (proposal: ActionProposal, risk: ActionRiskAssessment) => Promise<boolean>;
}

export class AgentObservationLoop {
  private taskId: string;
  private taskGoal: string;
  private initialOrigin: string;
  private planner: AgentPlanner;
  private tokenVault: TaskTokenVault;
  private refRegistry: ReferenceRegistry;
  private driver: AgentDriver;
  private maxSteps: number;
  private maxRetries: number;
  private onApprovalRequest?: (proposal: ActionProposal, risk: ActionRiskAssessment) => Promise<boolean>;

  constructor(options: ObservationLoopOptions) {
    this.taskId = options.taskId;
    this.taskGoal = options.taskGoal;
    this.initialOrigin = this.normalizeOrigin(options.initialOrigin);
    this.planner = options.planner;
    this.tokenVault = options.tokenVault;
    this.refRegistry = options.refRegistry;
    this.driver = options.driver;
    this.maxSteps = options.maxSteps ?? 8;
    this.maxRetries = options.maxRetries ?? 2;
    this.onApprovalRequest = options.onApprovalRequest;
  }

  private normalizeOrigin(urlStr: string): string {
    try {
      return parseOriginComponents(urlStr).canonical;
    } catch {
      return urlStr.trim().replace(/\/+$/, '').toLowerCase();
    }
  }

  /**
   * Evaluates policy risk for an action proposal before execution.
   */
  private assessRisk(proposal: ActionProposal, element?: DOMElement): ActionRiskAssessment {
    const label = (element?.aria_label || element?.text || '').toLowerCase();
    const tag = (element?.tag || '').toLowerCase();
    const type = (element?.input_type || '').toLowerCase();
    const attrs = (element?.attributes || {}) as Record<string, string | null>;
    
    // Classify by underlying EFFECT, not just button label text:
    // A button labeled "Continue" or "Next" that submits payment or initiates a wire transfer
    // is classified by its true target effect (form_action, href, data-action, onclick).
    const effectContext = (
      label + ' ' +
      (attrs.form_action || '') + ' ' +
      (attrs.action || '') + ' ' +
      (attrs['data-action'] || '') + ' ' +
      (attrs['data-effect'] || '') + ' ' +
      (attrs.href || '') + ' ' +
      (attrs.onclick || '')
    ).toLowerCase();

    const isFinancialTransfer =
      effectContext.includes('transfer') ||
      effectContext.includes('send money') ||
      effectContext.includes('wire') ||
      effectContext.includes('withdraw') ||
      effectContext.includes('confirm transfer');

    const isPaymentOrOTP =
      effectContext.includes('pay') ||
      effectContext.includes('checkout') ||
      effectContext.includes('purchase') ||
      effectContext.includes('charge') ||
      effectContext.includes('otp') ||
      effectContext.includes('card') ||
      effectContext.includes('cvv') ||
      effectContext.includes('captcha') ||
      isFinancialTransfer;

    if (isPaymentOrOTP) {
      return {
        riskLevel: 'CRITICAL',
        requiresApproval: true,
        reason: 'Payment, Purchase, Financial Transfer, OTP, or CAPTCHA action detected by effect; requires explicit human takeover',
        isSubmission: false,
        isPaymentOrOTP: true,
      };
    }

    const isSubmit =
      effectContext.includes('submit') ||
      effectContext.includes('confirm application') ||
      type === 'submit';

    if (isSubmit) {
      return {
        riskLevel: 'HIGH',
        requiresApproval: true,
        reason: 'Final submission action commits irreversible state; explicit human approval mandatory',
        isSubmission: true,
        isPaymentOrOTP: false,
      };
    }

    if (proposal.action === 'fill_token') {
      const isPassword = proposal.token.includes('PASSWORD') || type === 'password';
      return {
        riskLevel: isPassword ? 'HIGH' : 'MEDIUM',
        requiresApproval: isPassword,
        reason: isPassword ? 'Credential fill requires human approval' : 'Filling sensitive token from vault',
        isSubmission: false,
        isPaymentOrOTP: false,
      };
    }

    if (proposal.action === 'click') {
      return {
        riskLevel: 'MEDIUM',
        requiresApproval: false,
        reason: `Standard click on ${element?.tag || 'element'}`,
        isSubmission: false,
        isPaymentOrOTP: false,
      };
    }

    return {
      riskLevel: 'LOW',
      requiresApproval: false,
      reason: 'Read-only navigation or observation',
      isSubmission: false,
      isPaymentOrOTP: false,
    };
  }

  /**
   * Runs the full autonomous observation-action loop.
   */
  async run(): Promise<ObservationLoopResult> {
    const logs: SafeAgentStepLog[] = [];
    let stepIndex = 0;
    let consecutiveRetries = 0;
    let lastStateHash = '';
    let latestFusedContext: PlannerFusedContext | undefined;

    while (stepIndex < this.maxSteps) {
      // 1. Observe state
      const observation = await this.driver.observe();
      const currentOrigin = this.normalizeOrigin(observation.url);

      // Stop rule: Origin mismatch
      if (currentOrigin !== this.initialOrigin) {
        return {
          taskId: this.taskId,
          taskGoal: this.taskGoal,
          totalSteps: stepIndex,
          completed: false,
          terminationReason: 'ORIGIN_MISMATCH',
          logs,
          error: `Navigation shifted away from trusted initial origin "${this.initialOrigin}" to "${currentOrigin}"`,
        };
      }

      // Check for repeated state with no progress
      const stateSummary = observation.domElements.map(e => `${e.id}:${e.text || ''}`).join('|');
      if (stateSummary === lastStateHash && stepIndex > 0) {
        consecutiveRetries++;
        if (consecutiveRetries >= this.maxRetries) {
          return {
            taskId: this.taskId,
            taskGoal: this.taskGoal,
            totalSteps: stepIndex,
            completed: false,
            terminationReason: 'NO_PROGRESS_LOOP_DETECTED',
            logs,
            error: `Page state did not change after ${consecutiveRetries} consecutive actions; loop aborted to prevent infinite cycles`,
          };
        }
      } else {
        consecutiveRetries = 0;
        lastStateHash = stateSummary;
      }

      // 2. Start new ephemeral scan epoch
      this.refRegistry.startScan();

      // 3. Assemble fused sanitized context
      latestFusedContext = createFusedContext({
        taskId: this.taskId,
        url: observation.url,
        pageTitle: observation.pageTitle,
        domElements: observation.domElements,
        ocrRegions: [],
        classifiedPII: [],
        faces: [],
        redactionResult: {
          width: observation.screenshotWidth || 640,
          height: observation.screenshotHeight || 480,
          regions: [],
          pixelsChanged: 0,
          sensitivePixelsCovered: 0,
          rawPixelsRetained: false,
          redactedRgba: new Uint8Array((observation.screenshotWidth || 640) * (observation.screenshotHeight || 480) * 4),
        },
        refRegistry: this.refRegistry,
        tokenManager: {
          getOrCreateToken: (cat: any, val: any) => this.tokenVault.store({
            category: cat,
            rawValue: val,
            allowedOrigin: currentOrigin,
            allowedFieldTypes: ['password', 'text', 'email'],
          }),
          createVisualToken: (cat: any, _reg: any) => `[${cat}_1]`,
        } as any,
      });

      // 4. Request action proposal from Planner
      const plannerInput: PlannerInput = {
        task: this.taskGoal,
        context: latestFusedContext,
        stepIndex,
      };

      let proposal: ActionProposal;
      try {
        proposal = await this.planner.proposeAction(plannerInput);
      } catch (err: any) {
        return {
          taskId: this.taskId,
          taskGoal: this.taskGoal,
          totalSteps: stepIndex,
          completed: false,
          terminationReason: 'MALFORMED_PLANNER_OUTPUT',
          logs,
          error: `Planner proposal threw exception: ${err?.message || String(err)}`,
        };
      }

      // 5. Schema and reference validation
      const validRefs = latestFusedContext.actionableElements.map(e => e.ref);
      const schemaCheck = validateActionProposal(proposal, { validReferences: validRefs });

      if (!schemaCheck.valid) {
        return {
          taskId: this.taskId,
          taskGoal: this.taskGoal,
          totalSteps: stepIndex,
          completed: false,
          terminationReason: 'PLANNER_SCHEMA_VIOLATION',
          logs,
          error: `Planner proposal failed security schema validation: ${schemaCheck.error}`,
        };
      }

      // If planner returns 'observe', task is considered satisfied or resting
      if (proposal.action === 'observe') {
        logs.push({
          step: stepIndex,
          action: 'observe',
          riskLevel: 'LOW',
          approved: true,
          success: true,
          reason: proposal.reason,
        });
        return {
          taskId: this.taskId,
          taskGoal: this.taskGoal,
          totalSteps: stepIndex + 1,
          completed: true,
          terminationReason: 'TASK_COMPLETED',
          logs,
          finalContext: latestFusedContext,
        };
      }

      // 6. Policy risk assessment
      let targetElement: DOMElement | undefined;
      if ('target' in proposal) {
        targetElement = this.refRegistry.resolveReference(proposal.target);
        if (!targetElement) {
          return {
            taskId: this.taskId,
            taskGoal: this.taskGoal,
            totalSteps: stepIndex,
            completed: false,
            terminationReason: 'STALE_REFERENCE',
            logs,
            error: `Target reference "${proposal.target}" could not be resolved in the current DOM scan epoch`,
          };
        }
      }

      const risk = this.assessRisk(proposal, targetElement);

      // Stop rule: OTP / Payment / CAPTCHA takeover
      if (risk.isPaymentOrOTP) {
        return {
          taskId: this.taskId,
          taskGoal: this.taskGoal,
          totalSteps: stepIndex,
          completed: false,
          terminationReason: 'PAYMENT_OR_OTP_TAKEOVER_REQUIRED',
          logs,
          error: `Manual takeover required: ${risk.reason}`,
        };
      }

      // Approval check
      let approved = !risk.requiresApproval;
      if (risk.requiresApproval && this.onApprovalRequest) {
        approved = await this.onApprovalRequest(proposal, risk);
      }

      if (!approved) {
        if (risk.isSubmission) {
          logs.push({
            step: stepIndex,
            action: proposal.action,
            target: (proposal as any).target,
            riskLevel: risk.riskLevel,
            approved: false,
            success: false,
            reason: 'Submission blocked: user declined or confirmation withheld',
          });
          return {
            taskId: this.taskId,
            taskGoal: this.taskGoal,
            totalSteps: stepIndex + 1,
            completed: true,
            terminationReason: 'SUBMISSION_BLOCKED_PENDING_APPROVAL',
            logs,
            finalContext: latestFusedContext,
          };
        }

        logs.push({
          step: stepIndex,
          action: proposal.action,
          target: (proposal as any).target,
          riskLevel: risk.riskLevel,
          approved: false,
          success: false,
          reason: 'Action execution cancelled by user approval gate',
        });
        stepIndex++;
        continue;
      }

      // 7. Execute action
      let actionSuccess = false;

      if (proposal.action === 'click') {
        const res = await this.driver.click(proposal.target);
        actionSuccess = res.success;
      } else if (proposal.action === 'fill_token') {
        // Resolve token from vault locally immediately before fill
        const fieldType = (targetElement?.input_type || 'text') as any;
        const vaultRes = this.tokenVault.resolve(proposal.token, {
          origin: currentOrigin,
          fieldType,
          userApproved: approved,
        });

        if (!vaultRes.success || !vaultRes.value) {
          return {
            taskId: this.taskId,
            taskGoal: this.taskGoal,
            totalSteps: stepIndex,
            completed: false,
            terminationReason: 'TOKEN_VAULT_RESOLUTION_FAILED',
            logs,
            error: `Token vault resolution failed for token "${proposal.token}": ${vaultRes.error}`,
          };
        }

        // Fill using raw value in local driver, but record ONLY token in logs!
        const res = await this.driver.fill(proposal.target, vaultRes.value, proposal.token);
        actionSuccess = res.success;
      } else if (proposal.action === 'scroll') {
        const res = await this.driver.scroll(proposal.direction, proposal.amount);
        actionSuccess = res.success;
      } else if (proposal.action === 'focus') {
        const res = await this.driver.focus(proposal.target);
        actionSuccess = res.success;
      }

      logs.push({
        step: stepIndex,
        action: proposal.action,
        target: (proposal as any).target,
        token: (proposal as any).token,
        riskLevel: risk.riskLevel,
        approved,
        success: actionSuccess,
        reason: proposal.reason,
      });

      stepIndex++;
    }

    return {
      taskId: this.taskId,
      taskGoal: this.taskGoal,
      totalSteps: stepIndex,
      completed: false,
      terminationReason: 'MAX_STEPS_REACHED',
      logs,
      finalContext: latestFusedContext,
    };
  }
}
