// ─── apps/extension/src/__tests__/agent-navigation.test.ts ───
import { describe, it, expect } from 'vitest';
import {
  isInternalBrowserUrl,
  resolveNavigationTarget,
  localDeterministicReasoner,
} from '../background/index.js';
import type { DOMElement } from '@sih26171/protocol';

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
});
