// ─── apps/extension/src/__tests__/agent-navigation.test.ts ───
import { describe, it, expect } from 'vitest';
import {
  isInternalBrowserUrl,
  resolveNavigationTarget,
} from '../background/index.js';

describe('Built-in Agent Website Navigation', () => {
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
});
