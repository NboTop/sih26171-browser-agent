// ─── apps/extension/src/background/index.ts ───
// Background service worker:
// 1. BUILT-IN AGENT: Orchestrates the privacy-first agent loop, Privacy HUD, and Risk-Gated Approvals.
// 2. PRIVACY SHIELD: Manages per-tab PII stats, badge counter, and masking settings for external AI agents.

import type {
  AgentRequest,
  AgentResponse,
  ActionCommand,
  ActionType,
  TaskSpec,
  ExtensionConfig,
  AuditLogEntry,
  DOMElement,
  DOMContext,
  ViewportInfo,
  ScreenshotInfo,
  PrivacyHUDState,
  RiskLevel,
} from '@sih26171/protocol';
import {
  PROTOCOL_VERSION,
  DEFAULT_CONFIG,
  validateAgentResponse,
  isConfidenceSufficient,
  extractTextFromGoal,
} from '@sih26171/protocol';
import { sanitizeBeforeSend, scanResidualPII, aliasElementIds } from '@sih26171/privacy';
import { computeSHA256, stripDataUrlPrefix, rankAndBudgetElements } from '@sih26171/perception';
import {
  classifyActionRisk,
  evaluateLocalPolicy,
  createApprovalBinding,
  transitionApprovalState,
} from '@sih26171/policy';
import type { ApprovalBinding } from '@sih26171/policy';

const api = (globalThis as any).chrome || (globalThis as any).browser;

// ═══════════════════════════════════════════════════════════════
// PART 1: BUILT-IN AGENT STATE & HELPERS
// ═══════════════════════════════════════════════════════════════

let config: ExtensionConfig = { ...DEFAULT_CONFIG };
let auditLog: AuditLogEntry[] = [];
let isRunning = false;
let shouldStop = false;
let currentRequestId: string | null = null;
let stepCount = 0;
let lastHUDState: PrivacyHUDState | null = null;
let pendingApproval: {
  action: ActionCommand;
  risk_level: RiskLevel;
  reason: string;
  target_label: string;
  command_id?: string;
  target_fingerprint?: string;
  trusted_session_token?: string;
} | null = null;

function generateRequestId(): string {
  return crypto.randomUUID();
}

function log(msg: string, data?: any): void {
  console.log(`[PrivacySight:BG] ${msg}`, data || '');
}

function addAuditEntry(entry: AuditLogEntry): void {
  auditLog.push(entry);
  if (api?.runtime?.sendMessage) {
    api.runtime.sendMessage({
      type: 'AUDIT_LOG_ENTRY',
      payload: entry,
      timestamp_ms: Date.now(),
    }).catch(() => {});
  }
}

async function loadConfig(): Promise<void> {
  try {
    const stored = await api.storage.local.get('agent_config');
    if (stored.agent_config) {
      config = { ...DEFAULT_CONFIG, ...stored.agent_config };
    }
  } catch {
    config = { ...DEFAULT_CONFIG };
  }
}

async function saveConfig(updates: Partial<ExtensionConfig>): Promise<void> {
  config = { ...config, ...updates };
  await api.storage.local.set({ agent_config: config });
}

// ─── Safe Screenshot Capture (local metadata only) ───

async function captureScreenshot(): Promise<{
  base64: string;
  info: ScreenshotInfo;
  capture_ms: number;
}> {
  const start = performance.now();
  try {
    const isChrome = !!api.runtime?.getManifest;
    const format = isChrome ? 'webp' : 'png';

    const dataUrl: string = await api.tabs.captureVisibleTab(undefined, {
      format,
      quality: config.screenshot_quality,
    });

    const base64 = stripDataUrlPrefix(dataUrl);
    const sha256 = await computeSHA256(base64);

    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: `image/${format}` });
    const bitmap = await createImageBitmap(blob);
    const width = bitmap.width;
    const height = bitmap.height;
    bitmap.close();

    return {
      base64,
      info: {
        media_type: `image/${format}` as ScreenshotInfo['media_type'],
        width,
        height,
        quality: config.screenshot_quality,
        sha256,
      },
      capture_ms: performance.now() - start,
    };
  } catch {
    return {
      base64: '',
      info: {
        media_type: 'image/png' as ScreenshotInfo['media_type'],
        width: 1280,
        height: 720,
        quality: config.screenshot_quality,
        sha256: '0'.repeat(64),
      },
      capture_ms: performance.now() - start,
    };
  }
}

// ─── DOM Extraction & Action Execution (via content script, with auto-inject fallback) ───

async function injectContentScript(tabId: number): Promise<boolean> {
  if (!api?.scripting?.executeScript) return false;
  try {
    await api.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    return true;
  } catch (err) {
    log('Could not auto-inject content.js', err);
    return false;
  }
}

async function sendTabMessageWithAutoInject(tabId: number, msg: any, timeoutMs: number): Promise<any> {
  const attempt = () =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Tab communication timed out after ${timeoutMs / 1000}s.`)),
        timeoutMs
      );
      api.tabs.sendMessage(tabId, msg, (response: any) => {
        clearTimeout(timeout);
        if (api.runtime.lastError) {
          reject(new Error(api.runtime.lastError.message || 'Unknown tab error'));
          return;
        }
        resolve(response);
      });
    });

  try {
    return await attempt();
  } catch (err: any) {
    const rawMsg = err?.message || '';
    if (rawMsg.includes('Receiving end does not exist') || rawMsg.includes('Extension context invalidated')) {
      const injected = await injectContentScript(tabId);
      if (injected) {
        return await attempt();
      }
      throw new Error('Could not connect to page. Refresh the tab or check extension permissions for file:// URLs.');
    }
    throw err;
  }
}

async function requestDOMExtraction(tabId: number): Promise<{
  dom_context: DOMContext;
  viewport: ViewportInfo;
  extraction_ms: number;
  total_scanned: number;
  retained_count: number;
  dropped_count: number;
}> {
  const response = await sendTabMessageWithAutoInject(
    tabId,
    { type: 'SCAN_PAGE', payload: null, timestamp_ms: Date.now() },
    10_000
  );
  if (response && response.payload) {
    return response.payload;
  }
  throw new Error('Empty response from content script');
}

async function requestActionExecution(
  tabId: number,
  action: ActionCommand
): Promise<{ success: boolean; error?: string; execution_ms: number }> {
  const response = await sendTabMessageWithAutoInject(
    tabId,
    { type: 'EXECUTE_ACTION', payload: action, timestamp_ms: Date.now() },
    15_000
  );
  if (response && response.payload) {
    return response.payload;
  }
  return { success: false, error: 'Empty execution response', execution_ms: 0 };
}

export { classifyActionRisk };

// ─── Local Deterministic Reasoner ───

export function extractFillRequest(goal: string): { fieldHint: string; value: string } | null {
  const trimmed = goal.trim();
  if (!trimmed) return null;

  // Pattern 1: fill/set <field> with/as/to/= <value>
  const fillWithMatch = trimmed.match(/^(?:please\s+)?(?:fill(?:\s+in|\s+out)?|set|update)\s+(?:the\s+)?(.+?)\s+(?:with|as|to|=|:)\s+["']?(.+?)["']?$/i);
  if (fillWithMatch && fillWithMatch[2].trim()) {
    return {
      fieldHint: fillWithMatch[1].trim().toLowerCase(),
      value: fillWithMatch[2].trim(),
    };
  }

  // Pattern 2: type/enter/write/put "<value>" in/into/on/to <field>
  const typeIntoMatch = trimmed.match(/^(?:please\s+)?(?:type|enter|write|put|input)\s+["']?(.+?)["']?\s+(?:into|in|on|to)\s+(?:the\s+)?(.+)$/i);
  if (typeIntoMatch && typeIntoMatch[1].trim()) {
    return {
      fieldHint: typeIntoMatch[2].trim().toLowerCase(),
      value: typeIntoMatch[1].trim(),
    };
  }

  // Pattern 3: quoted string anywhere
  const quoted = trimmed.match(/["']([^"']+)["']/);
  if (quoted && quoted[1].trim()) {
    const remainder = trimmed.replace(quoted[0], '').toLowerCase();
    return { fieldHint: remainder, value: quoted[1].trim() };
  }

  const fallback = extractTextFromGoal(trimmed);
  if (fallback) {
    return { fieldHint: trimmed.toLowerCase(), value: fallback };
  }
  return null;
}

export function stripLeadingNavClause(goal: string): string {
  return (
    goal
      .trim()
      .replace(/^(?:please\s+)?(?:open|go\s+to|visit|navigate\s+to|launch|load)\s+\S+(?:\s+(?:and|then)\s+|\s*,\s*)/i, '')
      .trim() || goal.trim()
  );
}

export function splitGoalSteps(goal: string): string[] {
  const withoutNav = stripLeadingNavClause(goal);
  const rawParts = withoutNav
    .split(/\s*,\s*|\s+(?:and|then)\s+(?=(?:click|play|watch|open|select|pick|choose|buy|add|download|scroll|submit|fill|enter|type|search|find|look|press)\b)/i)
    .map(p => p.trim())
    .filter(Boolean);
  return rawParts.length > 0 ? rawParts : [withoutNav];
}

export function localDeterministicReasoner(
  taskGoal: string,
  elements: DOMElement[],
  requestId: string,
  stepIndex: number = 0
): AgentResponse {
  const steps = splitGoalSteps(taskGoal);
  const safeIndex = Math.max(0, Math.min(stepIndex, steps.length - 1));
  const effectiveGoal = steps[safeIndex];
  const hasMoreSteps = safeIndex + 1 < steps.length;
  const goalLower = effectiveGoal.toLowerCase();

  if (
    goalLower.includes('download') ||
    goalLower.includes('report') ||
    goalLower.includes('confidential') ||
    goalLower.includes('quarterly')
  ) {
    const downloadEl = elements.find(
      el =>
        el.id === 'download-report' ||
        el.text.toLowerCase().includes('download report') ||
        (el.aria_label && el.aria_label.toLowerCase().includes('download report'))
    );

    if (downloadEl) {
      return {
        protocol_version: PROTOCOL_VERSION,
        request_id: requestId,
        status: 'ok',
        action: {
          type: 'click',
          target: {
            element_id: downloadEl.id,
            bbox: downloadEl.bbox,
            selector_hint: '#download-report',
            text_hint: downloadEl.text || 'Download Report',
          },
          arguments: {},
          confidence: 0.95,
          requires_confirmation: true,
        },
        next_observation: hasMoreSteps,
        explanation: 'Local deterministic reasoner matched user goal to Download Report button.',
        server_metrics: {
          queue_ms: 0,
          inference_ms: 2,
          total_server_ms: 2,
          model: 'local-deterministic-reasoner',
        },
      };
    }
  }

  const isSearchGoal =
    goalLower.includes('search') ||
    goalLower.includes('find') ||
    goalLower.includes('look for') ||
    goalLower.includes('look up') ||
    goalLower.includes('google') ||
    goalLower.includes('query');

  if (isSearchGoal) {
    const searchInput = elements.find(
      el =>
        el.visible &&
        !el.disabled &&
        (el.tag === 'textarea' || el.tag === 'input' || el.role === 'textbox' || el.role === 'combobox') &&
        (el.attributes?.name === 'q' ||
          (el.attributes?.name && el.attributes.name.toLowerCase().includes('search')) ||
          (el.attributes?.title && el.attributes.title.toLowerCase().includes('search')) ||
          (el.aria_label && el.aria_label.toLowerCase().includes('search')) ||
          el.input_type === 'search' ||
          el.id.toLowerCase().includes('search'))
    );

    if (searchInput) {
      const query = extractTextFromGoal(effectiveGoal) || 'Artificial Intelligence';
      return {
        protocol_version: PROTOCOL_VERSION,
        request_id: requestId,
        status: 'ok',
        action: {
          type: 'type',
          target: {
            element_id: searchInput.id,
            bbox: searchInput.bbox,
            selector_hint: `[data-agent-id='${searchInput.id}']`,
            text_hint: searchInput.text.slice(0, 50),
          },
          arguments: { text: query, press_enter: true },
          confidence: 0.98,
          requires_confirmation: false,
        },
        next_observation: hasMoreSteps,
        explanation: `Local reasoner targeted search input "${searchInput.id}" with query "${query}" and submitted search.`,
        server_metrics: {
          queue_ms: 0,
          inference_ms: 2,
          total_server_ms: 2,
          model: 'local-deterministic-reasoner',
        },
      };
    }
  }

  // Video Player Controls: Settings, Audio track, Subtitles / Captions
  const isPlayerMenuGoal =
    /\b(?:settings|audio\s*track|subtitles?|captions?|cc|playback\s*speed|quality)\b/i.test(goalLower);

  if (isPlayerMenuGoal) {
    const wantsDisable = /\b(?:disable|turn\s*off|off|hide|remove|stop)\b/i.test(goalLower);
    const wantsEnable = /\b(?:enable|turn\s*on|on|show)\b/i.test(goalLower);
    const wantsAudio = /\baudio\b/i.test(goalLower);
    const wantsSubtitles = /\b(?:subtitles?|captions?|cc)\b/i.test(goalLower);
    const wantsJustSettings = /\b(?:open|show|click)\s+(?:video\s+|player\s+)?settings\b/i.test(goalLower) && !wantsAudio && !wantsSubtitles;

    // Extract target language/option (e.g. "to Spanish", "in Hindi", "English", "Off")
    const langMatch = effectiveGoal.match(/\b(?:to|in|into|as|select|choose|set)\s+([a-z][a-z\s-]{1,25})$/i);
    const targetOption = wantsDisable
      ? 'off'
      : (langMatch ? langMatch[1].trim().toLowerCase() : null);

    // 1. Direct Subtitles/CC player button toggle (fastest path for "disable subtitles" / "enable subtitles")
    if (wantsSubtitles && !targetOption?.match(/^(?!off)[a-z]+/)) {
      const ccBtn = elements.find(
        el =>
          el.visible &&
          !el.disabled &&
          (el.attributes?.player_role === 'subtitles' ||
            (el.attributes?.player_control === 'true' && /subtitles|closed captions/i.test(el.aria_label || ''))) &&
          !/unavailable/i.test(el.aria_label || '')
      );
      if (ccBtn) {
        const isPressed = ccBtn.attributes?.aria_pressed === 'true';
        if ((wantsDisable && isPressed) || (wantsEnable && !isPressed)) {
          return {
            protocol_version: PROTOCOL_VERSION,
            request_id: requestId,
            status: 'ok',
            action: {
              type: 'click',
              target: {
                element_id: ccBtn.id,
                bbox: ccBtn.bbox,
                selector_hint: `[data-agent-id='${ccBtn.id}']`,
                text_hint: (ccBtn.aria_label || 'Subtitles/CC').slice(0, 50),
              },
              arguments: {},
              confidence: 0.96,
              requires_confirmation: false,
            },
            next_observation: hasMoreSteps,
            explanation: `Local reasoner toggled player subtitles button (${wantsDisable ? 'off' : 'on'}).`,
            server_metrics: { queue_ms: 0, inference_ms: 2, total_server_ms: 2, model: 'local-deterministic-reasoner' },
          };
        }
        if (wantsDisable && ccBtn.attributes?.aria_pressed === 'false') {
          return {
            protocol_version: PROTOCOL_VERSION,
            request_id: requestId,
            status: 'ok',
            action: {
              type: 'observe',
              target: { element_id: ccBtn.id, bbox: ccBtn.bbox, selector_hint: '', text_hint: 'Subtitles already off' },
              arguments: {},
              confidence: 1.0,
              requires_confirmation: false,
            },
            next_observation: false,
            explanation: 'Subtitles are already disabled.',
            server_metrics: { queue_ms: 0, inference_ms: 1, total_server_ms: 1, model: 'local-deterministic-reasoner' },
          };
        }
      }
    }

    // 2. Check open player menu items:
    //    - Top-level menu entries ("Audio track", "Subtitles/CC") use role="menuitem" (often aria-haspopup="true")
    //    - Submenu choices ("English", "Hindi", "Off") use role="menuitemradio" / "menuitemcheckbox"
    const menuItems = elements.filter(
      el => el.visible && !el.disabled && (el.role === 'menuitemradio' || el.role === 'menuitemcheckbox' || el.role === 'menuitem')
    );

    if (menuItems.length > 0 && !wantsJustSettings) {
      // 2a. Look for target language/option ONLY among radio/checkbox choices (never top-level "Subtitles/CC English" rows)
      if (targetOption) {
        const optionChoices = menuItems.filter(
          el =>
            (el.role === 'menuitemradio' || el.role === 'menuitemcheckbox') &&
            el.attributes?.aria_haspopup !== 'true'
        );
        // Prefer exact / non-auto-generated match first
        const findMatchingOption = (pool: DOMElement[]) => {
          const exact = pool.find(el => {
            const t = `${el.text} ${el.aria_label || ''}`.toLowerCase().trim();
            if (targetOption === 'off') return t === 'off';
            return t === targetOption || (t.includes(targetOption) && !t.includes('auto-generated') && !t.includes('auto-translate'));
          });
          if (exact) return exact;
          return pool.find(el => {
            const t = `${el.text} ${el.aria_label || ''}`.toLowerCase();
            if (targetOption === 'off') return /\boff\b/.test(t);
            return t.includes(targetOption);
          });
        };
        const optionEl = findMatchingOption(optionChoices);
        if (optionEl) {
          return {
            protocol_version: PROTOCOL_VERSION,
            request_id: requestId,
            status: 'ok',
            action: {
              type: 'click',
              target: {
                element_id: optionEl.id,
                bbox: optionEl.bbox,
                selector_hint: `[data-agent-id='${optionEl.id}']`,
                text_hint: (optionEl.text || optionEl.aria_label || optionEl.id).slice(0, 50),
              },
              arguments: {},
              confidence: 0.96,
              requires_confirmation: false,
            },
            next_observation: hasMoreSteps,
            explanation: `Local reasoner selected player option "${(optionEl.text || optionEl.aria_label || optionEl.id).slice(0, 40)}".`,
            server_metrics: { queue_ms: 0, inference_ms: 2, total_server_ms: 2, model: 'local-deterministic-reasoner' },
          };
        }
      }

      // 2b. Click submenu row ("Audio track" or "Subtitles/CC") and observe submenu on next step
      const topMenuRows = menuItems.filter(el => el.role === 'menuitem');
      const submenuEl = topMenuRows.find(el => {
        const t = `${el.text} ${el.aria_label || ''}`.toLowerCase();
        if (wantsAudio && t.includes('audio')) return true;
        if (wantsSubtitles && (t.includes('subtitle') || t.includes('caption') || /\bcc\b/.test(t))) return true;
        return false;
      });
      if (submenuEl) {
        return {
          protocol_version: PROTOCOL_VERSION,
          request_id: requestId,
          status: 'ok',
          action: {
            type: 'click',
            target: {
              element_id: submenuEl.id,
              bbox: submenuEl.bbox,
              selector_hint: `[data-agent-id='${submenuEl.id}']`,
              text_hint: (submenuEl.text || submenuEl.aria_label || submenuEl.id).slice(0, 50),
            },
            arguments: {},
            confidence: 0.95,
            requires_confirmation: false,
          },
          next_observation: Boolean(targetOption) || hasMoreSteps,
          explanation: `Local reasoner opened player menu "${(submenuEl.text || submenuEl.aria_label || submenuEl.id).slice(0, 40)}".`,
          server_metrics: { queue_ms: 0, inference_ms: 2, total_server_ms: 2, model: 'local-deterministic-reasoner' },
        };
      }

      // 2c. If Settings menu is already open but requested submenu (e.g. Audio track on a single-track video) does not exist, stop safely
      if (topMenuRows.length > 0 && (wantsAudio || wantsSubtitles)) {
        return {
          protocol_version: PROTOCOL_VERSION,
          request_id: requestId,
          status: 'ok',
          action: {
            type: 'observe',
            target: { element_id: topMenuRows[0].id, bbox: topMenuRows[0].bbox, selector_hint: '', text_hint: 'Option unavailable' },
            arguments: {},
            confidence: 1.0,
            requires_confirmation: false,
          },
          next_observation: false,
          explanation: `Requested ${wantsAudio ? 'Audio track' : 'Subtitles/CC'} menu is not available on this video.`,
          server_metrics: { queue_ms: 0, inference_ms: 1, total_server_ms: 1, model: 'local-deterministic-reasoner' },
        };
      }
    }

    // 3. Open the Video Player Settings button (prefer player_control over top-right account Settings)
    const playerSettingsBtn = elements.find(
      el =>
        el.visible &&
        !el.disabled &&
        (el.attributes?.player_role === 'settings' ||
          (el.attributes?.player_control === 'true' && /settings/i.test(el.aria_label || el.text || '')))
    );
    if (playerSettingsBtn) {
      const needsSubmenuFollowUp = wantsAudio || wantsSubtitles;
      return {
        protocol_version: PROTOCOL_VERSION,
        request_id: requestId,
        status: 'ok',
        action: {
          type: 'click',
          target: {
            element_id: playerSettingsBtn.id,
            bbox: playerSettingsBtn.bbox,
            selector_hint: `[data-agent-id='${playerSettingsBtn.id}']`,
            text_hint: (playerSettingsBtn.aria_label || 'Player Settings').slice(0, 50),
          },
          arguments: {},
          confidence: 0.96,
          requires_confirmation: false,
        },
        next_observation: needsSubmenuFollowUp || hasMoreSteps,
        explanation: 'Local reasoner clicked the video player Settings button.',
        server_metrics: { queue_ms: 0, inference_ms: 2, total_server_ms: 2, model: 'local-deterministic-reasoner' },
      };
    }
  }

  // Play / watch / open first or latest video / search result
  const isPlayOrResultGoal = /\b(?:play|watch)\b/i.test(goalLower) || /\b(?:latest|first|top)\s+(?:video|result|product|item|link)\b/i.test(goalLower);
  if (isPlayOrResultGoal) {
    const contextWords = taskGoal
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !['open', 'find', 'search', 'play', 'watch', 'latest', 'first', 'video', 'the', 'and', 'then', 'youtube', 'com'].includes(w));

    let bestVideoEl: DOMElement | null = null;
    let bestVideoScore = 0;
    const navLabels = new Set(['home', 'shorts', 'subscriptions', 'you', 'history', 'sign in', 'skip navigation', 'explore', 'trending']);

    for (const el of elements) {
      if (!el.visible || el.disabled) continue;
      if (el.tag !== 'a' && el.role !== 'link') continue;
      const textLower = (el.text || '').toLowerCase().trim();
      const ariaLower = (el.aria_label || '').toLowerCase();
      const idLower = (el.id || '').toLowerCase();
      const hrefHint = (el.attributes?.href_hint || '').toLowerCase();
      if (navLabels.has(textLower)) continue;

      let vScore = 0;
      if (idLower === 'video-title' || idLower.includes('video-title')) vScore += 120;
      if (hrefHint.startsWith('/watch')) vScore += 120;
      if (/\b(?:views?|ago|minutes?|seconds?|hours?|streamed)\b/i.test(ariaLower)) vScore += 45;
      if (textLower.length >= 10) vScore += 25;
      for (const cw of contextWords) {
        if (textLower.includes(cw) || ariaLower.includes(cw)) vScore += 35;
      }

      if (vScore > bestVideoScore) {
        bestVideoScore = vScore;
        bestVideoEl = el;
      }
    }

    if (bestVideoEl && bestVideoScore >= 60) {
      return {
        protocol_version: PROTOCOL_VERSION,
        request_id: requestId,
        status: 'ok',
        action: {
          type: 'click',
          target: {
            element_id: bestVideoEl.id,
            bbox: bestVideoEl.bbox,
            selector_hint: `[data-agent-id='${bestVideoEl.id}']`,
            text_hint: (bestVideoEl.text || bestVideoEl.aria_label || bestVideoEl.id).slice(0, 50),
          },
          arguments: {},
          confidence: 0.94,
          requires_confirmation: false,
        },
        next_observation: hasMoreSteps,
        explanation: `Local reasoner opening matched result "${(bestVideoEl.text || bestVideoEl.aria_label || bestVideoEl.id).slice(0, 40)}".`,
        server_metrics: { queue_ms: 0, inference_ms: 2, total_server_ms: 2, model: 'local-deterministic-reasoner' },
      };
    }
  }

  // Scroll commands
  if (/\bscroll\b/i.test(goalLower)) {
    const isUp = /\bup\b|\btop\b/i.test(goalLower);
    const isLeft = /\bleft\b/i.test(goalLower);
    const isRight = /\bright\b/i.test(goalLower);
    const deltaY = isUp ? -0.75 : (isLeft || isRight ? 0 : 0.75);
    const deltaX = isLeft ? -0.5 : (isRight ? 0.5 : 0);
    const targetEl = elements.find(el => el.visible) || elements[0];
    if (targetEl) {
      return {
        protocol_version: PROTOCOL_VERSION,
        request_id: requestId,
        status: 'ok',
        action: {
          type: 'scroll',
          target: {
            element_id: targetEl.id,
            bbox: targetEl.bbox,
            selector_hint: `[data-agent-id='${targetEl.id}']`,
            text_hint: 'page scroll',
          },
          arguments: { delta_x: deltaX, delta_y: deltaY },
          confidence: 0.92,
          requires_confirmation: false,
        },
        next_observation: hasMoreSteps,
        explanation: `Local reasoner scrolling page (${deltaX}, ${deltaY}).`,
        server_metrics: { queue_ms: 0, inference_ms: 2, total_server_ms: 2, model: 'local-deterministic-reasoner' },
      };
    }
  }

  // Scored keyword matching across visible interactive elements (text, aria_label, placeholder, name, id)
  const isTypeGoal = /\b(?:type|enter|write|fill|put|set|input|search|find)\b/i.test(goalLower);
  const fillReq = isTypeGoal ? extractFillRequest(effectiveGoal) : null;
  const matchQuery = fillReq?.fieldHint || goalLower;
  const compactGoal = matchQuery.replace(/\s+/g, '');
  const goalWords = matchQuery
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !['the', 'and', 'for', 'into', 'with', 'click', 'press', 'tap', 'open', 'type', 'enter', 'write', 'fill', 'put', 'set', 'button', 'link', 'field', 'input', 'box', 'as', 'to', 'in', 'on', 'a', 'an'].includes(w));

  let bestEl: DOMElement | null = null;
  let bestScore = 0;

  for (const el of elements) {
    if (!el.visible || el.disabled) continue;
    const idLower = (el.id || '').toLowerCase();
    const textLower = (el.text || '').toLowerCase();
    const ariaLower = (el.aria_label || '').toLowerCase();
    const nameLower = (el.attributes?.name || '').toLowerCase();
    const placeholderLower = (el.attributes?.placeholder || '').toLowerCase();
    const inputTypeLower = (el.input_type || '').toLowerCase();
    const combined = `${idLower} ${textLower} ${ariaLower} ${nameLower} ${placeholderLower} ${inputTypeLower}`;
    const compactCombined = combined.replace(/\s+/g, '');

    let score = 0;
    if (textLower && matchQuery.includes(textLower)) score += 100;
    if (ariaLower && matchQuery.includes(ariaLower)) score += 90;
    if (placeholderLower && matchQuery.includes(placeholderLower)) score += 85;
    if (nameLower && matchQuery.includes(nameLower)) score += 80;
    if (idLower && matchQuery.includes(idLower)) score += 75;

    for (const w of goalWords) {
      if (textLower.includes(w)) score += 35;
      if (ariaLower.includes(w)) score += 30;
      if (placeholderLower.includes(w) || nameLower.includes(w)) score += 28;
      if (inputTypeLower === w) score += 40;
      if (idLower.includes(w)) score += 20;
      if (compactCombined.includes(w)) score += 18;
    }
    if (compactGoal && textLower && compactGoal.includes(textLower.replace(/\s+/g, ''))) {
      score += 50;
    }

    const isTextbox = el.role === 'textbox' || el.tag === 'input' || el.tag === 'textarea';
    if (isTypeGoal && isTextbox) {
      if (score > 0) score += 35;
      else if (goalWords.length === 0) score += 5; // Fallback to first visible textbox if user just said e.g. fill "hello"
    }
    if (!isTypeGoal && (el.role === 'button' || el.tag === 'button' || el.tag === 'a') && score > 0) {
      score += 15;
    }

    if (score > bestScore) {
      bestScore = score;
      bestEl = el;
    }
  }

  if (bestEl && bestScore > 0) {
    const el = bestEl;
    const isTextbox = el.role === 'textbox' || el.tag === 'input' || el.tag === 'textarea';
    const actionType: ActionType = (isTextbox && isTypeGoal) ? 'type' : 'click';
    const args: Record<string, unknown> = {};
    if (actionType === 'type') {
      args.text = fillReq?.value || extractTextFromGoal(effectiveGoal) || 'Artificial Intelligence';
      const isSearch =
        goalLower.includes('search') ||
        goalLower.includes('find') ||
        el.input_type === 'search' ||
        (el.id || '').toLowerCase().includes('search');
      if (isSearch) args.press_enter = true;
    }

    return {
      protocol_version: PROTOCOL_VERSION,
      request_id: requestId,
      status: 'ok',
      action: {
        type: actionType,
        target: {
          element_id: el.id,
          bbox: el.bbox,
          selector_hint: `[data-agent-id='${el.id}']`,
          text_hint: (el.text || el.aria_label || el.id).slice(0, 50),
        },
        arguments: args,
        confidence: 0.95,
        requires_confirmation: el.id === 'download-report',
      },
      next_observation: hasMoreSteps,
      explanation: actionType === 'type'
        ? `Local reasoner typed "${args.text}" into ${el.id}${args.press_enter ? ' and submitted search' : ''}.`
        : `Local reasoner matched element "${(el.text || el.aria_label || el.id).slice(0, 30)}"`,
      server_metrics: {
        queue_ms: 0,
        inference_ms: 2,
        total_server_ms: 2,
        model: 'local-deterministic-reasoner',
      },
    };
  }

  const firstButton = elements.find(
    el => (el.role === 'button' || el.tag === 'button') && el.visible && !el.disabled
  );
  if (firstButton) {
    return {
      protocol_version: PROTOCOL_VERSION,
      request_id: requestId,
      status: 'ok',
      action: {
        type: 'click',
        target: {
          element_id: firstButton.id,
          bbox: firstButton.bbox,
          selector_hint: `[data-agent-id='${firstButton.id}']`,
          text_hint: firstButton.text.slice(0, 50),
        },
        arguments: {},
        confidence: 0.85,
        requires_confirmation: firstButton.id === 'download-report',
      },
      next_observation: hasMoreSteps,
      explanation: `Local reasoner default: clicking "${firstButton.text.slice(0, 30)}"`,
      server_metrics: {
        queue_ms: 0,
        inference_ms: 2,
        total_server_ms: 2,
        model: 'local-deterministic-reasoner',
      },
    };
  }

  return {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    status: 'ok',
    action: {
      type: 'observe',
      target: {
        element_id: 'none',
        bbox: { x: 0, y: 0, w: 0, h: 0 },
        selector_hint: '',
        text_hint: '',
      },
      arguments: {},
      confidence: 1.0,
      requires_confirmation: false,
    },
    next_observation: false,
    explanation: 'No actionable elements found. Observing.',
    server_metrics: {
      queue_ms: 0,
      inference_ms: 1,
      total_server_ms: 1,
      model: 'local-deterministic-reasoner',
    },
  };
}

// ─── Navigation & URL Resolution Helpers ───

const KNOWN_SITES: Record<string, string> = {
  google: 'https://www.google.com',
  youtube: 'https://www.youtube.com',
  wikipedia: 'https://www.wikipedia.org',
  wiki: 'https://www.wikipedia.org',
  github: 'https://github.com',
  instagram: 'https://www.instagram.com',
  facebook: 'https://www.facebook.com',
  twitter: 'https://x.com',
  x: 'https://x.com',
  reddit: 'https://www.reddit.com',
  linkedin: 'https://www.linkedin.com',
  amazon: 'https://www.amazon.com',
  gmail: 'https://mail.google.com',
  chatgpt: 'https://chatgpt.com',
  claude: 'https://claude.ai',
  duckduckgo: 'https://duckduckgo.com',
  bing: 'https://www.bing.com',
  stackoverflow: 'https://stackoverflow.com',
  netflix: 'https://www.netflix.com',
  spotify: 'https://open.spotify.com',
  whatsapp: 'https://web.whatsapp.com',
  discord: 'https://discord.com',
  notion: 'https://www.notion.so',
  medium: 'https://medium.com',
};

export function isInternalBrowserUrl(url: string): boolean {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('moz-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:')
  );
}

function isSafeHttpUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export interface NavigationPlan {
  url: string;
  navOnly: boolean;
}

export function resolveNavigationTarget(goal: string, onInternalPage: boolean): NavigationPlan | null {
  const trimmed = goal.trim();
  if (!trimmed) return null;
  if (/\b(?:javascript|data|vbscript|file):/i.test(trimmed)) return null;

  const hasFollowUpAction =
    /\b(and\s+(?:click|type|enter|search|find|download|scroll|submit|fill|press|select|open)|then\s+|download\b|click\b|submit\b)\b/i.test(trimmed) ||
    /\b(?:search|find|look\s+up|query)\s+(?:for\s+)?["']?[^"']+/i.test(trimmed);

  // 1. Explicit http(s):// URL anywhere in goal
  const explicitUrlMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  if (explicitUrlMatch) {
    const safe = isSafeHttpUrl(explicitUrlMatch[0]);
    if (safe) {
      const pureNav = /^(?:open|go\s+to|visit|navigate\s+to|launch|load)\s+https?:\/\/[^\s]+$/i.test(trimmed);
      return { url: safe, navOnly: pureNav || !hasFollowUpAction };
    }
  }

  // 2. Domain name (e.g., youtube.com, docs.python.org, example.co.in/path)
  const navVerbPrefix = /\b(?:open|go\s+to|visit|navigate\s+to|launch|load)\b/i.test(trimmed);
  const domainMatch = trimmed.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|dev|gov|edu|in|co|uk|app|xyz|me|info)(?:\/[^\s"'<>]*)?)\b/i);
  if (domainMatch && (navVerbPrefix || onInternalPage)) {
    const safe = isSafeHttpUrl(`https://${domainMatch[1]}`);
    if (safe) {
      const pureNav = /^(?:open|go\s+to|visit|navigate\s+to|launch|load)\s+[a-z0-9.-]+(?:\/[^\s]*)?$/i.test(trimmed);
      return { url: safe, navOnly: pureNav || !hasFollowUpAction };
    }
  }

  // 3. Explicit navigation command to a named site (e.g. "open youtube", "go to wikipedia")
  const namedNavMatch = trimmed.match(/^(?:please\s+)?(?:open|go\s+to|visit|navigate\s+to|launch|load)\s+([a-z0-9-]{2,40})(?:\s|,|$)/i);
  if (namedNavMatch) {
    const siteKey = namedNavMatch[1].toLowerCase();
    const mapped = KNOWN_SITES[siteKey];
    if (mapped) {
      return { url: mapped, navOnly: !hasFollowUpAction };
    }
    // On an internal tab (chrome://newtab/), treat "open <word>" as https://www.<word>.com
    // (On an existing webpage, unknown single words like "open settings" should check DOM elements first!)
    if (onInternalPage) {
      const safe = isSafeHttpUrl(`https://www.${siteKey}.com`);
      if (safe) {
        return { url: safe, navOnly: !hasFollowUpAction };
      }
    }
  }

  // 4. Starting on an internal page with a search/find goal -> open Google so loop can execute search
  if (onInternalPage) {
    for (const [key, siteUrl] of Object.entries(KNOWN_SITES)) {
      if (new RegExp(`\\b${key}\\b`, 'i').test(trimmed)) {
        return { url: siteUrl, navOnly: false };
      }
    }
    if (/\b(?:search|find|google|query|look\s+up)\b/i.test(trimmed)) {
      return { url: 'https://www.google.com', navOnly: false };
    }
  }

  return null;
}

async function waitForTabReady(tabId: number, timeoutMs: number = 15_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      api.tabs.onUpdated.removeListener(onUpdated);
      // Allow content script document_end init to attach message listener
      setTimeout(resolve, 450);
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        api.tabs.onUpdated.removeListener(onUpdated);
        reject(new Error('Page load timed out after 15s.'));
      }
    }, timeoutMs);
    const onUpdated = (updatedId: number, info: any) => {
      if (updatedId === tabId && info.status === 'complete') {
        finish();
      }
    };
    api.tabs.onUpdated.addListener(onUpdated);
  });
}

async function navigateTab(tabId: number, targetUrl: string, maxSteps: number): Promise<void> {
  const parsed = new URL(targetUrl);
  api.runtime.sendMessage({
    type: 'TASK_STATUS',
    payload: { step: 0, max_steps: maxSteps, status: 'navigating', url: parsed.hostname },
    timestamp_ms: Date.now(),
  }).catch(() => {});

  const loadPromise = waitForTabReady(tabId);
  await api.tabs.update(tabId, { url: targetUrl });
  await loadPromise;

  addAuditEntry({
    id: crypto.randomUUID(),
    timestamp_ms: Date.now(),
    request_id: generateRequestId(),
    action_type: 'observe',
    target_element_id: `navigate:${parsed.hostname}`,
    confidence: 1.0,
    result: 'executed',
    risk_level: 'LOW',
  });
}

// ─── Page Scanner & Privacy HUD Flow ───

async function handleScanPage(): Promise<PrivacyHUDState> {
  const tabs = await api.tabs.query({ active: true, currentWindow: true });
  const activeTab = tabs[0] || (await api.tabs.query({ active: true }))[0];

  if (!activeTab?.id) throw new Error('No active browser tab found');

  const url = activeTab.url || '';
  if (isInternalBrowserUrl(url)) {
    throw new Error(`Browser start page (${url}). Enter a website or task such as "open wikipedia.org" to begin.`);
  }

  const domResult = await requestDOMExtraction(activeTab.id);

  const sanitizeResult = sanitizeBeforeSend({
    dom: domResult.dom_context,
    screenshot: {
      base64: '',
      info: {
        media_type: 'image/png',
        width: domResult.viewport?.width || 1280,
        height: domResult.viewport?.height || 720,
        quality: 65,
        sha256: '0'.repeat(64),
      },
      capture_ms: 0,
    },
    task: { goal: 'scan active page', allowed_actions: ['click'], max_steps: 1 },
    viewport: domResult.viewport,
    requestId: generateRequestId(),
    config,
  });

  const counts: Record<string, number> = {};
  for (const r of sanitizeResult.redactions) {
    counts[r.category] = (counts[r.category] || 0) + 1;
  }

  const hudState: PrivacyHUDState = {
    firewall_status: sanitizeResult.verified ? 'PASS' : 'BLOCKED',
    reasoner_mode: config.mock_mode ? 'Local deterministic reasoner' : 'Remote server (sanitized payload)',
    sensitive_counts: counts,
    total_sensitive: sanitizeResult.redactions.length,
    raw_dom_values_sent: 'NO',
    raw_screenshot_pixels_sent: 'NO',
    cookies_storage_passwords_sent: 'NO',
    retained_elements: domResult.retained_count ?? domResult.dom_context.elements.length,
    dropped_elements: domResult.dropped_count ?? 0,
    total_elements_scanned: domResult.total_scanned ?? domResult.dom_context.elements.length,
    last_scan_ms: Math.round(sanitizeResult.detection_ms + sanitizeResult.redaction_ms),
  };

  lastHUDState = hudState;

  api.runtime.sendMessage({
    type: 'PRIVACY_HUD_UPDATE',
    payload: hudState,
    timestamp_ms: Date.now(),
  }).catch(() => {});

  addAuditEntry({
    id: crypto.randomUUID(),
    timestamp_ms: Date.now(),
    request_id: crypto.randomUUID(),
    action_type: 'observe',
    target_element_id: 'page_scan',
    confidence: 1.0,
    result: 'executed',
    risk_level: 'LOW',
  });

  return hudState;
}

// ─── Confirmation Request ───

async function requestApproval(
  action: ActionCommand,
  riskLevel: RiskLevel,
  reason: string,
  binding?: ApprovalBinding
): Promise<boolean> {
  const approvalPayload = {
    action,
    action_type: action.type,
    risk_level: riskLevel,
    reason,
    target_label: action.target.text_hint || action.target.element_id,
    command_id: binding?.commandId,
    target_fingerprint: binding?.targetFingerprint,
    trusted_session_token: binding?.trustedSessionToken,
  };
  pendingApproval = approvalPayload;

  return new Promise((resolve) => {
    let finished = false;

    const cleanup = () => {
      finished = true;
      pendingApproval = null;
      api.runtime.onMessage.removeListener(listener);
    };

    const listener = (message: any) => {
      if (message.type === 'TASK_STOP') {
        cleanup();
        if (binding) transitionApprovalState(binding, { type: 'TIMEOUT' });
        resolve(false);
        return;
      }
      if (message.type === 'CONFIRMATION_RESPONSE') {
        cleanup();
        const payload = message.payload as any;
        if (binding) {
          const transResult = transitionApprovalState(binding, {
            type: 'SUBMIT_APPROVAL',
            message: {
              commandId: payload?.command_id || binding.commandId,
              targetFingerprint: payload?.target_fingerprint || binding.targetFingerprint,
              tabId: binding.tabId,
              confirmed: !!payload?.confirmed,
              trustedSessionToken: payload?.trusted_session_token || binding.trustedSessionToken,
            },
          });
          resolve(transResult.success && transResult.nextState === 'APPROVED');
        } else {
          resolve(!!payload?.confirmed);
        }
      }
    };

    api.runtime.onMessage.addListener(listener);

    api.runtime.sendMessage({
      type: 'CONFIRMATION_REQUEST',
      payload: approvalPayload,
      timestamp_ms: Date.now(),
    }).catch(() => {
      log('Confirmation broadcast dispatched (waiting for user approval)');
    });

    setTimeout(() => {
      if (!finished) {
        cleanup();
        if (binding) transitionApprovalState(binding, { type: 'TIMEOUT' });
        resolve(false);
      }
    }, 60_000);
  });
}

// ─── Server Transport / Local Reasoner Dispatch ───

export function containsRedactionPlaceholder(args: unknown): boolean {
  const text = typeof args === 'string' ? args : JSON.stringify(args ?? '');
  return /[\[<{]\s*(?:EMAIL|PHONE|NAME|ADDRESS|DOB|GOV_ID|FINANCIAL|HEALTH|PASSWORD|AUTH_SECRET|FACE|VEHICLE_ID|LOCATION|REDACTED)\s*[\]>}]/i.test(text);
}

export async function dispatchReasoning(
  request: AgentRequest,
  task: TaskSpec,
  overrideConfig?: ExtensionConfig,
  stepIndex: number = 0
): Promise<AgentResponse> {
  const cfg = overrideConfig || config;
  if (cfg.mock_mode) {
    await new Promise(resolve => setTimeout(resolve, 30));
    return localDeterministicReasoner(task.goal, request.dom_context.elements, request.request_id, stepIndex);
  }

  try {
    // Network boundary: refuse anything the firewall did not pass, and re-scan
    // the final (budgeted) request. A refusal falls back to the on-device reasoner.
    if (request.privacy?.verification?.passed !== true) {
      throw new Error('Privacy firewall did not verify this request; not sending');
    }
    // Page-authored element ids never leave the device; the mapping stays local
    const { request: outgoing, restore } = aliasElementIds(request);
    const residual = scanResidualPII(outgoing);
    if (residual.length > 0) {
      throw new Error(`Privacy re-scan blocked the request (${residual.slice(0, 3).join(', ')})`);
    }
    const isLocalEndpoint = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/|$)/i.test(cfg.server_endpoint || '');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), isLocalEndpoint ? 800 : 5000) : null;
    const response = await fetch(cfg.server_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(outgoing),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (timer) clearTimeout(timer);

    if (!response.ok) {
      throw new Error(`Server returned ${response.status}: ${response.statusText}`);
    }

    return restore(await response.json());
  } catch (err) {
    // Graceful offline fallback: if local/remote server is unreachable, use local on-device reasoner
    log('Remote endpoint unreachable — falling back to local deterministic reasoner', err);
    return localDeterministicReasoner(task.goal, request.dom_context.elements, request.request_id, stepIndex);
  }
}

// ─── Main Agent Loop ───

async function runAgentLoop(task: TaskSpec): Promise<void> {
  if (isRunning) {
    log('Agent loop already running');
    return;
  }

  isRunning = true;
  shouldStop = false;
  stepCount = 0;

  try {
    await loadConfig();

    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active browser tab found');
    const url = tab.url || '';
    const tabId = tab.id;
    const onInternal = isInternalBrowserUrl(url);

    // Navigate first if the goal asks to open a website or we are on an internal tab (e.g. chrome://newtab/)
    const navPlan = resolveNavigationTarget(task.goal, onInternal);
    if (navPlan) {
      log(`Navigating tab ${tabId} to ${navPlan.url}`);
      await navigateTab(tabId, navPlan.url, task.max_steps);
      if (navPlan.navOnly || shouldStop) {
        api.runtime.sendMessage({
          type: 'TASK_STATUS',
          payload: {
            step: 1,
            max_steps: task.max_steps,
            status: shouldStop ? 'stopped' : 'complete',
            request_id: currentRequestId,
          },
          timestamp_ms: Date.now(),
        }).catch(() => {});
        return;
      }
    } else if (onInternal) {
      throw new Error('Cannot inspect this internal page directly. Include a website in your goal (e.g. "open youtube.com" or "open wikipedia.org") so PrivacySight can open it first.');
    }

    let continueLoop = true;

    while (continueLoop && !shouldStop && stepCount < task.max_steps) {
      stepCount++;
      const requestId = generateRequestId();
      currentRequestId = requestId;

      log(`Step ${stepCount}/${task.max_steps}: ${requestId}`);

      api.runtime.sendMessage({
        type: 'TASK_STATUS',
        payload: { step: stepCount, max_steps: task.max_steps, status: 'capturing', request_id: requestId },
        timestamp_ms: Date.now(),
      }).catch(() => {});

      const screenshotResult = await captureScreenshot();
      const domResult = await requestDOMExtraction(tabId);

      const sanitizeResult = sanitizeBeforeSend({
        dom: domResult.dom_context,
        screenshot: screenshotResult,
        task,
        viewport: domResult.viewport,
        requestId,
        config,
      });

      const counts: Record<string, number> = {};
      for (const r of sanitizeResult.redactions) {
        counts[r.category] = (counts[r.category] || 0) + 1;
      }
      const currentHUD: PrivacyHUDState = {
        firewall_status: sanitizeResult.verified ? 'PASS' : 'BLOCKED',
        reasoner_mode: config.mock_mode ? 'Local deterministic reasoner' : 'Remote server (sanitized payload)',
        sensitive_counts: counts,
        total_sensitive: sanitizeResult.redactions.length,
        raw_dom_values_sent: 'NO',
        raw_screenshot_pixels_sent: 'NO',
        cookies_storage_passwords_sent: 'NO',
        retained_elements: domResult.retained_count ?? domResult.dom_context.elements.length,
        dropped_elements: domResult.dropped_count ?? 0,
        total_elements_scanned: domResult.total_scanned ?? domResult.dom_context.elements.length,
        last_scan_ms: Math.round(sanitizeResult.detection_ms + sanitizeResult.redaction_ms),
      };
      lastHUDState = currentHUD;

      api.runtime.sendMessage({
        type: 'PRIVACY_HUD_UPDATE',
        payload: currentHUD,
        timestamp_ms: Date.now(),
      }).catch(() => {});

      if (!sanitizeResult.verified) {
        const failedReasons = sanitizeResult.verification?.checks
          ?.filter(c => !c.passed)
          ?.map(c => `${c.name}: ${c.detail || 'failed'}`)
          ?.join('; ') || 'secret exposure blocked';
        log(`Privacy verification FAILED: ${failedReasons}`);
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: 'observe',
          target_element_id: '',
          confidence: 0,
          result: 'rejected',
          risk_level: 'HIGH',
          error_message: `Privacy verification failed: ${failedReasons}`,
        });
        throw new Error(`Privacy verification failed: ${failedReasons}`);
      }

      const preserveIds = ['download-report'];
      for (const el of sanitizeResult.payload.dom_context.elements) {
        if (el.attributes?.player_control === 'true' || el.role === 'menuitem' || el.role === 'menuitemradio') {
          preserveIds.push(el.id);
        }
      }
      const budgeted = rankAndBudgetElements(
        sanitizeResult.payload.dom_context.elements,
        sanitizeResult.payload.dom_context.page_title,
        {
          maxElements: config.max_elements || 80,
          maxPayloadBytes: 32 * 1024,
          taskGoal: task.goal,
          preserveTargetIds: preserveIds,
        }
      );

      if (budgeted.status === 'target_context_unavailable') {
        log(`Payload budget failed closed: ${budgeted.error}`);
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: 'observe',
          target_element_id: '',
          confidence: 0,
          result: 'rejected',
          risk_level: 'HIGH',
          error_message: budgeted.error || 'Target context unavailable due to payload budget',
        });
        throw new Error(budgeted.error || 'Target context unavailable');
      }

      sanitizeResult.payload.dom_context = budgeted.context;
      sanitizeResult.payload.payload_budget = {
        context_truncated: budgeted.context_truncated,
        original_element_count: budgeted.original_element_count,
        retained_element_count: budgeted.retained_element_count,
        dropped_element_count: budgeted.dropped_element_count,
        serialized_payload_bytes: budgeted.serialized_payload_bytes,
        max_payload_bytes: budgeted.max_payload_bytes,
      };

      const agentRequest: AgentRequest = sanitizeResult.payload;

      if (shouldStop) break;

      api.runtime.sendMessage({
        type: 'TASK_STATUS',
        payload: { step: stepCount, max_steps: task.max_steps, status: 'sending', request_id: requestId },
        timestamp_ms: Date.now(),
      }).catch(() => {});

      let response: AgentResponse;
      try {
        response = await dispatchReasoning(agentRequest, task, undefined, stepCount - 1);
      } catch (err) {
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: 'observe',
          target_element_id: '',
          confidence: 0,
          result: 'error',
          error_message: err instanceof Error ? err.message : String(err),
        });
        continueLoop = false;
        break;
      }

      const validation = validateAgentResponse(response);
      if (!validation.valid) {
        log('Agent response invalid', validation.errors);
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: response?.action?.type || 'observe',
          target_element_id: response?.action?.target?.element_id || '',
          confidence: response?.action?.confidence || 0,
          result: 'rejected',
          error_message: `Validation failed: ${validation.errors.join(', ')}`,
        });
        continueLoop = false;
        break;
      }

      const action = response.action;

      // A remote reasoner only sees placeholders. Until they can be swapped
      // back for real values on-device, never type one into a page.
      if (!config.mock_mode && containsRedactionPlaceholder(action.arguments)) {
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: action.type,
          target_element_id: action.target.element_id,
          confidence: action.confidence,
          result: 'rejected',
          risk_level: 'HIGH',
          error_message: 'Action text contains a redaction placeholder',
        });
        throw new Error('This step needs a masked value, which the remote reasoner cannot fill yet.');
      }

      if (!isConfidenceSufficient(action, config)) {
        log(`Low confidence: ${action.confidence} < ${config.confidence_threshold}`);
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: action.type,
          target_element_id: action.target.element_id,
          confidence: action.confidence,
          result: 'rejected',
          risk_level: 'LOW',
          error_message: `Confidence ${action.confidence} below threshold ${config.confidence_threshold}`,
        });
        continueLoop = false;
        break;
      }

      const policyResult = evaluateLocalPolicy(action);
      const riskLevel = policyResult.riskLevel;

      if (policyResult.blocked) {
        log(`Action BLOCKED by policy: ${policyResult.reason}`);
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: action.type,
          target_element_id: action.target.element_id,
          confidence: action.confidence,
          result: 'rejected',
          risk_level: 'BLOCKED',
          error_message: policyResult.reason,
        });
        continueLoop = false;
        break;
      }

      if (policyResult.requiresApproval || action.requires_confirmation) {
        log(`Approval required for ${action.type} (Risk: ${riskLevel})`);

        api.runtime.sendMessage({
          type: 'TASK_STATUS',
          payload: { step: stepCount, max_steps: task.max_steps, status: 'awaiting_confirmation', request_id: requestId },
          timestamp_ms: Date.now(),
        }).catch(() => {});

        const sessionToken = crypto.randomUUID();
        const binding = createApprovalBinding({
          commandId: requestId,
          action,
          riskLevel,
          tabId,
          trustedSessionToken: sessionToken,
        });

        const confirmed = await requestApproval(action, riskLevel, policyResult.reason, binding);

        if (!confirmed || binding.state !== 'APPROVED') {
          log('User cancelled or approval rejected');
          addAuditEntry({
            id: crypto.randomUUID(),
            timestamp_ms: Date.now(),
            request_id: requestId,
            action_type: action.type,
            target_element_id: action.target.element_id,
            confidence: action.confidence,
            result: 'rejected',
            risk_level: riskLevel,
            error_message: binding.reason || 'User cancelled action',
          });
          continueLoop = false;
          break;
        }

        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: action.type,
          target_element_id: action.target.element_id,
          confidence: action.confidence,
          result: 'confirmed',
          risk_level: riskLevel,
        });
      }

      if (action.type === 'wait' || action.type === 'observe') {
        addAuditEntry({
          id: crypto.randomUUID(),
          timestamp_ms: Date.now(),
          request_id: requestId,
          action_type: action.type,
          target_element_id: '',
          confidence: action.confidence,
          result: 'executed',
          risk_level: riskLevel,
        });
      } else {
        api.runtime.sendMessage({
          type: 'TASK_STATUS',
          payload: { step: stepCount, max_steps: task.max_steps, status: 'executing', request_id: requestId },
          timestamp_ms: Date.now(),
        }).catch(() => {});

        const execResult = await requestActionExecution(tabId, action);
        if (execResult.success) {
          log(`Action executed safely in ${execResult.execution_ms.toFixed(1)}ms`);
          addAuditEntry({
            id: crypto.randomUUID(),
            timestamp_ms: Date.now(),
            request_id: requestId,
            action_type: action.type,
            target_element_id: action.target.element_id,
            confidence: action.confidence,
            result: 'executed',
            risk_level: riskLevel,
          });
        } else {
          log(`Action execution rejected: ${execResult.error}`);
          addAuditEntry({
            id: crypto.randomUUID(),
            timestamp_ms: Date.now(),
            request_id: requestId,
            action_type: action.type,
            target_element_id: action.target.element_id,
            confidence: action.confidence,
            result: 'error',
            risk_level: riskLevel,
            error_message: execResult.error,
          });
          continueLoop = false;
        }
      }

      continueLoop = continueLoop && response.next_observation;
      if (continueLoop && action.type === 'type' && action.arguments?.press_enter === true) {
        // Give SPA search pages (e.g. YouTube, Amazon) time to render results before next step
        await new Promise(resolve => setTimeout(resolve, 1600));
      } else if (continueLoop && action.type === 'click') {
        // Give player menus or dynamic modals brief time to open before next step
        await new Promise(resolve => setTimeout(resolve, 450));
      }
    }

    log(`Agent loop complete. Steps: ${stepCount}`);
    api.runtime.sendMessage({
      type: 'TASK_STATUS',
      payload: {
        step: stepCount,
        max_steps: task.max_steps,
        status: shouldStop ? 'stopped' : 'complete',
        request_id: currentRequestId,
      },
      timestamp_ms: Date.now(),
    }).catch(() => {});
  } catch (err) {
    log('Agent loop error', err);
    api.runtime.sendMessage({
      type: 'TASK_STATUS',
      payload: {
        step: stepCount,
        max_steps: task.max_steps,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      },
      timestamp_ms: Date.now(),
    }).catch(() => {});
  } finally {
    isRunning = false;
    shouldStop = false;
    currentRequestId = null;
  }
}


// ═══════════════════════════════════════════════════════════════
// PART 2: PRIVACY SHIELD STATE, BADGE & TAB TRACKING
// ═══════════════════════════════════════════════════════════════

interface TabStats {
  url: string;
  hostname: string;
  counts: Record<string, number>;
  total: number;
  items: Array<{ category: string; masked_preview: string; field: string }>;
  masking_active: boolean;
}

interface ShieldSettings {
  enabled: boolean;
  masking: boolean;
  categories: Record<string, boolean>;
  disabled_sites: string[];
}

const tabStats = new Map<number, TabStats>();

const DEFAULT_CATEGORIES: Record<string, boolean> = {
  email: true, phone: true, government_id: true, financial: true,
  password: true, name: true, address: true, date_of_birth: true, location: true,
};

let shieldSettings: ShieldSettings = {
  enabled: true,
  masking: false,
  categories: { ...DEFAULT_CATEGORIES },
  disabled_sites: [],
};

async function loadShieldSettings(): Promise<void> {
  try {
    const stored = await api.storage.local.get(['ps_enabled', 'ps_masking', 'ps_categories', 'ps_disabled_sites']);
    shieldSettings.enabled = stored.ps_enabled ?? true;
    shieldSettings.masking = stored.ps_masking ?? false;
    shieldSettings.categories = stored.ps_categories ?? { ...DEFAULT_CATEGORIES };
    shieldSettings.disabled_sites = stored.ps_disabled_sites ?? [];
  } catch {
    log('Using default shield settings');
  }
}

async function saveShieldSettings(): Promise<void> {
  if (!api?.storage?.local) return;
  await api.storage.local.set({
    ps_enabled: shieldSettings.enabled,
    ps_masking: shieldSettings.masking,
    ps_categories: shieldSettings.categories,
    ps_disabled_sites: shieldSettings.disabled_sites,
  });
}

function updateBadge(tabId: number): void {
  if (!api?.action?.setBadgeText) return;
  const stats = tabStats.get(tabId);
  const count = stats?.total || 0;
  const text = count > 0 ? String(count) : '';

  api.action.setBadgeText({ text, tabId }).catch(() => {});
  api.action.setBadgeBackgroundColor({ color: '#3b82f6', tabId }).catch(() => {});
  api.action.setBadgeTextColor?.({ color: '#ffffff', tabId })?.catch?.(() => {});
}

async function notifyContentScript(tabId: number): Promise<void> {
  const stats = tabStats.get(tabId);
  let hostname = stats?.hostname || '';
  if (!hostname && api?.tabs?.get) {
    try {
      const tab = await api.tabs.get(tabId);
      if (tab?.url) hostname = new URL(tab.url).hostname;
    } catch {}
  }
  const siteDisabled = hostname ? shieldSettings.disabled_sites.includes(hostname) : false;

  api.tabs.sendMessage(tabId, {
    type: 'SHIELD_SETTINGS_UPDATE',
    payload: {
      enabled: shieldSettings.enabled && !siteDisabled,
      masking: shieldSettings.masking,
      categories: shieldSettings.categories,
    },
  }).catch(() => {});
}

async function getActiveTab(): Promise<{ id: number; url: string; hostname: string } | null> {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return null;
    let hostname = '';
    try { if (tab.url) hostname = new URL(tab.url).hostname; } catch {}
    return { id: tab.id, url: tab.url || '', hostname };
  } catch {
    return null;
  }
}

async function broadcastShieldStatus(tabId: number): Promise<void> {
  const stats = tabStats.get(tabId);
  let hostname = stats?.hostname || '';
  let url = stats?.url || '';
  if (!hostname && api?.tabs?.get) {
    try {
      const tab = await api.tabs.get(tabId);
      url = tab?.url || '';
      if (url) hostname = new URL(url).hostname;
    } catch {}
  }

  api.runtime.sendMessage({
    type: 'STATUS_UPDATE',
    payload: {
      url,
      hostname,
      enabled: shieldSettings.enabled && !shieldSettings.disabled_sites.includes(hostname),
      global_enabled: shieldSettings.enabled,
      masking: shieldSettings.masking,
      counts: stats?.counts || {},
      total: stats?.total || 0,
      items: stats?.items || [],
      categories: shieldSettings.categories,
    },
  }).catch(() => {});
}


// ═══════════════════════════════════════════════════════════════
// PART 3: UNIFIED MESSAGE ROUTER & LIFECYCLE
// ═══════════════════════════════════════════════════════════════

if (api?.runtime?.onMessage) {
  api.runtime.onMessage.addListener(
    (message: any, sender: any, sendResponse: (resp?: any) => void) => {
      const tabId = sender.tab?.id;

      switch (message.type) {
        // ─── Built-in Agent Messages ───
        case 'SCAN_PAGE': {
          handleScanPage()
            .then(hud => sendResponse({ ok: true, hud }))
            .catch(err => sendResponse({ ok: false, error: err.message }));
          return true;
        }

        case 'TASK_START': {
          const task = message.payload as TaskSpec;
          runAgentLoop(task).catch(err => log('Unhandled error in agent loop', err));
          sendResponse({ ok: true });
          return true;
        }

        case 'TASK_STOP': {
          shouldStop = true;
          sendResponse({ ok: true });
          return true;
        }

        case 'AGENT_SETTINGS_UPDATE':
        case 'SETTINGS_UPDATE': {
          const updates = message.payload as Partial<ExtensionConfig>;
          saveConfig(updates).then(() => sendResponse({ ok: true }));
          return true;
        }

        case 'AUDIT_LOG_ENTRY': {
          sendResponse({ entries: auditLog });
          return true;
        }

        case 'GET_ACTIVE_TASK': {
          sendResponse({
            isRunning,
            stepCount,
            pendingApproval,
            lastHUDState,
            auditLog,
          });
          return true;
        }

        // ─── Privacy Shield Messages ───
        case 'SCAN_COMPLETE': {
          if (!tabId) return;
          const p = message.payload;
          tabStats.set(tabId, {
            url: p.url,
            hostname: p.hostname,
            counts: p.counts,
            total: p.total,
            items: p.items,
            masking_active: p.masking_active,
          });
          updateBadge(tabId);
          broadcastShieldStatus(tabId);
          return;
        }

        case 'GET_STATUS': {
          (async () => {
            const active = await getActiveTab();
            if (!active) { sendResponse({}); return; }
            const stats = tabStats.get(active.id);
            const hostname = stats?.hostname || active.hostname || '';
            const url = stats?.url || active.url || '';
            sendResponse({
              url,
              hostname,
              enabled: shieldSettings.enabled && !shieldSettings.disabled_sites.includes(hostname),
              global_enabled: shieldSettings.enabled,
              masking: shieldSettings.masking,
              counts: stats?.counts || {},
              total: stats?.total || 0,
              items: stats?.items || [],
              categories: shieldSettings.categories,
            });
          })();
          return true;
        }

        case 'GET_SHIELD_SETTINGS':
        case 'GET_SETTINGS': {
          const stats = tabId ? tabStats.get(tabId) : null;
          const hostname = stats?.hostname || message.payload?.hostname || '';
          const siteDisabled = hostname ? shieldSettings.disabled_sites.includes(hostname) : false;
          sendResponse({
            enabled: shieldSettings.enabled && !siteDisabled,
            masking: shieldSettings.masking,
            categories: shieldSettings.categories,
          });
          return;
        }

        case 'TOGGLE_SITE': {
          const { hostname, enabled } = message.payload;
          if (!hostname) return;
          if (enabled) {
            shieldSettings.disabled_sites = shieldSettings.disabled_sites.filter(h => h !== hostname);
          } else if (!shieldSettings.disabled_sites.includes(hostname)) {
            shieldSettings.disabled_sites.push(hostname);
          }
          saveShieldSettings();
          (async () => {
            const tabs = await api.tabs.query({});
            for (const tab of tabs) {
              if (tab.id) {
                const ts = tabStats.get(tab.id);
                let tabHost = ts?.hostname || '';
                if (!tabHost && tab.url) {
                  try { tabHost = new URL(tab.url).hostname; } catch {}
                }
                if (tabHost === hostname) notifyContentScript(tab.id);
              }
            }
            const active = await getActiveTab();
            if (active) broadcastShieldStatus(active.id);
          })();
          return;
        }

        case 'TOGGLE_SHIELD_GLOBAL': {
          shieldSettings.enabled = !!message.payload?.enabled;
          saveShieldSettings();
          (async () => {
            const tabs = await api.tabs.query({});
            for (const tab of tabs) {
              if (tab.id) notifyContentScript(tab.id);
            }
            const active = await getActiveTab();
            if (active) broadcastShieldStatus(active.id);
          })();
          return;
        }

        case 'TOGGLE_MASKING': {
          shieldSettings.masking = !!message.payload?.enabled;
          saveShieldSettings();
          (async () => {
            const tabs = await api.tabs.query({});
            for (const tab of tabs) {
              if (tab.id) notifyContentScript(tab.id);
            }
            const active = await getActiveTab();
            if (active) broadcastShieldStatus(active.id);
          })();
          return;
        }

        case 'TOGGLE_CATEGORY': {
          const { category, enabled } = message.payload;
          shieldSettings.categories[category] = enabled;
          saveShieldSettings();
          (async () => {
            const tabs = await api.tabs.query({});
            for (const tab of tabs) {
              if (tab.id) notifyContentScript(tab.id);
            }
            const active = await getActiveTab();
            if (active) broadcastShieldStatus(active.id);
          })();
          return;
        }

        default:
          return false;
      }
    }
  );
}

// ─── Tab Lifecycle ───

if (api?.tabs) {
  api.tabs.onActivated.addListener(async (info: any) => {
    updateBadge(info.tabId);
    broadcastShieldStatus(info.tabId);
  });

  api.tabs.onUpdated.addListener((tabId: number, changeInfo: any) => {
    if (changeInfo.status === 'complete') {
      updateBadge(tabId);
    }
    if (changeInfo.url) {
      tabStats.delete(tabId);
      updateBadge(tabId);
    }
  });

  api.tabs.onRemoved.addListener((tabId: number) => {
    tabStats.delete(tabId);
  });
}

if (api?.runtime?.onInstalled) {
  api.runtime.onInstalled.addListener(async () => {
    await saveShieldSettings();
    log('Installed with default agent + shield settings');
  });
}

if (api?.storage) {
  Promise.all([loadConfig(), loadShieldSettings()]).then(() => {
    log('Background service worker ready — built-in agent + privacy shield active');
  });
}
