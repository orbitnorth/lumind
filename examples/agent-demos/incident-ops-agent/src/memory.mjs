import { openMemory as openLumindMemory } from "../../shared-memory.mjs";

function normalizeMemory(item) {
  if (!item) return null;
  const m = item.memory ?? item;
  return {
    id: m.id ?? item.memoryId,
    kind: m.kind ?? item.kind ?? "memory",
    content: m.content ?? item.preview ?? item.content ?? "",
    score: item.score ?? m.score,
  };
}

export async function openMemory(config) {
  const memory = await openLumindMemory(config);
  return {
    ...memory,
    async packContext({ service, question, budgetTokens = 700 }) {
      const scope = service ? { subject: `service:${service}` } : undefined;
      const packed = await memory.pack(
        `Incident ops context for service=${service ?? "unknown"}. Question: ${question}`,
        { scope, budgetTokens },
      );
      const items = packed.items ?? packed.manifest?.items ?? packed.manifest?.memories ?? [];
      return {
        scope,
        text: packed.context ?? packed.text ?? "",
        memories: items.map(normalizeMemory).filter(Boolean),
        manifest: packed.manifest ?? null,
      };
    },
    async rememberFact({ content, service, kind = "semantic", confidence = 0.9, metadata = {} }) {
      return memory.remember(content, {
        kind,
        scope: service ? { subject: `service:${service}` } : undefined,
        confidence,
        metadata: { service, ...metadata },
      });
    },
    async recallFacts({ service, query, k = 8 }) {
      const result = await memory.recall(query, {
        scope: service ? { subject: `service:${service}` } : undefined,
        k,
      });
      const items = Array.isArray(result) ? result : (result?.items ?? result?.memories ?? []);
      return items.map(normalizeMemory).filter(Boolean);
    },
  };
}

export function summarizeMemories(memories) {
  if (!memories?.length) return ["- (no memories)"];
  return memories.map((m) => {
    const kind = m.kind ?? "memory";
    const content = m.content ?? m.preview ?? "";
    return `- [${kind}] ${content}`;
  });
}
