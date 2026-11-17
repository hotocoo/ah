# Benchmark: `llamacpp/DavidAU/LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF:Q8_0`

- Run: `bench_2026-11-17T13-37-48_llamacpp_DavidAU_LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF_Q8_` · 2026-11-17T13:37:48.735Z → 2026-11-17T15:14:41.772Z
- ah 0.1.0 @ 3f8e2a2 · 3 trials per task · features: {"contextSizing":true,"textToolParsing":true,"compactTools":true,"projectFacts":true,"tolerantEdits":true,"recoveries":true,"evidence":true,"memory":false,"extensions":false,"parallelTools":true,"selfVerify":true,"memoryLinks":true,"dream":true}
- Hardware: Apple M4 Max · 64 GB · 16 threads
- Runtime: llamacpp b11960-8642541b2 (http://127.0.0.1:8097)
- Generation: {"temperature":0.1,"topK":50,"templateKwargs":{"enable_thinking":true}} (from model card LiquidAI/LFM2.5-2.6B) · context 32768 · tools native

## Overall

| metric | value |
|---|---|
| trials passed | 7/15 (47%, 95% CI 25%–70%) |
| mean pass@1 | 47% |
| mean pass@3 | 60% |
| mean pass^3 (all trials pass) | 20% |
| tasks solved at least once | 3/5 |
| mean partial score | 100% |
| harness verdict agrees with grader | 14/15 |
| tasks solved every trial | 1/5 |
| wall time p50 / p95 per trial | 303.0s / 876.0s |
| mean TTFT | 1.8s |
| mean prefill / decode | 1110.1 / 41.9 tok/s |
| tokens in / out | 1098748 / 176421 |
| tool error rate | 17% |
| tool calls recovered from text | 0 |
| energy | 69.29 Wh |

## Per task

| task | lang | diff. | pass | pass@1 | pass^3 | 95% CI | mean time | turns | tool err | decode tok/s | failures |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ts-bugfix-pagination | typescript | 1 | 2/3 | 67% | 0% | 21%–94% | 249.2s | 12.0 | 2.7 | 39.8 | grader×1 |
| ts-debug-cross-file | typescript | 3 | 3/3 | 100% | 100% | 44%–100% | 142.5s | 7.3 | 1.0 | 26.0 | - |
| ts-feature-lru | typescript | 3 | 0/3 | 0% | 0% | 0%–56% | 710.6s | 18.7 | 4.0 | 49.1 | max_turns×2 timeout×1 |
| ts-multifile-rename | typescript | 3 | 2/3 | 67% | 0% | 21%–94% | 299.6s | 16.0 | 4.3 | 62.1 | max_turns×1 |
| ts-write-tests | typescript | 4 | 0/3 | 0% | 0% | 0%–56% | 499.1s | 14.3 | 3.0 | 32.3 | timeout×2 max_turns×1 |

## Failed trials

### ts-bugfix-pagination #2 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.12ms]

 7 pass
 1 fail
 16 expect() calls
Ran 8 tests across 2 files. [2.00ms]
```

### ts-feature-lru #1 — max_turns

```
31 |     } else {
32 |       const newNode = new Node(key, value);
                               ^
ReferenceError: Node is not defined
      at set (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-Rx3Mae/ts-feature-lru/src/lru.ts:32:27)
      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-Rx3Mae/ts-feature-lru/src/lru.test.ts:109:11)
(fail) LRUCache > onEvict is called on eviction [0.02ms]

 3 pass
 16 fail
 4 expect() calls
Ran 19 tests across 2 files. [3.00ms]
```

### ts-feature-lru #2 — timeout: aborted

```
24 | test("delete and capacity check", () => {
25 |   const c = new LRUCache<string, number>(3);
26 |   c.set("x", 1);
27 |   expect(c.delete("x")).toBe(true); expect(c.delete("x")).toBe(false); expect(c.get("x")).toBeUndefined();
                                                               ^
error: expect(received).toBe(expected)

Expected: false
Received: true

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-b6Kd0v/ts-feature-lru/hidden/lru.hidden.test.ts:27:59)
(fail) delete and capacity check [0.04ms]
```

### ts-feature-lru #3 — max_turns

```

src/lru.test.ts:

# Unhandled error between tests
-------------------------------
-------------------------------


 0 pass
 2 fail
 2 errors
Ran 2 tests across 2 files. [2.00ms]
```

### ts-multifile-rename #3 — max_turns

```
2 | 
3 | export const greet = (u: User) => `Hello, ${getDisplayName(u)}!`;
                                                ^
ReferenceError: getDisplayName is not defined
      at greet (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-a7oDh0/ts-multifile-rename/src/greet.ts:3:45)
      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-a7oDh0/ts-multifile-rename/tests/user.test.ts:7:28)
(fail) greet [0.14ms]

 2 pass
 1 fail
 2 expect() calls
Ran 3 tests across 1 file. [2.00ms]
```

### ts-write-tests #1 — timeout: aborted

```
src/slugify.test.ts:

# Unhandled error between tests
-------------------------------
error: Cannot find module '../slugify' from '/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-gxhkzl/ts-write-tests/src/slugify.test.ts'
-------------------------------


 0 pass
 1 fail
 1 error
Ran 1 test across 1 file. [3.00ms]
```

### ts-write-tests #2 — max_turns

```
-------------------------------
61 |       expect(slugify("  Hello, World!  ").toBe("hello-world");
                                                                  ^
error: Expected ")" but found ";"
    at /private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-ptiwz4/ts-write-tests/src/slugify.test.ts:61:62
-------------------------------


 0 pass
 1 fail
 1 error
Ran 1 test across 1 file. [3.00ms]
```

### ts-write-tests #3 — timeout: aborted

```
error: expect(received).toBe(expected)

Expected: "cafe-faits-3-14"
Received: "ca-fait-3-14"

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-GDcw6v/ts-write-tests/src/slugify.test.ts:49:51)
(fail) slugify > handles mixed unicode and punctuation [0.19ms]

 10 pass
 1 fail
 31 expect() calls
Ran 11 tests across 1 file. [5.00ms]
```

