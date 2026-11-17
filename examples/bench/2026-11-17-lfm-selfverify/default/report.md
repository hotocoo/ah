# Benchmark: `llamacpp/DavidAU/LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF:Q8_0`

- Run: `bench_2026-11-17T11-55-06_llamacpp_DavidAU_LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF_Q8_` · 2026-11-17T11:55:06.300Z → 2026-11-17T13:37:45.005Z
- ah 0.1.0 @ 3f8e2a2 · 3 trials per task · features: {"contextSizing":true,"textToolParsing":true,"compactTools":true,"projectFacts":true,"tolerantEdits":true,"recoveries":true,"evidence":true,"memory":false,"extensions":false,"parallelTools":true,"selfVerify":false,"memoryLinks":true,"dream":true}
- Hardware: Apple M4 Max · 64 GB · 16 threads
- Runtime: llamacpp b11960-8642541b2 (http://127.0.0.1:8097)
- Generation: {"temperature":0.1,"topK":50,"templateKwargs":{"enable_thinking":true}} (from model card LiquidAI/LFM2.5-2.6B) · context 32768 · tools native

## Overall

| metric | value |
|---|---|
| trials passed | 9/15 (60%, 95% CI 36%–80%) |
| mean pass@1 | 60% |
| mean pass@3 | 80% |
| mean pass^3 (all trials pass) | 40% |
| tasks solved at least once | 4/5 |
| mean partial score | 100% |
| harness verdict agrees with grader | 13/15 |
| tasks solved every trial | 2/5 |
| wall time p50 / p95 per trial | 336.7s / 897.5s |
| mean TTFT | 1.9s |
| mean prefill / decode | 1131.2 / 43.5 tok/s |
| tokens in / out | 969402 / 173380 |
| tool error rate | 17% |
| tool calls recovered from text | 0 |
| energy | 71.55 Wh |

## Per task

| task | lang | diff. | pass | pass@1 | pass^3 | 95% CI | mean time | turns | tool err | decode tok/s | failures |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ts-bugfix-pagination | typescript | 1 | 2/3 | 67% | 0% | 21%–94% | 244.3s | 12.3 | 3.0 | 74.4 | grader×1 |
| ts-debug-cross-file | typescript | 3 | 3/3 | 100% | 100% | 44%–100% | 83.2s | 7.0 | 1.0 | 26.9 | - |
| ts-feature-lru | typescript | 3 | 0/3 | 0% | 0% | 0%–56% | 880.9s | 16.3 | 4.3 | 44.5 | max_turns×1 timeout×2 |
| ts-multifile-rename | typescript | 3 | 3/3 | 100% | 100% | 44%–100% | 308.7s | 14.0 | 2.3 | 34.9 | - |
| ts-write-tests | typescript | 4 | 1/3 | 33% | 0% | 6%–79% | 499.1s | 13.7 | 4.0 | 36.7 | max_turns×1 timeout×1 |

## Failed trials

### ts-bugfix-pagination #2 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.41ms]

 8 pass
 1 fail
 19 expect() calls
Ran 9 tests across 2 files. [3.00ms]
```

### ts-feature-lru #1 — max_turns

```
Builtins: "bun:test" 

Elapsed: 4ms | User: 3ms | Sys: 3ms
RSS: 14.43 MB | Peak: 14.43 MB | Commit: 40.52 MB | Faults: 85 | Machine: 0.1 TB

panic(main thread): Segmentation fault at address 0x5
oh no: Bun has crashed. This indicates a bug in Bun, not your code.

To send a redacted crash report to Bun's team,
please file a GitHub issue using the link below:

 https://bun.report/1.4.0/Mt134cbb9aAggggCmzmsWu217vB+tx2rBmu44vB21+yoBm+/7sB24t2H+ni2Hu+g2Hm9/1Hum40H+xgDuqxB+mlB__A2AK
```

### ts-feature-lru #2 — timeout: aborted

```
-   [
-     "a",
-     1,
-   ],
- ]
+ []

- Expected  - 6
+ Received  + 1

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-xusD2X/ts-feature-lru/hidden/lru.hidden.test.ts:22:14)
(fail) onEvict [0.10ms]
```

### ts-feature-lru #3 — timeout: aborted

```

7 |     cache = new LRUCache(3, onEvict: () => {});
                                                 ^
error: Unexpected )
    at /private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-2QnPfY/ts-feature-lru/src/lru.test.ts:7:46
-------------------------------


 0 pass
 2 fail
 2 errors
Ran 2 tests across 2 files. [3.00ms]
```

### ts-write-tests #2 — max_turns

```
src/slugify.test.ts:

# Unhandled error between tests
-------------------------------
error: Cannot find module '../slugify' from '/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-bqKxg8/ts-write-tests/src/slugify.test.ts'
-------------------------------


 0 pass
 1 fail
 1 error
Ran 1 test across 1 file. [2.00ms]
```

### ts-write-tests #3 — timeout: aborted

```
error: expect(received).toBe(expected)

Expected: "日本語"
Received: ""

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-WrayrT/ts-write-tests/src/slugify.test.ts:64:28)
(fail) slugify > should handle non-ASCII letters correctly [0.20ms]

 9 pass
 1 fail
 24 expect() calls
Ran 10 tests across 1 file. [3.00ms]
```

