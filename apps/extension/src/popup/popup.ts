// ─── PrivacySight Popup ───
const api = (globalThis as any).chrome || (globalThis as any).browser;

const CATEGORY_LABELS: Record<string, string> = {
  email: 'Email', phone: 'Phone', government_id: 'Government ID',
  financial: 'Financial', password: 'Password', name: 'Name',
  address: 'Address', date_of_birth: 'Date of birth', location: 'Location',
};

// DOM
const dot = document.getElementById('ps-dot') as HTMLElement;
const toggle = document.getElementById('ps-toggle') as HTMLInputElement;
const totalEl = document.getElementById('ps-total') as HTMLElement;
const categoriesEl = document.getElementById('ps-categories') as HTMLElement;
const maskingToggle = document.getElementById('ps-masking-toggle') as HTMLInputElement;
const openPanel = document.getElementById('ps-open-panel') as HTMLAnchorElement;

let currentHostname = '';

function render(status: any): void {
  const enabled = status.enabled ?? true;
  const total = status.total ?? 0;
  const counts = status.counts || {};
  const masking = status.masking ?? false;
  currentHostname = status.hostname || '';

  // Status dot
  dot.className = enabled ? 'status-dot' : 'status-dot off';
  toggle.checked = enabled;
  maskingToggle.checked = masking;

  // Count
  totalEl.textContent = String(total);

  // Categories
  const entries = Object.entries(counts).filter(([, v]) => (v as number) > 0);
  if (entries.length === 0) {
    categoriesEl.innerHTML = '<div class="empty-state">No sensitive data detected</div>';
  } else {
    categoriesEl.innerHTML = entries.map(([cat, count]) => `
      <div class="cat-row">
        <span class="cat-name">${CATEGORY_LABELS[cat] || cat}</span>
        <span class="cat-count">${count}</span>
      </div>
    `).join('');
  }
}

// Load status
api.runtime.sendMessage({ type: 'GET_STATUS' }, (response: any) => {
  if (api.runtime.lastError) return;
  if (response) render(response);
});

// Toggle site protection
toggle.addEventListener('change', () => {
  api.runtime.sendMessage({
    type: 'TOGGLE_SITE',
    payload: { hostname: currentHostname, enabled: toggle.checked },
  });
});

// Toggle masking
maskingToggle.addEventListener('change', () => {
  api.runtime.sendMessage({
    type: 'TOGGLE_MASKING',
    payload: { enabled: maskingToggle.checked },
  });
});

// Open side panel
openPanel.addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && api.sidePanel?.open) {
      await api.sidePanel.open({ tabId: tab.id });
      window.close();
    }
  } catch (err) {
    console.log('[PrivacySight] Could not open side panel:', err);
  }
});

// Listen for live updates
api.runtime.onMessage.addListener((message: any) => {
  if (message.type === 'STATUS_UPDATE') {
    render(message.payload);
  }
});
