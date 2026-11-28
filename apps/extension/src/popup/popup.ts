// ─── apps/extension/src/popup/popup.ts ───
// Popup UI:
// 1. Built-in Agent controls (task goal, run/stop, confirmation, settings, audit log)
// 2. Privacy Shield controls (masking toggle, detected PII count, per-site toggle)

import type {
  TaskSpec,
  ActionType,
  AuditLogEntry,
  ExtensionConfig,
} from '@sih26171/protocol';
import { ALLOWED_ACTION_TYPES, DEFAULT_CONFIG } from '@sih26171/protocol';

const api = (globalThis as any).chrome || (globalThis as any).browser;

const CATEGORY_LABELS: Record<string, string> = {
  email: 'Email',
  phone: 'Phone',
  government_id: 'Government ID',
  financial: 'Financial',
  password: 'Password',
  name: 'Name',
  address: 'Address',
  date_of_birth: 'Date of birth',
  location: 'Location',
};

// ─── DOM Elements ───
const statusDot = document.getElementById('status-dot') as HTMLElement;
const tabAgent = document.getElementById('tab-agent') as HTMLButtonElement;
const tabShield = document.getElementById('tab-shield') as HTMLButtonElement;
const panelAgent = document.getElementById('panel-agent') as HTMLElement;
const panelShield = document.getElementById('panel-shield') as HTMLElement;
const psTabBadge = document.getElementById('ps-tab-badge') as HTMLElement;

// Agent DOM
const taskGoalEl = document.getElementById('task-goal') as HTMLTextAreaElement;
const maxStepsEl = document.getElementById('max-steps') as HTMLInputElement;
const runBtn = document.getElementById('run-btn') as HTMLButtonElement;
const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement;
const statusSection = document.getElementById('status-section') as HTMLElement;
const statusText = document.getElementById('status-text') as HTMLElement;
const stepCounter = document.getElementById('step-counter') as HTMLElement;
const progressFill = document.getElementById('progress-fill') as HTMLElement;
const confirmationSection = document.getElementById('confirmation-section') as HTMLElement;
const confirmationText = document.getElementById('confirmation-text') as HTMLElement;
const confirmYes = document.getElementById('confirm-yes') as HTMLButtonElement;
const confirmNo = document.getElementById('confirm-no') as HTMLButtonElement;
const serverEndpoint = document.getElementById('server-endpoint') as HTMLInputElement;
const mockModeEl = document.getElementById('mock-mode') as HTMLInputElement;
const confidenceThreshold = document.getElementById('confidence-threshold') as HTMLInputElement;
const confidenceValue = document.getElementById('confidence-value') as HTMLElement;
const saveSettingsBtn = document.getElementById('save-settings') as HTMLButtonElement;
const logCountEl = document.getElementById('log-count') as HTMLElement;
const auditLogEl = document.getElementById('audit-log') as HTMLElement;

// Shield DOM
const psTotalEl = document.getElementById('ps-total') as HTMLElement;
const psCategoriesEl = document.getElementById('ps-categories') as HTMLElement;
const psMaskingToggle = document.getElementById('ps-masking-toggle') as HTMLInputElement;
const psMaskingPill = document.getElementById('ps-masking-pill') as HTMLElement;
const psSiteToggle = document.getElementById('ps-toggle') as HTMLInputElement;
const psSitePill = document.getElementById('ps-site-pill') as HTMLElement;
const psHostnameEl = document.getElementById('ps-hostname') as HTMLElement;

const openSidepanel = document.getElementById('open-sidepanel') as HTMLAnchorElement;

// ─── State ───
let currentHostname = '';
let activeConfirmationPayload: {
  command_id?: string;
  target_fingerprint?: string;
  trusted_session_token?: string;
} | null = null;

function escapeHtml(text: string): string {
  const d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

// ─── Tabs ───
function switchTab(mode: 'agent' | 'shield'): void {
  const isAgent = mode === 'agent';
  tabAgent.classList.toggle('active', isAgent);
  tabShield.classList.toggle('active', !isAgent);
  tabAgent.setAttribute('aria-selected', String(isAgent));
  tabShield.setAttribute('aria-selected', String(!isAgent));
  panelAgent.classList.toggle('hidden', !isAgent);
  panelShield.classList.toggle('hidden', isAgent);
}

tabAgent.addEventListener('click', () => switchTab('agent'));
tabShield.addEventListener('click', () => switchTab('shield'));

// ─── Agent Logic ───
async function loadAgentSettings(): Promise<void> {
  try {
    const stored = await api.storage.local.get('agent_config');
    const cfg = { ...DEFAULT_CONFIG, ...(stored.agent_config || {}) };
    serverEndpoint.value = cfg.server_endpoint;
    mockModeEl.checked = cfg.mock_mode;
    confidenceThreshold.value = String(Math.round(cfg.confidence_threshold * 100));
    confidenceValue.textContent = cfg.confidence_threshold.toFixed(2);
  } catch {}
}

runBtn.addEventListener('click', () => {
  const goal = taskGoalEl.value.trim();
  if (!goal) {
    taskGoalEl.focus();
    return;
  }

  const task: TaskSpec = {
    goal,
    allowed_actions: [...ALLOWED_ACTION_TYPES] as ActionType[],
    max_steps: parseInt(maxStepsEl.value, 10) || 5,
  };

  runBtn.disabled = true;
  stopBtn.disabled = false;
  statusSection.style.display = 'block';
  statusText.textContent = 'Starting...';

  api.runtime.sendMessage({
    type: 'TASK_START',
    payload: task,
    timestamp_ms: Date.now(),
  }).catch(() => {});
});

stopBtn.addEventListener('click', () => {
  runBtn.disabled = false;
  stopBtn.disabled = true;
  statusText.textContent = 'Stopped';
  api.runtime.sendMessage({ type: 'TASK_STOP', timestamp_ms: Date.now() }).catch(() => {});
});

confidenceThreshold.addEventListener('input', () => {
  const val = parseInt(confidenceThreshold.value, 10) / 100;
  confidenceValue.textContent = val.toFixed(2);
});

saveSettingsBtn.addEventListener('click', () => {
  const updates: Partial<ExtensionConfig> = {
    server_endpoint: serverEndpoint.value,
    mock_mode: mockModeEl.checked,
    confidence_threshold: parseInt(confidenceThreshold.value, 10) / 100,
  };

  api.runtime.sendMessage({
    type: 'AGENT_SETTINGS_UPDATE',
    payload: updates,
    timestamp_ms: Date.now(),
  }).catch(() => {});

  saveSettingsBtn.textContent = 'Saved';
  setTimeout(() => { saveSettingsBtn.textContent = 'Save Settings'; }, 1500);
});

function renderLogEntry(entry: AuditLogEntry): void {
  const div = document.createElement('div');
  div.className = 'log-entry';
  div.style.display = 'grid';
  div.style.gridTemplateColumns = 'repeat(5, 1fr)';

  const time = new Date(entry.timestamp_ms).toLocaleTimeString();
  const resultClass = `result-${entry.result}`;

  div.innerHTML = `
    <span>${escapeHtml(time)}</span>
    <span>${escapeHtml(entry.action_type)}</span>
    <span>${escapeHtml(entry.target_element_id || '-')}</span>
    <span class="result-badge ${resultClass}">${escapeHtml(entry.result)}</span>
    <span>${entry.confidence.toFixed(2)}</span>
    ${entry.error_message ? `<div style="grid-column: 1 / -1; font-size: 11px; color: var(--negative); margin-top: 3px; word-break: break-word;">Error: ${escapeHtml(entry.error_message)}</div>` : ''}
  `;

  auditLogEl.prepend(div);
  logCountEl.textContent = String(parseInt(logCountEl.textContent || '0', 10) + 1);
}

confirmYes.addEventListener('click', () => {
  api.runtime.sendMessage({
    type: 'CONFIRMATION_RESPONSE',
    payload: {
      confirmed: true,
      command_id: activeConfirmationPayload?.command_id,
      target_fingerprint: activeConfirmationPayload?.target_fingerprint,
      trusted_session_token: activeConfirmationPayload?.trusted_session_token,
    },
    timestamp_ms: Date.now(),
  }).catch(() => {});
  confirmationSection.style.display = 'none';
  activeConfirmationPayload = null;
});

confirmNo.addEventListener('click', () => {
  api.runtime.sendMessage({
    type: 'CONFIRMATION_RESPONSE',
    payload: {
      confirmed: false,
      command_id: activeConfirmationPayload?.command_id,
      target_fingerprint: activeConfirmationPayload?.target_fingerprint,
      trusted_session_token: activeConfirmationPayload?.trusted_session_token,
    },
    timestamp_ms: Date.now(),
  }).catch(() => {});
  confirmationSection.style.display = 'none';
  activeConfirmationPayload = null;
});

// ─── Privacy Shield Logic ───
function updatePill(pill: HTMLElement | null, active: boolean): void {
  if (!pill) return;
  pill.textContent = active ? 'ON' : 'OFF';
  pill.className = active ? 'state-pill on' : 'state-pill';
}

function renderShieldStatus(status: any): void {
  const enabled = status.enabled ?? true;
  const total = status.total ?? 0;
  const counts = status.counts || {};
  const masking = status.masking ?? false;
  currentHostname = status.hostname || '';

  statusDot.className = enabled ? 'status-dot' : 'status-dot off';
  psSiteToggle.checked = enabled;
  psMaskingToggle.checked = masking;
  updatePill(psMaskingPill, masking);
  updatePill(psSitePill, enabled);
  psHostnameEl.textContent = currentHostname || 'Current page';
  psTotalEl.textContent = String(total);
  psTabBadge.textContent = String(total);

  const entries = Object.entries(counts).filter(([, v]) => (v as number) > 0);
  if (entries.length === 0) {
    psCategoriesEl.innerHTML = '<div class="empty-hint">No sensitive data detected</div>';
  } else {
    psCategoriesEl.innerHTML = entries.map(([cat, count]) => `
      <div class="cat-row">
        <span class="cat-name">${escapeHtml(CATEGORY_LABELS[cat] || cat)}</span>
        <span class="cat-count">${count}</span>
      </div>
    `).join('');
  }
}

psSiteToggle.addEventListener('change', () => {
  updatePill(psSitePill, psSiteToggle.checked);
  api.runtime.sendMessage({
    type: 'TOGGLE_SITE',
    payload: { hostname: currentHostname, enabled: psSiteToggle.checked },
  }).catch(() => {});
});

psMaskingToggle.addEventListener('change', () => {
  updatePill(psMaskingPill, psMaskingToggle.checked);
  api.runtime.sendMessage({
    type: 'TOGGLE_MASKING',
    payload: { enabled: psMaskingToggle.checked },
  }).catch(() => {});
});

// ─── Open Dashboard (Side Panel) ───
openSidepanel.addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    if (api.sidePanel?.open) {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (tab?.id) {
        await api.sidePanel.open({ tabId: tab.id });
        window.close();
        return;
      }
      const win = await api.windows?.getCurrent?.();
      if (win?.id) {
        await api.sidePanel.open({ windowId: win.id });
        window.close();
        return;
      }
    } else if (api.sidebarAction?.open) {
      await api.sidebarAction.open();
      window.close();
    }
  } catch (err) {
    console.log('[PrivacySight] Could not open dashboard:', err);
  }
});

// ─── Live Message Listener ───
api.runtime.onMessage.addListener((message: any) => {
  switch (message.type) {
    case 'STATUS_UPDATE':
      renderShieldStatus(message.payload);
      break;

    case 'TASK_STATUS': {
      const p = message.payload as any;
      statusSection.style.display = 'block';
      const labels: Record<string, string> = {
        navigating: `Opening ${p.url || 'website'}...`,
        capturing: 'Capturing page...',
        sending: 'Evaluating locally...',
        executing: 'Executing action...',
        awaiting_confirmation: 'Awaiting confirmation...',
        needs_user_input: 'Needs user input',
        stopped: 'Stopped',
        complete: 'Complete',
        error: `Error: ${p.error || ''}`,
      };
      statusText.textContent = labels[p.status] || p.status;
      stepCounter.textContent = `${p.step}/${p.max_steps}`;
      progressFill.style.width = `${(p.step / Math.max(1, p.max_steps)) * 100}%`;

      if (p.status === 'complete' || p.status === 'error' || p.status === 'stopped') {
        runBtn.disabled = false;
        stopBtn.disabled = true;
      }
      break;
    }

    case 'CONFIRMATION_REQUEST': {
      const p = message.payload as any;
      activeConfirmationPayload = {
        command_id: p.command_id,
        target_fingerprint: p.target_fingerprint,
        trusted_session_token: p.trusted_session_token,
      };
      const action = p.action || {};
      const actionType = action.type || p.action_type || 'click';
      const risk = p.risk_level || 'HIGH';
      const reason = p.reason || p.explanation || 'This action may modify state or download files.';
      const target = p.target_label || action.target?.text_hint || action.target?.element_id || '-';

      switchTab('agent');
      confirmationSection.style.display = 'block';
      confirmationText.textContent = `Action: ${actionType} on "${target}" [Risk: ${risk}] — ${reason}`;
      break;
    }

    case 'AUDIT_LOG_ENTRY':
      renderLogEntry(message.payload as AuditLogEntry);
      break;
  }
});

// ─── Init ───
loadAgentSettings();

api.runtime.sendMessage({ type: 'GET_STATUS' }, (response: any) => {
  if (!api.runtime.lastError && response) renderShieldStatus(response);
});

api.runtime.sendMessage({ type: 'GET_ACTIVE_TASK', timestamp_ms: Date.now() }, (res: any) => {
  if (api.runtime.lastError || !res) return;
  if (Array.isArray(res.auditLog)) {
    for (const entry of res.auditLog) renderLogEntry(entry);
  }
  if (res.pendingApproval) {
    const p = res.pendingApproval;
    activeConfirmationPayload = {
      command_id: p.command_id,
      target_fingerprint: p.target_fingerprint,
      trusted_session_token: p.trusted_session_token,
    };
    confirmationSection.style.display = 'block';
    confirmationText.textContent = `Action: ${p.action?.type || 'click'} on "${p.target_label}" [Risk: ${p.risk_level || 'HIGH'}] — ${p.reason}`;
    statusSection.style.display = 'block';
    statusText.textContent = 'High-risk confirmation required';
  } else if (res.isRunning) {
    statusSection.style.display = 'block';
    statusText.textContent = 'Running task...';
    stepCounter.textContent = `${res.stepCount || 1}/5`;
    runBtn.disabled = true;
    stopBtn.disabled = false;
  }
});
