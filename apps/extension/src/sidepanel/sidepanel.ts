// ─── PrivacySight Dashboard (Side Panel) ───
const api = (globalThis as any).chrome || (globalThis as any).browser;

const CATEGORY_LABELS: Record<string, string> = {
  email: 'Email', phone: 'Phone', government_id: 'Government ID',
  financial: 'Financial', password: 'Password', name: 'Name',
  address: 'Address', date_of_birth: 'Date of birth', location: 'Location',
};

const DISPLAY_CATEGORIES = ['email', 'phone', 'government_id', 'financial', 'password', 'name'];

// DOM
const dot = document.getElementById('sp-dot') as HTMLElement;
const toggle = document.getElementById('sp-toggle') as HTMLInputElement;
const totalEl = document.getElementById('sp-total') as HTMLElement;
const categoriesEl = document.getElementById('sp-categories') as HTMLElement;
const maskingToggle = document.getElementById('sp-masking-toggle') as HTMLInputElement;
const itemsList = document.getElementById('sp-items-list') as HTMLElement;
const hostnameEl = document.getElementById('sp-hostname') as HTMLElement;
const siteToggle = document.getElementById('sp-site-toggle') as HTMLInputElement;

let currentHostname = '';
let currentCategories: Record<string, boolean> = {};

function escapeHtml(text: string): string {
  const d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

function render(status: any): void {
  const enabled = status.enabled ?? true;
  const total = status.total ?? 0;
  const counts = status.counts || {};
  const masking = status.masking ?? false;
  const items = status.items || [];
  const categories = status.categories || {};
  currentHostname = status.hostname || '';
  currentCategories = categories;

  // Header
  dot.className = enabled ? 'status-dot' : 'status-dot off';
  toggle.checked = enabled;
  maskingToggle.checked = masking;

  // Shield count
  totalEl.textContent = String(total);

  // Site
  hostnameEl.textContent = currentHostname || '-';
  siteToggle.checked = enabled;

  // Category grid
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

  // Bind category toggles
  categoriesEl.querySelectorAll('input[data-cat]').forEach(input => {
    input.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      const cat = el.getAttribute('data-cat') || '';
      api.runtime.sendMessage({
        type: 'TOGGLE_CATEGORY',
        payload: { category: cat, enabled: el.checked },
      });
    });
  });

  // Items list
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

// Load initial status
api.runtime.sendMessage({ type: 'GET_STATUS' }, (response: any) => {
  if (api.runtime.lastError) return;
  if (response) render(response);
});

// Global toggle
toggle.addEventListener('change', () => {
  api.runtime.sendMessage({
    type: 'TOGGLE_SITE',
    payload: { hostname: currentHostname, enabled: toggle.checked },
  });
});

// Site toggle
siteToggle.addEventListener('change', () => {
  api.runtime.sendMessage({
    type: 'TOGGLE_SITE',
    payload: { hostname: currentHostname, enabled: siteToggle.checked },
  });
});

// Masking toggle
maskingToggle.addEventListener('change', () => {
  api.runtime.sendMessage({
    type: 'TOGGLE_MASKING',
    payload: { enabled: maskingToggle.checked },
  });
});

// Live updates
api.runtime.onMessage.addListener((message: any) => {
  if (message.type === 'STATUS_UPDATE') {
    render(message.payload);
  }
});
