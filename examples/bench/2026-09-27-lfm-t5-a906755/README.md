# Core suite on LFM2.5-2.6B at a906755

Same model file, server line, suite and settings as [2026-09-26-lfm-t5](../2026-09-26-lfm-t5/) (8 tasks × 5 trials, `--no-turn-limit`, hidden graders). ah at `a906755` (D51-D59).

| task | 9700548 | 246e7e9 | a906755 |
|---|---|---|---|
| go-feature-stack | 0/5 | 0/5 | 0/5 |
| py-bugfix-duration | 5/5 | 4/5 | 5/5 |
| rust-fix-compile-and-logic | 1/5 | 0/5 | 2/5 |
| ts-bugfix-pagination | 4/5 | 1/5 | 3/5 |
| ts-debug-cross-file | 5/5 | 5/5 | 5/5 |
| ts-feature-lru | 0/5 | 0/5 | 0/5 |
| ts-multifile-rename | 5/5 | 5/5 | 3/5 |
| ts-write-tests | 4/5 | 2/5 | 3/5 |
| **overall** | **24/40** | **17/40** | **21/40** |

No task difference is significant against `9700548` (`ah bench compare`, Wilson 95%). Both `ts-multifile-rename` failures ran long (49 and 88 turns) and ended with a behaviour change the task forbade (trial 1 dropped the greeting's "!"); no single harness message dominated those runs.
