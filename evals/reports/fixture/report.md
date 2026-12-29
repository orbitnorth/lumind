# Lumind eval report - fixture

Generated: 2026-12-28T22:36:22.581Z
Suite: `fixture` | Questions: 8 | Systems: lumind, full-context, bm25
Embedder: local-onnx:Xenova/all-MiniLM-L6-v2 (384d) | Tokenizer: gpt-tokenizer/o200k_base (exact)
Answerer: offline extractive stand-in (not an LLM) | Correctness: normalized gold containment | Cost: n/a (offline)

| System | Accuracy | Correct | Mean tokens | p95 latency (ms) | Cost |
| --- | ---: | ---: | ---: | ---: | --- |
| lumind | 1.000 | 8/8 | 30 | 89.1 | n/a (offline) |
| full-context | 1.000 | 8/8 | 19 | 0.2 | n/a (offline) |
| bm25 | 1.000 | 8/8 | 19 | 45.1 | n/a (offline) |

Fixture suite: synthetic smoke cases that verify harness plumbing. Not a quality claim - do not quote these numbers as benchmark results.
