// ─── apps/extension/src/__tests__/agent-navigation.test.ts ───
import { describe, it, expect, vi } from 'vitest';
import {
  isInternalBrowserUrl,
  resolveNavigationTarget,
  localDeterministicReasoner,
  extractFillRequest,
  dispatchReasoning,
  splitGoalSteps,
} from '../background/index.js';
import type { DOMElement, AgentRequest } from '@sih26171/protocol';
import { DEFAULT_CONFIG, PROTOCOL_VERSION, extractTextFromGoal } from '@sih26171/protocol';

describe('Built-in Agent Website Navigation & Reasoner', () => {
  it('detects internal browser URLs', () => {
    expect(isInternalBrowserUrl('chrome://newtab/')).toBe(true);
    expect(isInternalBrowserUrl('about:blank')).toBe(true);
    expect(isInternalBrowserUrl('edge://newtab/')).toBe(true);
    expect(isInternalBrowserUrl('https://wikipedia.org')).toBe(false);
  });

  it('resolves explicit URLs and domains when opening websites', () => {
    expect(resolveNavigationTarget('open https://example.com/docs', true)).toEqual({
      url: 'https://example.com/docs',
      navOnly: true,
    });
    expect(resolveNavigationTarget('go to wikipedia.org', true)).toEqual({
      url: 'https://wikipedia.org/',
      navOnly: true,
    });
    expect(resolveNavigationTarget('open youtube', true)).toEqual({
      url: 'https://www.youtube.com',
      navOnly: true,
    });
  });

  it('continues agent loop when follow-up task is included after navigation', () => {
    const plan = resolveNavigationTarget('open google.com and search privacy tools', true);
    expect(plan).toEqual({
      url: 'https://google.com/',
      navOnly: false,
    });
  });

  it('opens Google from internal newtab on search goals', () => {
    const plan = resolveNavigationTarget('search for Artificial Intelligence', true);
    expect(plan).toEqual({
      url: 'https://www.google.com',
      navOnly: false,
    });
  });

  it('rejects unsafe protocols like javascript: and file:', () => {
    expect(resolveNavigationTarget('open javascript:alert(1)', true)).toBeNull();
    expect(resolveNavigationTarget('go to file:///C:/secret.txt', true)).toBeNull();
  });

  it('handles scroll commands and compacted button labels like login -> Log in', () => {
    const elements: DOMElement[] = [
      {
        id: 'e_001',
        tag: 'input',
        role: 'textbox',
        text: '',
        aria_label: 'Phone number, username, or email',
        input_type: 'text',
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.3, y: 0.3, w: 0.2, h: 0.04 },
        attributes: { autocomplete: 'username', data_agent_id: 'e_001', name: 'username' },
      },
      {
        id: 'e_002',
        tag: 'button',
        role: 'button',
        text: 'Log in',
        aria_label: null,
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.3, y: 0.45, w: 0.2, h: 0.05 },
        attributes: { autocomplete: null, data_agent_id: 'e_002' },
      },
    ];

    const scrollResp = localDeterministicReasoner('scroll down', elements, 'req-1');
    expect(scrollResp.action.type).toBe('scroll');
    expect(scrollResp.action.arguments.delta_y).toBeGreaterThan(0);

    const loginResp = localDeterministicReasoner('click login', elements, 'req-2');
    expect(loginResp.action.type).toBe('click');
    expect(loginResp.action.target.element_id).toBe('e_002');
  });

  it('fills targeted fields from natural language ("fill username with alice")', () => {
    expect(extractFillRequest('fill username with alice_dev')).toEqual({
      fieldHint: 'username',
      value: 'alice_dev',
    });

    const elements: DOMElement[] = [
      {
        id: 'e_001',
        tag: 'input',
        role: 'textbox',
        text: '',
        aria_label: 'Phone number, username, or email',
        input_type: 'text',
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.3, y: 0.3, w: 0.2, h: 0.04 },
        attributes: { autocomplete: 'username', data_agent_id: 'e_001', name: 'username' },
      },
      {
        id: 'e_002',
        tag: 'input',
        role: 'textbox',
        text: '',
        aria_label: 'Password',
        input_type: 'password',
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.3, y: 0.36, w: 0.2, h: 0.04 },
        attributes: { autocomplete: 'current-password', data_agent_id: 'e_002', name: 'password' },
      },
    ];

    const fillResp = localDeterministicReasoner('fill username with alice_dev', elements, 'req-3');
    expect(fillResp.action.type).toBe('type');
    expect(fillResp.action.target.element_id).toBe('e_001');
    expect(fillResp.action.arguments.text).toBe('alice_dev');
  });

  it('falls back to local reasoner when remote server fetch fails (prevents Error: Failed to fetch)', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as any;

    try {
      const elements: DOMElement[] = [
        {
          id: 'submit-btn',
          tag: 'button',
          role: 'button',
          text: 'Log in',
          aria_label: null,
          input_type: null,
          value_state: 'empty',
          disabled: false,
          visible: true,
          bbox: { x: 0.3, y: 0.4, w: 0.2, h: 0.05 },
          attributes: { autocomplete: null, data_agent_id: 'submit-btn' },
        },
      ];
      const req: AgentRequest = {
        protocol_version: PROTOCOL_VERSION,
        request_id: 'req-fallback',
        timestamp_ms: Date.now(),
        task: { goal: 'click log in', allowed_actions: ['click'], max_steps: 3 },
        viewport: { width: 1280, height: 720, device_pixel_ratio: 1, scroll_x: 0, scroll_y: 0, url_origin: 'https://example.com' },
        screenshot: { media_type: 'image/png', width: 1280, height: 720, quality: 65, sha256: '0'.repeat(64) },
        dom_context: { page_title: 'Test', elements },
        redaction_manifest: [],
        privacy: { raw_pixels_sent: false, raw_dom_values_sent: false, verification: { passed: true, checks: [] } },
        client_metrics: { capture_ms: 0, detection_ms: 0, redaction_ms: 0, model: 'local', execution_provider: 'cpu' },
        image_base64: '',
      };
      const resp = await dispatchReasoning(req, req.task, { ...DEFAULT_CONFIG, mock_mode: false });
      expect(resp.status).toBe('ok');
      expect(resp.action.type).toBe('click');
      expect(resp.action.target.element_id).toBe('submit-btn');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('extracts clean search query from compound "open amazon.com and find me h&m tshirts"', () => {
    expect(extractTextFromGoal('open amazon.com and find me h&m tshirts')).toBe('h&m tshirts');
    expect(extractTextFromGoal('open youtube.com and search for lofi beats')).toBe('lofi beats');
    expect(extractTextFromGoal('find me wireless mouse in black')).toBe('wireless mouse in black');

    const amazonElements: DOMElement[] = [
      {
        id: 'twotabsearchtextbox',
        tag: 'input',
        role: 'textbox',
        text: '',
        aria_label: 'Search Amazon',
        input_type: 'text',
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.25, y: 0.02, w: 0.4, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'twotabsearchtextbox', name: 'field-keywords' },
      },
    ];

    const resp = localDeterministicReasoner('open amazon.com and find me h&m tshirts', amazonElements, 'req-amazon');
    expect(resp.action.type).toBe('type');
    expect(resp.action.target.element_id).toBe('twotabsearchtextbox');
    expect(resp.action.arguments.text).toBe('h&m tshirts');
    expect(resp.action.arguments.press_enter).toBe(true);
  });

  it('handles multi-step "open youtube.com , find me mrbeast and play the latest video"', () => {
    const goal = 'open youtube.com , find me mrbeast and play the latest video';
    expect(extractTextFromGoal(goal)).toBe('mrbeast');
    expect(splitGoalSteps(goal)).toEqual(['find me mrbeast', 'play the latest video']);

    const ytHomeElements: DOMElement[] = [
      {
        id: 'e_search',
        tag: 'input',
        role: 'textbox',
        text: '',
        aria_label: 'Search',
        input_type: 'text',
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.3, y: 0.02, w: 0.4, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'e_search', name: 'search_query' },
      },
    ];

    const step1 = localDeterministicReasoner(goal, ytHomeElements, 'req-yt-1', 0);
    expect(step1.action.type).toBe('type');
    expect(step1.action.arguments.text).toBe('mrbeast');
    expect(step1.action.arguments.press_enter).toBe(true);
    expect(step1.next_observation).toBe(true);

    const ytResultsElements: DOMElement[] = [
      {
        id: 'nav-home',
        tag: 'a',
        role: 'link',
        text: 'Home',
        aria_label: 'Home',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.02, y: 0.1, w: 0.1, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'nav-home', href_hint: '/' },
      },
      {
        id: 'video-title',
        tag: 'a',
        role: 'link',
        text: '$1 vs $500,000 Experience!',
        aria_label: '$1 vs $500,000 Experience! by MrBeast 45M views 2 days ago 18 minutes',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.35, y: 0.25, w: 0.4, h: 0.05 },
        attributes: { autocomplete: null, data_agent_id: 'video-title', href_hint: '/watch' },
      },
    ];

    const step2 = localDeterministicReasoner(goal, ytResultsElements, 'req-yt-2', 1);
    expect(step2.action.type).toBe('click');
    expect(step2.action.target.element_id).toBe('video-title');
    expect(step2.next_observation).toBe(false);
  });

  it('prefers YouTube player Settings over topbar Settings and changes audio/subtitles across menu steps', () => {
    const watchElements: DOMElement[] = [
      {
        id: 'topbar-settings',
        tag: 'button',
        role: 'button',
        text: '',
        aria_label: 'Settings',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.9, y: 0.02, w: 0.03, h: 0.03 },
        attributes: { autocomplete: null, data_agent_id: 'topbar-settings', player_control: null },
      },
      {
        id: 'ytp-gear',
        tag: 'button',
        role: 'button',
        text: '',
        aria_label: 'Settings',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.85, y: 0.72, w: 0.03, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'ytp-gear', player_control: 'true', player_role: 'settings' },
      },
      {
        id: 'ytp-cc',
        tag: 'button',
        role: 'button',
        text: '',
        aria_label: 'Subtitles/closed captions (c)',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.81, y: 0.72, w: 0.03, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'ytp-cc', player_control: 'true', player_role: 'subtitles', aria_pressed: 'true' },
      },
    ];

    // 1. "open settings" clicks player gear, not topbar Settings
    const openSettings = localDeterministicReasoner('open settings', watchElements, 'req-s1', 0);
    expect(openSettings.action.type).toBe('click');
    expect(openSettings.action.target.element_id).toBe('ytp-gear');
    expect(openSettings.next_observation).toBe(false);

    // 2. "disable subtitles" toggles CC button directly when aria_pressed="true"
    const disableCC = localDeterministicReasoner('disable subtitles', watchElements, 'req-cc', 0);
    expect(disableCC.action.type).toBe('click');
    expect(disableCC.action.target.element_id).toBe('ytp-cc');
    expect(disableCC.next_observation).toBe(false);

    // 3. Multi-step audio track / subtitle language flow
    const step1 = localDeterministicReasoner('change audio track to Hindi', watchElements, 'req-a1', 0);
    expect(step1.action.target.element_id).toBe('ytp-gear');
    expect(step1.next_observation).toBe(true);

    const openMenuElements: DOMElement[] = [
      ...watchElements,
      {
        id: 'menu-audio',
        tag: 'div',
        role: 'menuitem',
        text: 'Audio track English',
        aria_label: 'Audio track',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.7, y: 0.55, w: 0.15, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'menu-audio', player_control: 'true' },
      },
    ];
    const step2 = localDeterministicReasoner('change audio track to Hindi', openMenuElements, 'req-a2', 1);
    expect(step2.action.target.element_id).toBe('menu-audio');
    expect(step2.next_observation).toBe(true);

    const audioSubmenuElements: DOMElement[] = [
      {
        id: 'lang-hindi',
        tag: 'div',
        role: 'menuitemradio',
        text: 'Hindi',
        aria_label: 'Hindi',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.7, y: 0.58, w: 0.15, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'lang-hindi', player_control: 'true' },
      },
    ];
    const step3 = localDeterministicReasoner('change audio track to Hindi', audioSubmenuElements, 'req-a3', 2);
    expect(step3.action.target.element_id).toBe('lang-hindi');
    expect(step3.next_observation).toBe(false);

    // 4. Regression: when top-level Settings shows "Subtitles/CC English", "change audio track to english" MUST open Audio track (not click Subtitles/CC)
    const collidingMenuElements: DOMElement[] = [
      ...watchElements,
      {
        id: 'menu-subtitles',
        tag: 'div',
        role: 'menuitem',
        text: 'Subtitles/CC English',
        aria_label: 'Subtitles/CC',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.7, y: 0.5, w: 0.15, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'menu-subtitles', player_control: 'true', aria_haspopup: 'true' },
      },
      {
        id: 'menu-audio',
        tag: 'div',
        role: 'menuitem',
        text: 'Audio track Hindi',
        aria_label: 'Audio track',
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.7, y: 0.55, w: 0.15, h: 0.04 },
        attributes: { autocomplete: null, data_agent_id: 'menu-audio', player_control: 'true', aria_haspopup: 'true' },
      },
    ];
    const audioStep = localDeterministicReasoner('change audio track to english', collidingMenuElements, 'req-a4', 1);
    expect(audioStep.action.target.element_id).toBe('menu-audio');
    expect(audioStep.next_observation).toBe(true);
  });
});
