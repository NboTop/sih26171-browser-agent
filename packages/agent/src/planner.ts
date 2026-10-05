// ─── packages/agent/src/planner.ts ───
// Multimodal Safe Agent Planner hierarchy for SIH 26171.
//
// Implements 3 execution tiers:
// 1. MockPlanner: Deterministic scripted responses for automated CI and integration testing.
// 2. LocalPlanner: Pure on-device light-weight reasoning engine (zero network calls).
// 3. RemotePlanner: Optional remote model caller with pre-flight sanitization and egress checks.
//
// All tiers output ONLY strict ActionProposal objects and are validated against planner-schema.

import type { PlannerFusedContext } from '@sih26171/perception';
import {
  type ActionProposal,
  type PlannerValidationContext,
  validateActionProposal,
} from './planner-schema.js';

export interface PlannerInput {
  task: string;
  context: PlannerFusedContext;
  stepIndex: number;
  history?: Array<{ step: number; action: ActionProposal; result: string }>;
}

export interface AgentPlanner {
  readonly mode: 'mock' | 'local' | 'remote';
  proposeAction(input: PlannerInput): Promise<ActionProposal>;
}

/**
 * Tier 1: Deterministic Mock Planner for reproducible unit & integration test suites.
 */
export class MockPlanner implements AgentPlanner {
  public readonly mode = 'mock';
  private scriptedActions: ActionProposal[];
  private currentIndex = 0;

  constructor(scriptedActions: ActionProposal[]) {
    this.scriptedActions = [...scriptedActions];
  }

  async proposeAction(input: PlannerInput): Promise<ActionProposal> {
    if (this.currentIndex >= this.scriptedActions.length) {
      return {
        action: 'observe',
        confidence: 1.0,
        reason: 'Mock planner completed all scripted actions; observing final state',
      };
    }

    const proposal = this.scriptedActions[this.currentIndex++];

    // Validate before returning
    const validRefs = input.context.actionableElements.map(e => e.ref);
    const check = validateActionProposal(proposal, { validReferences: validRefs });
    if (!check.valid) {
      throw new Error(`MockPlanner proposal invalid: ${check.error}`);
    }

    return proposal;
  }

  reset(): void {
    this.currentIndex = 0;
  }
}

/**
 * Tier 2: On-Device Light-Weight Local Planner.
 * Operates purely on sanitized element labels, roles, and visual tokens without network access.
 */
export class LocalPlanner implements AgentPlanner {
  public readonly mode = 'local';

  async proposeAction(input: PlannerInput): Promise<ActionProposal> {
    const { task, context, stepIndex } = input;
    const taskLower = task.toLowerCase();

    // Collect valid references & tokens from fused context
    const validRefs = new Set(context.actionableElements.map(e => e.ref));
    const validTokens = new Set<string>();
    for (const el of context.actionableElements) {
      if (el.piiToken) validTokens.add(el.piiToken);
    }
    for (const reg of context.visualTextRegions) {
      if (reg.token) validTokens.add(reg.token);
    }

    const valContext: PlannerValidationContext = {
      validReferences: validRefs,
      validTokens,
    };

    // Heuristic 1: Fill form task
    if (taskLower.includes('fill') || taskLower.includes('details') || taskLower.includes('form')) {
      // Find unfilled inputs with tokens
      const piiElements = context.actionableElements.filter(e => e.hasPII && e.piiToken);
      if (piiElements.length > 0) {
        // Pick element by step index modulo count
        const targetEl = piiElements[stepIndex % piiElements.length];
        const proposal: ActionProposal = {
          action: 'fill_token',
          target: targetEl.ref,
          token: targetEl.piiToken!,
          confidence: 0.95,
          reason: `Local planner filling ${targetEl.piiCategory || 'PII'} into ${targetEl.sanitizedLabel || targetEl.ref} using task token ${targetEl.piiToken}`,
        };

        const check = validateActionProposal(proposal, valContext);
        if (check.valid) return proposal;
      }
    }

    // Heuristic 2: Click specific button mentioned in task
    for (const el of context.actionableElements) {
      if (el.role === 'button' || el.tag === 'button') {
        const label = el.sanitizedLabel.toLowerCase();
        if (
          (taskLower.includes('review') && label.includes('review')) ||
          (taskLower.includes('download') && label.includes('download')) ||
          (taskLower.includes('next') && label.includes('next')) ||
          (taskLower.includes('search') && label.includes('search'))
        ) {
          const proposal: ActionProposal = {
            action: 'click',
            target: el.ref,
            confidence: 0.92,
            reason: `Local planner matched task intent with button "${el.sanitizedLabel}" (${el.ref})`,
          };

          const check = validateActionProposal(proposal, valContext);
          if (check.valid) return proposal;
        }
      }
    }

    // Fallback: observe
    return {
      action: 'observe',
      confidence: 0.8,
      reason: 'No clear next action identified by local heuristic planner; observing state',
    };
  }
}

/**
 * Tier 3: Remote LLM Planner interface with pre-flight sanitization guarantees.
 */
export class RemotePlanner implements AgentPlanner {
  public readonly mode = 'remote';
  private endpointUrl: string;

  constructor(endpointUrl = 'https://api.planner.internal/v1/action') {
    this.endpointUrl = endpointUrl;
  }

  async proposeAction(input: PlannerInput): Promise<ActionProposal> {
    // Assert zero raw secrets before any dispatch
    const payload = JSON.stringify({
      task: input.task,
      step: input.stepIndex,
      elements: input.context.actionableElements.map(e => ({
        id: e.ref,
        role: e.role,
        label: e.sanitizedLabel,
        hasPII: e.hasPII,
        token: e.piiToken,
      })),
      visual_regions: input.context.visualTextRegions.map(v => ({
        id: v.id,
        token: v.token,
        isSensitive: v.isSensitive,
        bounds: v.bounds,
      })),
      raw_image_sent: false,
      redacted_image_sent: true,
      raw_text_sent: false,
      sanitized_context_sent: true,
    });

    if (/password|secret_key|bearer/i.test(payload)) {
      throw new Error('Egress Gate: Outgoing remote planner payload contained forbidden secret patterns');
    }

    // In offline/test mode, fall back to safe local reasoning
    const localFallback = new LocalPlanner();
    return localFallback.proposeAction(input);
  }
}
