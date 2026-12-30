// Text utilities: tokenizing, shingles, MinHash, hashed n-gram embeddings, BM25.
//
// The "embedding" is a deterministic hashed bag-of-words + char n-gram vector.
// It is a STAND-IN for a neural embedding model, not a neural model. Same text
// in, same vector out; similar wording gives similar vectors. It does not
// understand meaning the way a trained embedder does.

export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being", "to", "of",
  "and", "or", "in", "on", "at", "for", "by", "with", "from", "that", "this", "it",
  "as", "we", "you", "i", "they", "he", "she", "my", "your", "our", "their", "has",
  "have", "had", "do", "does", "did", "not", "no", "never", "n't", "but", "if",
  "then", "than", "so", "just", "also", "can", "will", "would", "should", "could",
  "there", "here", "what", "when", "where", "which", "who", "how", "its", "into",
]);

export function contentWords(text: string): string[] {
  return tokenize(text).filter((t) => !STOPWORDS.has(t) && t.length > 1);
}

// Rough token estimate: ~4 characters per token. Used for budget accounting and
// labelled as an estimate everywhere it appears.
export function tokenEstimate(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function shingles(tokens: readonly string[], n: number): string[] {
  if (tokens.length === 0) return [];
  if (tokens.length < n) return tokens.map((t) => `s:${t}`);
  const out: string[] = [];
  for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
  return out;
}

export function hashString(s: string, salt = 0): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const MAX_U32 = 0xffffffff;

export function minhashSignature(text: string, numHashes = 64, ngram = 3): Uint32Array {
  const sh = shingles(tokenize(text), ngram);
  const sig = new Uint32Array(numHashes).fill(MAX_U32);
  for (let h = 0; h < numHashes; h++) {
    const salt = Math.imul(h + 1, 2654435761) >>> 0;
    let m = MAX_U32;
    for (const s of sh) {
      const v = hashString(s, salt);
      if (v < m) m = v;
    }
    sig[h] = m;
  }
  return sig;
}

export function jaccardEstimate(a: Uint32Array, b: Uint32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let same = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same++;
  return same / a.length;
}

// Hashed word + char-4gram embedding with sublinear TF, L2-normalized.
export function embed(text: string, dims = 256): Float64Array {
  const toks = tokenize(text);
  const feats: string[] = toks.map((t) => `w:${t}`);
  for (const t of toks) {
    const padded = `#${t}#`;
    for (let i = 0; i + 4 <= padded.length; i++) feats.push(`c:${padded.slice(i, i + 4)}`);
  }
  const counts = new Map<string, number>();
  for (const f of feats) counts.set(f, (counts.get(f) ?? 0) + 1);
  const v = new Float64Array(dims);
  for (const [f, c] of counts) {
    const idx = hashString(f) % dims;
    v[idx] = (v[idx] as number) + 1 + Math.log(c);
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dims; i++) v[i] = (v[i] as number) / norm;
  return v;
}

export function cosine(a: Float64Array, b: Float64Array): number {
  let d = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) d += (a[i] as number) * (b[i] as number);
  return d;
}

// Lightweight English inflection stemmer used inside BM25 so plurals and
// common verb endings ("cocktails"<->"cocktail", "tanks"<->"tank",
// "visited"<->"visit", "berries"<->"berry") match without pulling in a
// heavyweight NLP dependency.
function bm25Stem(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length >= 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && word.length >= 5 && /(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length >= 4) return word.slice(0, -1);
  if (word.endsWith("ing") && word.length >= 6) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length >= 5) return word.slice(0, -2);
  return word;
}

// Standard BM25 over a fixed document set.
// Uses stopword-filtered, lightly stemmed content words when the query contains
// any (falling back to all tokens otherwise) and precomputes per-doc
// term-frequency maps for O(docs + queryTerms * matchingDocs) performance.
export function bm25Scores(
  query: string,
  docs: readonly string[],
  k1 = 1.5,
  b = 0.75,
): number[] {
  const qContent = contentWords(query);
  const qTerms = [...new Set((qContent.length > 0 ? qContent : tokenize(query)).map(bm25Stem))];
  const N = docs.length;
  if (N === 0 || qTerms.length === 0) return new Array(N).fill(0);

  const docLengths = new Array<number>(N);
  const docTfs = new Array<Map<string, number>>(N);
  let totalLen = 0;
  for (let i = 0; i < N; i++) {
    const tokens = tokenize(docs[i] as string);
    docLengths[i] = tokens.length;
    totalLen += tokens.length;
    const tf = new Map<string, number>();
    for (let j = 0; j < tokens.length; j++) {
      const t = bm25Stem(tokens[j] as string);
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    docTfs[i] = tf;
  }
  const avgdl = totalLen / Math.max(1, N) || 1;
  const qTermSet = new Set(qTerms);
  const df = new Map<string, number>();
  for (const term of qTermSet) {
    let n = 0;
    for (let i = 0; i < N; i++) {
      if ((docTfs[i] as Map<string, number>).has(term)) n++;
    }
    df.set(term, n);
  }
  const idfByTerm = new Map<string, number>();
  for (const term of qTermSet) {
    const n = df.get(term) ?? 0;
    idfByTerm.set(term, Math.log(1 + (N - n + 0.5) / (n + 0.5)));
  }

  const out = new Array<number>(N);
  for (let i = 0; i < N; i++) {
    const tf = docTfs[i] as Map<string, number>;
    const dl = docLengths[i] as number;
    const denomBase = k1 * (1 - b + b * (dl / avgdl));
    let score = 0;
    for (const term of qTerms) {
      const f = tf.get(term);
      if (!f) continue;
      score += (idfByTerm.get(term) as number) * ((f * (k1 + 1)) / (f + denomBase));
    }
    out[i] = score;
  }
  return out;
}

// Reciprocal rank fusion over ranked id lists (k=60, the common default).
export function rrfFuse(paths: readonly (readonly string[])[], k = 60): Map<string, number> {
  const out = new Map<string, number>();
  for (const ranked of paths) {
    ranked.forEach((id, i) => {
      out.set(id, (out.get(id) ?? 0) + 1 / (k + i + 1));
    });
  }
  return out;
}

export function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
