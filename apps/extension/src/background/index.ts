// ─── PrivacySight Background Service Worker ───
// Manages per-tab stats, badge, settings, and message routing.

const api = (globalThis as any).chrome || (globalThis as any).browser;

// ─── Types ───
interface TabStats {
  url: string;
  hostname: string;
  counts: Record<string, number>;
  total: number;
  items: Array<{ category: string; masked_preview: string; field: string }>;
  masking_active: boolean;
}

interface Settings {
  enabled: boolean;
  masking: boolean;
  categories: Record<string, boolean>;
  disabled_sites: string[];
}

// ─── State ───
const tabStats = new Map<number, TabStats>();

const DEFAULT_CATEGORIES: Record<string, boolean> = {
  email: true, phone: true, government_id: true, financial: true,
  password: true, name: true, address: true, date_of_birth: true, location: true,
};

let settings: Settings = {
  enabled: true,
  masking: false,
  categories: { ...DEFAULT_CATEGORIES },
  disabled_sites: [],
};

// ─── Settings Persistence ───
async function loadSettings(): Promise<void> {
  try {
    const stored = await api.storage.local.get(['ps_enabled', 'ps_masking', 'ps_categories', 'ps_disabled_sites']);
    settings.enabled = stored.ps_enabled ?? true;
    settings.masking = stored.ps_masking ?? false;
    settings.categories = stored.ps_categories ?? { ...DEFAULT_CATEGORIES };
    settings.disabled_sites = stored.ps_disabled_sites ?? [];
  } catch {
    console.log('[PrivacySight:BG] Using default settings');
  }
}

async function saveSettings(): Promise<void> {
  await api.storage.local.set({
    ps_enabled: settings.enabled,
    ps_masking: settings.masking,
    ps_categories: settings.categories,
    ps_disabled_sites: settings.disabled_sites,
  });
}

// ─── Badge ───
function updateBadge(tabId: number): void {
  const stats = tabStats.get(tabId);
  const count = stats?.total || 0;
  const text = count > 0 ? String(count) : '';

  api.action.setBadgeText({ text, tabId }).catch(() => {});
  api.action.setBadgeBackgroundColor({ color: '#3b82f6', tabId }).catch(() => {});
  api.action.setBadgeTextColor({ color: '#ffffff', tabId }).catch(() => {});
}

// ─── Notify Content Script ───
async function notifyContentScript(tabId: number): Promise<void> {
  const stats = tabStats.get(tabId);
  const hostname = stats?.hostname || '';
  const siteDisabled = settings.disabled_sites.includes(hostname);

  api.tabs.sendMessage(tabId, {
    type: 'SETTINGS_UPDATE',
    payload: {
      enabled: settings.enabled && !siteDisabled,
      masking: settings.masking,
      categories: settings.categories,
    },
  }).catch(() => {});
}

// ─── Broadcast to popup/sidepanel ───
function broadcastStatus(tabId: number): void {
  const stats = tabStats.get(tabId);
  const hostname = stats?.hostname || '';

  api.runtime.sendMessage({
    type: 'STATUS_UPDATE',
    payload: {
      url: stats?.url || '',
      hostname,
      enabled: settings.enabled && !settings.disabled_sites.includes(hostname),
      masking: settings.masking,
      counts: stats?.counts || {},
      total: stats?.total || 0,
      items: stats?.items || [],
      categories: settings.categories,
    },
  }).catch(() => {});
}

// ─── Get Active Tab ───
async function getActiveTabId(): Promise<number | null> {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab?.id ?? null;
  } catch {
    return null;
  }
}

// ─── Message Handler ───
api.runtime.onMessage.addListener(
  (message: any, sender: any, sendResponse: (resp?: any) => void) => {
    const tabId = sender.tab?.id;

    switch (message.type) {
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
        broadcastStatus(tabId);
        return;
      }

      case 'GET_STATUS': {
        (async () => {
          const activeId = await getActiveTabId();
          if (!activeId) { sendResponse({}); return; }
          const stats = tabStats.get(activeId);
          const hostname = stats?.hostname || '';
          sendResponse({
            url: stats?.url || '',
            hostname,
            enabled: settings.enabled && !settings.disabled_sites.includes(hostname),
            masking: settings.masking,
            counts: stats?.counts || {},
            total: stats?.total || 0,
            items: stats?.items || [],
            categories: settings.categories,
          });
        })();
        return true; // async response
      }

      case 'GET_SETTINGS': {
        const stats = tabId ? tabStats.get(tabId) : null;
        const hostname = stats?.hostname || '';
        const siteDisabled = settings.disabled_sites.includes(hostname);
        sendResponse({
          enabled: settings.enabled && !siteDisabled,
          masking: settings.masking,
          categories: settings.categories,
        });
        return;
      }

      case 'TOGGLE_SITE': {
        const { hostname, enabled } = message.payload;
        if (enabled) {
          settings.disabled_sites = settings.disabled_sites.filter(h => h !== hostname);
        } else {
          if (!settings.disabled_sites.includes(hostname)) {
            settings.disabled_sites.push(hostname);
          }
        }
        saveSettings();
        // Notify all tabs with this hostname
        (async () => {
          const tabs = await api.tabs.query({});
          for (const tab of tabs) {
            if (tab.id) {
              const ts = tabStats.get(tab.id);
              if (ts?.hostname === hostname) {
                notifyContentScript(tab.id);
              }
            }
          }
          const activeId = await getActiveTabId();
          if (activeId) broadcastStatus(activeId);
        })();
        return;
      }

      case 'TOGGLE_MASKING': {
        settings.masking = message.payload.enabled;
        saveSettings();
        (async () => {
          const tabs = await api.tabs.query({});
          for (const tab of tabs) {
            if (tab.id) notifyContentScript(tab.id);
          }
          const activeId = await getActiveTabId();
          if (activeId) broadcastStatus(activeId);
        })();
        return;
      }

      case 'TOGGLE_CATEGORY': {
        const { category, enabled } = message.payload;
        settings.categories[category] = enabled;
        saveSettings();
        (async () => {
          const tabs = await api.tabs.query({});
          for (const tab of tabs) {
            if (tab.id) notifyContentScript(tab.id);
          }
          const activeId = await getActiveTabId();
          if (activeId) broadcastStatus(activeId);
        })();
        return;
      }
    }
  }
);

// ─── Tab Lifecycle ───
api.tabs.onActivated.addListener(async (info: any) => {
  updateBadge(info.tabId);
  broadcastStatus(info.tabId);
});

api.tabs.onUpdated.addListener((tabId: number, changeInfo: any) => {
  if (changeInfo.status === 'complete') {
    // Content script will scan and send SCAN_COMPLETE
    updateBadge(tabId);
  }
  if (changeInfo.url) {
    // Clear old stats on navigation
    tabStats.delete(tabId);
    updateBadge(tabId);
  }
});

api.tabs.onRemoved.addListener((tabId: number) => {
  tabStats.delete(tabId);
});

// ─── Install ───
api.runtime.onInstalled.addListener(async () => {
  await saveSettings();
  console.log('[PrivacySight:BG] Installed with default settings');
});

// ─── Init ───
loadSettings().then(() => {
  console.log('[PrivacySight:BG] Service worker ready');
});
