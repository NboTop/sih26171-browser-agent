import { describe, it, expect, vi, afterEach } from 'vitest';
import { containsRedactionPlaceholder, dispatchReasoning } from '../background/index.js';
import { sanitizeBeforeSend } from '@sih26171/privacy';
import { DEFAULT_CONFIG } from '@sih26171/protocol';

describe('placeholder guard', () => {
  it('flags masked values in any argument and spelling', () => {
    expect(containsRedactionPlaceholder({ text: 'mail [EMAIL] now' })).toBe(true);
    expect(containsRedactionPlaceholder({ text: '[ email ]' })).toBe(true);
    expect(containsRedactionPlaceholder({ text: '<EMAIL>' })).toBe(true);
    expect(containsRedactionPlaceholder({ text: 'mr beast' })).toBe(false);
    expect(containsRedactionPlaceholder(undefined)).toBe(false);
  });
});

describe('network boundary', () => {
  afterEach(() => vi.unstubAllGlobals());

  const el = (id: string) => ({
    id, tag: 'div', role: null, text: '', aria_label: null, input_type: null,
    value_state: 'empty' as const, disabled: false, visible: true,
    bbox: { x: 0, y: 0, w: 0.1, h: 0.1 },
    attributes: { autocomplete: null, data_agent_id: id },
  });

  it('never POSTs a request the firewall rejected', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const task = { goal: 'click next', allowed_actions: ['click' as const], max_steps: 1 };
    const { payload, verified } = sanitizeBeforeSend({ dom: [el('user-jane@acme.com')], task });
    expect(verified).toBe(false);
    await dispatchReasoning(payload, task, { ...DEFAULT_CONFIG, mock_mode: false, server_endpoint: 'https://example.test/api' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends opaque element ids and translates the answer back', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return { ok: true, json: async () => ({ action: { type: 'click', target: { element_id: 'e_1' } } }) };
    }));
    const task = { goal: 'click next', allowed_actions: ['click' as const], max_steps: 1 };
    const { payload, verified } = sanitizeBeforeSend({ dom: [el('Priya_Nair')], task });
    expect(verified).toBe(true);
    const res: any = await dispatchReasoning(payload, task, { ...DEFAULT_CONFIG, mock_mode: false, server_endpoint: 'https://example.test/api' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain('Priya_Nair');
    expect(res.action.target.element_id).toBe('Priya_Nair');
  });
});
