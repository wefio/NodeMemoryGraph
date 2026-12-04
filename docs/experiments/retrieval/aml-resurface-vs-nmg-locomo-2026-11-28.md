# Head-to-Head LoCoMo Retrieval Comparison: Resurface (`01_lilysttail`) vs NMG HTTP (`@20` & `@100`)

[简体中文](aml-resurface-vs-nmg-locomo-2026-11-28.zh-CN.md) · [Terms](aml-resurface-vs-nmg-locomo-2026-11-28.terms.yaml)

Across all 10 conversations (`5,882` turns, `1,528` valid evidence-bearing Category 1–4 questions; `8` questions with missing dataset evidence labels excluded) in `locomo10.json` under identical `/add` chunking (`<= 20` messages / `<= 2,000` words per request) and identical local CUDA `BAAI/bge-m3` (`1024d`) embeddings, **NMG Hybrid Base (`nmg_hybrid_base`)** outperformed **Resurface (`01_lilysttail__aml-textual-memory`, `RECALL_PATHS=keyword,dense`, `NEIGHBOUR_CANDIDATES=1`)** across every retrieval metric at both `@20` and `@100`: **`EvidenceRecall@20` `79.79%` vs `67.44%` (`+12.35pt`, paired W/L/T = `286/40/1202`)**, **`AllEvidence@20` `73.76%` vs `61.13%` (`+12.63pt`, paired W/L/T = `216/23/1289`)**, **`EvidenceRecall@100` `92.41%` vs `86.77%` (`+5.64pt`, paired W/L/T = `173/25/1330`)**, and **`AllEvidence@100` `87.63%` vs `80.24%` (`+7.39pt`, paired W/L/T = `130/17/1381`)**, while cutting ingestion time nearly in half (`63.8s` vs `117.5s`).

## Protocol & Fairness Controls

1. **Matched Corpus & Eligibility:** `locomo10.json` (`10` conversations, `conv-26`..`conv-50`). Category 5 (adversarial) and `8` questions referencing non-existent `dia_id` labels are excluded, leaving `1,528` questions (`Cat 1` multi-hop `279`, `Cat 2` temporal `320`, `Cat 3` open-domain/inference `89`, `Cat 4` single-hop factual `840`).
2. **Matched `/add` & Embeddings:** Both services receive identical chunked `POST /add` batches (`role`, `content`, `timestamp` in Unix ms) and call the same local CUDA `BAAI/bge-m3` (`1024d`) OpenAI-compatible embedding server (`HF_HUB_OFFLINE=1`).
3. **Five Compared Arms (`evals/associative-gnn/aml-locomo-head-to-head.py`):**
   - `resurface_lexical` / `resurface_hybrid`: `01_lilysttail__aml-textual-memory` (`app.main:app`, `NEIGHBOUR_CANDIDATES=1`, `RERANK_ENABLED=0`, `DASHSCOPE_DIM=1024`).
   - `nmg_lexical`: NMG HTTP (`src/cli/main.ts http`) without dense embeddings (`preprocessMessages: true`).
   - `nmg_hybrid_base`: Default NMG HTTP hybrid search (`preprocessMessages: true`, `associativeTail: false`).
   - `nmg_hybrid_3tier`: Opt-in single-shot HTTP cross-session tail (`associativeTail: true`, reserving `2` slots at `@20` and `4` slots at `@100` in `HttpMemoryService.appendCrossSessionTail`).
4. **Scope Note:** Retrieval-only benchmark (`--qa-subset` skipped per user direction).

## Headline Retrieval Results (`n = 1,528` Questions)

| Cutoff | Arm | Hit Rate | Evidence Recall | All-Evidence | MRR | Mean Chars | Latency (ms) | Ingest (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `@20` | `resurface_lexical` | 71.34% | 64.94% | 59.49% | 0.5261 | 3,310.5 | 24.50 | 8.5 |
| `@20` | **`nmg_lexical`** | **76.64%** | **70.13%** | **64.40%** | **0.6383** | 3,435.4 | **19.95** | 9.8 |
| `@20` | `resurface_hybrid` | 74.54% | 67.44% | 61.13% | 0.5090 | 2,980.3 | 116.64 | 117.5 |
| `@20` | **`nmg_hybrid_base`** | **86.45%** | **79.79%** | **73.76%** | 0.6149 | 3,202.9 | **87.40** | **63.8** |
| `@20` | `nmg_hybrid_3tier` | 85.08% | 78.21% | 72.12% | **0.6240** | 3,144.1 | 154.74 | 68.4 |
| `@100` | `resurface_lexical` | 82.40% | 75.65% | 68.98% | 0.3542 | 13,994.4 | **28.21** | 8.5 |
| `@100` | **`nmg_lexical`** | **87.57%** | **81.93%** | **75.98%** | **0.5617** | 14,816.6 | 31.10 | 9.8 |
| `@100` | `resurface_hybrid` | 92.34% | 86.77% | 80.24% | 0.3134 | 14,370.4 | **35.91** | 117.5 |
| `@100` | **`nmg_hybrid_base`** | **96.14%** | **92.41%** | **87.63%** | **0.5554** | 15,065.2 | 112.46 | **63.8** |
| `@100` | `nmg_hybrid_3tier` | 96.14% | 92.36% | 87.43% | 0.5554 | 15,025.9 | 158.92 | 68.4 |

## Per-Category Evidence Recall (`@20` / `@100`)

| Arm | Cat 1 (Multi-hop, n=279) | Cat 2 (Temporal, n=320) | Cat 3 (Open/Infer, n=89) | Cat 4 (Single-hop, n=840) |
| --- | ---: | ---: | ---: | ---: |
| `resurface_lexical` | 35.36% / 49.23% | 74.87% / 85.60% | 35.51% / 47.62% | 74.11% / 83.61% |
| `nmg_lexical` | 46.67% / 64.37% | 77.84% / 88.54% | 37.53% / 52.17% | 78.43% / 88.39% |
| `resurface_hybrid` | 38.83% / 68.06% | 78.62% / 91.87% | 36.06% / 60.39% | 76.01% / 93.83% |
| **`nmg_hybrid_base`** | **53.80% / 81.99%** | **84.58% / 94.40%** | **48.42% / 71.59%** | **89.92% / 97.32%** |
| `nmg_hybrid_3tier` | 52.81% / 81.79% | 83.02% / 94.40% | 48.33% / 71.25% | 87.98% / 97.32% |

## Key Findings & Design Decision

1. **Strong `@20` & `@100` Lead Without Reranking:** Even with `RERANK_ENABLED=0` on both systems, `nmg_hybrid_base` leads `resurface_hybrid` by `+14.97pt` on `Cat 1` multi-hop `@20` (`53.80%` vs `38.83%`), `+13.91pt` on `Cat 4` single-hop `@20` (`89.92%` vs `76.01%`), and `+0.2420` MRR at `@100` (`0.5554` vs `0.3134`).
2. **Why `associativeTail` Stays Opt-In (`default: false`) for Static HTTP `data[]`:** Replacing calibrated ranks `19–20` in single-shot `POST /search` `data[]` with heuristic token-bridge candidates (`nmg_hybrid_3tier`) yielded `7` wins vs `43` losses (`ev_rec@20`: `78.21%` vs `79.79%`) because static single-shot QA has no interactive `nmg_get` round or online Implicit CF click feedback. Associative 3-tier cues belong on the interactive Agent Surface (`[assoc]`), while `nmg_hybrid_base` remains the default for single-shot HTTP retrieval.
3. **Write-Policy Bug Caught & Fixed:** Ingestion surfaced a false positive in [write-policy.ts](../../../src/engine/write-policy.ts) where declarative human forgetting (`"I don't remember..."` in `conv-48`) triggered `DO_NOT_RETAIN_PATTERNS`; refined the regex with a subject lookbehind and exempted `writeSource: "import"` from model-intent filters while keeping secret scanning unconditional.
