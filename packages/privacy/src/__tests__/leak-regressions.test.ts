import { describe, it, expect } from 'vitest';
import { sanitizeBeforeSend } from '../sanitizer.js';
import { scanResidualPII } from '../residual-scan.js';
import type { DOMElement } from '@sih26171/protocol';

const el = (id: string, over: Partial<DOMElement> = {}): DOMElement => ({
  id, tag: 'div', role: null, text: '', aria_label: null, input_type: null,
  value_state: 'empty', disabled: false, visible: true,
  bbox: { x: 0, y: 0, w: 0.1, h: 0.1 },
  attributes: { autocomplete: null, data_agent_id: id },
  ...over,
});

const run = (elements: DOMElement[], title = 'Page', goal = 'click next') =>
  sanitizeBeforeSend({
    dom: { page_title: title, elements },
    task: { goal, allowed_actions: ['click'], max_steps: 1 },
  });

const sent = (r: ReturnType<typeof run>) => JSON.stringify(r.payload);

describe('privacy leak regressions', () => {
  it('redacts the page title', () => {
    const r = run([], 'Invoice for jane@acme.com');
    expect(r.verified).toBe(true);
    expect(r.payload.dom_context.page_title).toBe('Invoice for [EMAIL]');
  });

  it('redacts the outgoing goal and leaves the caller copy intact', () => {
    const task = { goal: 'email jane@acme.com my PAN ABCDE1234F', allowed_actions: ['click' as const], max_steps: 1 };
    const r = sanitizeBeforeSend({ dom: [], task });
    expect(r.payload.task.goal).toBe('email [EMAIL] my PAN [GOV_ID]');
    expect(task.goal).toContain('jane@acme.com');
  });

  it('redacts element attributes', () => {
    const r = run([el('a', {
      attributes: { autocomplete: null, data_agent_id: 'a', title: 'jane@acme.com', placeholder: 'jane@acme.com', href_hint: '/u/jane@acme.com' },
    })]);
    expect(r.verified).toBe(true);
    expect(sent(r)).not.toContain('jane@acme.com');
  });

  it('masks the whole email when a phone number overlaps it', () => {
    const r = run([el('a', { text: 'john.9876543210@gmail.com' })]);
    expect(r.payload.dom_context.elements[0].text).toBe('[EMAIL]');
  });

  it.each(['3782 822463 10005', '378282246310005', '4111-1111-1111-1111', '6011000990139424'])('masks the card %s', card => {
    const r = run([el('a', { text: `card ${card}` })]);
    expect(r.payload.dom_context.elements[0].text).toBe('card [FINANCIAL]');
  });

  // Built from parts so secret scanners do not flag this file
  it.each([
    'sk' + '-test_abcdefghijklmnop123456',
    'sk' + '-proj-abcdefghij1234567890',
    'ghp' + '_abcdefghijklmnopqrstuvwxyz123456',
    'AKIA' + 'ABCDEFGHIJKLMNOP',
  ])('masks the secret %s', key => {
    const r = run([el('a', { text: `key ${key}` })]);
    expect(sent(r)).not.toContain(key);
    expect(r.verified).toBe(true);
  });

  it('blocks the request when a value survives in a field that is not redacted', () => {
    const r = run([el('user-jane@acme.com')]);
    expect(r.verified).toBe(false);
    const check = r.verification.checks.find(c => c.name === 'no_residual_pii');
    expect(check?.passed).toBe(false);
    expect(check?.detail).not.toContain('jane@acme.com');
    expect(r.payload.privacy.verification.passed).toBe(false);
  });

  it('final scan catches values glued to other text', () => {
    const clean = run([]).payload;
    clean.dom_context.page_title = 'ref_ABCDE1234F_x call 98765-43210';
    expect(scanResidualPII(clean).sort()).toEqual(['dom_context.page_title:pan', 'dom_context.page_title:phone']);
  });

  it('does not block ordinary pages', () => {
    const r = run(
      [el('video-title', { tag: 'a', text: 'MrBeast: 50 Hours Challenge 2.1M views 3 hours ago', attributes: { autocomplete: null, data_agent_id: 'video-title', href_hint: '/watch' } })],
      '(3) YouTube',
      'open youtube and search mr beast and play the recent video',
    );
    expect(r.verified).toBe(true);
    expect(r.payload.task.goal).toBe('open youtube and search mr beast and play the recent video');
  });
});

describe('second-round regressions', () => {
  it.each(['Item 7 4222 2222 22222', 'Qty 2 3782 822463 10005'])('finds a card after a leading digit group: %s', text => {
    const r = run([el('a', { text })]);
    const out = r.payload.dom_context.elements[0].text;
    expect(out).toMatch(/\[FINANCIAL\]/);
    expect(out).not.toMatch(/\d{4}/);
  });

  it('truncates only after redaction', () => {
    const r = run([el('a', { text: 'x'.repeat(108) + ' jane.doe@example.com tail' })]);
    expect(sent(r)).not.toContain('jane.doe@exa');
    expect(r.verified).toBe(true);
  });

  it('never sends text typed into a contenteditable editor', () => {
    const r = run([el('ed', { role: 'textbox', text: 'my password is Hunter2!x and I live at 12 MG Road' })]);
    expect(r.payload.dom_context.elements[0].text).toBe('');
  });

  it('stays fast on pathological input', () => {
    const t0 = performance.now();
    run([
      el('a', { text: 'a.'.repeat(50_000), aria_label: 'data:image/png;base64,' + 'A'.repeat(100_000) }),
      el('b', { text: 'sk-'.repeat(15_000) }),
    ], 'x'.repeat(100_000), 'sk-'.repeat(20_000));
    expect(performance.now() - t0).toBeLessThan(1500);
  });

  it('long local part still masks the tail of the address', () => {
    const r = run([el('a', { text: 'a'.repeat(80) + '@acme.com' })]);
    expect(sent(r)).not.toContain('@acme.com');
  });

  it('does not block ordinary ids, hashes and product codes', () => {
    const r = run([
      el('video-title', { text: 'Commit 3f9a8b7c1d2e4f5a6b7c8d9e0f1a2b3c4d5e6f70 Sales2024Q1 report SKU-4521' }),
    ]);
    expect(r.verified).toBe(true);
  });

  it.each([
    'log in as priya with password Hunter2!x',
    'api_key=abcd1234efgh5678',
    'Authorization: Bearer abcdEFGH12345678ijklMNOP',
    'IBAN GB82WEST12345698765432',
    'Pay to jane@okhdfcbank',
  ])('masks %s', text => {
    const r = run([el('a', { text })], 'Page', text);
    expect(r.payload.task.goal).not.toMatch(/Hunter2|abcd1234|abcdEFGH|GB82WEST|okhdfcbank/);
    expect(sent(r)).not.toMatch(/Hunter2|abcd1234efgh|abcdEFGH|GB82WEST|okhdfcbank/);
  });

  it('forwards only allowlisted task fields', () => {
    const task = { goal: 'go', allowed_actions: ['click' as const], max_steps: 2, notes: 'my pass Hunter2!x' } as any;
    const r = sanitizeBeforeSend({ dom: [], task });
    expect(JSON.stringify(r.payload.task)).not.toContain('Hunter2');
  });
});

describe('round three (external review)', () => {
  const secret = 'violetorchidsecret';
  const leaks = (text: string, goal = 'click next') => sent(run([el('a', { text })], 'Page', goal));

  it.each([
    ['Card: 4111/1111/1111/1111', '4111/1111'],
    ['Call 98765/43210', '98765/43210'],
    ['API key: ' + secret, secret],
    ['Authorization: Bearer: AbcdEFGH12345678ijklMNOP', 'AbcdEFGH'],
    ['Authorization: Token ' + secret, secret],
    ['Email: user@[192.0.2.44]', '192.0.2.44'],
    ['Secret URL: https://' + secret + '@demo.invalid/path', secret],
    ['Customer: Priya Nair', 'Priya'],
    ['Deliver to Flat 8B, Rose Garden, Lake View Road', 'Rose Garden'],
    ['Date of birth: 06/12/2000', '06/12/2000'],
  ])('masks %s', (text, needle) => {
    expect(leaks(text)).not.toContain(needle);
    expect(leaks('x', text)).not.toContain(needle); // same value in the task goal
  });

  it.each([
    'Release date: 06/12/2026',
    'Server 999.999.999.999 is intentionally invalid',
    'Product code AB12CDEFGHIJKLM',
    'The token count=42 after parsing',
    'File name: report.pdf',
    'Email address is required',
  ])('leaves ordinary text alone: %s', text => {
    expect(run([el('a', { text })]).payload.dom_context.elements[0].text).toBe(text);
  });

  it('bounds long attributes even when nothing matched in the first 2000 characters', () => {
    const r = run([el('a', { attributes: { autocomplete: null, data_agent_id: 'a', title: 'A'.repeat(2100) + 'Card 4111/1111/1111/1111' } })]);
    expect(r.payload.dom_context.elements[0].attributes.title!.length).toBeLessThanOrEqual(2000);
    expect(sent(r)).not.toContain('4111');
  });

  it('replaces descriptive fields of rich editors with a fixed label', () => {
    const r = run([el('ed', { role: 'textbox', aria_label: 'Draft by Priya Nair: ' + secret, attributes: { autocomplete: null, data_agent_id: 'ed', title: secret } })]);
    expect(r.payload.dom_context.elements[0].aria_label).toBe('Editable text field');
    expect(sent(r)).not.toContain(secret);
  });

  it('does not forward caller-supplied request ids, metrics or origins', () => {
    const r = sanitizeBeforeSend({
      dom: [],
      task: { goal: 'go', allowed_actions: ['click'], max_steps: 1 },
      requestId: 'req_Priya_Nair_' + secret,
      client_metrics: { model: secret, execution_provider: secret as any },
      viewport: { width: 1, height: 1, device_pixel_ratio: 1, scroll_x: 0, scroll_y: 0, url_origin: 'https://priya-' + secret + '.invalid/path?x=1' },
      screenshot: { sha256: secret, media_type: secret as any },
    });
    expect(r.payload.request_id).not.toContain('Priya');
    expect(JSON.stringify([r.payload.request_id, r.payload.screenshot, r.payload.client_metrics])).not.toContain(secret);
    expect(r.payload.viewport.url_origin).toBe('https://priya-' + secret + '.invalid');
    expect(JSON.stringify(r.payload.client_metrics)).not.toContain(secret);
  });

  it('final scan covers every top-level field and blocks oversized strings', () => {
    const clean = run([]).payload;
    clean.request_id = 'jane@acme.com';
    expect(scanResidualPII(clean)).toContain('request_id:email');
    const big = run([]).payload;
    big.dom_context.page_title = 'A'.repeat(60_000);
    expect(scanResidualPII(big)).toContain('dom_context.page_title:oversized');
  });
});
