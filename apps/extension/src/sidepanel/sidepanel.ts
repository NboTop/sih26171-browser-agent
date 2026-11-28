// ─── apps/extension/src/sidepanel/sidepanel.ts ───
// Side panel UI combining:
// 1. Built-in PrivacySight Agent (Page Scanner, Privacy HUD, Task Runner, Approval Card, Audit Log)
// 2. External Agent Privacy Shield (Masking toggle, Categories, Detected items, Site toggle, Usage guide)

import type {
  TaskSpec,
  ActionType,
  AuditLogEntry,
  PrivacyHUDState,
} from '@sih26171/protocol';
import { ALLOWED_ACTION_TYPES } from '@sih26171/protocol';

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
const DISPLAY_CATEGORIES = ['email', 'phone', 'government_id', 'financial', 'password', 'name'];

// ─── DOM References ───
const dot = document.getElementById('sp-dot') as HTMLElement;
const tabAgent = document.getElementById('sp-tab-agent') as HTMLButtonElement;
const tabShield = document.getElementById('sp-tab-shield') as HTMLButtonElement;
const panelAgent = document.getElementById('sp-panel-agent') as HTMLElement;
const panelShield = document.getElementById('sp-panel-shield') as HTMLElement;
const tabBadge = document.getElementById('sp-tab-badge') as HTMLElement;

// Built-in Agent DOM
const scanBtn = document.getElementById('sp-scan-btn') as HTMLButtonElement;
const scanMeta = document.getElementById('sp-scan-meta') as HTMLElement;
const firewallStatusEl = document.getElementById('sp-firewall-status') as HTMLElement;
const hudRawDomEl = document.getElementById('sp-hud-raw-dom') as HTMLElement;
const hudRawPixelsEl = document.getElementById('sp-hud-raw-pixels') as HTMLElement;
const hudSecretsEl = document.getElementById('sp-hud-secrets') as HTMLElement;
const retainedCountEl = document.getElementById('sp-retained-count') as HTMLElement;
const droppedCountEl = document.getElementById('sp-dropped-count') as HTMLElement;
const scannedCountEl = document.getElementById('sp-scanned-count') as HTMLElement;
const sensitiveTotalEl = document.getElementById('sp-sensitive-total') as HTMLElement;
const sensitiveTagsEl = document.getElementById('sp-sensitive-tags') as HTMLElement;

const taskGoalEl = document.getElementById('sp-task-goal') as HTMLTextAreaElement;
const runBtn = document.getElementById('sp-run-btn') as HTMLButtonElement;
const stopBtn = document.getElementById('sp-stop-btn') as HTMLButtonElement;
const statusSection = document.getElementById('sp-status-section') as HTMLElement;
const statusText = document.getElementById('sp-status-text') as HTMLElement;
const stepCounter = document.getElementById('sp-step-counter') as HTMLElement;
const progressFill = document.getElementById('sp-progress-fill') as HTMLElement;

const approvalSection = document.getElementById('sp-approval-section') as HTMLElement;
const approvalActionEl = document.getElementById('sp-approval-action') as HTMLElement;
const approvalTargetEl = document.getElementById('sp-approval-target') as HTMLElement;
const approvalRiskEl = document.getElementById('sp-approval-risk') as HTMLElement;
const approvalReasonEl = document.getElementById('sp-approval-reason') as HTMLElement;
const approveBtn = document.getElementById('sp-approve-btn') as HTMLButtonElement;
const cancelBtn = document.getElementById('sp-cancel-btn') as HTMLButtonElement;

const logCountEl = document.getElementById('sp-log-count') as HTMLElement;
const auditLogEl = document.getElementById('sp-audit-log') as HTMLElement;

// Shield DOM
const totalEl = document.getElementById('sp-total') as HTMLElement;
const categoriesEl = document.getElementById('sp-categories') as HTMLElement;
const maskingToggle = document.getElementById('sp-masking-toggle') as HTMLInputElement;
const maskingPill = document.getElementById('sp-masking-pill') as HTMLElement;
const itemsList = document.getElementById('sp-items-list') as HTMLElement;
const hostnameEl = document.getElementById('sp-hostname') as HTMLElement;
const siteToggle = document.getElementById('sp-site-toggle') as HTMLInputElement;
const sitePill = document.getElementById('sp-site-pill') as HTMLElement;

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

// ─── Privacy HUD ───
function updatePrivacyHUD(hud: PrivacyHUDState): void {
  firewallStatusEl.textContent = hud.firewall_status;
  firewallStatusEl.className = hud.firewall_status === 'PASS'
    ? 'badge-firewall badge-firewall-pass'
    : 'badge-firewall badge-firewall-blocked';

  hudRawDomEl.textContent = hud.raw_dom_values_sent;
  hudRawPixelsEl.textContent = hud.raw_screenshot_pixels_sent;
  hudSecretsEl.textContent = hud.cookies_storage_passwords_sent;

  retainedCountEl.textContent = String(hud.retained_elements);
  droppedCountEl.textContent = String(hud.dropped_elements);
  scannedCountEl.textContent = String(hud.total_elements_scanned);

  sensitiveTotalEl.textContent = `${hud.total_sensitive} item${hud.total_sensitive === 1 ? '' : 's'}`;
  sensitiveTagsEl.innerHTML = '';

  const entries = Object.entries(hud.sensitive_counts);
  if (entries.length === 0) {
    sensitiveTagsEl.innerHTML = '<span class="empty-sensitive-hint">No sensitive items found in active viewport</span>';
  } else {
    for (const [cat, count] of entries) {
      const badge = document.createElement('span');
      badge.className = 'sensitive-badge';
      badge.innerHTML = `<span>${escapeHtml(cat.replace(/_/g, ' '))}</span><span class="badge-count">${count}</span>`;
      sensitiveTagsEl.appendChild(badge);
    }
  }

  if (hud.last_scan_ms !== undefined) {
    scanMeta.textContent = `Scanned in ${hud.last_scan_ms}ms — DOM verified safe`;
  }
}

scanBtn.addEventListener('click', () => {
  scanBtn.disabled = true;
  scanMeta.textContent = 'Scanning active tab DOM & accessibility tree...';

  api.runtime.sendMessage({ type: 'SCAN_PAGE', payload: null, timestamp_ms: Date.now() }, (response: any) => {
    scanBtn.disabled = false;
    if (api.runtime.lastError) {
      scanMeta.textContent = `Scan failed: ${api.runtime.lastError.message}`;
      return;
    }
    if (response?.hud) {
      updatePrivacyHUD(response.hud as PrivacyHUDState);
    } else if (response?.error) {
      scanMeta.textContent = `Scan error: ${response.error}`;
    }
  });
});

// ─── Task Flow ───
runBtn.addEventListener('click', () => {
  const goal = taskGoalEl.value.trim();
  if (!goal) {
    taskGoalEl.focus();
    return;
  }

  const task: TaskSpec = {
    goal,
    allowed_actions: [...ALLOWED_ACTION_TYPES] as ActionType[],
    max_steps: 6,
  };

  runBtn.disabled = true;
  stopBtn.disabled = false;
  approvalSection.style.display = 'none';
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
  approvalSection.style.display = 'none';
  api.runtime.sendMessage({ type: 'TASK_STOP', timestamp_ms: Date.now() }).catch(() => {});
});

approveBtn.addEventListener('click', () => {
  approvalSection.style.display = 'none';
  statusText.textContent = 'Approved: Executing action...';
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
  activeConfirmationPayload = null;
});

cancelBtn.addEventListener('click', () => {
  approvalSection.style.display = 'none';
  runBtn.disabled = false;
  stopBtn.disabled = true;
  statusText.textContent = 'Action cancelled by user';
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
  activeConfirmationPayload = null;
});

function renderLogEntry(entry: AuditLogEntry): void {
  const div = document.createElement('div');
  div.className = 'log-entry';
  const time = new Date(entry.timestamp_ms).toLocaleTimeString();
  const risk = entry.risk_level || 'LOW';
  div.innerHTML = `
    <span>${escapeHtml(time)}</span>
    <span>${escapeHtml(entry.action_type)}</span>
    <span class="highlight-target">${escapeHtml(entry.target_element_id || '-')}</span>
    <span class="result-badge result-${escapeHtml(entry.result)}">${escapeHtml(entry.result)}</span>
    <span class="badge-risk-${escapeHtml(risk.toLowerCase())}">${escapeHtml(risk)}</span>
    ${entry.error_message ? `<div style="grid-column: 1 / -1; font-size: 11px; color: var(--negative); margin-top: 3px; word-break: break-word;">Error: ${escapeHtml(entry.error_message)}</div>` : ''}
  `;
  auditLogEl.prepend(div);
  logCountEl.textContent = String(parseInt(logCountEl.textContent || '0', 10) + 1);
}

// ─── External Agent Shield Dashboard ───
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
  const items = status.items || [];
  const categories = status.categories || {};
  currentHostname = status.hostname || '';

  dot.className = enabled ? 'status-dot' : 'status-dot off';
  maskingToggle.checked = masking;
  updatePill(maskingPill, masking);
  updatePill(sitePill, enabled);
  totalEl.textContent = String(total);
  tabBadge.textContent = String(total);
  hostnameEl.textContent = currentHostname || '-';
  siteToggle.checked = enabled;

  categoriesEl.innerHTML = DISPLAY_CATEGORIES.map(cat => {
    const count = counts[cat] || 0;
    const checked = categories[cat] !== false ? 'checked' : '';
    return `
      <div class="cat-card">
        <div class="cat-card-top">
          <span class="cat-name">${CATEGORY_LABELS[cat]}</span>
          <input type="checkbox" class="toggle toggle-sm" data-cat="${cat}" ${checked}>
        </div>
        <span class="cat-count">${count}</span>
      </div>
    `;
  }).join('');

  categoriesEl.querySelectorAll('input[data-cat]').forEach(input => {
    input.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      const cat = el.getAttribute('data-cat') || '';
      api.runtime.sendMessage({
        type: 'TOGGLE_CATEGORY',
        payload: { category: cat, enabled: el.checked },
      }).catch(() => {});
    });
  });

  if (items.length === 0) {
    itemsList.innerHTML = '<div class="empty-hint">No sensitive data detected</div>';
  } else {
    itemsList.innerHTML = items.map((item: any) => `
      <div class="item-row">
        <span class="item-tag">${escapeHtml(CATEGORY_LABELS[item.category] || item.category)}</span>
        <span class="item-preview">${escapeHtml(item.masked_preview)}</span>
        <span class="item-field">${escapeHtml(item.field)}</span>
      </div>
    `).join('');
  }
}

siteToggle.addEventListener('change', () => {
  updatePill(sitePill, siteToggle.checked);
  api.runtime.sendMessage({
    type: 'TOGGLE_SITE',
    payload: { hostname: currentHostname, enabled: siteToggle.checked },
  }).catch(() => {});
});

maskingToggle.addEventListener('change', () => {
  updatePill(maskingPill, maskingToggle.checked);
  api.runtime.sendMessage({
    type: 'TOGGLE_MASKING',
    payload: { enabled: maskingToggle.checked },
  }).catch(() => {});
});

// ─── Message Listener ───
api.runtime.onMessage.addListener((message: any) => {
  switch (message.type) {
    case 'STATUS_UPDATE':
      renderShieldStatus(message.payload);
      break;

    case 'PRIVACY_HUD_UPDATE':
      updatePrivacyHUD(message.payload as PrivacyHUDState);
      break;

    case 'TASK_STATUS': {
      const p = message.payload as any;
      statusSection.style.display = 'block';
      const labels: Record<string, string> = {
        navigating: `Opening ${p.url || 'website'}...`,
        capturing: 'Capturing DOM & page...',
        sending: 'Local reasoner evaluating...',
        executing: 'Executing safe action...',
        awaiting_confirmation: 'Awaiting human approval...',
        stopped: 'Stopped',
        complete: 'Task completed',
        error: p.error || 'Execution stopped',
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
      const payload = message.payload as any;
      activeConfirmationPayload = {
        command_id: payload.command_id,
        target_fingerprint: payload.target_fingerprint,
        trusted_session_token: payload.trusted_session_token,
      };

      const risk = payload.risk_level || 'HIGH';
      const reason = payload.reason || payload.explanation || 'This action may modify persistent state or download files.';
      const actionType = payload.action?.type || payload.action_type || 'action';
      const target = payload.target_label || payload.action?.target?.text_hint || payload.action?.target?.element_id || '-';

      approvalActionEl.textContent = actionType;
      approvalTargetEl.textContent = target;
      approvalRiskEl.textContent = risk;
      approvalReasonEl.textContent = reason;

      switchTab('agent');
      approvalSection.style.display = 'block';
      statusSection.style.display = 'block';
      statusText.textContent = 'High-risk confirmation required';
      break;
    }

    case 'AUDIT_LOG_ENTRY':
      renderLogEntry(message.payload as AuditLogEntry);
      break;
  }
});

// ─── Init ───
api.runtime.sendMessage({ type: 'GET_STATUS' }, (response: any) => {
  if (!api.runtime.lastError && response) renderShieldStatus(response);
});

setTimeout(() => {
  api.runtime.sendMessage({ type: 'GET_ACTIVE_TASK', timestamp_ms: Date.now() }, (res: any) => {
    if (api.runtime.lastError || !res) return;
    if (res.lastHUDState) updatePrivacyHUD(res.lastHUDState);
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
      approvalActionEl.textContent = p.action?.type || p.action_type || 'click';
      approvalTargetEl.textContent = p.target_label || p.action?.target?.text_hint || p.action?.target?.element_id || '-';
      approvalRiskEl.textContent = p.risk_level || 'HIGH';
      approvalReasonEl.textContent = p.reason || 'This action may modify persistent state or download files.';
      approvalSection.style.display = 'block';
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

  api.runtime.sendMessage({ type: 'SCAN_PAGE', payload: null, timestamp_ms: Date.now() }, (response: any) => {
    if (!api.runtime.lastError && response?.hud) {
      updatePrivacyHUD(response.hud as PrivacyHUDState);
    }
  });
}, 200);
