// E2: Retrieval strategies on a labeled synthetic QA set.
//
// Methods: BM25 only, vector only (hashed n-gram embedding stand-in),
// hybrid RRF k=60, + heuristic reranker, + MMR (lambda 0.5/0.6/0.7).
// Metrics: precision@k, recall@k, duplicate rate in top-k.
//
// Run: node experiments/e2-retrieval.ts
import { saveResult } from "./lib/io.ts";
import { duplicateRateAtK, precisionAtK, recallAtK } from "./lib/metrics.ts";
import { mean, mulberry32, round, shuffle, type Rng } from "./lib/rng.ts";
import { bigramOverlap, bm25Scores, cosine, embed, phraseBonus } from "./lib/text.ts";

type Doc = { id: number; text: string; topic: string; entity: string; code: string };
type Query = { id: number; text: string; type: "entity" | "identifier" | "paraphrase" | "topical"; gold: Set<number> };
type Method = "bm25" | "vector" | "rrf" | "rerank" | "mmr-0.5" | "mmr-0.6" | "mmr-0.7";

const TOPICS = [
  "billing", "authentication", "vector search", "deployment", "support", "analytics",
  "security", "onboarding", "pricing", "mobile", "database", "email",
];
const SYNONYMS: Record<string, string> = {
  billing: "cost invoice", authentication: "login signin", "vector search": "embedding similarity",
  deployment: "release ship", support: "help desk", analytics: "dashboard metrics",
  security: "access control", onboarding: "first steps", pricing: "plan tiers",
  mobile: "ios android", database: "storage sql", email: "notification inbox",
};
const KEYWORDS = ["latency", "quota", "token", "schema", "queue", "policy", "cache", "index", "webhook", "tenant", "retry", "audit"];
const VERBS = ["handles", "documents", "processes", "validates", "streams"];
const NOUNS = ["requests", "events", "records", "payloads", "sessions"];

function makeDocs(rnd: Rng): Doc[] {
  const docs: Doc[] = [];
  let id = 0;
  for (const topic of TOPICS) {
    for (let j = 0; j < 8; j++) {
      const entity = `Project ${topic.split(" ")[0]}${j}`;
      const code = `SKU-${1000 + id * 7}-${String.fromCharCode(65 + (id % 26))}`;
      const k1 = KEYWORDS[Math.floor(rnd() * KEYWORDS.length)];
      const k2 = KEYWORDS[Math.floor(rnd() * KEYWORDS.length)];
      const verb = VERBS[Math.floor(rnd() * VERBS.length)];
      const noun = NOUNS[Math.floor(rnd() * NOUNS.length)];
      const text = `${entity} (${code}) ${verb} ${topic} ${noun}. It covers ${k1} and ${k2}. The ${topic} team owns this with ${k1} dashboards.`;
      docs.push({ id: id++, text, topic, entity, code });
    }
  }
  // Cross-topic distractors: same vocabulary, different topic.
  for (let i = 0; i < 24; i++) {
    const topic = TOPICS[Math.floor(rnd() * TOPICS.length)] as string;
    const entity = `Shared Service ${i}`;
    const code = `SKU-${5000 + i}-Z`;
    const k1 = KEYWORDS[Math.floor(rnd() * KEYWORDS.length)];
    const text = `${entity} (${code}) handles ${topic} requests. It mentions ${k1} and ${topic} in shared documentation.`;
    docs.push({ id: id++, text, topic: "shared", entity, code });
  }
  return docs;
}

function makeQueries(rnd: Rng, docs: Doc[]): Query[] {
  const queries: Query[] = [];
  let qid = 0;
  const byTopic = (topic: string) => docs.filter((d) => d.topic === topic);
  for (let i = 0; i < 15; i++) {
    const d = docs[Math.floor(rnd() * 96)] as Doc;
    queries.push({ id: qid++, text: `Where is ${d.entity} documented?`, type: "entity", gold: new Set(docs.filter((x) => x.entity === d.entity).map((x) => x.id)) });
  }
  for (let i = 0; i < 10; i++) {
    const d = docs[Math.floor(rnd() * 96)] as Doc;
    queries.push({ id: qid++, text: `Which service handles ${d.code}?`, type: "identifier", gold: new Set([d.id]) });
  }
  for (let i = 0; i < 10; i++) {
    const topic = TOPICS[Math.floor(rnd() * TOPICS.length)] as string;
    const syn = SYNONYMS[topic] as string;
    queries.push({ id: qid++, text: `How does ${syn} work?`, type: "paraphrase", gold: new Set(byTopic(topic).map((x) => x.id)) });
  }
  for (let i = 0; i < 10; i++) {
    const topic = TOPICS[Math.floor(rnd() * TOPICS.length)] as string;
    const kw = KEYWORDS[Math.floor(rnd() * KEYWORDS.length)] as string;
    queries.push({ id: qid++, text: `${topic} ${kw}`, type: "topical", gold: new Set(byTopic(topic).map((x) => x.id)) });
  }
  return queries;
}

function rankByScores(scores: number[]): number[] {
  return scores.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s).map((x) => x.i);
}

function rrf(lists: number[][], k = 60): number[] {
  const score = new Map<number, number>();
  for (const list of lists) {
    list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)));
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

function mmrRank(queryVec: Float64Array, cand: number[], vecs: Map<number, Float64Array>, rel: Map<number, number>, lambda: number, limit = 20): number[] {
  const selected: number[] = [];
  const pool = [...cand];
  while (pool.length > 0 && selected.length < limit) {
    let best = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const id of pool) {
      const v = vecs.get(id) as Float64Array;
      const relScore = rel.get(id) ?? 0;
      let maxSim = 0;
      for (const s of selected) maxSim = Math.max(maxSim, cosine(v, vecs.get(s) as Float64Array));
      const score = lambda * relScore - (1 - lambda) * maxSim;
      if (score > bestScore) {
        bestScore = score;
        best = id;
      }
    }
    selected.push(best);
    pool.splice(pool.indexOf(best), 1);
  }
  return selected;
}

const docs = makeDocs(mulberry32(42));
const queries = makeQueries(mulberry32(7), docs);
const docTexts = docs.map((d) => d.text);
const docVecs = new Map(docs.map((d) => [d.id, embed(d.text)]));

type Row = { queryId: number; type: Query["type"]; method: Method; p5: number; r5: number; dup5: number };
const rows: Row[] = [];

for (const q of queries) {
  const qv = embed(q.text);
  const bm = bm25Scores(q.text, docTexts);
  const vecScores = docs.map((d) => cosine(qv, docVecs.get(d.id) as Float64Array));
  const bmRank = rankByScores(bm);
  const vecRank = rankByScores(vecScores);
  const fused = rrf([bmRank, vecRank]);
  const cand = fused.slice(0, 20);
  const bmMax = Math.max(...bm);
  const rel = new Map<number, number>();
  for (const id of cand) {
    const normBm = bmMax > 0 ? (bm[id] as number) / bmMax : 0;
    const score = 0.45 * normBm + 0.3 * bigramOverlap(q.text, docs[id]!.text) + 0.25 * phraseBonus(q.text, docs[id]!.text);
    rel.set(id, score);
  }
  const reranked = [...cand].sort((a, b) => (rel.get(b) ?? 0) - (rel.get(a) ?? 0));
  const ranks: Record<Method, number[]> = {
    bm25: bmRank,
    vector: vecRank,
    rrf: fused,
    rerank: reranked,
    "mmr-0.5": mmrRank(qv, reranked, docVecs, rel, 0.5),
    "mmr-0.6": mmrRank(qv, reranked, docVecs, rel, 0.6),
    "mmr-0.7": mmrRank(qv, reranked, docVecs, rel, 0.7),
  };
  for (const method of Object.keys(ranks) as Method[]) {
    const r = ranks[method];
    rows.push({
      queryId: q.id,
      type: q.type,
      method,
      p5: round(precisionAtK(r, q.gold, 5)),
      r5: round(recallAtK(r, q.gold, 5)),
      dup5: round(duplicateRateAtK(r, docVecs, 5)),
    });
  }
}

const METHODS: Method[] = ["bm25", "vector", "rrf", "rerank", "mmr-0.5", "mmr-0.6", "mmr-0.7"];
const summary = METHODS.map((method) => {
  const rs = rows.filter((r) => r.method === method);
  const byType = Object.fromEntries(
    ["entity", "identifier", "paraphrase", "topical"].map((t) => {
      const sub = rs.filter((r) => r.type === t);
      return [t, { p5: round(mean(sub.map((r) => r.p5))), r5: round(mean(sub.map((r) => r.r5))), dup5: round(mean(sub.map((r) => r.dup5))) }];
    }),
  );
  return {
    method,
    p5: round(mean(rs.map((r) => r.p5))),
    r5: round(mean(rs.map((r) => r.r5))),
    dup5: round(mean(rs.map((r) => r.dup5))),
    byType,
  };
});

// k sensitivity for the headline methods.
const kSweep = [3, 5, 10].map((k) => {
  const out: Record<string, number> = {};
  for (const method of ["bm25", "vector", "rrf", "rerank"] as Method[]) {
    let p = 0;
    for (const q of queries) {
      // recompute quickly for k != 5 using the same rank logic
      const bm = rankByScores(bm25Scores(q.text, docTexts));
      const vec = rankByScores(docs.map((d) => cosine(embed(q.text), docVecs.get(d.id) as Float64Array)));
      const fused = rrf([bm, vec]);
      const list = method === "bm25" ? bm : method === "vector" ? vec : method === "rrf" ? fused : fused.slice(0, 20);
      p += precisionAtK(list, q.gold, k);
    }
    out[method] = round(p / queries.length);
  }
  return { k, ...out };
});

// Edge cases: typo query, no-match query, identical documents.
const typoDoc = docs[0] as Doc;
const typoQuery = typoDoc.entity.replace(/o/, "0");
const typoRanks = {
  bm25: rankByScores(bm25Scores(typoQuery, docTexts)).indexOf(typoDoc.id),
  vector: rankByScores(docs.map((d) => cosine(embed(typoQuery), docVecs.get(d.id) as Float64Array))).indexOf(typoDoc.id),
  rrf: rrf([rankByScores(bm25Scores(typoQuery, docTexts)), rankByScores(docs.map((d) => cosine(embed(typoQuery), docVecs.get(d.id) as Float64Array)))]).indexOf(typoDoc.id),
};
const noMatch = "What is the airspeed of an unladen swallow?";
const noMatchTopScores = {
  bm25: round(Math.max(...bm25Scores(noMatch, docTexts))),
  vector: round(Math.max(...docs.map((d) => cosine(embed(noMatch), docVecs.get(d.id) as Float64Array)))),
};
const identical = rankByScores([1, 1, 1, 1, 1]);
const identicalDupRate = round(duplicateRateAtK(identical, new Map([0, 1, 2, 3, 4].map((i) => [i, embed("same text")]))), 5);

const best = summary.reduce((a, b) => (b.p5 > a.p5 ? b : a));
const bestRecall = summary.reduce((a, b) => (b.r5 > a.r5 ? b : a));
const lowestDup = summary.reduce((a, b) => (b.dup5 < a.dup5 ? b : a));
const bmRow = summary.find((s) => s.method === "bm25")!;
const vecRow = summary.find((s) => s.method === "vector")!;
const rrfRow = summary.find((s) => s.method === "rrf")!;

const verdict =
  `Best P@5: ${best.method} (${best.p5}); best R@5: ${bestRecall.method} (${bestRecall.r5}); lowest dup@5: ${lowestDup.method} (${lowestDup.dup5}). ` +
  `BM25 ${bmRow.p5}/${bmRow.r5}, vector ${vecRow.p5}/${vecRow.r5}, RRF ${rrfRow.p5}/${rrfRow.r5} (P/R). ` +
  `Vector is a hashed n-gram stand-in, not a real embedding model.`;

const file = saveResult("e2-retrieval.json", {
  experiment: "e2-retrieval",
  generatedAt: new Date().toISOString(),
  synthetic: true,
  description:
    "120 synthetic docs across 12 topics plus cross-topic distractors; 45 labeled queries of 4 types. Vector retrieval uses a hashed word+char-4gram embedding stand-in, not a neural embedding model.",
  config: { docs: docs.length, queries: queries.length, methods: METHODS, rrfK: 60, mmrLambdas: [0.5, 0.6, 0.7] },
  summary,
  kSweep,
  edgeCases: { typoQuery: typoQuery, typoGoldRank: typoRanks, noMatchTopScores, identicalDocsDupRate: identicalDupRate },
  verdict,
});

console.log(`E2 retrieval: saved ${file}`);
console.log(verdict);
console.log("\nmethod  P@5   R@5   dup@5");
for (const s of summary) console.log(`${s.method.padEnd(8)} ${String(s.p5).padEnd(5)} ${String(s.r5).padEnd(5)} ${s.dup5}`);
