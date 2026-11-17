# Self-verify on and off, LFM2.5-2.6B, at 0503f08

Five TypeScript core tasks × 3 trials per arm, hidden graders, turn limits on. Model: `DavidAU/LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF:Q8_0` on llama.cpp b11960 (`-c 32768 --jinja`, 4 slots), also its own judge. `default/` is `ah bench run`; `self-verify/` adds `--self-verify` (D62). Go, Python and Rust tasks were left out: `go-feature-stack` has never passed on this model, pytest is not installed for this machine's `python3`, and the Rust task takes about 9 minutes a trial.

| task | default | self-verify |
|---|---|---|
| ts-bugfix-pagination | 2/3 | 2/3 |
| ts-debug-cross-file | 3/3 | 3/3 |
| ts-feature-lru | 0/3 | 0/3 |
| ts-multifile-rename | 3/3 | 2/3 |
| ts-write-tests | 1/3 | 0/3 |
| **overall** | **9/15** | **7/15** |

No difference is significant (`ah bench compare`, Wilson 95%), and none can be attributed to self-verify: in the self-verify arm the independent check ran in 8 trials (the model reached the end of its work) and never in the other 7, which all ended at the turn or time limit first. Both trials that separate the arms are among those 7.

What the check did in its 8 trials: gave a verdict every time, MET every time, and sent no run back. 7 of the 8 passed the hidden grader. The eighth (`ts-bugfix-pagination` #2) failed it on behaviour the hidden tests pin and the visible ones do not (D57), which a judge that sees only the workspace cannot know.

So on this suite and model self-verify changed no outcome. What it costs is one judge call and one more test run per finishing trial. The loop sending a model back and the model then fixing the work is shown in D62's live check, not here.
