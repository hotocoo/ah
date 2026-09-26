# Benchmark: `llamacpp//Users/acotech/.cache/huggingface/hub/models--DavidAU--LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF/snapshots/c92f1ec7c6b3864ccd027de064eaa876b2a0e386/LFM2.5-2.6B-Q3.8-TBrilliance-NEO-MAX-Q8_0.gguf`

- Run: `bench_2026-09-26T14-53-57_llamacpp_Users_acotech_.cache_huggingface_hub_models--DavidAU--LFM2.5-2.6B-Qwen3` · 2026-09-26T14:53:57.398Z → 2026-09-26T18:52:40.788Z
- ah 0.1.0 @ a906755 · 5 trials per task · features: {}
- Hardware: Apple M4 Max · 64 GB · 16 threads
- Runtime: llamacpp b10621-c1d0e7a00 (http://127.0.0.1:8080)
- Generation: {"temperature":0.1,"topK":50,"templateKwargs":{"enable_thinking":true}} (from model card LiquidAI/LFM2.5-2.6B) · context 131072 · tools native

## Overall

| metric | value |
|---|---|
| trials passed | 21/40 (53%, 95% CI 37%–67%) |
| mean pass@1 | 53% |
| mean pass@5 | 75% |
| mean pass^5 (all trials pass) | 25% |
| tasks solved at least once | 6/8 |
| mean partial score | 100% |
| harness verdict agrees with grader | 31/40 |
| tasks solved every trial | 2/8 |
| wall time p50 / p95 per trial | 335.6s / 829.7s |
| mean TTFT | 1.1s |
| mean prefill / decode | 1821.4 / 119.4 tok/s |
| tokens in / out | 10746766 / 1597626 |
| tool error rate | 24% |
| tool calls recovered from text | 0 |

## Per task

| task | lang | diff. | pass | pass@1 | pass^5 | 95% CI | mean time | turns | tool err | decode tok/s | failures |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ts-bugfix-pagination | typescript | 1 | 3/5 | 60% | 0% | 23%–88% | 102.7s | 12.4 | 3.4 | 120.5 | grader×2 |
| go-feature-stack | go | 2 | 0/5 | 0% | 0% | 0%–43% | 600.0s | 50.0 | 15.2 | 118.5 | timeout×5 |
| py-bugfix-duration | python | 2 | 5/5 | 100% | 100% | 57%–100% | 134.4s | 15.8 | 1.6 | 120.7 | - |
| rust-fix-compile-and-logic | rust | 3 | 2/5 | 40% | 0% | 12%–77% | 523.2s | 32.6 | 6.6 | 119.1 | grader×3 |
| ts-debug-cross-file | typescript | 3 | 5/5 | 100% | 100% | 57%–100% | 28.2s | 7.8 | 1.0 | 121.9 | - |
| ts-feature-lru | typescript | 3 | 0/5 | 0% | 0% | 0%–43% | 788.4s | 46.8 | 10.2 | 116.5 | grader×3 timeout×2 |
| ts-multifile-rename | typescript | 3 | 3/5 | 60% | 0% | 23%–88% | 328.7s | 40.8 | 14.2 | 118.8 | grader×2 |
| ts-write-tests | typescript | 4 | 3/5 | 60% | 0% | 23%–88% | 357.4s | 25.6 | 11.0 | 119.4 | timeout×1 grader×1 |

## Failed trials

### ts-bugfix-pagination #4 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.12ms]

 7 pass
 1 fail
 16 expect() calls
Ran 8 tests across 2 files. [6.00ms]
```

### ts-bugfix-pagination #5 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.11ms]

 7 pass
 1 fail
 16 expect() calls
Ran 8 tests across 2 files. [6.00ms]
```

### go-feature-stack #1 — timeout: aborted

```
FAIL	example.com/stack [build failed]
FAIL

# example.com/stack [example.com/stack.test]
./stack.go:24:23: T (type) is not an expression
./stack.go:26:9: assignment mismatch: 1 variable but s.PopInternal returns 2 values
./stack.go:32:23: T (type) is not an expression
./stack.go:41:23: T (type) is not an expression
./stack.go:48:23: T (type) is not an expression
```

### go-feature-stack #2 — timeout: aborted

```
# example.com/stack [example.com/stack.test]
./stack.go:21:27: T (type) is not an expression
./stack.go:24:12: T (type) is not an expression
./stack.go:24:17: int (type) is not an expression
./stack.go:25:20: cannot use 0 (untyped int constant) as T value in return statement
./stack.go:27:12: T (type) is not an expression
./stack.go:27:17: string (type) is not an expression
./stack.go:28:20: cannot use "" (untyped string constant) as T value in return statement
./stack.go:31:16: cannot use z (variable of struct type reflect.Value) as T value in return statement
./stack.go:40:27: T (type) is not an expression
./stack.go:41:12: T (type) is not an expression
./stack.go:41:12: too many errors
```

### go-feature-stack #3 — timeout: aborted

```
FAIL	example.com/stack [build failed]
FAIL

# example.com/stack [example.com/stack.test]
./stack_hidden_test.go:6:8: undefined: Stack
./stack_hidden_test.go:13:8: undefined: Stack
```

### go-feature-stack #4 — timeout: aborted

```
FAIL	example.com/stack [build failed]
FAIL

# example.com/stack [example.com/stack.test]
./stack_hidden_test.go:6:8: undefined: Stack
./stack_hidden_test.go:13:8: undefined: Stack
```

### go-feature-stack #5 — timeout: aborted

```
FAIL	example.com/stack [build failed]
FAIL

# example.com/stack [example.com/stack.test]
./stack.go:26:29: T (type) is not an expression
./stack.go:36:29: T (type) is not an expression
./stack.go:52:26: undefined: T
./stack.go:54:28: undefined: T
./stack.go:58:20: undefined: T
./stack.go:61:14: undefined: T
./stack_test.go:25:13: no new variables on left side of :=
```

### rust-fix-compile-and-logic #3 — grader

```
assertion `left == right` failed
  left: [("dog", 1), ("end", 1)]
 right: [("the", 3), ("cat", 2)]
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    tests::counts_and_orders

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass `--lib`
```

### rust-fix-compile-and-logic #4 — grader

```
assertion `left == right` failed
  left: [("dog", 1), ("end", 1)]
 right: [("the", 3), ("cat", 2)]
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    tests::counts_and_orders

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass `--lib`
```

### rust-fix-compile-and-logic #5 — grader

```
assertion `left == right` failed
  left: [("dog", 1), ("end", 1)]
 right: [("the", 3), ("cat", 2)]
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    tests::counts_and_orders

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass `--lib`
```

### ts-feature-lru #1 — grader

```
      at onEvict (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-DIYpaZ/ts-feature-lru/src/lru.ts:77:12)
      at onEvict (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-DIYpaZ/ts-feature-lru/src/lru.ts:77:12)
      at onEvict (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-DIYpaZ/ts-feature-lru/src/lru.ts:77:12)
      at onEvict (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-DIYpaZ/ts-feature-lru/src/lru.ts:77:12)
      at onEvict (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-DIYpaZ/ts-feature-lru/src/lru.ts:77:12)
      at onEvict (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-DIYpaZ/ts-feature-lru/src/lru.ts:77:12)
(fail) LRUCache > multiple evictions work correctly [0.84ms]

 9 pass
 10 fail
 21 expect() calls
Ran 19 tests across 2 files. [11.00ms]
```

### ts-feature-lru #2 — timeout: aborted

```
                                       ^
error: expect(received).toBeUndefined()

Received: "a"

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-saSsqu/ts-feature-lru/src/lru.test.ts:93:35)
(fail) LRUCache > onEvict is called on eviction [0.04ms]

 8 pass
 9 fail
 15 expect() calls
Ran 17 tests across 2 files. [7.00ms]
```

### ts-feature-lru #3 — grader

```
Builtins: "bun:test" 

Elapsed: 7ms | User: 4ms | Sys: 6ms
RSS: 16.89 MB | Peak: 16.89 MB | Commit: 44.12 MB | Faults: 44 | Machine: 0.1 TB

panic(main thread): Segmentation fault at address 0x5
oh no: Bun has crashed. This indicates a bug in Bun, not your code.

To send a redacted crash report to Bun's team,
please file a GitHub issue using the link below:

 https://bun.report/1.4.0/Mt134cbb9aAggggCmzmsWu217vB+tx2rBmu44vB21+yoBm+/7sB24t2H+ni2Hu+g2Hm9/1Hum40H+xgDuqxB+mlB__A2AK
```

### ts-feature-lru #4 — timeout: aborted

```
                             ^
error: expect(received).toHaveBeenCalledWith(...expected)

Expected: [ "a", 1 ]
But it was not called.
      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-1mvhFF/ts-feature-lru/src/lru.test.ts:136:24)
(fail) LRUCache > onEvict > calls callback on eviction [0.08ms]

 13 pass
 9 fail
 34 expect() calls
Ran 22 tests across 2 files. [6.00ms]
```

### ts-feature-lru #5 — grader

```
Builtins: "bun:test" 

Elapsed: 6ms | User: 4ms | Sys: 5ms
RSS: 16.91 MB | Peak: 16.91 MB | Commit: 44.52 MB | Faults: 44 | Machine: 0.1 TB

panic(main thread): Segmentation fault at address 0x5
oh no: Bun has crashed. This indicates a bug in Bun, not your code.

To send a redacted crash report to Bun's team,
please file a GitHub issue using the link below:

 https://bun.report/1.4.0/Mt134cbb9aAggggCmzmsWu217vB+tx2rBmu44vB21+yoBm+/7sB24t2H+ni2Hu+g2Hm9/1Hum40H+xgDuqxB+mlB__A2AK
```

### ts-multifile-rename #1 — grader

```
tests/user.test.ts:
error: expect(received).toBe(expected)

Expected: "Hello, Ada L!"
Received: "Hello, Ada L"

(fail) greet [0.38ms]

 2 pass
 1 fail
 3 expect() calls
Ran 3 tests across 1 file. [7.00ms]
```

### ts-multifile-rename #4 — grader

```
(fail) greet [0.12ms]
error: expect(received).toBe(expected)

Expected: "1. a b"
Received: "1. Hello, a b!"

(fail) report [0.09ms]

 1 pass
 2 fail
 3 expect() calls
Ran 3 tests across 1 file. [6.00ms]
```

### ts-write-tests #2 — timeout: aborted

```
error: expect(received).toBe(expected)

Expected: "geia-sou"
Received: ""

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-Tfq3UQ/ts-write-tests/src/slugify.test.ts:95:33)
(fail) slugify > non-latin script characters are removed [0.03ms]

 20 pass
 2 fail
 21 expect() calls
Ran 22 tests across 1 file. [6.00ms]
```

### ts-write-tests #5 — grader

```
                                   ^
TypeError: slugify(`a	b
c`).toBe is not a function. (In 'slugify(`a	b
c`).toBe("a-b-c")', 'slugify(`a	b
c`).toBe' is undefined)
      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-0PVk73/ts-write-tests/src/slugify.test.ts:64:31)
(fail) slugify > should collapse multiple whitespace into a single hyphen [0.03ms]

 10 pass
 2 fail
 21 expect() calls
Ran 12 tests across 1 file. [6.00ms]
```

