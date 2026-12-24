# Lumind eval report — fixture

Generated: 2026-12-24T18:37:13.488Z
Suite: `fixture` · Questions: 8 · Systems: lumind, full-context, bm25
Embedder: local-onnx:Xenova/all-MiniLM-L6-v2 (384d) · Tokenizer: gpt-tokenizer/o200k_base (exact)
Answerer: offline extractive stand-in (not an LLM) · Correctness: normalized gold containment · Cost: not measured (offline)

| System | Accuracy | Correct | Mean tokens | p95 latency (ms) | Cost |
| --- | ---: | ---: | ---: | ---: | --- |
| lumind | 1.000 | 8/8 | 30 | 125.5 | n/a (offline) |
| full-context | 1.000 | 8/8 | 19 | 4.2 | n/a (offline) |
| bm25 | 1.000 | 8/8 | 19 | 67.3 | n/a (offline) |

Fixture suite: synthetic smoke cases that verify harness plumbing. Not a quality claim — do not quote these numbers as benchmark results.
