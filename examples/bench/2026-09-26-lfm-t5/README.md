# 2026-09-26: core suite on LFM2.5-2.6B at 246e7e9

Model: `LFM2.5-2.6B-Q3.8-TBrilliance-NEO-MAX-Q8_0.gguf` (the same weights as the 2026-09-25 head-to-head), one `llama-server -m <file> --ctx-size 131072 --parallel 1 --flash-attn on --jinja --temperature 0.1 --top-k 64 --top-p 0.95 --min-p 0.05 --repeat-penalty 1.1 --reasoning on`, Apple M4 Max. Core suite, 8 tasks × 5 trials, `--no-turn-limit`, fresh sandbox per trial, hidden graders. ah from a frozen worktree at `246e7e9`.

| task | 9700548 (2026-09-25) | 246e7e9 |
|---|---|---|
| go-feature-stack | 0/5 | 0/5 |
| py-bugfix-duration | 5/5 | 4/5 |
| rust-fix-compile-and-logic | 1/5 | 0/5 |
| ts-bugfix-pagination | 4/5 | 1/5 |
| ts-debug-cross-file | 5/5 | 5/5 |
| ts-feature-lru | 0/5 | 0/5 |
| ts-multifile-rename | 5/5 | 5/5 |
| ts-write-tests | 4/5 | 2/5 (2 timeouts) |
| **overall** | **24/40** | **17/40** |

`ah bench compare` finds no task difference significant (Wilson 95%). The drop is mostly `ts-bugfix-pagination`, so it was rerun on today's server, 5 trials each:

| build | ts-bugfix-pagination |
|---|---|
| 9700548 (baseline code, today's server) | 3/5 |
| 246e7e9 (this run) | 1/5 |
| 2fbe019 (adds D57, D58) | 4/5 |

With 5 trials per cell these are within noise of each other. The pagination failures at `246e7e9` share one mechanism (D57): the model wrote a regression test that also expected `totalPages` 0 for an empty list and changed working code to match it. Whether D57's note caused the 4/5 is not shown: the note was not recorded in the event log in that build (fixed after).

Harness signals on the same 41 runs, against the 149 LFM2.5 runs of 2026-09-25:

| signal | 2026-09-25 | this run |
|---|---|---|
| "path escapes workspace" per run (D53) | 1.49 | 0.15 |
| `read_file` answered with the unchanged pointer (D52) | - | 103 of 424 reads; longest streak 4 |
| "old_string not found" per run (D54) | 1.15 | 1.15; 18 of 47 got the new "line N differs" form |
| tool errors per run | 8.4 | 7.5 |
