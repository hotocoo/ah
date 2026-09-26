# Benchmark: `llamacpp//Users/acotech/.cache/huggingface/hub/models--DavidAU--LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF/snapshots/c92f1ec7c6b3864ccd027de064eaa876b2a0e386/LFM2.5-2.6B-Q3.8-TBrilliance-NEO-MAX-Q8_0.gguf`

- Run: `bench_2026-09-26T10-27-00_llamacpp_Users_acotech_.cache_huggingface_hub_models--DavidAU--LFM2.5-2.6B-Qwen3` · 2026-09-26T10:27:00.508Z → 2026-09-26T14:21:08.384Z
- ah 0.1.0 @ 246e7e9 · 5 trials per task · features: {}
- Hardware: Apple M4 Max · 64 GB · 16 threads
- Runtime: llamacpp b10621-c1d0e7a00 (http://127.0.0.1:8080)
- Generation: {"temperature":0.1,"topK":50,"templateKwargs":{"enable_thinking":true}} (from model card LiquidAI/LFM2.5-2.6B) · context 131072 · tools native

## Overall

| metric | value |
|---|---|
| trials passed | 17/40 (43%, 95% CI 29%–58%) |
| mean pass@1 | 43% |
| mean pass@5 | 63% |
| mean pass^5 (all trials pass) | 25% |
| tasks solved at least once | 5/8 |
| mean partial score | 100% |
| harness verdict agrees with grader | 29/40 |
| tasks solved every trial | 2/8 |
| wall time p50 / p95 per trial | 189.6s / 900.0s |
| mean TTFT | 1.1s |
| mean prefill / decode | 1828.6 / 118.6 tok/s |
| tokens in / out | 11616012 / 1544880 |
| tool error rate | 26% |
| tool calls recovered from text | 0 |

## Per task

| task | lang | diff. | pass | pass@1 | pass^5 | 95% CI | mean time | turns | tool err | decode tok/s | failures |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ts-bugfix-pagination | typescript | 1 | 1/5 | 20% | 0% | 4%–62% | 79.1s | 12.2 | 2.6 | 119.9 | grader×4 |
| go-feature-stack | go | 2 | 0/5 | 0% | 0% | 0%–43% | 585.3s | 64.4 | 21.4 | 116.7 | timeout×4 grader×1 |
| py-bugfix-duration | python | 2 | 4/5 | 80% | 0% | 38%–96% | 128.0s | 13.8 | 1.2 | 120.2 | grader×1 |
| rust-fix-compile-and-logic | rust | 3 | 0/5 | 0% | 0% | 0%–43% | 629.3s | 36.4 | 10.2 | 118.2 | timeout×1 grader×4 |
| ts-debug-cross-file | typescript | 3 | 5/5 | 100% | 100% | 57%–100% | 24.1s | 8.2 | 1.0 | 121.6 | - |
| ts-feature-lru | typescript | 3 | 0/5 | 0% | 0% | 0%–43% | 868.0s | 43.2 | 13.0 | 114.0 | timeout×4 grader×1 |
| ts-multifile-rename | typescript | 3 | 5/5 | 100% | 100% | 57%–100% | 63.6s | 11.0 | 1.8 | 119.9 | - |
| ts-write-tests | typescript | 4 | 2/5 | 40% | 0% | 12%–77% | 430.1s | 32.0 | 9.8 | 118.5 | timeout×2 grader×1 |

## Failed trials

### ts-bugfix-pagination #1 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.12ms]

 3 pass
 1 fail
 19 expect() calls
Ran 4 tests across 2 files. [5.00ms]
```

### ts-bugfix-pagination #3 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.11ms]

 7 pass
 1 fail
 16 expect() calls
Ran 8 tests across 2 files. [5.00ms]
```

### ts-bugfix-pagination #4 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.12ms]

 8 pass
 1 fail
 22 expect() calls
Ran 9 tests across 2 files. [5.00ms]
```

### ts-bugfix-pagination #5 — grader

```
+   "totalPages": 0,
  }

- Expected  - 1
+ Received  + 1

(fail) empty input has one page [0.12ms]

 7 pass
 1 fail
 16 expect() calls
Ran 8 tests across 2 files. [5.00ms]
```

### go-feature-stack #1 — timeout: aborted

```
# example.com/stack [example.com/stack.test]
./stack.go:22:23: T (type) is not an expression
./stack.go:31:23: T (type) is not an expression
./stack.go:45:26: undefined: T
./stack.go:46:9: declared and not used: v
./stack.go:47:7: int (type) is not an expression
./stack.go:49:7: string (type) is not an expression
./stack.go:51:7: bool (type) is not an expression
./stack.go:53:7: float64 (type) is not an expression
./stack_test.go:10:9: invalid argument: s (variable of type *Stack[int]) for built-in len
./stack_test.go:11:45: invalid argument: s (variable of type *Stack[int]) for built-in len
./stack_test.go:11:45: too many errors
```

### go-feature-stack #2 — timeout: aborted

```
FAIL	example.com/stack [build failed]
FAIL

# example.com/stack [example.com/stack.test]
./stack_hidden_test.go:6:8: undefined: Stack
./stack_hidden_test.go:13:8: undefined: Stack
./stack.go:2:8: "reflect" imported and not used
```

### go-feature-stack #3 — timeout: aborted

```
# example.com/stack [example.com/stack.test]
./stack.go:21:10: cannot use zeroValue[T] (value of type func() T) as T value in return statement
./stack.go:30:20: s (receiver) is not a type
./stack.go:46:23: T (type) is not an expression
./stack.go:47:13: invalid operation: z != nil (mismatched types reflect.Value and untyped nil)
./stack.go:48:16: invalid operation: z (variable of struct type reflect.Value) is not an interface
./stack.go:51:12: cannot convert 0 (untyped int value) to type T: T does not contain specific types
./stack.go:53:10: int (type) is not an expression
./stack.go:54:16: cannot use 0 (untyped int constant) as T value in return statement
./stack.go:55:10: float64 (type) is not an expression
./stack.go:56:16: cannot use 0.0 (untyped float constant 0) as T value in return statement
./stack.go:56:16: too many errors
```

### go-feature-stack #4 — timeout: aborted

```
FAIL

# example.com/stack [example.com/stack.test]
./stack.go:18:10: cannot use 0 (untyped int constant) as T value in return statement
./stack.go:21:9: invalid argument: s.Store (variable of type []T) is not a map
./stack.go:27:10: cannot use 0 (untyped int constant) as T value in return statement
./stack_test.go:11:9: invalid argument: stack (variable of type *Stack[int]) for built-in len
./stack_test.go:12:45: invalid argument: stack (variable of type *Stack[int]) for built-in len
./stack_test.go:55:9: invalid argument: stack (variable of type *Stack[int]) for built-in len
./stack_test.go:56:45: invalid argument: stack (variable of type *Stack[int]) for built-in len
./stack_test.go:60:9: invalid argument: stack (variable of type *Stack[int]) for built-in len
./stack_test.go:61:45: invalid argument: stack (variable of type *Stack[int]) for built-in len
```

### go-feature-stack #5 — grader

```
# example.com/stack [example.com/stack.test]
./stack_hidden_test.go:7:8: s.IsEmpty undefined (type Stack[int] has no field or method IsEmpty)
./stack_hidden_test.go:7:23: s.Len undefined (type Stack[int] has no field or method Len)
./stack_hidden_test.go:8:16: s.Pop undefined (type Stack[int] has no field or method Pop)
./stack_hidden_test.go:9:4: s.Push undefined (type Stack[int] has no field or method Push)
./stack_hidden_test.go:10:16: s.Peek undefined (type Stack[int] has no field or method Peek)
./stack_hidden_test.go:11:15: s.Pop undefined (type Stack[int] has no field or method Pop)
./stack_hidden_test.go:12:7: s.Len undefined (type Stack[int] has no field or method Len)
./stack_hidden_test.go:14:16: z.Peek undefined (type Stack[string] has no field or method Peek)
./stack_test.go:7:7: undefined: NewStack
./stack_test.go:49:7: undefined: NewStack
./stack_test.go:49:7: too many errors
```

### py-bugfix-duration #4 — grader

```
=================================== FAILURES ===================================
_________________________________ test_invalid _________________________________

    def test_invalid():
>       with pytest.raises(ValueError):
             ^^^^^^^^^^^^^^^^^^^^^^^^^
E       Failed: DID NOT RAISE ValueError

test_duration_hidden.py:9: Failed
=========================== short test summary info ============================
FAILED test_duration_hidden.py::test_invalid - Failed: DID NOT RAISE ValueError
1 failed, 6 passed in 0.01s
```

### rust-fix-compile-and-logic #1 — timeout: aborted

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

### rust-fix-compile-and-logic #2 — grader

```
assertion `left == right` failed
  left: [("b", 2), ("a", 2), ("c", 1)]
 right: [("a", 2), ("b", 2), ("c", 1)]
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    ties_sorted_alphabetically

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass `--test hidden`
```

### rust-fix-compile-and-logic #3 — grader

```
assertion `left == right` failed
  left: [("b", 2), ("a", 2), ("c", 1)]
 right: [("a", 2), ("b", 2), ("c", 1)]
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    ties_sorted_alphabetically

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass `--test hidden`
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

### ts-feature-lru #1 — timeout: aborted

```
    "c",

- Expected  - 1
+ Received  + 0

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-eJ6exU/ts-feature-lru/src/lru.test.ts:135:26)
(fail) LRUCache > onEvict is called on eviction (optional feature) [0.03ms]

 6 pass
 13 fail
 20 expect() calls
Ran 19 tests across 2 files. [6.00ms]
```

### ts-feature-lru #2 — timeout: aborted

```
error: expect(received).toContain(expected)

Expected to contain: "a"
Received: []

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-qksB61/ts-feature-lru/src/lru.test.ts:112:25)
(fail) LRUCache > onEvict callback is called on eviction [0.03ms]

 7 pass
 11 fail
 18 expect() calls
Ran 18 tests across 2 files. [6.00ms]
```

### ts-feature-lru #3 — grader

```
Builtins: "bun:test" 

Elapsed: 6ms | User: 4ms | Sys: 5ms
RSS: 16.37 MB | Peak: 16.37 MB | Commit: 44.38 MB | Faults: 44 | Machine: 0.1 TB

panic(main thread): Segmentation fault at address 0x5
oh no: Bun has crashed. This indicates a bug in Bun, not your code.

To send a redacted crash report to Bun's team,
please file a GitHub issue using the link below:

 https://bun.report/1.4.0/Mt134cbb9aAggggCmzmsWu217vB+tx2rBmu44vB21+yoBm+/7sB24t2H+ni2Hu+g2Hm9/1Hum40H+xgDuqxB+mlB__A2AK
```

### ts-feature-lru #4 — timeout: aborted

```
error: expect(received).toBe(expected)

Expected: 2
Received: 3

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-l3kVrx/ts-feature-lru/src/lru.test.ts:129:24)
(fail) LRUCache > onEvict callback is called on eviction [0.04ms]

 9 pass
 11 fail
 29 expect() calls
Ran 20 tests across 2 files. [6.00ms]
```

### ts-feature-lru #5 — timeout: aborted

```
  ]

- Expected  - 1
+ Received  + 0

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-bfHEJn/ts-feature-lru/src/lru.test.ts:88:24)
(fail) LRUCache > eviction happens when over capacity [0.03ms]

 6 pass
 11 fail
 14 expect() calls
Ran 17 tests across 2 files. [7.00ms]
```

### ts-write-tests #2 — timeout: aborted

```
error: expect(received).toBe(expected)

Expected: "-"
Received: ""

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-a9eTzS/ts-write-tests/src/slugify.test.ts:55:28)
(fail) slugify > handles strings with only punctuation [0.03ms]

 7 pass
 2 fail
 24 expect() calls
Ran 9 tests across 1 file. [6.00ms]
```

### ts-write-tests #3 — timeout: aborted

```
error: expect(received).toBe(expected)

Expected: "123alpha"
Received: "123αβ"

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-9zPknW/ts-write-tests/src/slugify.test.ts:77:44)
(fail) slugify > unicode digits are preserved [0.03ms]

 9 pass
 4 fail
 23 expect() calls
Ran 13 tests across 1 file. [7.00ms]
```

### ts-write-tests #4 — grader

```
error: expect(received).toBe(expected)

Expected: "-"
Received: ""

      at <anonymous> (/private/var/folders/kl/flgfc94j1pd6d6pm3w6r_mrm0000gn/T/ah-trial-PhFCYe/ts-write-tests/src/slugify.test.ts:66:31)
(fail) slugify > should return a single hyphen for input containing only punctuation [0.15ms]

 10 pass
 1 fail
 26 expect() calls
Ran 11 tests across 1 file. [6.00ms]
```

