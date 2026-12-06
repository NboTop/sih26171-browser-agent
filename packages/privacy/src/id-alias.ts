// ─── packages/privacy/src/id-alias.ts ───
// Page-authored element ids can carry names or secrets. Right before a request
// leaves the device, every id is replaced with an opaque one; the mapping stays
// local and is used to translate the reasoner's answer back.

import type { AgentRequest } from '@sih26171/protocol';

export interface AliasedRequest {
  request: AgentRequest;
  /** Translates element ids in a response back to the real ones. */
  restore: <T extends { action?: { target?: { element_id?: string } } }>(response: T) => T;
}

export function aliasElementIds(request: AgentRequest): AliasedRequest {
  const toAlias = new Map<string, string>();
  const toReal = new Map<string, string>();

  const elements = request.dom_context.elements.map((el, i) => {
    const alias = `e_${i + 1}`;
    if (!toAlias.has(el.id)) {
      toAlias.set(el.id, alias);
      toReal.set(alias, el.id);
    }
    return { ...el, id: alias, attributes: { ...el.attributes, data_agent_id: alias } };
  });

  const outgoing: AgentRequest = {
    ...request,
    dom_context: { ...request.dom_context, elements },
    redaction_manifest: request.redaction_manifest.map(entry => ({
      ...entry,
      element_id: toAlias.get(entry.element_id) ?? '',
    })),
  };

  return {
    request: outgoing,
    restore: response => {
      const id = response?.action?.target?.element_id;
      if (id && toReal.has(id)) {
        return { ...response, action: { ...response.action, target: { ...response.action!.target, element_id: toReal.get(id)! } } };
      }
      return response;
    },
  };
}
