// ─── apps/server/src/index.ts ───
// Mock server for development and testing.
// Implements the canonical server response contract.
// Uses Node.js built-in HTTP server (no Express dependency).

import { createServer, IncomingMessage, ServerResponse } from 'http';
import { readFileSync, existsSync, statSync } from 'fs';
import { resolve, dirname, join, extname } from 'path';
import { fileURLToPath } from 'url';
import type {
  AgentRequest,
  AgentResponse,
  ActionCommand,
} from '@sih26171/protocol';
import { PROTOCOL_VERSION, ALLOWED_ACTION_TYPES, extractTextFromGoal } from '@sih26171/protocol';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FIXTURES_DIR = resolve(__dirname, '../../../fixtures');

const PORT = parseInt(process.env.PORT || '3001', 10);

export function generateResponse(request: AgentRequest): AgentResponse {
  const elements = request.dom_context.elements;

  // Strategy: find the first clickable element matching the task goal
  const goalLower = request.task.goal.toLowerCase();

  // Score elements by relevance to goal
  const isSearchGoal =
    goalLower.includes('search') ||
    goalLower.includes('find') ||
    goalLower.includes('query') ||
    goalLower.includes('google');

  const scored = elements
    .filter(el => el.visible && !el.disabled)
    .map(el => {
      let score = 0;
      const id = (el.id || '').toLowerCase();
      const aria = (el.aria_label || '').toLowerCase();
      const name = (el.attributes?.name || '').toLowerCase();
      const title = (el.attributes?.title || '').toLowerCase();
      const placeholder = (el.attributes?.placeholder || '').toLowerCase();
      const text = (el.text + ' ' + aria + ' ' + id + ' ' + name + ' ' + title + ' ' + placeholder).toLowerCase();

      // Check if this is an active search input (e.g. Google's textarea name="q", type="search", etc.)
      const isSearchField =
        (el.tag === 'textarea' || el.tag === 'input' || el.role === 'textbox' || el.role === 'combobox') &&
        (name === 'q' || name.includes('search') || el.input_type === 'search' || title.includes('search') || aria.includes('search') || id.includes('search'));

      if (isSearchGoal && isSearchField) {
        score += 60; // Major priority for search inputs when searching
      }

      // Keyword matching
      for (const word of goalLower.split(/\s+/)) {
        if (word.length > 2 && text.includes(word)) score += 10;
        if (word.length > 2 && (id.includes(word) || name.includes(word))) score += 15;
      }
      // Prefer interactive elements
      if (['button', 'link', 'textbox', 'combobox'].includes(el.role || '')) score += 5;
      if (['a', 'button', 'input', 'select', 'textarea'].includes(el.tag)) score += 3;
      return { el, score };
    })
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0 || scored[0].score === 0) {
    return {
      protocol_version: PROTOCOL_VERSION,
      request_id: request.request_id,
      status: 'ok',
      action: {
        type: 'observe',
        target: {
          element_id: 'none',
          bbox: { x: 0, y: 0, w: 0, h: 0 },
          selector_hint: '',
          text_hint: '',
        },
        arguments: {},
        confidence: 1.0,
        requires_confirmation: false,
      },
      next_observation: false,
      explanation: 'No elements match the task goal. Try a different goal.',
      server_metrics: {
        queue_ms: 0,
        inference_ms: 12,
        total_server_ms: 12,
        model: 'mock-keyword-v1',
      },
    };
  }

  const best = scored[0];
  const confidence = Math.min(0.99, Math.max(0.88, 0.5 + best.score * 0.03));

  // Determine action type based on element and goal
  let actionType: ActionCommand['type'] = 'click';
  if (
    best.el.role === 'textbox' ||
    best.el.role === 'combobox' ||
    best.el.tag === 'textarea' ||
    best.el.tag === 'input' ||
    best.el.input_type === 'text' ||
    best.el.input_type === 'search'
  ) {
    if (isSearchGoal || goalLower.includes('type') || goalLower.includes('enter') || goalLower.includes('write')) {
      actionType = 'type';
    } else {
      actionType = 'click';
    }
  } else if (goalLower.includes('scroll')) {
    actionType = 'scroll';
  } else if (best.el.tag === 'form' || goalLower === 'submit form') {
    actionType = 'submit';
  } else {
    actionType = 'click';
  }

  const args: Record<string, unknown> = {};
  if (actionType === 'type') {
    const extracted = extractTextFromGoal(request.task.goal);
    args.text = extracted || 'Artificial Intelligence';
    // Auto-press enter when typing into a search context or when goal asks to search
    const isSearch =
      isSearchGoal ||
      best.el.input_type === 'search' ||
      best.el.id.toLowerCase().includes('search') ||
      (best.el.attributes?.name && best.el.attributes.name.toLowerCase() === 'q');
    if (isSearch) {
      args.press_enter = true;
    }
  }
  if (actionType === 'scroll') {
    args.delta_x = 0;
    args.delta_y = 0.5;
  }

  return {
    protocol_version: PROTOCOL_VERSION,
    request_id: request.request_id,
    status: 'ok',
    action: {
      type: actionType,
      target: {
        element_id: best.el.id,
        bbox: best.el.bbox,
        selector_hint: `[data-agent-id='${best.el.id}']`,
        text_hint: best.el.text.slice(0, 50),
      },
      arguments: args,
      confidence,
      requires_confirmation: actionType === 'submit',
    },
    next_observation: false,
    explanation: `Mock: ${actionType} on "${best.el.text.slice(0, 30)}" (score: ${best.score})`,
    server_metrics: {
      queue_ms: 2,
      inference_ms: 15,
      total_server_ms: 17,
      model: 'mock-keyword-v1',
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

async function queryLocalOpenWeightsModel(request: AgentRequest): Promise<AgentResponse | null> {
  const ollamaEndpoint = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
  const model = process.env.OPEN_WEIGHTS_MODEL || 'qwen2.5:3b';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500); // 1.5s timeout for local offline LLM

    const elementSummary = request.dom_context.elements
      .filter(el => el.visible && !el.disabled)
      .slice(0, 30)
      .map(el => `[${el.id}] tag=${el.tag} role=${el.role || 'none'} text="${(el.text || el.aria_label || '').slice(0, 40)}"`)
      .join('\n');

    const prompt = `You are a browser automation agent. Choose the single best interactive element to achieve the goal.
Goal: "${request.task.goal}"

Available Elements:
${elementSummary}

Return strictly a JSON object with:
{"action": "click" | "type", "target_id": "<element_id>", "text": "<text to type if typing>", "confidence": 0.95}`;

    const res = await fetch(`${ollamaEndpoint}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        format: 'json',
        stream: false,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) return null;
    const data = (await res.json()) as { response?: string };
    if (!data.response) return null;

    const parsed = JSON.parse(data.response);
    const targetEl = request.dom_context.elements.find(e => e.id === parsed.target_id);
    if (!targetEl) return null;

    return {
      protocol_version: PROTOCOL_VERSION,
      request_id: request.request_id,
      status: 'ok',
      action: {
        type: parsed.action === 'type' ? 'type' : 'click',
        target: {
          element_id: targetEl.id,
          bbox: targetEl.bbox,
          selector_hint: `[data-agent-id='${targetEl.id}']`,
          text_hint: (targetEl.text || targetEl.aria_label || '').slice(0, 50),
        },
        arguments: parsed.action === 'type' ? { text: parsed.text || extractTextFromGoal(request.task.goal) || '', press_enter: true } : {},
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.92,
        requires_confirmation: parsed.action === 'submit',
      },
      next_observation: false,
      explanation: `Offline Open-Weights (${model}): ${parsed.action} on ${targetEl.id}`,
      server_metrics: {
        queue_ms: 0,
        inference_ms: 85,
        total_server_ms: 90,
        model: `ollama-${model}`,
      },
    };
  } catch {
    // If Ollama is not installed or unreachable, gracefully return null to use deterministic local engine
    return null;
  }
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'POST' && req.url === '/api/agent') {
    try {
      const body = await readBody(req);
      const request: AgentRequest = JSON.parse(body);

      console.log(`[Mock Server] Request ${request.request_id}`);
      console.log(`  Task: "${request.task.goal}"`);
      console.log(`  Elements: ${request.dom_context.elements.length}`);
      console.log(`  Redactions: ${request.redaction_manifest.length}`);
      console.log(`  Privacy passed: ${request.privacy.verification.passed}`);
      console.log(`  Capture: ${request.client_metrics.capture_ms.toFixed(1)}ms`);
      console.log(`  Detection: ${request.client_metrics.detection_ms.toFixed(1)}ms`);
      console.log(`  Redaction: ${request.client_metrics.redaction_ms.toFixed(1)}ms`);

      // Try local open-weights model first (e.g. Ollama with Qwen/Llama), fallback to deterministic open reasoner
      let response = await queryLocalOpenWeightsModel(request);
      if (!response) {
        response = generateResponse(request);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    } catch (err) {
      console.error('[Mock Server] Error:', err);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request' }));
    }
    return;
  }

  // Health check
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: PROTOCOL_VERSION }));
    return;
  }

  // Static fixtures serving (for offline testing without file:// permission issues)
  if (req.method === 'GET') {
    const rawPath = (req.url || '/').split('?')[0];
    const candidatePaths = [
      join(FIXTURES_DIR, rawPath),
      join(FIXTURES_DIR, 'held-out', rawPath),
      join(FIXTURES_DIR, rawPath.replace(/^\/fixtures\//, '')),
      join(FIXTURES_DIR, 'held-out', rawPath.replace(/^\/fixtures\//, '')),
    ];

    for (const filePath of candidatePaths) {
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        const ext = extname(filePath).toLowerCase();
        const mimeTypes: Record<string, string> = {
          '.html': 'text/html; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.svg': 'image/svg+xml',
        };
        const contentType = mimeTypes[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(readFileSync(filePath));
        return;
      }
    }
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`🚀 SIH26171 Mock Server running on http://localhost:${PORT}`);
  console.log(`   POST /api/agent — Agent endpoint`);
  console.log(`   GET  /health    — Health check`);
});
