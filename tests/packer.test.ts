import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COST_MODEL,
  packContext,
  type Memory,
  type MemoryKind,
  type PackCandidate,
  type PackInput,
} from "../packages/sdk/src/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

function mem(id: string, content: string, kind: MemoryKind, pinned = false): Memory {
  return {
    id,
    scope: { agentId: "test" },
    kind,
    content,
    contentHash: `hash_${id}`,
    source: { kind: "chat", trust: "trusted" },
    validAt: T0,
    invalidAt: null,
    createdAt: T0,
    expiredAt: null,
    status: "active",
    sensitivity: "normal",
    importance: 0.5,
    metadata: pinned ? { pin: true } : {},
    version: 1,
    lastUsedAt: null,
    useCount: 0,
    legalHold: false,
    scores: { duplicate: 0, contradiction: 0, staleness: 0, pii: 0, missingSource: 0, quality: 1 },
  };
}

// 14 pinned decoys rank above the needle. Each decoy is 9 tokens, the needle 8.
const decoys = Array.from({ length: 14 }, (_, i) => mem(`mem_decoy_${i}`, `Vault access code note ${i}: rotate.`, "working", true));
const needle = mem("mem_needle", "Vault 7 access code: KIWI-42.", "semantic");
const extra = mem("mem_extra", "Vault access requires a badge at the front desk.", "semantic");

const candidates: PackCandidate[] = [
  ...decoys.map((m, i) => ({ memory: m, score: 1 - i * 0.01, bm25: 10 - i * 0.1, vector: 0.4, rank: i + 1 })),
  { memory: needle, score: 0.35, bm25: 3.1, vector: 0.8, rank: 15 },
  { memory: extra, score: 0.2, bm25: 1.2, vector: 0.5, rank: 16 },
];

function makeInput(overrides: Partial<PackInput> = {}): PackInput {
  return {
    requestId: "req_test",
    query: "vault access code",
    budgetTokens: 100,
    candidates,
    pinned: decoys,
    recent: [],
    sections: [
      { name: "pinned", share: 0.1, filter: { pinned: true } },
      { name: "needle", share: 0.7, filter: { kind: "semantic" } },
      { name: "recent", share: 0.2 },
    ],
    placement: "sandwich",
    suppressed: new Map(),
    retrieval: { method: "bm25", pathScores: { bm25: 10, vector: 0.8 }, hybridRequested: "auto" },
    costModel: DEFAULT_COST_MODEL,
    outputTokens: 100,
    adapter: { enabled: false, hits: 0 },
    suppressContradictions: true,
    dedupeAtPack: false,
    ...overrides,
  };
}

test("packer: budget is never exceeded and every included item is accounted for", () => {
  const packed = packContext(makeInput());
  assert.ok(packed.tokens <= 100, `used ${packed.tokens} <= 100`);
  assert.equal(packed.manifest.used, packed.tokens);
  assert.equal(packed.items.length, packed.manifest.items.length);
  const positions = packed.manifest.items.map((i) => i.position);
  assert.deepEqual(positions, positions.map((_, i) => i + 1));
  assert.ok(packed.manifest.items.every((i) => i.reason.length > 0));
});

test("packer: quota-first keeps the needle where a flat top-k drops it", () => {
  const quota = packContext(makeInput());
  const topk = packContext(makeInput({ sections: [{ name: "all", share: 1 }] }));

  assert.ok(quota.items.some((i) => i.memoryId === needle.id), "quota pack includes the needle");
  assert.ok(!topk.items.some((i) => i.memoryId === needle.id), "flat top-k drops the needle at the same budget");
});

test("packer: placement controls where the best items land", () => {
  const start = packContext(makeInput({ placement: "start" }));
  const end = packContext(makeInput({ placement: "end" }));
  const sandwich = packContext(makeInput({ placement: "sandwich" }));

  const scores = (p: typeof start) => p.items.map((i) => i.score);
  assert.deepEqual(scores(start), [...scores(start)].sort((a, b) => b - a));
  assert.deepEqual(scores(end), [...scores(end)].sort((a, b) => a - b));

  const s = scores(sandwich);
  const topTwo = [...s].sort((a, b) => b - a).slice(0, 2);
  assert.deepEqual([s[0], s[s.length - 1]].sort((a, b) => b - a), topTwo, "top two scores sit at both ends");
});

test("packer: contradiction suppression excludes the older item with a stated reason", () => {
  const suppressed = new Map([[extra.id, { byId: needle.id, reason: "update: same topic, newer number" }]]);
  const packed = packContext(makeInput({ suppressed }));
  assert.ok(!packed.items.some((i) => i.memoryId === extra.id));
  const out = packed.manifest.excluded.find((e) => e.memoryId === extra.id);
  assert.equal(out?.reason, "contradiction");
  assert.match(out?.detail ?? "", new RegExp(needle.id));
});

test("packer: pack-time near-duplicate detection is manifest-visible", () => {
  const text = "Vault access code note 0: rotate.";
  const first = mem("mem_first", text, "semantic");
  const second = mem("mem_second", text, "semantic");
  const packed = packContext(
    makeInput({
      dedupeAtPack: true,
      pinned: [],
      sections: [{ name: "all", share: 1 }],
      candidates: [
        { memory: first, score: 1, bm25: 10, vector: 0.4, rank: 1 },
        { memory: second, score: 0.9, bm25: 9, vector: 0.4, rank: 2 },
      ],
    }),
  );
  const out = packed.manifest.excluded.find((e) => e.memoryId === second.id);
  assert.equal(out?.reason, "duplicate");
});

test("packer: dedupeAtPack never collapses near-identical memories with different numbers", () => {
  const first = mem("mem_pb_old", "I ran a charity 5K and beat my personal best time of 27:12.", "episodic");
  const second = mem("mem_pb_new", "I ran a charity 5K and beat my personal best time of 25:50.", "episodic");
  // Force identical vectors (cosine = 1.0) to simulate dense model collapsing numeric updates.
  const vec = new Float64Array(8).fill(1 / Math.sqrt(8));
  const vectors = new Map([[first.id, vec], [second.id, vec]]);
  const packed = packContext(
    makeInput({
      dedupeAtPack: true,
      pinned: [],
      vectors,
      sections: [{ name: "all", share: 1 }],
      candidates: [
        { memory: first, score: 1, bm25: 10, vector: 0.9, rank: 1 },
        { memory: second, score: 0.95, bm25: 9.5, vector: 0.9, rank: 2 },
      ],
    }),
  );
  assert.ok(packed.items.some((i) => i.memoryId === first.id), "older numeric fact kept");
  assert.ok(packed.items.some((i) => i.memoryId === second.id), "newer numeric update NOT collapsed as duplicate");
});
