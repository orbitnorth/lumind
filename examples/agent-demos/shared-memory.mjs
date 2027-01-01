import { createLumind } from "lumind";

export async function openMemory({ mode, dbPath, url, apiKey, agentId = "demo-agent" }) {
  const lm = mode === "hosted"
    ? createLumind({ url, apiKey })
    : createLumind({ dbPath });

  return {
    mode,
    agentId,
    async remember(content, { kind = "semantic", scope = {}, metadata = {} } = {}) {
      return lm.remember({
        content,
        kind,
        scope: { agentId, ...scope },
        source: { kind: "chat", trust: "trusted" },
        metadata,
      });
    },
    async recall(query, { scope = {}, k = 5 } = {}) {
      return lm.recall({ query, scope: { agentId, ...scope }, k });
    },
    async pack(query, { scope = {}, budgetTokens = 500 } = {}) {
      return lm.pack({ query, scope: { agentId, ...scope }, budgetTokens });
    },
    async health() {
      if (typeof lm.health === "function") return lm.health();
      return null;
    },
    async close() { if (typeof lm.close === "function") await lm.close(); },
    raw: lm,
  };
}
